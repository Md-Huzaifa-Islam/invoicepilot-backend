import { timingSafeEqual } from 'node:crypto';

import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { createMiddleware } from 'hono/factory';
import { jwtVerify, SignJWT } from 'jose';

import { config } from '../config.js';
import { db } from '../db/client.js';
import { users } from '../db/schema.js';
import { HttpError } from './http.js';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: 'CLERK' | 'ADMIN';
}

export type AppEnv = { Variables: { user: AuthUser; requestId: string } };

const secret = () => new TextEncoder().encode(config().JWT_SECRET);
const ISSUER = 'invoicepilot-api';

export async function signToken(user: AuthUser): Promise<string> {
  return new SignJWT({ role: user.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime('12h')
    .setIssuer(ISSUER)
    .sign(secret());
}

/** Verifies the token and loads the user, so role changes apply immediately. */
export async function verifyToken(token: string): Promise<AuthUser | null> {
  const { payload } = await jwtVerify(token, secret(), { issuer: ISSUER, algorithms: ['HS256'] });
  if (!payload.sub) return null;
  const [row] = await db()
    .select({ id: users.id, email: users.email, name: users.name, role: users.role })
    .from(users)
    .where(eq(users.id, payload.sub));
  return row ?? null;
}

export const hashPassword = (password: string) => bcrypt.hash(password, 10);
export const checkPassword = (password: string, hash: string) => bcrypt.compare(password, hash);

/** Bearer-token auth; the web app keeps the token in its Auth.js session and forwards it. */
export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in required');
  const user = await verifyToken(token).catch(() => null);
  if (!user) throw new HttpError(401, 'UNAUTHENTICATED', 'Session expired, sign in again');
  c.set('user', user);
  await next();
});

export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (c.get('user').role !== 'ADMIN')
    throw new HttpError(403, 'FORBIDDEN', 'Finance admin role required');
  await next();
});

/** n8n → API calls carry the shared secret in `x-internal-secret`. */
export const requireInternal = createMiddleware(async (c, next) => {
  const given = Buffer.from(c.req.header('x-internal-secret') ?? '');
  const expected = Buffer.from(config().INTERNAL_API_SECRET);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new HttpError(401, 'UNAUTHENTICATED', 'Missing or wrong internal secret');
  }
  await next();
});
