import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { eq, and, inArray, sql } from "drizzle-orm";
import type { AppEnv } from "../types";
import { createDb } from "../lib/db";
import { requireAuth, requireOwner } from "../middleware/auth";
import { debts, debtPayments, notifications, saleItems, auditLog } from "@workspace/db/schema";
import { kvDel, CK } from "../lib/cache";
import { normalizeCustomerName, customerNameKey } from "../lib/normalize";
import {
  allocateCredit,
  allocatePayment,
  creditBalance,
  getCustomerCreditSources,
  getCustomerOutstandingDebts,
  matchesCustomerIdentities,
} from "../lib/debt-credit";
import {
  buildAtomicDeltaNurseryTotalsStatement,
  buildCreditOwnerStatements,
  buildDebitOwnerAdjustmentStatements,
  buildSyncNurseryShopTotalsStatement,
  computePlantSettlementDelta,
  ensureFreshNurseryShopTotalsRow,
  getAuthoritativeNurserySyncConfig,
  invalidateNurseryTotalsCache,
  isNurseryCreditDebt,
  isNurseryCreditDebtNote,
  parsePlantNoteFeePct,
  resolveEffectiveCreditIdentities,
} from "../lib/nursery-sync";
import { chunk } from "../lib/chunk";

const debtsRouter = new Hono<AppEnv>();

type DebtItem = {
  productName: string;
  qty: number;
  unitPrice: number;
  totalPrice: number;
};

function parseDebtItems(itemsJson: string | null | undefined): DebtItem[] | null {
  if (itemsJson == null) return null;
  try {
    const parsed = JSON.parse(itemsJson);
    if (!Array.isArray(parsed)) return null;
    return parsed
      .map((item): DebtItem | null => {
        const productName = String(item?.productName ?? "").trim();
        const qty = Number(item?.qty);
        const unitPrice = Number(item?.unitPrice);
        const totalPrice = Number(item?.totalPrice);
        if (!productName || !Number.isFinite(qty) || !Number.isFinite(unitPrice) || !Number.isFinite(totalPrice)) {
          return null;
        }
        return { productName, qty, unitPrice, totalPrice };
      })
      .filter((item): item is DebtItem => item !== null);
  } catch {
    return null;
  }
}

async function loadDebtItems(db: ReturnType<typeof createDb>, debt: typeof debts.$inferSelect): Promise<DebtItem[]> {
  const savedItems = parseDebtItems(debt.itemsJson);
  if (savedItems !== null) return savedItems;
  if (!debt.saleId) return [];

  return db
    .select({
      productName: saleItems.productName,
      qty: saleItems.qty,
      unitPrice: saleItems.unitPrice,
      totalPrice: saleItems.totalPrice,
    })
    .from(saleItems)
    .where(eq(saleItems.saleId, debt.saleId))
    .all();
}

