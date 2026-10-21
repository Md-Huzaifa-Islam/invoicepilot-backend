import { appendFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { desc, eq } from 'drizzle-orm';
import { SignJWT, importPKCS8 } from 'jose';

import { conflict, notFound } from '../app/http.js';
import { config } from '../config.js';
import { db } from '../db/client.js';
import { exportAttempts, invoices, reviewActions, users, vendors } from '../db/schema.js';
import { getSettings, type AppSettings } from './settings.js';

/** One approved invoice as it leaves the system. */
export interface ExportRow {
  invoiceId: string;
  vendor: string;
  vendorTaxId: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate: string;
  currency: string;
  subtotal: string;
  tax: string;
  total: string;
  poNumber: string;
  approvedBy: string;
  approvedAt: string;
}

export const COLUMNS: (keyof ExportRow)[] = [
  'invoiceId',
  'vendor',
  'vendorTaxId',
  'invoiceNumber',
  'invoiceDate',
  'dueDate',
  'currency',
  'subtotal',
  'tax',
  'total',
  'poNumber',
  'approvedBy',
  'approvedAt',
];

export interface ExportProvider {
  readonly name: string;
  /** Writes the row; returns an external reference (file row, sheet range, accounting id). */
  export(row: ExportRow): Promise<string>;
}

export class ExportUnavailable extends Error {}

const csvCell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** Appends to <EXPORT_DIR>/invoices.csv (header written once). Default, needs no keys. */
export class CsvExportProvider implements ExportProvider {
  readonly name = 'csv';
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dir: string,
    private readonly file = 'invoices.csv',
  ) {}

  export(row: ExportRow): Promise<string> {
    // Serialise appends inside this process so rows never interleave.
    const run = this.queue.then(() => this.append(row));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async append(row: ExportRow): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const file = path.join(this.dir, this.file);
    const exists = await stat(file).then(
      (s) => s.size > 0,
      () => false,
    );
    const line = COLUMNS.map((c) => csvCell(row[c])).join(',') + '\n';
    await appendFile(file, (exists ? '' : COLUMNS.join(',') + '\n') + line, 'utf8');
    return `${this.file}#${row.invoiceNumber}`;
  }
}

export type FetchFn = typeof fetch;

/** Appends a row with the Sheets API using a service account (JWT bearer flow). */
export class GoogleSheetsProvider implements ExportProvider {
  readonly name = 'sheets';

  constructor(
    private readonly serviceAccount: {
      client_email: string;
      private_key: string;
      token_uri?: string;
    },
    private readonly spreadsheetId: string,
    private readonly range: string,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  private async token(): Promise<string> {
    const tokenUri = this.serviceAccount.token_uri ?? 'https://oauth2.googleapis.com/token';
    const key = await importPKCS8(this.serviceAccount.private_key, 'RS256');
    const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/spreadsheets' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(this.serviceAccount.client_email)
      .setAudience(tokenUri)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(key);
    const res = await this.fetchFn(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    });
    if (!res.ok) throw new ExportUnavailable(`Google token request failed (${res.status})`);
    return ((await res.json()) as { access_token: string }).access_token;
  }

  async export(row: ExportRow): Promise<string> {
    const token = await this.token();
    const url =
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(this.spreadsheetId)}` +
      `/values/${encodeURIComponent(this.range)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ values: [COLUMNS.map((c) => row[c])] }),
    });
    if (!res.ok)
      throw new ExportUnavailable(
        `Google Sheets append failed (${res.status}): ${await res.text()}`,
      );
    const body = (await res.json()) as { updates?: { updatedRange?: string } };
    return body.updates?.updatedRange ?? 'sheet';
  }
}

/**
 * Accounting-system stub. To implement: OAuth2 (Xero custom connection), map ExportRow to an
 * ACCPAY invoice (Contact by name / tax number, LineItems, DueDate, Reference = PO), POST
 * /api.xro/2.0/Invoices and return the InvoiceID. See docs/architecture.md → Extending exports.
 */
export class XeroProvider implements ExportProvider {
  readonly name = 'xero';

  async export(): Promise<string> {
    throw new ExportUnavailable(
      'The Xero exporter is an interface stub: implement XeroProvider.export',
    );
  }
}

/** Wraps a provider to fail on purpose (Settings → "Simulate export outage"). */
class FailingProvider implements ExportProvider {
  constructor(readonly name: string) {}

