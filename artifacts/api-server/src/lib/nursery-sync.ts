import { desc, eq, and } from "drizzle-orm";
import { debts, debtPayments } from "@workspace/db/schema";
import type { Db } from "./db";
import { CK, CACHE_TTL, kvDel, kvGet, kvSet } from "./cache";
import {
  creditBalance,
  getCustomerCreditSources,
  getCustomerOutstandingDebts,
  matchesCustomerIdentities,
  type CustomerIdentity,
} from "./debt-credit";
import { customerNameKey, normalizeCustomerName, phonesMatch } from "./normalize";

export interface NurserySyncConfig {
  shopId: string;
  enabled: boolean;
  ownerCustomerName: string;
  ownerCustomerPhone: string;
  commissionPct: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface CollectedPlantTotals {
  collectedTillCents: number;
  creditSalesCents: number;
  paidCreditDebtCents: number;
  totalCollectedCents: number;
  settledNetCents: number;
  settledGrossCents: number;
  remainingCollectedCents: number;
  hasInitialSweep: boolean;
  settlementCount: number;
}

const PLANT_SETTLE_TAG_RE = /\[plant-settle(?:-adj)?:([^\]]+)\]/i;
export const INITIAL_SWEEP_SOURCE_KEY = "initial-collected-sweep-v1";

function clampFeePct(value: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(95, Math.max(0, Math.round((n + Number.EPSILON) * 100) / 100));
}