function money(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

// ─── Customer autocomplete — distinct names/phones from debts ─────────────────
debtsRouter.get("/customers", requireAuth, async (c) => {
  const db = createDb(c.env.DB);
  const shopId = c.req.query("shopId");
  const q = (c.req.query("q") ?? "").toLowerCase().trim();

  const rows = await db
    .select({ customerName: debts.customerName, customerPhone: debts.customerPhone })
    .from(debts)
    .where(shopId ? eq(debts.shopId, shopId) : undefined)
    .all();

  // Deduplicate by the canonical customer key so repeated internal spaces
  // cannot split one person into multiple autocomplete entries.
  const seen = new Set<string>();
  const unique = rows.filter(r => {
    const key = customerNameKey(r.customerName);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const filtered = q
    ? unique.filter(r =>
        r.customerName.toLowerCase().includes(q) ||
        (r.customerPhone ?? "").includes(q)
      )
    : unique;

  return c.json(
    filtered.slice(0, 12).map((r) => ({
      ...r,
      customerName: normalizeCustomerName(r.customerName),
    })),
  );
});

debtsRouter.get("/debts", requireAuth, async (c) => {
  const db = createDb(c.env.DB);
  const shopId = c.req.query("shopId");
  const status = c.req.query("status");
  const q = c.req.query("q");

  let rows = await db
    .select()
    .from(debts)
    .where(
      and(
        shopId ? eq(debts.shopId, shopId) : undefined,
        status ? eq(debts.status, status as "unpaid" | "partial" | "paid") : undefined,
      ),
    )
    .all();

  if (q) {
    const lower = q.toLowerCase();
    rows = rows.filter(
      (d) =>
        d.customerName.toLowerCase().includes(lower) ||
        d.customerPhone.includes(q),
    );
  }

  // Batch-fetch sale items ONLY for debts that have a saleId and do not already store itemsJson.
  const saleIds = Array.from(
    new Set(
      rows
        .filter((r) => !!r.saleId && parseDebtItems(r.itemsJson) === null)
        .map((r) => r.saleId!),
    ),
  );
  let itemsByHuman: Record<string, { productName: string; qty: number; unitPrice: number; totalPrice: number; totalProfit?: number | null }[]> = {};
  if (saleIds.length > 0) {
    const itemChunks = await Promise.all(
      chunk(saleIds).map(ids =>
        db
          .select({
            saleId: saleItems.saleId,
            productName: saleItems.productName,
            qty: saleItems.qty,
            unitPrice: saleItems.unitPrice,
            totalPrice: saleItems.totalPrice,
            totalProfit: saleItems.totalProfit,
          })
          .from(saleItems)
          .where(inArray(saleItems.saleId, ids))
          .all(),
      ),
    );
    const allItems = itemChunks.flat();

    for (const item of allItems) {
      if (!item.saleId) continue;
      if (!itemsByHuman[item.saleId]) itemsByHuman[item.saleId] = [];
      itemsByHuman[item.saleId]!.push({
        productName: item.productName,
        qty: item.qty,
        unitPrice: item.unitPrice,
        totalPrice: item.totalPrice,
        totalProfit: item.totalProfit,
      });
    }
  }

  const result = rows.map(r => ({
    ...r,
    // Canonicalize legacy rows on read so older records with repeated spaces
    // are grouped with newer records without mutating financial history.
    customerName: normalizeCustomerName(r.customerName),
    creditBalance: creditBalance(r),
    items: parseDebtItems(r.itemsJson) ?? (r.saleId ? (itemsByHuman[r.saleId] ?? []) : []),
  }));

  return c.json(result);
});

// Single-query plant settlement payment lookup — replaces up to 60 parallel
// /api/debts/:debtId requests from the Debts/Analytics settlement summary.
debtsRouter.get("/debts/settlement-payments", requireAuth, async (c) => {
  const session = c.get("session");
  const requestedShopId = c.req.query("shopId");
  const shopId = requestedShopId || session.shopId;
  if (requestedShopId && requestedShopId !== session.shopId) {
    return c.json({ error: "Forbidden" }, 403);
  }

  const { results } = await c.env.DB.prepare(
    `WITH plant_dp AS (
       SELECT
         dp.id AS paymentId,
         dp.debt_id AS debtId,
         dp.amount,
         dp.recorded_by AS recordedBy,
         dp.paid_at AS paidAt,
         dp.payment_type AS paymentType,
         dp.note
       FROM debt_payments dp
       WHERE dp.payment_type != 'reversal'
         AND (
           (dp.amount > 0 AND (
             INSTR(LOWER(COALESCE(dp.note, '')), '[plant-settle:') > 0
             OR (
               TRIM(COALESCE(dp.recorded_by, '')) = 'Nursery'
               AND INSTR(LOWER(COALESCE(dp.note, '')), 'nursery supplier') > 0
             )
           ))
           OR INSTR(LOWER(COALESCE(dp.note, '')), '[plant-settle-adj:') > 0
         )
     )
     SELECT
       dp.paymentId,
       dp.debtId,
       dp.amount,
       dp.recordedBy,
       dp.paidAt,
       dp.paymentType,
       dp.note,
       d.customer_name AS customerName,
       d.customer_phone AS customerPhone,
       d.created_at AS debtCreatedAt
     FROM plant_dp dp
     CROSS JOIN debts d ON d.id = dp.debtId
     WHERE d.shop_id = ?
       AND d.status != 'cancelled'
       AND NOT EXISTS (
         SELECT 1 FROM debt_payments rev
         WHERE rev.debt_id = dp.debtId
           AND rev.payment_type = 'reversal'
           AND rev.reversal_of_id = dp.paymentId
       )
     ORDER BY COALESCE(dp.paidAt, d.created_at) DESC`,
  ).bind(shopId).all<{
    paymentId: string;
    debtId: string;
    amount: number;
    recordedBy: string | null;
    paidAt: string | null;
    paymentType: string | null;
    note: string | null;
    customerName: string;
    customerPhone: string;
    debtCreatedAt: string;
  }>();

  return c.json({
    payments: (results ?? []).map((row) => ({
      ...row,
      customerName: normalizeCustomerName(row.customerName),
    })),
  });
});

debtsRouter.post("/debts", requireAuth, async (c) => {
  const body = await c.req.json<{
    shopId: string;
    saleId?: string;
    customerName: string;
    customerPhone: string;
    totalAmount: number;
    notes?: string;
  }>();
  const db = createDb(c.env.DB);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const customerName = normalizeCustomerName(body.customerName);
  const creditLookup = await resolveEffectiveCreditIdentities(
    c.env.DB,
    c.env.SESSIONS,
    body.shopId,
    customerName,
    body.customerPhone,
  );
  const creditSources = await getCustomerCreditSources(
    db,
    body.shopId,
    customerName,
    body.customerPhone,
    creditLookup.extraIdentities,
  );
  const creditAllocations = allocateCredit(creditSources, body.totalAmount);
  const creditApplied = money(creditAllocations.reduce((sum, allocation) => sum + allocation.amount, 0));
  const balance = money(body.totalAmount - creditApplied);
  const status = balance <= 0.005 ? "paid" : creditApplied > 0 ? "partial" : "unpaid";
  const creditPaymentId = creditApplied > 0 ? crypto.randomUUID() : null;

  const isNurseryDebt = isNurseryCreditDebtNote(body.notes) && creditApplied > 0;
  if (isNurseryDebt) {
    const totalsState = await ensureFreshNurseryShopTotalsRow(c.env.DB, body.shopId);
    const deltaPaidCreditDebtCents = Math.round(
      Math.min(Math.max(0, body.totalAmount), creditApplied) * 100,
    );
    const statements: D1PreparedStatement[] = [
      c.env.DB
        .prepare(
          `INSERT INTO debts (id, shop_id, sale_id, customer_name, customer_phone, total_amount, amount_paid, balance, status, notes, paid_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          body.shopId,
          body.saleId ?? null,
          customerName,
          body.customerPhone,
          body.totalAmount,
          creditApplied,
          balance,
          status,
          body.notes ?? null,
          status === "paid" ? now : null,
          now,
        ),
      ...creditAllocations.map(({ source, amount }) =>
        c.env.DB
          .prepare("UPDATE debts SET balance = ? WHERE id = ?")
          .bind(money(Number(source.balance) + amount), source.id),
      ),
      ...(creditPaymentId
        ? [
            c.env.DB
              .prepare(
                `INSERT INTO debt_payments (id, debt_id, amount, recorded_by, paid_at, payment_type, reversal_of_id, note)
                 VALUES (?, ?, ?, ?, ?, 'credit_applied', NULL, ?)`,
              )
              .bind(
                creditPaymentId,
                id,
                creditApplied,
                c.get("session").userName ?? null,
                now,
                "Applied from customer overpayment credit",
              ),
          ]
        : []),
      totalsState.ready
        ? buildAtomicDeltaNurseryTotalsStatement(c.env.DB, {
            shopId: body.shopId,
            deltaPaidCreditDebtCents,
            now,
          })
        : buildSyncNurseryShopTotalsStatement(c.env.DB, body.shopId, now),
    ];
    await c.env.DB.batch(statements);
  } else {
    await db.batch([
      db.insert(debts).values({
        id,
        shopId: body.shopId,
        saleId: body.saleId ?? null,
        customerName,
        customerPhone: body.customerPhone,
        totalAmount: body.totalAmount,
        amountPaid: creditApplied,
        balance,
        status,
        notes: body.notes ?? null,
        paidAt: status === "paid" ? now : null,
        createdAt: now,
      }),
      ...creditAllocations.map(({ source, amount }) =>
        db.update(debts).set({
          balance: money(Number(source.balance) + amount),
        }).where(eq(debts.id, source.id)),
      ),
      ...(creditPaymentId
        ? [
            db.insert(debtPayments).values({
              id: creditPaymentId,
              debtId: id,
              amount: creditApplied,
              recordedBy: c.get("session").userName ?? null,
              paidAt: now,
              paymentType: "credit_applied",
              reversalOfId: null,
              note: "Applied from customer overpayment credit",
            }),
          ]
        : []),
    ]);
  }
  const debt = await db.select().from(debts).where(eq(debts.id, id)).get();
  const today = new Date().toISOString().slice(0, 10);
  await kvDel(
    c.env.SESSIONS,
    CK.debts(body.shopId),
    CK.dashboard(body.shopId, today),
    ...(isNurseryDebt ? [CK.nurseryTotals(body.shopId)] : []),
  );
  return c.json(debt!, 201);
});

debtsRouter.get("/debts/:debtId", requireAuth, async (c) => {
  const db = createDb(c.env.DB);
  const debtId = c.req.param("debtId");
  const [debt, payments] = await Promise.all([
    db.select().from(debts).where(eq(debts.id, debtId)).get(),
    db.select().from(debtPayments).where(eq(debtPayments.debtId, debtId)).all(),
  ]);
  if (!debt) return c.json({ error: "Not found" }, 404);
  if (debt.shopId !== c.get("session").shopId) return c.json({ error: "Forbidden" }, 403);

  const items = await loadDebtItems(db, debt);

  return c.json({
    ...debt,
    customerName: normalizeCustomerName(debt.customerName),
    creditBalance: creditBalance(debt),
    payments,
    items,
  });
});

// Move selected unpaid item quantities to a new customer while keeping the
// original debt date, prices, and payment history. This is one D1 batch so the
// source and receiving records cannot get out of sync.
debtsRouter.post("/debts/:debtId/transfer", requireAuth, requireOwner, async (c) => {
  const db = createDb(c.env.DB);
  const session = c.get("session");
  const debtId = c.req.param("debtId");
  const body = await c.req.json<{
    shopId?: string;
    customerName?: string;
    customerPhone?: string;
    items?: Array<{ itemIndex?: number; qty?: number }>;
    operationId?: string;
  }>().catch(() => ({})) as {
    shopId?: string;
    customerName?: string;
    customerPhone?: string;
    items?: Array<{ itemIndex?: number; qty?: number }>;
    operationId?: string;
  };

  if (body.shopId && body.shopId !== session.shopId) {
    return c.json({ error: "Shop mismatch" }, 403);
  }

  const customerName = body.customerName?.trim()
    ? normalizeCustomerName(body.customerName)
    : "";
  const customerPhone = body.customerPhone?.trim() ?? "";
  if (!customerName) return c.json({ error: "Receiving customer name is required" }, 400);
  if (!Array.isArray(body.items) || body.items.length === 0) {
    return c.json({ error: "Select at least one item to move" }, 400);
  }

  const source = await db
    .select()
    .from(debts)
    .where(and(eq(debts.id, debtId), eq(debts.shopId, session.shopId)))
    .get();
  if (!source) return c.json({ error: "Debt not found" }, 404);

  const operationId = body.operationId?.trim() || crypto.randomUUID();
  if (!/^[0-9a-f-]{20,}$/i.test(operationId)) {
    return c.json({ error: "Invalid operation id" }, 400);
  }

  // The operation id is also the receiving debt id. A client retry therefore
  // returns the already-created record instead of creating a duplicate,
  // including when the first operation settled the source balance completely.
  const existingTarget = await db.select().from(debts).where(eq(debts.id, operationId)).get();
  if (existingTarget) {
    if (existingTarget.shopId !== session.shopId) return c.json({ error: "Operation already exists" }, 409);
    return c.json({
      sourceDebtId: debtId,
      targetDebt: { ...existingTarget, items: parseDebtItems(existingTarget.itemsJson) ?? [] },
      alreadyApplied: true,
    });
  }

  if (source.status === "cancelled") return c.json({ error: "Cancelled debts cannot be moved" }, 409);
  if (Number(source.balance) <= 0) return c.json({ error: "This debt has no outstanding balance to move" }, 409);

  const sourceItems = await loadDebtItems(db, source);
  if (sourceItems.length === 0) {
    return c.json({ error: "This debt has no item details to move" }, 409);
  }

  const selections = new Map<number, number>();
  for (const selection of body.items) {
    const itemIndex = Number(selection.itemIndex);
    const qty = Number(selection.qty);
    if (!Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= sourceItems.length) {
      return c.json({ error: "Invalid item selection" }, 400);
    }
    if (!Number.isFinite(qty) || qty <= 0) {
      return c.json({ error: "Selected quantities must be greater than zero" }, 400);
    }
    selections.set(itemIndex, money((selections.get(itemIndex) ?? 0) + qty));
  }

  const movedItems: DebtItem[] = [];
  const remainingItems: DebtItem[] = [];
  let movedTotal = 0;
  for (let i = 0; i < sourceItems.length; i++) {
    const item = sourceItems[i]!;
    const movedQty = selections.get(i) ?? 0;
    if (movedQty > item.qty) {
      return c.json({ error: `Cannot move more than the available quantity of ${item.productName}` }, 400);
    }
    const movedLineTotal = money(movedQty * item.unitPrice);
    const remainingQty = money(item.qty - movedQty);
    if (movedQty > 0) {
      movedItems.push({
        productName: item.productName,
        qty: movedQty,
        unitPrice: item.unitPrice,
        totalPrice: movedLineTotal,
      });
      movedTotal = money(movedTotal + movedLineTotal);
    }
    if (remainingQty > 0) {
      remainingItems.push({
        productName: item.productName,
        qty: remainingQty,
        unitPrice: item.unitPrice,
        totalPrice: money(remainingQty * item.unitPrice),
      });
    }
  }

  if (movedItems.length === 0 || movedTotal <= 0) {
    return c.json({ error: "Select a quantity greater than zero" }, 400);
  }
  if (movedTotal > Number(source.balance) + 0.01) {
    return c.json({
      error: `You can move up to ${money(Number(source.balance))} of this debt's outstanding balance`,
    }, 400);
  }

  const now = new Date().toISOString();
  const remainingTotal = money(Math.max(0, Number(source.totalAmount) - movedTotal));
  const remainingBalance = money(Math.max(0, Number(source.balance) - movedTotal));
  const remainingPaid = money(Number(source.amountPaid));
  const sourceIsSettled = remainingBalance <= 0.01;
  const sourceStatus = sourceIsSettled ? "paid" : remainingPaid > 0 ? "partial" : "unpaid";
  const targetDebt = {
    id: operationId,
    shopId: session.shopId,
    // This is a new debt ownership record, not a second sale entry.
    saleId: null,
    customerName,
    customerPhone,
    totalAmount: movedTotal,
    amountPaid: 0,
    balance: movedTotal,
    status: "unpaid",
    notes: source.notes ?? null,
    createdAt: source.createdAt,
    paidAt: null,
    itemsJson: JSON.stringify(movedItems),
  } as const;

  const auditPayload = {
    operationId,
    sourceDebtId: debtId,
    targetDebtId: operationId,
    movedItems,
    movedTotal,
    originalCreatedAt: source.createdAt,
    receivingCustomerName: customerName,
    receivingCustomerPhone: customerPhone,
  };

  const sourceIsNursery = await isNurseryCreditDebt(c.env.DB, session.shopId, source);
  const beforePaidCap = Math.min(Math.max(0, Number(source.totalAmount || 0)), Math.max(0, Number(source.amountPaid || 0)));
  const afterPaidCap = Math.min(Math.max(0, remainingTotal), Math.max(0, remainingPaid));
  const deltaPaidCreditDebtCents = sourceIsNursery ? Math.round((afterPaidCap - beforePaidCap) * 100) : 0;

  if (deltaPaidCreditDebtCents !== 0) {
    const totalsState = await ensureFreshNurseryShopTotalsRow(c.env.DB, session.shopId);
    await c.env.DB.batch([
      c.env.DB
        .prepare(
          `UPDATE debts
           SET total_amount = ?, amount_paid = ?, balance = ?, status = ?, paid_at = ?, items_json = ?
           WHERE id = ? AND shop_id = ?`,
        )
        .bind(
          remainingTotal,
          remainingPaid,
          remainingBalance,
          sourceStatus,
          sourceIsSettled ? now : source.paidAt,
          JSON.stringify(remainingItems),
          debtId,
          session.shopId,
        ),
      c.env.DB
        .prepare(
          `INSERT INTO debts
            (id, shop_id, sale_id, customer_name, customer_phone, total_amount, amount_paid, balance, status, notes, items_json, paid_at, created_at)
           VALUES (?, ?, NULL, ?, ?, ?, 0, ?, 'unpaid', ?, ?, NULL, ?)`,
        )
        .bind(
          operationId,
          session.shopId,
          customerName,
          customerPhone,
          movedTotal,
          movedTotal,
          source.notes ?? null,
          targetDebt.itemsJson,
          source.createdAt,
        ),
      c.env.DB
        .prepare(
          `INSERT INTO audit_log (id, shop_id, action, entity_type, entity_id, performed_by, old_value_json, new_value_json, created_at)
           VALUES (?, ?, 'debt_items_transferred', 'debt', ?, ?, ?, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          session.shopId,
          debtId,
          session.role,
          JSON.stringify({
            customerName: source.customerName,
            customerPhone: source.customerPhone,
            totalAmount: source.totalAmount,
            balance: source.balance,
            items: sourceItems,
          }),
          JSON.stringify(auditPayload),
          now,
        ),
      c.env.DB
        .prepare(
          `INSERT INTO audit_log (id, shop_id, action, entity_type, entity_id, performed_by, old_value_json, new_value_json, created_at)
           VALUES (?, ?, 'debt_items_received', 'debt', ?, ?, NULL, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          session.shopId,
          operationId,
          session.role,
          JSON.stringify(auditPayload),
          now,
        ),
      totalsState.ready
        ? buildAtomicDeltaNurseryTotalsStatement(c.env.DB, {
            shopId: session.shopId,
            deltaPaidCreditDebtCents,
            now,
          })
        : buildSyncNurseryShopTotalsStatement(c.env.DB, session.shopId, now),
    ]);
  } else {
    await db.batch([
      db.update(debts)
        .set({
          totalAmount: remainingTotal,
          amountPaid: remainingPaid,
          balance: remainingBalance,
          status: sourceStatus,
          paidAt: sourceIsSettled ? now : source.paidAt,
          itemsJson: JSON.stringify(remainingItems),
        })
        .where(and(eq(debts.id, debtId), eq(debts.shopId, session.shopId))),
      db.insert(debts).values(targetDebt),
      db.insert(auditLog).values({
        id: crypto.randomUUID(),
        shopId: session.shopId,
        action: "debt_items_transferred",
        entityType: "debt",
        entityId: debtId,
        performedBy: session.role,
        oldValueJson: JSON.stringify({
          customerName: source.customerName,
          customerPhone: source.customerPhone,
          totalAmount: source.totalAmount,
          balance: source.balance,
          items: sourceItems,
        }),
        newValueJson: JSON.stringify(auditPayload),
        createdAt: now,
      }),
      db.insert(auditLog).values({
        id: crypto.randomUUID(),
        shopId: session.shopId,
        action: "debt_items_received",
        entityType: "debt",
        entityId: operationId,
        performedBy: session.role,
        oldValueJson: null,
        newValueJson: JSON.stringify(auditPayload),
        createdAt: now,
      }),
    ]);
  }

  await kvDel(
    c.env.SESSIONS,
    CK.debts(session.shopId),
    ...(deltaPaidCreditDebtCents !== 0 ? [CK.nurseryTotals(session.shopId)] : []),
  );
  return c.json({
    sourceDebtId: debtId,
    targetDebt: { ...targetDebt, items: movedItems },
    sourceDebt: {
      ...source,
      totalAmount: remainingTotal,
      amountPaid: remainingPaid,
      balance: remainingBalance,
      status: sourceStatus,
      paidAt: sourceIsSettled ? now : source.paidAt,
      items: remainingItems,
    },
  }, 201);
});

debtsRouter.patch("/debts/:debtId", requireAuth, async (c) => {
  const body = await c.req.json<{
    notes?: string;
    customerName?: string;
    customerPhone?: string;
    status?: "unpaid" | "partial" | "paid";
    items?: { productName: string; qty: number; unitPrice: number }[];
  }>();
  const db = createDb(c.env.DB);
  const session = c.get("session");
  const debtRecord = await db.select().from(debts).where(eq(debts.id, c.req.param("debtId"))).get();
  if (!debtRecord) return c.json({ error: "Not found" }, 404);
  if (debtRecord.shopId !== session.shopId) return c.json({ error: "Forbidden" }, 403);
  const patch: Partial<typeof debts.$inferInsert> = {};
  if (body.notes !== undefined) patch.notes = body.notes;
  if (body.customerName) patch.customerName = normalizeCustomerName(body.customerName);
  if (body.customerPhone) patch.customerPhone = body.customerPhone;
  if (body.status && ["unpaid", "partial", "paid"].includes(body.status)) {
    patch.status = body.status;
    patch.paidAt = body.status === "paid" ? new Date().toISOString() : null;
  }
  let priceEditAudit: { oldItems: DebtItem[]; newItems: DebtItem[]; oldTotal: number; newTotal: number } | null = null;
  if (body.items !== undefined) {
    if (session.role !== "owner") return c.json({ error: "Owner access required to edit debt item prices" }, 403);
    if (debtRecord.status === "cancelled") return c.json({ error: "Voided debt records cannot be edited" }, 409);
    if (!Array.isArray(body.items) || body.items.length === 0) {
      return c.json({ error: "At least one debt item is required" }, 400);
    }

    const newItems: DebtItem[] = [];
    for (const item of body.items) {
      const productName = String(item?.productName ?? "").trim();
      const qty = Number(item?.qty);
      const unitPrice = Number(item?.unitPrice);
      if (!productName || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(unitPrice) || unitPrice < 0) {
        return c.json({ error: "Each debt item needs a valid name, quantity, and non-negative price" }, 400);
      }
      newItems.push({
        productName,
        qty,
        unitPrice: money(unitPrice),
        totalPrice: money(qty * unitPrice),
      });
    }

    const paymentRows = await db
      .select({ amount: debtPayments.amount })
      .from(debtPayments)
      .where(eq(debtPayments.debtId, debtRecord.id))
      .all();
    const amountPaid = money(Math.max(0, paymentRows.reduce((sum, payment) => sum + Number(payment.amount || 0), 0)));
    const totalAmount = money(newItems.reduce((sum, item) => sum + item.totalPrice, 0));
    if (totalAmount + 0.005 < amountPaid) {
      return c.json({
        error: `The new total cannot be less than payments already recorded (${amountPaid.toFixed(2)})`,
      }, 400);
    }

    const oldItems = (await loadDebtItems(db, debtRecord)) ?? [];
    const balance = money(Math.max(0, totalAmount - amountPaid));
    const status = totalAmount > 0 && amountPaid >= totalAmount - 0.005
      ? "paid"
      : amountPaid > 0
      ? "partial"
      : "unpaid";
    patch.itemsJson = JSON.stringify(newItems);
    patch.totalAmount = totalAmount;
    patch.amountPaid = amountPaid;
    patch.balance = balance;
    patch.status = status;
    patch.paidAt = status === "paid" ? debtRecord.paidAt ?? new Date().toISOString() : null;
    priceEditAudit = {
      oldItems,
      newItems,
      oldTotal: debtRecord.totalAmount,
      newTotal: totalAmount,
    };
  }
  if (Object.keys(patch).length === 0) return c.json({ error: "No fields to update" }, 400);
  const wasNurseryDebt = await isNurseryCreditDebt(c.env.DB, debtRecord.shopId, debtRecord);
  const hasPlantLinkedPay =
    patch.status !== undefined && debtRecord.status === "cancelled"
      ? Boolean(
          await c.env.DB.prepare(
            `SELECT 1 AS found FROM debt_payments
             WHERE debt_id = ? AND payment_type != 'reversal'
               AND (
                 (amount > 0 AND (
                   INSTR(LOWER(COALESCE(note, '')), '[plant-settle:') > 0
                   OR (TRIM(COALESCE(recorded_by, '')) = 'Nursery' AND INSTR(LOWER(COALESCE(note, '')), 'nursery supplier') > 0)
                 ))
                 OR INSTR(LOWER(COALESCE(note, '')), '[plant-settle-adj:') > 0
               )
             LIMIT 1`,
          )
            .bind(debtRecord.id)
            .first<{ found: number }>(),
        )
      : false;

  const linkedByEntry =
    wasNurseryDebt && patch.notes !== undefined && !isNurseryCreditDebtNote(patch.notes)
      ? Boolean(
          await c.env.DB.prepare(
            "SELECT 1 AS found FROM nursery_sale_entries WHERE shop_id = ? AND debt_id = ? LIMIT 1",
          )
            .bind(debtRecord.shopId, debtRecord.id)
            .first<{ found: number }>(),
        )
      : false;
  const effectiveNotes = patch.notes !== undefined ? patch.notes : debtRecord.notes;
  const becomesNursery = isNurseryCreditDebtNote(effectiveNotes) || linkedByEntry;
  const beforeContribCents =
    wasNurseryDebt && debtRecord.status !== "cancelled"
      ? Math.round(
          Math.min(Math.max(0, Number(debtRecord.totalAmount || 0)), Math.max(0, Number(debtRecord.amountPaid || 0))) *
            100,
        )
      : 0;
  const afterTotal = patch.totalAmount ?? debtRecord.totalAmount;
  const afterPaid = patch.amountPaid ?? debtRecord.amountPaid;
  const afterStatus = patch.status ?? debtRecord.status;
  const afterContribCents =
    becomesNursery && afterStatus !== "cancelled"
      ? Math.round(
          Math.min(Math.max(0, Number(afterTotal || 0)), Math.max(0, Number(afterPaid || 0))) * 100,
        )
      : 0;
  const deltaPaidCreditDebtCents = afterContribCents - beforeContribCents;
  const touchesNurseryTotals = deltaPaidCreditDebtCents !== 0 || hasPlantLinkedPay;

  const colMap: Record<string, string> = {
    notes: "notes",
    customerName: "customer_name",
    customerPhone: "customer_phone",
    status: "status",
    paidAt: "paid_at",
    itemsJson: "items_json",
    totalAmount: "total_amount",
    amountPaid: "amount_paid",
    balance: "balance",
  };
  const setClauses: string[] = [];
  const updateBinds: unknown[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const col = colMap[key];
    if (col) {
      setClauses.push(`${col} = ?`);
      updateBinds.push(value ?? null);
    }
  }
  const debtIdParam = c.req.param("debtId");
  updateBinds.push(debtIdParam);

  const now = new Date().toISOString();
  const patchStmts: D1PreparedStatement[] = [
    c.env.DB.prepare(`UPDATE debts SET ${setClauses.join(", ")} WHERE id = ?`).bind(...updateBinds),
  ];
  if (priceEditAudit) {
    patchStmts.push(
      c.env.DB
        .prepare(
          `INSERT INTO audit_log (id, shop_id, action, entity_type, entity_id, old_value_json, new_value_json, performed_by, created_at)
           VALUES (?, ?, 'debt_items_updated', 'debt', ?, ?, ?, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          debtRecord.shopId,
          debtRecord.id,
          JSON.stringify({ totalAmount: priceEditAudit.oldTotal, items: priceEditAudit.oldItems }),
          JSON.stringify({ totalAmount: priceEditAudit.newTotal, items: priceEditAudit.newItems }),
          session.userName ?? "Owner",
          now,
        ),
    );
  }
  if (touchesNurseryTotals) {
    if (hasPlantLinkedPay) {
      patchStmts.push(buildSyncNurseryShopTotalsStatement(c.env.DB, debtRecord.shopId, now));
    } else {
      const totalsState = await ensureFreshNurseryShopTotalsRow(c.env.DB, debtRecord.shopId);
      patchStmts.push(
        totalsState.ready
          ? buildAtomicDeltaNurseryTotalsStatement(c.env.DB, {
              shopId: debtRecord.shopId,
              deltaPaidCreditDebtCents,
              now,
            })
          : buildSyncNurseryShopTotalsStatement(c.env.DB, debtRecord.shopId, now),
      );
    }
  }

  await c.env.DB.batch(patchStmts);
  const debt = await db.select().from(debts).where(eq(debts.id, debtIdParam)).get();
  if (!debt) return c.json({ error: "Not found" }, 404);

  const today = now.slice(0, 10);
  await kvDel(
    c.env.SESSIONS,
    CK.debts(debtRecord.shopId),
    CK.dashboard(debtRecord.shopId, today),
    ...(touchesNurseryTotals ? [CK.nurseryTotals(debtRecord.shopId)] : []),
  );
  return c.json(debt);
});

debtsRouter.post("/debts/:debtId/payments", requireAuth, async (c) => {
  const body = await c.req.json<{
    amount: number;
    recordedBy?: string;
    note?: string | null;
    useAvailableCredit?: boolean;
  }>();
  const db = createDb(c.env.DB);
  const debtId = c.req.param("debtId");
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return c.json({ error: "Payment amount must be greater than zero" }, 400);
  }
  const session = c.get("session");

  // NOTE: Cloudflare D1 does not support interactive SQL transactions
  // (BEGIN/COMMIT/SAVEPOINT) over the Workers binding — only single
  // statements or the batch() API. drizzle-orm/d1's db.transaction()
  // sends a raw "begin" statement, which D1 rejects, surfacing as
  // "Failed query: begin". (Local `wrangler dev` uses a real SQLite
  // engine that *does* support BEGIN, which is why this can appear to
  // work in dev and then 500 in production.) See:
  // https://github.com/drizzle-team/drizzle-orm/issues/758
  //
  // Instead, we get the same race-condition protection the old code's
  // comment describes by making the balance check part of the UPDATE's
  // WHERE clause itself. A single UPDATE statement is atomic on D1, so
  // two concurrent "Mark Paid" requests can no longer both succeed
  // against the same stale balance — the second one's WHERE clause will
  // simply match zero rows once the first has applied.
  const debtBefore = await db.select().from(debts).where(eq(debts.id, debtId)).get();
  if (!debtBefore) throw new HTTPException(404, { message: "Not found" });
  if (debtBefore.shopId !== session.shopId) throw new HTTPException(403, { message: "Forbidden" });
  if (debtBefore.status === "cancelled") {
    throw new HTTPException(409, { message: "Cancelled debts cannot receive payments" });
  }

  // "Mark Paid" (and anything else that opts in via useAvailableCredit) means
  // "settle this debt" rather than "here is fresh cash" — so before asking
  // for new money, draw down whatever credit this customer already has
  // sitting on their OTHER debts. Same allocateCredit() helper POST /debts
  // already uses to auto-apply credit when a brand-new debt is created;
  // this just runs it here too, on demand, for an existing debt. The
  // ordinary "Record Payment" dialog never sets this flag, so real cash
  // entered there is never silently swapped out for stored credit.
  const syncLookupPromise = resolveEffectiveCreditIdentities(
    c.env.DB,
    c.env.SESSIONS,
    debtBefore.shopId,
    debtBefore.customerName,
    debtBefore.customerPhone,
  );
  let creditAllocations: Array<{ source: (typeof debts.$inferSelect); amount: number }> = [];
  let creditApplied = 0;
  if (body.useAvailableCredit) {
    const syncLookup = await syncLookupPromise;
    const creditSources = (
      await getCustomerCreditSources(
        db,
        debtBefore.shopId,
        debtBefore.customerName,
        debtBefore.customerPhone,
        syncLookup.extraIdentities,
      )
    ).filter((source) => source.id !== debtId);
    creditAllocations = allocateCredit(creditSources, amount);
    creditApplied = money(creditAllocations.reduce((sum, allocation) => sum + allocation.amount, 0));
  }
  const cashAmount = money(amount - creditApplied);

  const now = new Date().toISOString();

  const updateResult = await db
    .update(debts)
    .set({
      amountPaid: sql`amount_paid + ${amount}`,
      balance: sql`total_amount - amount_paid - ${amount}`,
      status: sql`CASE WHEN amount_paid + ${amount} >= total_amount THEN 'paid' WHEN amount_paid + ${amount} > 0 THEN 'partial' ELSE 'unpaid' END`,
      paidAt: sql`CASE WHEN amount_paid + ${amount} >= total_amount THEN COALESCE(paid_at, ${now}) ELSE NULL END`,
    })
    .where(eq(debts.id, debtId))
    .run();

  const rowsChanged = (updateResult as unknown as { meta?: { changes?: number } }).meta?.changes ?? 0;
  if (rowsChanged === 0) {
    // Lost the race to a concurrent payment/reversal, or balance moved
    // between the read above and this write.
    throw new HTTPException(409, { message: "Balance changed — please refresh and try again" });
  }

  // The debt's own ledger above already moved by the full `amount`,
  // regardless of where it came from. What's left is bookkeeping: record
  // where that money actually came from (existing credit vs. new cash),
  // and pull the credit portion off of whichever other debts it was
  // sitting on as credit.
  const creditPaymentId = crypto.randomUUID();
  const cashPaymentId = crypto.randomUUID();
  const paymentRows: Array<typeof debtPayments.$inferInsert> = [];
  if (creditApplied > 0) {
    paymentRows.push({
      id: creditPaymentId,
      debtId,
      amount: creditApplied,
      recordedBy: body.recordedBy ?? session.userName ?? null,
      paidAt: now,
      paymentType: "credit_applied",
      reversalOfId: null,
      note: "Applied from customer's existing credit",
    });
  }
  if (cashAmount > 0.005) {
    paymentRows.push({
      id: cashPaymentId,
      debtId,
      amount: cashAmount,
      recordedBy: body.recordedBy ?? session.userName ?? null,
      paidAt: now,
      paymentType: "payment",
      reversalOfId: null,
      note: body.note ?? null,
    });
  }
  // Prefer the cash row in the response — matches what this endpoint always
  // returned before useAvailableCredit existed; falls back to the
  // credit-applied row on a fully credit-settled "Mark Paid".
  const primaryPaymentId = cashAmount > 0.005 ? cashPaymentId : creditPaymentId;

  await db.batch(
    [
      ...creditAllocations.map(({ source, amount: portion }) =>
        db.update(debts).set({ balance: sql`balance + ${portion}` }).where(eq(debts.id, source.id)),
      ),
      ...paymentRows.map((row) => db.insert(debtPayments).values(row)),
    ] as unknown as Parameters<typeof db.batch>[0],
  );

  const updatedDebt = await db
    .select({ status: debts.status, shopId: debts.shopId, balance: debts.balance })
    .from(debts)
    .where(eq(debts.id, debtId))
    .get();
  const newStatus = updatedDebt?.status;

  if (newStatus === "paid") {
    await db
      .delete(notifications)
      .where(
        and(
          eq(notifications.debtId, debtId),
          eq(notifications.type, "debt_reminder"),
        ),
      );
  }

  // This payment may have overpaid the debt, in which case `updatedDebt.balance`
  // is now negative — customer credit, per creditBalance()'s convention. Left
  // alone, that credit would only ever get used the next time this customer
  // buys on credit (POST /debts's auto-apply-at-creation) or via an explicit
  // bulk payment — even if they already have OTHER open debts sitting right
  // now that it could pay off. Sweep it into those debts immediately instead,
  // oldest first, the same way POST /debts/customer-payment already does for
  // a fresh incoming payment; only the leftover (if any) stays as credit here.
  const overpayAmount = money(-(Number(updatedDebt?.balance ?? 0)));
  const sweptNurseryCredits: Array<{ debt: typeof debts.$inferSelect; paymentId: string; amount: number }> = [];
  if (overpayAmount > 0.005) {
    const otherOutstanding = await getCustomerOutstandingDebts(db, debtBefore.shopId, debtBefore.customerName, debtBefore.customerPhone);
    const { allocations, remaining } = allocatePayment(otherOutstanding, overpayAmount);
    if (allocations.length > 0) {
      const swept = money(overpayAmount - remaining);
      const sweepPaymentIds = allocations.map(() => crypto.randomUUID());
      await db.batch([
        // Pull the swept portion off the credit parked on the debt we just paid...
        db
          .update(debts)
          .set({ balance: sql`balance + ${swept}` })
          .where(eq(debts.id, debtId)),
        // ...and apply it to the customer's other open debts, oldest first.
        ...allocations.map(({ debt, amount: portion }) =>
          db
            .update(debts)
            .set({
              amountPaid: sql`amount_paid + ${portion}`,
              balance: sql`total_amount - amount_paid - ${portion}`,
              status: sql`CASE WHEN amount_paid + ${portion} >= total_amount THEN 'paid' WHEN amount_paid + ${portion} > 0 THEN 'partial' ELSE 'unpaid' END`,
              paidAt: sql`CASE WHEN amount_paid + ${portion} >= total_amount THEN COALESCE(paid_at, ${now}) ELSE NULL END`,
            })
            .where(eq(debts.id, debt.id)),
        ),
        ...allocations.map(({ debt, amount: portion }, i) =>
          db.insert(debtPayments).values({
            id: sweepPaymentIds[i],
            debtId: debt.id,
            amount: portion,
            recordedBy: body.recordedBy ?? session.userName ?? null,
            paidAt: now,
            paymentType: "credit_applied",
            reversalOfId: null,
            note: "Applied from customer overpayment credit",
          }),
        ),
      ]);

      allocations.forEach(({ debt, amount: portion }, i) => {
        sweptNurseryCredits.push({ debt, paymentId: sweepPaymentIds[i]!, amount: portion });
      });

      const sweptPaidOffIds = allocations
        .filter(({ debt, amount: portion }) => money(Number(debt.balance) - portion) <= 0.005)
        .map(({ debt }) => debt.id);
      if (sweptPaidOffIds.length > 0) {
        await db
          .delete(notifications)
          .where(and(inArray(notifications.debtId, sweptPaidOffIds), eq(notifications.type, "debt_reminder")));
      }
    }
  }

  // If this collected payment settled a Nursery seedling credit debt, auto-credit Mum's account,
  // and keep the per-shop `nursery_shop_totals` summary atomically synchronized when nursery data changed.
  const recordedByVal = body.recordedBy ?? session.userName ?? null;
  const isPlantManualNote = parsePlantNoteFeePct(body.note, recordedByVal).isPlantLinked;
  let primaryDeltaPaidCreditDebtCents = 0;
  const syncLookup = await syncLookupPromise;
  const ownerIdentity = {
    customerName: syncLookup.config.ownerCustomerName,
    customerPhone: syncLookup.config.ownerCustomerPhone,
  };
  const nurseryPayJobs: Array<{ paymentId: string; customerName: string; grossCents: number }> = [];
  const directPaidCents = Math.round(
    Math.min(amount, Math.max(0, Number(debtBefore.balance || 0))) * 100,
  );
  if (await isNurseryCreditDebt(c.env.DB, debtBefore.shopId, debtBefore)) {
    const beforeCap = Math.min(Math.max(0, Number(debtBefore.totalAmount || 0)), Math.max(0, Number(debtBefore.amountPaid || 0)));
    const afterCap = Math.min(Math.max(0, Number(debtBefore.totalAmount || 0)), Math.max(0, Number(debtBefore.amountPaid || 0) + amount));
    primaryDeltaPaidCreditDebtCents += Math.round((afterCap - beforeCap) * 100);
    if (
      directPaidCents > 0 &&
      syncLookup.config.enabled &&
      !isPlantManualNote &&
      !matchesCustomerIdentities(debtBefore, [ownerIdentity])
    ) {
      nurseryPayJobs.push({
        paymentId: primaryPaymentId,
        customerName: debtBefore.customerName,
        grossCents: directPaidCents,
      });
    }
  }
  for (const item of sweptNurseryCredits) {
    const sweptCents = Math.round(item.amount * 100);
    if (sweptCents > 0 && (await isNurseryCreditDebt(c.env.DB, debtBefore.shopId, item.debt))) {
      const beforeCap = Math.min(Math.max(0, Number(item.debt.totalAmount || 0)), Math.max(0, Number(item.debt.amountPaid || 0)));
      const afterCap = Math.min(Math.max(0, Number(item.debt.totalAmount || 0)), Math.max(0, Number(item.debt.amountPaid || 0) + item.amount));
      primaryDeltaPaidCreditDebtCents += Math.round((afterCap - beforeCap) * 100);
      if (
        syncLookup.config.enabled &&
        !isPlantManualNote &&
        !matchesCustomerIdentities(item.debt, [ownerIdentity])
      ) {
        nurseryPayJobs.push({
          paymentId: item.paymentId,
          customerName: item.debt.customerName,
          grossCents: sweptCents,
        });
      }
    }
  }

  const manualPlantDelta =
    isPlantManualNote && cashAmount > 0.005
      ? computePlantSettlementDelta([{ amount: cashAmount, note: body.note, recordedBy: recordedByVal }])
      : { deltaSettledNetCents: 0, deltaSettledGrossCents: 0, deltaSettlementCount: 0 };

  let pendingPaidCreditDelta = primaryDeltaPaidCreditDebtCents;
  let pendingManualNetDelta = manualPlantDelta.deltaSettledNetCents;
  let pendingManualGrossDelta = manualPlantDelta.deltaSettledGrossCents;
  let pendingManualCountDelta = manualPlantDelta.deltaSettlementCount;

  const hasAnyNurseryTotalsDelta =
    pendingPaidCreditDelta !== 0 ||
    pendingManualNetDelta !== 0 ||
    pendingManualGrossDelta !== 0 ||
    pendingManualCountDelta !== 0 ||
    nurseryPayJobs.length > 0;

  if (hasAnyNurseryTotalsDelta) {
    const totalsState = await ensureFreshNurseryShopTotalsRow(c.env.DB, debtBefore.shopId);

    for (const job of nurseryPayJobs) {
      const built = await buildCreditOwnerStatements({
        d1: c.env.DB,
        db,
        shopId: debtBefore.shopId,
        config: syncLookup.config,
        grossCents: job.grossCents,
        sourceKey: `credit-debt-pay:${job.paymentId}`,
        sourceType: "credit_debt_payment",
        label: `Seedling credit paid — ${job.customerName}`,
        recordedBy: "Nursery Auto-Sync",
        now,
      });
      if (built.statements.length > 0) {
        const deltaStmt = totalsState.ready
          ? buildAtomicDeltaNurseryTotalsStatement(c.env.DB, {
              shopId: debtBefore.shopId,
              deltaPaidCreditDebtCents: pendingPaidCreditDelta + built.paidCreditDebtDeltaCents,
              deltaSettledNetCents: pendingManualNetDelta + built.settledNetCents,
              deltaSettledGrossCents: pendingManualGrossDelta + built.settledGrossCents,
              deltaSettlementCount: pendingManualCountDelta + built.settlementCount,
              now,
            })
          : buildSyncNurseryShopTotalsStatement(c.env.DB, debtBefore.shopId, now);
        try {
          await c.env.DB.batch([...built.statements, deltaStmt]);
          pendingPaidCreditDelta = 0;
          pendingManualNetDelta = 0;
          pendingManualGrossDelta = 0;
          pendingManualCountDelta = 0;
        } catch (err) {
          if (!String(err).toLowerCase().includes("unique")) throw err;
        }
      }
    }

    if (
      pendingPaidCreditDelta !== 0 ||
      pendingManualNetDelta !== 0 ||
      pendingManualGrossDelta !== 0 ||
      pendingManualCountDelta !== 0
    ) {
      if (totalsState.ready) {
        await buildAtomicDeltaNurseryTotalsStatement(c.env.DB, {
          shopId: debtBefore.shopId,
          deltaPaidCreditDebtCents: pendingPaidCreditDelta,
          deltaSettledNetCents: pendingManualNetDelta,
          deltaSettledGrossCents: pendingManualGrossDelta,
          deltaSettlementCount: pendingManualCountDelta,
          now,
        }).run();
      } else {
        await buildSyncNurseryShopTotalsStatement(c.env.DB, debtBefore.shopId, now).run();
      }
    }
    await invalidateNurseryTotalsCache(c.env.SESSIONS, debtBefore.shopId);
  }

  const payment = await db
    .select()
    .from(debtPayments)
    .where(eq(debtPayments.id, primaryPaymentId))
    .get();

  const today = now.slice(0, 10);
  await kvDel(c.env.SESSIONS, CK.debts(debtBefore.shopId), CK.dashboard(debtBefore.shopId, today));

  return c.json(payment!, 201);
});

// Pays down a customer's oldest outstanding debts first with a single lump
// sum, instead of forcing one payment per debt. Any amount left over once
// every debt is covered is parked as credit on the last debt touched — the
// same way a single-debt overpayment already works — so it's picked up
// automatically as a credit source next time this customer buys on credit.
debtsRouter.post("/debts/customer-payment", requireAuth, async (c) => {
  const body = await c.req.json<{
    shopId: string;
    customerName: string;
    customerPhone?: string;
    amount: number;
    recordedBy?: string;
    note?: string | null;
  }>();
  const db = createDb(c.env.DB);
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return c.json({ error: "Payment amount must be greater than zero" }, 400);
  }
  const session = c.get("session");
  if (body.shopId !== session.shopId) throw new HTTPException(403, { message: "Forbidden" });

  const customerName = normalizeCustomerName(body.customerName);
  const syncLookup = await resolveEffectiveCreditIdentities(
    c.env.DB,
    c.env.SESSIONS,
    body.shopId,
    customerName,
    body.customerPhone,
  );
  const outstanding = await getCustomerOutstandingDebts(
    db,
    body.shopId,
    customerName,
    body.customerPhone,
    syncLookup.extraIdentities,
  );
  if (outstanding.length === 0) {
    return c.json({ error: "This customer has no outstanding debts" }, 404);
  }

  const { allocations, remaining } = allocatePayment(outstanding, amount);
  if (allocations.length === 0) {
    return c.json({ error: "Nothing to allocate" }, 400);
  }

  const now = new Date().toISOString();
  const lastIndex = allocations.length - 1;
  // Same read-then-batch-write shape as the credit application in POST
  // /debts above: D1's batch() commits every statement in one transaction,
  // but (unlike the single-debt payment route) each UPDATE here trusts a
  // balance read a moment earlier rather than re-checking it inline. That's
  // an acceptable, pre-existing tradeoff — if a concurrent payment lands on
  // one of these debts in that instant, the worst case is a few extra
  // shillings parked as credit instead of applied to that debt, never money
  // created, lost, or double-counted.
  // Paired 1:1 with `allocations` by construction (same .map, same length),
  // so the indexed lookups below always hit a real element — the `!`s just
  // tell noUncheckedIndexedAccess what's already guaranteed structurally.
  const finalAmounts = allocations.map(({ amount: portion }, i) =>
    money(portion + (i === lastIndex ? remaining : 0)),
  );
  const paymentIds = allocations.map(() => crypto.randomUUID());
  const note = body.note ?? (allocations.length > 1 ? "Bulk payment — applied across debts" : null);

  // db.batch() requires a statically non-empty tuple type; an array literal
  // built entirely from spreads (as opposed to at least one literal leading
  // element) can't carry that guarantee even though we've already checked
  // allocations.length > 0 above. The cast just restates that runtime fact
  // for the type checker.
  await db.batch([
    ...allocations.map(({ debt }, i) =>
      db
        .update(debts)
        .set({
          amountPaid: sql`amount_paid + ${finalAmounts[i]!}`,
          balance: sql`total_amount - amount_paid - ${finalAmounts[i]!}`,
          status: sql`CASE WHEN amount_paid + ${finalAmounts[i]!} >= total_amount THEN 'paid' WHEN amount_paid + ${finalAmounts[i]!} > 0 THEN 'partial' ELSE 'unpaid' END`,
          paidAt: sql`CASE WHEN amount_paid + ${finalAmounts[i]!} >= total_amount THEN COALESCE(paid_at, ${now}) ELSE NULL END`,
        })
        .where(eq(debts.id, debt.id)),
    ),
    ...allocations.map(({ debt }, i) =>
      db.insert(debtPayments).values({
        id: paymentIds[i]!,
        debtId: debt.id,
        amount: finalAmounts[i]!,
        recordedBy: body.recordedBy ?? session.userName ?? null,
        paidAt: now,
        paymentType: "payment",
        reversalOfId: null,
        note,
      }),
    ),
  ] as unknown as Parameters<typeof db.batch>[0]);

  const affectedIds = allocations.map(({ debt }) => debt.id);
  const updatedDebts = await db.select().from(debts).where(inArray(debts.id, affectedIds)).all();
  const insertedPayments = await db.select().from(debtPayments).where(inArray(debtPayments.id, paymentIds)).all();

  const paidOffIds = updatedDebts.filter((d) => d.status === "paid").map((d) => d.id);
  if (paidOffIds.length > 0) {
    await db
      .delete(notifications)
      .where(and(inArray(notifications.debtId, paidOffIds), eq(notifications.type, "debt_reminder")));
  }

  // Forward collected payments on Nursery seedling credit debts to Mum's account when auto-sync is enabled,
  // and keep the per-shop `nursery_shop_totals` summary atomically synchronized when nursery data changed.
  const recordedByVal = body.recordedBy ?? session.userName ?? null;
  const isPlantManualNote = parsePlantNoteFeePct(note, recordedByVal).isPlantLinked;
  const ownerIdentity = {
    customerName: syncLookup.config.ownerCustomerName,
    customerPhone: syncLookup.config.ownerCustomerPhone,
  };
  let primaryDeltaPaidCreditDebtCents = 0;
  const bulkNurseryPayJobs: Array<{ paymentId: string; customerName: string; grossCents: number }> = [];
  for (let i = 0; i < allocations.length; i++) {
    const alloc = allocations[i]!;
    const grossCents = Math.round(alloc.amount * 100);
    const addedAmount = finalAmounts[i]!;
    if (await isNurseryCreditDebt(c.env.DB, body.shopId, alloc.debt)) {
      const beforeCap = Math.min(Math.max(0, Number(alloc.debt.totalAmount || 0)), Math.max(0, Number(alloc.debt.amountPaid || 0)));
      const afterCap = Math.min(Math.max(0, Number(alloc.debt.totalAmount || 0)), Math.max(0, Number(alloc.debt.amountPaid || 0) + addedAmount));
      primaryDeltaPaidCreditDebtCents += Math.round((afterCap - beforeCap) * 100);
      if (
        grossCents > 0 &&
        syncLookup.config.enabled &&
        !isPlantManualNote &&
        !matchesCustomerIdentities(alloc.debt, [ownerIdentity])
      ) {
        bulkNurseryPayJobs.push({
          paymentId: paymentIds[i]!,
          customerName: alloc.debt.customerName,
          grossCents,
        });
      }
    }
  }

  const manualPlantDelta = isPlantManualNote
    ? computePlantSettlementDelta(
        finalAmounts.map((amt) => ({ amount: amt, note, recordedBy: recordedByVal })),
      )
    : { deltaSettledNetCents: 0, deltaSettledGrossCents: 0, deltaSettlementCount: 0 };

  let pendingPaidCreditDelta = primaryDeltaPaidCreditDebtCents;
  let pendingManualNetDelta = manualPlantDelta.deltaSettledNetCents;
  let pendingManualGrossDelta = manualPlantDelta.deltaSettledGrossCents;
  let pendingManualCountDelta = manualPlantDelta.deltaSettlementCount;

  const hasAnyNurseryTotalsDelta =
    pendingPaidCreditDelta !== 0 ||
    pendingManualNetDelta !== 0 ||
    pendingManualGrossDelta !== 0 ||
    pendingManualCountDelta !== 0 ||
    bulkNurseryPayJobs.length > 0;

  if (hasAnyNurseryTotalsDelta) {
    const totalsState = await ensureFreshNurseryShopTotalsRow(c.env.DB, body.shopId);

    for (const job of bulkNurseryPayJobs) {
      const built = await buildCreditOwnerStatements({
        d1: c.env.DB,
        db,
        shopId: body.shopId,
        config: syncLookup.config,
        grossCents: job.grossCents,
        sourceKey: `credit-debt-pay:${job.paymentId}`,
        sourceType: "credit_debt_payment",
        label: `Seedling credit paid — ${job.customerName}`,
        recordedBy: "Nursery Auto-Sync",
        now,
      });
      if (built.statements.length > 0) {
        const deltaStmt = totalsState.ready
          ? buildAtomicDeltaNurseryTotalsStatement(c.env.DB, {
              shopId: body.shopId,
              deltaPaidCreditDebtCents: pendingPaidCreditDelta + built.paidCreditDebtDeltaCents,
              deltaSettledNetCents: pendingManualNetDelta + built.settledNetCents,
              deltaSettledGrossCents: pendingManualGrossDelta + built.settledGrossCents,
              deltaSettlementCount: pendingManualCountDelta + built.settlementCount,
              now,
            })
          : buildSyncNurseryShopTotalsStatement(c.env.DB, body.shopId, now);
        try {
          await c.env.DB.batch([...built.statements, deltaStmt]);
          pendingPaidCreditDelta = 0;
          pendingManualNetDelta = 0;
          pendingManualGrossDelta = 0;
          pendingManualCountDelta = 0;
        } catch (err) {
          if (!String(err).toLowerCase().includes("unique")) throw err;
        }
      }
    }

    if (
      pendingPaidCreditDelta !== 0 ||
      pendingManualNetDelta !== 0 ||
      pendingManualGrossDelta !== 0 ||
      pendingManualCountDelta !== 0
    ) {
      if (totalsState.ready) {
        await buildAtomicDeltaNurseryTotalsStatement(c.env.DB, {
          shopId: body.shopId,
          deltaPaidCreditDebtCents: pendingPaidCreditDelta,
          deltaSettledNetCents: pendingManualNetDelta,
          deltaSettledGrossCents: pendingManualGrossDelta,
          deltaSettlementCount: pendingManualCountDelta,
          now,
        }).run();
      } else {
        await buildSyncNurseryShopTotalsStatement(c.env.DB, body.shopId, now).run();
      }
    }
    await invalidateNurseryTotalsCache(c.env.SESSIONS, body.shopId);
  }

  await db.insert(auditLog).values({
    id: crypto.randomUUID(),
    shopId: body.shopId,
    action: "debt_customer_payment",
    entityType: "debt",
    entityId: affectedIds[0]!,
    oldValueJson: JSON.stringify({ debtIds: affectedIds, requestedAmount: amount }),
    newValueJson: JSON.stringify({
      allocations: allocations.map(({ debt }, i) => ({ debtId: debt.id, amount: finalAmounts[i] })),
      creditCreated: remaining,
    }),
    performedBy: session.userName ?? "Owner",
    createdAt: now,
  });

  const today = now.slice(0, 10);
  await kvDel(c.env.SESSIONS, CK.debts(body.shopId), CK.dashboard(body.shopId, today));

  return c.json(
    {
      customerName,
      totalApplied: money(amount - remaining),
      creditCreated: money(remaining),
      debts: updatedDebts,
      payments: insertedPayments,
    },
    201,
  );
});

// Adds money straight to a customer's stored credit (their overpayment
// balance), for when a customer who already has credit keeps topping up, or
// pays in advance. /debts/customer-payment can't do this: it only pays down
// OUTSTANDING debts and rejects a customer who owes nothing. Credit lives as
// a negative balance on a debt row, so a top-up deepens that same row the way
// an overpayment already does — and the next credit sale or "Mark Paid"
// picks it up automatically through getCustomerCreditSources().
debtsRouter.post("/debts/customer-credit", requireAuth, async (c) => {
  const body = await c.req.json<{
    shopId: string;
    customerName: string;
    customerPhone?: string;
    amount: number;
    recordedBy?: string;
    note?: string | null;
    requestId?: string;
  }>();
  const db = createDb(c.env.DB);
  const amount = money(Number(body.amount));
  if (!Number.isFinite(amount) || amount <= 0) {
    return c.json({ error: "Top-up amount must be greater than zero" }, 400);
  }
  const session = c.get("session");
  if (body.shopId !== session.shopId) throw new HTTPException(403, { message: "Forbidden" });

  // Idempotency: the client sends a requestId (reused as the payment id) so an
  // offline-queue replay or double tap can't add the same money twice.
  const requestId = typeof body.requestId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(body.requestId)
    ? body.requestId : null;
  if (requestId) {
    const prior = await db.select().from(debtPayments).where(eq(debtPayments.id, requestId)).get();
    if (prior) {
      const priorDebt = await db.select().from(debts).where(eq(debts.id, prior.debtId)).get();
      if (!priorDebt || priorDebt.shopId !== body.shopId) {
        return c.json({ error: "requestId already in use" }, 409);
      }
      return c.json({ duplicate: true, payment: prior, debt: priorDebt, creditBalance: creditBalance(priorDebt) }, 200);
    }
  }

  const customerName = normalizeCustomerName(body.customerName);
  const creditLookup = await resolveEffectiveCreditIdentities(
    c.env.DB,
    c.env.SESSIONS,
    body.shopId,
    customerName,
    body.customerPhone,
  );
  const creditSources = await getCustomerCreditSources(
    db,
    body.shopId,
    customerName,
    body.customerPhone,
    creditLookup.extraIdentities,
  );

  // Prefer the customer's existing credit row. With none, a customer who is
  // fully settled can still prepay: park it on their newest paid debt. A
  // customer who still owes money should pay that down instead, not hide cash
  // as credit next to an open balance.
  let target: (typeof creditSources)[number] | undefined = creditSources[creditSources.length - 1];
  if (!target) {
    const outstanding = await getCustomerOutstandingDebts(
      db,
      body.shopId,
      customerName,
      body.customerPhone,
      creditLookup.extraIdentities,
    );
    if (outstanding.length > 0) {
      return c.json({
        error: "This customer still owes money — record a payment against their debts instead of a credit top-up",
      }, 409);
    }
    const identities = [
      { customerName, customerPhone: body.customerPhone },
      ...creditLookup.extraIdentities,
    ];
    const rows = await db
      .select()
      .from(debts)
      .where(and(eq(debts.shopId, body.shopId), eq(debts.status, "paid")))
      .all();
    target = rows
      .filter((r) => matchesCustomerIdentities(r, identities))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (!target) return c.json({ error: "No debt record found for this customer" }, 404);
  }

  const now = new Date().toISOString();
  const paymentId = requestId ?? crypto.randomUUID();
  const note = body.note?.trim() || "Credit top-up";
  const recordedByVal = body.recordedBy ?? session.userName ?? null;
  const plantDelta = computePlantSettlementDelta([{ amount, note, recordedBy: recordedByVal }]);
  const isPlantLinkedCredit = parsePlantNoteFeePct(note, recordedByVal).isPlantLinked;

  // balance moves relative to its CURRENT value (not total - amount_paid):
  // spending credit only ever adjusts balance, so recomputing from
  // amount_paid here would hand back credit the customer already used.
  if (isPlantLinkedCredit) {
    const totalsState = await ensureFreshNurseryShopTotalsRow(c.env.DB, body.shopId);
    await c.env.DB.batch([
      c.env.DB
        .prepare("UPDATE debts SET amount_paid = amount_paid + ?, balance = balance - ? WHERE id = ?")
        .bind(amount, amount, target.id),
      c.env.DB
        .prepare(
          `INSERT INTO debt_payments (id, debt_id, amount, recorded_by, paid_at, payment_type, reversal_of_id, note)
           VALUES (?, ?, ?, ?, ?, 'payment', NULL, ?)`,
        )
        .bind(paymentId, target.id, amount, recordedByVal, now, note),
      c.env.DB
        .prepare(
          `INSERT INTO audit_log (id, shop_id, action, entity_type, entity_id, old_value_json, new_value_json, performed_by, created_at)
           VALUES (?, ?, 'debt_credit_topup', 'debt', ?, ?, ?, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          body.shopId,
          target.id,
          JSON.stringify({ balance: target.balance }),
          JSON.stringify({ amount, paymentId }),
          session.userName ?? "Owner",
          now,
        ),
      totalsState.ready
        ? buildAtomicDeltaNurseryTotalsStatement(c.env.DB, {
            shopId: body.shopId,
            deltaSettledNetCents: plantDelta.deltaSettledNetCents,
            deltaSettledGrossCents: plantDelta.deltaSettledGrossCents,
            deltaSettlementCount: plantDelta.deltaSettlementCount,
            now,
          })
        : buildSyncNurseryShopTotalsStatement(c.env.DB, body.shopId, now),
    ]);
  } else {
    await db.batch([
      db
        .update(debts)
        .set({
          amountPaid: sql`amount_paid + ${amount}`,
          balance: sql`balance - ${amount}`,
        })
        .where(eq(debts.id, target.id)),
      db.insert(debtPayments).values({
        id: paymentId,
        debtId: target.id,
        amount,
        recordedBy: recordedByVal,
        paidAt: now,
        paymentType: "payment",
        reversalOfId: null,
        note,
      }),
    ] as unknown as Parameters<typeof db.batch>[0]);

    await db.insert(auditLog).values({
      id: crypto.randomUUID(),
      shopId: body.shopId,
      action: "debt_credit_topup",
      entityType: "debt",
      entityId: target.id,
      oldValueJson: JSON.stringify({ balance: target.balance }),
      newValueJson: JSON.stringify({ amount, paymentId }),
      performedBy: session.userName ?? "Owner",
      createdAt: now,
    });
  }

  await kvDel(
    c.env.SESSIONS,
    CK.debts(body.shopId),
    CK.dashboard(body.shopId, now.slice(0, 10)),
    ...(isPlantLinkedCredit ? [CK.nurseryTotals(body.shopId)] : []),
  );

  const updated = await db.select().from(debts).where(eq(debts.id, target.id)).get();
  const payment = await db.select().from(debtPayments).where(eq(debtPayments.id, paymentId)).get();
  return c.json({ customerName, creditAdded: amount, creditBalance: creditBalance(updated!), debt: updated, payment }, 201);
});

// Corrections never delete financial history. Instead, an owner creates a
// linked reversal entry that restores the balance and leaves both events visible.
debtsRouter.post("/debts/:debtId/payments/:paymentId/reverse", requireAuth, requireOwner, async (c) => {
  const db = createDb(c.env.DB);
  const session = c.get("session");
  const debtId = c.req.param("debtId");
  const paymentId = c.req.param("paymentId");
  const body = await c.req.json<{ reason?: string }>().catch(() => ({} as { reason?: string }));

  const debt = await db.select().from(debts).where(eq(debts.id, debtId)).get();
  if (!debt) return c.json({ error: "Debt not found" }, 404);
  if (debt.shopId !== session.shopId) return c.json({ error: "Forbidden" }, 403);

  const original = await db.select().from(debtPayments)
    .where(and(eq(debtPayments.id, paymentId), eq(debtPayments.debtId, debtId)))
    .get();
  if (!original) return c.json({ error: "Payment not found" }, 404);
  if (original.paymentType === "reversal" || original.amount <= 0) {
    return c.json({ error: "Only an original payment can be reversed" }, 400);
  }
  if (original.paymentType === "credit_applied") {
    return c.json({
      error: "This credit was moved from another debt or sale and cannot be safely reversed from this screen.",
    }, 409);
  }
  const existingReversal = await db.select({ id: debtPayments.id })
    .from(debtPayments)
    .where(and(eq(debtPayments.debtId, debtId), eq(debtPayments.reversalOfId, paymentId)))
    .get();
  if (existingReversal) return c.json({ error: "This payment has already been reversed" }, 409);

  const currentBalance = Number(debt.balance || 0);
  const currentAmountPaid = Number(debt.amountPaid || 0);
  const restoredBalance = currentBalance + Number(original.amount);
  const restoredAmountPaid = Math.max(0, currentAmountPaid - Number(original.amount));
  const expectedBalanceAfterReversal = Number(debt.totalAmount || 0) - restoredAmountPaid;
  if (restoredBalance > expectedBalanceAfterReversal + 0.005) {
    return c.json({
      error: "This payment's customer credit has already been used. A ledger correction is needed before it can be safely reversed.",
    }, 409);
  }

  const now = new Date().toISOString();
  const reversalId = crypto.randomUUID();
  const reason = body.reason?.trim() || "Payment correction";

  const linkedPosting = await c.env.DB
    .prepare(
      "SELECT gross_cents AS grossCents FROM nursery_auto_postings WHERE shop_id = ? AND source_key = ? LIMIT 1",
    )
    .bind(debt.shopId, `credit-debt-pay:${original.id}`)
    .first<{ grossCents: number }>();

  let nurseryReverseAdj: Awaited<ReturnType<typeof buildDebitOwnerAdjustmentStatements>> | null = null;
  if (linkedPosting && linkedPosting.grossCents > 0) {
    const syncConfig = await getAuthoritativeNurserySyncConfig(c.env.DB, c.env.SESSIONS, debt.shopId);
    nurseryReverseAdj = await buildDebitOwnerAdjustmentStatements({
      d1: c.env.DB,
      db,
      shopId: debt.shopId,
      config: syncConfig,
      grossReductionCents: linkedPosting.grossCents,
      sourceKey: `reverse-credit-debt-pay:${original.id}`,
      label: `Reversed seedling credit payment (${debt.customerName})`,
      recordedBy: "Nursery Auto-Sync",
      now,
    });
    if (!nurseryReverseAdj.ok) {
      return c.json({ error: nurseryReverseAdj.error }, 409);
    }
  }

  const isActiveDebt = debt.status !== "cancelled";
  const isNurseryDebt = isActiveDebt && (await isNurseryCreditDebt(c.env.DB, debt.shopId, debt));
  const origPlantDelta =
    isActiveDebt && parsePlantNoteFeePct(original.note, original.recordedBy).isPlantLinked
      ? computePlantSettlementDelta([
          { amount: original.amount, note: original.note, recordedBy: original.recordedBy, sign: -1 },
        ])
      : { deltaSettledNetCents: 0, deltaSettledGrossCents: 0, deltaSettlementCount: 0 };

  let deltaPaidCreditDebtCents = 0;
  if (isNurseryDebt) {
    const beforeCap = Math.min(Math.max(0, Number(debt.totalAmount || 0)), Math.max(0, Number(debt.amountPaid || 0)));
    const afterCap = Math.min(
      Math.max(0, Number(debt.totalAmount || 0)),
      Math.max(0, Number(debt.amountPaid || 0) - Number(original.amount || 0)),
    );
    deltaPaidCreditDebtCents = Math.round((afterCap - beforeCap) * 100);
  }

  const adjNetDelta = nurseryReverseAdj && nurseryReverseAdj.ok ? nurseryReverseAdj.settledNetCents : 0;
  const adjGrossDelta = nurseryReverseAdj && nurseryReverseAdj.ok ? nurseryReverseAdj.settledGrossCents : 0;
  const deltaSettledNetCents = origPlantDelta.deltaSettledNetCents + adjNetDelta;
  const deltaSettledGrossCents = origPlantDelta.deltaSettledGrossCents + adjGrossDelta;
  const deltaSettlementCount = origPlantDelta.deltaSettlementCount;

  const touchesNurseryTotals =
    deltaPaidCreditDebtCents !== 0 ||
    deltaSettledNetCents !== 0 ||
    deltaSettledGrossCents !== 0 ||
    deltaSettlementCount !== 0;

  let totalsSyncStmt: D1PreparedStatement | null = null;
  if (touchesNurseryTotals) {
    const totalsState = await ensureFreshNurseryShopTotalsRow(c.env.DB, debt.shopId);
    totalsSyncStmt = totalsState.ready
      ? buildAtomicDeltaNurseryTotalsStatement(c.env.DB, {
          shopId: debt.shopId,
          deltaPaidCreditDebtCents,
          deltaSettledNetCents,
          deltaSettledGrossCents,
          deltaSettlementCount,
          now,
        })
      : buildSyncNurseryShopTotalsStatement(c.env.DB, debt.shopId, now);
  }

  // Atomically apply the reversal, balance restoration, audit entry, any
  // nursery owner credit pullback, and materialized totals delta together.
  const reversalStatements: D1PreparedStatement[] = [
    c.env.DB
      .prepare(
        `INSERT INTO debt_payments (id, debt_id, amount, recorded_by, paid_at, payment_type, reversal_of_id, note)
         VALUES (?, ?, ?, ?, ?, 'reversal', ?, ?)`,
      )
      .bind(
        reversalId,
        debtId,
        -original.amount,
        session.userName ?? "Owner",
        now,
        original.id,
        reason,
      ),
    c.env.DB
      .prepare(
        `UPDATE debts
         SET amount_paid = MAX(0, amount_paid - ?1),
             balance = balance + ?1,
             status = CASE
               WHEN balance + ?1 <= 0.005 THEN 'paid'
               WHEN MAX(0, amount_paid - ?1) = 0 THEN 'unpaid'
               ELSE 'partial'
             END,
             paid_at = CASE
               WHEN balance + ?1 <= 0.005 THEN paid_at
               ELSE NULL
             END
         WHERE id = ?2`,
      )
      .bind(original.amount, debtId),
    c.env.DB
      .prepare(
        `INSERT INTO audit_log (id, shop_id, action, entity_type, entity_id, old_value_json, new_value_json, performed_by, created_at)
         VALUES (?, ?, 'debt_payment_reversed', 'debt_payment', ?, ?, ?, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        debt.shopId,
        original.id,
        JSON.stringify({ amount: original.amount, debtId }),
        JSON.stringify({ reversalId, reason }),
        session.userName ?? "Owner",
        now,
      ),
    ...(nurseryReverseAdj && nurseryReverseAdj.ok ? nurseryReverseAdj.statements : []),
    ...(totalsSyncStmt ? [totalsSyncStmt] : []),
  ];

  await c.env.DB.batch(reversalStatements);

  const today = now.slice(0, 10);
  await kvDel(
    c.env.SESSIONS,
    CK.debts(debt.shopId),
    CK.dashboard(debt.shopId, today),
    ...(touchesNurseryTotals ? [CK.nurseryTotals(debt.shopId)] : []),
  );
  const reversal = await db.select().from(debtPayments).where(eq(debtPayments.id, reversalId)).get();
  return c.json(reversal!, 201);
});

debtsRouter.delete("/debts/:debtId", requireAuth, requireOwner, async (c) => {
  const db = createDb(c.env.DB);
  const session = c.get("session");
  const debtId = c.req.param("debtId");

  const debt = await db.select().from(debts).where(eq(debts.id, debtId)).get();
  if (!debt) return c.json({ error: "Not found" }, 404);
  if (debt.shopId !== session.shopId) return c.json({ error: "Forbidden" }, 403);
  const paymentRows = await db
    .select({ id: debtPayments.id })
    .from(debtPayments)
    .where(eq(debtPayments.debtId, debtId))
    .all();
  if (debt.saleId || paymentRows.length > 0 || debt.amountPaid > 0) {
    return c.json({
      error: "This financial record cannot be deleted. Void the linked sale or reverse its payments instead.",
    }, 409);
  }

  // Deletion is already blocked above when saleId, payments, or amountPaid > 0 exist,
  // so deleting an unpaid unlinked debt leaves collected/settled totals untouched.
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM notifications WHERE debt_id = ?").bind(debtId),
    c.env.DB.prepare("DELETE FROM debts WHERE id = ? AND shop_id = ?").bind(debtId, debt.shopId),
  ]);

  const today = new Date().toISOString().slice(0, 10);
  // Also bust the sales list cache for the day the linked sale occurred
  const saleDate = debt.createdAt?.slice(0, 10) ?? today;
  await kvDel(
    c.env.SESSIONS,
    CK.debts(debt.shopId),
    CK.dashboard(debt.shopId, today),
    `c:sales:${debt.shopId}:${saleDate}:100`,
    `c:sales:${debt.shopId}:${saleDate}:50`,
  );

  return c.json({ ok: true });
});

export default debtsRouter;
