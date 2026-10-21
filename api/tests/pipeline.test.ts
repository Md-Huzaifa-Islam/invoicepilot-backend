import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { db } from '../src/db/client.js';
import { invoices, notifications, pipelineEvents, vendors } from '../src/db/schema.js';
import { setExportProvider } from '../src/server/exports.js';
import { setWebhookCaller } from '../src/server/n8n.js';
import {
  call,
  captureWebhooks,
  intake,
  pdfFile,
  resetDb,
  seedUsers,
  seedVendor,
  type Captured,
} from './helpers.js';

let hooks: Captured[];
let tokens: { clerk: string; admin: string };

beforeEach(async () => {
  await resetDb();
  await rm(process.env.EXPORT_DIR!, { recursive: true, force: true });
  hooks = captureWebhooks();
  setExportProvider(undefined);
  tokens = await seedUsers();
});
afterAll(() => setWebhookCaller(undefined));

describe('internal API auth', () => {
  it('rejects calls without the shared secret', async () => {
    const res = await call('POST', '/api/internal/invoices', { json: {} });
    expect(res.status).toBe(401);
    const wrong = await call('POST', '/api/internal/invoices', {
      json: {},
      headers: { 'x-internal-secret': 'nope' },
    });
    expect(wrong.status).toBe(401);
  });
});

describe('intake', () => {
  it('stores the document, creates a RECEIVED invoice and a timeline event', async () => {
    const form = new FormData();
    form.append('file', pdfFile('a'));
    form.append('source', 'EMAIL');
    form.append('senderEmail', 'billing@northwind-supply.example');
    const res = await call('POST', '/api/internal/documents', { form, internal: true });
    expect(res.status).toBe(201);
    expect(res.body.duplicate).toBe(false);
    const [inv] = await db().select().from(invoices).where(eq(invoices.id, res.body.invoiceId));
    expect(inv!.status).toBe('RECEIVED');
    const events = await db()
      .select()
      .from(pipelineEvents)
      .where(eq(pipelineEvents.invoiceId, inv!.id));
    expect(events.map((e) => [e.stage, e.detail?.senderEmail])).toEqual([
      ['received', 'billing@northwind-supply.example'],
    ]);
  });

  it('rejects an exact duplicate file with a link to the original', async () => {
    const send = async () => {
      const form = new FormData();
      form.append('file', pdfFile('same-bytes'));
      return call('POST', '/api/internal/documents', { form, internal: true });
    };
    const first = await send();
    const second = await send();
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      duplicate: true,
      documentId: first.body.documentId,
      invoiceId: first.body.invoiceId,
    });
    expect(await db().select().from(invoices)).toHaveLength(1);
    const events = await db()
      .select()
      .from(pipelineEvents)
      .where(eq(pipelineEvents.invoiceId, first.body.invoiceId));
    expect(events.some((e) => e.detail?.duplicateFile === true)).toBe(true);
  });

  it('rejects files that are not PDFs or images, whatever their declared type', async () => {
    const form = new FormData();
    form.append('file', new File(['hello'], 'x.pdf', { type: 'application/pdf' }));
    const res = await call('POST', '/api/internal/documents', { form, internal: true });
    expect(res.status).toBe(415);
  });
});

