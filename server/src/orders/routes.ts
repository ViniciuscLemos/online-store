import { and, count, desc, eq, ilike, or, sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { requireLogin, requireRole } from '../auth/middlewares.js';
import type { Db } from '../db/index.js';
import { cartItems, orders, orderStatus, products, users } from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import type { PaymentProvider } from '../payments/provider.js';
import { getCart } from '../cart/routes.js';
import { withItems, type OrderService } from './service.js';

const idSchema = z.uuid('Invalid id.');

export function orderRoutes(db: Db, service: OrderService) {
  const r = Router();
  r.use(requireLogin);

  // checkout: turns the cart into an order and returns the payment page
  r.post('/', async (req, res) => {
    if (!req.user!.emailVerified) {
      throw new HttpError(403, 'Confirm your email before placing an order. Check your inbox.');
    }
    const order = await service.checkout(req.user!);
    res.status(201).json({ order, checkoutUrl: order.paymentUrl });
  });

  r.get('/', async (req, res) => {
    const list = await db.select().from(orders).where(eq(orders.userId, req.user!.id)).orderBy(desc(orders.createdAt));
    res.json({ orders: await withItems(db, list) });
  });

  r.get('/:id', async (req, res) => {
    const id = idSchema.parse(req.params.id);
    // filtering by the user too: someone else's order id gives 404, not 403, so it doesn't even confirm it exists
    const [order] = await db
      .select()
      .from(orders)
      .where(and(eq(orders.id, id), eq(orders.userId, req.user!.id)));
    if (!order) throw notFound('Order');
    res.json({ order: (await withItems(db, [order]))[0] });
  });

  // "buy again": what was in the order goes back to the cart, as far as the store has it today.
  // It adds to what's already in the cart, never past the stock, and says what it couldn't add
  r.post('/:id/reorder', async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const userId = req.user!.id;
    const [order] = await db
      .select()
      .from(orders)
      .where(and(eq(orders.id, id), eq(orders.userId, userId)));
    if (!order) throw notFound('Order');
    const [full] = await withItems(db, [order]);

    const added: { name: string; quantity: number; asked: number }[] = [];
    const skipped: { name: string; reason: 'gone' | 'out of stock' }[] = [];
    for (const item of full!.items) {
      const [product] = await db.select().from(products).where(eq(products.id, item.productId));
      if (!product || !product.active) {
        skipped.push({ name: item.name, reason: 'gone' });
        continue;
      }
      const [inCart] = await db
        .select({ quantity: cartItems.quantity })
        .from(cartItems)
        .where(and(eq(cartItems.userId, userId), eq(cartItems.productId, product.id)));
      const have = inCart?.quantity ?? 0;
      const quantity = Math.min(have + item.quantity, product.stock, 99);
      if (quantity <= have) {
        skipped.push({ name: product.name, reason: 'out of stock' });
        continue;
      }
      await db
        .insert(cartItems)
        .values({ userId, productId: product.id, quantity })
        .onConflictDoUpdate({ target: [cartItems.userId, cartItems.productId], set: { quantity } });
      added.push({ name: product.name, quantity: quantity - have, asked: item.quantity });
    }
    res.json({ cart: await getCart(db, userId), added, skipped });
  });

  r.post('/:id/cancel', async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const [order] = await db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.id, id), eq(orders.userId, req.user!.id)));
    if (!order) throw notFound('Order');
    const canceled = await service.cancel(req.user!.id, id);
    res.json({ order: (await withItems(db, [canceled]))[0] });
  });

  return r;
}

