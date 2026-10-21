import { readFile } from 'node:fs/promises';

import { config } from '../config.js';
import { logger } from '../lib/logger.js';

/** Production webhook paths of the shipped workflows (see n8n/workflows). */
export const WEBHOOKS = {
  upload: 'intake-upload',
  exportApproved: 'export-approved',
  anomaly: 'notify-anomaly',
} as const;

export class N8nUnavailable extends Error {}

export type WebhookCaller = (path: string, init: RequestInit) => Promise<Response>;

const defaultCaller: WebhookCaller = (path, init) =>
  fetch(`${config().N8N_URL}/webhook/${path}`, {
    ...init,
    headers: {
      ...(init.headers as Record<string, string>),
      'x-internal-secret': config().INTERNAL_API_SECRET,
    },
    signal: AbortSignal.timeout(60_000),
  });

let caller = defaultCaller;

/** Tests replace the transport; production posts to n8n's webhook URLs. */
export function setWebhookCaller(fn: WebhookCaller | undefined): void {
  caller = fn ?? defaultCaller;
}

export async function callWebhook(path: string, init: RequestInit): Promise<Response> {
  try {
    return await caller(path, init);
  } catch (err) {
    logger.warn({ err, path }, 'n8n webhook unreachable');
    throw new N8nUnavailable(`n8n is not reachable (${(err as Error).message})`);
  }
}

/** Fire-and-forget JSON trigger (export, anomaly). Failures are logged, not thrown. */
export async function trigger(path: string, payload: unknown): Promise<boolean> {
  try {
    const res = await callWebhook(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) logger.warn({ path, status: res.status }, 'n8n webhook rejected the trigger');
    return res.ok;
  } catch {
    return false;
  }
}

async function apiKey(): Promise<string | null> {
  const c = config();
  if (c.N8N_API_KEY) return c.N8N_API_KEY;
  try {
    return (await readFile(c.N8N_API_KEY_FILE, 'utf8')).trim() || null;
  } catch {
    return null;
  }
}

/** GET on n8n's public API (workflows, executions). */
export async function n8nApi<T>(path: string): Promise<T> {
  const key = await apiKey();
  if (!key) throw new N8nUnavailable('No n8n API key yet (n8n-setup writes it on first start)');
  let res: Response;
  try {
    res = await fetch(`${config().N8N_URL}/api/v1${path}`, {
      headers: { 'X-N8N-API-KEY': key, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new N8nUnavailable(`n8n is not reachable (${(err as Error).message})`);
  }
  if (!res.ok) throw new N8nUnavailable(`n8n API answered ${res.status}`);
  return (await res.json()) as T;
}
