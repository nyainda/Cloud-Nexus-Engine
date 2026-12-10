import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "greenlink-nursery-test-"));
const bundlePath = path.join(tempDir, "worker-bundle.mjs");

const esbuildScript = path.join(repoRoot, "node_modules", "esbuild", "bin", "esbuild");
execFileSync(
  process.execPath,
  [
    esbuildScript,
    path.join(repoRoot, "artifacts/api-server/src/worker.ts"),
    "--bundle",
    "--platform=neutral",
    "--format=esm",
    "--main-fields=module,main",
    `--outfile=${bundlePath}`,
    "--external:cloudflare:workers",
    "--external:node:sqlite",
  ],
  { cwd: repoRoot, stdio: "pipe" },
);

try {
const bundleBaseUrl = pathToFileURL(bundlePath).href;
const bundleUrlA = `${bundleBaseUrl}?isolate=a`;
const bundleUrlB = `${bundleBaseUrl}?isolate=b`;

const [{ default: workerA }, { default: workerB }] = await Promise.all([
  import(bundleUrlA),
  import(bundleUrlB),
]);
const worker = workerA;

// Optional async barrier hook used to force two Worker isolates to interleave
// pre-commit reads of nursery_shop_totals before either runs d1.batch().
let summaryReadBarrier = null;

function createInstrumentedD1(sqlite) {
  const stats = {
    queries: [],
    reset() {
      this.queries = [];
    },
    totalVmSteps() {
      return this.queries.reduce((s, q) => s + q.vmStep, 0);
    },
  };

  function makePrepared(sql) {
    let bound = [];
    const prep = {
      bind(...args) {
        bound = args.map((v) => (v === undefined ? null : v));
        return prep;
      },
      async first(col) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...bound) ?? null;
        stats.queries.push({
          sql: sql.slice(0, 140).replace(/\s+/g, " "),
          vmStep: stmt.stat("vmStep"),
          fullscanStep: stmt.stat("fullscanStep"),
          op: "first",
        });
        if (
          summaryReadBarrier &&
          sql.includes("FROM nursery_shop_totals") &&
          sql.includes("version")
        ) {
          await summaryReadBarrier();
        }
        if (!row) return null;
        if (col) return row[col] ?? null;
        return { ...row };
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const results = stmt.all(...bound).map((r) => ({ ...r }));
        stats.queries.push({
          sql: sql.slice(0, 140).replace(/\s+/g, " "),
          vmStep: stmt.stat("vmStep"),
          fullscanStep: stmt.stat("fullscanStep"),
          op: "all",
          rows: results.length,
        });
        return { results, success: true, meta: { duration: 0, changes: 0 } };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...bound);
        stats.queries.push({
          sql: sql.slice(0, 140).replace(/\s+/g, " "),
          vmStep: stmt.stat("vmStep"),
          fullscanStep: stmt.stat("fullscanStep"),
          op: "run",
        });
        return {
          results: [],
          success: true,
          meta: {
            duration: 0,
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
      async raw() {
        const stmt = sqlite.prepare(sql);
        stmt.setReturnArrays(true);
        const rows = stmt.all(...bound);
        stats.queries.push({
          sql: sql.slice(0, 140).replace(/\s+/g, " "),
          vmStep: stmt.stat("vmStep"),
          fullscanStep: stmt.stat("fullscanStep"),
          op: "raw",
        });
        return rows;
      },
    };
    return prep;
  }

  let batchLock = Promise.resolve();

  const d1 = {
    prepare(sql) {
      return makePrepared(sql);
    },
    async batch(statements) {
      let release;
      const nextLock = new Promise((r) => {
        release = r;
      });
      const prev = batchLock;
      batchLock = nextLock;
      await prev;
      try {
        const out = [];
        sqlite.exec("BEGIN IMMEDIATE");
        try {
          for (const st of statements) {
            // Run as run() or all() so results exist when Drizzle calls batch()
            const r = await st.all();
            out.push(r);
          }
          sqlite.exec("COMMIT");
        } catch (err) {
          try {
            sqlite.exec("ROLLBACK");
          } catch {}
          throw err;
        }
        return out;
      } finally {
        release();
      }
    },
    async exec(sql) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  };

  return { d1, stats };
}

function createMemoryKV() {
  const store = new Map();
  return {
    async get(k, type) {
      const v = store.get(k);
      if (v == null) return null;
      if (type === "json") return JSON.parse(v);
      return v;
    },
    async put(k, v) {
      store.set(k, String(v));
    },
    async delete(k) {
      store.delete(k);
    },
  };
}

// 1. Seed pre-migration legacy DB (already up to nursery-owner-autosync-v1)
const sqlite = new DatabaseSync(":memory:");
const bootstrapText = fs.readFileSync(
  path.join(repoRoot, "artifacts", "api-server", "src", "lib", "bootstrap-sql.ts"),
  "utf8"
);
const bm = bootstrapText.match(/export const BOOTSTRAP_SQL = `([\s\S]*?)`;/);
sqlite.exec(bm[1]);

const preFixDDL = [
  "CREATE TABLE IF NOT EXISTS app_migrations (key TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
  "ALTER TABLE suppliers ADD COLUMN customer_id TEXT",
  "ALTER TABLE customers ADD COLUMN credit_limit REAL",
  "ALTER TABLE customers ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE quotations ADD COLUMN invoice_snapshot_json TEXT",
  "ALTER TABLE products ADD COLUMN expiry_date TEXT",
  "ALTER TABLE products ADD COLUMN product_type TEXT NOT NULL DEFAULT 'normal'",
  "ALTER TABLE products ADD COLUMN allow_decimals INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sales ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'cash'",
  "ALTER TABLE debt_payments ADD COLUMN payment_type TEXT NOT NULL DEFAULT 'payment'",
  "ALTER TABLE debt_payments ADD COLUMN reversal_of_id TEXT",
  "ALTER TABLE debt_payments ADD COLUMN note TEXT",
  "ALTER TABLE debts ADD COLUMN items_json TEXT",
  `CREATE TABLE IF NOT EXISTS nursery_varieties (
    id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Uncategorized', default_price INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(shop_id, name)
  )`,
  `CREATE TABLE IF NOT EXISTS nursery_daily_sales (
    id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, business_date TEXT NOT NULL,
    variety_id TEXT NOT NULL, unit_price_cents INTEGER NOT NULL,
    payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','mpesa','credit')),
    quantity INTEGER NOT NULL CHECK(quantity > 0), total_amount_cents INTEGER NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(shop_id, business_date, variety_id, unit_price_cents, payment_method)
  )`,
  `CREATE TABLE IF NOT EXISTS nursery_entry_requests (
    id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, created_at TEXT NOT NULL, debt_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS nursery_customer_daily_sales (
    id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, business_date TEXT NOT NULL,
    customer_key TEXT NOT NULL, customer_name TEXT NOT NULL, customer_phone TEXT NOT NULL DEFAULT '',
    variety_id TEXT NOT NULL, unit_price_cents INTEGER NOT NULL,
    payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','mpesa','credit')),
    quantity INTEGER NOT NULL CHECK(quantity > 0), total_amount_cents INTEGER NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(shop_id, business_date, customer_key, variety_id, unit_price_cents, payment_method)
  )`,
  `CREATE TABLE IF NOT EXISTS nursery_sale_entries (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL, shop_id TEXT NOT NULL,
    business_date TEXT NOT NULL, variety_id TEXT NOT NULL, variety_name TEXT NOT NULL,
    customer_name TEXT NOT NULL DEFAULT '', customer_phone TEXT NOT NULL DEFAULT '',
    quantity INTEGER NOT NULL CHECK(quantity > 0), unit_price_cents INTEGER NOT NULL,
    total_amount_cents INTEGER NOT NULL, payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','mpesa','credit')),
    debt_id TEXT, transaction_id TEXT, source_supplier_id TEXT, source_supplier_name TEXT,
    created_at TEXT NOT NULL, UNIQUE(shop_id, request_id)
  )`,
  `CREATE TABLE IF NOT EXISTS nursery_supplier_receipts (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL, shop_id TEXT NOT NULL,
    supplier_id TEXT NOT NULL, variety_id TEXT NOT NULL, variety_name TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity > 0), received_at TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '', created_by TEXT, created_at TEXT NOT NULL,
    UNIQUE(shop_id, request_id)
  )`,
  `CREATE TABLE IF NOT EXISTS nursery_supplier_ledger (
    id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, supplier_id TEXT NOT NULL,
    sale_entry_id TEXT, entry_type TEXT NOT NULL, amount_cents INTEGER NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 0, variety_name TEXT NOT NULL DEFAULT '',
    debt_id TEXT, debt_payment_id TEXT, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS notification_unread_counts (
    shop_id TEXT PRIMARY KEY, unread_count INTEGER NOT NULL DEFAULT 0 CHECK(unread_count >= 0)
  )`,
  `CREATE TABLE IF NOT EXISTS nursery_auto_sync (
    shop_id TEXT PRIMARY KEY REFERENCES shops(id), enabled INTEGER NOT NULL DEFAULT 0,
    owner_customer_name TEXT NOT NULL DEFAULT 'Nursery', owner_customer_phone TEXT NOT NULL DEFAULT '',
    commission_pct REAL NOT NULL DEFAULT 0, updated_by TEXT, updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS nursery_auto_postings (
    id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, source_key TEXT NOT NULL, source_type TEXT NOT NULL,
    gross_cents INTEGER NOT NULL, net_cents INTEGER NOT NULL, commission_pct REAL NOT NULL DEFAULT 0,
    debt_payment_id TEXT, debt_id TEXT, details_json TEXT, created_at TEXT NOT NULL,
    UNIQUE(shop_id, source_key)
  )`,
  `CREATE TABLE IF NOT EXISTS invoice_revisions (
    id TEXT PRIMARY KEY, quotation_id TEXT NOT NULL, invoice_number TEXT NOT NULL,
    revision_number INTEGER NOT NULL, snapshot_json TEXT NOT NULL, revised_at TEXT NOT NULL,
    UNIQUE(quotation_id, revision_number)
  )`,
  `CREATE TABLE IF NOT EXISTS customers (
    id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, name TEXT NOT NULL,
    phone TEXT NOT NULL DEFAULT '', email TEXT, notes TEXT, credit_limit REAL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS idx_customers_shop ON customers(shop_id)",
  "CREATE INDEX IF NOT EXISTS idx_customers_shop_name ON customers(shop_id, name)",
  "CREATE INDEX IF NOT EXISTS idx_nursery_sales_shop_date ON nursery_daily_sales(shop_id, business_date)",
  "CREATE INDEX IF NOT EXISTS idx_nursery_varieties_shop_active ON nursery_varieties(shop_id, is_active, name)",
  "CREATE INDEX IF NOT EXISTS idx_nursery_entries_shop_date ON nursery_sale_entries(shop_id, business_date, created_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_nursery_entries_shop_transaction ON nursery_sale_entries(shop_id, transaction_id)",
  "CREATE INDEX IF NOT EXISTS idx_nursery_entries_source_stock ON nursery_sale_entries(shop_id, source_supplier_id, variety_id)",
  "CREATE INDEX IF NOT EXISTS idx_nursery_auto_postings_shop_created ON nursery_auto_postings(shop_id, created_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_debts_shop_status ON debts(shop_id, status)",
  "CREATE INDEX IF NOT EXISTS idx_debts_shop_status_balance ON debts(shop_id, status, balance)",
  "CREATE INDEX IF NOT EXISTS idx_debts_shop_notes ON debts(shop_id, notes)",
  "CREATE INDEX IF NOT EXISTS idx_debt_payments_debt ON debt_payments(debt_id)",
  "CREATE INDEX IF NOT EXISTS idx_debt_payments_paid_at ON debt_payments(paid_at)",
  "CREATE INDEX IF NOT EXISTS idx_sales_shop_deleted_date ON sales(shop_id, is_deleted, created_at)",
];
for (const sql of preFixDDL) try { sqlite.exec(sql); } catch {}

const now = new Date().toISOString();
const prevMarkers = [
  "schema-bootstrap-v2",
  "quotation-invoice-v1",
  "nursery-register-v1",
  "nursery-customer-credit-v1",
  "nursery-individual-entries-v1",
  "nursery_transaction_grouping_v1",
  "nursery-categories-v1",
  "nursery-supplier-tracking-v1",
  "notification-unread-counter-v1",
  "customer-credit-columns-v1",
  "perf-indexes-v1",
  "nursery-owner-autosync-v1",
];
for (const m of prevMarkers) {
  sqlite.prepare("INSERT INTO app_migrations (key, applied_at) VALUES (?, ?)").run(m, now);
}

// Seed shops (Owner PIN = '1234', Cashier PIN = '5678' — use real verify-pin later OR compute SHA256 hash)
// Let's check auth hash format by letting auth login happen or inserting empty shops? Wait: worker hashes with PBKDF2/SHA-256!
// Let's inspect or call auth? Wait: bootstrap seeds shops ONLY if count==0; if we want real tokens, we can pre-seed or create a KV session directly!
sqlite.prepare("INSERT INTO shops (id, name, owner_pin_hash, cashier_pin_hash, created_at) VALUES (?, ?, 'h', 'h', ?)").run("shop-greenlink", "GreenLink Farm Supplies", now);
sqlite.prepare("INSERT INTO shops (id, name, owner_pin_hash, cashier_pin_hash, created_at) VALUES (?, ?, 'h', 'h', ?)").run("shop-sunrise", "Sunrise Agrovet", now);

sqlite.prepare("INSERT INTO nursery_varieties (id, shop_id, name, category, default_price, is_active, created_at, updated_at) VALUES ('var-hass', 'shop-greenlink', 'Hass Avocado', 'Fruit', 15000, 1, ?, ?)").run(now, now);
sqlite.prepare("INSERT INTO nursery_daily_sales VALUES ('nds-1', 'shop-greenlink', '2026-11-01', 'var-hass', 15000, 'cash', 400, 6000000, ?, ?)").run(now, now);
sqlite.prepare("INSERT INTO nursery_daily_sales VALUES ('nds-2', 'shop-greenlink', '2026-11-02', 'var-hass', 15000, 'mpesa', 250, 3750000, ?, ?)").run(now, now);
sqlite.prepare("INSERT INTO nursery_daily_sales VALUES ('nds-3', 'shop-greenlink', '2026-11-03', 'var-hass', 15000, 'credit', 200, 3000000, ?, ?)").run(now, now);

sqlite.prepare("INSERT INTO nursery_auto_sync VALUES ('shop-greenlink', 1, 'Nursery', '0723057972', 0, 'Owner', ?)").run(now);
sqlite.prepare("INSERT INTO nursery_auto_postings VALUES ('nap-init', 'shop-greenlink', 'initial-collected-sweep-v1', 'initial_sweep', 10000000, 10000000, 0, NULL, NULL, NULL, ?)").run(now);

// Seed 1,000 debts, 1,200 nursery entries, and ~1,400 payments across shop-greenlink (+ isolated shop-sunrise rows)
const insDebt = sqlite.prepare("INSERT INTO debts VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)");
const insPay = sqlite.prepare("INSERT INTO debt_payments VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
const insEntry = sqlite.prepare("INSERT INTO nursery_sale_entries VALUES (?, ?, ?, '2026-11-03', 'var-hass', 'Hass Avocado', ?, ?, 2, 15000, 30000, ?, ?, ?, NULL, NULL, ?)");

sqlite.exec("BEGIN");
// Mum's Nursery account with open debt + store credit history
insDebt.run("d-mum-open", "shop-greenlink", "Nursery", "0723057972", 2000, 500, 1500, "partial", "Shop supplies taken", null, "2026-11-01T08:00:00Z");
insPay.run("p-mum-1", "d-mum-open", 500, "Nursery Auto-Sync", "2026-11-01T08:05:00Z", "payment", null, "Auto settled [plant-settle:feePct=0;mode=collected;auto=1]");

for (let i = 0; i < 1000; i++) {
  const id = `d-${i}`;
  const isNoteNursery = i < 40;
  const isEntryNursery = i >= 40 && i < 80;
  const status = i % 25 === 0 ? "cancelled" : i % 3 !== 0 ? "paid" : "partial";
  const total = 1000;
  const paid = status === "paid" ? 1000 : 400;
  const bal = status === "cancelled" ? 0 : total - paid;
  insDebt.run(
    id, "shop-greenlink", `Customer ${i % 100}`, `0722${String(i).padStart(6, "0")}`,
    total, paid, bal, status,
    isNoteNursery ? "Nursery register credit sale" : (isEntryNursery ? "Seedlings order" : "Regular agrovet debt"),
    status === "paid" ? now : null,
    now
  );
  const note = i === 10
    ? "Settled manually [plant-settle:feePct=10;mode=collected]"
    : i === 22
      ? "Auto adj [plant-settle-adj:feePct=10;mode=collected;auto=1]"
      : "Cash payment";
  insPay.run(`p-${i}`, id, i === 22 ? -90 : paid, "Cashier", now, "payment", null, note);
  if (i === 35) {
    insPay.run(`p-${i}-s`, id, 300, "Cashier", now, "payment", null, "Reversed [plant-settle:feePct=0;mode=collected]");
    insPay.run(`r-${i}-s`, id, -300, "Owner", now, "reversal", `p-${i}-s`, "Duplicate");
  }
}
for (let i = 0; i < 1200; i++) {
  const isLinkedCredit = i >= 40 && i < 80;
  insEntry.run(
    `e-${i}`, `req-${i}`, "shop-greenlink", `Customer ${i % 100}`, "",
    isLinkedCredit ? "credit" : "cash", isLinkedCredit ? `d-${i}` : null, `tx-${i}`, now
  );
}
// Isolated shop-sunrise records
insDebt.run("dsun-1", "shop-sunrise", "Sunrise Farmer", "0711000001", 500, 250, 250, "partial", "Nursery register credit sale", null, now);
sqlite.exec("COMMIT");

// Measure BEFORE baseline (legacy OR EXISTS + legacy settled query)
const legacyPaidSql = `SELECT COALESCE(SUM(
  CAST(ROUND(MIN(MAX(0, total_amount), MAX(0, amount_paid)) * 100) AS INTEGER)
), 0) AS paidCreditDebtCents
FROM debts
WHERE shop_id = ?
  AND status != 'cancelled'
  AND amount_paid > 0
  AND (
    notes = 'Nursery register credit sale'
    OR EXISTS (
      SELECT 1 FROM nursery_sale_entries e
      WHERE e.shop_id = debts.shop_id AND e.debt_id = debts.id
    )
  )`;

const legacyStmt = sqlite.prepare(legacyPaidSql);
const legacyPaid = legacyStmt.get("shop-greenlink").paidCreditDebtCents;
const beforeVmSteps = legacyStmt.stat("vmStep");
const beforePlan = sqlite.prepare("EXPLAIN QUERY PLAN " + legacyPaidSql).all("shop-greenlink").map((r) => r.detail);

// Helper to invoke worker with pre-authenticated KV sessions
const kv = createMemoryKV();
const ownerToken = "tok-owner-greenlink";
const cashierToken = "tok-cashier-greenlink";
const sunriseToken = "tok-owner-sunrise";
await kv.put(ownerToken, JSON.stringify({ shopId: "shop-greenlink", shopName: "GreenLink Farm Supplies", role: "owner", userName: "Bruce" }));
await kv.put(cashierToken, JSON.stringify({ shopId: "shop-greenlink", shopName: "GreenLink Farm Supplies", role: "cashier", userName: "Grace" }));
await kv.put(sunriseToken, JSON.stringify({ shopId: "shop-sunrise", shopName: "Sunrise Agrovet", role: "owner", userName: "Sam" }));

const { d1, stats } = createInstrumentedD1(sqlite);
const env = { DB: d1, SESSIONS: kv, NODE_ENV: "production" };

async function apiWith(targetWorker, method, urlPath, body, token = ownerToken) {
  const req = new Request(`https://worker.test/api${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await targetWorker.fetch(req, env, { waitUntil() {} });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  return { status: res.status, json };
}

async function api(method, urlPath, body, token = ownerToken) {
  return apiWith(workerA, method, urlPath, body, token);
}

// Boot migration triggers on first request
const bootRes = await api("GET", "/nursery/auto-sync");
assert.equal(bootRes.status, 200);
assert.equal(bootRes.json.totals.paidCreditDebtCents, legacyPaid, "Backfilled paidCreditDebtCents must match legacy truth to the cent!");

// Check indexes and both base + CAS migration markers created
const migRow = sqlite.prepare("SELECT key FROM app_migrations WHERE key = 'nursery-perf-d1-opt-v2'").get();
assert.ok(migRow, "Migration nursery-perf-d1-opt-v2 must be recorded");
const casMigRow = sqlite.prepare("SELECT key FROM app_migrations WHERE key = 'nursery-perf-d1-opt-v2-cas'").get();
assert.ok(casMigRow, "Migration nursery-perf-d1-opt-v2-cas must be recorded");
const totalsCols = sqlite.prepare("PRAGMA table_info(nursery_shop_totals)").all().map((c) => c.name);
assert.ok(totalsCols.includes("version"), "nursery_shop_totals must have version CAS column");
const indexes = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'").all().map((r) => r.name);
for (const reqIdx of [
  "idx_nursery_entries_shop_debt",
  "idx_debts_shop_paid_notes",
  "idx_debts_shop_credit",
  "idx_debt_payments_reversal",
  "idx_debt_payments_paid_at_debt",
  "idx_debt_payments_plant_links",
  "idx_nursery_supplier_receipts_variety",
]) {
  assert.ok(indexes.includes(reqIdx), `Missing expected index: ${reqIdx}`);
}

// Measure AFTER rewritten Q2 + indexes VM steps
const rewrittenQ2Sql = `SELECT COALESCE(SUM(
  CAST(ROUND(MIN(MAX(0, d.total_amount), MAX(0, d.amount_paid)) * 100) AS INTEGER)
), 0) AS paidCreditDebtCents
FROM (
  SELECT id FROM debts WHERE shop_id = ?1 AND status != 'cancelled' AND amount_paid > 0 AND notes = 'Nursery register credit sale'
  UNION
  SELECT e.debt_id AS id FROM nursery_sale_entries e WHERE e.shop_id = ?1 AND e.debt_id IS NOT NULL
) nc
CROSS JOIN debts d ON d.id = nc.id
WHERE d.shop_id = ?1 AND d.status != 'cancelled' AND d.amount_paid > 0`;
const afterStmt = sqlite.prepare(rewrittenQ2Sql);
const afterPaid = afterStmt.get("shop-greenlink").paidCreditDebtCents;
const afterVmSteps = afterStmt.stat("vmStep");
const afterPlan = sqlite.prepare("EXPLAIN QUERY PLAN " + rewrittenQ2Sql).all("shop-greenlink").map((r) => r.detail);
assert.equal(afterPaid, legacyPaid);
const beforePlanStr = beforePlan.join(" | ");
const afterPlanStr = afterPlan.join(" | ");
assert.ok(beforePlanStr.includes("CORRELATED"), "Legacy query must demonstrate correlated subquery before opt");
assert.equal(afterPlanStr.includes("CORRELATED"), false, "Optimized paidCreditDebtCents query must NOT use correlated subquery");
assert.ok(
  afterPlanStr.includes("SEARCH e USING COVERING INDEX idx_nursery_entries_shop_debt"),
  `Optimized query must use covering index idx_nursery_entries_shop_debt: ${afterPlanStr}`,
);

// Also verify full authoritative source SQL match across ALL collected metrics for a shop
function readAuthoritativeSqlTruth(shopId) {
  const till = sqlite
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN payment_method IN ('cash', 'mpesa') THEN total_amount_cents ELSE 0 END), 0) AS collectedTillCents,
         COALESCE(SUM(CASE WHEN payment_method = 'credit' THEN total_amount_cents ELSE 0 END), 0) AS creditSalesCents
       FROM nursery_daily_sales WHERE shop_id = ?`,
    )
    .get(shopId);
  const paidCreditDebtCents = sqlite.prepare(legacyPaidSql).get(shopId).paidCreditDebtCents;
  const settledRows = sqlite
    .prepare(
      `SELECT dp.amount, dp.recorded_by AS recordedBy, dp.note
       FROM debt_payments dp
       INNER JOIN debts d ON d.id = dp.debt_id
       WHERE d.shop_id = ?
         AND d.status != 'cancelled'
         AND dp.payment_type != 'reversal'
         AND ((dp.amount > 0 AND (
           LOWER(COALESCE(dp.note, '')) LIKE '%[plant-settle:%'
           OR (TRIM(COALESCE(dp.recorded_by, '')) = 'Nursery' AND LOWER(COALESCE(dp.note, '')) LIKE '%nursery supplier%')
         )) OR LOWER(COALESCE(dp.note, '')) LIKE '%[plant-settle-adj:%')
         AND NOT EXISTS (
           SELECT 1 FROM debt_payments rev
           WHERE rev.debt_id = dp.debt_id AND rev.payment_type = 'reversal' AND rev.reversal_of_id = dp.id
         )`,
    )
    .all(shopId);
  let settledNetCents = 0;
  let settledGrossCents = 0;
  let settlementCount = 0;
  for (const r of settledRows) {
    const netAmount = Number(r.amount || 0);
    if (!Number.isFinite(netAmount) || Math.abs(netAmount) < 0.005) continue;
    const m = String(r.note ?? "").match(/\[plant-settle(?:-adj)?:([^\]]+)\]/i);
    let feePct = 0;
    let isAdj = false;
    if (m) {
      for (const p of m[1].split(";")) {
        const [k, v] = p.split("=");
        if (k === "feePct") feePct = Math.min(95, Math.max(0, Number(v) || 0));
      }
      isAdj = String(r.note ?? "").toLowerCase().includes("[plant-settle-adj:");
    }
    const rate = (100 - feePct) / 100;
    const grossAmount = rate > 0 ? netAmount / rate : netAmount;
    settledNetCents += Math.round(netAmount * 100);
    settledGrossCents += Math.round(grossAmount * 100);
    if (!isAdj) settlementCount += 1;
  }
  const hasInitialSweep = Boolean(
    sqlite
      .prepare(
        "SELECT 1 FROM nursery_auto_postings WHERE shop_id = ? AND source_key = 'initial-collected-sweep-v1' LIMIT 1",
      )
      .get(shopId),
  );
  const collectedTillCents = Math.round(Number(till.collectedTillCents ?? 0));
  const creditSalesCents = Math.round(Number(till.creditSalesCents ?? 0));
  const totalCollectedCents = collectedTillCents + paidCreditDebtCents;
  return {
    collectedTillCents,
    creditSalesCents,
    paidCreditDebtCents,
    totalCollectedCents,
    settledNetCents,
    settledGrossCents,
    remainingCollectedCents: Math.max(0, totalCollectedCents - settledGrossCents),
    hasInitialSweep,
    settlementCount,
  };
}

// Check cached GET read hit on Isolate A vs authoritative truth on Isolate B
stats.reset();
const warmAutoSync = await apiWith(workerA, "GET", "/nursery/auto-sync");
assert.equal(warmAutoSync.status, 200);
assert.equal(stats.queries.length, 0, `Warm GET /nursery/auto-sync should make 0 D1 queries, got: ${JSON.stringify(stats.queries)}`);

// Verify idempotency guard of migration: running normal requests on fresh Isolate B only reads app_migrations once & never reruns backfill
stats.reset();
const coldIsolateBRead = await apiWith(workerB, "GET", "/nursery/auto-sync");
assert.equal(coldIsolateBRead.status, 200);
assert.equal(
  stats.queries.some((q) => q.sql.includes("CREATE INDEX") || q.sql.includes("nursery_varieties")),
  false,
  "Normal cold-isolate Worker request must NOT repeat DDL or full-table migrations",
);

// Test cashier cannot reconcile (403)
const deniedRec = await api("POST", "/nursery/auto-sync/reconcile", {}, cashierToken);
assert.equal(deniedRec.status, 403);

// Owner reconcile matches 100%
const initRec = await api("POST", "/nursery/auto-sync/reconcile", {});
assert.equal(initRec.status, 200);
assert.equal(initRec.json.inSync, true, `Initial backfill must be inSync, diffs: ${JSON.stringify(initRec.json.diffs)}`);

async function assertReconciled(label) {
  const r = await api("POST", "/nursery/auto-sync/reconcile", {});
  assert.equal(r.status, 200, `${label}: reconcile HTTP ${r.status}`);
  assert.equal(r.json.inSync, true, `${label}: drift detected -> ${JSON.stringify(r.json.diffs)}`);
  // Also double-check against legacy reference SQL directly in SQLite!
  const legacyDirect = sqlite.prepare(legacyPaidSql).get("shop-greenlink").paidCreditDebtCents;
  assert.equal(r.json.authoritative.paidCreditDebtCents, legacyDirect, `${label}: paidCreditDebtCents != legacy query`);
}

// Scenario A: Batch Cash + M-Pesa nursery sale
const batchSaleRes = await api("POST", "/nursery/entries/batch", {
  businessDate: "2026-12-09",
  paymentMethod: "mpesa",
  transactionId: "tx-opt-batch-1",
  items: [{ requestId: "req-opt-batch-1", varietyId: "var-hass", quantity: 4, unitPrice: 150 }],
});
assert.equal(batchSaleRes.status, 200);
await assertReconciled("Scenario A batch cash/mpesa sale");

// Verify batch sale cut Mum's open debt (1500 -> 900)
const mumDebtAfterA = sqlite.prepare("SELECT balance, amount_paid, status FROM debts WHERE id = 'd-mum-open'").get();
assert.equal(mumDebtAfterA.balance, 900);

// Scenario B: Single credit nursery sale -> partial payment -> forwards proceeds to Mum -> clears remaining 900
const creditEntryRes = await api("POST", "/nursery/entries", {
  requestId: "req-opt-credit-1",
  businessDate: "2026-12-09",
  varietyId: "var-hass",
  quantity: 10,
  unitPrice: 150,
  paymentMethod: "credit",
  customerName: "Peter Kariuki",
  customerPhone: "0711999888",
  transactionId: "tx-opt-credit-1",
});
assert.equal(creditEntryRes.status, 200);
const peterDebtId = creditEntryRes.json.debtId;
assert.ok(peterDebtId);
await assertReconciled("Scenario B credit entry create");

const peterPay = await api("POST", `/debts/${peterDebtId}/payments`, {
  amount: 1000,
  recordedBy: "Bruce",
  note: "M-Pesa partial",
});
assert.equal(peterPay.status, 201);
await assertReconciled("Scenario B credit debt partial payment");
assert.equal(sqlite.prepare("SELECT balance FROM debts WHERE id = 'd-mum-open'").get().balance, -100);

// Scenario C: Customer bulk payment on Peter's remaining 500
const bulkPay = await api("POST", "/debts/customer-payment", {
  shopId: "shop-greenlink",
  customerName: "Peter Kariuki",
  customerPhone: "0711999888",
  amount: 500,
  recordedBy: "Bruce",
});
assert.equal(bulkPay.status, 201);
await assertReconciled("Scenario C customer bulk payment");

// Scenario D: Reversing spent credit payment (1000 when 900 paid debt -> 409) & reversing unspent bulk payment (500 <= 600 credit -> 201 atomic)
const revDeniedRes = await api("POST", `/debts/${peterDebtId}/payments/${peterPay.json.id}/reverse`, {
  reason: "Wrong amount",
});
assert.equal(revDeniedRes.status, 409);

const bulkPaymentId = bulkPay.json.payments[0].id;
const revRes = await api("POST", `/debts/${peterDebtId}/payments/${bulkPaymentId}/reverse`, {
  reason: "Wrong bulk payment",
});
assert.equal(revRes.status, 201);
await assertReconciled("Scenario D atomic payment reversal");

// Scenario E: Edit single nursery entry qty & Delete single nursery entry
const cashEntry = await api("POST", "/nursery/entries", {
  requestId: "req-opt-edit-1",
  businessDate: "2026-12-09",
  varietyId: "var-hass",
  quantity: 2,
  unitPrice: 150,
  paymentMethod: "cash",
  transactionId: "tx-opt-edit-1",
});
assert.equal(cashEntry.status, 200);
await assertReconciled("Scenario E cash entry create");

const editRes = await api("PATCH", `/nursery/entries/${cashEntry.json.id}`, {
  businessDate: "2026-12-09",
  varietyId: "var-hass",
  quantity: 1,
  unitPrice: 150,
  paymentMethod: "cash",
  customerName: "",
  customerPhone: "",
});
assert.equal(editRes.status, 200);
await assertReconciled("Scenario E cash entry edit down");

const delEntryRes = await api("DELETE", `/nursery/entries/${cashEntry.json.id}`);
assert.equal(delEntryRes.status, 200);
await assertReconciled("Scenario E cash entry delete");

// Scenario F: Price edit, cancel via PATCH, transfer, and unpaid debt delete
const unpaidCredit = await api("POST", "/debts", {
  shopId: "shop-greenlink",
  customerName: "Nursery Buyer Temp",
  customerPhone: "0799000111",
  totalAmount: 450,
  notes: "Nursery register credit sale",
});
assert.equal(unpaidCredit.status, 201);
const tempDebtId = unpaidCredit.json.id;

const patchItemsRes = await api("PATCH", `/debts/${tempDebtId}`, {
  items: [{ productName: "Seedling pack", qty: 2, unitPrice: 300 }],
});
assert.equal(patchItemsRes.status, 200);
await assertReconciled("Scenario F debt items edit");

const xferRes = await api("POST", `/debts/${tempDebtId}/transfer`, {
  shopId: "shop-greenlink",
  customerName: "Nursery Transferee",
  customerPhone: "0799000222",
  items: [{ itemIndex: 0, qty: 1 }],
  operationId: crypto.randomUUID(),
});
assert.equal(xferRes.status, 201);
await assertReconciled("Scenario F debt transfer");

const delTempDebt = await api("DELETE", `/debts/${tempDebtId}`);
assert.equal(delTempDebt.status, 200);
await assertReconciled("Scenario F unpaid debt delete");

// Scenario G: Regular non-nursery debt create & pay causes ZERO nursery_shop_totals writes
const updatedAtBefore = sqlite.prepare("SELECT updated_at FROM nursery_shop_totals WHERE shop_id = 'shop-greenlink'").get().updated_at;
const regDebt = await api("POST", "/debts", {
  shopId: "shop-greenlink",
  customerName: "Agrovet Farmer",
  customerPhone: "0700111222",
  totalAmount: 800,
  notes: "DAP fertilizer",
});
assert.equal(regDebt.status, 201);
const regPay = await api("POST", `/debts/${regDebt.json.id}/payments`, {
  amount: 400,
  recordedBy: "Bruce",
  note: "Cash agrovet",
});
assert.equal(regPay.status, 201);
const updatedAtAfter = sqlite.prepare("SELECT updated_at FROM nursery_shop_totals WHERE shop_id = 'shop-greenlink'").get().updated_at;
assert.equal(updatedAtAfter, updatedAtBefore, "Unrelated agrovet debt create/payment must NOT rewrite nursery_shop_totals!");
await assertReconciled("Scenario G unrelated debt left totals untouched and inSync");

// Check O(1) atomic write invariant: routine nursery sale + manual sweep must NOT execute full source-table WITH plant_dp scans!
stats.reset();
const o1Sale = await apiWith(workerA, "POST", "/nursery/entries", {
  requestId: "req-o1-scan-check",
  businessDate: "2026-12-09",
  varietyId: "var-hass",
  quantity: 1,
  unitPrice: 150,
  paymentMethod: "cash",
  transactionId: "tx-o1-scan-check",
});
assert.equal(o1Sale.status, 200);
assert.equal(
  stats.queries.some((q) => q.sql.includes("WITH plant_dp")),
  false,
  "Routine nursery sale must use O(1) atomic delta instead of full WITH plant_dp source refresh",
);

// Scenario H: Corruption / Historical source-table drift reconciliation check
sqlite.prepare("INSERT INTO nursery_daily_sales VALUES ('nds-hist-drift', 'shop-greenlink', '2026-10-01', 'var-hass', 15000, 'cash', 3, 45000, ?, ?)").run(now, now);
sqlite.prepare("UPDATE debts SET amount_paid = amount_paid + 200, balance = MAX(0, balance - 200) WHERE id = 'd-3'").run();
const healRec = await api("POST", "/nursery/auto-sync/reconcile", {});

assert.equal(healRec.status, 200);
assert.equal(healRec.json.inSync, false);
assert.equal(healRec.json.repaired, true);
assert.ok(healRec.json.diffs.paidCreditDebtCents);
assert.ok(healRec.json.diffs.collectedTillCents);
await assertReconciled("Scenario H after repair");

// Scenario I: Multi-shop isolation (shop-sunrise unaffected)
const sunriseAuto = await api("GET", "/nursery/auto-sync", undefined, sunriseToken);
assert.equal(sunriseAuto.status, 200);
assert.equal(sunriseAuto.json.totals.paidCreditDebtCents, 25000);
assert.equal(sunriseAuto.json.totals.collectedTillCents, 0);

// Clear pre-existing unswept seed remainder so Scenarios J-N assert exact zero-based sweep amounts!
const preSweepJ = await apiWith(workerA, "POST", "/nursery/auto-sync/sweep", { mode: "manual" });
assert.equal(preSweepJ.status, 200);
assert.equal(preSweepJ.json.totals.remainingCollectedCents, 0);
assert.deepEqual(preSweepJ.json.totals, readAuthoritativeSqlTruth("shop-greenlink"));

// Scenario J: Cross-isolate divergent cache states — Sale in Isolate A, sweep in Isolate B
await assertReconciled("Before Scenario J");
const disableSyncA = await apiWith(workerA, "PUT", "/nursery/auto-sync", {
  enabled: false,
  ownerCustomerName: "Nursery",
  ownerCustomerPhone: "0723057972",
  commissionPct: 0,
  sweepRemaining: false,
});
assert.equal(disableSyncA.status, 200);
// Warm Isolate B's _mem cache with stale enabled=false & remainingCollectedCents before new sale!
const staleIsoBBeforeSale = await apiWith(workerB, "GET", "/nursery/auto-sync");
assert.equal(staleIsoBBeforeSale.status, 200);
const mumBalBeforeJ = sqlite.prepare("SELECT balance FROM debts WHERE id = 'd-mum-open'").get().balance;
// Record Cash sale in Isolate A while auto-sync disabled, then enable WITHOUT sweeping
const cashSaleIsoA = await apiWith(workerA, "POST", "/nursery/entries", {
  requestId: "req-iso-j-sale-1",
  businessDate: "2026-12-09",
  varietyId: "var-hass",
  quantity: 3,
  unitPrice: 150, // Ksh 450
  paymentMethod: "cash",
  transactionId: "tx-iso-j-1",
});
assert.equal(cashSaleIsoA.status, 200);
const enableNoSweepA = await apiWith(workerA, "PUT", "/nursery/auto-sync", {
  enabled: true,
  ownerCustomerName: "Nursery",
  ownerCustomerPhone: "0723057972",
  commissionPct: 0,
  sweepRemaining: false,
});
assert.equal(enableNoSweepA.status, 200);
assert.equal(enableNoSweepA.json.totals.remainingCollectedCents, 45000);
// Confirm Isolate B read-only GET still hits its warm _mem (demonstrating truly divergent isolate caches!)
stats.reset();
const warmDivergedB = await apiWith(workerB, "GET", "/nursery/auto-sync");
assert.equal(stats.queries.length, 0);
assert.equal(warmDivergedB.json.totals.remainingCollectedCents, staleIsoBBeforeSale.json.totals.remainingCollectedCents);
// Now sweep in Isolate B — MUST bypass Isolate B's stale _mem and sweep the full 45,000 cents!
const sweepInB = await apiWith(workerB, "POST", "/nursery/auto-sync/sweep", { mode: "manual" });
assert.equal(sweepInB.status, 200);
assert.equal(sweepInB.json.sweep.alreadyDone, false);
assert.equal(sweepInB.json.sweep.sweptGrossCents, 45000);
assert.equal(sweepInB.json.totals.remainingCollectedCents, 0);
const mumBalAfterJ = sqlite.prepare("SELECT balance FROM debts WHERE id = 'd-mum-open'").get().balance;
assert.equal(mumBalAfterJ, mumBalBeforeJ - 450, "Isolate B sweep must credit exactly Ksh 450 to Mum");
assert.deepEqual(sweepInB.json.totals, readAuthoritativeSqlTruth("shop-greenlink"));
await assertReconciled("Scenario J sale in Isolate A -> sweep in Isolate B");

// Scenario K: Cross-isolate divergent cache states — Settlement in Isolate A, manual sweep in Isolate B
await apiWith(workerA, "PUT", "/nursery/auto-sync", {
  enabled: false,
  ownerCustomerName: "Nursery",
  ownerCustomerPhone: "0723057972",
  commissionPct: 0,
  sweepRemaining: false,
});
await apiWith(workerA, "POST", "/nursery/entries", {
  requestId: "req-iso-k-sale-1",
  businessDate: "2026-12-09",
  varietyId: "var-hass",
  quantity: 2,
  unitPrice: 250, // Ksh 500 uncollected-to-Mum proceeds
  paymentMethod: "cash",
  transactionId: "tx-iso-k-1",
});
await apiWith(workerA, "PUT", "/nursery/auto-sync", {
  enabled: true,
  ownerCustomerName: "Nursery",
  ownerCustomerPhone: "0723057972",
  commissionPct: 0,
  sweepRemaining: false,
});
// Warm Isolate B's _mem cache so Isolate B thinks remainingCollectedCents === 50000
const cachedSettleB = await apiWith(workerB, "POST", "/nursery/auto-sync/reconcile", {});
assert.equal(cachedSettleB.json.authoritative.remainingCollectedCents, 50000);
// Record settlement manually on Isolate A (credits Ksh 500 directly)
const manualSettleA = await apiWith(workerA, "POST", "/debts/customer-credit", {
  shopId: "shop-greenlink",
  customerName: "Nursery",
  customerPhone: "0723057972",
  amount: 500,
  recordedBy: "Bruce",
  note: "Manual plant settlement [plant-settle:feePct=0;mode=collected]",
});
assert.equal(manualSettleA.status, 201);
const mumBalAfterManualSettle = sqlite.prepare("SELECT balance FROM debts WHERE id = 'd-mum-open'").get().balance;
// Confirm Isolate B STILL has 50000 in its own _mem!
stats.reset();
const stillStaleB = await apiWith(workerB, "GET", "/nursery/auto-sync");
assert.equal(stillStaleB.json.totals.remainingCollectedCents, 50000);
// Now call manual sweep in Isolate B — MUST NOT double-credit Mum!
const doubleSweepCheckB = await apiWith(workerB, "POST", "/nursery/auto-sync/sweep", { mode: "manual" });
assert.equal(doubleSweepCheckB.status, 200);
assert.equal(doubleSweepCheckB.json.sweep.alreadyDone, true);
assert.equal(doubleSweepCheckB.json.sweep.sweptGrossCents, 0);
assert.equal(doubleSweepCheckB.json.totals.remainingCollectedCents, 0);
assert.equal(
  sqlite.prepare("SELECT balance FROM debts WHERE id = 'd-mum-open'").get().balance,
  mumBalAfterManualSettle,
  "Manual sweep in Isolate B must NEVER double-credit proceeds settled in Isolate A!",
);
await assertReconciled("Scenario K settlement in Isolate A -> manual sweep in Isolate B");

// Scenario L: Two simultaneous manual sweeps interleaved at the exact pre-commit read!
await apiWith(workerA, "PUT", "/nursery/auto-sync", {
  enabled: false,
  ownerCustomerName: "Nursery",
  ownerCustomerPhone: "0723057972",
  commissionPct: 0,
  sweepRemaining: false,
});
await apiWith(workerA, "POST", "/nursery/entries", {
  requestId: "req-iso-l-sale-1",
  businessDate: "2026-12-09",
  varietyId: "var-hass",
  quantity: 4,
  unitPrice: 250, // Ksh 1,000 = 100,000 cents
  paymentMethod: "mpesa",
  transactionId: "tx-iso-l-1",
});
await apiWith(workerA, "PUT", "/nursery/auto-sync", {
  enabled: true,
  ownerCustomerName: "Nursery",
  ownerCustomerPhone: "0723057972",
  commissionPct: 0,
  sweepRemaining: false,
});
const balBeforeConcurrentSweep = sqlite.prepare("SELECT balance FROM debts WHERE id = 'd-mum-open'").get().balance;
const postingsBeforeL = sqlite.prepare("SELECT COUNT(*) AS n FROM nursery_auto_postings WHERE shop_id = 'shop-greenlink'").get().n;

// Force BOTH isolates to read nursery_shop_totals simultaneously before either enters d1.batch()
let arrived = 0;
let releaseBarrier;
const barrierReady = new Promise((resolve) => {
  releaseBarrier = resolve;
});
summaryReadBarrier = async () => {
  arrived += 1;
  if (arrived === 2) {
    summaryReadBarrier = null; // clear barrier before retries
    releaseBarrier();
  } else {
    await barrierReady;
  }
};

const [raceSweep1, raceSweep2] = await Promise.all([
  apiWith(workerA, "POST", "/nursery/auto-sync/sweep", { mode: "manual" }),
  apiWith(workerB, "POST", "/nursery/auto-sync/sweep", { mode: "manual" }),
]);
summaryReadBarrier = null;
assert.equal(raceSweep1.status, 200);
assert.equal(raceSweep2.status, 200);
const totalSweptGross = raceSweep1.json.sweep.sweptGrossCents + raceSweep2.json.sweep.sweptGrossCents;
assert.equal(totalSweptGross, 100000, `Simultaneous manual sweeps combined must sweep 100000 once, got ${totalSweptGross}`);
const alreadyDoneFlags = [raceSweep1.json.sweep.alreadyDone, raceSweep2.json.sweep.alreadyDone].sort();
assert.deepEqual(alreadyDoneFlags, [false, true], "Exactly one concurrent sweep succeeds and the other sees alreadyDone=true");
assert.equal(
  sqlite.prepare("SELECT COUNT(*) AS n FROM nursery_auto_postings WHERE shop_id = 'shop-greenlink'").get().n,
  postingsBeforeL + 1,
  "Exactly 1 nursery_auto_postings row may be inserted across concurrent manual sweeps",
);
assert.equal(
  sqlite.prepare("SELECT balance FROM debts WHERE id = 'd-mum-open'").get().balance,
  balBeforeConcurrentSweep - 1000,
  "Mum must be credited Ksh 1,000 once across two simultaneous manual sweeps",
);
await assertReconciled("Scenario L two simultaneous manual sweeps");

// Scenario M: Initial sweep retried multiple times on isolated shop-sunrise
const sunriseInit = await apiWith(workerA, "PUT", "/nursery/auto-sync", {
  enabled: true,
  ownerCustomerName: "Nursery",
  ownerCustomerPhone: "0723057972",
  commissionPct: 0,
  sweepRemaining: false,
}, sunriseToken);
assert.equal(sunriseInit.status, 200);
const sunriseInitSweep1 = await apiWith(workerA, "POST", "/nursery/auto-sync/sweep", { mode: "initial" }, sunriseToken);
const sunriseInitSweep2 = await apiWith(workerB, "POST", "/nursery/auto-sync/sweep", { mode: "initial" }, sunriseToken);
assert.equal(sunriseInitSweep1.status, 200);
assert.equal(sunriseInitSweep1.json.sweep.alreadyDone, false);
assert.equal(sunriseInitSweep1.json.sweep.sweptGrossCents, 25000);
assert.equal(sunriseInitSweep2.status, 200);
assert.equal(sunriseInitSweep2.json.sweep.alreadyDone, true);
assert.equal(sunriseInitSweep2.json.sweep.sweptGrossCents, 0);
assert.deepEqual(sunriseInitSweep2.json.totals, readAuthoritativeSqlTruth("shop-sunrise"));

// Scenario N: Nursery credit debt cancellation + POS sale void + POS sale return
const prodId = "prod-nursery-test";
sqlite.prepare(
  "INSERT INTO products (id, shop_id, canonical_name, normalized_name, category, purchase_price, selling_price, stock_qty, is_active, created_at, updated_at) VALUES (?, 'shop-greenlink', 'Watering Can', 'watering can', 'Tools', 500, 1000, 50, 1, ?, ?)"
).run(prodId, now, now);

// Part 1: POS credit sale -> return that cuts paid cap MIN(total_amount, amount_paid)
const posDebtSale = await api("POST", "/sales", {
  shopId: "shop-greenlink",
  saleType: "debt",
  paymentMethod: "cash",
  debtCustomerName: "Return Test Buyer",
  debtCustomerPhone: "0712000333",
  items: [{ productId: prodId, qty: 2, unitPrice: 500 }],
});
assert.equal(posDebtSale.status, 201);
const posDebtId = sqlite.prepare("SELECT id FROM debts WHERE sale_id = ?").get(posDebtSale.json.id).id;
// Link as Nursery register credit sale + pay Ksh 800, then process a Ksh 500 sale return -> paid cap shrinks 800 -> 500!
const markNursery = await api("PATCH", `/debts/${posDebtId}`, { notes: "Nursery register credit sale" });
assert.equal(markNursery.status, 200);
const payPosDebt = await api("POST", `/debts/${posDebtId}/payments`, { amount: 800, recordedBy: "Bruce", note: "Cash part pay" });
assert.equal(payPosDebt.status, 201);
await assertReconciled("Scenario N pre-return");
const retRes = await api("POST", `/sales/${posDebtSale.json.id}/returns`, {
  shopId: "shop-greenlink",
  items: [{ productId: prodId, productName: "Watering Can", qty: 1, unitPrice: 500, refundAmount: 500 }],
  reason: "Damaged spout",
  processedBy: "Bruce",
});
assert.equal(retRes.status, 201);
assert.deepEqual(
  (await api("POST", "/nursery/auto-sync/reconcile", {})).json.authoritative,
  readAuthoritativeSqlTruth("shop-greenlink"),
);
await assertReconciled("Scenario N POS sale return on nursery credit debt");

// Part 2: Void POS debt sale (DELETE /sales/:id) that has BOTH nursery link AND [plant-settle:] payment
const voidSaleRes = await api("POST", "/sales", {
  shopId: "shop-greenlink",
  saleType: "debt",
  paymentMethod: "cash",
  debtCustomerName: "Void Test Buyer",
  debtCustomerPhone: "0712000444",
  items: [{ productId: prodId, qty: 2, unitPrice: 500 }],
});
assert.equal(voidSaleRes.status, 201);
const voidDebtId = sqlite.prepare("SELECT id FROM debts WHERE sale_id = ?").get(voidSaleRes.json.id).id;
await api("PATCH", `/debts/${voidDebtId}`, { notes: "Nursery register credit sale" });
await api("POST", `/debts/${voidDebtId}/payments`, {
  amount: 300,
  recordedBy: "Bruce",
  note: "Manual settle void check [plant-settle:feePct=0;mode=collected]",
});
await assertReconciled("Scenario N pre-void");
const doVoidRes = await api("DELETE", `/sales/${voidSaleRes.json.id}`, {
  performedBy: "Bruce",
  reason: "Cancelled order",
});
assert.equal(doVoidRes.status, 204);
assert.equal(sqlite.prepare("SELECT status FROM debts WHERE id = ?").get(voidDebtId).status, "cancelled");
await assertReconciled("Scenario N POS sale void / nursery credit debt cancellation");

// Scenario N extra: Manual [plant-settle:...] payment + reversal restores settled totals cleanly
const extraDebtRes = await api("POST", "/debts", {
  shopId: "shop-greenlink",
  customerName: "Settle Reversal Buyer",
  customerPhone: "0712000555",
  totalAmount: 1000,
  notes: "Nursery register credit sale",
});
assert.equal(extraDebtRes.status, 201);
const manualPlantPay = await api("POST", `/debts/${extraDebtRes.json.id}/payments`, {
  amount: 400,
  recordedBy: "Bruce",
  note: "Manual plant payout [plant-settle:feePct=20;mode=collected]",
});
assert.equal(manualPlantPay.status, 201);
await assertReconciled("Scenario N manual [plant-settle:feePct=20] payment");
const revManualPlantPay = await api("POST", `/debts/${extraDebtRes.json.id}/payments/${manualPlantPay.json.id}/reverse`, {
  reason: "Wrong payout fee",
});
assert.equal(revManualPlantPay.status, 201);
await assertReconciled("Scenario N manual [plant-settle:feePct=20] payment reversal");

// Scenario O: Final check of warm cache vs authoritative source truth
const finalRec = await api("POST", "/nursery/auto-sync/reconcile", {});
assert.deepEqual(finalRec.json.authoritative, readAuthoritativeSqlTruth("shop-greenlink"));

// Scenario P: Pre-CAS DB upgrade idempotency check (upgrading a DB that already ran v2 without `version` column)
const upgradeSqlite = new DatabaseSync(":memory:");
upgradeSqlite.exec(bm[1]);
for (const sql of preFixDDL) try { upgradeSqlite.exec(sql); } catch {}
for (const m of prevMarkers) {
  upgradeSqlite.prepare("INSERT INTO app_migrations (key, applied_at) VALUES (?, ?)").run(m, now);
}
upgradeSqlite.exec(`
  CREATE TABLE nursery_shop_totals (
    shop_id TEXT PRIMARY KEY REFERENCES shops(id),
    collected_till_cents INTEGER NOT NULL DEFAULT 0,
    credit_sales_cents INTEGER NOT NULL DEFAULT 0,
    paid_credit_debt_cents INTEGER NOT NULL DEFAULT 0,
    settled_net_cents INTEGER NOT NULL DEFAULT 0,
    settled_gross_cents INTEGER NOT NULL DEFAULT 0,
    has_initial_sweep INTEGER NOT NULL DEFAULT 0,
    settlement_count INTEGER NOT NULL DEFAULT 0,
    is_stale INTEGER NOT NULL DEFAULT 0,
    reconciled_at TEXT,
    updated_at TEXT NOT NULL
  );
  INSERT INTO shops (id, name, owner_pin_hash, cashier_pin_hash, created_at) VALUES ('shop-legacy', 'Legacy Nursery', 'h', 'h', '${now}');
  INSERT INTO nursery_shop_totals VALUES ('shop-legacy', 77777, 0, 0, 0, 0, 0, 0, 0, '${now}', '${now}');
  INSERT INTO app_migrations VALUES ('nursery-perf-d1-opt-v2', '${now}');
