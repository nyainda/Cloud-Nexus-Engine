/**
 * Node.js development server for Replit.
 * Adapts the Cloudflare Worker app to run locally using:
 *  - better-sqlite3 as a D1Database shim
 *  - An in-memory Map as a KVNamespace shim
 *  - @hono/node-server as the HTTP runtime
 */

import { serve } from "@hono/node-server";
import Database from "better-sqlite3";
import path from "path";
import fs from "fs";
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Env, Variables } from "./types";
import { hashPin } from "./lib/auth";
import { BOOTSTRAP_SQL } from "./lib/bootstrap-sql";
import router from "./routes";

// ── Data directory ──────────────────────────────────────────────────────────
// DATA_DIR env var is set relative to the workspace root. pnpm changes CWD to
// the package directory, so we must resolve relative paths from the workspace
// root (3 levels up: src → package → artifacts → workspace).
const __srcDir = path.dirname(new URL(import.meta.url).pathname);
const _workspaceRoot = path.resolve(__srcDir, "..", "..", "..");
const DATA_DIR = process.env.DATA_DIR
  ? path.isAbsolute(process.env.DATA_DIR)
    ? process.env.DATA_DIR
    : path.resolve(_workspaceRoot, process.env.DATA_DIR)
  : path.join(path.resolve(__srcDir, ".."), "data");
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = path.join(DATA_DIR, "greenlink.db");

// ── SQLite → D1Database shim ────────────────────────────────────────────────
function makeD1(sqliteDb: Database.Database): D1Database {
  function runStatement(sql: string, params: unknown[]): D1PreparedStatement {
    const statement = {
      bind(...args: unknown[]) {
        return runStatement(sql, args);
      },
      async run() {
        try {
          const stmt = sqliteDb.prepare(sql);
          const info = stmt.run(...(params as any[]));
          return {
            success: true,
            meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
            results: [],
          } as any;
        } catch (err) {
          throw err;
        }
      },
      async first<T = unknown>(col?: string) {
        const stmt = sqliteDb.prepare(sql);
        const row = stmt.get(...(params as any[])) as any;
        if (col !== undefined) return row ? row[col] : null;
        return (row ?? null) as T | null;
      },
      async all<T = unknown>() {
        const stmt = sqliteDb.prepare(sql);
        const rows = stmt.all(...(params as any[])) as T[];
        return { success: true, results: rows, meta: {} } as any;
      },
      async raw<T = unknown[]>() {
        const stmt = sqliteDb.prepare(sql);
        const rows = (stmt.all(...(params as any[])) as any[]).map((r) => Object.values(r));
        return rows as T[];
      },
    } as D1PreparedStatement;
    Object.assign(statement, { __sqliteSql: sql, __sqliteParams: params });
    return statement;
  }

  const d1: D1Database = {
    prepare(sql: string) {
      return runStatement(sql, []);
    },
    async batch(statements: D1PreparedStatement[]) {
      // Match D1's all-or-nothing batch semantics in local development. Running
      // each statement independently and swallowing errors can leave a debt
      // without its sale (or vice versa), making local behavior differ from CF.
      const transaction = sqliteDb.transaction(() =>
        statements.map((statement) => {
          const { __sqliteSql, __sqliteParams } = statement as any;
          const info = sqliteDb.prepare(__sqliteSql).run(...__sqliteParams);
          return {
            success: true as const,
            meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
            results: [],
          };
        }),
      );
      return transaction() as any;
    },
    async dump() {
      return new ArrayBuffer(0);
    },
    async exec(sql: string) {
      const stmts = sql
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      let count = 0;
      for (const s of stmts) {
        try {
          sqliteDb.prepare(s).run();
          count++;
        } catch {
          /* skip errors */
        }
      }
      return { count, duration: 0 } as D1ExecResult;
    },
    // withSession is a newer D1 API (Sessions API for read replication).
    // Not used in this app — stub satisfies the D1Database type contract.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    withSession(_token?: any): any {
      return this;
    },
  };
  return d1;
}

// ── KVNamespace shim (in-memory with TTL) ──────────────────────────────────
interface KVEntry { value: string; exp: number | null }

