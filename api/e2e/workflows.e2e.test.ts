/**
 * Spec §10 "n8n": the workflow JSON validates, and the real stack takes an uploaded invoice from
 * the n8n webhook to EXTRACTED/NEEDS_REVIEW. Also covers e-mail intake, export and the failed-
 * export path. Needs `make up && make seed`; it changes demo data, so re-seed afterwards.
 */
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

const API = process.env.E2E_API_URL ?? 'http://localhost:4060';
const N8N = process.env.E2E_N8N_URL ?? 'http://localhost:5678';
const SECRET = process.env.INTERNAL_API_SECRET ?? 'dev-only-internal-secret-change-me';
const ROOT = path.resolve(import.meta.dirname, '../..');
const WORKFLOWS = path.join(ROOT, 'n8n/workflows');
const SEED = path.join(ROOT, 'seed/output');

// --- schema check -------------------------------------------------------------------------

const node = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.string().regex(/^n8n-nodes-base\.[A-Za-z]+$/),
  typeVersion: z.number().positive(),
  position: z.tuple([z.number(), z.number()]),
  parameters: z.record(z.unknown()),
  credentials: z.record(z.object({ id: z.string(), name: z.string() })).optional(),
  webhookId: z.string().uuid().optional(),
});
const workflow = z.object({
  id: z.string().regex(/^[A-Za-z0-9]{16}$/, 'n8n ids are 16 alphanumeric characters'),
  name: z.string().min(1),
  active: z.boolean(),
  nodes: z.array(node).min(2),
  connections: z.record(
    z.object({
      main: z.array(
        z.array(z.object({ node: z.string(), type: z.literal('main'), index: z.number().int() })),
      ),
    }),
  ),
  settings: z
    .object({ executionOrder: z.literal('v1'), errorWorkflow: z.string().optional() })
    .passthrough(),
});
type Workflow = z.infer<typeof workflow>;

async function loadWorkflows(): Promise<{ file: string; wf: Workflow }[]> {
  const files = (await readdir(WORKFLOWS)).filter((f) => f.endsWith('.json')).sort();
  return Promise.all(
    files.map(async (file) => ({
      file,
      wf: workflow.parse(JSON.parse(await readFile(path.join(WORKFLOWS, file), 'utf8'))),
    })),
  );
}

describe('workflow JSON', () => {
  it('every file is a valid, self-consistent n8n workflow', async () => {
    const all = await loadWorkflows();
    expect(all.map((w) => w.file)).toEqual([
      '01-intake-upload.json',
      '02-intake-email.json',
      '02b-intake-email-imap.json',
      '03-export-approved.json',
      '04-notifications.json',
      '10-process-document.json',
      '99-error-handler.json',
    ]);
    const ids = new Set(all.map((w) => w.wf.id));
    expect(ids.size).toBe(all.length);
    for (const { file, wf } of all) {
      const names = new Set(wf.nodes.map((n) => n.name));
      expect(names.size, `${file}: duplicate node names`).toBe(wf.nodes.length);
      for (const [from, out] of Object.entries(wf.connections)) {
        expect(names.has(from), `${file}: connection from unknown node ${from}`).toBe(true);
        for (const target of out.main.flat())
          expect(names.has(target.node), `${file}: connection to unknown node ${target.node}`).toBe(
            true,
          );
      }
      // Every non-note node is reachable from a trigger.
      const triggers = wf.nodes
        .filter((n) => /Trigger$|\.webhook$|\.emailReadImap$/.test(n.type))
        .map((n) => n.name);
      expect(triggers.length, `${file}: no trigger`).toBeGreaterThan(0);
      const seen = new Set(triggers);
      const queue = [...triggers];
      while (queue.length) {
        for (const t of wf.connections[queue.shift()!]?.main.flat() ?? []) {
          if (seen.has(t.node)) continue;
          seen.add(t.node);
          queue.push(t.node);
        }
      }
      const unreachable = wf.nodes
        .filter((n) => n.type !== 'n8n-nodes-base.stickyNote' && !seen.has(n.name))
        .map((n) => n.name);
      expect(unreachable, `${file}: unreachable nodes`).toEqual([]);
      // Error handling and auth.
      if (wf.id !== 'ipErrorHandler99')
        expect(wf.settings.errorWorkflow, file).toBe('ipErrorHandler99');
      for (const n of wf.nodes) {
        if (n.type === 'n8n-nodes-base.webhook') {
          expect(n.parameters.authentication, `${file}: ${n.name}`).toBe('headerAuth');
          expect(n.credentials?.httpHeaderAuth?.id).toBe('ipInternalSecret');
        }
        if (
          n.type === 'n8n-nodes-base.httpRequest' &&
          String(n.parameters.url).includes('API_BASE_URL')
        ) {
          expect(
            n.credentials?.httpHeaderAuth?.id,
            `${file}: ${n.name} calls the app without the secret`,
          ).toBe('ipInternalSecret');
        }
        if (n.type === 'n8n-nodes-base.executeWorkflow') {
          const target = (n.parameters.workflowId as { value: string }).value;
          expect(ids.has(target), `${file}: ${n.name} calls unknown workflow ${target}`).toBe(true);
        }
      }
    }
  });
});

