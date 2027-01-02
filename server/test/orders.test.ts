import { eq } from 'drizzle-orm';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { cartItems, orders, products } from '../src/db/schema.js';
import { CHECKOUT_DURATION } from '../src/orders/service.js';
import { makeAdmin, register, setupDatabase, verifiedCustomer } from './helpers.js';

const ctx = setupDatabase();

async function product(data: Partial<{ name: string; priceCents: number; stock: number; active: boolean }> = {}) {
  const name = data.name ?? 'Blue Mug';
  const [p] = await ctx.connection.db
    .insert(products)
    .values({ name, slug: name.toLowerCase().replace(/\W+/g, '-'), category: 'Mugs', priceCents: 1500, stock: 10, ...data })
    .returning();
  return p!;
}

const stockOf = async (id: string) =>
  (await ctx.connection.db.select().from(products).where(eq(products.id, id)))[0]!.stock;

describe('cart', () => {
  it('needs login', async () => {
    expect((await request(ctx.app).get('/api/cart')).status).toBe(401);
  });

  it('adds, changes and removes items, with the subtotal', async () => {
    const { agent } = await register(ctx.app);
    const mug = await product();
    const shirt = await product({ name: 'Shirt', priceCents: 3000 });

    await agent.put(`/api/cart/items/${mug.id}`).send({ quantity: 2 });
    const res = await agent.put(`/api/cart/items/${shirt.id}`).send({ quantity: 1 });
    expect(res.status).toBe(200);
    expect(res.body.subtotalCents).toBe(2 * 1500 + 3000);
    expect(res.body.count).toBe(3);

    const changed = await agent.put(`/api/cart/items/${mug.id}`).send({ quantity: 1 });
    expect(changed.body.subtotalCents).toBe(4500);

    const removed = await agent.put(`/api/cart/items/${mug.id}`).send({ quantity: 0 });
    expect(removed.body.items.map((i: { product: { name: string } }) => i.product.name)).toEqual(['Shirt']);

    expect((await agent.delete('/api/cart')).body.items).toEqual([]);
  });

  it("doesn't take more than the stock or archived products", async () => {
    const { agent } = await register(ctx.app);
    const few = await product({ stock: 2 });
    const archived = await product({ name: 'Old', active: false });

    const tooMany = await agent.put(`/api/cart/items/${few.id}`).send({ quantity: 3 });
    expect(tooMany.status).toBe(409);
    expect(tooMany.body.error).toContain('Only 2 left');
    expect((await agent.put(`/api/cart/items/${archived.id}`).send({ quantity: 1 })).status).toBe(404);
    expect((await agent.put(`/api/cart/items/${few.id}`).send({ quantity: 1.5 })).status).toBe(400);
  });

  it('each person only sees their own cart', async () => {
    const ana = await register(ctx.app);
    const bia = await register(ctx.app, { email: 'bia@example.com' });
    const mug = await product();
    await ana.agent.put(`/api/cart/items/${mug.id}`).send({ quantity: 1 });
    expect((await bia.agent.get('/api/cart')).body.items).toEqual([]);
  });
});

describe('buy again', () => {
  it('puts the order back in the cart, as far as the stock goes', async () => {
    const { agent } = await verifiedCustomer(ctx);
    const mug = await product({ stock: 10 });
    const shirt = await product({ name: 'Shirt', stock: 10 });
    const cap = await product({ name: 'Cap', stock: 10 });
    await agent.put(`/api/cart/items/${mug.id}`).send({ quantity: 2 });
    await agent.put(`/api/cart/items/${shirt.id}`).send({ quantity: 3 });
    await agent.put(`/api/cart/items/${cap.id}`).send({ quantity: 1 });
    const { order } = (await agent.post('/api/orders')).body;
    await agent.delete('/api/cart');

    // since then: the shirt has 1 left, the cap was archived, and a mug is already in the cart
    const db = ctx.connection.db;
    await db.update(products).set({ stock: 1 }).where(eq(products.id, shirt.id));
    await db.update(products).set({ active: false }).where(eq(products.id, cap.id));
    await agent.put(`/api/cart/items/${mug.id}`).send({ quantity: 1 });

    const res = await agent.post(`/api/orders/${order.id}/reorder`);
    expect(res.status).toBe(200);
    expect(res.body.added).toEqual([
      { name: 'Blue Mug', quantity: 2, asked: 2 },
      { name: 'Shirt', quantity: 1, asked: 3 },
    ]);
    expect(res.body.skipped).toEqual([{ name: 'Cap', reason: 'gone' }]);
    expect(res.body.cart.count).toBe(3 + 1);

    // again: nothing more fits for the shirt
    const again = await agent.post(`/api/orders/${order.id}/reorder`);
    expect(again.body.skipped).toContainEqual({ name: 'Shirt', reason: 'out of stock' });
  });

  it("someone else's order is a 404", async () => {
    const ana = await verifiedCustomer(ctx);
    const mug = await product();
    await ana.agent.put(`/api/cart/items/${mug.id}`).send({ quantity: 1 });
    const { order } = (await ana.agent.post('/api/orders')).body;
    const bia = await verifiedCustomer(ctx, { email: 'bia@example.com' });
    expect((await bia.agent.post(`/api/orders/${order.id}/reorder`)).status).toBe(404);
  });
});

