import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { makeAdmin, register, setupDatabase } from './helpers.js';

const ctx = setupDatabase();

async function admin() {
  const { agent } = await register(ctx.app, { name: 'Admin', email: 'admin@store.com' });
  await makeAdmin(ctx, 'admin@store.com');
  return agent;
}

// registering sends the confirmation email too, so only the stock ones count here
const alerts = (to: string) => ctx.mailer.inbox!(to).filter((e) => e.subject.endsWith('back in stock'));

const soldOut = { name: 'Green Mug', category: 'Mugs', priceCents: 1800, stock: 0, description: 'A green mug.' };

describe('email me when it is back', () => {
  it('emails everyone who asked, once, when the admin restocks', async () => {
    const shop = await admin();
    const { body } = await shop.post('/api/admin/products').send(soldOut);
    const ana = await register(ctx.app);
    const bia = await register(ctx.app, { name: 'Bia Lima', email: 'bia@example.com' });

    expect((await ana.agent.get('/api/products/green-mug')).body.alert).toBe(false);
    expect((await ana.agent.put('/api/products/green-mug/alert')).body).toEqual({ alert: true });
    // asking twice is still one alert
    expect((await ana.agent.put('/api/products/green-mug/alert')).status).toBe(200);
    await bia.agent.put('/api/products/green-mug/alert');
    expect((await ana.agent.get('/api/products/green-mug')).body.alert).toBe(true);
    // someone not logged in doesn't get the field at all
    expect((await request(ctx.app).get('/api/products/green-mug')).body).not.toHaveProperty('alert');

    // a change that isn't the stock coming back sends nothing
    const renamed = await shop.patch(`/api/admin/products/${body.product.id}`).send({ description: 'Darker green.' });
    expect(renamed.body.alerted).toBe(0);
    expect(alerts('ana@example.com')).toHaveLength(0);

    const restocked = await shop.patch(`/api/admin/products/${body.product.id}`).send({ stock: 3 });
    expect(restocked.body.alerted).toBe(2);
    const [email] = alerts('ana@example.com');
    expect(email?.subject).toBe('Green Mug is back in stock');
    expect(email?.text).toContain('Hi Ana Souza!');
    expect(email?.text).toContain('$18.00');
    expect(email?.text).toContain('Only 3 came in');
    expect(email?.text).toContain('http://localhost:5173/products/green-mug');
    expect(alerts('bia@example.com')).toHaveLength(1);
    expect((await ana.agent.get('/api/products/green-mug')).body.alert).toBe(false);

    // sold out and back again: nobody asked this time, nobody hears about it
    await shop.patch(`/api/admin/products/${body.product.id}`).send({ stock: 0 });
    await shop.patch(`/api/admin/products/${body.product.id}`).send({ stock: 8 });
    expect(alerts('ana@example.com')).toHaveLength(1);
  });

  it('can be taken back, and only for something sold out', async () => {
    const shop = await admin();
    const { body } = await shop.post('/api/admin/products').send(soldOut);
    await shop.post('/api/admin/products').send({ ...soldOut, name: 'Red Mug', stock: 4 });
    // the outbox keeps the emails of the other tests, so each test has its own customer
    const ana = await register(ctx.app, { name: 'Caio', email: 'caio@example.com' });

    await ana.agent.put('/api/products/green-mug/alert');
    expect((await ana.agent.delete('/api/products/green-mug/alert')).body).toEqual({ alert: false });
    await shop.patch(`/api/admin/products/${body.product.id}`).send({ stock: 5 });
    expect(alerts('caio@example.com')).toHaveLength(0);

    expect((await ana.agent.put('/api/products/red-mug/alert')).status).toBe(409);
    expect((await ana.agent.put('/api/products/no-such-mug/alert')).status).toBe(404);
    expect((await request(ctx.app).put('/api/products/green-mug/alert')).status).toBe(401);
  });

  it('an archived product coming back to stock tells no one', async () => {
    const shop = await admin();
    const { body } = await shop.post('/api/admin/products').send(soldOut);
    const ana = await register(ctx.app, { name: 'Duda', email: 'duda@example.com' });
    await ana.agent.put('/api/products/green-mug/alert');
    await shop.delete(`/api/admin/products/${body.product.id}`);
    const res = await shop.patch(`/api/admin/products/${body.product.id}`).send({ stock: 10 });
    expect(res.body.alerted).toBe(0);
    expect(alerts('duda@example.com')).toHaveLength(0);
  });
});
