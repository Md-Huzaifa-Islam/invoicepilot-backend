import { sql } from 'drizzle-orm';
import { Hono } from 'hono';

import { config } from '../../config.js';
import { db } from '../../db/client.js';

export const healthRoutes = new Hono();

healthRoutes.get('/health', (c) => c.json({ status: 'ok' }));

/** Readiness: the database must answer; extractor and n8n are reported, not required. */
healthRoutes.get('/ready', async (c) => {
  const probe = async (url: string) => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      return res.ok ? 'up' : `http ${res.status}`;
    } catch {
      return 'down';
    }
  };
  let database = 'up';
  try {
    await db().execute(sql`select 1`);
  } catch {
    database = 'down';
  }
  const [extractor, n8n] = await Promise.all([
    probe(`${config().EXTRACTOR_URL}/health`),
    probe(`${config().N8N_URL}/healthz`),
  ]);
  return c.json(
    { status: database === 'up' ? 'ok' : 'down', database, extractor, n8n },
    database === 'up' ? 200 : 503,
  );
});