describe('extraction results → validation → routing', () => {
  it('auto-approves a clean, confident invoice and triggers the export workflow', async () => {
    await seedVendor();
    const res = await intake();
    expect(res.status).toBe('APPROVED');
    expect(hooks.map((h) => h.path)).toEqual(['export-approved']);
    expect(hooks[0]!.body).toEqual({ invoiceId: res.invoiceId });
    const events = await db()
      .select()
      .from(pipelineEvents)
      .where(eq(pipelineEvents.invoiceId, res.invoiceId));
    expect(events.map((e) => e.stage)).toEqual(['received', 'extracted', 'validated']);
  });

  it('routes a new vendor to review', async () => {
    const res = await intake({ vendorName: 'Verdant Catering Co.', vendorTaxId: 'IE 6388047V' });
    expect(res.status).toBe('NEEDS_REVIEW');
    expect(res.reasons[0]).toContain('New vendor');
    expect(hooks).toEqual([]);
  });

  it('flags a bank-detail change, holds it and triggers the anomaly workflow', async () => {
    await seedVendor();
    const res = await intake({ bankAccount: 'GB02MIDL40051572880314' });
    expect(res.status).toBe('NEEDS_REVIEW');
    expect(res.anomalies.map((a) => a.id)).toEqual(['bank_details_changed']);
    expect(hooks).toEqual([
      {
        path: 'notify-anomaly',
        body: { invoiceId: res.invoiceId, rules: ['bank_details_changed'] },
      },
    ]);
  });

  it('catches a re-sent invoice number and a same-total re-issue within 7 days', async () => {
    await seedVendor();
    const first = await intake();
    expect(first.status).toBe('APPROVED');
    const again = await intake({ poNumber: 'PO-1' });
    expect(again.anomalies.map((a) => a.id)).toContain('duplicate_number');
    const reissued = await intake({
      invoiceNumber: 'NW-99999',
      invoiceDate: '2026-09-20',
      dueDate: '2026-10-20',
    });
    expect(reissued.status).toBe('NEEDS_REVIEW');
    expect(reissued.anomalies.map((a) => a.id)).toEqual(['duplicate_amount_date']);
  });

  it('a low-confidence field goes to review', async () => {
    await seedVendor();
    const res = await intake({}, { confidence: { total: 0.6 } });
    expect(res.status).toBe('NEEDS_REVIEW');
    expect(res.reasons).toEqual(['Low extraction confidence: Total (60%)']);
  });

  it('refuses to overwrite an invoice that has moved on', async () => {
    await seedVendor();
    const res = await intake();
    const again = await call('POST', '/api/internal/invoices', {
      internal: true,
      json: { documentId: res.documentId, extraction: (await import('./helpers.js')).extraction() },
    });
    expect(again.status).toBe(409);
  });

  it('a failed extraction event marks the invoice FAILED', async () => {
    const form = new FormData();
    form.append('file', pdfFile());
    const doc = await call('POST', '/api/internal/documents', { form, internal: true });
    const res = await call('POST', `/api/internal/invoices/${doc.body.invoiceId}/events`, {
      internal: true,
      json: { stage: 'extracted', status: 'failed', detail: { error: 'extractor timeout' } },
    });
    expect(res.status).toBe(200);
    const [inv] = await db().select().from(invoices).where(eq(invoices.id, doc.body.invoiceId));
    expect(inv!.status).toBe('FAILED');
  });
});

