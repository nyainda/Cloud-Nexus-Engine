import { Hono } from "hono";
import { eq, and, gte, lte, sql, inArray } from "drizzle-orm";
import type { AppEnv } from "../types";
import { createDb } from "../lib/db";
import { requireAuth } from "../middleware/auth";
import { sales, saleItems, products, debts, debtPayments, inventoryMovements, notifications, saleReturns, auditLog } from "@workspace/db/schema";
import { kvDel, CK } from "../lib/cache";
import { normalizeCustomerName } from "../lib/normalize";
import { allocateCredit, getCustomerCreditSources } from "../lib/debt-credit";
import {
  buildAtomicDeltaNurseryTotalsStatement,
  computePlantSettlementDelta,
  ensureFreshNurseryShopTotalsRow,
  isNurseryCreditDebt,
  resolveEffectiveCreditIdentities,
} from "../lib/nursery-sync";
import { chunk } from "../lib/chunk";

const salesRouter = new Hono<AppEnv>();

function money(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

salesRouter.get("/sales", requireAuth, async (c) => {
  const db = createDb(c.env.DB);
  const requestedShopId = c.req.query("shopId");
  const shopId = c.get("session").shopId;
  if (requestedShopId && requestedShopId !== shopId) {
    return c.json({ error: "Forbidden" }, 403);
  }
  const date = c.req.query("date") ?? new Date().toISOString().slice(0, 10);
  const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50));
  const offset = Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0);
  const includeVoided = c.req.query("includeVoided") === "true";

  const startOfDay = `${date}T00:00:00.000Z`;
  const endOfDay = `${date}T23:59:59.999Z`;

  const rows = await db
    .select()
    .from(sales)
    .where(
      and(
        shopId ? eq(sales.shopId, shopId) : undefined,
        includeVoided ? undefined : eq(sales.isDeleted, false),
        gte(sales.createdAt, startOfDay),
        lte(sales.createdAt, endOfDay),
      ),
    )
    .limit(limit)
    .offset(offset)
    .orderBy(sql`created_at DESC`)
    .all();

  // Batch-fetch all sale items for this page in one query — embed in each sale
  let result: any[] = rows;
  if (rows.length > 0) {
    const saleIds = rows.map(r => r.id);
    const saleIdChunks = chunk(saleIds);

    const [itemChunks, debtChunks] = await Promise.all([
      Promise.all(
        saleIdChunks.map(ids =>
          db
            .select({
              saleId: saleItems.saleId,
              productId: saleItems.productId,
              productName: saleItems.productName,
              qty: saleItems.qty,
              unitPrice: saleItems.unitPrice,
              unitCost: saleItems.unitCost,
              totalPrice: saleItems.totalPrice,
              totalProfit: saleItems.totalProfit,
            })
            .from(saleItems)
            .where(inArray(saleItems.saleId, ids))
            .all(),
        ),
      ),
      Promise.all(
        saleIdChunks.map(ids =>
          db
            .select({
              saleId: debts.saleId,
              customerName: debts.customerName,
              customerPhone: debts.customerPhone,
            })
            .from(debts)
            .where(inArray(debts.saleId, ids))
            .all(),
        ),
      ),
    ]);

    const allItems = itemChunks.flat();
    const linkedDebts = debtChunks.flat();

    const itemsBySaleId: Record<string, any[]> = {};
    for (const item of allItems) {
      if (!item.saleId) continue;
      if (!itemsBySaleId[item.saleId]) itemsBySaleId[item.saleId] = [];
      itemsBySaleId[item.saleId]!.push(item);
    }
    const debtBySaleId: Record<string, {
      customerName: string;
      customerPhone: string;
    }> = {};
    for (const debt of linkedDebts) {
      if (!debt.saleId) continue;
      debtBySaleId[debt.saleId] = {
        customerName: debt.customerName,
        customerPhone: debt.customerPhone,
      };
    }
    result = rows.map(r => ({
      ...r,
      items: itemsBySaleId[r.id] ?? [],
      ...(debtBySaleId[r.id]
        ? {
            debtCustomerName: debtBySaleId[r.id]!.customerName,
            debtCustomerPhone: debtBySaleId[r.id]!.customerPhone,
          }
        : {}),
    }));
  }

  return c.json(result);
});

