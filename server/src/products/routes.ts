import { and, asc, count, desc, eq, gt, gte, ilike, inArray, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { Router } from 'express';
import { z } from 'zod';
import { requireLogin, requireRole } from '../auth/middlewares.js';
import type { Db } from '../db/index.js';
import { orderItems, orders, products, stockAlerts, users, type Product } from '../db/schema.js';
import type { Mailer } from '../email/mailer.js';
import { backInStock } from '../email/templates.js';
import { HttpError, notFound } from '../lib/errors.js';
import { adminListQuery, listQuery, productInput, productUpdate, slugify } from './schemas.js';

export const LOW_STOCK = 5;

// this many different people before two products count as bought together: one person's order
// isn't a habit, and showing it would tell anyone what that person bought
export const TOGETHER_MIN = 2;

// what the store shows; the admin also sees active, createdAt and updatedAt
export function toPublicProduct(p: Product) {
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    description: p.description,
    category: p.category,
    priceCents: p.priceCents,
    stock: p.stock,
    imageUrl: p.imageUrl,
  };
}

// % and _ are wildcards in ILIKE, so a search for "100%" would match anything with "100"
const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

function searchFilter(search?: string) {
  if (!search) return undefined;
  const pattern = likePattern(search);
  return or(ilike(products.name, pattern), ilike(products.description, pattern), ilike(products.category, pattern));
}

const SORTS = {
  newest: [desc(products.createdAt), asc(products.name)],
  price_asc: [asc(products.priceCents), asc(products.name)],
  price_desc: [desc(products.priceCents), asc(products.name)],
  name: [asc(products.name)],
} satisfies Record<string, SQL[]>;

