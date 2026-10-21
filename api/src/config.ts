import { z } from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().default(4060),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().url(),
  JWT_SECRET: z.string().min(32),
  /** Shared secret n8n sends as `x-internal-secret` (and the API sends to n8n webhooks). */
  INTERNAL_API_SECRET: z.string().min(16),
  APP_URL: z.string().url().default('http://localhost:3060'),
  CORS_ORIGINS: z.string().default('http://localhost:3060'),
  BUSINESS_TIMEZONE: z.string().default('UTC'),

  EXTRACTOR_URL: z.string().url().default('http://localhost:8060'),
  N8N_URL: z.string().url().default('http://localhost:5678'),
  /** Public editor URL for links in the UI. */
  N8N_PUBLIC_URL: z.string().url().default('http://localhost:5678'),
  /** n8n public-API key; read from N8N_API_KEY_FILE (written by n8n-setup) when not set. */
  N8N_API_KEY: z.string().optional(),
  N8N_API_KEY_FILE: z.string().default('/n8n-shared/api-key'),

  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_DIR: z.string().default('./storage'),
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_ENDPOINT: z.string().url().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  MAX_UPLOAD_MB: z.coerce.number().int().default(20),

  EXPORT_DIR: z.string().default('./exports'),
  GOOGLE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  GOOGLE_SHEETS_SPREADSHEET_ID: z.string().optional(),
  GOOGLE_SHEETS_RANGE: z.string().default('Invoices!A1'),

  NOTIFY_CHANNEL: z.enum(['dev', 'slack', 'email']).default('dev'),
  SLACK_WEBHOOK_URL: z.string().url().optional(),
  SMTP_URL: z.string().optional(),
  NOTIFY_EMAIL_TO: z.string().optional(),
  NOTIFY_EMAIL_FROM: z.string().default('InvoicePilot <noreply@invoicepilot.dev>'),

  /** Mock mailbox folder written by the email simulator and watched by n8n. */
  INBOX_DROP_DIR: z.string().default('../inbox-drop'),
  /** The same folder as mounted in the n8n container (paths handed to its file nodes). */
  N8N_INBOX_DROP_DIR: z.string().default('/inbox-drop'),
  LOGIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(10),
  /** Enables /api/dev/* and the email simulator (on unless explicitly disabled). */
  DEV_TOOLS: bool.default('true'),
});

export type Config = z.infer<typeof schema>;

function load(): Config {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${issues}`);
  }
  const c = parsed.data;
  if (c.STORAGE_DRIVER === 's3' && !c.S3_BUCKET)
    throw new Error('STORAGE_DRIVER=s3 needs S3_BUCKET');
  if (c.NOTIFY_CHANNEL === 'slack' && !c.SLACK_WEBHOOK_URL) {
    throw new Error('NOTIFY_CHANNEL=slack needs SLACK_WEBHOOK_URL');
  }
  if (c.NOTIFY_CHANNEL === 'email' && (!c.SMTP_URL || !c.NOTIFY_EMAIL_TO)) {
    throw new Error('NOTIFY_CHANNEL=email needs SMTP_URL and NOTIFY_EMAIL_TO');
  }
  return c;
}

let cached: Config | undefined;

export function config(): Config {
  cached ??= load();
  return cached;
}

/** Tests change env between files; this forces a re-read. */
export function resetConfig(): void {
  cached = undefined;
}