salesRouter.post("/sales", requireAuth, async (c) => {
  const body = await c.req.json<{
    shopId: string;
    saleType: "cash" | "debt";
    paymentMethod?: "cash" | "bank";
    servedBy?: string;
    discount?: number;
    discountOverrideBy?: string;
    items: Array<{
      productId: string;
      qty: number;
      unitPrice: number;
      discount?: number;
    }>;
    debtCustomerName?: string;
    debtCustomerPhone?: string;
  }>();

  if (body.saleType !== "cash" && body.saleType !== "debt") {
    return c.json({ error: "saleType must be cash or debt" }, 400);
  }
  if (body.paymentMethod !== undefined && body.paymentMethod !== "cash" && body.paymentMethod !== "bank") {
    return c.json({ error: "paymentMethod must be cash or bank" }, 400);
  }

  // A debt sale without a customer cannot be reconciled later: it would appear
  // in sales history but never be discoverable in the debt ledger or CRM.
  // Reject it before writing the sale so those two records cannot drift apart.
  const debtCustomerName = body.debtCustomerName?.trim()
    ? normalizeCustomerName(body.debtCustomerName)
    : undefined;
  if (body.saleType === "debt" && !debtCustomerName) {
    return c.json({ error: "Customer name is required for debt sales" }, 400);
  }

  const db = createDb(c.env.DB);
  const now = new Date().toISOString();
  const saleId = crypto.randomUUID();

  let totalAmount = 0;
  let totalCost = 0;
  let totalProfit = 0;
  const lineItems: Array<{
    id: string;
    saleId: string;
    productId: string | null;
    productName: string;
    qty: number;
    unitPrice: number;
    unitCost: number | null;
    unitProfit: number | null;
    totalPrice: number;
    totalProfit: number | null;
  }> = [];

  const session = c.get("session");
  if (!body.shopId || body.shopId !== session.shopId) {
    return c.json({ error: "Forbidden: shop does not match the authenticated session" }, 403);
  }
  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 200) {
    return c.json({ error: "A sale must contain between 1 and 200 items" }, 400);
  }
  for (const item of body.items) {
    if (
      !item?.productId ||
      !Number.isFinite(item.qty) ||
      item.qty <= 0 ||
      !Number.isFinite(item.unitPrice) ||
      item.unitPrice < 0
    ) {
      return c.json({ error: "Each item requires a product, positive quantity, and non-negative unit price" }, 400);
    }
  }
  const discountInput = body.discount ?? 0;
  if (!Number.isFinite(discountInput) || discountInput < 0) {
    return c.json({ error: "Discount must be a non-negative number" }, 400);
  }

  // One indexed query for the distinct products in the basket, scoped to the
  // authenticated shop. This avoids one D1 round trip per line item and stops
  // cross-shop or inactive products being sold through a forged request.
  const productIds = Array.from(new Set(body.items.map((item) => item.productId)));
  // D1 supports at most 100 bound parameters per statement. Chunk IDs
  // so large baskets remain valid while keeping the queries parallel.
  const productsInShop = (await Promise.all(
    chunk(productIds).map((ids) =>
      db
        .select()
        .from(products)
        .where(and(
          inArray(products.id, ids),
          eq(products.shopId, body.shopId),
          eq(products.isActive, true),
        ))
        .all(),
    ),
  )).flat();
  const productMap = new Map<string, typeof products.$inferSelect>(
    productsInShop.map((product) => [product.id, product] as const),
  );
  if (productMap.size !== productIds.length) {
    return c.json({ error: "One or more products are unavailable in this shop" }, 400);
  }

  for (const item of body.items) {
    const product = productMap.get(item.productId)!;
    if (!product.allowDecimals && !Number.isInteger(item.qty)) {
      return c.json({ error: `${product.canonicalName} must be sold in whole units` }, 400);
    }
    const lineTotal = item.unitPrice * item.qty;
    const unitCost = product.purchasePrice ?? null;
    const unitProfit = unitCost !== null ? item.unitPrice - unitCost : null;
    const lineProfit = unitProfit !== null ? unitProfit * item.qty : null;

    totalAmount += lineTotal;
    if (unitCost !== null) totalCost += unitCost * item.qty;
    if (lineProfit !== null) totalProfit += lineProfit;

    lineItems.push({
      id: crypto.randomUUID(),
      saleId,
      productId: item.productId,
      productName: product.canonicalName,
      qty: item.qty,
      unitPrice: item.unitPrice,
      unitCost,
      unitProfit,
      totalPrice: lineTotal,
      totalProfit: lineProfit,
    });
  }

  const discount = discountInput;
  totalAmount = Math.max(0, totalAmount - discount);

  const debtPhoneClean = body.debtCustomerPhone?.trim() || undefined;
  const creditLookup = debtCustomerName
    ? await resolveEffectiveCreditIdentities(
        c.env.DB,
        c.env.SESSIONS,
        body.shopId,
        debtCustomerName,
        debtPhoneClean,
      )
    : null;
  const creditSources = debtCustomerName
    ? await getCustomerCreditSources(
        db,
        body.shopId,
        debtCustomerName,
        debtPhoneClean,
        creditLookup?.extraIdentities ?? [],
      )
    : [];
  const creditAllocations = allocateCredit(creditSources, totalAmount);
  const creditApplied = money(creditAllocations.reduce((sum, allocation) => sum + allocation.amount, 0));
  const newDebtBalance = money(totalAmount - creditApplied);
  const newDebtStatus = newDebtBalance <= 0.005
    ? "paid"
    : creditApplied > 0
    ? "partial"
    : "unpaid";
  const debtPaymentId = creditApplied > 0 ? crypto.randomUUID() : null;

  const saleValues = {
    id: saleId,
    shopId: body.shopId,
    totalAmount,
    totalCost: totalCost > 0 ? totalCost : null,
    totalProfit: totalProfit > 0 ? totalProfit : null,
    discount,
    saleType: body.saleType,
    paymentMethod: body.saleType === "debt" ? "cash" : (body.paymentMethod ?? "cash"),
    servedBy: body.servedBy ?? null,
    syncStatus: "synced",
    isDeleted: false,
    createdAt: now,
  } as const;

  // Keep the sale and its debt ledger entry atomic. Previously the sale was
  // inserted first and the debt row was inserted much later, after sale items,
  // stock movements, and notifications. Any failure in that path left a valid
  // debt sale in Sale History with no customer/debt record behind it.
  const debtId = body.saleType === "debt" ? crypto.randomUUID() : null;
  const debtItemsJson =
    debtId && debtCustomerName
      ? JSON.stringify(
          lineItems.map((i) => ({
            productName: i.productName,
            qty: i.qty,
            unitPrice: i.unitPrice,
            totalPrice: i.totalPrice,
          })),
        )
      : null;
  await db.batch([
    db.insert(sales).values(saleValues),
    ...(debtId && debtCustomerName
      ? [
          db.insert(debts).values({
            id: debtId,
            shopId: body.shopId,
            saleId,
            customerName: debtCustomerName,
            customerPhone: body.debtCustomerPhone?.trim() ?? "",
            totalAmount,
            amountPaid: creditApplied,
            balance: newDebtBalance,
            status: newDebtStatus,
            notes: null,
            itemsJson: debtItemsJson,
            paidAt: newDebtStatus === "paid" ? now : null,
            createdAt: now,
          }),
        ]
      : []),
    ...creditAllocations.map(({ source, amount }) =>
      db.update(debts).set({
        balance: money(Number(source.balance) + amount),
      }).where(eq(debts.id, source.id)),
    ),
    ...(debtPaymentId
      ? [
          db.insert(debtPayments).values({
            id: debtPaymentId,
            debtId: debtId!,
            amount: creditApplied,
            recordedBy: body.servedBy ?? null,
            paidAt: now,
            paymentType: "credit_applied",
            reversalOfId: null,
            note: "Applied from customer overpayment credit",
          }),
        ]
      : []),
  ]);

  // D1 limits bound variables per statement. Keep each multi-row insert
  // comfortably below that limit while avoiding one awaited INSERT per line.
  for (const itemChunk of chunk(lineItems, 8)) {
    await db.insert(saleItems).values(itemChunk);
  }

  for (const item of body.items) {
    const product = productMap.get(item.productId);
    if (product) {
      const beforeQty = product.stockQty;
      const afterQty = Math.max(0, beforeQty - item.qty);
      // Atomic decrement — MAX(0, ...) prevents going below zero even under concurrency.
      // Never write a pre-calculated absolute value; always apply the delta atomically.
      await db
        .update(products)
        .set({
          stockQty: sql`MAX(0, ${products.stockQty} - ${item.qty})`,
          lastSoldAt: now,
          updatedAt: now,
        })
        .where(eq(products.id, item.productId));

      await db.insert(inventoryMovements).values({
        id: crypto.randomUUID(),
        productId: item.productId,
        productName: product.canonicalName,
        movementType: "sale",
        qtyChange: -item.qty,
        beforeQty,
        afterQty,
        source: "sale",
        referenceId: saleId,
        createdBy: body.servedBy ?? null,
        createdAt: now,
      });

      if (afterQty <= product.alertQty) {
        // Keep one unread low-stock alert per product. Without this guard,
        // every sale below the threshold creates another identical unread
        // row and steadily inflates D1 writes/storage.
        await c.env.DB.prepare(`
          INSERT INTO notifications
            (id, shop_id, type, title, message, product_id, debt_id, is_read, created_at)
          SELECT ?, ?, 'low_stock', ?, ?, ?, NULL, 0, ?
          WHERE NOT EXISTS (
            SELECT 1
            FROM notifications
            WHERE product_id = ? AND type = 'low_stock' AND is_read = 0
          )
        `).bind(
          crypto.randomUUID(),
          body.shopId,
          "Low Stock Alert",
          `${product.canonicalName} is running low (${afterQty} remaining)`,
          product.id,
          now,
          product.id,
        ).run();
      }
    }
  }

  // Bust products + today's dashboard cache
  const today = new Date().toISOString().slice(0, 10);
  await kvDel(
    c.env.SESSIONS,
    CK.products(body.shopId),
    CK.debts(body.shopId),
    CK.dashboard(body.shopId, today),
  );

  const sale = await db.select().from(sales).where(eq(sales.id, saleId)).get();
  return c.json(sale!, 201);
});

