import { generateKeyPairSync } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '../src/db/client.js';
import { invoices, notifications } from '../src/db/schema.js';
import { addDays, today } from '../src/lib/dates.js';
import { GoogleSheetsProvider, type ExportRow } from '../src/server/exports.js';
import { setWebhookCaller } from '../src/server/n8n.js';
import { SlackChannel } from '../src/server/notify.js';
import {
  call,
  captureWebhooks,
  intake,
  resetDb,
  SECRET,
  seedUsers,
  seedVendor,
} from './helpers.js';

let tokens: { clerk: string; admin: string };

beforeEach(async () => {
  await resetDb();
  captureWebhooks();
  tokens = await seedUsers();
});
afterAll(() => setWebhookCaller(undefined));

const notes = () => db().select().from(notifications);

describe('auth', () => {
  it('logs in and rejects bad passwords', async () => {
    const bad = await call('POST', '/api/auth/login', {
      json: { email: 'clerk@invoicepilot.dev', password: 'nope' },
    });
    expect(bad.status).toBe(401);
    const me = await call('GET', '/api/auth/me', { token: tokens.clerk });
    expect(me.body).toMatchObject({ email: 'clerk@invoicepilot.dev', role: 'CLERK' });
    expect((await call('GET', '/api/invoices')).status).toBe(401);
  });
});

describe('notifications (called by workflow 04)', () => {
  it('anomaly: one message per invoice, listing the failed checks', async () => {
    await seedVendor();
    const inv = await intake({ bankAccount: 'GB02MIDL40051572880314' });
    for (let i = 0; i < 2; i++) {
      await call('POST', '/api/internal/notifications/anomaly', {
        internal: true,
        json: { invoiceId: inv.invoiceId },
      });
    }
    const all = await notes();
    expect(all).toHaveLength(1);
    expect(all[0]!.title).toBe('Anomaly: Northwind Office Supply Co. NW-10475');
    expect(all[0]!.body).toContain('Bank details changed');
  });

  it('due soon: invoices due within 3 days that are not exported, once a day', async () => {
    await seedVendor();
    const d = today();
    const due = await intake({
      invoiceDate: addDays(d, -10),
      dueDate: addDays(d, 2),
      bankAccount: 'GB02MIDL40051572880314',
    });
    await intake({
      invoiceNumber: 'NW-2',
      invoiceDate: addDays(d, -20),
      dueDate: addDays(d, 9),
      total: '999.00',
    });
    const first = await call('POST', '/api/internal/notifications/due_soon', {
      internal: true,
      json: {},
    });
    expect(first.body).toEqual({ sent: 1, checked: 1 });
    const again = await call('POST', '/api/internal/notifications/due_soon', {
      internal: true,
      json: {},
    });
    expect(again.body.sent).toBe(0);
    const [n] = (await notes()).filter((x) => x.kind === 'due_soon');
    expect(n!.invoiceId).toBe(due.invoiceId);
    expect(n!.body).toContain('needs review');
  });

  it('daily digest once a day (unless forced)', async () => {
    await seedVendor();
    await intake();
    const res = await call('POST', '/api/internal/notifications/digest', {
      internal: true,
      json: {},
    });
    expect(res.body.sent).toBe(1);
    expect(
      (await call('POST', '/api/internal/notifications/digest', { internal: true, json: {} })).body
        .sent,
    ).toBe(0);
    expect(
      (
        await call('POST', '/api/internal/notifications/digest', {
          internal: true,
          json: { force: true },
        })
      ).body.sent,
    ).toBe(1);
    const [n] = await notes();
    expect(n!.body).toMatch(/1 received, 1 auto-approved/);
  });

  it('workflow error: logged on the invoice timeline, invoice FAILED, notification sent', async () => {
    const form = new FormData();
    form.append('file', new File(['%PDF-1.4 x'], 'a.pdf', { type: 'application/pdf' }));
    const doc = await call('POST', '/api/internal/documents', { form, internal: true });
    await call('POST', '/api/internal/notifications/workflow_error', {
      internal: true,
      json: {
        workflow: '10 Process document',
        node: 'Extract',
        message: 'connect ECONNREFUSED',
        executionId: 12,
        invoiceId: doc.body.invoiceId,
      },
    });
    const [inv] = await db().select().from(invoices).where(eq(invoices.id, doc.body.invoiceId));
    expect(inv!.status).toBe('FAILED');
    const dev = await call('GET', '/api/dev/notifications', { token: tokens.clerk });
    expect(dev.body[0]).toMatchObject({
      kind: 'workflow_error',
      title: 'Workflow failed: 10 Process document',
    });
  });

  it('Slack channel posts the message with a link', async () => {
    const fetchFn = vi.fn(async () => new Response('ok'));
    await new SlackChannel('https://hooks.slack.test/x', fetchFn as never).send({
      kind: 'anomaly',
      title: 'T',
      body: 'B',
      invoiceId: 'abc',
    });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://hooks.slack.test/x');
    expect(JSON.parse(init.body as string).text).toBe(
      '*T*\nB\n<http://localhost:3060/invoices/abc|Open in InvoicePilot>',
    );
  });
});

