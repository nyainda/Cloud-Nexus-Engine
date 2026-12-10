import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Env, Variables } from "./types";
import { hashPin } from "./lib/auth";
import { BOOTSTRAP_SQL } from "./lib/bootstrap-sql";
import { refreshNurseryShopTotals } from "./lib/nursery-sync";
import router from "./routes";

const SHOP_A_ID = "shop-greenlink";
const SHOP_B_ID = "shop-sunrise";

let bootstrapped = false;
let bootPromise: Promise<void> | null = null;
const BOOTSTRAP_MARKER = "schema-bootstrap-v2";
const QUOTATION_INVOICE_MARKER = "quotation-invoice-v1";
const NURSERY_REGISTER_MARKER = "nursery-register-v1";
const NURSERY_CUSTOMER_MARKER = "nursery-customer-credit-v1";
const NURSERY_ENTRIES_MARKER = "nursery-individual-entries-v1";
const NURSERY_CATEGORY_MARKER = "nursery-categories-v1";
const NURSERY_SUPPLIER_MARKER = "nursery-supplier-tracking-v1";
const NOTIFICATION_COUNTER_MARKER = "notification-unread-counter-v1";
const CUSTOMER_SCHEMA_MARKER = "customer-credit-columns-v1";
const PERF_INDEXES_MARKER = "perf-indexes-v1";
const NURSERY_AUTOSYNC_MARKER = "nursery-owner-autosync-v1";
const NURSERY_PERF_D1_OPT_MARKER = "nursery-perf-d1-opt-v2";
const NURSERY_PERF_D1_OPT_CAS_MARKER = "nursery-perf-d1-opt-v2-cas";

async function ensureQuotationInvoiceColumns(db: D1Database, appliedKeys: Set<string>): Promise<void> {
  if (appliedKeys.has(QUOTATION_INVOICE_MARKER)) return;

  for (const statement of [
    "ALTER TABLE quotations ADD COLUMN invoice_number TEXT",
    "ALTER TABLE quotations ADD COLUMN invoice_issued_at TEXT",
    "ALTER TABLE quotations ADD COLUMN invoice_snapshot_json TEXT",
    `UPDATE quotations SET invoice_snapshot_json = json_object(
      'customerName', customer_name, 'customerPhone', customer_phone,
      'customerEmail', customer_email, 'notes', notes, 'validUntil', valid_until,
      'subtotal', subtotal, 'discountAmount', discount_amount, 'total', total,
      'items', json(items_json), 'createdAt', COALESCE(invoice_issued_at, created_at)
    ) WHERE invoice_number IS NOT NULL AND invoice_snapshot_json IS NULL`,
  ]) {
    try { await db.prepare(statement).run(); } catch { /* column already exists */ }
  }

  const { results } = await db.prepare("PRAGMA table_info(quotations)").all();
  const columns = new Set((results as Array<{ name: string }>).map(column => column.name));
  if (!columns.has("invoice_number") || !columns.has("invoice_issued_at")) {
    throw new Error("Could not add quotation invoice columns");
  }
  await db.prepare(`CREATE TABLE IF NOT EXISTS invoice_revisions (
    id TEXT PRIMARY KEY, quotation_id TEXT NOT NULL, invoice_number TEXT NOT NULL,
    revision_number INTEGER NOT NULL, snapshot_json TEXT NOT NULL, revised_at TEXT NOT NULL,
    UNIQUE(quotation_id, revision_number)
  )`).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_invoice_revisions_quotation ON invoice_revisions(quotation_id, revision_number)").run();
  await db
    .prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)")
    .bind(QUOTATION_INVOICE_MARKER, new Date().toISOString())
    .run();
}