export function roundMoney(value: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function formatKESLabel(amount: number): string {
  return `Ksh ${roundMoney(amount).toLocaleString("en-KE", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

export function isNurseryCreditDebtNote(notes: string | null | undefined): boolean {
  return String(notes ?? "").trim() === "Nursery register credit sale";
}

export async function isNurseryCreditDebt(
  d1: D1Database,
  shopId: string,
  debt: { id: string; notes?: string | null },
): Promise<boolean> {
  if (isNurseryCreditDebtNote(debt.notes)) return true;
  const linked = await d1
    .prepare("SELECT 1 AS found FROM nursery_sale_entries WHERE shop_id = ? AND debt_id = ? LIMIT 1")
    .bind(shopId, debt.id)
    .first<{ found: number }>();
  return Boolean(linked?.found);
}

export function buildAutoPlantSettleNote(params: {
  label: string;
  grossCents: number;
  feePct: number;
  netCents: number;
  isCreditTopUp?: boolean;
  isAdjustment?: boolean;
}): string {
  const feePct = clampFeePct(params.feePct);
  const net = roundMoney(params.netCents / 100);
  const gross = roundMoney(params.grossCents / 100);
  const shopShare = Math.max(0, roundMoney(gross - net));
  const tagName = params.isAdjustment ? "plant-settle-adj" : "plant-settle";

  if (params.isAdjustment) {
    const absNet = Math.abs(net);
    const absGross = Math.abs(gross);
    const details =
      feePct > 0
        ? `Gross -${formatKESLabel(absGross)} · Net -${formatKESLabel(absNet)}`
        : `${formatKESLabel(absNet)}`;
    return `Auto plant adjustment: ${params.label} (-${details}) [${tagName}:feePct=${feePct};mode=collected;auto=1]`;
  }

  const prefix = params.isCreditTopUp
    ? `Auto plant credit (${params.label})`
    : `Auto settled from plant sales (${params.label})`;
  const breakdown =
    feePct > 0
      ? `Gross ${formatKESLabel(gross)} · Shop ${feePct}% (${formatKESLabel(shopShare)}) · Net ${formatKESLabel(net)}`
      : `Plant proceeds ${formatKESLabel(net)}`;
  return `${prefix} — ${breakdown} [${tagName}:feePct=${feePct};mode=collected;auto=1]`;
}

export function parsePlantNoteFeePct(note: string | null | undefined, recordedBy: string | null | undefined): {
  isPlantLinked: boolean;
  isAdjustment: boolean;
  feePct: number;
} {
  const text = String(note ?? "");
  const match = text.match(PLANT_SETTLE_TAG_RE);
  if (match) {
    let feePct = 0;
    for (const part of match[1]!.split(";")) {
      const [k, v] = part.split("=");
      if (k === "feePct") feePct = clampFeePct(Number(v));
    }
    return {
      isPlantLinked: true,
      isAdjustment: text.toLowerCase().includes("[plant-settle-adj:"),
      feePct,
    };
  }
  if (String(recordedBy ?? "").trim() === "Nursery" && text.toLowerCase().includes("nursery supplier")) {
    return { isPlantLinked: true, isAdjustment: false, feePct: 0 };
  }
  return { isPlantLinked: false, isAdjustment: false, feePct: 0 };
}

/**
 * Loads (and on first run safely initializes) per-shop Nursery Auto-Sync config in D1.
 * Shops that already linked a nursery customer/supplier or recorded [plant-settle:...]
 * settlements default to enabled=true targeting that account so no manual click is required.
 */
export async function getNurserySyncConfig(
  d1: D1Database,
  kv: KVNamespace,
  shopId: string,
  opts?: { bypassCache?: boolean },
): Promise<NurserySyncConfig> {
  if (!opts?.bypassCache) {
    const cached = await kvGet<NurserySyncConfig>(kv, CK.nurserySync(shopId));
    if (cached) return cached;
  }

  const existing = await d1
    .prepare(
      `SELECT shop_id AS shopId, enabled, owner_customer_name AS ownerCustomerName,
         owner_customer_phone AS ownerCustomerPhone, commission_pct AS commissionPct,
         updated_by AS updatedBy, updated_at AS updatedAt
       FROM nursery_auto_sync
       WHERE shop_id = ?
       LIMIT 1`,
    )
    .bind(shopId)
    .first<{
      shopId: string;
      enabled: number;
      ownerCustomerName: string;
      ownerCustomerPhone: string;
      commissionPct: number;
      updatedBy: string | null;
      updatedAt: string | null;
    }>();

  if (existing) {
    const cfg: NurserySyncConfig = {
      shopId: existing.shopId,
      enabled: Boolean(existing.enabled),
      ownerCustomerName: existing.ownerCustomerName || "Nursery",
      ownerCustomerPhone: existing.ownerCustomerPhone || "",
      commissionPct: clampFeePct(existing.commissionPct),
      updatedBy: existing.updatedBy ?? null,
      updatedAt: existing.updatedAt ?? null,
    };
    await kvSet(kv, CK.nurserySync(shopId), cfg, CACHE_TTL.nurserySync);
    return cfg;
  }

  // Detect an already-linked nursery supplier or past plant-settled customer account.
  const linkedSupplier = await d1
    .prepare(
      `SELECT c.name AS customerName, c.phone AS customerPhone
       FROM suppliers s
       INNER JOIN customers c ON c.id = s.customer_id AND c.shop_id = s.shop_id
       WHERE s.shop_id = ?
       ORDER BY s.created_at ASC
       LIMIT 1`,
    )
    .bind(shopId)
    .first<{ customerName: string; customerPhone: string }>();

  const settledAccount =
    linkedSupplier ??
    (await d1
      .prepare(
        `SELECT d.customer_name AS customerName, d.customer_phone AS customerPhone
         FROM debt_payments dp
         INNER JOIN debts d ON d.id = dp.debt_id
         WHERE d.shop_id = ?
           AND d.status != 'cancelled'
           AND dp.payment_type != 'reversal'
           AND dp.amount > 0
           AND LOWER(COALESCE(dp.note, '')) LIKE '%[plant-settle:%'
         ORDER BY COALESCE(dp.paid_at, d.created_at) DESC
         LIMIT 1`,
      )
      .bind(shopId)
      .first<{ customerName: string; customerPhone: string }>());

  if (settledAccount) {
    const now = new Date().toISOString();
    const ownerName = normalizeCustomerName(settledAccount.customerName || "Nursery");
    const ownerPhone = String(settledAccount.customerPhone ?? "").trim();
    await d1
      .prepare(
        `INSERT OR IGNORE INTO nursery_auto_sync
          (shop_id, enabled, owner_customer_name, owner_customer_phone, commission_pct, updated_by, updated_at)
         VALUES (?, 1, ?, ?, 0, 'System Auto-Setup', ?)`,
      )
      .bind(shopId, ownerName, ownerPhone, now)
      .run();

    const persisted = await d1
      .prepare(
        `SELECT shop_id AS shopId, enabled, owner_customer_name AS ownerCustomerName,
           owner_customer_phone AS ownerCustomerPhone, commission_pct AS commissionPct,
           updated_by AS updatedBy, updated_at AS updatedAt
         FROM nursery_auto_sync WHERE shop_id = ? LIMIT 1`,
      )
      .bind(shopId)
      .first<any>();

    const cfg: NurserySyncConfig = {
      shopId,
      enabled: persisted ? Boolean(persisted.enabled) : true,
      ownerCustomerName: persisted?.ownerCustomerName ?? ownerName,
      ownerCustomerPhone: persisted?.ownerCustomerPhone ?? ownerPhone,
      commissionPct: clampFeePct(persisted?.commissionPct ?? 0),
      updatedBy: persisted?.updatedBy ?? "System Auto-Setup",
      updatedAt: persisted?.updatedAt ?? now,
    };
    await kvSet(kv, CK.nurserySync(shopId), cfg, CACHE_TTL.nurserySync);
    return cfg;
  }

  // Suggest an unlinked "Nursery" debt customer if present, without forcing auto-sync on other shops.
  const nurseryDebt = await d1
    .prepare(
      `SELECT customer_name AS customerName, customer_phone AS customerPhone
       FROM debts
       WHERE shop_id = ? AND status != 'cancelled' AND lower(trim(customer_name)) = 'nursery'
       ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(shopId)
    .first<{ customerName: string; customerPhone: string }>();

  const defaultCfg: NurserySyncConfig = {
    shopId,
    enabled: false,
    ownerCustomerName: nurseryDebt ? normalizeCustomerName(nurseryDebt.customerName) : "Nursery",
    ownerCustomerPhone: nurseryDebt?.customerPhone?.trim() ?? "",
    commissionPct: 0,
    updatedBy: null,
    updatedAt: null,
  };
  await kvSet(kv, CK.nurserySync(shopId), defaultCfg, CACHE_TTL.nurserySync);
  return defaultCfg;
}

export async function saveNurserySyncConfig(
  d1: D1Database,
  kv: KVNamespace,
  shopId: string,
  params: {
    enabled: boolean;
    ownerCustomerName: string;
    ownerCustomerPhone: string;
    commissionPct: number;
    updatedBy: string;
  },
): Promise<NurserySyncConfig> {
  const now = new Date().toISOString();
  const cleanName = normalizeCustomerName(params.ownerCustomerName || "Nursery") || "Nursery";
  const cleanPhone = String(params.ownerCustomerPhone ?? "").trim();
  const cleanFee = clampFeePct(params.commissionPct);

  await d1
    .prepare(
      `INSERT INTO nursery_auto_sync
        (shop_id, enabled, owner_customer_name, owner_customer_phone, commission_pct, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(shop_id) DO UPDATE SET
         enabled = excluded.enabled,
         owner_customer_name = excluded.owner_customer_name,
         owner_customer_phone = excluded.owner_customer_phone,
         commission_pct = excluded.commission_pct,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
    .bind(shopId, params.enabled ? 1 : 0, cleanName, cleanPhone, cleanFee, params.updatedBy, now)
    .run();

  const updated: NurserySyncConfig = {
    shopId,
    enabled: Boolean(params.enabled),
    ownerCustomerName: cleanName,
    ownerCustomerPhone: cleanPhone,
    commissionPct: cleanFee,
    updatedBy: params.updatedBy,
    updatedAt: now,
  };
  await kvDel(kv, CK.nurserySync(shopId));
  await kvSet(kv, CK.nurserySync(shopId), updated, CACHE_TTL.nurserySync);
  return updated;
}

/**
 * Authoritative Nursery Auto-Sync config read directly from D1 (bypasses isolate-local cache).
 * Required for sweeps, settlements, and write handlers so multi-isolate config changes are immediate.
 */
export async function getAuthoritativeNurserySyncConfig(
  d1: D1Database,
  kv: KVNamespace,
  shopId: string,
): Promise<NurserySyncConfig> {
  return getNurserySyncConfig(d1, kv, shopId, { bypassCache: true });
}

/**
 * When a shop enables Nursery Auto-Sync and Mum takes goods on debt under EITHER
 * her linked account name ("Nursery") OR her phone ("0723057972" / CRM profile phone),
 * resolve both identities so her plant credit cuts the debt automatically.
 */
export async function resolveEffectiveCreditIdentities(
  d1: D1Database,
  kv: KVNamespace,
  shopId: string,
  customerName: string,
  customerPhone?: string | null,
): Promise<{ config: NurserySyncConfig; extraIdentities: CustomerIdentity[]; matchesOwner: boolean }> {
  const config = await getAuthoritativeNurserySyncConfig(d1, kv, shopId);
  const extraIdentities: CustomerIdentity[] = [];
  if (!config.enabled) {
    return { config, extraIdentities, matchesOwner: false };
  }

  const ownerIdentity: CustomerIdentity = {
    customerName: config.ownerCustomerName,
    customerPhone: config.ownerCustomerPhone,
  };
  let matches = matchesCustomerIdentities(
    { customerName, customerPhone: String(customerPhone ?? "") },
    [ownerIdentity],
  );

  // If the cashier only typed a nickname (e.g. "Mum") with no phone, check CRM profile phone once.
  if (!matches && !String(customerPhone ?? "").trim() && customerName.trim()) {
    const crmRow = await d1
      .prepare("SELECT phone FROM customers WHERE shop_id = ? AND lower(trim(name)) = ? LIMIT 1")
      .bind(shopId, customerNameKey(customerName))
      .first<{ phone: string }>();
    if (crmRow?.phone && phonesMatch(crmRow.phone, config.ownerCustomerPhone)) {
      matches = true;
    }
  }

  if (matches) {
    extraIdentities.push(ownerIdentity);
  }
  return { config, extraIdentities, matchesOwner: matches };
}

/**
 * Authoritative collected-pool totals directly from D1 source tables:
 *   Collected = (Cash + M-Pesa nursery sales) + (already-paid amount on Nursery credit debts)
 *   Remaining = max(0, Collected - SettledGross)
 *
 * Uses rewritten indexed queries (no OR EXISTS nested loop scan on nursery_sale_entries
 * and partial index on debt_payments plant settlements).
 */
export async function computeCollectedPlantTotalsFromSource(
  d1: D1Database,
  shopId: string,
): Promise<CollectedPlantTotals> {
  const [tillRow, creditPaidRow, settledRows, sweepRow] = await Promise.all([
    d1
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN payment_method IN ('cash', 'mpesa') THEN total_amount_cents ELSE 0 END), 0) AS collectedTillCents,
           COALESCE(SUM(CASE WHEN payment_method = 'credit' THEN total_amount_cents ELSE 0 END), 0) AS creditSalesCents
         FROM nursery_daily_sales
         WHERE shop_id = ?`,
      )
      .bind(shopId)
      .first<{ collectedTillCents: number; creditSalesCents: number }>(),
    d1
      .prepare(
        `SELECT COALESCE(SUM(
           CAST(ROUND(MIN(MAX(0, d.total_amount), MAX(0, d.amount_paid)) * 100) AS INTEGER)
         ), 0) AS paidCreditDebtCents
         FROM (
           SELECT id
           FROM debts
           WHERE shop_id = ?1
             AND status != 'cancelled'
             AND amount_paid > 0
             AND notes = 'Nursery register credit sale'
           UNION
           SELECT e.debt_id AS id
           FROM nursery_sale_entries e
           WHERE e.shop_id = ?1
             AND e.debt_id IS NOT NULL
         ) nc
         CROSS JOIN debts d ON d.id = nc.id
         WHERE d.shop_id = ?1
           AND d.status != 'cancelled'
           AND d.amount_paid > 0`,
      )
      .bind(shopId)
      .first<{ paidCreditDebtCents: number }>(),
    d1
      .prepare(
        `WITH plant_dp AS (
           SELECT dp.id, dp.debt_id, dp.amount, dp.recorded_by AS recordedBy, dp.note
           FROM debt_payments dp
           WHERE dp.payment_type != 'reversal'
             AND (
               (dp.amount > 0 AND (
                 INSTR(LOWER(COALESCE(dp.note, '')), '[plant-settle:') > 0
                 OR (TRIM(COALESCE(dp.recorded_by, '')) = 'Nursery' AND INSTR(LOWER(COALESCE(dp.note, '')), 'nursery supplier') > 0)
               ))
               OR INSTR(LOWER(COALESCE(dp.note, '')), '[plant-settle-adj:') > 0
             )
         )
         SELECT dp.amount, dp.recordedBy, dp.note
         FROM plant_dp dp
         CROSS JOIN debts d ON d.id = dp.debt_id
         WHERE d.shop_id = ?
           AND d.status != 'cancelled'
           AND NOT EXISTS (
             SELECT 1 FROM debt_payments rev
             WHERE rev.debt_id = dp.debt_id
               AND rev.payment_type = 'reversal'
               AND rev.reversal_of_id = dp.id
           )`,
      )
      .bind(shopId)
      .all<{ amount: number; recordedBy: string | null; note: string | null }>(),
    d1
      .prepare("SELECT 1 AS found FROM nursery_auto_postings WHERE shop_id = ? AND source_key = ? LIMIT 1")
      .bind(shopId, INITIAL_SWEEP_SOURCE_KEY)
      .first<{ found: number }>(),
  ]);

  let settledNetCents = 0;
  let settledGrossCents = 0;
  let settlementCount = 0;
  for (const row of settledRows.results ?? []) {
    const netAmount = Number(row.amount || 0);
    if (!Number.isFinite(netAmount) || Math.abs(netAmount) < 0.005) continue;
    const parsed = parsePlantNoteFeePct(row.note, row.recordedBy);
    if (!parsed.isPlantLinked) continue;
    const rate = (100 - parsed.feePct) / 100;
    const grossAmount = rate > 0 ? netAmount / rate : netAmount;
    settledNetCents += Math.round(netAmount * 100);
    settledGrossCents += Math.round(grossAmount * 100);
    if (!parsed.isAdjustment) settlementCount += 1;
  }

  const collectedTillCents = Math.round(Number(tillRow?.collectedTillCents ?? 0));
  const creditSalesCents = Math.round(Number(tillRow?.creditSalesCents ?? 0));
  const paidCreditDebtCents = Math.round(Number(creditPaidRow?.paidCreditDebtCents ?? 0));
  const totalCollectedCents = collectedTillCents + paidCreditDebtCents;
  const remainingCollectedCents = Math.max(0, totalCollectedCents - settledGrossCents);

  return {
    collectedTillCents,
    creditSalesCents,
    paidCreditDebtCents,
    totalCollectedCents,
    settledNetCents,
    settledGrossCents,
    remainingCollectedCents,
    hasInitialSweep: Boolean(sweepRow?.found),
    settlementCount,
  };
}