describe('dashboard', () => {
  it('reports auto-approval rate and field accuracy from corrections', async () => {
    await seedVendor();
    await intake(); // auto-approved, no corrections
    const reviewed = await intake({
      invoiceNumber: 'NW-2',
      invoiceDate: '2026-10-01',
      dueDate: '2026-10-31',
      total: '118.25',
    });
    await call('PATCH', `/api/invoices/${reviewed.invoiceId}`, {
      token: tokens.clerk,
      json: { fields: { total: '108.25' } },
    });
    await call('POST', `/api/invoices/${reviewed.invoiceId}/approve`, {
      token: tokens.clerk,
      json: {},
    });
    const res = await call('GET', '/api/dashboard', { token: tokens.clerk });
    const d = res.body;
    expect(d.autoApproval).toEqual({ auto: 1, routed: 2, rate: 0.5 });
    expect(d.accuracy.decidedInvoices).toBe(2);
    expect(d.accuracy.corrections).toBe(1);
    expect(d.accuracy.fields.find((f: { field: string }) => f.field === 'total')).toMatchObject({
      corrected: 1,
      accuracy: 0.5,
    });
    expect(d.accuracy.overall).toBeCloseTo(1 - 1 / 26);
    expect(d.anomalies.mathErrors).toBe(1);
    expect(d.byStatus).toEqual({ APPROVED: 2 });
    expect(d.topVendors[0]).toMatchObject({
      name: 'Northwind Office Supply Co.',
      invoices: 2,
      spend: '216.50',
    });
    expect(d.daily).toHaveLength(30);
  });
});

describe('dashboard straight-through definition', () => {
  it('an invoice auto-routed to the finance admin is not counted as auto-approved', async () => {
    await seedVendor({ avgTotal: '9000.00' });
    const big = await intake(
      { subtotal: '6000.00', tax: '0.00', total: '6000.00' },
      { lines: [['Servers', '1', '6000.00', '6000.00']] },
    );
    expect(big.status).toBe('PENDING_ADMIN');
    const d = (await call('GET', '/api/dashboard', { token: tokens.clerk })).body;
    expect(d.autoApproval).toEqual({ auto: 0, routed: 1, rate: 0 });
  });
});

describe('vendors', () => {
  it('admins manage the master; bank details are write-only', async () => {
    const created = await call('POST', '/api/vendors', {
      token: tokens.admin,
      json: { name: 'Acme Ltd', requiresPo: true, bankAccount: 'GB29 NWBK 6016 1331 9268 19' },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: 'Acme Ltd',
      hasBankDetails: true,
      bankLast4: '6819',
    });
    expect(created.body.bankFingerprint).toBeUndefined();
    expect(
      (await call('POST', '/api/vendors', { token: tokens.clerk, json: { name: 'X Co' } })).status,
    ).toBe(403);
    expect(
      (await call('POST', '/api/vendors', { token: tokens.admin, json: { name: 'acme ltd' } }))
        .status,
    ).toBe(409);
    const list = await call('GET', '/api/vendors', { token: tokens.clerk });
    expect(list.body).toHaveLength(1);
    const del = await call('DELETE', `/api/vendors/${created.body.id}`, { token: tokens.admin });
    expect(del.status).toBe(204);
  });
});