function makeKV(): KVNamespace {
  const store = new Map<string, KVEntry>();

  function isExpired(entry: KVEntry) {
    return entry.exp !== null && Date.now() > entry.exp;
  }

  return {
    async get(key: string) {
      const entry = store.get(key);
      if (!entry || isExpired(entry)) {
        store.delete(key);
        return null;
      }
      return entry.value;
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number; expiration?: number }) {
      let exp: number | null = null;
      if (opts?.expirationTtl) exp = Date.now() + opts.expirationTtl * 1000;
      else if (opts?.expiration) exp = opts.expiration * 1000;
      store.set(key, { value, exp });
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(opts?: any) {
      const prefix = opts?.prefix ?? "";
      const keys = [...store.entries()]
        .filter(([k, v]) => k.startsWith(prefix) && !isExpired(v))
        .map(([k]) => ({ name: k }));
      return { keys, list_complete: true, cursor: "" } as any;
    },
    async getWithMetadata(key: string) {
      const val = await (this as any).get(key);
      return { value: val, metadata: null } as any;
    },
  } as unknown as KVNamespace;
}

// ── Bootstrap DB (same logic as worker.ts but via better-sqlite3) ──────────
const SHOP_A_ID = "shop-greenlink";
const SHOP_B_ID = "shop-sunrise";

