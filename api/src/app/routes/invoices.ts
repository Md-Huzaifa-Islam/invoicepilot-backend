import { and, asc, desc, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';

import { db } from '../../db/client.js';
import {
  corrections,
  documents,
  exportAttempts,
  invoices,
  pipelineEvents,
  reviewActions,
  users,
  vendors,
} from '../../db/schema.js';
import {
  approve,
  duplicateCandidate,
  getRow,
  previewValidation,
  reject,
  retryExport,
  saveEdits,
} from '../../server/invoices.js';
import { FIELD_NAMES, INVOICE_STATUSES } from '../../server/types.js';
import type { AppEnv } from '../auth.js';
import { body, notFound, query, uuidParam, validate } from '../http.js';

export const invoiceRoutes = new Hono<AppEnv>();

const listQuery = z.object({
  status: z.enum(INVOICE_STATUSES).optional(),
  /** "review" = NEEDS_REVIEW + PENDING_ADMIN (the clerk's queue). */
  queue: z.enum(['review']).optional(),
  vendor: z.string().uuid().optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

invoiceRoutes.get('/', async (c) => {
  const q = query(c, listQuery);
  const where: SQL[] = [];
  if (q.status) where.push(eq(invoices.status, q.status));
  if (q.queue === 'review') where.push(inArray(invoices.status, ['NEEDS_REVIEW', 'PENDING_ADMIN']));
  if (q.vendor) where.push(eq(invoices.vendorId, q.vendor));
  if (q.q) {
    const like = `%${q.q.replace(/[%_]/g, '\\$&')}%`;
    where.push(
      or(
        ilike(invoices.invoiceNumber, like),
        ilike(vendors.name, like),
        ilike(documents.filename, like),
        sql`${invoices.fields}->'vendorName'->>'value' ilike ${like}`,
      )!,
    );
  }
  const filter = where.length ? and(...where) : undefined;
  const rows = await db()
    .select({
      id: invoices.id,
      status: invoices.status,
      invoiceNumber: invoices.invoiceNumber,
      invoiceDate: invoices.invoiceDate,
      dueDate: invoices.dueDate,
      total: invoices.total,
      currency: invoices.currency,
      overallConfidence: invoices.overallConfidence,
      reviewReasons: invoices.reviewReasons,
      ruleResults: invoices.ruleResults,
      extractedBy: invoices.extractedBy,
      createdAt: invoices.createdAt,
      updatedAt: invoices.updatedAt,
      vendorId: invoices.vendorId,
      vendorName: vendors.name,
      extractedVendor: sql<string | null>`${invoices.fields}->'vendorName'->>'value'`,
      filename: documents.filename,
      source: documents.source,
      senderEmail: documents.senderEmail,
      mime: documents.mime,
    })
    .from(invoices)
    .innerJoin(documents, eq(documents.id, invoices.documentId))
    .leftJoin(vendors, eq(vendors.id, invoices.vendorId))
    .where(filter)
    .orderBy(desc(invoices.createdAt))
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize);
  const [{ total } = { total: 0 }] = await db()
    .select({ total: sql<number>`count(*)::int` })
    .from(invoices)
    .innerJoin(documents, eq(documents.id, invoices.documentId))
    .leftJoin(vendors, eq(vendors.id, invoices.vendorId))
    .where(filter);
  const counts = await db()
    .select({ status: invoices.status, n: sql<number>`count(*)::int` })
    .from(invoices)
    .groupBy(invoices.status);
  return c.json({
    items: rows.map(({ ruleResults, ...r }) => ({
      ...r,
      vendor: r.vendorName ?? r.extractedVendor,
      newVendor: !r.vendorId,
      flags: (ruleResults ?? [])
        .filter((x) => !x.passed)
        .map((x) => ({ id: x.id, severity: x.severity, anomaly: !!x.anomaly })),
    })),
    total,
    page: q.page,
    pageSize: q.pageSize,
    counts: Object.fromEntries(counts.map((r) => [r.status, r.n])),
  });
});

invoiceRoutes.get('/:id', async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  const [row] = await db()
    .select({ invoice: invoices, document: documents, vendor: vendors })
    .from(invoices)
    .innerJoin(documents, eq(documents.id, invoices.documentId))
    .leftJoin(vendors, eq(vendors.id, invoices.vendorId))
    .where(eq(invoices.id, id));
  if (!row) throw notFound('Invoice');
  const [fixes, actions, events, exportsLog] = await Promise.all([
    db()
      .select({
        id: corrections.id,
        field: corrections.field,
        before: corrections.before,
        after: corrections.after,
        createdAt: corrections.createdAt,
        user: users.name,
      })
      .from(corrections)
      .leftJoin(users, eq(users.id, corrections.userId))
      .where(eq(corrections.invoiceId, id))
      .orderBy(asc(corrections.createdAt)),
    db()
      .select({
        id: reviewActions.id,
        action: reviewActions.action,
        reason: reviewActions.reason,
        createdAt: reviewActions.createdAt,
        user: users.name,
        role: users.role,
      })
      .from(reviewActions)
      .leftJoin(users, eq(users.id, reviewActions.userId))
      .where(eq(reviewActions.invoiceId, id))
      .orderBy(asc(reviewActions.createdAt)),
    db()
      .select()
      .from(pipelineEvents)
      .where(eq(pipelineEvents.invoiceId, id))
      .orderBy(asc(pipelineEvents.createdAt)),
    db()
      .select()
      .from(exportAttempts)
      .where(eq(exportAttempts.invoiceId, id))
      .orderBy(asc(exportAttempts.createdAt)),
  ]);
  const { invoice, document, vendor } = row;
  const relatedIds = [
    ...new Set(
      (invoice.ruleResults ?? []).map((r) => r.related?.invoiceId).filter((x): x is string => !!x),
    ),
  ];
  return c.json({
    ...invoice,
    document: {
      id: document.id,
      filename: document.filename,
      mime: document.mime,
      size: document.size,
      source: document.source,
      senderEmail: document.senderEmail,
      pages: document.pages,
      pageInfo: document.pageInfo,
      createdAt: document.createdAt,
    },
    vendor: vendor
      ? {
          id: vendor.id,
          name: vendor.name,
          requiresPo: vendor.requiresPo,
          avgTotal: vendor.avgTotal,
          invoiceCount: vendor.invoiceCount,
          bankLast4: vendor.bankLast4,
          taxId: vendor.taxId,
        }
      : null,
    fieldOrder: FIELD_NAMES,
    corrections: fixes,
    actions,
    events,
    exports: exportsLog,
    duplicateCandidateId: duplicateCandidate(invoice),
    relatedInvoiceIds: relatedIds,
  });
});

const editSchema = z.object({
  fields: z
    .record(z.enum(FIELD_NAMES), z.union([z.string().max(500), z.boolean(), z.null()]))
    .optional(),
  lineItems: z
    .array(
      z.object({
        description: z.string().max(500),
        qty: z.string().regex(/^-?\d+(\.\d+)?$/, 'Quantity must be a number'),
        unitPrice: z
          .string()
          .regex(/^-?\d+(\.\d{1,4})?$/, 'Unit price must be a number like 12.50'),
        amount: z.string().regex(/^-?\d+(\.\d{1,2})?$/, 'Amount must be a number like 12.50'),
      }),
    )
    .max(200)
    .optional(),
});

invoiceRoutes.patch('/:id', async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  const input = await body(c, editSchema);
  const result = await saveEdits(id, c.get('user'), input);
  return c.json({ ...result, invoice: await getRow(id) });
});