salesRouter.get("/sales/:saleId", requireAuth, async (c) => {
  const db = createDb(c.env.DB);
  const saleId = c.req.param("saleId");
  const shopId = c.get("session").shopId;
  const sale = await db.select().from(sales)
    .where(and(eq(sales.id, saleId), eq(sales.shopId, shopId)))
    .get();
  if (!sale) return c.json({ error: "Not found" }, 404);
  const items = await db.select().from(saleItems).where(eq(saleItems.saleId, saleId)).all();
  return c.json({ ...sale, items });
});

salesRouter.delete("/sales/:saleId", requireAuth, async (c) => {
  const body = await c.req.json<{
    reason?: string;
    performedBy?: string;
  }>().catch(() => ({})) as { reason?: string; performedBy?: string };
  const db = createDb(c.env.DB);
  const saleId = c.req.param("saleId");
  const shopId = c.get("session").shopId;
  const sale = await db.select().from(sales)
    .where(and(eq(sales.id, saleId), eq(sales.shopId, shopId)))
    .get();
  if (!sale) return c.json({ error: "Not found" }, 404);
  if (sale.isDeleted) return c.json({ error: "Sale already voided" }, 409);
  const now = new Date().toISOString();

  await db
    .update(sales)
    .set({
      isDeleted: true,
      deletedAt: now,
      deleteReason: body.reason ?? null,
      deletedBy: body.performedBy ?? null,
    })
    .where(eq(sales.id, saleId));

  const items = await db.select().from(saleItems).where(eq(saleItems.saleId, saleId)).all();
  for (const item of items) {
    if (!item.productId) continue;
    const product = await db.select().from(products).where(eq(products.id, item.productId)).get();
    if (product) {
      const beforeQty = product.stockQty;
      const afterQty = beforeQty + item.qty;
      // Atomic increment — prevents overwrite race on concurrent voids
      await db.update(products).set({ stockQty: sql`stock_qty + ${item.qty}`, updatedAt: now }).where(eq(products.id, item.productId));
      await db.insert(inventoryMovements).values({
        id: crypto.randomUUID(),
        productId: item.productId,
        productName: product.canonicalName,
        movementType: "sale_reversal",
        qtyChange: item.qty,
        beforeQty,
        afterQty,
        source: "void",
        referenceId: saleId,
        createdBy: body.performedBy ?? null,
        createdAt: now,
      });
    }
  }

  let touchedNurseryTotals = false;
  if (sale.saleType === "debt") {
    const linkedDebt = await db.select().from(debts).where(eq(debts.saleId, saleId)).get();
    if (linkedDebt) {
      const wasCancelled = linkedDebt.status === "cancelled";
      const [isNursery, plantPayments] = await Promise.all([
        wasCancelled ? Promise.resolve(false) : isNurseryCreditDebt(c.env.DB, sale.shopId, linkedDebt),
        wasCancelled
          ? Promise.resolve({ results: [] as Array<{ amount: number; recordedBy: string | null; note: string | null }> })
          : c.env.DB
              .prepare(
                `SELECT dp.amount, dp.recorded_by AS recordedBy, dp.note
                 FROM debt_payments dp
                 WHERE dp.debt_id = ?
                   AND dp.payment_type != 'reversal'
                   AND ABS(dp.amount) >= 0.005
                   AND (
                     (dp.amount > 0 AND (
                       INSTR(LOWER(COALESCE(dp.note, '')), '[plant-settle:') > 0
                       OR (TRIM(COALESCE(dp.recorded_by, '')) = 'Nursery' AND INSTR(LOWER(COALESCE(dp.note, '')), 'nursery supplier') > 0)
                     ))
                     OR INSTR(LOWER(COALESCE(dp.note, '')), '[plant-settle-adj:') > 0
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM debt_payments rev
                     WHERE rev.debt_id = dp.debt_id
                       AND rev.payment_type = 'reversal'
                       AND rev.reversal_of_id = dp.id
                   )`,
              )
              .bind(linkedDebt.id)
              .all<{ amount: number; recordedBy: string | null; note: string | null }>(),
      ]);

      const deltaPaidCreditDebtCents = isNursery
        ? -Math.round(
            Math.min(
              Math.max(0, Number(linkedDebt.totalAmount || 0)),
              Math.max(0, Number(linkedDebt.amountPaid || 0)),
            ) * 100,
          )
        : 0;
      const settledDelta = computePlantSettlementDelta(
        (plantPayments.results ?? []).map((p) => ({
          amount: p.amount,
          recordedBy: p.recordedBy,
          note: p.note,
          sign: -1 as const,
        })),
      );
      const hasNurseryDelta =
        deltaPaidCreditDebtCents !== 0 ||
        settledDelta.deltaSettledNetCents !== 0 ||
        settledDelta.deltaSettledGrossCents !== 0 ||
        settledDelta.deltaSettlementCount !== 0;

      const cancelNote = `${linkedDebt.notes ? `${linkedDebt.notes} · ` : ""}Sale voided${body.reason ? `: ${body.reason}` : ""}`;
      const cancelDebtStmt = c.env.DB
        .prepare(
          `UPDATE debts
           SET status = 'cancelled', balance = 0, paid_at = ?, notes = ?
           WHERE sale_id = ?`,
        )
        .bind(now, cancelNote, saleId);

      // Keep the debt and its payment history for audit purposes, but remove
      // the voided sale from outstanding customer balances and atomically adjust nursery_shop_totals.
      if (hasNurseryDelta) {
        const totalsState = await ensureFreshNurseryShopTotalsRow(c.env.DB, sale.shopId);
        touchedNurseryTotals = true;
        if (totalsState.ready) {
          await c.env.DB.batch([
            cancelDebtStmt,
            buildAtomicDeltaNurseryTotalsStatement(c.env.DB, {
              shopId: sale.shopId,
              deltaPaidCreditDebtCents,
              deltaSettledNetCents: settledDelta.deltaSettledNetCents,
              deltaSettledGrossCents: settledDelta.deltaSettledGrossCents,
              deltaSettlementCount: settledDelta.deltaSettlementCount,
              now,
            }),
          ]);
        } else {
          await cancelDebtStmt.run();
        }
      } else {
        await cancelDebtStmt.run();
      }
    }
  }

  await db.insert(auditLog).values({
    id: crypto.randomUUID(),
    shopId: sale.shopId,
    action: "sale_voided",
    entityType: "sale",
    entityId: saleId,
    performedBy: body.performedBy ?? "unknown",
    newValueJson: JSON.stringify({ reason: body.reason ?? null, totalAmount: sale.totalAmount, saleType: sale.saleType }),
    createdAt: now,
  });

  const today = new Date().toISOString().slice(0, 10);
  await kvDel(
    c.env.SESSIONS,
    CK.products(sale.shopId),
    CK.dashboard(sale.shopId, today),
    CK.debts(sale.shopId),
    ...(touchedNurseryTotals ? [CK.nurseryTotals(sale.shopId)] : []),
  );
  return c.body(null, 204);
});