export function adminOrderRoutes(db: Db, service: OrderService) {
  const r = Router();
  r.use(requireRole('admin'));

  const listQuery = z.object({
    status: z.enum(orderStatus.enumValues).optional(),
    // "a customer called asking about their order": part of the name or the email, or the
    // order number they read on the screen (#1A2B3C4D, the start of the id)
    customer: z.string().trim().min(2).max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(30),
  });

  r.get('/', async (req, res) => {
    const q = listQuery.parse(req.query);
    const pattern = q.customer && `%${q.customer.replace(/[\\%_]/g, '\\$&')}%`;
    const number = q.customer?.match(/^#?([0-9a-f]{4,8})$/i)?.[1]?.toLowerCase();
    const where = and(
      q.status ? eq(orders.status, q.status) : undefined,
      pattern
        ? or(
            ilike(users.name, pattern),
            ilike(users.email, pattern),
            number ? sql`${orders.id}::text like ${`${number}%`}` : undefined,
          )
        : undefined,
    );
    const [list, counted] = await Promise.all([
      db
        .select({ order: orders, customer: { name: users.name, email: users.email } })
        .from(orders)
        .innerJoin(users, eq(orders.userId, users.id))
        .where(where)
        .orderBy(desc(orders.createdAt))
        .limit(q.limit)
        .offset((q.page - 1) * q.limit),
      // the count needs the join too, since the customer filter looks at users
      db.select({ total: count() }).from(orders).innerJoin(users, eq(orders.userId, users.id)).where(where),
    ]);
    const full = await withItems(
      db,
      list.map((row) => row.order),
    );
    const total = counted[0]?.total ?? 0;
    res.json({
      orders: full.map((o, i) => ({ ...o, customer: list[i]!.customer })),
      total,
      page: q.page,
      totalPages: Math.max(1, Math.ceil(total / q.limit)),
    });
  });

  // carriers print the code in groups ("AB 123 456 789 BR"), and it gets pasted like that
  const trackingCode = z
    .string()
    .transform((s) => s.replace(/\s+/g, '').toUpperCase())
    .pipe(z.string().regex(/^[A-Z0-9-]{5,40}$/, 'A tracking code has 5 to 40 letters and numbers.'));

  // the only manual change is "shipped"; paid and canceled come from the payment
  r.post('/:id/ship', async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const body = z.object({ trackingCode: trackingCode.optional() }).parse(req.body ?? {});
    const shipped = await service.ship(id, body.trackingCode);
    res.json({ order: (await withItems(db, [shipped]))[0] });
  });

  r.put('/:id/tracking', async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const body = z.object({ trackingCode }).parse(req.body ?? {});
    const order = await service.setTracking(id, body.trackingCode);
    res.json({ order: (await withItems(db, [order]))[0] });
  });

  return r;
}

// Stripe calls this route when a payment goes through or a checkout expires.
export function stripeWebhook(payments: PaymentProvider, service: OrderService) {
  return async (req: import('express').Request, res: import('express').Response) => {
    const event = payments.parseWebhook!(req.body as Buffer, req.get('stripe-signature'));
    if (event.type === 'paid') await service.markPaid(event.paymentId);
    if (event.type === 'expired') await service.markExpired(event.paymentId);
    res.json({ received: true });
  };
}

// Only exists in demo mode: the fake checkout page in the front end calls these.
export function demoCheckoutRoutes(db: Db, service: OrderService) {
  const r = Router();
  r.use(requireLogin);

  async function ownOrder(userId: string, paymentId: string) {
    const [order] = await db
      .select()
      .from(orders)
      .where(and(eq(orders.paymentId, paymentId), eq(orders.userId, userId)));
    if (!order) throw notFound('Checkout');
    return order;
  }

  r.get('/:paymentId', async (req, res) => {
    const order = await ownOrder(req.user!.id, String(req.params.paymentId));
    res.json({ order: (await withItems(db, [order]))[0] });
  });

  r.post('/:paymentId/pay', async (req, res) => {
    const order = await ownOrder(req.user!.id, String(req.params.paymentId));
    if (order.status !== 'pending') throw new HttpError(409, 'This checkout was already closed.');
    res.json({ order: await service.markPaid(order.paymentId!) });
  });

  return r;
}
