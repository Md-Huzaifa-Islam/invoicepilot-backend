import { sql } from 'drizzle-orm';

import { createApp } from '../src/app/app.js';
import { hashPassword } from '../src/app/auth.js';
import { db } from '../src/db/client.js';
import { users, vendors } from '../src/db/schema.js';
import { bankFingerprint, last4 } from '../src/lib/bank.js';
import { setWebhookCaller } from '../src/server/n8n.js';
import { FIELD_NAMES, type Extraction, type FieldName } from '../src/server/types.js';

export const app = () => createApp();
export const SECRET = 'test-internal-secret-0123';

const TABLES = [
  'export_attempts',
  'notifications',
  'pipeline_events',
  'review_actions',
  'corrections',
  'invoices',
  'documents',
  'email_messages',
  'vendors',
  'settings',
  'users',
];

export async function resetDb(): Promise<void> {
  await db().execute(sql.raw(`TRUNCATE ${TABLES.map((t) => `"${t}"`).join(', ')} CASCADE`));
}

export interface JsonResponse<T = any> {
  status: number;
  body: T;
}

export async function call<T = any>(
  method: string,
  path: string,
  opts: {
    token?: string;
    json?: unknown;
    form?: FormData;
    internal?: boolean;
    headers?: Record<string, string>;
  } = {},
): Promise<JsonResponse<T>> {
  const headers: Record<string, string> = { ...opts.headers };
  let reqBody: string | FormData | undefined;
  if (opts.json !== undefined) {
    headers['content-type'] = 'application/json';
    reqBody = JSON.stringify(opts.json);
  } else if (opts.form) reqBody = opts.form;
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.internal) headers['x-internal-secret'] = SECRET;
  const res = await app().request(path, { method, headers, body: reqBody });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // binary or empty
  }
  return { status: res.status, body: parsed as T };
}

export async function seedUsers() {
  const passwordHash = await hashPassword('Demo1234!');
  await db()
    .insert(users)
    .values([
      { email: 'clerk@invoicepilot.dev', name: 'Casey Clerk', role: 'CLERK', passwordHash },
      { email: 'admin@invoicepilot.dev', name: 'Alex Admin', role: 'ADMIN', passwordHash },
    ]);
  const login = async (email: string) =>
    (await call('POST', '/api/auth/login', { json: { email, password: 'Demo1234!' } })).body
      .token as string;
  return {
    clerk: await login('clerk@invoicepilot.dev'),
    admin: await login('admin@invoicepilot.dev'),
  };
}

export const NORTHWIND_ACCOUNT = '021000089-004417829310';

export async function seedVendor(overrides: Partial<typeof vendors.$inferInsert> = {}) {
  const [v] = await db()
    .insert(vendors)
    .values({
      name: 'Northwind Office Supply Co.',
      aliases: ['Northwind Supply'],
      taxId: '84-2913377',
      requiresPo: false,
      avgTotal: '900.00',
      invoiceCount: 10,
      currency: 'USD',
      bankFingerprint: bankFingerprint(NORTHWIND_ACCOUNT),
      bankLast4: last4(NORTHWIND_ACCOUNT),
      ...overrides,
    })
    .returning();
  return v!;
}

/** A PDF-looking file whose bytes differ per call (unique sha256). */
export function pdfFile(tag = Math.random().toString(36).slice(2)): File {
  return new File([`%PDF-1.4\n% invoice ${tag}\n`], `${tag}.pdf`, { type: 'application/pdf' });
}

export type Values = Partial<Record<FieldName, string | boolean | null>>;

export const CLEAN: Values = {
  vendorName: 'Northwind Office Supply Co.',
  vendorTaxId: '84-2913377',
  invoiceNumber: 'NW-10475',
  invoiceDate: '2026-09-16',
  dueDate: '2026-10-16',
  currency: 'USD',
  subtotal: '100.00',
  tax: '8.25',
  total: '108.25',
  poNumber: 'PO-58998',
  paymentTerms: 'Net 30',
  bankDetailsPresent: true,
  bankAccount: NORTHWIND_ACCOUNT,
};

/** An extractor response with the given values (confidence 0.95 unless overridden). */
export function extraction(
  values: Values = {},
  opts: {
    confidence?: Partial<Record<FieldName, number>>;
    lines?: [string, string, string, string][];
  } = {},
): Extraction {
  const v = { ...CLEAN, ...values };
  const fields = Object.fromEntries(
    FIELD_NAMES.map((n) => [
      n,
      {
        value: v[n] ?? null,
        confidence: opts.confidence?.[n] ?? 0.95,
        sourceText: v[n] == null ? null : String(v[n]),
        bbox: v[n] == null ? null : { page: 0, x0: 0.1, y0: 0.1, x1: 0.3, y1: 0.12 },
      },
    ]),
  ) as Extraction['fields'];
  const lines = opts.lines ?? [
    ['Paper', '2', '25.00', '50.00'],
    ['Toner', '1', '50.00', '50.00'],
  ];
  const cell = (value: string) => ({ value, confidence: 0.97, sourceText: value, bbox: null });
  return {
    fields,
    lineItems: lines.map(([d, q, u, a]) => ({
      description: cell(d),
      qty: cell(q),
      unitPrice: cell(u),
      amount: cell(a),
      bbox: null,
    })),
    document: {
      kind: 'text',
      pages: [{ width: 612, height: 792, rotation: 0, ocr: false }],
      textChars: 900,
      ocrMeanConfidence: null,
    },
    extractedBy: 'mock',
    extractionMs: 15,
    warnings: [],
  };
}

export interface Captured {
  path: string;
  body: unknown;
}

/** Records the API's calls to n8n webhooks instead of sending them. */
export function captureWebhooks(): Captured[] {
  const captured: Captured[] = [];
  setWebhookCaller(async (path, init) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    captured.push({ path, body });
    return new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return captured;
}

export async function intake(values: Values = {}, opts: Parameters<typeof extraction>[1] = {}) {
  const form = new FormData();
  form.append('file', pdfFile());
  form.append('source', 'UPLOAD');
  const doc = await call('POST', '/api/internal/documents', { form, internal: true });
  if (doc.status !== 201) throw new Error(`intake failed: ${JSON.stringify(doc.body)}`);
  const res = await call('POST', '/api/internal/invoices', {
    internal: true,
    json: { documentId: doc.body.documentId, extraction: extraction(values, opts) },
  });
  if (res.status !== 200) throw new Error(`extraction failed: ${JSON.stringify(res.body)}`);
  return { ...res.body, documentId: doc.body.documentId as string } as {
    invoiceId: string;
    documentId: string;
    status: string;
    reasons: string[];
    anomalies: { id: string }[];
    ruleResults: { id: string; passed: boolean }[];
  };
}