// ─── POST /returns  (standalone — no original sale required) ─────────────────
salesRouter.post("/returns", requireAuth, async (c) => {
  const db = createDb(c.env.DB);
  const body = await c.req.json<{
    shopId: string;
    productId: string;
    productName: string;
    qty: number;
    unitPrice?: number;
    reason?: string;
    processedBy?: string;
  }>();

  const sessionShopId = c.get("session").shopId;
  if (!body.shopId || body.shopId !== sessionShopId) {
    return c.json({ error: "Forbidden: shop does not match the authenticated session" }, 403);
  }
  if (
    !body.productId ||
    !Number.isFinite(body.qty) ||
    body.qty <= 0 ||
    (body.unitPrice !== undefined && (!Number.isFinite(body.unitPrice) || body.unitPrice < 0))
  ) {
    return c.json({ error: "productId, positive quantity, and non-negative unit price are required" }, 400);
  }

  const now = new Date().toISOString();
  const returnId = crypto.randomUUID();

  const product = await db.select().from(products).where(
    and(
      eq(products.id, body.productId),
      eq(products.shopId, sessionShopId),
    ),
  ).get();
  if (!product) return c.json({ error: "Product not found" }, 404);
  if (!product.allowDecimals && !Number.isInteger(body.qty)) {
    return c.json({ error: `${product.canonicalName} must be returned in whole units` }, 400);
  }

  const beforeQty = product.stockQty;
  const afterQty = beforeQty + body.qty;
  const unitPrice = body.unitPrice ?? product.sellingPrice ?? 0;
  const refundAmount = body.qty * unitPrice;

  // Atomic increment — prevents overwrite race on concurrent restocks
  await db.update(products)
    .set({ stockQty: sql`stock_qty + ${body.qty}`, updatedAt: now })
    .where(eq(products.id, body.productId));

  await db.insert(inventoryMovements).values({
    id: crypto.randomUUID(),
    productId: body.productId,
    productName: product.canonicalName,
    movementType: "return",
    qtyChange: body.qty,
    beforeQty,
    afterQty,
    source: "standalone_return",
    referenceId: returnId,
    createdBy: body.processedBy ?? null,
    createdAt: now,
  });

  // SQLite does not enforce FK by default — "standalone" is a valid TEXT value
  await db.insert(saleReturns).values({
    id: returnId,
    shopId: body.shopId,
    saleId: "standalone",
    itemsJson: JSON.stringify([{
      productId: body.productId,
      productName: product.canonicalName,
      qty: body.qty,
      unitPrice,
      refundAmount,
    }]),
    totalRefund: refundAmount,
    reason: body.reason ?? null,
    processedBy: body.processedBy ?? null,
    createdAt: now,
  });

  await db.insert(auditLog).values({
    id: crypto.randomUUID(),
    shopId: body.shopId,
    action: "standalone_return",
    entityType: "sale_return",
    entityId: returnId,
    oldValueJson: null,
    newValueJson: JSON.stringify({
      productId: body.productId,
      productName: product.canonicalName,
      qty: body.qty,
      refundAmount,
      reason: body.reason,
    }),
    performedBy: body.processedBy ?? null,
    createdAt: now,
  });

  const today = new Date().toISOString().slice(0, 10);
  await kvDel(
    c.env.SESSIONS,
    CK.products(body.shopId),
    CK.dashboard(body.shopId, today),
    `c:sales:${body.shopId}:${today}:100`,
    `c:sales:${body.shopId}:${today}:50`,
  );

  return c.json({ id: returnId, totalRefund: refundAmount, beforeQty, afterQty, productName: product.canonicalName }, 201);
});