describe('upload → n8n intake webhook', () => {
  it('forwards each file and returns the workflow answers', async () => {
    const seen: { path: string; secret?: string; file?: string }[] = [];
    setWebhookCaller(async (p, init) => {
      const form = init.body as FormData;
      seen.push({ path: p, file: (form.get('file') as File).name });
      return Response.json({ invoiceId: 'inv-1', duplicate: false });
    });
    const form = new FormData();
    form.append('files', new File(['%PDF-1.4 a'], 'a.pdf', { type: 'application/pdf' }));
    form.append('files', new File(['%PDF-1.4 b'], 'b.pdf', { type: 'application/pdf' }));
    const res = await call('POST', '/api/upload', { token: tokens.clerk, form });
    expect(res.status).toBe(200);
    expect(seen).toEqual([
      { path: 'intake-upload', file: 'a.pdf' },
      { path: 'intake-upload', file: 'b.pdf' },
    ]);
    expect(res.body.results).toEqual([
      { filename: 'a.pdf', ok: true, invoiceId: 'inv-1', duplicate: false },
      { filename: 'b.pdf', ok: true, invoiceId: 'inv-1', duplicate: false },
    ]);
  });

  it('says clearly when n8n is down', async () => {
    setWebhookCaller(async () => {
      throw new Error('ECONNREFUSED');
    });
    const form = new FormData();
    form.append('files', new File(['%PDF-1.4 a'], 'a.pdf', { type: 'application/pdf' }));
    const res = await call('POST', '/api/upload', { token: tokens.clerk, form });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('N8N_UNAVAILABLE');
  });

  it('webhook calls carry the shared secret', async () => {
    setWebhookCaller(undefined);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    const { trigger } = await import('../src/server/n8n.js');
    await trigger('export-approved', { invoiceId: 'x' });
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('http://n8n.test/webhook/export-approved');
    expect((init!.headers as Record<string, string>)['x-internal-secret']).toBe(SECRET);
    fetchSpy.mockRestore();
  });
});

describe('email simulator', () => {
  const root = () => process.env.INBOX_DROP_DIR!;

  it('lists pending invoices and drops an e-mail folder with message.json for n8n', async () => {
    await rm(root(), { recursive: true, force: true });
    await mkdir(path.join(root(), 'pending'), { recursive: true });
    await writeFile(path.join(root(), 'pending', 'bp-BPC-2026-0223.pdf'), '%PDF-1.4 bp');
    const pending = await call('GET', '/api/email-simulator/pending', { token: tokens.clerk });
    expect(pending.body).toEqual([
      { name: 'bp-BPC-2026-0223.pdf', size: 11, mime: 'application/pdf' },
    ]);

    const form = new FormData();
    form.append('from', 'accounts@bluepeak.example');
    form.append('subject', 'Invoice BPC-2026-0223');
    form.append('pending', 'bp-BPC-2026-0223.pdf');
    form.append('files', new File(['hi'], 'notes.txt', { type: 'text/plain' }));
    const sent = await call('POST', '/api/email-simulator/send', { token: tokens.clerk, form });
    expect(sent.status).toBe(201);
    const dir = path.join(root(), 'incoming', sent.body.folder);
    expect((await readdir(dir)).sort()).toEqual([
      'bp-BPC-2026-0223.pdf',
      'message.json',
      'notes.txt',
    ]);
    const msg = JSON.parse(await readFile(path.join(dir, 'message.json'), 'utf8'));
    expect(msg).toMatchObject({
      from: 'accounts@bluepeak.example',
      folder: sent.body.folder,
      attachments: [
        { filename: 'bp-BPC-2026-0223.pdf' },
        { filename: 'notes.txt', contentType: 'text/plain' },
      ],
    });

    // Workflow 02: claim the folder (atomic), store accepted attachments, finish.
    const claimed = await call('POST', '/api/internal/emails/claim', {
      internal: true,
      json: { folder: sent.body.folder },
    });
    expect(claimed.status).toBe(200);
    expect(claimed.body.attachments).toEqual([
      {
        filename: 'bp-BPC-2026-0223.pdf',
        contentType: 'application/pdf',
        path: `/inbox-drop/processing/${sent.body.folder}/bp-BPC-2026-0223.pdf`,
        accepted: true,
      },
      {
        filename: 'notes.txt',
        contentType: 'text/plain',
        path: `/inbox-drop/processing/${sent.body.folder}/notes.txt`,
        accepted: false,
      },
    ]);
    const twice = await call('POST', '/api/internal/emails/claim', {
      internal: true,
      json: { folder: sent.body.folder },
    });
    expect(twice.status).toBe(409);

    const form2 = new FormData();
    form2.append(
      'file',
      new File(['%PDF-1.4 bp'], 'bp-BPC-2026-0223.pdf', { type: 'application/pdf' }),
    );
    form2.append('source', 'EMAIL');
    form2.append('senderEmail', msg.from);
    form2.append('messageId', msg.messageId);
    form2.append('filename', 'bp-BPC-2026-0223.pdf');
    const doc = await call('POST', '/api/internal/documents', { form: form2, internal: true });
    expect(doc.status).toBe(201);
    await call('POST', '/api/internal/emails/finish', {
      internal: true,
      json: { folder: sent.body.folder },
    });
    expect(await readdir(path.join(root(), 'processed'))).toEqual([sent.body.folder]);

    const log = await call('GET', '/api/emails', { token: tokens.clerk });
    expect(log.body[0]).toMatchObject({
      fromAddress: 'accounts@bluepeak.example',
      subject: 'Invoice BPC-2026-0223',
    });
    expect(log.body[0].attachments).toEqual([
      {
        filename: 'bp-BPC-2026-0223.pdf',
        outcome: `received → invoice ${doc.body.invoiceId}`,
        documentId: doc.body.documentId,
        invoiceId: doc.body.invoiceId,
      },
      { filename: 'notes.txt', outcome: 'ignored (not a PDF or image)' },
    ]);
  });

  it('a message with no invoice attachments is logged and finished at once', async () => {
    const form = new FormData();
    form.append('from', 'someone@example.com');
    form.append('files', new File(['hi'], 'hello.docx', { type: 'application/octet-stream' }));
    const sent = await call('POST', '/api/email-simulator/send', { token: tokens.clerk, form });
    const claimed = await call('POST', '/api/internal/emails/claim', {
      internal: true,
      json: { folder: sent.body.folder },
    });
    expect(claimed.body.attachments[0].accepted).toBe(false);
    expect(await readdir(path.join(root(), 'processed'))).toContain(sent.body.folder);
  });

  it('attachments stored concurrently all get their outcome (n8n sends them in parallel)', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `inv-${i}.pdf`);
    await call('POST', '/api/internal/emails/register', {
      internal: true,
      json: {
        messageId: '<parallel@test>',
        from: 'a@b.example',
        attachments: names.map((filename) => ({ filename })),
      },
    });
    await Promise.all(
      names.map((name) => {
        const form = new FormData();
        form.append('file', new File([`%PDF-1.4 ${name}`], name, { type: 'application/pdf' }));
        form.append('source', 'EMAIL');
        form.append('messageId', '<parallel@test>');
        form.append('filename', name);
        return call('POST', '/api/internal/documents', { form, internal: true });
      }),
    );
    const log = await call('GET', '/api/emails', { token: tokens.clerk });
    const outcomes = log.body[0].attachments.map((a: { outcome: string }) => a.outcome);
    expect(outcomes.filter((o: string) => o.startsWith('received'))).toHaveLength(8);
  });

  it('rejects path tricks in pending names', async () => {
    const form = new FormData();
    form.append('from', 'a@b.example');
    form.append('pending', '../../etc/passwd');
    const res = await call('POST', '/api/email-simulator/send', { token: tokens.clerk, form });
    expect(res.status).toBe(400);
  });
});

