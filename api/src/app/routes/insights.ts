import { desc } from 'drizzle-orm';
import { Hono } from 'hono';

import { db } from '../../db/client.js';
import { emailMessages, notifications } from '../../db/schema.js';
import { dashboard } from '../../server/dashboard.js';
import type { AppEnv } from '../auth.js';

export const insightRoutes = new Hono<AppEnv>();

insightRoutes.get('/dashboard', async (c) => c.json(await dashboard()));

/** Dev inbox: every notification as delivered (the mock channel stores them only here). */
insightRoutes.get('/dev/notifications', async (c) =>
  c.json(await db().select().from(notifications).orderBy(desc(notifications.createdAt)).limit(200)),
);

/** E-mail intake log (sender, subject, what happened to each attachment). */
insightRoutes.get('/emails', async (c) =>
  c.json(
    await db().select().from(emailMessages).orderBy(desc(emailMessages.receivedAt)).limit(100),
  ),
);