describe('bought together', () => {
  const buy = async (agent: Awaited<ReturnType<typeof verifiedCustomer>>['agent'], ids: string[], pay = true) => {
    for (const id of ids) await agent.put(`/api/cart/items/${id}`).send({ quantity: 1 });
    const { order } = (await agent.post('/api/orders')).body;
    if (pay) await agent.post(`/api/demo-checkout/${order.paymentId}/pay`);
    else await agent.delete('/api/cart');
  };
  const names = async (slug: string) =>
    (await request(ctx.app).get(`/api/products/${slug}/bought-with`)).body.products.map((p: { name: string }) => p.name);

  it('suggests what at least two people took along, the most common first', async () => {
    const [mug, shirt, cap, lamp, pen] = [
      await product(),
      await product({ name: 'Shirt' }),
      await product({ name: 'Cap' }),
      await product({ name: 'Lamp' }),
      await product({ name: 'Pen' }),
    ];
    const ana = await verifiedCustomer(ctx);
    const bia = await verifiedCustomer(ctx, { email: 'bia@example.com' });
    const caio = await verifiedCustomer(ctx, { email: 'caio@example.com' });

    // the same person twice is still one person
    await buy(ana.agent, [mug.id, cap.id, shirt.id]);
    await buy(ana.agent, [mug.id, cap.id]);
    expect(await names('blue-mug')).toEqual([]);

    await buy(bia.agent, [mug.id, shirt.id, cap.id, lamp.id]);
    await buy(caio.agent, [mug.id, shirt.id]);
    // an order nobody paid doesn't count, nor one without the mug
    await buy(caio.agent, [mug.id, lamp.id], false);
    await buy(caio.agent, [pen.id, lamp.id]);
    expect(await names('blue-mug')).toEqual(['Shirt', 'Cap']);

    // sold out or archived ones are left out
    await ctx.connection.db.update(products).set({ stock: 0 }).where(eq(products.id, shirt.id));
    expect(await names('blue-mug')).toEqual(['Cap']);
    await ctx.connection.db.update(products).set({ active: false }).where(eq(products.id, cap.id));
    expect(await names('blue-mug')).toEqual([]);
    expect((await request(ctx.app).get('/api/products/cap/bought-with')).status).toBe(404);
  });
});

describe('checkout', () => {
  it('needs a confirmed email', async () => {
    const { agent } = await register(ctx.app);
    const mug = await product();
    await agent.put(`/api/cart/items/${mug.id}`).send({ quantity: 1 });
    const res = await agent.post('/api/orders');
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('Confirm your email');
  });

  it('an empty cart gives 400', async () => {
    const { agent } = await verifiedCustomer(ctx);
    expect((await agent.post('/api/orders')).status).toBe(400);
  });

  it('creates a pending order, reserves the stock and returns the payment page', async () => {
    const { agent } = await verifiedCustomer(ctx);
    const mug = await product({ stock: 5 });
    await agent.put(`/api/cart/items/${mug.id}`).send({ quantity: 2 });

    const res = await agent.post('/api/orders');
    expect(res.status).toBe(201);
    expect(res.body.order).toMatchObject({ status: 'pending', totalCents: 3000 });
    expect(res.body.order.items).toEqual([
      expect.objectContaining({ name: 'Blue Mug', unitPriceCents: 1500, quantity: 2 }),
    ]);
    expect(res.body.checkoutUrl).toMatch(/\/demo-checkout\/demo_/);
    expect(await stockOf(mug.id)).toBe(3);
    // the cart only empties after the payment
    expect((await agent.get('/api/cart')).body.items).toHaveLength(1);
  });

  it('the order keeps the price it was bought for', async () => {
    const { agent } = await verifiedCustomer(ctx);
    const mug = await product();
    await agent.put(`/api/cart/items/${mug.id}`).send({ quantity: 1 });
    const { body } = await agent.post('/api/orders');

    await ctx.connection.db.update(products).set({ priceCents: 9999, name: 'Renamed' });
    const order = await agent.get(`/api/orders/${body.order.id}`);
    expect(order.body.order.items[0]).toMatchObject({ name: 'Blue Mug', unitPriceCents: 1500 });
  });

  it('refuses the order if the stock ran out in the meantime, and changes nothing', async () => {
    const { agent } = await verifiedCustomer(ctx);
    const mug = await product({ stock: 3 });
    const shirt = await product({ name: 'Shirt', stock: 3 });
    await agent.put(`/api/cart/items/${mug.id}`).send({ quantity: 2 });
    await agent.put(`/api/cart/items/${shirt.id}`).send({ quantity: 2 });
    // someone else bought the shirts after they went into the cart
    await ctx.connection.db.update(products).set({ stock: 1 }).where(eq(products.id, shirt.id));

    const res = await agent.post('/api/orders');
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('Not enough Shirt (only 1 left)');
    // the transaction rolled back: the mugs were not reserved either
    expect(await stockOf(mug.id)).toBe(3);
    expect(await ctx.connection.db.select().from(orders)).toHaveLength(0);
  });

  it('two people buying the last unit: only one gets it', async () => {
    const ana = await verifiedCustomer(ctx);
    const bia = await verifiedCustomer(ctx, { email: 'bia@example.com' });
    const last = await product({ stock: 1 });
    await ana.agent.put(`/api/cart/items/${last.id}`).send({ quantity: 1 });
    await bia.agent.put(`/api/cart/items/${last.id}`).send({ quantity: 1 });

    const results = await Promise.all([ana.agent.post('/api/orders'), bia.agent.post('/api/orders')]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await stockOf(last.id)).toBe(0);
  });
});