/**
 * Single transactional D1 statement that refreshes the per-shop materialized
 * summary in `nursery_shop_totals` from the committed/in-batch source tables.
 * Safe to place at the end of any `d1.batch(...)` mutation so the summary row
 * stays atomically synchronized with `nursery_daily_sales`, `debts`, and `debt_payments`.
 */
export function buildSyncNurseryShopTotalsStatement(
  d1: D1Database,
  shopId: string,
  now: string = new Date().toISOString(),
): D1PreparedStatement {
  return d1
    .prepare(
      `WITH plant_dp AS (
         SELECT
           dp.id,
           dp.debt_id,
           dp.amount,
           CASE
             WHEN INSTR(LOWER(COALESCE(dp.note, '')), '[plant-settle-adj:') > 0 THEN 1 ELSE 0
           END AS is_adj,
           CASE
             WHEN INSTR(LOWER(COALESCE(dp.note, '')), 'feepct=') > 0 THEN
               MIN(95.0, MAX(0.0, ROUND(CAST(
                 SUBSTR(
                   REPLACE(LOWER(COALESCE(dp.note, '')), ']', ';'),
                   INSTR(LOWER(COALESCE(dp.note, '')), 'feepct=') + 7,
                   INSTR(SUBSTR(REPLACE(LOWER(COALESCE(dp.note, '')), ']', ';'), INSTR(LOWER(COALESCE(dp.note, '')), 'feepct=') + 7) || ';', ';') - 1
                 ) AS REAL
               ), 2)))
             ELSE 0.0
           END AS fee_pct
         FROM debt_payments dp
         WHERE dp.payment_type != 'reversal'
           AND ABS(dp.amount) >= 0.005
           AND (
             (dp.amount > 0 AND (
               INSTR(LOWER(COALESCE(dp.note, '')), '[plant-settle:') > 0
               OR (TRIM(COALESCE(dp.recorded_by, '')) = 'Nursery' AND INSTR(LOWER(COALESCE(dp.note, '')), 'nursery supplier') > 0)
             ))
             OR INSTR(LOWER(COALESCE(dp.note, '')), '[plant-settle-adj:') > 0
           )
       ),
       settled_agg AS (
         SELECT
           COALESCE(SUM(CAST(ROUND(dp.amount * 100) AS INTEGER)), 0) AS settled_net_cents,
           COALESCE(SUM(CAST(ROUND(
             (CASE WHEN (100.0 - dp.fee_pct) / 100.0 > 0 THEN dp.amount / ((100.0 - dp.fee_pct) / 100.0) ELSE dp.amount END) * 100
           ) AS INTEGER)), 0) AS settled_gross_cents,
           COALESCE(SUM(CASE WHEN dp.is_adj = 0 THEN 1 ELSE 0 END), 0) AS settlement_count
         FROM plant_dp dp
         CROSS JOIN debts d ON d.id = dp.debt_id
         WHERE d.shop_id = ?1
           AND d.status != 'cancelled'
           AND NOT EXISTS (
             SELECT 1 FROM debt_payments rev
             WHERE rev.debt_id = dp.debt_id
               AND rev.payment_type = 'reversal'
               AND rev.reversal_of_id = dp.id
           )
       ),
       till_agg AS (
         SELECT
           COALESCE(SUM(CASE WHEN payment_method IN ('cash', 'mpesa') THEN total_amount_cents ELSE 0 END), 0) AS collected_till_cents,
           COALESCE(SUM(CASE WHEN payment_method = 'credit' THEN total_amount_cents ELSE 0 END), 0) AS credit_sales_cents
         FROM nursery_daily_sales
         WHERE shop_id = ?1
       ),
       credit_paid_agg AS (
         SELECT COALESCE(SUM(
           CAST(ROUND(MIN(MAX(0, d.total_amount), MAX(0, d.amount_paid)) * 100) AS INTEGER)
         ), 0) AS paid_credit_debt_cents
         FROM (
           SELECT id
           FROM debts
           WHERE shop_id = ?1
             AND status != 'cancelled'
             AND amount_paid > 0
             AND notes = 'Nursery register credit sale'
           UNION
           SELECT e.debt_id AS id
           FROM nursery_sale_entries e
           WHERE e.shop_id = ?1
             AND e.debt_id IS NOT NULL
         ) nc
         CROSS JOIN debts d ON d.id = nc.id
         WHERE d.shop_id = ?1
           AND d.status != 'cancelled'
           AND d.amount_paid > 0
       ),
       sweep_agg AS (
         SELECT EXISTS(
           SELECT 1 FROM nursery_auto_postings
           WHERE shop_id = ?1 AND source_key = ?2
         ) AS has_initial_sweep
       )
       INSERT INTO nursery_shop_totals (
         shop_id, collected_till_cents, credit_sales_cents, paid_credit_debt_cents,
         settled_net_cents, settled_gross_cents, has_initial_sweep, settlement_count,
         version, is_stale, reconciled_at, updated_at
       )
       SELECT
         ?1,
         till_agg.collected_till_cents,
         till_agg.credit_sales_cents,
         credit_paid_agg.paid_credit_debt_cents,
         settled_agg.settled_net_cents,
         settled_agg.settled_gross_cents,
         sweep_agg.has_initial_sweep,
         settled_agg.settlement_count,
         1,
         0,
         ?3,
         ?3
       FROM till_agg, credit_paid_agg, settled_agg, sweep_agg
       WHERE 1 = 1
       ON CONFLICT(shop_id) DO UPDATE SET
         collected_till_cents = excluded.collected_till_cents,
         credit_sales_cents = excluded.credit_sales_cents,
         paid_credit_debt_cents = excluded.paid_credit_debt_cents,
         settled_net_cents = excluded.settled_net_cents,
         settled_gross_cents = excluded.settled_gross_cents,
         has_initial_sweep = excluded.has_initial_sweep,
         settlement_count = excluded.settlement_count,
         version = nursery_shop_totals.version + 1,
         is_stale = 0,
         reconciled_at = excluded.reconciled_at,
         updated_at = excluded.updated_at`,
    )
    .bind(shopId, INITIAL_SWEEP_SOURCE_KEY, now);
}

