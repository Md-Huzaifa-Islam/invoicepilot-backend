import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { Hono } from 'hono';

import { config } from '../../config.js';
import { exportLog } from '../../server/invoices.js';
import type { AppEnv } from '../auth.js';
import { notFound } from '../http.js';

export const exportRoutes = new Hono<AppEnv>();

exportRoutes.get('/', async (c) => c.json(await exportLog(100)));

/** The CSV export file (default target), for download from the UI. */
exportRoutes.get('/csv', async (c) => {
  const data = await readFile(path.join(config().EXPORT_DIR, 'invoices.csv')).catch(() => null);
  if (!data) throw notFound('Export file (nothing exported yet)');
  return c.body(new Uint8Array(data), 200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': 'attachment; filename="invoices.csv"',
  });
});