describe('review', () => {
  it('edits are stored as corrections and re-run the rules', async () => {
    await seedVendor();
    const res = await intake({ total: '118.25' });
    expect(res.ruleResults.find((r) => r.id === 'math_total')!.passed).toBe(false);

    const preview = await call('POST', `/api/invoices/${res.invoiceId}/validate`, {
      token: tokens.clerk,
      json: { fields: { total: '108.25' } },
    });
    expect(preview.body.ruleResults.find((r: { id: string }) => r.id === 'math_total').passed).toBe(
      true,
    );

    const saved = await call('PATCH', `/api/invoices/${res.invoiceId}`, {
      token: tokens.clerk,
      json: { fields: { total: '108.25' } },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.changed).toBe(1);
    expect(saved.body.invoice.fields.total).toMatchObject({
      value: '108.25',
      confidence: 1,
      edited: true,
    });
    expect(saved.body.invoice.total).toBe('108.25');

    const detail = await call('GET', `/api/invoices/${res.invoiceId}`, { token: tokens.clerk });
    expect(detail.body.corrections).toMatchObject([
      { field: 'total', before: '118.25', after: '108.25', user: 'Casey Clerk' },
    ]);
    expect(detail.body.extracted.fields.total.value).toBe('118.25');
  });

  it('line-item edits are corrections per cell', async () => {
    await seedVendor();
    const res = await intake({ total: '118.25' });
    const saved = await call('PATCH', `/api/invoices/${res.invoiceId}`, {
      token: tokens.clerk,
      json: {
        lineItems: [
          { description: 'Paper', qty: '2', unitPrice: '25.00', amount: '50.00' },
          { description: 'Toner cartridge', qty: '1', unitPrice: '50.00', amount: '50.00' },
        ],
      },
    });
    expect(saved.body.changed).toBe(1);
    const detail = await call('GET', `/api/invoices/${res.invoiceId}`, { token: tokens.clerk });
    expect(detail.body.corrections.map((c: { field: string }) => c.field)).toEqual([
      'lineItems.1.description',
    ]);
  });

  it('approving with failing checks needs a reason', async () => {
    await seedVendor();
    const res = await intake({ total: '118.25' });
    const blocked = await call('POST', `/api/invoices/${res.invoiceId}/approve`, {
      token: tokens.clerk,
      json: {},
    });
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.details[0].id).toBe('math_total');
    const ok = await call('POST', `/api/invoices/${res.invoiceId}/approve`, {
      token: tokens.clerk,
      json: { overrideReason: 'Vendor confirmed the total by phone' },
    });
    expect(ok.body.status).toBe('APPROVED');
    expect(hooks.map((h) => h.path)).toEqual(['export-approved']);
  });

  it('above the limit: clerk approval → PENDING_ADMIN → admin approval → APPROVED', async () => {
    await seedVendor({ avgTotal: '9000.00' });
    const res = await intake(
      { subtotal: '6000.00', tax: '0.00', total: '6000.00' },
      { confidence: { dueDate: 0.5 }, lines: [['Servers', '1', '6000.00', '6000.00']] },
    );
    expect(res.status).toBe('NEEDS_REVIEW');
    const clerk = await call('POST', `/api/invoices/${res.invoiceId}/approve`, {
      token: tokens.clerk,
      json: {},
    });
    expect(clerk.body.status).toBe('PENDING_ADMIN');
    expect(hooks).toEqual([]);
    const clerkAgain = await call('POST', `/api/invoices/${res.invoiceId}/approve`, {
      token: tokens.clerk,
      json: {},
    });
    expect(clerkAgain.status).toBe(403);
    const admin = await call('POST', `/api/invoices/${res.invoiceId}/approve`, {
      token: tokens.admin,
      json: {},
    });
    expect(admin.body.status).toBe('APPROVED');
    const detail = await call('GET', `/api/invoices/${res.invoiceId}`, { token: tokens.admin });
    expect(detail.body.actions.map((a: { action: string }) => a.action)).toEqual([
      'APPROVE',
      'ADMIN_APPROVE',
    ]);
  });

  it('approving a new vendor can add it to the vendor master (with its bank details)', async () => {
    const res = await intake({
      vendorName: 'Verdant Catering Co.',
      vendorTaxId: 'IE 6388047V',
      bankAccount: 'IE29AIBK93115212345678',
    });
    const ok = await call('POST', `/api/invoices/${res.invoiceId}/approve`, {
      token: tokens.clerk,
      json: { createVendor: true },
    });
    expect(ok.body.status).toBe('APPROVED');
    const [v] = await db().select().from(vendors);
    expect(v).toMatchObject({ name: 'Verdant Catering Co.', bankLast4: '5678' });
    // The next invoice from them matches by name and passes the bank check.
    const next = await intake({
      vendorName: 'Verdant Catering',
      invoiceNumber: 'VC-2',
      invoiceDate: '2026-10-01', // > 7 days later, so not a same-total duplicate
      dueDate: '2026-10-15',
      vendorTaxId: null,
      bankAccount: 'IE29 AIBK 9311 5212 3456 78',
    });
    expect(next.ruleResults.filter((r) => !r.passed)).toEqual([]);
  });

  it('a bank change approved with a reason does not overwrite the vendor record', async () => {
    const v = await seedVendor();
    const res = await intake({ bankAccount: 'GB02MIDL40051572880314' });
    await call('POST', `/api/invoices/${res.invoiceId}/approve`, {
      token: tokens.clerk,
      json: { overrideReason: 'checked' },
    });
    const [after] = await db().select().from(vendors).where(eq(vendors.id, v.id));
    expect(after!.bankFingerprint).toBe(v.bankFingerprint);
  });

  it('reject needs a reason; mark-as-duplicate links the original', async () => {
    await seedVendor();
    const first = await intake();
    const dup = await intake({ poNumber: 'PO-2' });
    expect(
      (
        await call('POST', `/api/invoices/${dup.invoiceId}/reject`, {
          token: tokens.clerk,
          json: { reason: '' },
        })
      ).status,
    ).toBe(422);
    const res = await call('POST', `/api/invoices/${dup.invoiceId}/duplicate`, {
      token: tokens.clerk,
      json: {},
    });
    expect(res.body.status).toBe('REJECTED');
    const [row] = await db().select().from(invoices).where(eq(invoices.id, dup.invoiceId));
    expect(row!.duplicateOfId).toBe(first.invoiceId);
    // Not reviewable any more.
    expect(
      (
        await call('PATCH', `/api/invoices/${dup.invoiceId}`, {
          token: tokens.clerk,
          json: { fields: { total: '1.00' } },
        })
      ).status,
    ).toBe(409);
  });

  it('lists the review queue with counts and flags', async () => {
    await seedVendor();
    await intake();
    await intake({
      invoiceNumber: 'NW-2',
      invoiceDate: '2026-10-05',
      dueDate: '2026-11-04',
      bankAccount: 'GB02MIDL40051572880314',
    });
    const res = await call('GET', '/api/invoices?queue=review', { token: tokens.clerk });
    expect(res.body.total).toBe(1);
    expect(res.body.items[0].flags).toEqual([
      { id: 'bank_details_changed', severity: 'error', anomaly: true },
    ]);
    expect(res.body.counts).toEqual({ APPROVED: 1, NEEDS_REVIEW: 1 });
    const search = await call('GET', '/api/invoices?q=NW-2', { token: tokens.clerk });
    expect(search.body.total).toBe(1);
  });
});

