import { randomUUID } from 'node:crypto';

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';

import { config } from '../config.js';
import { logger } from '../lib/logger.js';
import { requireAuth, type AppEnv } from './auth.js';
import { HttpError } from './http.js';
import { authRoutes } from './routes/auth.js';
import { documentRoutes } from './routes/documents.js';
import { emailSimulatorRoutes } from './routes/email-simulator.js';
import { exportRoutes } from './routes/exports.js';
import { healthRoutes } from './routes/health.js';
import { insightRoutes } from './routes/insights.js';
import { internalRoutes } from './routes/internal.js';
import { invoiceRoutes } from './routes/invoices.js';
import { settingsRoutes } from './routes/settings.js';
import { uploadRoutes } from './routes/upload.js';
import { vendorRoutes } from './routes/vendors.js';
import { workflowRoutes } from './routes/workflows.js';

export function createApp() {
  const app = new Hono<AppEnv>();
  const origins = config()
    .CORS_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.use('*', async (c, next) => {
    const requestId = c.req.header('x-request-id') ?? randomUUID();
    c.set('requestId', requestId);
    c.header('x-request-id', requestId);
    const started = performance.now();
    await next();
    logger.info(
      {
        requestId,
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        ms: Math.round(performance.now() - started),
      },
      'request',
    );
  });
  app.use('*', secureHeaders({ crossOriginResourcePolicy: 'same-site' }));
  app.use('/api/*', async (c, next) => {
    if (c.req.path.startsWith('/api/internal/')) return next();
    return cors({ origin: origins, credentials: false, exposeHeaders: ['x-request-id'] })(c, next);
  });
  // Uploads are multipart; allow 20 files of MAX_UPLOAD_MB plus some slack.
  app.use(
    '/api/*',
    bodyLimit({
      maxSize: (config().MAX_UPLOAD_MB + 1) * 1024 * 1024 * 20,
      onError: (c) => c.json({ error: { code: 'TOO_LARGE', message: 'Request too large' } }, 413),
    }),
  );

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json(
        { error: { code: err.code, message: err.message, details: err.details } },
        err.status,
      );
    }
    logger.error({ err, requestId: c.get('requestId'), path: c.req.path }, 'unhandled error');
    return c.json({ error: { code: 'INTERNAL', message: 'Something went wrong' } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }, 404));

  app.route('/api', healthRoutes);
  app.route('/api/auth', authRoutes);
  app.route('/api/internal', internalRoutes);

  const authed = new Hono<AppEnv>()
    .use('*', requireAuth)
    .route('/upload', uploadRoutes)
    .route('/invoices', invoiceRoutes)
    .route('/documents', documentRoutes)
    .route('/vendors', vendorRoutes)
    .route('/settings', settingsRoutes)
    .route('/workflows', workflowRoutes)
    .route('/exports', exportRoutes)
    .route('/', insightRoutes);
  if (config().DEV_TOOLS) authed.route('/email-simulator', emailSimulatorRoutes);
  app.route('/api', authed);
  return app;
}

export type App = ReturnType<typeof createApp>;
