import { rename, mkdir } from 'node:fs/promises';
import path from 'node:path';

import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';

import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { emailMessages, invoices } from '../../db/schema.js';
import { runExport } from '../../server/exports.js';
import {
  createDocument,
  event,
  getRow,
  markExported,
  markExportFailed,
  recordExtraction,
} from '../../server/invoices.js';
import { composeAndSend } from '../../server/notifications.js';
import { extractionSchema } from '../../server/types.js';
import { requireInternal } from '../auth.js';
import { badRequest, body, HttpError, uuidParam, validate } from '../http.js';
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

const attachmentLog = z.object({
  filename: z.string(),
  outcome: z.string(),
  documentId: z.string().uuid().nullish(),
  invoiceId: z.string().uuid().nullish(),
});

/** Logs an e-mail and moves its mock-mailbox folder to processed/. */
internalRoutes.post('/emails', async (c) => {
  const input = await body(
    c,
    z.object({
      messageId: z.string().min(1).max(300),
      from: z.string().min(1).max(300),
      subject: z.string().max(500).default(''),
      attachments: z.array(attachmentLog).default([]),
      folder: z
        .string()
        .regex(/^[A-Za-z0-9._-]+$/)
        .nullish(),
    }),
  );
  await db()
    .insert(emailMessages)
    .values({
      messageId: input.messageId,
      fromAddress: input.from,
      subject: input.subject,
      attachments: input.attachments.map((a) => ({
        filename: a.filename,
        outcome: a.outcome,
        documentId: a.documentId ?? undefined,
        invoiceId: a.invoiceId ?? undefined,
      })),
    })
    .onConflictDoUpdate({
      target: emailMessages.messageId,
      set: { attachments: input.attachments as never },
    });
  if (input.folder) {
    const root = path.resolve(config().INBOX_DROP_DIR);
    await mkdir(path.join(root, 'processed'), { recursive: true });
    await rename(
      path.join(root, 'incoming', input.folder),
      path.join(root, 'processed', input.folder),
    ).catch(
      () => undefined, // already moved (a re-run) or a real IMAP message without a folder
    );
  }
  return c.json({ ok: true });
});
