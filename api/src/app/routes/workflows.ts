import { Hono } from 'hono';

import { config } from '../../config.js';
import { n8nApi, N8nUnavailable } from '../../server/n8n.js';
import type { AppEnv } from '../auth.js';

export const workflowRoutes = new Hono<AppEnv>();

interface N8nWorkflow {
  id: string;
  name: string;
  active: boolean;
  updatedAt: string;
  nodes?: { type: string }[];
  tags?: { name: string }[];
}
interface N8nExecution {
  id: string;
  workflowId: string;
  status: string;
  mode: string;
  startedAt: string;
  stoppedAt: string | null;
  retryOf: string | null;
}

/** What each shipped workflow does (shown on /workflows). */
export const DESCRIPTIONS: Record<string, string> = {
  ipIntakeUpload01:
    'Upload webhook → store the file (hash check) → answer the app → extract → validate in the app → branch on the result.',
  ipIntakeEmail002:
    'Watches the mock mailbox folder (/inbox-drop/incoming): splits attachments, ignores non-invoices, logs the sender, runs each through the same processing sub-flow.',
  ipIntakeImap0002:
    'Real mailbox version of 02 (IMAP trigger). Inactive until you add IMAP credentials in n8n.',
  ipExport00000003:
    'Approved invoice → export (CSV by default, Google Sheets optional) with 3 retries → mark EXPORTED, or mark FAILED and notify.',
  ipNotify00000004:
    'Anomaly alerts (webhook), invoices due within 3 days (hourly) and the daily digest (08:00).',
  ipProcessDoc0010:
    'Shared sub-flow: extractor /extract → POST results to the app (validation + routing) → anomaly branch.',
  ipErrorHandler99:
    'Error workflow for all the others: logs the failure on the invoice timeline and notifies.',
};

workflowRoutes.get('/', async (c) => {
  const editor = config().N8N_PUBLIC_URL;
  try {
    const [wf, ex] = await Promise.all([
      n8nApi<{ data: N8nWorkflow[] }>('/workflows?limit=100'),
      n8nApi<{ data: N8nExecution[] }>('/executions?limit=20'),
    ]);
    const names = new Map(wf.data.map((w) => [w.id, w.name]));
    return c.json({
      available: true,
      editorUrl: editor,
      workflows: wf.data
        .map((w) => ({
          id: w.id,
          name: w.name,
          active: w.active,
          updatedAt: w.updatedAt,
          nodes: w.nodes?.length ?? 0,
          description: DESCRIPTIONS[w.id] ?? '',
          url: `${editor}/workflow/${w.id}`,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      executions: ex.data.map((e) => ({
        id: e.id,
        workflowId: e.workflowId,
        workflowName: names.get(e.workflowId) ?? e.workflowId,
        status: e.status,
        mode: e.mode,
        startedAt: e.startedAt,
        stoppedAt: e.stoppedAt,
        durationMs: e.stoppedAt ? Date.parse(e.stoppedAt) - Date.parse(e.startedAt) : null,
        retryOf: e.retryOf,
        url: `${editor}/workflow/${e.workflowId}/executions/${e.id}`,
      })),
    });
  } catch (err) {
    if (err instanceof N8nUnavailable) {
      return c.json({
        available: false,
        editorUrl: editor,
        error: err.message,
        workflows: [],
        executions: [],
      });
    }
    throw err;
  }
});

/** Spec path: GET /api/workflows/executions. */
workflowRoutes.get('/executions', async (c) => {
  try {
    return c.json(await n8nApi<unknown>('/executions?limit=20'));
  } catch (err) {
    if (err instanceof N8nUnavailable) return c.json({ data: [], error: err.message }, 503);
    throw err;
  }
});
