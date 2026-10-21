import { createMiddleware } from 'hono/factory';

import { HttpError } from './http.js';

const windows = new Map<string, { minute: number; count: number }>();

/** Fixed one-minute window per IP, in memory (the API runs as a single process). */
export function rateLimit(name: string, perMinute: () => number) {
  return createMiddleware(async (c, next) => {
    const ip =
      c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
      c.req.header('x-real-ip') ??
      'local';
    const key = `${name}:${ip}`;
    const minute = Math.floor(Date.now() / 60_000);
    const w = windows.get(key);
    const entry = w && w.minute === minute ? w : { minute, count: 0 };
    entry.count += 1;
    windows.set(key, entry);
    if (windows.size > 10_000) {
      for (const [k, v] of windows) if (v.minute !== minute) windows.delete(k);
    }
    if (entry.count > perMinute()) {
      c.header('Retry-After', '60');
      throw new HttpError(429, 'RATE_LIMITED', 'Too many attempts, try again in a minute');
    }
    await next();
  });
}