describe('export', () => {
  async function approved() {
    await seedVendor();
    return intake();
  }

  it('writes the CSV row once, even when n8n retries after a success', async () => {
    const { invoiceId } = await approved();
    const first = await call('POST', `/api/internal/invoices/${invoiceId}/export`, {
      internal: true,
      json: { executionId: 41 },
    });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      ref: 'invoices.csv#NW-10475',
      target: 'csv',
      alreadyExported: false,
    });
    const retry = await call('POST', `/api/internal/invoices/${invoiceId}/export`, {
      internal: true,
      json: {},
    });
    expect(retry.body.alreadyExported).toBe(true);
    const csv = await readFile(path.join(process.env.EXPORT_DIR!, 'invoices.csv'), 'utf8');
    const lines = csv.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      'invoiceId,vendor,vendorTaxId,invoiceNumber,invoiceDate,dueDate,currency,subtotal,tax,total,poNumber,approvedBy,approvedAt',
    );
    expect(lines[1]).toContain(
      `${invoiceId},Northwind Office Supply Co.,84-2913377,NW-10475,2026-09-16,2026-10-16,USD,100.00,8.25,108.25,PO-58998,auto,`,
    );

    const done = await call('POST', `/api/internal/invoices/${invoiceId}/exported`, {
      internal: true,
      json: { ref: first.body.ref, executionId: '41' },
    });
    expect(done.body).toEqual({ status: 'EXPORTED', ref: 'invoices.csv#NW-10475' });
    const [v] = await db().select().from(vendors);
    expect(v).toMatchObject({ invoiceCount: 11, avgTotal: '828.02' }); // (900*10 + 108.25) / 11
  });

  it('a failing target answers 502 (so n8n retries) and logs each attempt', async () => {
    const { invoiceId } = await approved();
    setExportProvider({
      name: 'csv',
      export: async () => {
        throw new Error('disk full');
      },
    });
    for (let i = 0; i < 3; i++) {
      const res = await call('POST', `/api/internal/invoices/${invoiceId}/export`, {
        internal: true,
        json: { executionId: 7 },
      });
      expect(res.status).toBe(502);
      expect(res.body.error.message).toBe('disk full');
    }
    const failed = await call('POST', `/api/internal/invoices/${invoiceId}/export-failed`, {
      internal: true,
      json: { error: 'disk full', executionId: 7 },
    });
    expect(failed.body.status).toBe('FAILED');
    const log = await call('GET', '/api/exports', { token: tokens.clerk });
    expect(log.body.map((a: { status: string }) => a.status)).toEqual([
      'FAILED',
      'FAILED',
      'FAILED',
    ]);
    const [n] = await db().select().from(notifications);
    expect(n).toMatchObject({ kind: 'export_failed', channel: 'dev', invoiceId });

    setExportProvider(undefined);
    hooks.length = 0;
    const retry = await call('POST', `/api/invoices/${invoiceId}/retry-export`, {
      token: tokens.clerk,
      json: {},
    });
    expect(retry.body.status).toBe('APPROVED');
    expect(hooks.map((h) => h.path)).toEqual(['export-approved']);
  });

  it('the simulated outage setting makes the CSV export fail', async () => {
    const { invoiceId } = await approved();
    const put = await call('PUT', '/api/settings', {
      token: tokens.admin,
      json: { simulateExportFailure: true },
    });
    expect(put.body.simulateExportFailure).toBe(true);
    expect(
      (await call('PUT', '/api/settings', { token: tokens.clerk, json: { autoApprove: false } }))
        .status,
    ).toBe(403);
    const res = await call('POST', `/api/internal/invoices/${invoiceId}/export`, {
      internal: true,
      json: {},
    });
    expect(res.status).toBe(502);
    expect(res.body.error.message).toContain('simulated outage');
  });
});
