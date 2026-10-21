import { and, eq, ne, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';

import { db } from '../../db/client.js';
import { invoices, vendors } from '../../db/schema.js';
import { bankFingerprint, last4 } from '../../lib/bank.js';
import { requireAdmin, type AppEnv } from '../auth.js';
import { body, conflict, notFound, uuidParam, validate } from '../http.js';

export const vendorRoutes = new Hono<AppEnv>();

const fields = z.object({
  name: z.string().trim().min(2).max(120),
  aliases: z.array(z.string().trim().min(2).max(120)).max(20).default([]),
  taxId: z.string().trim().max(60).nullish(),
  requiresPo: z.boolean().default(false),
  currency: z.string().trim().length(3).toUpperCase().nullish(),
  email: z.string().trim().email().nullish(),
  /** Write-only: stored as a fingerprint + last 4 characters, never returned. */
  bankAccount: z.string().trim().min(6).max(60).nullish(),
  avgTotal: z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/)
    .optional(),
});

function view(v: typeof vendors.$inferSelect, stats?: { invoices: number; spend: string | null }) {
  const { bankFingerprint: fp, ...rest } = v;
  return {
    ...rest,
    hasBankDetails: Boolean(fp),
    invoices: stats?.invoices ?? 0,
    spend: stats?.spend ?? '0',
  };
}

vendorRoutes.get('/', async (c) => {
  const rows = await db()
    .select({
      vendor: vendors,
      invoices: sql<number>`count(${invoices.id})::int`,
      spend: sql<string>`coalesce(sum(${invoices.total}) filter (where ${invoices.status} = 'EXPORTED'), 0)::text`,
    })
    .from(vendors)
    .leftJoin(invoices, eq(invoices.vendorId, vendors.id))
    .groupBy(vendors.id)
    .orderBy(vendors.name);
  return c.json(rows.map((r) => view(r.vendor, r)));
});

vendorRoutes.get('/:id', async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  const [v] = await db().select().from(vendors).where(eq(vendors.id, id));
  if (!v) throw notFound('Vendor');
  return c.json(view(v));
});

async function assertUniqueName(name: string, exceptId?: string) {
  const [dup] = await db()
    .select({ id: vendors.id })
    .from(vendors)
    .where(
      and(
        sql`lower(${vendors.name}) = lower(${name})`,
        exceptId ? ne(vendors.id, exceptId) : sql`true`,
      ),
    );
  if (dup) throw conflict(`A vendor called "${name}" already exists`);
}

vendorRoutes.post('/', requireAdmin, async (c) => {
  const input = await body(c, fields);
  await assertUniqueName(input.name);
  const [row] = await db()
    .insert(vendors)
    .values({
      name: input.name,
      aliases: input.aliases,
      taxId: input.taxId ?? null,
      requiresPo: input.requiresPo,
      currency: input.currency ?? null,
      email: input.email ?? null,
      avgTotal: input.avgTotal ?? '0',
      bankFingerprint: input.bankAccount ? bankFingerprint(input.bankAccount) : null,
      bankLast4: input.bankAccount ? last4(input.bankAccount) : null,
    })
    .returning();
  return c.json(view(row!), 201);
});

vendorRoutes.patch('/:id', requireAdmin, async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  const input = await body(
    c,
    fields.partial().extend({ clearBankDetails: z.boolean().optional() }),
  );
  if (input.name) await assertUniqueName(input.name, id);
  const { bankAccount, clearBankDetails, ...rest } = input;
  const patch: Partial<typeof vendors.$inferInsert> = { ...rest };
  if (bankAccount)
    Object.assign(patch, {
      bankFingerprint: bankFingerprint(bankAccount),
      bankLast4: last4(bankAccount),
    });
  if (clearBankDetails) Object.assign(patch, { bankFingerprint: null, bankLast4: null });
  const [row] = await db().update(vendors).set(patch).where(eq(vendors.id, id)).returning();
  if (!row) throw notFound('Vendor');
  return c.json(view(row));
});

vendorRoutes.delete('/:id', requireAdmin, async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  const [used] = await db()
    .select({ n: sql<number>`count(*)::int` })
    .from(invoices)
    .where(eq(invoices.vendorId, id));
  if ((used?.n ?? 0) > 0) throw conflict('This vendor has invoices; edit it instead of deleting');
  const [row] = await db().delete(vendors).where(eq(vendors.id, id)).returning({ id: vendors.id });
  if (!row) throw notFound('Vendor');
  return c.body(null, 204);
});