describe('documents', () => {
  it('serves the original file and caches rendered pages', async () => {
    await seedVendor();
    const inv = await intake();
    const renders: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      renders.push(String(url));
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        headers: { 'content-type': 'image/png' },
      });
    });
    const file = await call('GET', `/api/documents/${inv.documentId}/file`, {
      token: tokens.clerk,
    });
    expect(file.status).toBe(200);
    for (let i = 0; i < 2; i++) {
      const page = await call('GET', `/api/documents/${inv.documentId}/pages/0`, {
        token: tokens.clerk,
      });
      expect(page.status).toBe(200);
    }
    expect(renders).toEqual(['http://extractor.test/render']);
    expect(
      (await call('GET', `/api/documents/${inv.documentId}/pages/3`, { token: tokens.clerk }))
        .status,
    ).toBe(404);
    fetchSpy.mockRestore();
  });
});

describe('Google Sheets export', () => {
  it('signs a service-account JWT and appends one row', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const calls: [string, RequestInit][] = [];
    const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      if (url.includes('oauth2')) return Response.json({ access_token: 'ya29.test' });
      return Response.json({ updates: { updatedRange: 'Invoices!A5:M5' } });
    });
    const p = new GoogleSheetsProvider(
      { client_email: 'bot@proj.iam.gserviceaccount.com', private_key: pem },
      'sheet123',
      'Invoices!A1',
      fetchFn as never,
    );
    const row = { invoiceId: 'i', vendor: 'V', invoiceNumber: 'N-1', total: '10.00' } as ExportRow;
    expect(await p.export(row)).toBe('Invoices!A5:M5');
    expect(calls[0]![0]).toBe('https://oauth2.googleapis.com/token');
    expect(String(calls[0]![1].body)).toContain(
      'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer',
    );
    expect(calls[1]![0]).toBe(
      'https://sheets.googleapis.com/v4/spreadsheets/sheet123/values/Invoices!A1:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS'.replace(
        'Invoices!A1',
        encodeURIComponent('Invoices!A1'),
      ),
    );
    expect((calls[1]![1].headers as Record<string, string>).authorization).toBe('Bearer ya29.test');
    expect(JSON.parse(calls[1]![1].body as string).values[0][3]).toBe('N-1');
  });
});