// ─── GET /sales/:saleId/returns ──────────────────────────────────────────────
salesRouter.get("/sales/:saleId/returns", requireAuth, async (c) => {
  const db = createDb(c.env.DB);
  const saleId = c.req.param("saleId");
  const shopId = c.get("session").shopId;
  const sale = await db.select({ id: sales.id }).from(sales)
    .where(and(eq(sales.id, saleId), eq(sales.shopId, shopId)))
    .get();
  if (!sale) return c.json({ error: "Not found" }, 404);

  const rows = await db
    .select()
    .from(saleReturns)
    .where(and(eq(saleReturns.saleId, saleId), eq(saleReturns.shopId, shopId)))
    .all();
  return c.json(rows);
});

// ─── POST /sales/:saleId/returns ─────────────────────────────────────────────
// ─── List all returns for a shop on a date ───────────────────────────────────
salesRouter.get("/returns", requireAuth, async (c) => {
  const db = createDb(c.env.DB);
  const requestedShopId = c.req.query("shopId");
  const shopId = c.get("session").shopId;
  if (requestedShopId && requestedShopId !== shopId) {
    return c.json({ error: "Forbidden" }, 403);
  }
  const date = c.req.query("date") ?? new Date().toISOString().slice(0, 10);

  const startOfDay = `${date}T00:00:00.000Z`;
  const endOfDay   = `${date}T23:59:59.999Z`;

  const rows = await db
    .select()
    .from(saleReturns)
    .where(
      and(
        eq(saleReturns.shopId, shopId),
        gte(saleReturns.createdAt, startOfDay),
        lte(saleReturns.createdAt, endOfDay),
      )
    )
    .orderBy(sql`${saleReturns.createdAt} DESC`)
    .all();

  return c.json(rows);
});

