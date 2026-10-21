import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';

import { db } from '../../db/client.js';
import { documents, invoices } from '../../db/schema.js';
import { runExport } from '../../server/exports.js';
import {
  createDocument,
  event,
  getRow,
  markExported,
  markExportFailed,
  recordExtraction,
} from '../../server/invoices.js';
import { claim, finish, folderName, messageSchema, register } from '../../server/mailbox.js';
import { composeAndSend } from '../../server/notifications.js';
import { storage } from '../../server/storage.js';
import { extractionSchema } from '../../server/types.js';
import { requireInternal } from '../auth.js';
import { badRequest, body, HttpError, notFound, uuidParam, validate } from '../http.js';
import { readUpload } from '../upload.js';

/** Endpoints n8n calls (shared secret in `x-internal-secret`). */
export const internalRoutes = new Hono().use('*', requireInternal);

internalRoutes.post('/documents', async (c) => {
  const form = await c.req.parseBody();
  const file = form.file;
  if (!(file instanceof File)) throw badRequest('Send the invoice as multipart field "file"');
  const source = validate(z.enum(['UPLOAD', 'EMAIL']).default('UPLOAD'), form.source ?? undefined);
  const result = await createDocument({
    data: await readUpload(file),
    filename:
      typeof form.filename === 'string' && form.filename ? form.filename : file.name || 'invoice',
    mime: file.type,
    source,
    senderEmail: typeof form.senderEmail === 'string' && form.senderEmail ? form.senderEmail : null,
    messageId: typeof form.messageId === 'string' && form.messageId ? form.messageId : null,
  });
  // 200 + duplicate:true lets the workflow branch without treating it as an error.
  return c.json(result, result.duplicate ? 200 : 201);
});

internalRoutes.post('/invoices', async (c) => {
  const input = await body(
    c,
    z.object({ documentId: z.string().uuid(), extraction: extractionSchema }),
  );
  return c.json(await recordExtraction(input.documentId, input.extraction));
});

internalRoutes.post('/invoices/:id/events', async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  const input = await body(
    c,
    z.object({
      stage: z.string().min(1).max(40),
      status: z.enum(['ok', 'failed', 'info']),
      detail: z.record(z.unknown()).default({}),
    }),
  );
  const inv = await getRow(id);
  await event(db(), id, inv.documentId, input.stage, input.status, input.detail);
  // A failed extraction leaves the invoice FAILED (visible in the inbox, retryable by re-sending).
  if (
    input.stage === 'extracted' &&
    input.status === 'failed' &&
    ['RECEIVED', 'EXTRACTED'].includes(inv.status)
  ) {
    await db().update(invoices).set({ status: 'FAILED' }).where(eq(invoices.id, id));
  }
  return c.json({ ok: true });
});

const execution = z.object({
  executionId: z
    .union([z.string(), z.number()])
    .nullish()
    .transform((v) => (v == null ? null : String(v))),
});

internalRoutes.post('/invoices/:id/export', async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  const { executionId } = await body(c, execution);
  try {
    return c.json(await runExport(id, executionId));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    // n8n retries on non-2xx; 502 says "the export target failed", not "you sent a bad request".
    throw new HttpError(502, 'EXPORT_FAILED', (err as Error).message);
  }
});

internalRoutes.post('/invoices/:id/exported', async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  const input = await body(c, execution.extend({ ref: z.string().min(1).max(300) }));
  return c.json(await markExported(id, input.ref, input.executionId));
});

internalRoutes.post('/invoices/:id/export-failed', async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  const input = await body(
    c,
    execution.extend({ error: z.string().max(2000).default('unknown error') }),
  );
  return c.json(await markExportFailed(id, input.error, input.executionId));
});

internalRoutes.post('/notifications/:kind', async (c) => {
  const kind = validate(
    z.enum(['anomaly', 'due_soon', 'digest', 'workflow_error']),
    c.req.param('kind'),
  );
  const payload = await c.req.json().catch(() => ({}));
  return c.json(await composeAndSend(kind, payload));
});

/** Folder watcher (workflow 02): claim a new mailbox folder; returns the message + files. */
internalRoutes.post('/emails/claim', async (c) => {
  const { folder } = await body(c, z.object({ folder: folderName }));
  return c.json(await claim(folder));
});

/** IMAP (workflow 02b): log a real e-mail before its attachments are stored. */
internalRoutes.post('/emails/register', async (c) =>
  c.json(await register(await body(c, messageSchema))),
);

/** Moves a claimed mailbox folder to processed/ once its attachments are stored. */
internalRoutes.post('/emails/finish', async (c) => {
  const { folder } = await body(c, z.object({ folder: folderName }));
  return c.json(await finish(folder));
});

/** The stored file, for the processing sub-workflow (it only receives ids). */
internalRoutes.get('/documents/:id/file', async (c) => {
  const id = validate(uuidParam, c.req.param('id'));
  const [doc] = await db().select().from(documents).where(eq(documents.id, id));
  if (!doc) throw notFound('Document');
  const data = await storage().get(doc.storagePath);
  return c.body(new Uint8Array(data), 200, {
    'content-type': doc.mime,
    'content-disposition': `attachment; filename="${doc.filename.replace(/[^\w.\- ]/g, '_')}"`,
  });
});
