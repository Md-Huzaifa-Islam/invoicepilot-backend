import { Hono } from 'hono';

import { config } from '../../config.js';
import { getSettings, putSettings, settingsSchema } from '../../server/settings.js';
import { requireAdmin, type AppEnv } from '../auth.js';
import { body } from '../http.js';

export const settingsRoutes = new Hono<AppEnv>();

function integrations() {
  const c = config();
  return {
    extractorUrl: c.EXTRACTOR_URL,
    n8nEditorUrl: c.N8N_PUBLIC_URL,
    notifyChannel: c.NOTIFY_CHANNEL,
    googleSheetsConfigured: Boolean(
      c.GOOGLE_SERVICE_ACCOUNT_JSON && c.GOOGLE_SHEETS_SPREADSHEET_ID,
    ),
    storageDriver: c.STORAGE_DRIVER,
  };
}

settingsRoutes.get('/', async (c) =>
  c.json({ ...(await getSettings()), integrations: integrations() }),
);

settingsRoutes.put('/', requireAdmin, async (c) => {
  const patch = await body(c, settingsSchema.partial().strict());
  return c.json({ ...(await putSettings(patch)), integrations: integrations() });
});