/**
 * Computes exact `settled_net_cents`, `settled_gross_cents`, and `settlement_count` deltas
 * matching `computeCollectedPlantTotalsFromSource` down to cent rounding.
 */
export function computePlantSettlementDelta(
  entries: Array<{ amount: number; note?: string | null; recordedBy?: string | null; sign?: 1 | -1 }>,
): { deltaSettledNetCents: number; deltaSettledGrossCents: number; deltaSettlementCount: number } {
  let deltaSettledNetCents = 0;
  let deltaSettledGrossCents = 0;
  let deltaSettlementCount = 0;
  for (const entry of entries) {
    const netAmount = Number(entry.amount || 0);
    if (!Number.isFinite(netAmount) || Math.abs(netAmount) < 0.005) continue;
    const parsed = parsePlantNoteFeePct(entry.note, entry.recordedBy);
    if (!parsed.isPlantLinked) continue;
    const rate = (100 - parsed.feePct) / 100;
    const grossAmount = rate > 0 ? netAmount / rate : netAmount;
    const sign = entry.sign ?? 1;
    deltaSettledNetCents += sign * Math.round(netAmount * 100);
    deltaSettledGrossCents += sign * Math.round(grossAmount * 100);
    if (!parsed.isAdjustment) {
      deltaSettlementCount += sign;
    }
  }
  return { deltaSettledNetCents, deltaSettledGrossCents, deltaSettlementCount };
}

/**
 * Single O(1) atomic D1 statement updating `nursery_shop_totals` by exact deltas inside the
 * write batch without scanning source tables. Caller must ensure a non-stale row exists
 * (see `ensureFreshNurseryShopTotalsRow`) or use `expectedVersion` for CAS sweeps.
 */
export function buildAtomicDeltaNurseryTotalsStatement(
  d1: D1Database,
  params: {
    shopId: string;
    deltaCollectedTillCents?: number;
    deltaCreditSalesCents?: number;
    deltaPaidCreditDebtCents?: number;
    deltaSettledNetCents?: number;
    deltaSettledGrossCents?: number;
    deltaSettlementCount?: number;
    markInitialSweep?: boolean;
    expectedVersion?: number;
    onlyIfMissingRequestId?: string;
    now?: string;
  },
): D1PreparedStatement {
  const now = params.now ?? new Date().toISOString();
  const hasVersionGuard = params.expectedVersion !== undefined;
  const hasRequestGuard = Boolean(params.onlyIfMissingRequestId);
  const sql = `UPDATE nursery_shop_totals
    SET collected_till_cents = MAX(0, collected_till_cents + ?),
        credit_sales_cents = MAX(0, credit_sales_cents + ?),
        paid_credit_debt_cents = MAX(0, paid_credit_debt_cents + ?),
        settled_net_cents = settled_net_cents + ?,
        settled_gross_cents = settled_gross_cents + ?,
        has_initial_sweep = CASE WHEN ? THEN 1 ELSE has_initial_sweep END,
        settlement_count = MAX(0, settlement_count + ?),
        version = version + 1,
        is_stale = 0,
        updated_at = ?
    WHERE shop_id = ? AND is_stale = 0${hasVersionGuard ? " AND version = ?" : ""}${hasRequestGuard ? " AND NOT EXISTS (SELECT 1 FROM nursery_entry_requests WHERE id = ? AND shop_id = ?)" : ""}`;
  const bindings: unknown[] = [
    Math.round(params.deltaCollectedTillCents ?? 0),
    Math.round(params.deltaCreditSalesCents ?? 0),
    Math.round(params.deltaPaidCreditDebtCents ?? 0),
    Math.round(params.deltaSettledNetCents ?? 0),
    Math.round(params.deltaSettledGrossCents ?? 0),
    params.markInitialSweep ? 1 : 0,
    Math.round(params.deltaSettlementCount ?? 0),
    now,
    params.shopId,
  ];
  if (hasVersionGuard) {
    bindings.push(params.expectedVersion);
  }
  if (hasRequestGuard && params.onlyIfMissingRequestId) {
    bindings.push(params.onlyIfMissingRequestId, params.shopId);
  }
  return d1.prepare(sql).bind(...bindings);
}

/**
 * Ensures `nursery_shop_totals` has a non-stale baseline row for `shopId` via a 1-row PK
 * check (backfilling only when missing or marked stale). Returns `false` if the summary table
 * is absent in a legacy harness without migrations.
 */
export async function ensureFreshNurseryShopTotalsRow(
  d1: D1Database,
  shopId: string,
): Promise<{ ready: boolean; version: number }> {
  try {
    const row = await d1
      .prepare("SELECT version, is_stale FROM nursery_shop_totals WHERE shop_id = ? LIMIT 1")
      .bind(shopId)
      .first<{ version: number; is_stale: number }>();
    if (row && !row.is_stale) {
      return { ready: true, version: Number(row.version ?? 0) };
    }
    const refreshed = await refreshNurseryShopTotalsWithVersion(d1, undefined, shopId);
    return { ready: true, version: refreshed.version };
  } catch {
    return { ready: false, version: 0 };
  }
}

/** Invalidate the isolate-local cache entry for per-shop collected totals. */
export async function invalidateNurseryTotalsCache(
  kv: KVNamespace | undefined,
  shopId: string,
): Promise<void> {
  if (!kv) return;
  await kvDel(kv, CK.nurseryTotals(shopId));
}

function hydrateCollectedTotals(row: {
  collected_till_cents: number;
  credit_sales_cents: number;
  paid_credit_debt_cents: number;
  settled_net_cents: number;
  settled_gross_cents: number;
  has_initial_sweep: number;
  settlement_count: number;
}): CollectedPlantTotals {
  const collectedTillCents = Math.round(Number(row.collected_till_cents ?? 0));
  const creditSalesCents = Math.round(Number(row.credit_sales_cents ?? 0));
  const paidCreditDebtCents = Math.round(Number(row.paid_credit_debt_cents ?? 0));
  const settledNetCents = Math.round(Number(row.settled_net_cents ?? 0));
  const settledGrossCents = Math.round(Number(row.settled_gross_cents ?? 0));
  const totalCollectedCents = collectedTillCents + paidCreditDebtCents;
  const remainingCollectedCents = Math.max(0, totalCollectedCents - settledGrossCents);
  return {
    collectedTillCents,
    creditSalesCents,
    paidCreditDebtCents,
    totalCollectedCents,
    settledNetCents,
    settledGrossCents,
    remainingCollectedCents,
    hasInitialSweep: Boolean(row.has_initial_sweep),
    settlementCount: Math.round(Number(row.settlement_count ?? 0)),
  };
}

/**
 * Recomputes collected plant totals from source tables, atomically updates `nursery_shop_totals`,
 * and returns both the fresh totals and the new persisted `version` token.
 */
