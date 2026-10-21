import { Hono } from 'hono';

import { logger } from '../../lib/logger.js';
import { callWebhook, N8nUnavailable, WEBHOOKS } from '../../server/n8n.js';
import type { AppEnv } from '../auth.js';
import { badRequest, HttpError } from '../http.js';
import { readUpload } from '../upload.js';

export const uploadRoutes = new Hono<AppEnv>();

const MAX_FILES = 20;

/**
 * Upload → n8n's intake webhook, one call per file. The workflow stores the file through the
 * internal API (hash check) and answers with the new invoice id or the original it duplicates;
 * extraction continues inside n8n after that answer.
 */
uploadRoutes.post('/', async (c) => {
  const form = await c.req.parseBody({ all: true });
  const raw = form['files'] ?? form['file'];
  const files = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter(
    (f): f is File => f instanceof File,
  );
  if (files.length === 0) throw badRequest('Choose at least one PDF or image');
  if (files.length > MAX_FILES) throw badRequest(`Upload at most ${MAX_FILES} files at once`);
  const user = c.get('user');
  const results = [];
  for (const file of files) {
    const data = await readUpload(file);
    const body = new FormData();
    body.append(
      'file',
      new Blob([new Uint8Array(data)], { type: file.type || 'application/octet-stream' }),
      file.name,
    );
    body.append('filename', file.name);
    body.append('uploadedBy', user.email);
    let res: Response;
    try {
      res = await callWebhook(WEBHOOKS.upload, { method: 'POST', body });
    } catch (err) {
      if (err instanceof N8nUnavailable) {
        throw new HttpError(
          503,
          'N8N_UNAVAILABLE',
          'The intake workflow (n8n) is not reachable. Is the n8n container running?',
        );
      }
      throw err;
    }
    const text = await res.text();
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      logger.warn(
        { status: res.status, text: text.slice(0, 200) },
        'unexpected intake webhook answer',
      );
    }
    if (!res.ok) {
      results.push({
        filename: file.name,
        ok: false,
        error: (payload.message as string) ?? `Intake failed (${res.status})`,
      });
    } else {
      results.push({ filename: file.name, ok: true, ...payload });
    }
  }
  return c.json({ results });
});