async function page(db: Db, where: SQL | undefined, orderBy: SQL[], pageNumber: number, limit: number) {
  const [rows, counted] = await Promise.all([
    db
      .select()
      .from(products)
      .where(where)
      .orderBy(...orderBy)
      .limit(limit)
      .offset((pageNumber - 1) * limit),
    db.select({ total: count() }).from(products).where(where),
  ]);
  const total = counted[0]?.total ?? 0;
  return { rows, meta: { total, page: pageNumber, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}

// a duplicated slug comes back from Postgres as a unique violation (23505)
function isUniqueViolation(error: unknown) {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}

export function productRoutes(db: Db) {
  const r = Router();

  r.get('/', async (req, res) => {
    const q = listQuery.parse(req.query);
    const where = and(
      eq(products.active, true),
      searchFilter(q.search),
      q.category ? eq(products.category, q.category) : undefined,
      q.in_stock ? gt(products.stock, 0) : undefined,
      q.min_price !== undefined ? gte(products.priceCents, q.min_price) : undefined,
      q.max_price !== undefined ? lte(products.priceCents, q.max_price) : undefined,
    );
    const { rows, meta } = await page(db, where, SORTS[q.sort], q.page, q.limit);
    res.json({ products: rows.map(toPublicProduct), ...meta });
  });

  r.get('/categories', async (_req, res) => {
    const rows = await db
      .selectDistinct({ category: products.category })
      .from(products)
      .where(eq(products.active, true))
      .orderBy(asc(products.category));
    res.json({ categories: rows.map((r) => r.category) });
  });

  async function bySlug(raw: unknown) {
    const slug = z.string().max(80).parse(raw);
    const [product] = await db
      .select()
      .from(products)
      .where(and(eq(products.slug, slug), eq(products.active, true)));
    if (!product) throw notFound('Product');
    return product;
  }

  r.get('/:slug', async (req, res) => {
    const product = await bySlug(req.params.slug);
    // whether the person asked to be told when it's back; only there for someone logged in
    let alert: boolean | undefined;
    if (req.user) {
      const [row] = await db
        .select({ userId: stockAlerts.userId })
        .from(stockAlerts)
        .where(and(eq(stockAlerts.userId, req.user.id), eq(stockAlerts.productId, product.id)));
      alert = !!row;
    }
    res.json({ product: toPublicProduct(product), ...(alert === undefined ? {} : { alert }) });
  });

  // what else was in the paid orders that had this product, by how many people did it. Only what
  // can be bought now: a suggestion that's sold out is a dead end
  r.get('/:slug/bought-with', async (req, res) => {
    const product = await bySlug(req.params.slug);
    const other = alias(orderItems, 'other');
    const people = sql<number>`count(distinct ${orders.userId})::int`;
    const rows = await db
      .select({ product: products })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .innerJoin(other, and(eq(other.orderId, orderItems.orderId), ne(other.productId, orderItems.productId)))
      .innerJoin(products, eq(products.id, other.productId))
      .where(
        and(
          eq(orderItems.productId, product.id),
          inArray(orders.status, ['paid', 'shipped']),
          eq(products.active, true),
          gt(products.stock, 0),
        ),
      )
      .groupBy(products.id)
      .having(gte(people, TOGETHER_MIN))
      .orderBy(desc(people), asc(products.name))
      .limit(4);
    res.json({ products: rows.map((row) => toPublicProduct(row.product)) });
  });

  // "email me when it's back", only for something sold out right now
  r.put('/:slug/alert', requireLogin, async (req, res) => {
    const product = await bySlug(req.params.slug);
    if (product.stock > 0) throw new HttpError(409, 'It is in stock now, no need to wait.');
    await db.insert(stockAlerts).values({ userId: req.user!.id, productId: product.id }).onConflictDoNothing();
    res.json({ alert: true });
  });

  r.delete('/:slug/alert', requireLogin, async (req, res) => {
    const product = await bySlug(req.params.slug);
    await db.delete(stockAlerts).where(and(eq(stockAlerts.userId, req.user!.id), eq(stockAlerts.productId, product.id)));
    res.json({ alert: false });
  });

  return r;
}

// a product that was sold out and has stock again: everyone who asked gets one email, and
// their alerts are cleared. An archived product doesn't count, nobody could buy it
export async function sendStockAlerts(db: Db, mailer: Mailer, appUrl: string, before: Product, after: Product) {
  if (before.stock > 0 || after.stock === 0 || !after.active) return 0;
  const waiting = await db
    .delete(stockAlerts)
    .where(eq(stockAlerts.productId, after.id))
    .returning({ userId: stockAlerts.userId });
  if (!waiting.length) return 0;
  const people = await db
    .select({ name: users.name, email: users.email })
    .from(users)
    .where(inArray(users.id, waiting.map((w) => w.userId)));
  const url = `${appUrl}/products/${after.slug}`;
  // one failed address shouldn't stop the others, nor the admin's save
  const sent = await Promise.allSettled(people.map((p) => mailer.send(backInStock(p.name, p.email, after, url))));
  return sent.filter((s) => s.status === 'fulfilled').length;
}

export function adminProductRoutes(db: Db, mailer: Mailer, appUrl: string) {
  const r = Router();
  r.use(requireRole('admin'));
  const idSchema = z.uuid('Invalid id.');

  r.get('/', async (req, res) => {
    const q = adminListQuery.parse(req.query);
    const status = {
      all: undefined,
      active: eq(products.active, true),
      archived: eq(products.active, false),
      low_stock: and(eq(products.active, true), lte(products.stock, LOW_STOCK)),
    }[q.status];
    // stock first is "what do I need to buy", updated first is "what did I just change"
    const orderBy = {
      name: [asc(products.name)],
      stock: [asc(products.stock), asc(products.name)],
      price: [desc(products.priceCents), asc(products.name)],
      updated: [desc(products.updatedAt), asc(products.name)],
    }[q.sort];
    const { rows, meta } = await page(db, and(status, searchFilter(q.search)), orderBy, q.page, q.limit);
    res.json({ products: rows, ...meta });
  });

  r.get('/:id', async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const [product] = await db.select().from(products).where(eq(products.id, id));
    if (!product) throw notFound('Product');
    res.json({ product });
  });

  r.post('/', async (req, res) => {
    const data = productInput.parse(req.body);
    const slug = data.slug ?? slugify(data.name);
    if (!slug) throw new HttpError(400, "Couldn't make a url out of this name, send a slug.");
    try {
      const [created] = await db.insert(products).values({ ...data, slug }).returning();
      res.status(201).json({ product: created });
    } catch (e) {
      if (isUniqueViolation(e)) throw new HttpError(409, `There is already a product with the url "${slug}".`);
      throw e;
    }
  });

  r.patch('/:id', async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const data = productUpdate.parse(req.body);
    if (Object.keys(data).length === 0) throw new HttpError(400, 'Nothing to update.');
    try {
      const [before] = await db.select().from(products).where(eq(products.id, id));
      if (!before) throw notFound('Product');
      const [updated] = await db.update(products).set(data).where(eq(products.id, id)).returning();
      if (!updated) throw notFound('Product');
      const alerted = await sendStockAlerts(db, mailer, appUrl, before, updated);
      res.json({ product: updated, alerted });
    } catch (e) {
      if (isUniqueViolation(e)) throw new HttpError(409, `There is already a product with the url "${data.slug}".`);
      throw e;
    }
  });

  // products are archived, not deleted: old orders still point to them
  r.delete('/:id', async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const [archived] = await db.update(products).set({ active: false }).where(eq(products.id, id)).returning();
    if (!archived) throw notFound('Product');
    res.json({ product: archived });
  });

  return r;
}