/** Live re-validation of unsaved edits (the review screen calls this as the user types). */
invoiceRoutes.post('/:id/validate', async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  return c.json(await previewValidation(id, await body(c, editSchema)));
});

invoiceRoutes.post('/:id/approve', async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  const input = await body(
    c,
    z.object({
      overrideReason: z.string().trim().max(500).optional(),
      createVendor: z.boolean().default(false),
    }),
  );
  return c.json(await approve(id, c.get('user'), input));
});

invoiceRoutes.post('/:id/reject', async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  const input = await body(
    c,
    z.object({ reason: z.string().trim().min(3, 'Give a reason').max(500) }),
  );
  return c.json(await reject(id, c.get('user'), input.reason));
});

invoiceRoutes.post('/:id/duplicate', async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  const input = await body(
    c,
    z.object({
      duplicateOfId: z.string().uuid().nullish(),
      reason: z.string().trim().max(500).optional(),
    }),
  );
  const inv = await getRow(id);
  const original = input.duplicateOfId ?? duplicateCandidate(inv);
  const reason = input.reason || (original ? 'Duplicate of an earlier invoice' : 'Duplicate');
  return c.json(await reject(id, c.get('user'), reason, original ?? null));
});

invoiceRoutes.post('/:id/retry-export', async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  return c.json(await retryExport(id, c.get('user')));
});
