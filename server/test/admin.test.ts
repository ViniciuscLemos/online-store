import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { orderItems, orders, products } from '../src/db/schema.js';
import { daysOfStock } from '../src/admin/routes.js';
import { makeAdmin, register, setupDatabase } from './helpers.js';

const ctx = setupDatabase();

async function admin() {
  const account = await register(ctx.app, { name: 'Admin', email: 'admin@store.com' });
  await makeAdmin(ctx, 'admin@store.com');
  return account.agent;
}

describe('sales overview', () => {
  const DAY = 86_400_000;

  async function sale(userId: string, status: 'pending' | 'paid' | 'shipped' | 'canceled', daysAgo: number,
    items: { productId: string; name: string; quantity: number; unitPriceCents: number }[]) {
    const totalCents = items.reduce((sum, i) => sum + i.quantity * i.unitPriceCents, 0);
    const paidAt = status === 'paid' || status === 'shipped' ? new Date(Date.now() - daysAgo * DAY) : null;
    const [order] = await ctx.connection.db.insert(orders).values({ userId, status, totalCents, paidAt }).returning();
    await ctx.connection.db.insert(orderItems).values(items.map((i) => ({ ...i, orderId: order!.id })));
  }

  it('counts the paid orders of the last days, with what sold the most', async () => {
    const agent = await admin();
    const customer = await register(ctx.app);
    const userId = customer.res.body.user.id;
    const [mug, shirt] = await ctx.connection.db
      .insert(products)
      .values([
        { name: 'Mug', slug: 'mug', category: 'Mugs', priceCents: 1500 },
        { name: 'Shirt', slug: 'shirt', category: 'Clothes', priceCents: 4000 },
      ])
      .returning();
    const m = { productId: mug!.id, name: 'Mug', unitPriceCents: 1500 };
    const s = { productId: shirt!.id, name: 'Shirt', unitPriceCents: 4000 };
    await sale(userId, 'paid', 1, [{ ...m, quantity: 3 }]);
    await sale(userId, 'shipped', 10, [{ ...m, quantity: 1 }, { ...s, quantity: 1 }]);
    // never paid, canceled, and paid too long ago: none of them count
    await sale(userId, 'pending', 0, [{ ...s, quantity: 5 }]);
    await sale(userId, 'canceled', 0, [{ ...s, quantity: 5 }]);
    await sale(userId, 'paid', 60, [{ ...s, quantity: 9 }]);

    const res = await agent.get('/api/admin/stats');
    expect(res.status).toBe(200);
    const { top, runningOut, ...numbers } = res.body;
    expect(numbers).toEqual({ days: 30, orders: 2, revenueCents: 4500 + 5500, averageCents: 5000, waitingToShip: 2 });
    expect(top.map((t: { name: string; units: number }) => [t.name, t.units])).toEqual([['Mug', 4], ['Shirt', 1]]);
    expect(top[0].revenueCents).toBe(6000);
    // the default stock is 0, so both are already out
    expect(runningOut.map((p: { name: string; daysLeft: number }) => [p.name, p.daysLeft])).toEqual([['Mug', 0], ['Shirt', 0]]);

    expect((await agent.get('/api/admin/stats?days=90')).body.orders).toBe(3);
    expect((await agent.get('/api/admin/stats?days=0')).status).toBe(400);
    expect((await customer.agent.get('/api/admin/stats')).status).toBe(403);
  });

  it('is all zero before the first sale', async () => {
    const agent = await admin();
    const res = await agent.get('/api/admin/stats?days=7');
    expect(res.body).toEqual({ days: 7, orders: 0, revenueCents: 0, averageCents: 0, waitingToShip: 0, top: [], runningOut: [] });
  });

  it('warns about the stock that ends in under two weeks at the pace of the period', async () => {
    const agent = await admin();
    const customer = await register(ctx.app);
    const userId = customer.res.body.user.id;
    const [shirt, mug, cap, old] = await ctx.connection.db
      .insert(products)
      .values([
        { name: 'Shirt', slug: 'shirt', category: 'Clothes', priceCents: 4000, stock: 20 },
        { name: 'Mug', slug: 'mug', category: 'Mugs', priceCents: 1500, stock: 3 },
        { name: 'Cap', slug: 'cap', category: 'Clothes', priceCents: 2000, stock: 5 },
        { name: 'Old poster', slug: 'old-poster', category: 'Posters', priceCents: 1000, stock: 1, active: false },
      ])
      .returning();
    const item = (p: typeof shirt, quantity: number) => ({ productId: p!.id, name: p!.name, unitPriceCents: p!.priceCents, quantity });
    // 60 shirts in 30 days is 2 a day: 20 last 10 days
    await sale(userId, 'paid', 2, [item(shirt, 60)]);
    // 1 mug a month: 3 last 90 days, plenty
    await sale(userId, 'shipped', 5, [item(mug, 1)]);
    // 15 caps a month: 5 last 10 days
    await sale(userId, 'paid', 3, [item(cap, 15)]);
    // archived, so it doesn't matter that it's gone
    await sale(userId, 'paid', 3, [item(old, 30)]);

    const { runningOut } = (await agent.get('/api/admin/stats')).body;
    expect(runningOut).toEqual([
      { productId: cap!.id, name: 'Cap', stock: 5, units: 15, daysLeft: 10 },
      { productId: shirt!.id, name: 'Shirt', stock: 20, units: 60, daysLeft: 10 },
    ]);
  });

  it('works out the days of stock', () => {
    expect(daysOfStock(20, 60, 30)).toBe(10);
    expect(daysOfStock(3, 1, 30)).toBe(90);
    expect(daysOfStock(0, 4, 30)).toBe(0);
    expect(daysOfStock(10, 0, 30)).toBeNull();
  });
});