async function bootstrapSqlite(db: Database.Database, kv: KVNamespace): Promise<void> {
  // Run CREATE TABLE statements
  const statements = BOOTSTRAP_SQL.split(";")
    .map((s) => s.trim())
    .filter(
      (s) =>
        s.length > 0 &&
        (s.toUpperCase().startsWith("CREATE") || s.toUpperCase().startsWith("INSERT")),
    );
  for (const stmt of statements) {
    try {
      db.prepare(stmt).run();
    } catch {
      /* already exists */
    }
  }

  // ── One-time guard: if quotations table has old schema (has `type` or
  // `updated_at` columns which were NOT NULL, incompatible with Drizzle
  // inserts), drop and immediately recreate with the correct schema.
  try {
    const qtInfo = db.prepare("PRAGMA table_info(quotations)").all() as any[];
    const colNames = qtInfo.map((c: any) => c.name);
    const hasOldSchema = colNames.includes("updated_at") || colNames.includes("type") || colNames.includes("customer_address");
    if (hasOldSchema) {
      console.log("[api] Detected old quotations schema — dropping and recreating with correct schema");
      // Back up existing rows before dropping
      let oldRows: any[] = [];
      try { oldRows = db.prepare("SELECT * FROM quotations").all() as any[]; } catch {}
      try { db.prepare("DROP TABLE IF EXISTS quotation_items").run(); } catch {}
      db.prepare("DROP TABLE IF EXISTS quotations").run();
      // Recreate immediately with correct schema (don't wait for MIGRATIONS loop)
      db.prepare(`CREATE TABLE IF NOT EXISTS quotations (
        id TEXT PRIMARY KEY,
        shop_id TEXT NOT NULL REFERENCES shops(id),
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
      // Re-insert backed-up rows, mapping old column names to new ones
      const ins = db.prepare(`INSERT OR IGNORE INTO quotations
        (id, shop_id, quote_number, customer_name, customer_phone, customer_email, status, notes, valid_until, subtotal, discount_amount, total, items_json, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const q of oldRows) {
        try {
          ins.run(q.id, q.shop_id, q.quote_number, q.customer_name,
            q.customer_phone ?? "", q.customer_email ?? null, q.status ?? "draft",
            q.notes ?? null, q.valid_until ?? null, q.subtotal ?? 0,
            q.discount_amount ?? q.discount ?? 0, q.total ?? 0,
            q.items_json ?? "[]", q.created_by ?? null, q.created_at);
        } catch {}
      }
      console.log(`[api] Quotations schema fixed — migrated ${oldRows.length} existing rows`);
    }
  } catch { /* quotations table may not exist yet */ }

  const MIGRATIONS = [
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
    "ALTER TABLE debt_payments ADD COLUMN payment_type TEXT NOT NULL DEFAULT 'payment'",
    "ALTER TABLE debt_payments ADD COLUMN reversal_of_id TEXT",
    "ALTER TABLE debt_payments ADD COLUMN note TEXT",
    "ALTER TABLE debts ADD COLUMN items_json TEXT",
    "CREATE INDEX IF NOT EXISTS idx_products_shop_active ON products(shop_id, is_active)",
    "CREATE INDEX IF NOT EXISTS idx_products_shop ON products(shop_id)",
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
      created_by TEXT,
      created_at TEXT NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS idx_quotations_shop_date ON quotations(shop_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_quotations_shop_status ON quotations(shop_id, status)",
    // Migrate old quotations schema → add missing columns for Drizzle compatibility
    "ALTER TABLE quotations ADD COLUMN customer_email TEXT",
    "ALTER TABLE quotations ADD COLUMN discount_amount REAL DEFAULT 0",
    "ALTER TABLE quotations ADD COLUMN items_json TEXT DEFAULT '[]'",
    "ALTER TABLE quotations ADD COLUMN invoice_number TEXT",
    "ALTER TABLE quotations ADD COLUMN invoice_issued_at TEXT",
    "ALTER TABLE quotations ADD COLUMN invoice_snapshot_json TEXT",
    `CREATE TABLE IF NOT EXISTS invoice_revisions (
      id TEXT PRIMARY KEY, quotation_id TEXT NOT NULL, invoice_number TEXT NOT NULL,
      revision_number INTEGER NOT NULL, snapshot_json TEXT NOT NULL, revised_at TEXT NOT NULL,
      UNIQUE(quotation_id, revision_number)
    )`,
    "CREATE INDEX IF NOT EXISTS idx_invoice_revisions_quotation ON invoice_revisions(quotation_id, revision_number)",
    `UPDATE quotations SET invoice_snapshot_json = json_object(
      'customerName', customer_name, 'customerPhone', customer_phone,
      'customerEmail', customer_email, 'notes', notes, 'validUntil', valid_until,
      'subtotal', subtotal, 'discountAmount', discount_amount, 'total', total,
      'items', json(items_json), 'createdAt', COALESCE(invoice_issued_at, created_at)
    ) WHERE invoice_number IS NOT NULL AND invoice_snapshot_json IS NULL`,
    `CREATE TABLE IF NOT EXISTS nursery_varieties (
      id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Uncategorized', default_price INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(shop_id, name)
    )`,
    `CREATE TABLE IF NOT EXISTS nursery_daily_sales (
      id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, business_date TEXT NOT NULL, variety_id TEXT NOT NULL,
      unit_price_cents INTEGER NOT NULL, payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','mpesa','credit')),
      quantity INTEGER NOT NULL CHECK(quantity > 0), total_amount_cents INTEGER NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(shop_id, business_date, variety_id, unit_price_cents, payment_method)
    )`,
    `CREATE TABLE IF NOT EXISTS nursery_customer_daily_sales (
      id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, business_date TEXT NOT NULL, customer_key TEXT NOT NULL,
      customer_name TEXT NOT NULL, customer_phone TEXT NOT NULL DEFAULT '', variety_id TEXT NOT NULL,
      unit_price_cents INTEGER NOT NULL, payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','mpesa','credit')),
      quantity INTEGER NOT NULL CHECK(quantity > 0), total_amount_cents INTEGER NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(shop_id, business_date, customer_key, variety_id, unit_price_cents, payment_method)
    )`,
    `CREATE TABLE IF NOT EXISTS nursery_entry_requests (
      id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, created_at TEXT NOT NULL, debt_id TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS nursery_sale_entries (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL, shop_id TEXT NOT NULL, business_date TEXT NOT NULL,
      variety_id TEXT NOT NULL, variety_name TEXT NOT NULL, customer_name TEXT NOT NULL DEFAULT '',
      customer_phone TEXT NOT NULL DEFAULT '', quantity INTEGER NOT NULL CHECK(quantity > 0),
      unit_price_cents INTEGER NOT NULL, total_amount_cents INTEGER NOT NULL,
      payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','mpesa','credit')),
      debt_id TEXT, transaction_id TEXT, source_supplier_id TEXT, source_supplier_name TEXT, created_at TEXT NOT NULL,
      UNIQUE(shop_id, request_id)
    )`,
    "ALTER TABLE suppliers ADD COLUMN customer_id TEXT",
    "ALTER TABLE nursery_sale_entries ADD COLUMN source_supplier_id TEXT",
    "ALTER TABLE nursery_sale_entries ADD COLUMN source_supplier_name TEXT",
    `CREATE TABLE IF NOT EXISTS nursery_supplier_receipts (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL, shop_id TEXT NOT NULL, supplier_id TEXT NOT NULL,
      variety_id TEXT NOT NULL, variety_name TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity > 0),
      received_at TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', created_by TEXT, created_at TEXT NOT NULL,
      UNIQUE(shop_id, request_id)
    )`,
    `CREATE TABLE IF NOT EXISTS nursery_supplier_ledger (
      id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, supplier_id TEXT NOT NULL, sale_entry_id TEXT,
      entry_type TEXT NOT NULL, amount_cents INTEGER NOT NULL, quantity INTEGER NOT NULL DEFAULT 0,
      variety_name TEXT NOT NULL DEFAULT '', debt_id TEXT, debt_payment_id TEXT,
      note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS idx_nursery_supplier_receipts_stock ON nursery_supplier_receipts(shop_id, supplier_id, variety_id)",
    "CREATE INDEX IF NOT EXISTS idx_nursery_supplier_receipts_history ON nursery_supplier_receipts(shop_id, supplier_id, received_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_nursery_supplier_ledger_history ON nursery_supplier_ledger(shop_id, supplier_id, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_nursery_supplier_ledger_sale ON nursery_supplier_ledger(shop_id, sale_entry_id)",
    "CREATE INDEX IF NOT EXISTS idx_nursery_entries_source_stock ON nursery_sale_entries(shop_id, source_supplier_id, variety_id)",
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_nursery_supplier_sale_proceeds_once
      ON nursery_supplier_ledger(sale_entry_id, entry_type)
      WHERE sale_entry_id IS NOT NULL AND entry_type = 'sale_proceeds'`,
    `CREATE TRIGGER IF NOT EXISTS nursery_source_stock_guard
      BEFORE INSERT ON nursery_sale_entries
      WHEN NEW.source_supplier_id IS NOT NULL
      BEGIN
        SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM suppliers WHERE id = NEW.source_supplier_id AND shop_id = NEW.shop_id
        ) THEN RAISE(ABORT, 'Invalid nursery supplier source') END;
        SELECT CASE WHEN
          COALESCE((SELECT SUM(quantity) FROM nursery_supplier_receipts
            WHERE shop_id = NEW.shop_id AND supplier_id = NEW.source_supplier_id AND variety_id = NEW.variety_id), 0) -
          COALESCE((SELECT SUM(quantity) FROM nursery_sale_entries
            WHERE shop_id = NEW.shop_id AND source_supplier_id = NEW.source_supplier_id AND variety_id = NEW.variety_id), 0)
          < NEW.quantity
        THEN RAISE(ABORT, 'Insufficient nursery supplier stock') END;
      END`,
    `CREATE TABLE IF NOT EXISTS nursery_auto_sync (
      shop_id TEXT PRIMARY KEY REFERENCES shops(id),
      enabled INTEGER NOT NULL DEFAULT 0,
      owner_customer_name TEXT NOT NULL DEFAULT 'Nursery',
      owner_customer_phone TEXT NOT NULL DEFAULT '',
      commission_pct REAL NOT NULL DEFAULT 0,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS nursery_auto_postings (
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
    )`,
    "CREATE INDEX IF NOT EXISTS idx_nursery_auto_postings_shop_created ON nursery_auto_postings(shop_id, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_debts_shop_status_balance ON debts(shop_id, status, balance)",
    "CREATE INDEX IF NOT EXISTS idx_debts_shop_notes ON debts(shop_id, notes)",
    "CREATE INDEX IF NOT EXISTS idx_nursery_entries_shop_debt ON nursery_sale_entries(shop_id, debt_id) WHERE debt_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_debts_shop_paid_notes ON debts(shop_id, notes) WHERE status != 'cancelled' AND amount_paid > 0",
    "CREATE INDEX IF NOT EXISTS idx_debts_shop_credit ON debts(shop_id, created_at) WHERE status != 'cancelled' AND balance < 0",
    "CREATE INDEX IF NOT EXISTS idx_debt_payments_reversal ON debt_payments(debt_id, payment_type, reversal_of_id)",
    "CREATE INDEX IF NOT EXISTS idx_debt_payments_paid_at_debt ON debt_payments(paid_at, debt_id, amount)",
    `CREATE INDEX IF NOT EXISTS idx_debt_payments_plant_links ON debt_payments(debt_id, paid_at)
     WHERE payment_type != 'reversal'
       AND (
         (amount > 0 AND (
           INSTR(LOWER(COALESCE(note, '')), '[plant-settle:') > 0
           OR (TRIM(COALESCE(recorded_by, '')) = 'Nursery' AND INSTR(LOWER(COALESCE(note, '')), 'nursery supplier') > 0)
         ))
         OR INSTR(LOWER(COALESCE(note, '')), '[plant-settle-adj:') > 0
       )`,
    "CREATE INDEX IF NOT EXISTS idx_nursery_supplier_receipts_variety ON nursery_supplier_receipts(shop_id, variety_id, supplier_id)",
    `CREATE TABLE IF NOT EXISTS nursery_shop_totals (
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
    )`,
    "ALTER TABLE nursery_shop_totals ADD COLUMN version INTEGER NOT NULL DEFAULT 0",
  ];
  for (const m of MIGRATIONS) {
    try {
      db.prepare(m).run();
    } catch {
      /* already exists or not applicable */
    }
  }

  // Seed default shops if none exist
  const count = (db.prepare("SELECT COUNT(*) as n FROM shops").get() as any)?.n ?? 0;
  if (count === 0) {
    const now = new Date().toISOString();
    const [ownerHash, cashierHash] = await Promise.all([hashPin("1234"), hashPin("5678")]);
    db.prepare(
      `INSERT INTO shops (id, name, owner_pin_hash, cashier_pin_hash, owner_whatsapp, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(SHOP_A_ID, "GreenLink Farm Supplies", ownerHash, cashierHash, "+25414040052", now);
    db.prepare(
      `INSERT INTO shops (id, name, owner_pin_hash, cashier_pin_hash, owner_whatsapp, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(SHOP_B_ID, "Sunrise Agrovet", ownerHash, cashierHash, null, now);
    console.log("[boot] Seeded default shops (owner PIN: 1234, cashier PIN: 5678)");
  }
}

// ── Build the Hono app with local bindings ─────────────────────────────────
async function createApp() {
  const sqliteDb = new Database(DB_PATH);
  sqliteDb.pragma("journal_mode = WAL");
  sqliteDb.pragma("foreign_keys = ON");

  const d1 = makeD1(sqliteDb);
  const kv = makeKV();

  await bootstrapSqlite(sqliteDb, kv);

  const env: Env = {
    DB: d1,
    SESSIONS: kv,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    AI_INTEGRATIONS_GEMINI_API_KEY: process.env.AI_INTEGRATIONS_GEMINI_API_KEY,
    AI_INTEGRATIONS_GEMINI_BASE_URL: process.env.AI_INTEGRATIONS_GEMINI_BASE_URL,
    VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY_JWK: process.env.VAPID_PRIVATE_KEY_JWK,
    NODE_ENV: process.env.NODE_ENV ?? "development",
    DATA_DIR,
  } as any;

  const app = new Hono<{ Bindings: Env; Variables: Variables }>();

  app.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization"],
    }),
  );

  // Inject local bindings and mirror the Worker cache policy so local
  // development doesn't accidentally hide cross-device mutations either.
  app.use("*", async (c, next) => {
    Object.assign(c.env, env);
    await next();
    if (c.req.method === "GET") {
      const urlPath = new URL(c.req.url).pathname;
      const isPublic = urlPath === "/api/shops" || urlPath.startsWith("/api/healthz");
      c.res.headers.set(
        "Cache-Control",
        isPublic ? "public, max-age=120, stale-while-revalidate=300" : "private, no-store",
      );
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

  return app;
}

// ── Start server ───────────────────────────────────────────────────────────
const PORT = parseInt(process.env.API_PORT ?? "8080", 10);

createApp().then((app) => {
  serve({ fetch: app.fetch, port: PORT, hostname: "0.0.0.0" });
  console.log(`[api] GreenLink API server running on http://0.0.0.0:${PORT}`);
  console.log(`[api] Database: ${DB_PATH}`);
});