/** One-time nursery register schema. The durable marker prevents DDL on cold starts. */
async function ensureNurseryRegister(db: D1Database, appliedKeys: Set<string>): Promise<void> {
  if (appliedKeys.has(NURSERY_REGISTER_MARKER)) return;

  const statements = [
    `CREATE TABLE IF NOT EXISTS nursery_varieties (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Uncategorized',
      default_price INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(shop_id, name)
    )`,
    `CREATE TABLE IF NOT EXISTS nursery_daily_sales (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      business_date TEXT NOT NULL,
      variety_id TEXT NOT NULL,
      unit_price_cents INTEGER NOT NULL,
      payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','mpesa')),
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      total_amount_cents INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(shop_id, business_date, variety_id, unit_price_cents, payment_method)
    )`,
    `CREATE TABLE IF NOT EXISTS nursery_entry_requests (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS idx_nursery_sales_shop_date ON nursery_daily_sales(shop_id, business_date)",
    "CREATE INDEX IF NOT EXISTS idx_nursery_varieties_shop_active ON nursery_varieties(shop_id, is_active, name)",
  ];
  await db.batch(statements.map(statement => db.prepare(statement)));
  await db.prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)")
    .bind(NURSERY_REGISTER_MARKER, new Date().toISOString()).run();
}

/** Extend nursery reporting with optional customer summaries and credit sales. */
async function ensureNurseryCustomerCredit(db: D1Database, appliedKeys: Set<string>): Promise<void> {
  if (appliedKeys.has(NURSERY_CUSTOMER_MARKER)) return;

  // Rebuild the compact aggregate table to add the credit payment category.
  // The previous table contains aggregates only, so copying it preserves every
  // historical quantity and amount without expanding old records.
  await db.batch([
    db.prepare("ALTER TABLE nursery_daily_sales RENAME TO nursery_daily_sales_v1"),
    db.prepare(`CREATE TABLE nursery_daily_sales (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      business_date TEXT NOT NULL,
      variety_id TEXT NOT NULL,
      unit_price_cents INTEGER NOT NULL,
      payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','mpesa','credit')),
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      total_amount_cents INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(shop_id, business_date, variety_id, unit_price_cents, payment_method)
    )`),
    db.prepare(`INSERT INTO nursery_daily_sales
      (id, shop_id, business_date, variety_id, unit_price_cents, payment_method, quantity, total_amount_cents, created_at, updated_at)
      SELECT id, shop_id, business_date, variety_id, unit_price_cents, payment_method, quantity, total_amount_cents, created_at, updated_at
      FROM nursery_daily_sales_v1`),
    db.prepare("DROP TABLE nursery_daily_sales_v1"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_nursery_sales_shop_date ON nursery_daily_sales(shop_id, business_date)"),
    db.prepare("ALTER TABLE nursery_entry_requests ADD COLUMN debt_id TEXT"),
    db.prepare(`CREATE TABLE IF NOT EXISTS nursery_customer_daily_sales (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      business_date TEXT NOT NULL,
      customer_key TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL DEFAULT '',
      variety_id TEXT NOT NULL,
      unit_price_cents INTEGER NOT NULL,
      payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','mpesa','credit')),
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      total_amount_cents INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(shop_id, business_date, customer_key, variety_id, unit_price_cents, payment_method)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_nursery_customer_sales_shop_date ON nursery_customer_daily_sales(shop_id, business_date)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_nursery_customer_sales_shop_customer ON nursery_customer_daily_sales(shop_id, customer_key, business_date)"),
    db.prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)")
      .bind(NURSERY_CUSTOMER_MARKER, new Date().toISOString()),
  ]);
}


async function ensureNurseryIndividualEntries(db: D1Database, appliedKeys: Set<string>): Promise<void> {
  if (appliedKeys.has(NURSERY_ENTRIES_MARKER)) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS nursery_sale_entries (id TEXT PRIMARY KEY, request_id TEXT NOT NULL, shop_id TEXT NOT NULL, business_date TEXT NOT NULL, variety_id TEXT NOT NULL, variety_name TEXT NOT NULL, customer_name TEXT NOT NULL DEFAULT '', customer_phone TEXT NOT NULL DEFAULT '', quantity INTEGER NOT NULL CHECK(quantity > 0), unit_price_cents INTEGER NOT NULL, total_amount_cents INTEGER NOT NULL, payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','mpesa','credit')), debt_id TEXT, created_at TEXT NOT NULL, UNIQUE(shop_id, request_id))"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_nursery_entries_shop_date ON nursery_sale_entries(shop_id, business_date, created_at DESC)"),
    db.prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)").bind(NURSERY_ENTRIES_MARKER, new Date().toISOString()),
  ]);
}

/** Add transaction grouping for multi-variety nursery receipts. */
async function ensureNurseryTransactions(db: D1Database, appliedKeys: Set<string>): Promise<void> {
  const markerKey = "nursery_transaction_grouping_v1";
  if (appliedKeys.has(markerKey)) return;
  const columns = await db.prepare("PRAGMA table_info(nursery_sale_entries)").all<{ name: string }>();
  if (!(columns.results ?? []).some(column => column.name === "transaction_id")) {
    try {
      await db.prepare("ALTER TABLE nursery_sale_entries ADD COLUMN transaction_id TEXT").run();
    } catch (error) {
      const refreshed = await db.prepare("PRAGMA table_info(nursery_sale_entries)").all<{ name: string }>();
      if (!(refreshed.results ?? []).some(column => column.name === "transaction_id")) throw error;
    }
  }
  await db.batch([
    db.prepare("CREATE INDEX IF NOT EXISTS idx_nursery_entries_shop_transaction ON nursery_sale_entries(shop_id, transaction_id)"),
    db.prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)")
      .bind(markerKey, new Date().toISOString()),
  ]);
}

/** Add shop-defined categories without rewriting historical sales aggregates. */
async function ensureNurseryCategories(db: D1Database, appliedKeys: Set<string>): Promise<void> {
  if (appliedKeys.has(NURSERY_CATEGORY_MARKER)) return;

  try {
    await db.prepare("ALTER TABLE nursery_varieties ADD COLUMN category TEXT NOT NULL DEFAULT 'Uncategorized'").run();
  } catch {
    // Newer installs create the column with the base table; older installs add it here.
  }
  const columns = await db.prepare("PRAGMA table_info(nursery_varieties)").all<{ name: string }>();
  if (!(columns.results ?? []).some(column => column.name === "category")) {
    throw new Error("Could not add nursery variety category column");
  }
  await db.batch([
    db.prepare("CREATE INDEX IF NOT EXISTS idx_nursery_varieties_shop_category ON nursery_varieties(shop_id, category COLLATE NOCASE)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_nursery_varieties_shop_name ON nursery_varieties(shop_id, name COLLATE NOCASE)"),
    db.prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)")
      .bind(NURSERY_CATEGORY_MARKER, new Date().toISOString()),
  ]);
}

