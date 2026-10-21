/**
 * Demo seed: replays 30 days of invoice history through the real pipeline.
 *
 *   make seed   (= generate the invoices, then `node dist/seed/seed.js` in the api container)
 *
 * 1. Resets the app tables, document storage, the CSV export and the mock mailbox (pending/ stays).
 * 2. Users, vendor master (7 of the 8 vendors) and default settings.
 * 3. Sends each "history" invoice in arrival order exactly as production would: uploads to n8n's
 *    intake webhook, e-mails as mailbox folders for the folder watcher. n8n calls the extractor
 *    and the app; nothing is inserted directly.
 * 4. Plays the reviewers through the app's HTTP API: fields the extractor got wrong (compared with
 *    the generator's ground truth) are corrected, then each invoice is approved, rejected or
 *    marked duplicate according to its scenario. The live review queue comes from the 10 pending
 *    invoices (drop them with the Email simulator or upload them).
 * 5. Moves every timestamp back to the invoice's arrival day, so the dashboard shows six weeks of
 *    history. Machine timings (extraction, validation, export) are kept as measured; reviewers
 *    are placed 1–26 hours after arrival (simulated, documented in DECISIONS.md).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { eq, sql } from 'drizzle-orm';

import { createApp } from '../app/app.js';
import { hashPassword } from '../app/auth.js';
import { config } from '../config.js';
import { closeDb, db } from '../db/client.js';
import { documents, invoices, users, vendors } from '../db/schema.js';
import { bankFingerprint, last4 } from '../lib/bank.js';
import { callWebhook, WEBHOOKS } from '../server/n8n.js';
import { putSettings } from '../server/settings.js';
import { FIELD_NAMES, type ExtractedFields, type LineItemRow } from '../server/types.js';

const DATA = process.env.SEED_DATA_DIR ?? path.resolve('../seed/output');
const PASSWORD = 'Demo1234!';

interface Expected {
  [field: string]: unknown;
  lineItems: { description: string; qty: string; unitPrice: string; amount: string }[];
}
interface Entry {
  key: string;
  order: number;
  file: string;
  mime: string;
  sha256: string;
  group: 'history' | 'pending';
  source: 'upload' | 'email';
  senderEmail: string | null;
  receivedDaysAgo: number;
  scanned: boolean;
  scenarios: string[];
  duplicateOf: string | null;
  exactCopyOf: string | null;
  vendorKey: string;
  expected: Expected;
}
interface InvoiceDetail {
  status: string;
  fields: ExtractedFields;
  lineItems: LineItemRow[];
  ruleResults: { id: string; passed: boolean }[] | null;
}
interface VendorSeed {
  key: string;
  name: string;
  aliases: string[];
  taxId: string;
  bankAccount: string | null;
  requiresPo: boolean;
  avgTotal: string;
  currency: string;
  email: string;
}

const app = createApp();
const log = (msg: string) => console.log(`[seed] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api<T = unknown>(
  method: string,
  url: string,
  token: string,
  json?: unknown,
): Promise<T> {
  const res = await app.request(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(json ? { 'content-type': 'application/json' } : {}),
    },
    body: json ? JSON.stringify(json) : undefined,
  });
  const body = (await res.json().catch(() => ({}))) as T;
  if (!res.ok) throw new Error(`${method} ${url} → ${res.status} ${JSON.stringify(body)}`);
  return body;
}

async function login(email: string): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  return ((await res.json()) as { token: string }).token;
}

// --- 1. reset -----------------------------------------------------------------------------

async function reset() {
  await db()
    .execute(sql`TRUNCATE export_attempts, notifications, pipeline_events, review_actions, corrections,
    invoices, documents, email_messages, vendors, settings, users CASCADE`);
  const c = config();
  if (c.STORAGE_DRIVER === 'local') {
    for (const sub of ['documents', 'renders'])
      await rm(path.join(c.STORAGE_DIR, sub), { recursive: true, force: true });
  }
  await rm(path.join(c.EXPORT_DIR, 'invoices.csv'), { force: true });
  for (const sub of ['incoming', 'processing', 'processed', '.staging']) {
    const dir = path.join(c.INBOX_DROP_DIR, sub);
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (name !== '.gitkeep') await rm(path.join(dir, name), { recursive: true, force: true });
    }
  }
}

// --- 2. master data -----------------------------------------------------------------------

async function masterData(vendorSeeds: VendorSeed[]) {
  const passwordHash = await hashPassword(PASSWORD);
  await db()
    .insert(users)
    .values([
      { email: 'clerk@invoicepilot.dev', name: 'Casey Clerk', role: 'CLERK', passwordHash },
      { email: 'admin@invoicepilot.dev', name: 'Alex Admin', role: 'ADMIN', passwordHash },
    ]);
  await db()
    .insert(vendors)
    .values(
      vendorSeeds.map((v) => ({
        name: v.name,
        aliases: v.aliases,
        taxId: v.taxId,
        requiresPo: v.requiresPo,
        avgTotal: v.avgTotal,
        invoiceCount: 12, // "last year": the average the 3× rule compares against
        currency: v.currency,
        email: v.email,
        bankFingerprint: v.bankAccount ? bankFingerprint(v.bankAccount) : null,
        bankLast4: v.bankAccount ? last4(v.bankAccount) : null,
      })),
    );
  await putSettings({
    confidenceThreshold: 0.85,
    autoApprove: true,
    approvalLimit: 5000,
    exportTarget: 'csv',
    simulateExportFailure: false,
  });
}

// --- 3. intake through n8n ----------------------------------------------------------------

async function sendUpload(e: Entry, data: Buffer) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(data)], { type: e.mime }), e.file);
  form.append('filename', e.file);
  const res = await callWebhook(WEBHOOKS.upload, { method: 'POST', body: form });
  if (!res.ok) throw new Error(`upload webhook answered ${res.status}: ${await res.text()}`);
}

async function sendEmail(e: Entry, data: Buffer) {
  const root = config().INBOX_DROP_DIR;
  const folder = `seed-${e.key.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const staging = path.join(root, '.staging', folder);
  await mkdir(staging, { recursive: true });
  await writeFile(path.join(staging, e.file), data);
  const message = {
    messageId: `<${e.key.toLowerCase()}-${randomUUID()}@${e.senderEmail!.split('@')[1]}>`,
    from: e.senderEmail,
    subject: `Invoice ${String(e.expected.invoiceNumber)}`,
    receivedAt: new Date().toISOString(),
    folder,
    attachments: [{ filename: e.file, contentType: e.mime }],
  };
  await writeFile(path.join(staging, 'message.json'), JSON.stringify(message, null, 2));
  await mkdir(path.join(root, 'incoming'), { recursive: true });
  await rename(staging, path.join(root, 'incoming', folder));
}

const SETTLED = ['NEEDS_REVIEW', 'APPROVED', 'PENDING_ADMIN', 'EXPORTED', 'REJECTED', 'FAILED'];

/** Waits until n8n has stored the file and the app has routed it. */
async function waitForInvoice(sha256: string, timeoutMs = 90_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const [row] = await db()
      .select({ id: invoices.id, status: invoices.status, documentId: documents.id })
      .from(documents)
      .innerJoin(invoices, eq(invoices.documentId, documents.id))
      .where(eq(documents.sha256, sha256));
    if (row && SETTLED.includes(row.status)) return row;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${sha256.slice(0, 12)} to be processed (is n8n up?)`);
}

async function waitForStatus(id: string, statuses: string[], timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const [row] = await db()
      .select({ status: invoices.status })
      .from(invoices)
      .where(eq(invoices.id, id));
    if (row && statuses.includes(row.status)) return row.status;
    await sleep(250);
  }
  throw new Error(`invoice ${id} did not reach ${statuses.join('/')}`);
}

async function waitForDuplicateLog(sha256: string, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const [row] = await db()
      .execute<{ n: number }>(
        sql`
      select count(*)::int as n from pipeline_events e join documents d on d.id = e.document_id
      where d.sha256 = ${sha256} and (e.detail->>'duplicateFile')::boolean`,
      )
      .then((r) => r.rows);
    if ((row?.n ?? 0) > 0) return;
    await sleep(250);
  }
  throw new Error('timed out waiting for the duplicate file to be logged');
}

// --- 4. reviewers -------------------------------------------------------------------------

function differs(name: string, got: unknown, want: unknown): boolean {
  if (want === null || want === undefined) return got !== null && got !== undefined && got !== '';
  if (typeof want === 'boolean') return got !== want;
  if (['subtotal', 'tax', 'total'].includes(name)) return Number(got) !== Number(want);
  const norm = (v: unknown) =>
    String(v ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  if (['vendorTaxId', 'invoiceNumber', 'poNumber', 'bankAccount'].includes(name)) {
    return norm(got).replace(/\s/g, '') !== norm(want).replace(/\s/g, '');
  }
  return norm(got) !== norm(want);
}

/** What a careful clerk would fix: every field that doesn't match the paper. */
function corrections(fields: ExtractedFields, items: LineItemRow[], want: Expected) {
  const fieldEdits: Record<string, string | boolean | null> = {};
  for (const name of FIELD_NAMES) {
    if (differs(name, fields[name].value, want[name]))
      fieldEdits[name] = (want[name] as string | boolean | null) ?? null;
  }
  const lineEdits =
    items.length !== want.lineItems.length ||
    items.some(
      (li, i) =>
        Number(li.qty.value) !== Number(want.lineItems[i]!.qty) ||
        Number(li.unitPrice.value) !== Number(want.lineItems[i]!.unitPrice) ||
        Number(li.amount.value) !== Number(want.lineItems[i]!.amount) ||
        differs('description', li.description.value, want.lineItems[i]!.description),
    )
      ? want.lineItems
      : undefined;
  return { fieldEdits, lineEdits };
}

interface Reviewed {
  invoiceId: string;
  entry: Entry;
  reviewed: boolean;
}

async function review(
  e: Entry,
  invoiceId: string,
  tokens: { clerk: string; admin: string },
): Promise<boolean> {
  const inv = await api<InvoiceDetail>('GET', `/api/invoices/${invoiceId}`, tokens.clerk);
  if (!['NEEDS_REVIEW', 'PENDING_ADMIN'].includes(inv.status)) return false;

  const { fieldEdits, lineEdits } = corrections(inv.fields, inv.lineItems, e.expected);
  // The math-error invoice is rejected as printed; correcting it would hide the vendor's mistake.
  const rejectAsPrinted = e.scenarios.some((s) => s.startsWith('math_'));
  if (!rejectAsPrinted && (Object.keys(fieldEdits).length > 0 || lineEdits)) {
    await api('PATCH', `/api/invoices/${invoiceId}`, tokens.clerk, {
      fields: fieldEdits,
      lineItems: lineEdits,
    });
  }

  if (e.scenarios.includes('number_duplicate') || e.scenarios.includes('fuzzy_duplicate')) {
    await api('POST', `/api/invoices/${invoiceId}/duplicate`, tokens.clerk, {
      reason: 'Re-sent copy of an invoice we already processed',
    });
  } else if (rejectAsPrinted) {
    await api('POST', `/api/invoices/${invoiceId}/reject`, tokens.clerk, {
      reason: "Line items don't add up to the subtotal; asked the vendor for a corrected invoice",
    });
  } else if (inv.status === 'PENDING_ADMIN') {
    await api('POST', `/api/invoices/${invoiceId}/approve`, tokens.admin, {});
  } else {
    const after = await api<InvoiceDetail>('GET', `/api/invoices/${invoiceId}`, tokens.clerk);
    const failing = (after.ruleResults ?? []).filter((r) => !r.passed);
    const onlyNewVendor = failing.length > 0 && failing.every((r) => r.id === 'known_vendor');
    const res = await api<{ status: string }>(
      'POST',
      `/api/invoices/${invoiceId}/approve`,
      tokens.clerk,
      {
        createVendor: onlyNewVendor,
        overrideReason:
          failing.length > 0 && !onlyNewVendor ? 'Checked with the vendor by phone' : undefined,
      },
    );
    if (res.status === 'PENDING_ADMIN')
      await api('POST', `/api/invoices/${invoiceId}/approve`, tokens.admin, {});
  }
  return true;
}

// --- 5. history timestamps ----------------------------------------------------------------

async function backdate(items: Reviewed[]) {
  const now = Date.now();
  for (const [i, { invoiceId, entry, reviewed }] of items.entries()) {
    const arrival = new Date(now - entry.receivedDaysAgo * 86_400_000);
    arrival.setUTCHours(8 + ((i * 3) % 9), (i * 17) % 60, 0, 0); // working hours, spread out
    const [row] = await db()
      .select({ createdAt: invoices.createdAt, documentId: invoices.documentId })
      .from(invoices)
      .where(eq(invoices.id, invoiceId));
    if (!row) continue;
    const shift = `${arrival.getTime() - row.createdAt.getTime()} milliseconds`;
    // Reviewers act 1–26 h after arrival; machine steps keep their measured durations.
    const delay = `${reviewed ? (1 + ((i * 7) % 26)) * 3_600_000 : 0} milliseconds`;
    const [first] = await db()
      .execute<{ at: Date | null }>(
        sql`select min(created_at) as at from review_actions where invoice_id = ${invoiceId} and user_id is not null`,
      )
      .then((r) => r.rows);
    const human = first?.at ? new Date(first.at).toISOString() : null;
    const plus = (col: string) =>
      sql`${sql.identifier(col)} + ${shift}::interval + case when ${human}::timestamptz is not null and ${sql.identifier(col)} >= ${human}::timestamptz then ${delay}::interval else interval '0' end`;
    await db()
      .execute(sql`update invoices set created_at = ${plus('created_at')}, updated_at = ${plus('updated_at')},
      approved_at = ${plus('approved_at')}, completed_at = ${plus('completed_at')} where id = ${invoiceId}`);
    await db().execute(
      sql`update documents set created_at = created_at + ${shift}::interval where id = ${row.documentId}`,
    );
    for (const table of [
      'pipeline_events',
      'corrections',
      'export_attempts',
      'notifications',
      'review_actions',
    ]) {
      await db().execute(
        sql`update ${sql.identifier(table)} set created_at = ${plus('created_at')} where invoice_id = ${invoiceId}`,
      );
    }
  }
  await db().execute(sql`update email_messages m set received_at = coalesce((
      select min(d.created_at) from documents d where d.email_message_id = m.message_id), m.received_at)`);
}

// --- main ---------------------------------------------------------------------------------

async function main() {
  const manifest = JSON.parse(
    await readFile(path.join(DATA, 'manifest.json'), 'utf8').catch(() => {
      throw new Error(
        `No generated invoices in ${DATA}. Run "make seed" (it generates them first).`,
      );
    }),
  ) as { anchor: string; invoices: Entry[] };
  const vendorSeeds = JSON.parse(
    await readFile(path.join(DATA, 'vendors.json'), 'utf8'),
  ) as VendorSeed[];
  log(`invoices dated around ${manifest.anchor}`);

  await reset();
  await masterData(vendorSeeds);
  const tokens = {
    clerk: await login('clerk@invoicepilot.dev'),
    admin: await login('admin@invoicepilot.dev'),
  };
  log(`users, ${vendorSeeds.length} vendors and settings created`);

  const history = manifest.invoices
    .filter((e) => e.group === 'history')
    .sort((a, b) => a.order - b.order);
  const done: Reviewed[] = [];
  const started = Date.now();
  for (const e of history) {
    const data = await readFile(path.join(DATA, 'files', e.file));
    if (e.source === 'email') await sendEmail(e, data);
    else await sendUpload(e, data);
    if (e.exactCopyOf) {
      // Same bytes as an earlier invoice: nothing new is stored; wait until the repeat is logged.
      await waitForDuplicateLog(e.sha256);
      log(
        `${e.key.padEnd(5)} ${e.source.padEnd(6)} exact duplicate of ${e.exactCopyOf}, rejected at intake`,
      );
      continue;
    }
    const row = await waitForInvoice(e.sha256);
    const reviewed = await review(e, row.id, tokens);
    const final = await waitForStatus(row.id, [
      'NEEDS_REVIEW',
      'PENDING_ADMIN',
      'EXPORTED',
      'REJECTED',
      'FAILED',
    ]);
    done.push({ invoiceId: row.id, entry: e, reviewed });
    log(
      `${e.key.padEnd(5)} ${e.source.padEnd(6)} ${row.status.padEnd(13)} → ${final}${e.scenarios.length ? `  [${e.scenarios.join(', ')}]` : ''}`,
    );
  }
  log(`pipeline replay took ${Math.round((Date.now() - started) / 1000)} s`);

  await backdate(done);
  const counts = await db()
    .select({ status: invoices.status, n: sql<number>`count(*)::int` })
    .from(invoices)
    .groupBy(invoices.status);
  const pending = (await readdir(path.join(config().INBOX_DROP_DIR, 'pending'))).filter(
    (n) => !n.startsWith('.'),
  );
  log(
    `done: ${counts.map((c) => `${c.n} ${c.status}`).join(', ')}; ${pending.length} invoices waiting in inbox-drop/pending`,
  );
  log(
    `sign in at ${config().APP_URL} as clerk@invoicepilot.dev or admin@invoicepilot.dev / ${PASSWORD}`,
  );
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