`);
const { default: workerUpgrade } = await import(bundleUrlA + "&upgrade=1");
const { d1: upgD1, stats: upgStats } = createInstrumentedD1(upgradeSqlite);
const upgKv = createMemoryKV();
await upgKv.put("tok-upg", JSON.stringify({ shopId: "shop-legacy", shopName: "Legacy Nursery", role: "owner", userName: "Owner" }));
const upgRes = await workerUpgrade.fetch(
  new Request("https://worker.test/api/nursery/auto-sync", { headers: { Authorization: "Bearer tok-upg" } }),
  { DB: upgD1, SESSIONS: upgKv, NODE_ENV: "production" },
  { waitUntil() {} },
);
assert.equal(upgRes.status, 200);
// Sentinel 77777 must remain untouched (backfill NOT re-run!), while version column was added cleanly
const upgBody = await upgRes.json();
assert.equal(upgBody.totals.collectedTillCents, 77777, "CAS upgrade must not re-run historical backfill");
assert.ok(
  upgradeSqlite.prepare("PRAGMA table_info(nursery_shop_totals)").all().some((c) => c.name === "version"),
  "Pre-CAS upgrade must add version column idempotently",
);
assert.ok(
  upgradeSqlite.prepare("SELECT key FROM app_migrations WHERE key = 'nursery-perf-d1-opt-v2-cas'").get(),
  "Pre-CAS upgrade must record CAS marker",
);
// Second request on same upgraded DB must skip PRAGMA/ALTER completely
upgStats.reset();
const upgRes2 = await workerUpgrade.fetch(
  new Request("https://worker.test/api/nursery/auto-sync/sweep", {
    method: "POST",
    headers: { Authorization: "Bearer tok-upg", "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "manual" }),
  }),
  { DB: upgD1, SESSIONS: upgKv, NODE_ENV: "production" },
  { waitUntil() {} },
);
assert.equal(upgRes2.status, 200);
assert.equal(upgStats.queries.some((q) => q.sql.includes("PRAGMA table_info")), false);

// Also test GET /debts/settlement-payments and GET /reports/dashboard
stats.reset();
const spRes = await api("GET", "/debts/settlement-payments?shopId=shop-greenlink");
assert.equal(spRes.status, 200);
assert.ok(Array.isArray(spRes.json.payments) && spRes.json.payments.length > 0);
const settlementPaymentsStats = [...stats.queries];

const dashRes = await api("GET", "/reports/dashboard?shopId=shop-greenlink&date=2026-12-09");
assert.equal(dashRes.status, 200);

// Test cold/stale read self-healing via fresh worker module import or stale flag after cache clear:
// Marking is_stale = 1 + triggering a batch mutation refresh or fresh isolate check:
sqlite.prepare("UPDATE nursery_shop_totals SET is_stale = 1, paid_credit_debt_cents = 123 WHERE shop_id = 'shop-greenlink'").run();
const staleRec = await api("POST", "/nursery/auto-sync/reconcile", {});
assert.equal(staleRec.status, 200);
assert.equal(staleRec.json.repaired, true);
assert.equal(sqlite.prepare("SELECT is_stale FROM nursery_shop_totals WHERE shop_id = 'shop-greenlink'").get().is_stale, 0);

// Measure VM steps for GET /debts/settlement-payments query vs legacy equivalent, and cold summary read:
const summaryReadStmt = sqlite.prepare("SELECT collected_till_cents, credit_sales_cents, paid_credit_debt_cents, settled_net_cents, settled_gross_cents, has_initial_sweep, settlement_count, is_stale FROM nursery_shop_totals WHERE shop_id = ? LIMIT 1");
summaryReadStmt.get("shop-greenlink");
const coldSummaryVmSteps = summaryReadStmt.stat("vmStep");

const spOptStmt = sqlite.prepare(`WITH plant_dp AS (
  SELECT dp.id, dp.debt_id, dp.amount, dp.recorded_by, dp.paid_at, dp.payment_type, dp.note
  FROM debt_payments dp
  WHERE dp.payment_type != 'reversal'
    AND ((dp.amount > 0 AND (INSTR(LOWER(COALESCE(dp.note, '')), '[plant-settle:') > 0 OR (TRIM(COALESCE(dp.recorded_by, '')) = 'Nursery' AND INSTR(LOWER(COALESCE(dp.note, '')), 'nursery supplier') > 0))) OR INSTR(LOWER(COALESCE(dp.note, '')), '[plant-settle-adj:') > 0)
)
SELECT dp.amount FROM plant_dp dp CROSS JOIN debts d ON d.id = dp.debt_id WHERE d.shop_id = ? AND d.status != 'cancelled' AND NOT EXISTS (SELECT 1 FROM debt_payments rev WHERE rev.debt_id = dp.debt_id AND rev.payment_type = 'reversal' AND rev.reversal_of_id = dp.id)`);
spOptStmt.all("shop-greenlink");
const spOptVmSteps = spOptStmt.stat("vmStep");

const spLegacyStmt = sqlite.prepare(`SELECT dp.amount FROM debt_payments dp INNER JOIN debts d ON d.id = dp.debt_id WHERE d.shop_id = ? AND d.status != 'cancelled' AND dp.payment_type != 'reversal' AND ((dp.amount > 0 AND (LOWER(COALESCE(dp.note, '')) LIKE '%[plant-settle:%' OR (TRIM(COALESCE(dp.recorded_by, '')) = 'Nursery' AND LOWER(COALESCE(dp.note, '')) LIKE '%nursery supplier%'))) OR LOWER(COALESCE(dp.note, '')) LIKE '%[plant-settle-adj:%') AND NOT EXISTS (SELECT 1 FROM debt_payments rev WHERE rev.debt_id = dp.debt_id AND rev.payment_type = 'reversal' AND rev.reversal_of_id = dp.id)`);
spLegacyStmt.all("shop-greenlink");
const spLegacyVmSteps = spLegacyStmt.stat("vmStep");

const spOptPlan = sqlite.prepare(`EXPLAIN QUERY PLAN WITH plant_dp AS (
  SELECT dp.id, dp.debt_id, dp.amount, dp.recorded_by, dp.paid_at, dp.payment_type, dp.note
  FROM debt_payments dp
  WHERE dp.payment_type != 'reversal'
    AND ((dp.amount > 0 AND (INSTR(LOWER(COALESCE(dp.note, '')), '[plant-settle:') > 0 OR (TRIM(COALESCE(dp.recorded_by, '')) = 'Nursery' AND INSTR(LOWER(COALESCE(dp.note, '')), 'nursery supplier') > 0))) OR INSTR(LOWER(COALESCE(dp.note, '')), '[plant-settle-adj:') > 0)
)
SELECT dp.amount FROM plant_dp dp CROSS JOIN debts d ON d.id = dp.debt_id WHERE d.shop_id = ? AND d.status != 'cancelled' AND NOT EXISTS (SELECT 1 FROM debt_payments rev WHERE rev.debt_id = dp.debt_id AND rev.payment_type = 'reversal' AND rev.reversal_of_id = dp.id)`).all("shop-greenlink").map((r) => r.detail);
assert.ok(
  spOptPlan.join(" | ").includes("idx_debt_payments_plant_links"),
  `Settlement payments query must use idx_debt_payments_plant_links partial index: ${spOptPlan.join(" | ")}`,
);

console.log(JSON.stringify({
  spOptPlan,
  ok: true,
  scenariosPassed: 15,
  paidCreditDebtCentsMatch: legacyPaid === afterPaid,
  beforePlan,
  afterPlan,
  beforeVmSteps,
  afterVmSteps,
  coldSummaryVmSteps,
  vmStepReductionFactor: Number((beforeVmSteps / afterVmSteps).toFixed(1)),
  summaryVsLegacyFactor: Number((beforeVmSteps / coldSummaryVmSteps).toFixed(1)),
  settlementPaymentsQueryStats: settlementPaymentsStats,
  spLegacyVmSteps,
  spOptVmSteps,
  spReductionFactor: Number((spLegacyVmSteps / spOptVmSteps).toFixed(1)),
  sunriseIsolatedPaidCreditDebtCents: sunriseAuto.json.totals.paidCreditDebtCents,
  settlementPaymentsCount: spRes.json.payments.length,
}, null, 2));

} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