/** Track nursery stock by supplier and preserve a ledger for sale proceeds/debt offsets. */
async function ensureNurserySupplierTracking(db: D1Database, appliedKeys: Set<string>): Promise<void> {
  if (appliedKeys.has(NURSERY_SUPPLIER_MARKER)) return;

  const ensureColumn = async (table: string, name: string, statement: string) => {
    const columns = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
    if ((columns.results ?? []).some(column => column.name === name)) return;
    try {
      await db.prepare(statement).run();
    } catch (error) {
      const refreshed = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
      if (!(refreshed.results ?? []).some(column => column.name === name)) throw error;
    }
  };

  await ensureColumn("suppliers", "customer_id", "ALTER TABLE suppliers ADD COLUMN customer_id TEXT");
  await ensureColumn("nursery_sale_entries", "source_supplier_id", "ALTER TABLE nursery_sale_entries ADD COLUMN source_supplier_id TEXT");
  await ensureColumn("nursery_sale_entries", "source_supplier_name", "ALTER TABLE nursery_sale_entries ADD COLUMN source_supplier_name TEXT");

  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS nursery_supplier_receipts (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      shop_id TEXT NOT NULL,
      supplier_id TEXT NOT NULL,
      variety_id TEXT NOT NULL,
      variety_name TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      received_at TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(shop_id, request_id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS nursery_supplier_ledger (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      supplier_id TEXT NOT NULL,
      sale_entry_id TEXT,
      entry_type TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 0,
      variety_name TEXT NOT NULL DEFAULT '',
      debt_id TEXT,
      debt_payment_id TEXT,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_nursery_supplier_receipts_stock ON nursery_supplier_receipts(shop_id, supplier_id, variety_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_nursery_supplier_receipts_history ON nursery_supplier_receipts(shop_id, supplier_id, received_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_nursery_supplier_ledger_history ON nursery_supplier_ledger(shop_id, supplier_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_nursery_supplier_ledger_sale ON nursery_supplier_ledger(shop_id, sale_entry_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_nursery_entries_source_stock ON nursery_sale_entries(shop_id, source_supplier_id, variety_id)"),
    db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_nursery_supplier_sale_proceeds_once
      ON nursery_supplier_ledger(sale_entry_id, entry_type)
      WHERE sale_entry_id IS NOT NULL AND entry_type = 'sale_proceeds'`),
    db.prepare(`CREATE TRIGGER IF NOT EXISTS nursery_source_stock_guard
      BEFORE INSERT ON nursery_sale_entries
      WHEN NEW.source_supplier_id IS NOT NULL
      BEGIN
        SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM suppliers
          WHERE id = NEW.source_supplier_id AND shop_id = NEW.shop_id
        ) THEN RAISE(ABORT, 'Invalid nursery supplier source') END;
        SELECT CASE WHEN
          COALESCE((
            SELECT SUM(quantity) FROM nursery_supplier_receipts
            WHERE shop_id = NEW.shop_id AND supplier_id = NEW.source_supplier_id AND variety_id = NEW.variety_id
          ), 0) - COALESCE((
            SELECT SUM(quantity) FROM nursery_sale_entries
            WHERE shop_id = NEW.shop_id AND source_supplier_id = NEW.source_supplier_id AND variety_id = NEW.variety_id
          ), 0) < NEW.quantity
        THEN RAISE(ABORT, 'Insufficient nursery supplier stock') END;
      END`),
    db.prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)")
      .bind(NURSERY_SUPPLIER_MARKER, new Date().toISOString()),
  ]);
}

/** Keep unread notification totals current without rescanning the full list. */
async function ensureNotificationReadModel(db: D1Database, appliedKeys: Set<string>): Promise<void> {
  if (appliedKeys.has(NOTIFICATION_COUNTER_MARKER)) return;

  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS notification_unread_counts (
      shop_id TEXT PRIMARY KEY,
      unread_count INTEGER NOT NULL DEFAULT 0 CHECK(unread_count >= 0)
    )`),
    db.prepare(`INSERT OR REPLACE INTO notification_unread_counts (shop_id, unread_count)
      SELECT shop_id, COUNT(*) FROM notifications WHERE is_read = 0 GROUP BY shop_id`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_notifications_product_type_read ON notifications(product_id, type, is_read)"),
    db.prepare(`CREATE TRIGGER IF NOT EXISTS notifications_unread_count_insert
      AFTER INSERT ON notifications
      WHEN NEW.is_read = 0
      BEGIN
        INSERT OR IGNORE INTO notification_unread_counts (shop_id, unread_count) VALUES (NEW.shop_id, 0);
        UPDATE notification_unread_counts SET unread_count = unread_count + 1 WHERE shop_id = NEW.shop_id;
      END`),
    db.prepare(`CREATE TRIGGER IF NOT EXISTS notifications_unread_count_update
      AFTER UPDATE OF shop_id, is_read ON notifications
      WHEN OLD.shop_id != NEW.shop_id OR OLD.is_read != NEW.is_read
      BEGIN
        UPDATE notification_unread_counts
          SET unread_count = MAX(0, unread_count - CASE WHEN OLD.is_read = 0 THEN 1 ELSE 0 END)
          WHERE shop_id = OLD.shop_id;
        INSERT OR IGNORE INTO notification_unread_counts (shop_id, unread_count) VALUES (NEW.shop_id, 0);
        UPDATE notification_unread_counts
          SET unread_count = unread_count + CASE WHEN NEW.is_read = 0 THEN 1 ELSE 0 END
          WHERE shop_id = NEW.shop_id;
      END`),
    db.prepare(`CREATE TRIGGER IF NOT EXISTS notifications_unread_count_delete
      AFTER DELETE ON notifications
      WHEN OLD.is_read = 0
      BEGIN
        UPDATE notification_unread_counts
          SET unread_count = MAX(0, unread_count - 1)
          WHERE shop_id = OLD.shop_id;
      END`),
    db.prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)")
      .bind(NOTIFICATION_COUNTER_MARKER, new Date().toISOString()),
  ]);
}

/** Keep the shared customer table compatible with nursery and CRM writes. */
async function ensureCustomerSchema(db: D1Database, appliedKeys: Set<string>): Promise<void> {
  if (appliedKeys.has(CUSTOMER_SCHEMA_MARKER)) return;

  const hasColumn = async (columnName: string): Promise<boolean> => {
    const columns = await db.prepare("PRAGMA table_info(customers)").all<{ name: string }>();
    return (columns.results ?? []).some(column => column.name === columnName);
  };

  const ensureColumn = async (columnName: string, statement: string): Promise<void> => {
    if (await hasColumn(columnName)) return;
    try {
      await db.prepare(statement).run();
    } catch (error) {
      // Another cold Worker isolate may have added the column concurrently.
      if (!(await hasColumn(columnName))) throw error;
    }
  };

  await ensureColumn("credit_limit", "ALTER TABLE customers ADD COLUMN credit_limit REAL");
  await ensureColumn(
    "updated_at",
    "ALTER TABLE customers ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''",
  );
  await db.prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)")
    .bind(CUSTOMER_SCHEMA_MARKER, new Date().toISOString()).run();
}

/** One-time indexes for hot debt/report/sale joins to prevent table scans as data grows. */
async function ensurePerfIndexes(db: D1Database, appliedKeys: Set<string>): Promise<void> {
  if (appliedKeys.has(PERF_INDEXES_MARKER)) return;

  await db.batch([
    db.prepare("CREATE INDEX IF NOT EXISTS idx_debts_sale ON debts(sale_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_debt_payments_paid_at ON debt_payments(paid_at)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_sales_shop_deleted_date ON sales(shop_id, is_deleted, created_at)"),
    db.prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)")
      .bind(PERF_INDEXES_MARKER, new Date().toISOString()),
  ]);
}

/** Nursery owner auto-sync settings, idempotent posting log, and debt credit indexes. */
async function ensureNurseryOwnerAutoSync(db: D1Database, appliedKeys: Set<string>): Promise<void> {
  if (appliedKeys.has(NURSERY_AUTOSYNC_MARKER)) return;

  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS nursery_auto_sync (
      shop_id TEXT PRIMARY KEY REFERENCES shops(id),
      enabled INTEGER NOT NULL DEFAULT 0,
      owner_customer_name TEXT NOT NULL DEFAULT 'Nursery',
      owner_customer_phone TEXT NOT NULL DEFAULT '',
      commission_pct REAL NOT NULL DEFAULT 0,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS nursery_auto_postings (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      source_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      gross_cents INTEGER NOT NULL,
      net_cents INTEGER NOT NULL,
      commission_pct REAL NOT NULL DEFAULT 0,
      debt_payment_id TEXT,
      debt_id TEXT,
      details_json TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(shop_id, source_key)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_nursery_auto_postings_shop_created ON nursery_auto_postings(shop_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_debts_shop_status_balance ON debts(shop_id, status, balance)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_debts_shop_notes ON debts(shop_id, notes)"),
    db.prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)")
      .bind(NURSERY_AUTOSYNC_MARKER, new Date().toISOString()),
  ]);
}

/**
 * D1 Free Tier index + materialized per-shop summary table migration:
 *   - `idx_nursery_entries_shop_debt` eliminates the correlated O(N*M) scan in paidCreditDebtCents
 *   - Partial indexes on `debts` (`idx_debts_shop_paid_notes`, `idx_debts_shop_credit`) &
 *     `debt_payments` (`idx_debt_payments_plant_links`, `idx_debt_payments_reversal`,
 *     `idx_debt_payments_paid_at_debt`) avoid full-shop scans
 *   - `nursery_shop_totals` caches collected plant totals in 1 single D1 row per shop
 *   - Backfills existing shops once during migration
 */
async function ensureNurseryPerfD1Opt(db: D1Database, appliedKeys: Set<string>): Promise<void> {
  const hasBaseMarker = appliedKeys.has(NURSERY_PERF_D1_OPT_MARKER);
  const hasCasMarker = appliedKeys.has(NURSERY_PERF_D1_OPT_CAS_MARKER);
  if (hasBaseMarker && hasCasMarker) return;

  if (!hasBaseMarker) {
    await db.batch([
      db.prepare(
        "CREATE INDEX IF NOT EXISTS idx_nursery_entries_shop_debt ON nursery_sale_entries(shop_id, debt_id) WHERE debt_id IS NOT NULL",
      ),
      db.prepare(
        "CREATE INDEX IF NOT EXISTS idx_debts_shop_paid_notes ON debts(shop_id, notes) WHERE status != 'cancelled' AND amount_paid > 0",
      ),
      db.prepare(
        "CREATE INDEX IF NOT EXISTS idx_debts_shop_credit ON debts(shop_id, created_at) WHERE status != 'cancelled' AND balance < 0",
      ),
      db.prepare(
        "CREATE INDEX IF NOT EXISTS idx_debt_payments_reversal ON debt_payments(debt_id, payment_type, reversal_of_id)",
      ),
      db.prepare(
        "CREATE INDEX IF NOT EXISTS idx_debt_payments_paid_at_debt ON debt_payments(paid_at, debt_id, amount)",
      ),
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_debt_payments_plant_links ON debt_payments(debt_id, paid_at)
         WHERE payment_type != 'reversal'
           AND (
             (amount > 0 AND (
               INSTR(LOWER(COALESCE(note, '')), '[plant-settle:') > 0
               OR (TRIM(COALESCE(recorded_by, '')) = 'Nursery' AND INSTR(LOWER(COALESCE(note, '')), 'nursery supplier') > 0)
             ))
             OR INSTR(LOWER(COALESCE(note, '')), '[plant-settle-adj:') > 0
           )`,
      ),
      db.prepare(
        "CREATE INDEX IF NOT EXISTS idx_nursery_supplier_receipts_variety ON nursery_supplier_receipts(shop_id, variety_id, supplier_id)",
      ),
      db.prepare(`CREATE TABLE IF NOT EXISTS nursery_shop_totals (
        shop_id TEXT PRIMARY KEY REFERENCES shops(id),
        collected_till_cents INTEGER NOT NULL DEFAULT 0,
        credit_sales_cents INTEGER NOT NULL DEFAULT 0,
        paid_credit_debt_cents INTEGER NOT NULL DEFAULT 0,
        settled_net_cents INTEGER NOT NULL DEFAULT 0,
        settled_gross_cents INTEGER NOT NULL DEFAULT 0,
        has_initial_sweep INTEGER NOT NULL DEFAULT 0,
        settlement_count INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 0,
        is_stale INTEGER NOT NULL DEFAULT 0,
        reconciled_at TEXT,
        updated_at TEXT NOT NULL
      )`),
    ]);
  }

  // Upgrade existing pre-CAS nursery_shop_totals tables idempotently without re-running backfill.
  try {
    const { results } = await db.prepare("PRAGMA table_info(nursery_shop_totals)").all<{ name: string }>();
    const columns = new Set((results ?? []).map((row) => row.name));
    if (columns.size > 0 && !columns.has("version")) {
      await db.prepare("ALTER TABLE nursery_shop_totals ADD COLUMN version INTEGER NOT NULL DEFAULT 0").run();
    }
  } catch { /* table already has version or not yet accessible */ }

  if (!hasBaseMarker) {
    // Historical backfill for all existing shops using the indexed source queries.
    const shopsResult = await db.prepare("SELECT id FROM shops").all<{ id: string }>();
    for (const shop of shopsResult.results ?? []) {
      if (shop?.id) {
        await refreshNurseryShopTotals(db, undefined, shop.id);
      }
    }
  }

  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)")
      .bind(NURSERY_PERF_D1_OPT_MARKER, now),
    db
      .prepare("INSERT OR IGNORE INTO app_migrations (key, applied_at) VALUES (?, ?)")
      .bind(NURSERY_PERF_D1_OPT_CAS_MARKER, now),
  ]);
}

async function runBootstrapD1(db: D1Database): Promise<void> {
  // Cloudflare may execute this module in many short-lived isolates. Load all
  // applied migration keys in ONE single query instead of 10 sequential probes,
  // and skip all DDL statements once markers are recorded.
  const appliedKeys = new Set<string>();
  try {
    const { results } = await db.prepare("SELECT key FROM app_migrations").all<{ key: string }>();
    for (const row of results ?? []) {
      if (row?.key) appliedKeys.add(row.key);
    }
  } catch {
    // app_migrations is absent only on an uninitialized/legacy database.
  }

  if (appliedKeys.has(BOOTSTRAP_MARKER)) {
    await ensureQuotationInvoiceColumns(db, appliedKeys);
    await ensureNurseryRegister(db, appliedKeys);
    await ensureNurseryCustomerCredit(db, appliedKeys);
    await ensureNurseryIndividualEntries(db, appliedKeys);
    await ensureNurseryTransactions(db, appliedKeys);
    await ensureNurseryCategories(db, appliedKeys);
    await ensureNurserySupplierTracking(db, appliedKeys);
    await ensureNotificationReadModel(db, appliedKeys);
    await ensureCustomerSchema(db, appliedKeys);
    await ensurePerfIndexes(db, appliedKeys);
    await ensureNurseryOwnerAutoSync(db, appliedKeys);
    await ensureNurseryPerfD1Opt(db, appliedKeys);
    bootstrapped = true;
    return;
  }

  const statements = BOOTSTRAP_SQL.split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && (s.toUpperCase().startsWith("CREATE") || s.toUpperCase().startsWith("INSERT")));

  // Run all CREATE TABLE/INDEX statements as a single batched D1 request (faster cold start)
  try {
    await db.batch(statements.map((s) => db.prepare(s)));
  } catch {
    // Fallback: individual statements (handles tables that already exist)
    for (const stmt of statements) {
      try { await db.prepare(stmt).run(); } catch { /* already exists */ }
    }
  }

  const MIGRATIONS = [
    // Durable marker table: unlike the module-level bootstrapped flag, this
    // coordinates one-time work across all Cloudflare Worker isolates.
    "CREATE TABLE IF NOT EXISTS app_migrations (key TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
    "ALTER TABLE scan_sessions ADD COLUMN image_url TEXT",
    "ALTER TABLE scan_sessions ADD COLUMN r2_key TEXT",
    "ALTER TABLE scan_sessions ADD COLUMN archived_at TEXT",
    "ALTER TABLE price_history ADD COLUMN changed_at TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE price_history ADD COLUMN created_at TEXT",
    "ALTER TABLE shops ADD COLUMN gemini_api_key TEXT",
    "ALTER TABLE shops ADD COLUMN groq_api_key TEXT",
    "ALTER TABLE products ADD COLUMN expiry_date TEXT",
    "ALTER TABLE products ADD COLUMN product_type TEXT NOT NULL DEFAULT 'normal'",
    "ALTER TABLE products ADD COLUMN allow_decimals INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE sales ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'cash'",
    "ALTER TABLE debt_payments ADD COLUMN payment_type TEXT NOT NULL DEFAULT 'payment'",
    "ALTER TABLE debt_payments ADD COLUMN reversal_of_id TEXT",
    "ALTER TABLE debt_payments ADD COLUMN note TEXT",
    "ALTER TABLE debts ADD COLUMN items_json TEXT",
    // D1 indexes — added after initial deployment; CREATE INDEX IF NOT EXISTS is idempotent
    "CREATE INDEX IF NOT EXISTS idx_products_shop_active ON products(shop_id, is_active)",
    "CREATE INDEX IF NOT EXISTS idx_products_shop ON products(shop_id)",
    "CREATE INDEX IF NOT EXISTS idx_products_shop_updated_at ON products(shop_id, updated_at)",
    "CREATE INDEX IF NOT EXISTS idx_sales_shop_date ON sales(shop_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_sales_date ON sales(created_at)",
    "CREATE INDEX IF NOT EXISTS idx_sale_items_sale ON sale_items(sale_id)",
    "CREATE INDEX IF NOT EXISTS idx_sale_items_product ON sale_items(product_id)",
    "CREATE INDEX IF NOT EXISTS idx_debts_shop_status ON debts(shop_id, status)",
    "CREATE INDEX IF NOT EXISTS idx_debts_shop_date ON debts(shop_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_debt_payments_debt ON debt_payments(debt_id)",
    "CREATE INDEX IF NOT EXISTS idx_inventory_product_date ON inventory_movements(product_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_notifications_shop_read ON notifications(shop_id, is_read)",
    "CREATE INDEX IF NOT EXISTS idx_notifications_shop_date ON notifications(shop_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_audit_shop_date ON audit_log(shop_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_price_history_product ON price_history(product_id)",
    "CREATE INDEX IF NOT EXISTS idx_product_aliases_product ON product_aliases(product_id)",
    "CREATE INDEX IF NOT EXISTS idx_suppliers_shop ON suppliers(shop_id)",
    `CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      keys_p256dh TEXT NOT NULL,
      keys_auth TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    // Customer returns table
    `CREATE TABLE IF NOT EXISTS sale_returns (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      sale_id TEXT NOT NULL,
      items_json TEXT NOT NULL,
      total_refund REAL NOT NULL,
      reason TEXT,
      processed_by TEXT,
      created_at TEXT NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS idx_sale_returns_sale ON sale_returns(sale_id)",
    "CREATE INDEX IF NOT EXISTS idx_sale_returns_shop ON sale_returns(shop_id, created_at)",
    "ALTER TABLE scan_sessions ADD COLUMN supplier_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_scan_sessions_supplier ON scan_sessions(supplier_id)",
    "CREATE INDEX IF NOT EXISTS idx_scan_sessions_shop_date ON scan_sessions(shop_id, created_at)",
    // Quotation builder feature
    "ALTER TABLE shops ADD COLUMN owner_name TEXT",
    "ALTER TABLE shops ADD COLUMN address TEXT",
    "ALTER TABLE shops ADD COLUMN email TEXT",
    `CREATE TABLE IF NOT EXISTS quotations (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      quote_number TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL DEFAULT '',
      customer_email TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      notes TEXT,
      valid_until TEXT,
      subtotal REAL NOT NULL DEFAULT 0,
      discount_amount REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      items_json TEXT NOT NULL DEFAULT '[]',
      invoice_number TEXT,
      invoice_issued_at TEXT,
      invoice_snapshot_json TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS idx_quotations_shop_date ON quotations(shop_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_quotations_shop_status ON quotations(shop_id, status)",
    // Customer accounts (CRM)
    `CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      email TEXT,
      notes TEXT,
      credit_limit REAL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS idx_customers_shop ON customers(shop_id)",
    "CREATE INDEX IF NOT EXISTS idx_customers_shop_name ON customers(shop_id, name)",
    // FTS5 product search was replaced by the products-table LIKE search.
    // Remove the old virtual table and triggers so future cold starts cannot
    // recreate the write multiplier.
    "DROP TRIGGER IF EXISTS products_fts_insert",
    "DROP TRIGGER IF EXISTS products_fts_update",
    "DROP TRIGGER IF EXISTS products_fts_delete",
    "DROP TABLE IF EXISTS products_fts",
  ];
  for (const m of MIGRATIONS) {
    try { await db.prepare(m).run(); } catch { /* already exists or not applicable */ }
  }

  // ── Fix old quotations schema (has extra NOT NULL columns: type, customer_address, updated_at)
  // that break Drizzle inserts. Detect via PRAGMA table_info, then recreate correctly.
  try {
    const { results: colInfo } = await db.prepare("PRAGMA table_info(quotations)").all();
    const colNames = (colInfo as Array<{ name: string }>).map(c => c.name);
    const hasOldSchema = colNames.includes("updated_at") || colNames.includes("type") || colNames.includes("customer_address");
    if (hasOldSchema) {
      // Back up existing rows
      const { results: oldRows } = await db.prepare("SELECT * FROM quotations").all();
      // Recreate with correct schema via rename trick
      await db.prepare(`CREATE TABLE IF NOT EXISTS quotations_new (
        id TEXT PRIMARY KEY,
        shop_id TEXT NOT NULL,
        quote_number TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        customer_phone TEXT NOT NULL DEFAULT '',
        customer_email TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        notes TEXT,
        valid_until TEXT,
        subtotal REAL NOT NULL DEFAULT 0,
        discount_amount REAL NOT NULL DEFAULT 0,
        total REAL NOT NULL DEFAULT 0,
        items_json TEXT NOT NULL DEFAULT '[]',
        invoice_number TEXT,
        invoice_issued_at TEXT,
        invoice_snapshot_json TEXT,
        created_by TEXT,
        created_at TEXT NOT NULL
      )`).run();
      // Migrate existing rows
      for (const q of (oldRows as any[])) {
        try {
          await db.prepare(`INSERT OR IGNORE INTO quotations_new
            (id,shop_id,quote_number,customer_name,customer_phone,customer_email,status,notes,valid_until,subtotal,discount_amount,total,items_json,created_by,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .bind(q.id, q.shop_id, q.quote_number, q.customer_name,
              q.customer_phone ?? "", q.customer_email ?? null, q.status ?? "draft",
              q.notes ?? null, q.valid_until ?? null, q.subtotal ?? 0,
              q.discount_amount ?? q.discount ?? 0, q.total ?? 0,
              q.items_json ?? "[]", q.created_by ?? null, q.created_at)
            .run();
        } catch { /* skip bad rows */ }
      }
      await db.prepare("DROP TABLE quotations").run();
      await db.prepare("ALTER TABLE quotations_new RENAME TO quotations").run();
      try { await db.prepare("CREATE INDEX IF NOT EXISTS idx_quotations_shop_date ON quotations(shop_id, created_at)").run(); } catch {}
      try { await db.prepare("CREATE INDEX IF NOT EXISTS idx_quotations_shop_status ON quotations(shop_id, status)").run(); } catch {}
    }
  } catch { /* quotations table may not exist yet — safe to skip */ }

  // Invoice issuance is an additive migration; keep this after the legacy
  // quotation-table repair above, which may recreate the table.
  await ensureQuotationInvoiceColumns(db, appliedKeys);
  await ensureNurseryRegister(db, appliedKeys);
  await ensureNurseryCustomerCredit(db, appliedKeys);
  await ensureNurseryIndividualEntries(db, appliedKeys);
  await ensureNurseryTransactions(db, appliedKeys);
  await ensureNurseryCategories(db, appliedKeys);
  await ensureNurserySupplierTracking(db, appliedKeys);
  await ensureNotificationReadModel(db, appliedKeys);
  await ensureCustomerSchema(db, appliedKeys);
  await ensurePerfIndexes(db, appliedKeys);
  await ensureNurseryOwnerAutoSync(db, appliedKeys);
  await ensureNurseryPerfD1Opt(db, appliedKeys);

  // Only mark the schema work complete after all bootstrap/migration steps
  // above have been attempted. Future isolates do one single app_migrations
  // read and skip every DDL statement.
  await db
    .prepare("INSERT OR REPLACE INTO app_migrations (key, applied_at) VALUES (?, ?)")
    .bind(BOOTSTRAP_MARKER, new Date().toISOString())
    .run();

  const { results } = await db.prepare("SELECT COUNT(*) as n FROM shops").all();
  const shopCount = Number((results as Array<{ n: number }>)[0]?.n ?? 0);

  if (shopCount === 0) {
    const now = new Date().toISOString();
    const [ownerHash, cashierHash] = await Promise.all([hashPin("1234"), hashPin("5678")]);
    await db.prepare(
      `INSERT INTO shops (id, name, owner_pin_hash, cashier_pin_hash, owner_whatsapp, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(SHOP_A_ID, "GreenLink Farm Supplies", ownerHash, cashierHash, "+254700000000", now).run();
    await db.prepare(
      `INSERT INTO shops (id, name, owner_pin_hash, cashier_pin_hash, owner_whatsapp, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(SHOP_B_ID, "Sunrise Agrovet", ownerHash, cashierHash, null, now).run();
    // Default shops seeded — PINs intentionally omitted from logs
  }

  bootstrapped = true;
}

async function bootstrapD1(db: D1Database): Promise<void> {
  if (bootstrapped) return;
  if (!bootPromise) {
    bootPromise = runBootstrapD1(db).catch((err) => {
      bootPromise = null;
      throw err;
    });
  }
  await bootPromise;
}

async function archiveOldSessions(db: D1Database): Promise<void> {
  const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
  const now = new Date().toISOString();
  await db.prepare(
    "UPDATE scan_sessions SET archived_at = ? WHERE archived_at IS NULL AND created_at < ?"
  ).bind(now, cutoff).run();
}

// ── Monthly data pruning — keeps D1 under the free 5 GB limit indefinitely ──
// Strategy:
//   • Sales + sale_items + debts + debt_payments → NEVER deleted (financial records)
//   • audit_log          → keep 365 days  (compliance window)
//   • notifications      → keep 180 days read, 365 days unread
//   • inventory_movements→ keep 2 years
//   • price_history      → keep 2 years
//   • scan_sessions      → hard-delete archived ones after 90 days
//   • quotations         → delete rejected/expired after 180 days
//   • push_subscriptions → delete stale endpoints after 365 days
async function pruneOldData(db: D1Database): Promise<Record<string, number>> {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const ago = (days: number) => new Date(now - days * day).toISOString();

  const results: Record<string, number> = {};

  const steps: Array<{ name: string; sql: string; params: string[] }> = [
    {
      name: "nursery_entry_requests",
      sql: "DELETE FROM nursery_entry_requests WHERE created_at < ?",
      params: [ago(30)],
    },
    {
      name: "audit_log",
      sql: "DELETE FROM audit_log WHERE created_at < ?",
      params: [ago(365)],
    },
    {
      name: "notifications_read",
      sql: "DELETE FROM notifications WHERE is_read = 1 AND created_at < ?",
      params: [ago(180)],
    },
    {
      name: "notifications_old",
      sql: "DELETE FROM notifications WHERE created_at < ?",
      params: [ago(365)],
    },
    {
      name: "inventory_movements",
      sql: "DELETE FROM inventory_movements WHERE created_at < ?",
      params: [ago(730)],
    },
    {
      name: "price_history",
      sql: "DELETE FROM price_history WHERE changed_at < ? AND changed_at != ''",
      params: [ago(730)],
    },
    {
      name: "scan_sessions",
      sql: "DELETE FROM scan_sessions WHERE archived_at IS NOT NULL AND created_at < ?",
      params: [ago(90)],
    },
    {
      name: "quotations_expired",
      sql: "DELETE FROM quotations WHERE status IN ('rejected','expired') AND created_at < ?",
      params: [ago(180)],
    },
    {
      name: "push_subscriptions",
      sql: "DELETE FROM push_subscriptions WHERE created_at < ?",
      params: [ago(365)],
    },
  ];

  for (const step of steps) {
    try {
      const r = await db.prepare(step.sql).bind(...step.params).run();
      results[step.name] = r.meta?.changes ?? 0;
    } catch (err) {
      console.error(`[prune] ${step.name} failed:`, err);
      results[step.name] = -1;
    }
  }

  return results;
}

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// CORS is intentionally open (*) — the Worker is called from Replit dev proxy,
// Vercel frontend, and the installed PWA (which has no predictable origin).
// All sensitive routes are protected by Bearer token auth middleware.
app.use("*", cors({
  origin: "*",
  allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization", "If-None-Match"],
  exposeHeaders: ["ETag", "X-Product-Catalog-Version"],
}));

app.use("*", async (c, next) => {
  try { await bootstrapD1(c.env.DB); } catch (err) { console.error("[boot] error:", err); }
  await next();
  if (c.req.method === "GET") {
    const urlPath = new URL(c.req.url).pathname;
    const isPublic = urlPath === "/api/shops" || urlPath.startsWith("/api/healthz");
    if (isPublic) {
      c.res.headers.set("Cache-Control", "public, max-age=120, stale-while-revalidate=300");
    } else {
      // Authenticated data is mutable and shared across devices. Letting a
      // browser/PWA reuse a cached GET here can conceal a completed write even
      // when the next request reaches the Worker.
      c.res.headers.set("Cache-Control", "private, no-store");
    }
  } else {
    c.res.headers.set("Cache-Control", "no-store");
  }
});

app.onError((err, c) => {
  console.error("[error]", c.req.method, new URL(c.req.url).pathname, err?.message ?? err);
  return c.json({ error: "Internal server error", message: err?.message ?? "Unknown error" }, 500);
});

app.route("/api", router);
app.all("*", (c) => c.json({ error: "Not found" }, 404));

export default {
  fetch: app.fetch.bind(app),
  async scheduled(_ctrl: ScheduledController, env: Env, _ctx: ExecutionContext) {
    try { await archiveOldSessions(env.DB); } catch (err) { console.error("[cron] archive:", err); }
    try {
      const pruned = await pruneOldData(env.DB);
      console.log("[cron] prune complete:", JSON.stringify(pruned));
    } catch (err) {
      console.error("[cron] prune failed:", err);
    }
  },
};