// --- live stack ---------------------------------------------------------------------------

let token = '';
let adminToken = '';

async function api<T = unknown>(
  method: string,
  url: string,
  body?: unknown,
  as = token,
): Promise<T> {
  const res = await fetch(`${API}${url}`, {
    method,
    headers: {
      authorization: `Bearer ${as}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => null)) as T;
  if (!res.ok) throw new Error(`${method} ${url} → ${res.status} ${JSON.stringify(json)}`);
  return json;
}

const login = async (email: string) =>
  (
    await (
      await fetch(`${API}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'Demo1234!' }),
      })
    ).json()
  ).token as string;

interface Detail {
  id: string;
  status: string;
  ruleResults: { id: string; passed: boolean }[];
  events: { stage: string; status: string }[];
  exportedRef: string | null;
}

async function until<T>(
  fn: () => Promise<T | null | undefined | false>,
  what: string,
  ms = 60_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const manifest = async () =>
  JSON.parse(await readFile(path.join(SEED, 'manifest.json'), 'utf8')) as {
    invoices: { key: string; file: string; mime: string; group: string }[];
  };

async function uploadToN8n(key: string) {
  const m = await manifest();
  const e = m.invoices.find((x) => x.key === key)!;
  const form = new FormData();
  form.append(
    'file',
    new Blob([await readFile(path.join(SEED, 'files', e.file))], { type: e.mime }),
    e.file,
  );
  form.append('filename', e.file);
  const res = await fetch(`${N8N}/webhook/intake-upload`, {
    method: 'POST',
    headers: { 'x-internal-secret': SECRET },
    body: form,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { duplicate: boolean; invoiceId: string };
}

beforeAll(async () => {
  token = await login('clerk@invoicepilot.dev');
  adminToken = await login('admin@invoicepilot.dev');
  expect(token, 'seeded users missing: run make seed').toBeTruthy();
});

describe('live stack', () => {
  it('n8n imported and published the shipped workflows', async () => {
    const res = await api<{ available: boolean; workflows: { id: string; active: boolean }[] }>(
      'GET',
      '/api/workflows',
    );
    expect(res.available).toBe(true);
    const all = await loadWorkflows();
    for (const { wf } of all) {
      expect(
        res.workflows.find((w) => w.id === wf.id),
        wf.name,
      ).toMatchObject({ active: wf.active });
    }
  });

  it('the webhook rejects calls without the shared secret', async () => {
    const res = await fetch(`${N8N}/webhook/intake-upload`, {
      method: 'POST',
      body: new FormData(),
    });
    expect(res.status).toBe(403);
  });

  it('upload webhook → extractor → app: the bank-change invoice reaches NEEDS_REVIEW', async () => {
    const { invoiceId, duplicate } = await uploadToN8n('BP-5');
    expect(duplicate).toBe(false);
    const inv = await until(async () => {
      const d = await api<Detail>('GET', `/api/invoices/${invoiceId}`);
      return ['EXTRACTED', 'NEEDS_REVIEW'].includes(d.status) && d;
    }, 'BP-5 extracted');
    expect(inv.status).toBe('NEEDS_REVIEW');
    expect(inv.ruleResults.find((r) => r.id === 'bank_details_changed')?.passed).toBe(false);
    expect(inv.events.map((e) => e.stage)).toEqual(
      expect.arrayContaining(['received', 'extracted', 'validated']),
    );
    // Workflow 10 sent the anomaly to 04, which delivered it to the dev inbox.
    await until(async () => {
      const notes = await api<{ kind: string; invoiceId: string }[]>(
        'GET',
        '/api/dev/notifications',
      );
      return notes.some((n) => n.kind === 'anomaly' && n.invoiceId === invoiceId);
    }, 'anomaly notification');
  });

  it('the same file again is rejected as a duplicate with a link to the original', async () => {
    const first = await uploadToN8n('BP-5');
    expect(first).toMatchObject({ duplicate: true });
  });

  it('e-mail intake: the simulator drops a message, n8n stores the PDF and ignores the rest', async () => {
    const form = new FormData();
    form.append('from', 'orders@orbitprint.example');
    form.append('subject', 'Invoice ORB');
    const pending = await api<{ name: string }[]>('GET', '/api/email-simulator/pending');
    const orb = pending.find((p) => p.name.startsWith('or-'))!;
    form.append('pending', orb.name);
    form.append('files', new Blob(['not an invoice']), 'notes.txt');
    const res = await fetch(`${API}/api/email-simulator/send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    const sent = (await res.json()) as { messageId: string };
    const email = await until(async () => {
      const log = await api<
        {
          messageId: string;
          attachments: { filename: string; outcome: string; invoiceId?: string }[];
        }[]
      >('GET', '/api/emails');
      const m = log.find((x) => x.messageId === sent.messageId);
      return m && m.attachments.every((a) => a.outcome !== 'queued') && m;
    }, 'e-mail processed');
    expect(email.attachments.find((a) => a.filename === 'notes.txt')!.outcome).toContain('ignored');
    const inv = email.attachments.find((a) => a.filename === orb.name)!;
    await until(async () => {
      const d = await api<Detail>('GET', `/api/invoices/${inv.invoiceId}`);
      return d.status !== 'RECEIVED' && d.status !== 'EXTRACTED' && d;
    }, 'e-mailed invoice routed');
  });

  it('approve → workflow 03 exports to the CSV; a failing target retries, fails and notifies', async () => {
    // A fresh needs-review invoice: the scanned Maple Leaf one.
    const { invoiceId } = await uploadToN8n('ML-5');
    await until(
      async () =>
        (await api<Detail>('GET', `/api/invoices/${invoiceId}`)).status === 'NEEDS_REVIEW',
      'ML-5 in review',
    );

    await api('PUT', '/api/settings', { simulateExportFailure: true }, adminToken);
    try {
      await api('POST', `/api/invoices/${invoiceId}/approve`, { overrideReason: 'e2e' });
      const failed = await until(
        async () => {
          const d = await api<Detail>('GET', `/api/invoices/${invoiceId}`);
          return d.status === 'FAILED' && d;
        },
        'export failed after retries',
        90_000,
      );
      expect(
        failed.events.filter((e) => e.stage === 'exported' && e.status === 'failed'),
      ).toHaveLength(1);
      const log = await api<{ invoiceId: string; status: string }[]>('GET', '/api/exports');
      expect(log.filter((a) => a.invoiceId === invoiceId && a.status === 'FAILED')).toHaveLength(3);
      const notes = await api<{ kind: string; invoiceId: string }[]>(
        'GET',
        '/api/dev/notifications',
      );
      expect(notes.some((n) => n.kind === 'export_failed' && n.invoiceId === invoiceId)).toBe(true);
    } finally {
      await api('PUT', '/api/settings', { simulateExportFailure: false }, adminToken);
    }

    await api('POST', `/api/invoices/${invoiceId}/retry-export`, {});
    const exported = await until(async () => {
      const d = await api<Detail>('GET', `/api/invoices/${invoiceId}`);
      return d.status === 'EXPORTED' && d;
    }, 'exported after retry');
    expect(exported.exportedRef).toMatch(/^invoices\.csv#MLL /);
    const csv = await (
      await fetch(`${API}/api/exports/csv`, { headers: { authorization: `Bearer ${token}` } })
    ).text();
    expect(csv).toContain(invoiceId);
  });
});
