import os from 'node:os';
import path from 'node:path';

import { TEST_DATABASE_URL } from './test-env.js';

const tmp = path.join(os.tmpdir(), `invoicepilot-test-${process.pid}`);

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: TEST_DATABASE_URL,
  JWT_SECRET: 'test-secret-test-secret-test-secret-0123',
  INTERNAL_API_SECRET: 'test-internal-secret-0123',
  STORAGE_DIR: path.join(tmp, 'storage'),
  EXPORT_DIR: path.join(tmp, 'exports'),
  INBOX_DROP_DIR: path.join(tmp, 'inbox-drop'),
  N8N_API_KEY_FILE: path.join(tmp, 'n8n-api-key'),
  EXTRACTOR_URL: 'http://extractor.test',
  N8N_URL: 'http://n8n.test',
  LOGIN_RATE_LIMIT_PER_MINUTE: '1000',
  BUSINESS_TIMEZONE: 'UTC',
  NOTIFY_CHANNEL: 'dev',
});
