import { and, asc, eq, gte, inArray, sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { requireRole } from '../auth/middlewares.js';
import { toPublic } from '../auth/sessions.js';
import type { Db } from '../db/index.js';
import { orderItems, orders, products, role, users } from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';

const idSchema = z.uuid('Invalid id.');
const roleSchema = z.object({ role: z.enum(role.enumValues) });
const statsSchema = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });
// how far ahead "running out" looks: about the time it takes to get more from a supplier
export const RESTOCK_DAYS = 14;

// days until the stock is gone at the pace of the last days, rounded down. A product that
// didn't sell has no pace, so it never runs out (null)
export function daysOfStock(stock: number, unitsSold: number, days: number): number | null {
  if (unitsSold <= 0) return null;
  return Math.floor(stock / (unitsSold / days));
}

export function adminRoutes(db: Db) {
  const r = Router();
  r.use(requireRole('admin'));

  // the money of the last days at a glance: only orders that were paid count (shipped ones
  // were paid too), dated by when the payment came in, not by when the cart was closed
  r.get('/stats', async (req, res) => {
    const { days } = statsSchema.parse(req.query);
    const since = new Date(Date.now() - days * 86_400_000);
    const sold = and(inArray(orders.status, ['paid', 'shipped']), gte(orders.paidAt, since));

    const [totals] = await db
      .select({
        orders: sql<number>`count(*)::int`,
        revenueCents: sql<number>`coalesce(sum(${orders.totalCents}), 0)::int`,
      })
      .from(orders)
      .where(sold);
    // whenever it was paid: an order from last month still waiting to ship is the urgent one
    const [waiting] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(orders)
      .where(eq(orders.status, 'paid'));
    const top = await db
      .select({
        productId: orderItems.productId,
        name: sql<string>`max(${orderItems.name})`,
        units: sql<number>`sum(${orderItems.quantity})::int`,
        revenueCents: sql<number>`sum(${orderItems.quantity} * ${orderItems.unitPriceCents})::int`,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(sold)
      .groupBy(orderItems.productId)
      .orderBy(sql`sum(${orderItems.quantity}) desc`, sql`max(${orderItems.name})`)
      .limit(5);

    // low stock alone says little: 3 mugs is plenty if one sells a month, and 20 shirts is
    // nothing if they go 5 a day. So the stock is weighed against what sold in the same days
    const pace = await db
      .select({
        productId: products.id,
        name: products.name,
        stock: products.stock,
        units: sql<number>`sum(${orderItems.quantity})::int`,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .innerJoin(products, eq(products.id, orderItems.productId))
      .where(and(sold, eq(products.active, true)))
      .groupBy(products.id);
    const runningOut = pace
      .map((p) => ({ ...p, daysLeft: daysOfStock(p.stock, p.units, days)! }))
      .filter((p) => p.daysLeft < RESTOCK_DAYS)
      .sort((a, b) => a.daysLeft - b.daysLeft || a.name.localeCompare(b.name))
      .slice(0, 5);

    const count = totals?.orders ?? 0;
    const revenueCents = totals?.revenueCents ?? 0;
    res.json({
      days,
      orders: count,
      revenueCents,
      averageCents: count ? Math.round(revenueCents / count) : 0,
      waitingToShip: waiting?.count ?? 0,
      top,
      runningOut,
    });
  });

  r.get('/users', async (_req, res) => {
    const list = await db.select().from(users).orderBy(asc(users.createdAt));
    res.json({ users: list.map((u) => ({ ...toPublic(u), createdAt: u.createdAt })) });
  });

  r.patch('/users/:id/role', async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const { role } = roleSchema.parse(req.body);
    // otherwise the store could end up with no admin at all
    if (id === req.user!.id) throw new HttpError(400, "You can't change your own role.");

    const [updated] = await db.update(users).set({ role }).where(eq(users.id, id)).returning();
    if (!updated) throw notFound('User');

    // no need to kill the sessions: the role is read from the database on every request
    res.json({ user: toPublic(updated) });
  });

  return r;
}
