import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';

import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { documents } from '../../db/schema.js';
import { logger } from '../../lib/logger.js';
import { storage } from '../../server/storage.js';
import type { AppEnv } from '../auth.js';
import { HttpError, notFound, uuidParam, validate } from '../http.js';

export const documentRoutes = new Hono<AppEnv>();

const RENDER_WIDTH = 1400;

async function load(id: string) {
  const [doc] = await db().select().from(documents).where(eq(documents.id, id));
  if (!doc) throw notFound('Document');
  return doc;
}

documentRoutes.get('/:id/file', async (c) => {
  const doc = await load(validate(uuidParam, c.req.param('id')));
  const data = await storage().get(doc.storagePath);
  return c.body(new Uint8Array(data), 200, {
    'content-type': doc.mime,
    'content-disposition': `inline; filename="${doc.filename.replace(/[^\w.\- ]/g, '_')}"`,
    'cache-control': 'private, max-age=3600',
  });
});

/** Page n as PNG, straightened exactly like the extraction (so boxes line up); cached. */
documentRoutes.get('/:id/pages/:page', async (c) => {
  const doc = await load(validate(uuidParam, c.req.param('id')));
  const page = validate(z.coerce.number().int().min(0).max(500), c.req.param('page'));
  const rotation = doc.pageInfo?.[page]?.rotation ?? 0;
  if (doc.pages !== null && page >= doc.pages) throw notFound('Page');
  const key = `renders/${doc.id}/${page}-${RENDER_WIDTH}-${rotation}.png`;
  let png = await storage()
    .get(key)
    .catch(() => null);
  if (!png) {
    const form = new FormData();
    const data = await storage().get(doc.storagePath);
    form.append('file', new Blob([new Uint8Array(data)], { type: doc.mime }), doc.filename);
    form.append('page', String(page));
    form.append('rotation', String(rotation));
    form.append('width', String(RENDER_WIDTH));
    const res = await fetch(`${config().EXTRACTOR_URL}/render`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30_000),
    }).catch((err: Error) => {
      logger.warn({ err }, 'extractor unreachable for render');
      throw new HttpError(503, 'EXTRACTOR_UNAVAILABLE', 'The page renderer is not reachable');
    });
    if (res.status === 404) throw notFound('Page');
    if (!res.ok) throw new HttpError(502, 'RENDER_FAILED', `Rendering failed (${res.status})`);
    png = Buffer.from(await res.arrayBuffer());
    await storage().put(key, png, 'image/png');
  }
  return c.body(new Uint8Array(png), 200, {
    'content-type': 'image/png',
    'cache-control': 'private, max-age=86400',
  });
});