describe('admin routes', () => {
  it('without login gives 401', async () => {
    expect((await request(ctx.app).get('/api/admin/users')).status).toBe(401);
  });

  it('a logged in customer gets 403', async () => {
    const { agent } = await register(ctx.app);
    expect((await agent.get('/api/admin/users')).status).toBe(403);
  });

  it('admin lists the users without exposing the password hash', async () => {
    const agent = await admin();
    await register(ctx.app);

    const res = await agent.get('/api/admin/users');
    expect(res.status).toBe(200);
    expect(res.body.users.map((u: { email: string }) => u.email)).toEqual(['admin@store.com', 'ana@example.com']);
    expect(JSON.stringify(res.body)).not.toContain('password');
  });

  it('admin promotes a customer, and the permission works right away', async () => {
    const agent = await admin();
    const customer = await register(ctx.app);
    const id = customer.res.body.user.id;

    expect((await customer.agent.get('/api/admin/users')).status).toBe(403);
    const res = await agent.patch(`/api/admin/users/${id}/role`).send({ role: 'admin' });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('admin');
    // same session as before, no need to log in again
    expect((await customer.agent.get('/api/admin/users')).status).toBe(200);
  });

  it('a demoted admin loses access right away', async () => {
    const agent = await admin();
    const other = await register(ctx.app, { email: 'other@store.com' });
    await makeAdmin(ctx, 'other@store.com');

    await agent.patch(`/api/admin/users/${other.res.body.user.id}/role`).send({ role: 'customer' });
    expect((await other.agent.get('/api/admin/users')).status).toBe(403);
  });

  it("admin can't change their own role", async () => {
    const agent = await admin();
    const me = await agent.get('/api/auth/me');
    const res = await agent.patch(`/api/admin/users/${me.body.user.id}/role`).send({ role: 'customer' });
    expect(res.status).toBe(400);
  });

  it('validates id and role', async () => {
    const agent = await admin();
    expect((await agent.patch('/api/admin/users/123/role').send({ role: 'admin' })).status).toBe(400);
    const { res } = await register(ctx.app);
    const id = res.body.user.id;
    expect((await agent.patch(`/api/admin/users/${id}/role`).send({ role: 'owner' })).status).toBe(400);
    expect(
      (await agent.patch('/api/admin/users/00000000-0000-4000-8000-000000000000/role').send({ role: 'admin' })).status,
    ).toBe(404);
  });
});
