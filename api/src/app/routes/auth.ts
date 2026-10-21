import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';

import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { users } from '../../db/schema.js';
import { checkPassword, requireAuth, signToken, type AppEnv } from '../auth.js';
import { body, HttpError } from '../http.js';
import { rateLimit } from '../rate-limit.js';

export const authRoutes = new Hono<AppEnv>();

authRoutes.post(
  '/login',
  rateLimit('login', () => config().LOGIN_RATE_LIMIT_PER_MINUTE),
  async (c) => {
    const input = await body(
      c,
      z.object({ email: z.string().email(), password: z.string().min(1).max(200) }),
    );
    const [user] = await db()
      .select()
      .from(users)
      .where(eq(sql`lower(${users.email})`, input.email.toLowerCase()));
    // Same answer and similar timing whether or not the account exists.
    const ok = await checkPassword(
      input.password,
      user?.passwordHash ?? '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvali',
    );
    if (!user || !ok) throw new HttpError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
    const auth = { id: user.id, email: user.email, name: user.name, role: user.role };
    return c.json({ token: await signToken(auth), user: auth });
  },
);

authRoutes.get('/me', requireAuth, (c) => c.json(c.get('user')));
