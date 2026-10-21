import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { Hono } from 'hono';
import { z } from 'zod';

import { config } from '../../config.js';
import type { AppEnv } from '../auth.js';
import { badRequest, validate } from '../http.js';
import { readUpload } from '../upload.js';

export const emailSimulatorRoutes = new Hono<AppEnv>();

const MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};
const root = () => path.resolve(config().INBOX_DROP_DIR);
const safeName = (name: string) =>
  path
    .basename(name)
    .replace(/[^\w.-]/g, '_')
    .slice(0, 120) || 'attachment';

/** The demo invoices waiting in inbox-drop/pending. */
emailSimulatorRoutes.get('/pending', async (c) => {
  const dir = path.join(root(), 'pending');
  const names = (await readdir(dir).catch(() => [] as string[]))
    .filter((n) => !n.startsWith('.'))
    .sort();
  const files = await Promise.all(
    names.map(async (name) => ({
      name,
      size: (await stat(path.join(dir, name))).size,
      mime: MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream',
    })),
  );
  return c.json(files);
});

/**
 * "Sends" an e-mail into the mock mailbox: a folder in inbox-drop/incoming with the attachments
 * and message.json, which n8n's folder watcher (workflow 02) picks up.
 */
emailSimulatorRoutes.post('/send', async (c) => {
  const form = await c.req.parseBody({ all: true });
  const one = (v: unknown) => (Array.isArray(v) ? v[0] : v);
  const from = validate(z.string().trim().email('Enter a sender address'), one(form.from));
  const subject = validate(
    z.string().trim().max(200).default('Invoice'),
    one(form.subject) || undefined,
  );
  const text = validate(z.string().max(5000).default(''), one(form.body) ?? undefined);
  const pending = ([] as unknown[])
    .concat(form.pending ?? [])
    .filter((x): x is string => typeof x === 'string');
  const uploads = ([] as unknown[])
    .concat(form.files ?? [])
    .filter((f): f is File => f instanceof File);
  if (pending.length + uploads.length === 0) throw badRequest('Attach at least one file');

  const messageId = `<${randomUUID()}@simulator.invoicepilot.dev>`;
  const folder = `${new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 14)}-${randomUUID().slice(0, 8)}`;
  // Written in .staging/ and renamed into incoming/ in one step: the watcher sees one new
  // folder, complete with message.json.
  const dir = path.join(root(), '.staging', folder);
  await mkdir(dir, { recursive: true });
  const attachments: { filename: string; contentType: string; file: string }[] = [];
  for (const name of pending) {
    const src = path.join(root(), 'pending', safeName(name));
    const data = await import('node:fs/promises').then((fs) => fs.readFile(src)).catch(() => null);
    if (!data) throw badRequest(`No pending invoice called ${name}`);
    const file = safeName(name);
    await writeFile(path.join(dir, file), data);
    attachments.push({
      filename: file,
      contentType: MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      file,
    });
  }
  for (const upload of uploads) {
    const file = safeName(upload.name);
    await writeFile(path.join(dir, file), await readUpload(upload));
    attachments.push({
      filename: file,
      contentType: upload.type || 'application/octet-stream',
      file,
    });
  }
  const message = {
    messageId,
    from,
    subject,
    text,
    receivedAt: new Date().toISOString(),
    folder,
    attachments,
  };
  await writeFile(path.join(dir, 'message.json'), JSON.stringify(message, null, 2));
  await mkdir(path.join(root(), 'incoming'), { recursive: true });
  await rename(dir, path.join(root(), 'incoming', folder));
  return c.json({ messageId, folder, attachments: attachments.map((a) => a.filename) }, 201);
});