  async export(): Promise<string> {
    throw new ExportUnavailable(`${this.name} export target unreachable (simulated outage)`);
  }
}

let csv: CsvExportProvider | undefined;

export function providerFor(s: AppSettings): ExportProvider {
  if (s.simulateExportFailure) return new FailingProvider(s.exportTarget);
  const c = config();
  if (s.exportTarget === 'sheets') {
    if (!c.GOOGLE_SERVICE_ACCOUNT_JSON || !c.GOOGLE_SHEETS_SPREADSHEET_ID) {
      return new FailingProvider(
        'sheets (GOOGLE_SERVICE_ACCOUNT_JSON / GOOGLE_SHEETS_SPREADSHEET_ID not set)',
      );
    }
    return new GoogleSheetsProvider(
      JSON.parse(c.GOOGLE_SERVICE_ACCOUNT_JSON) as { client_email: string; private_key: string },
      c.GOOGLE_SHEETS_SPREADSHEET_ID,
      c.GOOGLE_SHEETS_RANGE,
    );
  }
  if (s.exportTarget === 'xero') return new XeroProvider();
  csv ??= new CsvExportProvider(c.EXPORT_DIR);
  return csv;
}

let override: ExportProvider | undefined;
/** Tests inject a provider. */
export function setExportProvider(p: ExportProvider | undefined): void {
  override = p;
}

export async function buildRow(invoiceId: string): Promise<ExportRow> {
  const [inv] = await db()
    .select({ invoice: invoices, vendorName: vendors.name })
    .from(invoices)
    .leftJoin(vendors, eq(vendors.id, invoices.vendorId))
    .where(eq(invoices.id, invoiceId));
  if (!inv) throw notFound('Invoice');
  const [approval] = await db()
    .select({ email: users.email, at: reviewActions.createdAt, action: reviewActions.action })
    .from(reviewActions)
    .leftJoin(users, eq(users.id, reviewActions.userId))
    .where(eq(reviewActions.invoiceId, invoiceId))
    .orderBy(desc(reviewActions.createdAt))
    .limit(1);
  const f = inv.invoice.fields!;
  const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));
  return {
    invoiceId,
    vendor: inv.vendorName ?? s(f.vendorName.value),
    vendorTaxId: s(f.vendorTaxId.value),
    invoiceNumber: s(f.invoiceNumber.value),
    invoiceDate: s(f.invoiceDate.value),
    dueDate: s(f.dueDate.value),
    currency: s(f.currency.value),
    subtotal: s(f.subtotal.value),
    tax: s(f.tax.value),
    total: s(f.total.value),
    poNumber: s(f.poNumber.value),
    approvedBy: approval?.action === 'AUTO_APPROVE' ? 'auto' : s(approval?.email),
    approvedAt: (inv.invoice.approvedAt ?? approval?.at ?? new Date()).toISOString(),
  };
}

/**
 * Called by the n8n export workflow (with retries). Idempotent: once an attempt succeeded, later
 * calls return the same reference without writing again, so a retry after a lost response can
 * never append a second row.
 */
export async function runExport(invoiceId: string, executionId?: string | null) {
  const [inv] = await db().select().from(invoices).where(eq(invoices.id, invoiceId));
  if (!inv) throw notFound('Invoice');
  const succeeded = (
    await db().select().from(exportAttempts).where(eq(exportAttempts.invoiceId, invoiceId))
  ).find((a) => a.status === 'SUCCESS');
  if (succeeded) return { ref: succeeded.ref!, target: succeeded.target, alreadyExported: true };
  if (inv.status !== 'APPROVED') throw conflict(`Invoice is ${inv.status}, not APPROVED`);

  const provider = override ?? providerFor(await getSettings());
  const row = await buildRow(invoiceId);
  try {
    const ref = await provider.export(row);
    await db()
      .insert(exportAttempts)
      .values({ invoiceId, target: provider.name, status: 'SUCCESS', ref, executionId });
    return { ref, target: provider.name, alreadyExported: false };
  } catch (err) {
    const error = (err as Error).message;
    await db()
      .insert(exportAttempts)
      .values({ invoiceId, target: provider.name, status: 'FAILED', error, executionId });
    throw Object.assign(new ExportUnavailable(error), { status: 502 });
  }
}