export async function refreshNurseryShopTotalsWithVersion(
  d1: D1Database,
  kv: KVNamespace | undefined,
  shopId: string,
): Promise<{ totals: CollectedPlantTotals; version: number }> {
  const totals = await computeCollectedPlantTotalsFromSource(d1, shopId);
  const now = new Date().toISOString();
  const [, versionRow] = await d1.batch([
    d1
      .prepare(
        `INSERT INTO nursery_shop_totals (
           shop_id, collected_till_cents, credit_sales_cents, paid_credit_debt_cents,
           settled_net_cents, settled_gross_cents, has_initial_sweep, settlement_count,
           version, is_stale, reconciled_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)
         ON CONFLICT(shop_id) DO UPDATE SET
           collected_till_cents = excluded.collected_till_cents,
           credit_sales_cents = excluded.credit_sales_cents,
           paid_credit_debt_cents = excluded.paid_credit_debt_cents,
           settled_net_cents = excluded.settled_net_cents,
           settled_gross_cents = excluded.settled_gross_cents,
           has_initial_sweep = excluded.has_initial_sweep,
           settlement_count = excluded.settlement_count,
           version = nursery_shop_totals.version + 1,
           is_stale = 0,
           reconciled_at = excluded.reconciled_at,
           updated_at = excluded.updated_at`,
      )
      .bind(
        shopId,
        totals.collectedTillCents,
        totals.creditSalesCents,
        totals.paidCreditDebtCents,
        totals.settledNetCents,
        totals.settledGrossCents,
        totals.hasInitialSweep ? 1 : 0,
        totals.settlementCount,
        now,
        now,
      ),
    d1.prepare("SELECT version FROM nursery_shop_totals WHERE shop_id = ? LIMIT 1").bind(shopId),
  ]);

  const version = Number(((versionRow?.results ?? [])[0] as { version?: number } | undefined)?.version ?? 1);
  if (kv) {
    await kvSet(kv, CK.nurseryTotals(shopId), totals, CACHE_TTL.nurseryTotals);
  }
  return { totals, version };
}

/**
 * Recomputes collected plant totals from the source-of-truth tables, writes the
 * persisted `nursery_shop_totals` summary row, and optionally primes the in-memory cache.
 */
export async function refreshNurseryShopTotals(
  d1: D1Database,
  kv: KVNamespace | undefined,
  shopId: string,
): Promise<CollectedPlantTotals> {
  const { totals } = await refreshNurseryShopTotalsWithVersion(d1, kv, shopId);
  return totals;
}

/**
 * Reconciles `nursery_shop_totals` against the authoritative source-of-truth query,
 * repairing any discrepancy and reporting per-field diffs.
 */
export async function reconcileNurseryShopTotals(
  d1: D1Database,
  kv: KVNamespace | undefined,
  shopId: string,
): Promise<{
  shopId: string;
  inSync: boolean;
  repaired: boolean;
  stored: CollectedPlantTotals | null;
  authoritative: CollectedPlantTotals;
  diffs: Record<string, { stored: number | boolean; authoritative: number | boolean }>;
}> {
  const existingRow = await d1
    .prepare(
      `SELECT collected_till_cents, credit_sales_cents, paid_credit_debt_cents,
         settled_net_cents, settled_gross_cents, has_initial_sweep, settlement_count, is_stale
       FROM nursery_shop_totals
       WHERE shop_id = ?
       LIMIT 1`,
    )
    .bind(shopId)
    .first<{
      collected_till_cents: number;
      credit_sales_cents: number;
      paid_credit_debt_cents: number;
      settled_net_cents: number;
      settled_gross_cents: number;
      has_initial_sweep: number;
      settlement_count: number;
      is_stale: number;
    }>();

  const authoritative = await refreshNurseryShopTotals(d1, kv, shopId);
  const stored = existingRow ? hydrateCollectedTotals(existingRow) : null;
  const diffs: Record<string, { stored: number | boolean; authoritative: number | boolean }> = {};

  if (!stored || existingRow?.is_stale) {
    return { shopId, inSync: false, repaired: true, stored, authoritative, diffs };
  }

  for (const key of Object.keys(authoritative) as Array<keyof CollectedPlantTotals>) {
    if (stored[key] !== authoritative[key]) {
      diffs[key] = { stored: stored[key], authoritative: authoritative[key] };
    }
  }
  const inSync = Object.keys(diffs).length === 0;
  return { shopId, inSync, repaired: !inSync, stored, authoritative, diffs };
}

/**
 * Authoritative D1 totals read (NEVER consults isolate-local `_mem` cache).
 * Reads the persisted `nursery_shop_totals` summary row + CAS `version`; backfills from
 * indexed source queries if the row is absent or flagged `is_stale = 1`.
 */
export async function readAuthoritativeCollectedPlantTotals(
  d1: D1Database,
  shopId: string,
): Promise<{ totals: CollectedPlantTotals; version: number; rowExists: boolean }> {
  try {
    const summaryRow = await d1
      .prepare(
        `SELECT collected_till_cents, credit_sales_cents, paid_credit_debt_cents,
           settled_net_cents, settled_gross_cents, has_initial_sweep, settlement_count,
           version, is_stale
         FROM nursery_shop_totals
         WHERE shop_id = ?
         LIMIT 1`,
      )
      .bind(shopId)
      .first<{
        collected_till_cents: number;
        credit_sales_cents: number;
        paid_credit_debt_cents: number;
        settled_net_cents: number;
        settled_gross_cents: number;
        has_initial_sweep: number;
        settlement_count: number;
        version: number;
        is_stale: number;
      }>();

    if (summaryRow && !summaryRow.is_stale) {
      return {
        totals: hydrateCollectedTotals(summaryRow),
        version: Number(summaryRow.version ?? 0),
        rowExists: true,
      };
    }
  } catch {
    // Summary table may not exist yet in unit harnesses without migrations.
  }

  try {
    const refreshed = await refreshNurseryShopTotalsWithVersion(d1, undefined, shopId);
    return { totals: refreshed.totals, version: refreshed.version, rowExists: true };
  } catch {
    const totals = await computeCollectedPlantTotalsFromSource(d1, shopId);
    return { totals, version: 0, rowExists: false };
  }
}

/**
 * Authoritative collected plant totals for mutations and post-write responses.
 * Always reads D1 directly without trusting isolate-local `_mem` caches.
 */
export async function computeCollectedPlantTotals(
  d1: D1Database,
  shopId: string,
): Promise<CollectedPlantTotals> {
  const { totals } = await readAuthoritativeCollectedPlantTotals(d1, shopId);
  return totals;
}

/**
 * Read-only dashboard fast path for collected plant totals:
 *   1) In-memory cache hit -> 0 D1 reads (for ordinary GET dashboard views only)
 *   2) `nursery_shop_totals` summary row -> 1 D1 row read
 *   3) Missing or stale summary -> indexed backfill from source tables & cache write
 */
export async function getCachedCollectedPlantTotals(
  d1: D1Database,
  shopId: string,
  kv?: KVNamespace,
): Promise<CollectedPlantTotals> {
  if (kv) {
    const cached = await kvGet<CollectedPlantTotals>(kv, CK.nurseryTotals(shopId));
    if (cached) return cached;
  }

  const { totals } = await readAuthoritativeCollectedPlantTotals(d1, shopId);
  if (kv) {
    await kvSet(kv, CK.nurseryTotals(shopId), totals, CACHE_TTL.nurseryTotals);
  }
  return totals;
}