describe('payment', () => {
  async function pendingOrder(quantity = 2) {
    const customer = await verifiedCustomer(ctx);
    const mug = await product({ stock: 5 });
    await customer.agent.put(`/api/cart/items/${mug.id}`).send({ quantity });
    const { body } = await customer.agent.post('/api/orders');
    return { ...customer, mug, order: body.order };
  }

  it('paying marks the order as paid, empties the cart and sends the email', async () => {
    const { agent, mug, order } = await pendingOrder();

    const res = await agent.post(`/api/demo-checkout/${order.paymentId}/pay`);
    expect(res.status).toBe(200);
    expect(res.body.order.status).toBe('paid');
    expect(await stockOf(mug.id)).toBe(3);
    expect((await agent.get('/api/cart')).body.items).toEqual([]);

    const [email] = ctx.mailer.inbox!('ana@example.com');
    expect(email!.subject).toMatch(/^Order #\w{8} confirmed$/);
    expect(email!.text).toContain('2x Blue Mug: $30.00');
  });

  it('a payment confirmed twice only counts once', async () => {
    const { order } = await pendingOrder();
    const confirmations = () => ctx.mailer.inbox!('ana@example.com').filter((e) => e.subject.includes('confirmed')).length;
    const before = confirmations();
    const first = await ctx.app.orders.markPaid(order.paymentId);
    const second = await ctx.app.orders.markPaid(order.paymentId);
    expect(first?.status).toBe('paid');
    expect(second).toBeNull();
    expect(confirmations()).toBe(before + 1);
  });

  it('an expired checkout cancels the order and gives the stock back', async () => {
    const { agent, mug, order } = await pendingOrder();
    await ctx.app.orders.markExpired(order.paymentId);

    expect((await agent.get(`/api/orders/${order.id}`)).body.order.status).toBe('canceled');
    expect(await stockOf(mug.id)).toBe(5);
    // a late payment for an expired checkout doesn't revive it
    expect(await ctx.app.orders.markPaid(order.paymentId)).toBeNull();
  });

  it('the customer can cancel a pending order', async () => {
    const { agent, mug, order } = await pendingOrder();
    const res = await agent.post(`/api/orders/${order.id}/cancel`);
    expect(res.body.order.status).toBe('canceled');
    expect(await stockOf(mug.id)).toBe(5);
    expect((await agent.post(`/api/orders/${order.id}/cancel`)).status).toBe(409);
  });

  it('pending orders older than the checkout time expire on their own', async () => {
    const { mug, order } = await pendingOrder();
    await ctx.connection.db
      .update(orders)
      .set({ createdAt: new Date(Date.now() - CHECKOUT_DURATION - 1000) })
      .where(eq(orders.id, order.id));

    expect(await ctx.app.orders.expireStale()).toBe(1);
    expect(await stockOf(mug.id)).toBe(5);
  });

  it("nobody pays, sees or cancels someone else's order", async () => {
    const { order } = await pendingOrder();
    const bia = await register(ctx.app, { email: 'bia@example.com' });

    expect((await bia.agent.get(`/api/orders/${order.id}`)).status).toBe(404);
    expect((await bia.agent.post(`/api/orders/${order.id}/cancel`)).status).toBe(404);
    expect((await bia.agent.post(`/api/demo-checkout/${order.paymentId}/pay`)).status).toBe(404);
    expect((await bia.agent.get('/api/orders')).body.orders).toEqual([]);
  });

  it('deleting a product from the cart does not touch the order', async () => {
    const { agent, mug, order } = await pendingOrder();
    await agent.post(`/api/demo-checkout/${order.paymentId}/pay`);
    await ctx.connection.db.delete(cartItems).where(eq(cartItems.productId, mug.id));
    const list = await agent.get('/api/orders');
    expect(list.body.orders[0].items[0].name).toBe('Blue Mug');
  });
});

describe('admin orders', () => {
  it('lists every order with the customer, filters by status and ships paid ones', async () => {
    const customer = await verifiedCustomer(ctx);
    const mug = await product();
    await customer.agent.put(`/api/cart/items/${mug.id}`).send({ quantity: 1 });
    const { body } = await customer.agent.post('/api/orders');

    const admin = await register(ctx.app, { email: 'admin@store.com' });
    await makeAdmin(ctx, 'admin@store.com');
    expect((await customer.agent.get('/api/admin/orders')).status).toBe(403);

    const list = await admin.agent.get('/api/admin/orders?status=pending');
    expect(list.body.orders[0]).toMatchObject({ id: body.order.id, customer: { email: 'ana@example.com' } });
    expect((await admin.agent.get('/api/admin/orders?customer=ANA@EXAMPLE')).body.total).toBe(1);
    expect((await admin.agent.get('/api/admin/orders?customer=bruno')).body.total).toBe(0);
    expect((await admin.agent.get('/api/admin/orders?customer=a')).status).toBe(400);
    // the number as the customer sees it, with the # or without, or just the start of it
    const number = body.order.id.slice(0, 8).toUpperCase();
    for (const typed of [`#${number}`, number, number.slice(0, 5)]) {
      const found = await admin.agent.get('/api/admin/orders').query({ customer: typed });
      expect(found.body.orders.map((o: { id: string }) => o.id)).toEqual([body.order.id]);
    }
    const other = (number[0] === 'A' ? 'B' : 'A') + number.slice(1);
    expect((await admin.agent.get('/api/admin/orders').query({ customer: `#${other}` })).body.total).toBe(0);

    // can't ship before it's paid
    expect((await admin.agent.post(`/api/admin/orders/${body.order.id}/ship`)).status).toBe(409);
    await customer.agent.post(`/api/demo-checkout/${body.order.paymentId}/pay`);
    const shipped = await admin.agent.post(`/api/admin/orders/${body.order.id}/ship`);
    expect(shipped.body.order.status).toBe('shipped');
    expect(ctx.mailer.inbox!('ana@example.com')[0]!.subject).toMatch(/shipped$/);
  });

  it('a tracking code goes in the email and on the order, and can be fixed later', async () => {
    const customer = await verifiedCustomer(ctx);
    const mug = await product();
    await customer.agent.put(`/api/cart/items/${mug.id}`).send({ quantity: 1 });
    const { order } = (await customer.agent.post('/api/orders')).body;
    await customer.agent.post(`/api/demo-checkout/${order.paymentId}/pay`);
    const { agent } = await register(ctx.app, { email: 'admin@store.com' });
    await makeAdmin(ctx, 'admin@store.com');
    const url = `/api/admin/orders/${order.id}`;

    // a bad code ships nothing, and there's no code before shipping
    expect((await agent.post(`${url}/ship`).send({ trackingCode: '<b>12345</b>' })).status).toBe(400);
    expect((await agent.put(`${url}/tracking`).send({ trackingCode: 'AB123456789BR' })).status).toBe(409);
    expect((await customer.agent.get(`/api/orders/${order.id}`)).body.order.status).toBe('paid');

    // pasted the way the label prints it
    const shipped = await agent.post(`${url}/ship`).send({ trackingCode: ' ab 123 456 789 br' });
    expect(shipped.body.order).toMatchObject({ status: 'shipped', trackingCode: 'AB123456789BR' });
    const inbox = ctx.mailer.inbox!('ana@example.com');
    expect(inbox[0]!.text).toContain('Tracking code: AB123456789BR');

    const sent = inbox.length;
    expect((await customer.agent.put(`${url}/tracking`).send({ trackingCode: 'XX999999999BR' })).status).toBe(403);
    expect((await agent.put(`${url}/tracking`).send({ trackingCode: 'AB123456780BR' })).status).toBe(200);
    expect((await customer.agent.get(`/api/orders/${order.id}`)).body.order.trackingCode).toBe('AB123456780BR');
    expect(ctx.mailer.inbox!('ana@example.com').length).toBe(sent);
  });
});