salesRouter.post("/sales/:saleId/returns", requireAuth, async (c) => {
  const db = createDb(c.env.DB);
  const saleId = c.req.param("saleId");

  const body = await c.req.json<{
    shopId: string;
    reason?: string;
    processedBy?: string;
    items: Array<{
      productId?: string | null;
      productName: string;
      qty: number;
      unitPrice: number;
      refundAmount: number;
    }>;
  }>();

  const shopId = c.get("session").shopId;
  if (!body.shopId || body.shopId !== shopId) {
    return c.json({ error: "Forbidden: shop does not match the authenticated session" }, 403);
  }
  const sale = await db.select().from(sales)
    .where(and(eq(sales.id, saleId), eq(sales.shopId, shopId)))
    .get();
  if (!sale) return c.json({ error: "Sale not found" }, 404);
  if (sale.isDeleted) return c.json({ error: "Cannot return items from a voided sale" }, 400);
  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 200) {
    return c.json({ error: "A return must contain between 1 and 200 items" }, 400);
  }
  for (const item of body.items) {
    if (
      !Number.isFinite(item?.qty) ||
      item.qty <= 0 ||
      !Number.isFinite(item?.unitPrice) ||
      item.unitPrice < 0 ||
      !Number.isFinite(item?.refundAmount) ||
      item.refundAmount < 0
    ) {
      return c.json({ error: "Each return item requires a positive quantity and non-negative price/refund" }, 400);
    }
  }

  // ── Guard: compute already-returned qty per product for this sale ────────────
  const existingReturnRows = await db
    .select()
    .from(saleReturns)
    .where(eq(saleReturns.saleId, saleId))
    .all();

  const alreadyReturned: Record<string, number> = {};
  for (const r of existingReturnRows) {
    const ritems: any[] = (() => { try { return JSON.parse(r.itemsJson ?? "[]"); } catch { return []; } })();
    for (const ri of ritems) {
      if (ri.productId) alreadyReturned[ri.productId] = (alreadyReturned[ri.productId] ?? 0) + (ri.qty ?? 0);
    }
  }

  // ── Fetch original sold quantities ───────────────────────────────────────────
  const soldRows = await db.select().from(saleItems).where(eq(saleItems.saleId, saleId)).all();
  const soldQty: Record<string, number> = {};
  const maxSoldUnitPrice: Record<string, number> = {};
  for (const si of soldRows) {
    if (si.productId) {
      soldQty[si.productId] = (soldQty[si.productId] ?? 0) + si.qty;
      maxSoldUnitPrice[si.productId] = Math.max(maxSoldUnitPrice[si.productId] ?? 0, si.unitPrice);
    }
  }

  // Aggregate duplicate product lines before checking the returnable quantity.
  // Otherwise two individually-valid lines could together return more than sold.
  const requestedQtyByProduct: Record<string, number> = {};
  for (const item of body.items) {
    if (!item.productId) continue;
    requestedQtyByProduct[item.productId] = (requestedQtyByProduct[item.productId] ?? 0) + item.qty;
    if (item.unitPrice > (maxSoldUnitPrice[item.productId] ?? -1)) {
      return c.json({ error: `Return price for "${item.productName}" cannot exceed its recorded sale price` }, 400);
    }
    if (item.refundAmount > item.qty * item.unitPrice) {
      return c.json({ error: `Refund for "${item.productName}" cannot exceed quantity multiplied by unit price` }, 400);
    }
  }

  // ── Validate each return item ────────────────────────────────────────────────
  for (const [productId, requestedQty] of Object.entries(requestedQtyByProduct)) {
    const originalQty = soldQty[productId] ?? 0;
    const prevReturned = alreadyReturned[productId] ?? 0;
    const maxReturnable = originalQty - prevReturned;
    if (requestedQty > maxReturnable) {
      const productName = body.items.find((item) => item.productId === productId)?.productName ?? "product";
      return c.json({
        error: `Cannot return ${requestedQty}× "${productName}" — only ${maxReturnable} can be returned (${prevReturned} already returned of ${originalQty} sold)`,
      }, 400);
    }
  }

  const now = new Date().toISOString();
  const returnId = crypto.randomUUID();

  const totalRefund = money(body.items.reduce((sum, it) => sum + it.refundAmount, 0));
  if (!Number.isFinite(totalRefund) || totalRefund > sale.totalAmount) {
    return c.json({ error: "Total refund cannot exceed the remaining sale amount" }, 400);
  }

  // Restore stock for each returned product
  for (const item of body.items) {
    if (!item.productId) continue;
    const product = await db
      .select()
      .from(products)
      .where(and(eq(products.id, item.productId), eq(products.shopId, shopId)))
      .get();
    if (!product) continue;

    const beforeQty = product.stockQty;
    const afterQty = beforeQty + item.qty;

    // Atomic increment — prevents overwrite race on concurrent sale returns
    await db
      .update(products)
      .set({ stockQty: sql`stock_qty + ${item.qty}`, updatedAt: now })
      .where(eq(products.id, item.productId));

    await db.insert(inventoryMovements).values({
      id: crypto.randomUUID(),
      productId: item.productId,
      productName: product.canonicalName,
      movementType: "return",
      qtyChange: item.qty,
      beforeQty,
      afterQty,
      source: "sale_return",
      referenceId: returnId,
      createdBy: body.processedBy ?? null,
      createdAt: now,
    });
  }

  // Persist the return record
  await db.insert(saleReturns).values({
    id: returnId,
    shopId: body.shopId,
    saleId,
    itemsJson: JSON.stringify(body.items),
    totalRefund,
    reason: body.reason ?? null,
    processedBy: body.processedBy ?? null,
    createdAt: now,
  });

  // Audit trail
  await db.insert(auditLog).values({
    id: crypto.randomUUID(),
    shopId: body.shopId,
    action: "sale_return",
    entityType: "sale_return",
    entityId: returnId,
    oldValueJson: null,
    newValueJson: JSON.stringify({ saleId, totalRefund, items: body.items, reason: body.reason }),
    performedBy: body.processedBy ?? null,
    createdAt: now,
  });

  // ── Update sale totals to reflect the return ────────────────────────────────
  const newTotal = Math.max(0, (sale.totalAmount ?? 0) - totalRefund);
  // Estimate profit reduction: refund * (totalProfit / totalAmount) if ratio available
  const profitRatio = (sale.totalAmount ?? 0) > 0
    ? (sale.totalProfit ?? 0) / (sale.totalAmount ?? 1) : 0;
  const newProfit = Math.max(0, (sale.totalProfit ?? 0) - totalRefund * profitRatio);
  await db.update(sales)
    .set({ totalAmount: newTotal, totalProfit: newProfit })
    .where(eq(sales.id, saleId));

  // ── Auto-credit debt balance when this is a debt sale ──────────────────────
  let touchedNurseryTotals = false;
  if (sale.saleType === "debt") {
    const debt = await db.select().from(debts).where(eq(debts.saleId, saleId)).get();
    if (debt) {
      const newBalance = Math.max(0, (debt.balance ?? 0) - totalRefund);
      const newTotalAmount = Math.max(0, (debt.totalAmount ?? 0) - totalRefund);
      const newStatus: "unpaid" | "partial" | "paid" = newBalance <= 0
        ? "paid"
        : (debt.amountPaid ?? 0) > 0
          ? "partial"
          : "unpaid";
      const isNursery =
        debt.status !== "cancelled" &&
        (await isNurseryCreditDebt(c.env.DB, body.shopId, debt));
      const beforePaidCap = Math.min(Math.max(0, Number(debt.totalAmount ?? 0)), Math.max(0, Number(debt.amountPaid ?? 0)));
      const afterPaidCap = Math.min(Math.max(0, newTotalAmount), Math.max(0, Number(debt.amountPaid ?? 0)));
      const deltaPaidCreditDebtCents = isNursery ? Math.round((afterPaidCap - beforePaidCap) * 100) : 0;

      const returnStmts: D1PreparedStatement[] = [
        c.env.DB
          .prepare(
            `UPDATE debts
             SET balance = ?, total_amount = ?, status = ?, paid_at = ?
             WHERE id = ?`,
          )
          .bind(newBalance, newTotalAmount, newStatus, newStatus === "paid" ? now : (debt.paidAt ?? null), debt.id),
        c.env.DB
          .prepare(
            `INSERT INTO audit_log
              (id, shop_id, action, entity_type, entity_id, old_value_json, new_value_json, performed_by, created_at)
             VALUES (?, ?, 'debt_return_credit', 'debt', ?, ?, ?, ?, ?)`,
          )
          .bind(
            crypto.randomUUID(),
            body.shopId,
            debt.id,
            JSON.stringify({ balance: debt.balance, totalAmount: debt.totalAmount, status: debt.status }),
            JSON.stringify({ balance: newBalance, totalAmount: newTotalAmount, status: newStatus, returnId }),
            body.processedBy ?? null,
            now,
          ),
      ];

      if (deltaPaidCreditDebtCents !== 0) {
        const totalsState = await ensureFreshNurseryShopTotalsRow(c.env.DB, body.shopId);
        touchedNurseryTotals = true;
        if (totalsState.ready) {
          returnStmts.push(
            buildAtomicDeltaNurseryTotalsStatement(c.env.DB, {
              shopId: body.shopId,
              deltaPaidCreditDebtCents,
              now,
            }),
          );
        }
      }

      await c.env.DB.batch(returnStmts);
    }
  }

  // Bust cache so dashboard/products/sales list reflect restored stock + updated totals
  const today = new Date().toISOString().slice(0, 10);
  const saleDateStr = sale.createdAt.slice(0, 10);
  await kvDel(
    c.env.SESSIONS,
    CK.products(body.shopId),
    CK.dashboard(body.shopId, today),
    CK.debts(body.shopId),
    `c:sales:${body.shopId}:${saleDateStr}:100`,
    `c:sales:${body.shopId}:${saleDateStr}:50`,
    ...(touchedNurseryTotals ? [CK.nurseryTotals(body.shopId)] : []),
  );

  const result = await db
    .select()
    .from(saleReturns)
    .where(eq(saleReturns.id, returnId))
    .get();
  return c.json(result!, 201);
});

export default salesRouter;