function buildGuardStatement(params: {
  d1: D1Database;
  postingId: string;
  shopId: string;
  sourceKey: string;
  sourceType: "nursery_sale" | "credit_debt_payment" | "initial_sweep" | "nursery_adjustment";
  grossCents: number;
  netCents: number;
  feePct: number;
  debtPaymentId: string | null;
  debtId: string | null;
  detailsJson: string | null;
  now: string;
  casGuard?: { expectedVersion: number; requiredRemainingCents: number };
}): D1PreparedStatement {
  const {
    d1,
    postingId,
    shopId,
    sourceKey,
    sourceType,
    grossCents,
    netCents,
    feePct,
    debtPaymentId,
    debtId,
    detailsJson,
    now,
    casGuard,
  } = params;

  if (casGuard) {
    // Atomic D1 compare-and-swap guard: `nursery_auto_postings.shop_id` is NOT NULL, so if
    // any concurrent sweep or mutation changed `version`, flagged `is_stale`, or dropped the
    // remaining balance below `requiredRemainingCents`, the scalar subquery returns NULL and
    // aborts the entire `d1.batch` before any debt or payment row is modified.
    return d1
      .prepare(
        `INSERT INTO nursery_auto_postings
          (id, shop_id, source_key, source_type, gross_cents, net_cents, commission_pct, debt_payment_id, debt_id, details_json, created_at)
         VALUES (
           ?,
           (
             SELECT shop_id
             FROM nursery_shop_totals
             WHERE shop_id = ?
               AND is_stale = 0
               AND version = ?
               AND MAX(0, (collected_till_cents + paid_credit_debt_cents) - settled_gross_cents) >= ?
           ),
           ?, ?, ?, ?, ?, ?, ?, ?, ?
         )`,
      )
      .bind(
        postingId,
        shopId,
        casGuard.expectedVersion,
        casGuard.requiredRemainingCents,
        sourceKey,
        sourceType,
        grossCents,
        netCents,
        feePct,
        debtPaymentId,
        debtId,
        detailsJson,
        now,
      );
  }

  return d1
    .prepare(
      `INSERT INTO nursery_auto_postings
        (id, shop_id, source_key, source_type, gross_cents, net_cents, commission_pct, debt_payment_id, debt_id, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      postingId,
      shopId,
      sourceKey,
      sourceType,
      grossCents,
      netCents,
      feePct,
      debtPaymentId,
      debtId,
      detailsJson,
      now,
    );
}

/**
 * Builds atomic D1 statements that credit collected plant proceeds onto Mum's account:
 *  1) Records an idempotent `nursery_auto_postings` guard FIRST in the batch (UNIQUE shop_id, source_key,
 *     plus optional D1 CAS `version` + remaining balance assertion)
 *  2) Clears any open debts matching owner name OR phone oldest-first
 *  3) Parks any leftover surplus as store credit (negative balance) on her Nursery account
 */
export async function buildCreditOwnerStatements(params: {
  d1: D1Database;
  db: Db;
  shopId: string;
  config: NurserySyncConfig;
  grossCents: number;
  sourceKey: string;
  sourceType: "nursery_sale" | "credit_debt_payment" | "initial_sweep" | "nursery_adjustment";
  label: string;
  recordedBy: string;
  now: string;
  casGuard?: { expectedVersion: number; requiredRemainingCents: number };
}): Promise<{
  statements: D1PreparedStatement[];
  netCents: number;
  appliedToDebtsCents: number;
  addedToCreditCents: number;
  paidDebtIds: string[];
  settledNetCents: number;
  settledGrossCents: number;
  settlementCount: number;
  paidCreditDebtDeltaCents: number;
}> {
  const { d1, db, shopId, config, sourceKey, sourceType, label, recordedBy, now, casGuard } = params;
  const cleanGrossCents = Math.max(0, Math.round(params.grossCents));
  if (cleanGrossCents <= 0) {
    return {
      statements: [],
      netCents: 0,
      appliedToDebtsCents: 0,
      addedToCreditCents: 0,
      paidDebtIds: [],
      settledNetCents: 0,
      settledGrossCents: 0,
      settlementCount: 0,
      paidCreditDebtDeltaCents: 0,
    };
  }

  const feePct = clampFeePct(config.commissionPct);
  const netCents = Math.round((cleanGrossCents * (100 - feePct)) / 100);
  const postingId = crypto.randomUUID();

  if (netCents <= 0) {
    return {
      statements: [
        buildGuardStatement({
          d1,
          postingId,
          shopId,
          sourceKey,
          sourceType,
          grossCents: cleanGrossCents,
          netCents: 0,
          feePct,
          debtPaymentId: null,
          debtId: null,
          detailsJson: null,
          now,
          casGuard,
        }),
      ],
      netCents: 0,
      appliedToDebtsCents: 0,
      addedToCreditCents: 0,
      paidDebtIds: [],
      settledNetCents: 0,
      settledGrossCents: 0,
      settlementCount: 0,
      paidCreditDebtDeltaCents: 0,
    };
  }

  const ownerName = normalizeCustomerName(config.ownerCustomerName || "Nursery") || "Nursery";
  const ownerPhone = String(config.ownerCustomerPhone ?? "").trim();

  const [openDebts, creditSources] = await Promise.all([
    getCustomerOutstandingDebts(db, shopId, ownerName, ownerPhone),
    getCustomerCreditSources(db, shopId, ownerName, ownerPhone),
  ]);

  let remainingCents = netCents;
  const allocations: Array<{ debtId: string; appliedCents: number; debtBalanceCents: number }> = [];
  for (const d of openDebts) {
    if (remainingCents <= 0) break;
    const dueCents = Math.max(0, Math.round(Number(d.balance || 0) * 100));
    if (dueCents <= 0) continue;
    const takeCents = Math.min(remainingCents, dueCents);
    allocations.push({ debtId: d.id, appliedCents: takeCents, debtBalanceCents: dueCents });
    remainingCents -= takeCents;
  }

  // Track paidCreditDebtDeltaCents accurately in case Mum herself holds a nursery credit debt.
  let paidCreditDebtDeltaCents = 0;
  if (allocations.length > 0) {
    const openById = new Map(openDebts.map((d) => [d.id, d]));
    const suspectIds: string[] = [];
    for (const alloc of allocations) {
      const debt = openById.get(alloc.debtId);
      if (!debt) continue;
      if (!isNurseryCreditDebtNote(debt.notes)) {
        suspectIds.push(debt.id);
      }
    }
    const linkedNurseryDebtIds = new Set<string>();
    if (suspectIds.length > 0) {
      const placeholders = suspectIds.map(() => "?").join(", ");
      const { results } = await d1
        .prepare(
          `SELECT DISTINCT debt_id FROM nursery_sale_entries
           WHERE shop_id = ? AND debt_id IN (${placeholders})`,
        )
        .bind(shopId, ...suspectIds)
        .all<{ debt_id: string }>();
      for (const r of results ?? []) {
        if (r?.debt_id) linkedNurseryDebtIds.add(r.debt_id);
      }
    }
    for (const alloc of allocations) {
      const debt = openById.get(alloc.debtId);
      if (!debt) continue;
      if (isNurseryCreditDebtNote(debt.notes) || linkedNurseryDebtIds.has(debt.id)) {
        const beforePaid = Math.min(
          Math.max(0, Number(debt.totalAmount || 0)),
          Math.max(0, Number(debt.amountPaid || 0)),
        );
        const afterPaid = Math.min(
          Math.max(0, Number(debt.totalAmount || 0)),
          Math.max(0, Number(debt.amountPaid || 0) + alloc.appliedCents / 100),
        );
        paidCreditDebtDeltaCents += Math.round((afterPaid - beforePaid) * 100);
      }
    }
  }

  const appliedToDebtsCents = netCents - remainingCents;
  const addedToCreditCents = remainingCents;

  // Pick a store-credit carrier row only when surplus remains; avoid scanning paid debts when not needed.
  let preferredPaidCarrier = creditSources[creditSources.length - 1] ?? null;
  if (addedToCreditCents > 0 && !preferredPaidCarrier && allocations.length === 0) {
    const paidRows = await db
      .select()
      .from(debts)
      .where(and(eq(debts.shopId, shopId), eq(debts.status, "paid")))
      .orderBy(desc(debts.createdAt))
      .all();
    preferredPaidCarrier =
      paidRows.find((r) =>
        matchesCustomerIdentities(r, [{ customerName: ownerName, customerPhone: ownerPhone }]),
      ) ?? null;
  }

  const statements: D1PreparedStatement[] = [];
  const paymentEntries: Array<{ debtId: string; paymentId: string; amount: number; kind: "debt" | "credit" }> = [];
  const paidDebtIds: string[] = [];

  // Map per-debt changes cleanly so a single debt row isn't mutated twice if also used for surplus.
  const surplusCarrierIsOpenAllocation =
    addedToCreditCents > 0 && !preferredPaidCarrier && allocations.length > 0;
  const carrierDebtIdFromOpen = surplusCarrierIsOpenAllocation
    ? allocations[allocations.length - 1]!.debtId
    : null;

  for (const alloc of allocations) {
    const extraSurplusCents = carrierDebtIdFromOpen === alloc.debtId ? addedToCreditCents : 0;
    const totalMoveCents = alloc.appliedCents + extraSurplusCents;
    const totalMove = roundMoney(totalMoveCents / 100);
    const paymentId = crypto.randomUUID();
    const note = buildAutoPlantSettleNote({
      label,
      grossCents: cleanGrossCents,
      feePct,
      netCents: totalMoveCents,
      isCreditTopUp: false,
    });
    if (alloc.appliedCents >= alloc.debtBalanceCents) {
      paidDebtIds.push(alloc.debtId);
    }

    statements.push(
      d1
        .prepare(
          `UPDATE debts
           SET amount_paid = amount_paid + ?,
               balance = balance - ?,
               status = CASE
                 WHEN balance - ? <= 0.005 THEN 'paid'
                 WHEN amount_paid + ? > 0 THEN 'partial'
                 ELSE 'unpaid'
               END,
               paid_at = CASE
                 WHEN balance - ? <= 0.005 THEN COALESCE(paid_at, ?)
                 ELSE paid_at
               END
           WHERE id = ? AND shop_id = ? AND status != 'cancelled'`,
        )
        .bind(totalMove, totalMove, totalMove, totalMove, totalMove, now, alloc.debtId, shopId),
    );
    statements.push(
      d1
        .prepare(
          `INSERT INTO debt_payments (id, debt_id, amount, recorded_by, paid_at, payment_type, reversal_of_id, note)
           VALUES (?, ?, ?, ?, ?, 'payment', NULL, ?)`,
        )
        .bind(paymentId, alloc.debtId, totalMove, recordedBy, now, note),
    );
    paymentEntries.push({ debtId: alloc.debtId, paymentId, amount: totalMove, kind: "debt" });
  }

  if (addedToCreditCents > 0 && !surplusCarrierIsOpenAllocation) {
    const creditMove = roundMoney(addedToCreditCents / 100);
    const paymentId = crypto.randomUUID();
    const note = buildAutoPlantSettleNote({
      label,
      grossCents: cleanGrossCents,
      feePct,
      netCents: addedToCreditCents,
      isCreditTopUp: true,
    });

    if (preferredPaidCarrier) {
      statements.push(
        d1
          .prepare(
            `UPDATE debts
             SET amount_paid = amount_paid + ?,
                 balance = balance - ?
             WHERE id = ? AND shop_id = ? AND status != 'cancelled'`,
          )
          .bind(creditMove, creditMove, preferredPaidCarrier.id, shopId),
      );
      statements.push(
        d1
          .prepare(
            `INSERT INTO debt_payments (id, debt_id, amount, recorded_by, paid_at, payment_type, reversal_of_id, note)
             VALUES (?, ?, ?, ?, ?, 'payment', NULL, ?)`,
          )
          .bind(paymentId, preferredPaidCarrier.id, creditMove, recordedBy, now, note),
      );
      paymentEntries.push({ debtId: preferredPaidCarrier.id, paymentId, amount: creditMove, kind: "credit" });
    } else {
      // Shop has zero debt history for Mum yet: create a $0 carrier row to hold her positive store credit.
      const carrierId = crypto.randomUUID();
      statements.push(
        d1
          .prepare(
            `INSERT INTO debts
              (id, shop_id, sale_id, customer_name, customer_phone, total_amount, amount_paid, balance, status, notes, items_json, paid_at, created_at)
             VALUES (?, ?, NULL, ?, ?, 0, ?, ?, 'paid', 'Nursery owner plant credit account', '[]', ?, ?)`,
          )
          .bind(carrierId, shopId, ownerName, ownerPhone, creditMove, -creditMove, now, now),
      );
      statements.push(
        d1
          .prepare(
            `INSERT INTO debt_payments (id, debt_id, amount, recorded_by, paid_at, payment_type, reversal_of_id, note)
             VALUES (?, ?, ?, ?, ?, 'payment', NULL, ?)`,
          )
          .bind(paymentId, carrierId, creditMove, recordedBy, now, note),
      );
      paymentEntries.push({ debtId: carrierId, paymentId, amount: creditMove, kind: "credit" });
    }
  }

  for (const closedDebtId of paidDebtIds) {
    statements.push(
      d1
        .prepare("DELETE FROM notifications WHERE debt_id = ? AND type = 'debt_reminder'")
        .bind(closedDebtId),
    );
  }

  const primaryPayment = paymentEntries[0] ?? null;
  const guardStmt = buildGuardStatement({
    d1,
    postingId,
    shopId,
    sourceKey,
    sourceType,
    grossCents: cleanGrossCents,
    netCents,
    feePct,
    debtPaymentId: primaryPayment?.paymentId ?? null,
    debtId: primaryPayment?.debtId ?? null,
    detailsJson: JSON.stringify({ paymentEntries, label }),
    now,
    casGuard,
  });

  const delta = computePlantSettlementDelta(
    paymentEntries.map((entry) => ({
      amount: entry.amount,
      note: buildAutoPlantSettleNote({
        label,
        grossCents: cleanGrossCents,
        feePct,
        netCents: Math.round(entry.amount * 100),
        isCreditTopUp: entry.kind === "credit",
      }),
      recordedBy,
    })),
  );

  // Place idempotency / CAS guard FIRST so any concurrent replay aborts the entire atomic batch cleanly.
  return {
    statements: [guardStmt, ...statements],
    netCents,
    appliedToDebtsCents,
    addedToCreditCents,
    paidDebtIds,
    settledNetCents: delta.deltaSettledNetCents,
    settledGrossCents: delta.deltaSettledGrossCents,
    settlementCount: delta.deltaSettlementCount,
    paidCreditDebtDeltaCents,
  };
}

/**
 * Safely pulls back previously auto-credited surplus when a Cash/M-Pesa nursery sale
 * is lowered or deleted, without ever letting store credit go below zero if already spent.
 */
export async function buildDebitOwnerAdjustmentStatements(params: {
  d1: D1Database;
  db: Db;
  shopId: string;
  config: NurserySyncConfig;
  grossReductionCents: number;
  sourceKey: string;
  label: string;
  recordedBy: string;
  now: string;
}): Promise<
  | {
      ok: true;
      statements: D1PreparedStatement[];
      netReductionCents: number;
      settledNetCents: number;
      settledGrossCents: number;
    }
  | { ok: false; error: string }
> {
  const { d1, db, shopId, config, sourceKey, label, recordedBy, now } = params;
  const cleanGrossReduction = Math.max(0, Math.round(params.grossReductionCents));
  if (cleanGrossReduction <= 0) {
    return { ok: true, statements: [], netReductionCents: 0, settledNetCents: 0, settledGrossCents: 0 };
  }

  const feePct = clampFeePct(config.commissionPct);
  const netReductionCents = Math.round((cleanGrossReduction * (100 - feePct)) / 100);
  if (netReductionCents <= 0) {
    return { ok: true, statements: [], netReductionCents: 0, settledNetCents: 0, settledGrossCents: 0 };
  }

  const ownerName = normalizeCustomerName(config.ownerCustomerName || "Nursery") || "Nursery";
  const ownerPhone = String(config.ownerCustomerPhone ?? "").trim();
  const creditSources = await getCustomerCreditSources(db, shopId, ownerName, ownerPhone);
  const totalAvailableCreditCents = creditSources.reduce(
    (sum, s) => sum + Math.max(0, Math.round(creditBalance(s) * 100)),
    0,
  );

  if (totalAvailableCreditCents + 1 < netReductionCents) {
    return {
      ok: false,
      error: `This nursery sale already credited ${formatKESLabel(netReductionCents / 100)} to ${ownerName}, and that credit has already been used. Reconcile or reverse the customer debt payment first.`,
    };
  }

  let remainingCents = netReductionCents;
  const statements: D1PreparedStatement[] = [];
  const adjEntries: Array<{ debtId: string; paymentId: string; amount: number }> = [];

  for (const source of [...creditSources].reverse()) {
    if (remainingCents <= 0) break;
    const availCents = Math.max(0, Math.round(creditBalance(source) * 100));
    if (availCents <= 0) continue;
    const takeCents = Math.min(remainingCents, availCents);
    const takeAmount = roundMoney(takeCents / 100);
    const adjPaymentId = crypto.randomUUID();
    const note = buildAutoPlantSettleNote({
      label,
      grossCents: cleanGrossReduction,
      feePct,
      netCents: takeCents,
      isAdjustment: true,
    });

    statements.push(
      d1
        .prepare(
          `UPDATE debts
           SET balance = balance + ?,
               amount_paid = MAX(0, amount_paid - ?)
           WHERE id = ? AND shop_id = ? AND status != 'cancelled' AND balance <= ?`,
        )
        .bind(takeAmount, takeAmount, source.id, shopId, -takeAmount + 0.01),
    );
    statements.push(
      d1
        .prepare(
          `INSERT INTO debt_payments (id, debt_id, amount, recorded_by, paid_at, payment_type, reversal_of_id, note)
           VALUES (?, ?, ?, ?, ?, 'payment', NULL, ?)`,
        )
        .bind(adjPaymentId, source.id, -takeAmount, recordedBy, now, note),
    );
    adjEntries.push({ debtId: source.id, paymentId: adjPaymentId, amount: -takeAmount });
    remainingCents -= takeCents;
  }

  const guardStmt = d1
    .prepare(
      `INSERT INTO nursery_auto_postings
        (id, shop_id, source_key, source_type, gross_cents, net_cents, commission_pct, debt_payment_id, debt_id, details_json, created_at)
       VALUES (?, ?, ?, 'nursery_adjustment', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      shopId,
      sourceKey,
      -cleanGrossReduction,
      -netReductionCents,
      feePct,
      adjEntries[0]?.paymentId ?? null,
      adjEntries[0]?.debtId ?? null,
      JSON.stringify({ adjEntries, label }),
      now,
    );

  const adjNote = buildAutoPlantSettleNote({
    label,
    grossCents: cleanGrossReduction,
    feePct,
    netCents: netReductionCents,
    isAdjustment: true,
  });
  const adjDelta = computePlantSettlementDelta(
    adjEntries.map((entry) => ({
      amount: entry.amount,
      note: adjNote,
      recordedBy,
    })),
  );

  return {
    ok: true,
    statements: [guardStmt, ...statements],
    netReductionCents,
    settledNetCents: adjDelta.deltaSettledNetCents,
    settledGrossCents: adjDelta.deltaSettledGrossCents,
  };
}

function isSweepConstraintConflict(err: unknown): boolean {
  const msg = String(err ?? "").toLowerCase();
  return (
    msg.includes("unique") ||
    msg.includes("not null") ||
    msg.includes("constraint") ||
    msg.includes("sqlite_constraint")
  );
}

/**
 * Runs an idempotent, concurrency-safe catch-up sweep of remaining un-settled collected plant
 * proceeds into the Nursery owner's account:
 *  - Never reads isolate-local `_mem` cache to determine config or money to sweep.
 *  - Uses an atomic D1 CAS guard (`version` + remaining proceeds assertion on `nursery_shop_totals`)
 *    plus deterministic `source_key` so two simultaneous sweeps cannot allocate the same proceeds.
 *  - Updates `nursery_shop_totals` inside the same atomic `d1.batch` transaction.
 */
export async function runCollectedPlantSweep(params: {
  d1: D1Database;
  db: Db;
  kv: KVNamespace;
  shopId: string;
  recordedBy: string;
  sourceKey?: string;
}): Promise<{
  sweptGrossCents: number;
  sweptNetCents: number;
  appliedToDebtsCents: number;
  addedToCreditCents: number;
  alreadyDone: boolean;
}> {
  const { d1, db, kv, shopId, recordedBy, sourceKey = INITIAL_SWEEP_SOURCE_KEY } = params;
  const isInitialSweep = sourceKey === INITIAL_SWEEP_SOURCE_KEY;
  const sourcePrefix = sourceKey.replace(/:.*$/, "") || "manual-sweep";

  const maxAttempts = isInitialSweep ? 2 : 4;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const config = await getAuthoritativeNurserySyncConfig(d1, kv, shopId);
    if (!config.enabled) {
      return { sweptGrossCents: 0, sweptNetCents: 0, appliedToDebtsCents: 0, addedToCreditCents: 0, alreadyDone: false };
    }

    if (isInitialSweep) {
      const priorSweep = await d1
        .prepare("SELECT id FROM nursery_auto_postings WHERE shop_id = ? AND source_key = ? LIMIT 1")
        .bind(shopId, INITIAL_SWEEP_SOURCE_KEY)
        .first<{ id: string }>();
      if (priorSweep) {
        return { sweptGrossCents: 0, sweptNetCents: 0, appliedToDebtsCents: 0, addedToCreditCents: 0, alreadyDone: true };
      }
    }

    const auth = await readAuthoritativeCollectedPlantTotals(d1, shopId);
    const now = new Date().toISOString();

    if (auth.totals.remainingCollectedCents <= 0) {
      if (isInitialSweep) {
        await d1.batch([
          d1
            .prepare(
              `INSERT OR IGNORE INTO nursery_auto_postings
                (id, shop_id, source_key, source_type, gross_cents, net_cents, commission_pct, debt_payment_id, debt_id, details_json, created_at)
               VALUES (?, ?, ?, 'initial_sweep', 0, 0, ?, NULL, NULL, '{"note":"Nothing remaining to sweep"}', ?)`,
            )
            .bind(crypto.randomUUID(), shopId, INITIAL_SWEEP_SOURCE_KEY, config.commissionPct, now),
          auth.rowExists
            ? buildAtomicDeltaNurseryTotalsStatement(d1, {
                shopId,
                markInitialSweep: true,
                now,
              })
            : buildSyncNurseryShopTotalsStatement(d1, shopId, now),
        ]);
        await invalidateNurseryTotalsCache(kv, shopId);
      }
      return { sweptGrossCents: 0, sweptNetCents: 0, appliedToDebtsCents: 0, addedToCreditCents: 0, alreadyDone: true };
    }

    const attemptSourceKey = isInitialSweep
      ? INITIAL_SWEEP_SOURCE_KEY
      : `${sourcePrefix}:v${auth.version}`;

    const built = await buildCreditOwnerStatements({
      d1,
      db,
      shopId,
      config,
      grossCents: auth.totals.remainingCollectedCents,
      sourceKey: attemptSourceKey,
      sourceType: "initial_sweep",
      label: "Remaining collected plant balance sync",
      recordedBy,
      now,
      casGuard: auth.rowExists
        ? {
            expectedVersion: auth.version,
            requiredRemainingCents: auth.totals.remainingCollectedCents,
          }
        : undefined,
    });

    if (!built.statements.length) {
      return { sweptGrossCents: 0, sweptNetCents: 0, appliedToDebtsCents: 0, addedToCreditCents: 0, alreadyDone: false };
    }

    const totalsUpdateStmt = auth.rowExists
      ? buildAtomicDeltaNurseryTotalsStatement(d1, {
          shopId,
          deltaPaidCreditDebtCents: built.paidCreditDebtDeltaCents,
          deltaSettledNetCents: built.settledNetCents,
          deltaSettledGrossCents: built.settledGrossCents,
          deltaSettlementCount: built.settlementCount,
          markInitialSweep: isInitialSweep,
          expectedVersion: auth.version,
          now,
        })
      : buildSyncNurseryShopTotalsStatement(d1, shopId, now);

    try {
      await d1.batch([...built.statements, totalsUpdateStmt]);
    } catch (err) {
      if (isSweepConstraintConflict(err)) {
        if (attempt < maxAttempts - 1) {
          continue;
        }
        return { sweptGrossCents: 0, sweptNetCents: 0, appliedToDebtsCents: 0, addedToCreditCents: 0, alreadyDone: true };
      }
      throw err;
    }

    await kvDel(
      kv,
      CK.debts(shopId),
      CK.dashboard(shopId, now.slice(0, 10)),
      CK.nurseryTotals(shopId),
    );
    return {
      sweptGrossCents: auth.totals.remainingCollectedCents,
      sweptNetCents: built.netCents,
      appliedToDebtsCents: built.appliedToDebtsCents,
      addedToCreditCents: built.addedToCreditCents,
      alreadyDone: false,
    };
  }

  return { sweptGrossCents: 0, sweptNetCents: 0, appliedToDebtsCents: 0, addedToCreditCents: 0, alreadyDone: true };
}
