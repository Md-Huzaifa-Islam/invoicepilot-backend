import { createHash, randomUUID } from 'node:crypto';

import { and, desc, eq, isNull, ne, notInArray, sql } from 'drizzle-orm';

import { HttpError, conflict, notFound } from '../app/http.js';
import type { AuthUser } from '../app/auth.js';
import { db, type DbOrTx } from '../db/client.js';
import {
  corrections,
  documents,
  emailMessages,
  exportAttempts,
  invoices,
  pipelineEvents,
  reviewActions,
  vendors,
} from '../db/schema.js';
import { bankFingerprint, last4 } from '../lib/bank.js';
import { today } from '../lib/dates.js';
import { logger } from '../lib/logger.js';
import { fromCents, toCents } from '../lib/money.js';
import { WEBHOOKS, trigger } from './n8n.js';
import { notify } from './notify.js';
import {
  runRules,
  route,
  type Draft,
  type RoutingDecision,
  type RuleContext,
} from './rules/engine.js';
import { matchVendor } from './rules/vendor-match.js';
import { getSettings } from './settings.js';
import { storage } from './storage.js';
import {
  FIELD_NAMES,
  type ExtractedFields,
  type Extraction,
  type FieldName,
  type FieldValue,
  type InvoiceStatus,
  type LineItemRow,
  type RuleResult,
} from './types.js';

type InvoiceRow = typeof invoices.$inferSelect;

const EXT: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/tiff': 'tif',
  'image/webp': 'webp',
};
export const ACCEPTED_MIMES = Object.keys(EXT);

export async function event(
  tx: DbOrTx,
  invoiceId: string | null,
  documentId: string | null,
  stage: string,
  status: 'ok' | 'failed' | 'info',
  detail: Record<string, unknown> = {},
): Promise<void> {
  await tx.insert(pipelineEvents).values({ invoiceId, documentId, stage, status, detail });
}

// --- intake -------------------------------------------------------------------------------

export interface NewDocument {
  data: Buffer;
  filename: string;
  mime: string;
  source: 'UPLOAD' | 'EMAIL';
  senderEmail?: string | null;
  messageId?: string | null;
}

export type IntakeResult =
  | { duplicate: false; documentId: string; invoiceId: string }
  | {
      duplicate: true;
      documentId: string;
      invoiceId: string | null;
      filename: string;
      receivedAt: string;
    };

export function sniffMime(data: Buffer, declared: string): string | null {
  if (data.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  const head = data.subarray(0, 4).toString('latin1');
  if (head === 'II*\u0000' || head === 'MM\u0000*') return 'image/tiff';
  if (head === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  void declared; // the bytes decide, not the client's claim
  return null;
}

/** Stores the file and creates Document + Invoice(RECEIVED); an identical file is rejected. */
export async function createDocument(input: NewDocument): Promise<IntakeResult> {
  const mime = sniffMime(input.data, input.mime);
  if (!mime)
    throw new HttpError(415, 'UNSUPPORTED_FILE', 'Only PDF, PNG, JPEG, TIFF or WebP invoices');
  const sha256 = createHash('sha256').update(input.data).digest('hex');
  const existing = await findBySha(sha256);
  if (existing) {
    if (input.messageId) {
      await recordAttachment(
        input.messageId,
        input.filename,
        `duplicate file of invoice ${existing.invoiceId}`,
        existing.documentId,
        existing.invoiceId,
      );
    }
    // Shown on the original's timeline and counted as a caught duplicate.
    await event(db(), existing.invoiceId, existing.documentId, 'received', 'info', {
      duplicateFile: true,
      source: input.source,
      filename: input.filename,
      senderEmail: input.senderEmail ?? null,
    });
    return existing;
  }

  const id = randomUUID();
  const now = new Date();
  const key = `documents/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${id}.${EXT[mime]}`;
  await storage().put(key, input.data, mime);
  try {
    return await db().transaction(async (tx) => {
      await tx.insert(documents).values({
        id,
        filename: input.filename.slice(0, 200),
        mime,
        size: input.data.length,
        sha256,
        storagePath: key,
        source: input.source,
        senderEmail: input.senderEmail ?? null,
        emailMessageId: input.messageId ?? null,
      });
      const [inv] = await tx
        .insert(invoices)
        .values({ documentId: id })
        .returning({ id: invoices.id });
      if (input.messageId)
        await recordAttachment(
          input.messageId,
          input.filename,
          `received → invoice ${inv!.id}`,
          id,
          inv!.id,
          tx,
        );
      await event(tx, inv!.id, id, 'received', 'ok', {
        source: input.source,
        filename: input.filename,
        senderEmail: input.senderEmail ?? null,
      });
      return { duplicate: false as const, documentId: id, invoiceId: inv!.id };
    });
  } catch (err) {
    // Two copies racing: the unique sha256 index lets exactly one win.
    await storage().delete(key);
    const raced = await findBySha(sha256);
    if (raced) return raced;
    throw err;
  }
}

/**
 * Updates the outcome of one attachment in the e-mail intake log. n8n stores a message's
 * attachments concurrently, so the row is locked for the read-modify-write.
 */
async function recordAttachment(
  messageId: string,
  filename: string,
  outcome: string,
  documentId: string | null,
  invoiceId: string | null,
  outer?: DbOrTx,
): Promise<void> {
  const run = async (tx: DbOrTx) => {
    const [msg] = await tx
      .select()
      .from(emailMessages)
      .where(eq(emailMessages.messageId, messageId))
      .for('update');
    if (!msg) return;
    const attachments = msg.attachments.map((a) =>
      a.filename === filename
        ? { ...a, outcome, documentId: documentId ?? undefined, invoiceId: invoiceId ?? undefined }
        : a,
    );
    await tx.update(emailMessages).set({ attachments }).where(eq(emailMessages.id, msg.id));
  };
  if (outer) await run(outer);
  else await db().transaction(run);
}

async function findBySha(sha256: string): Promise<IntakeResult | null> {
  const [row] = await db()
    .select({
      id: documents.id,
      filename: documents.filename,
      createdAt: documents.createdAt,
      invoiceId: invoices.id,
    })
    .from(documents)
    .leftJoin(invoices, eq(invoices.documentId, documents.id))
    .where(eq(documents.sha256, sha256));
  if (!row) return null;
  return {
    duplicate: true,
    documentId: row.id,
    invoiceId: row.invoiceId,
    filename: row.filename,
    receivedAt: row.createdAt.toISOString(),
  };
}

// --- extraction results + validation ------------------------------------------------------

export interface ValidationOutcome {
  invoiceId: string;
  status: InvoiceStatus;
  reasons: string[];
  anomalies: { id: string; message: string }[];
  ruleResults: RuleResult[];
  lowConfidence: string[];
}

export async function recordExtraction(
  documentId: string,
  x: Extraction,
): Promise<ValidationOutcome> {
  const [inv] = await db().select().from(invoices).where(eq(invoices.documentId, documentId));
  if (!inv) throw notFound('Document');
  if (!['RECEIVED', 'FAILED', 'EXTRACTED'].includes(inv.status)) {
    throw conflict(`Invoice is already ${inv.status}`, { invoiceId: inv.id, status: inv.status });
  }
  await db().transaction(async (tx) => {
    await tx
      .update(documents)
      .set({ pages: x.document.pages.length, pageInfo: x.document.pages })
      .where(eq(documents.id, documentId));
    await tx
      .update(invoices)
      .set({
        status: 'EXTRACTED',
        fields: x.fields,
        lineItems: x.lineItems,
        extracted: { fields: x.fields, lineItems: x.lineItems },
        extractedBy: x.extractedBy,
        extractionMs: x.extractionMs,
        warnings: x.warnings,
        exportError: null,
      })
      .where(eq(invoices.id, inv.id));
    await event(tx, inv.id, documentId, 'extracted', 'ok', {
      kind: x.document.kind,
      pages: x.document.pages.length,
      extractedBy: x.extractedBy,
      extractionMs: x.extractionMs,
      ocrMeanConfidence: x.document.ocrMeanConfidence ?? null,
      warnings: x.warnings,
    });
  });
  return validateAndRoute(inv.id);
}

/** Builds the rule context: vendor match, the vendor's other invoices, today, settings. */
export async function evaluate(
  draft: Draft,
  invoiceId: string | null,
  tx: DbOrTx = db(),
): Promise<{ rules: RuleResult[]; decision: RoutingDecision; vendorId: string | null }> {
  const settings = await getSettings(tx);
  const master = await tx.select().from(vendors);
  const name =
    typeof draft.fields.vendorName.value === 'string' ? draft.fields.vendorName.value : null;
  const taxId =
    typeof draft.fields.vendorTaxId.value === 'string' ? draft.fields.vendorTaxId.value : null;
  const match = matchVendor(name, taxId, master);
  const vendor = match ? master.find((v) => v.id === match.vendorId)! : null;

  const excluded = ['FAILED'] as const;
  const others = vendor
    ? await tx
        .select({
          id: invoices.id,
          invoiceNumber: invoices.invoiceNumber,
          total: invoices.total,
          invoiceDate: invoices.invoiceDate,
          duplicateOfId: invoices.duplicateOfId,
        })
        .from(invoices)
        .where(
          and(
            eq(invoices.vendorId, vendor.id),
            invoiceId ? ne(invoices.id, invoiceId) : sql`true`,
            notInArray(invoices.status, [...excluded]),
          ),
        )
    : [];
  const ctx: RuleContext = {
    today: today(),
    vendor: vendor
      ? {
          id: vendor.id,
          name: vendor.name,
          requiresPo: vendor.requiresPo,
          avgTotal: vendor.avgTotal,
          invoiceCount: vendor.invoiceCount,
          bankFingerprint: vendor.bankFingerprint,
          bankLast4: vendor.bankLast4,
        }
      : null,
    // A copy already marked as a duplicate is not an original to compare against.
    others: others.filter((o) => o.duplicateOfId === null),
  };
  const rules = runRules(draft, ctx);
  const decision = route(draft, rules, settings);
  return { rules, decision, vendorId: vendor?.id ?? null };
}

function columnsFrom(fields: ExtractedFields) {
  const s = (n: FieldName) => {
    const v = fields[n]?.value;
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  };
  const iso = (n: FieldName) => {
    const v = s(n);
    return v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
  };
  const total = toCents(s('total'));
  return {
    total: total === null ? null : fromCents(total),
    currency: s('currency'),
    invoiceNumber: s('invoiceNumber'),
    invoiceDate: iso('invoiceDate'),
    dueDate: iso('dueDate'),
  };
}

/** Runs the rules and routes a freshly extracted invoice (system decision; n8n acts on it). */
export async function validateAndRoute(invoiceId: string): Promise<ValidationOutcome> {
  const inv = await getRow(invoiceId);
  if (!inv.fields || !inv.lineItems) throw conflict('Invoice has not been extracted yet');
  const { rules, decision, vendorId } = await evaluate(
    { fields: inv.fields, lineItems: inv.lineItems },
    inv.id,
  );
  await db().transaction(async (tx) => {
    await tx
      .update(invoices)
      .set({
        status: decision.status,
        vendorId,
        ruleResults: rules,
        reviewReasons: decision.reasons,
        overallConfidence: decision.overallConfidence,
        approvedAt: decision.status === 'APPROVED' ? new Date() : null,
        ...columnsFrom(inv.fields!),
      })
      .where(eq(invoices.id, inv.id));
    await event(
      tx,
      inv.id,
      inv.documentId,
      'validated',
      decision.status === 'NEEDS_REVIEW' ? 'info' : 'ok',
      {
        status: decision.status,
        failedRules: rules.filter((r) => !r.passed).map((r) => r.id),
        lowConfidence: decision.lowConfidence,
        overallConfidence: decision.overallConfidence,
      },
    );
    if (decision.status !== 'NEEDS_REVIEW') {
      await tx.insert(reviewActions).values({
        invoiceId: inv.id,
        action: 'AUTO_APPROVE',
        reason:
          decision.status === 'PENDING_ADMIN'
            ? 'All fields confident and all rules passed; above the approval limit'
            : 'All fields confident and all rules passed',
      });
    }
  });
  // n8n (workflow 10) branches on this answer: export when APPROVED, alert on anomalies.
  return {
    invoiceId: inv.id,
    status: decision.status,
    reasons: decision.reasons,
    anomalies: decision.anomalies.map((a) => ({ id: a.id, message: a.message })),
    ruleResults: rules,
    lowConfidence: decision.lowConfidence,
  };
}

// --- reads --------------------------------------------------------------------------------

export async function getRow(id: string, tx: DbOrTx = db()): Promise<InvoiceRow> {
  const [row] = await tx.select().from(invoices).where(eq(invoices.id, id));
  if (!row) throw notFound('Invoice');
  return row;
}

// --- review -------------------------------------------------------------------------------

const REVIEWABLE: InvoiceStatus[] = ['NEEDS_REVIEW', 'PENDING_ADMIN'];

function assertReviewable(inv: InvoiceRow): void {
  if (!REVIEWABLE.includes(inv.status)) {
    throw new HttpError(
      409,
      'NOT_REVIEWABLE',
      `Invoice is ${inv.status}; only invoices awaiting review can change`,
    );
  }
}

const asText = (v: FieldValue['value'] | undefined) =>
  v === null || v === undefined ? null : typeof v === 'boolean' ? String(v) : v;

export interface EditInput {
  fields?: Partial<Record<FieldName, string | boolean | null>>;
  lineItems?: { description: string; qty: string; unitPrice: string; amount: string }[];
}

/** Applies reviewer edits to a draft copy (no DB writes) and lists the field changes. */
export function applyEdits(
  base: { fields: ExtractedFields; lineItems: LineItemRow[] },
  edit: EditInput,
): { draft: Draft; changes: { field: string; before: string | null; after: string | null }[] } {
  const fields = structuredClone(base.fields);
  const changes: { field: string; before: string | null; after: string | null }[] = [];
  for (const [name, value] of Object.entries(edit.fields ?? {}) as [
    FieldName,
    string | boolean | null,
  ][]) {
    if (!FIELD_NAMES.includes(name)) continue;
    const current = fields[name];
    const next = typeof value === 'string' ? value.trim() || null : value;
    if (asText(current.value) === asText(next)) continue;
    changes.push({ field: name, before: asText(current.value), after: asText(next) });
    // A human-entered value is certain; keep the box so the reviewer still sees where it was.
    fields[name] = { ...current, value: next, confidence: 1, edited: true };
  }
  let lineItems = base.lineItems;
  if (edit.lineItems) {
    lineItems = edit.lineItems.map((li, i) => {
      const old = base.lineItems[i];
      const cell = (key: 'description' | 'qty' | 'unitPrice' | 'amount'): FieldValue => {
        const prev = old?.[key];
        const value = li[key].trim();
        if (prev && asText(prev.value) === value) return prev;
        changes.push({ field: `lineItems.${i}.${key}`, before: asText(prev?.value), after: value });
        return {
          value,
          confidence: 1,
          sourceText: prev?.sourceText ?? null,
          bbox: prev?.bbox ?? null,
          edited: true,
        };
      };
      return {
        description: cell('description'),
        qty: cell('qty'),
        unitPrice: cell('unitPrice'),
        amount: cell('amount'),
        bbox: old?.bbox ?? null,
      };
    });
    for (let i = edit.lineItems.length; i < base.lineItems.length; i++) {
      changes.push({
        field: `lineItems.${i}`,
        before: asText(base.lineItems[i]!.description.value),
        after: null,
      });
    }
  }
  return { draft: { fields, lineItems }, changes };
}

/** Live re-validation for the review screen: runs the rules on unsaved edits. */
export async function previewValidation(id: string, edit: EditInput) {
  const inv = await getRow(id);
  if (!inv.fields || !inv.lineItems) throw conflict('Invoice has not been extracted yet');
  const { draft } = applyEdits({ fields: inv.fields, lineItems: inv.lineItems }, edit);
  const { rules, decision } = await evaluate(draft, id);
  return { ruleResults: rules, reasons: decision.reasons, lowConfidence: decision.lowConfidence };
}

export async function saveEdits(id: string, user: AuthUser, edit: EditInput) {
  return db().transaction(async (tx) => {
    const [inv] = await tx.select().from(invoices).where(eq(invoices.id, id)).for('update');
    if (!inv) throw notFound('Invoice');
    assertReviewable(inv);
    const { draft, changes } = applyEdits({ fields: inv.fields!, lineItems: inv.lineItems! }, edit);
    if (changes.length === 0) return { changed: 0 };
    const { rules, decision, vendorId } = await evaluate(draft, id, tx);
    await tx
      .update(invoices)
      .set({
        fields: draft.fields,
        lineItems: draft.lineItems,
        vendorId,
        ruleResults: rules,
        reviewReasons: decision.reasons,
        overallConfidence: decision.overallConfidence,
        ...columnsFrom(draft.fields),
      })
      .where(eq(invoices.id, id));
    await tx
      .insert(corrections)
      .values(changes.map((c) => ({ ...c, invoiceId: id, userId: user.id })));
    return { changed: changes.length };
  });
}

export interface ApproveInput {
  /** Required when rules still fail: why the reviewer approves anyway. */
  overrideReason?: string;
  /** Add the (new) vendor to the vendor master on approval. */
  createVendor?: boolean;
}

export async function approve(id: string, user: AuthUser, input: ApproveInput) {
  const outcome = await db().transaction(async (tx) => {
    const [inv] = await tx.select().from(invoices).where(eq(invoices.id, id)).for('update');
    if (!inv) throw notFound('Invoice');
    assertReviewable(inv);
    if (inv.status === 'PENDING_ADMIN' && user.role !== 'ADMIN') {
      throw new HttpError(
        403,
        'ADMIN_REQUIRED',
        'This invoice is above the approval limit: a finance admin must approve it',
      );
    }
    const draft = { fields: inv.fields!, lineItems: inv.lineItems! };
    const { rules, vendorId } = await evaluate(draft, id, tx);
    const failing = rules.filter(
      (r) => !r.passed && !(r.id === 'known_vendor' && input.createVendor),
    );
    if (failing.length > 0 && !input.overrideReason?.trim()) {
      throw new HttpError(
        422,
        'RULES_FAILING',
        'Some checks still fail. Fix the fields, or give a reason for approving anyway.',
        failing.map((r) => ({ id: r.id, message: r.message })),
      );
    }
    const settings = await getSettings(tx);
    const cents = toCents(inv.total);
    const needsAdmin =
      inv.status === 'NEEDS_REVIEW' &&
      user.role !== 'ADMIN' &&
      settings.approvalLimit !== null &&
      cents !== null &&
      cents > settings.approvalLimit * 100;

    let finalVendorId = vendorId;
    if (!finalVendorId && input.createVendor)
      finalVendorId = await createVendorFrom(tx, inv.fields!);
    else if (finalVendorId) await learnVendor(tx, finalVendorId, inv.fields!, rules);

    const status: InvoiceStatus = needsAdmin ? 'PENDING_ADMIN' : 'APPROVED';
    await tx
      .update(invoices)
      .set({
        status,
        vendorId: finalVendorId,
        ruleResults: rules,
        approvedAt: status === 'APPROVED' ? new Date() : null,
        reviewReasons: needsAdmin
          ? [`Above the approval limit: waiting for a finance admin`]
          : inv.reviewReasons,
      })
      .where(eq(invoices.id, id));
    const reason = [input.overrideReason?.trim(), needsAdmin ? 'sent to finance admin' : null]
      .filter(Boolean)
      .join('; ');
    await tx.insert(reviewActions).values({
      invoiceId: id,
      userId: user.id,
      action: inv.status === 'PENDING_ADMIN' ? 'ADMIN_APPROVE' : 'APPROVE',
      reason: reason || null,
    });
    await event(tx, id, inv.documentId, 'reviewed', 'ok', {
      action: 'approve',
      by: user.email,
      status,
      overridden: failing.map((r) => r.id),
    });
    return { status };
  });
  if (outcome.status === 'APPROVED') await requestExport(id);
  return outcome;
}

/** On approval: a vendor without bank details on file gets them (never overwritten). */
async function learnVendor(
  tx: DbOrTx,
  vendorId: string,
  fields: ExtractedFields,
  rules: RuleResult[],
) {
  const account = typeof fields.bankAccount.value === 'string' ? fields.bankAccount.value : null;
  const bankChanged = rules.some((r) => r.id === 'bank_details_changed' && !r.passed);
  if (!account || bankChanged) return;
  await tx
    .update(vendors)
    .set({ bankFingerprint: bankFingerprint(account), bankLast4: last4(account) })
    .where(and(eq(vendors.id, vendorId), isNull(vendors.bankFingerprint)));
}

async function createVendorFrom(tx: DbOrTx, fields: ExtractedFields): Promise<string> {
  const name = typeof fields.vendorName.value === 'string' ? fields.vendorName.value.trim() : '';
  if (!name)
    throw new HttpError(422, 'VENDOR_NAME_REQUIRED', 'Enter the vendor name before adding it');
  const account = typeof fields.bankAccount.value === 'string' ? fields.bankAccount.value : null;
  const [existing] = await tx
    .select({ id: vendors.id })
    .from(vendors)
    .where(sql`lower(${vendors.name}) = lower(${name})`);
  if (existing) return existing.id;
  const [row] = await tx
    .insert(vendors)
    .values({
      name,
      taxId: typeof fields.vendorTaxId.value === 'string' ? fields.vendorTaxId.value : null,
      bankFingerprint: account ? bankFingerprint(account) : null,
      bankLast4: account ? last4(account) : null,
      currency: typeof fields.currency.value === 'string' ? fields.currency.value : null,
    })
    .returning({ id: vendors.id });
  return row!.id;
}

export async function reject(
  id: string,
  user: AuthUser,
  reason: string,
  duplicateOfId?: string | null,
) {
  return db().transaction(async (tx) => {
    const [inv] = await tx.select().from(invoices).where(eq(invoices.id, id)).for('update');
    if (!inv) throw notFound('Invoice');
    assertReviewable(inv);
    if (duplicateOfId) await getRow(duplicateOfId, tx);
    const action = duplicateOfId !== undefined ? 'DUPLICATE' : 'REJECT';
    await tx
      .update(invoices)
      .set({ status: 'REJECTED', completedAt: new Date(), duplicateOfId: duplicateOfId ?? null })
      .where(eq(invoices.id, id));
    await tx.insert(reviewActions).values({ invoiceId: id, userId: user.id, action, reason });
    await event(tx, id, inv.documentId, 'reviewed', 'ok', {
      action: action === 'DUPLICATE' ? 'duplicate' : 'reject',
      by: user.email,
      reason,
      duplicateOfId: duplicateOfId ?? null,
    });
    return { status: 'REJECTED' as const };
  });
}

/** Best guess for "Mark as duplicate": the invoice a failing duplicate rule points at. */
export function duplicateCandidate(inv: InvoiceRow): string | null {
  const hit = (inv.ruleResults ?? []).find(
    (r) =>
      !r.passed && (r.id === 'duplicate_number' || r.id === 'duplicate_amount_date') && r.related,
  );
  return hit?.related?.invoiceId ?? null;
}

// --- export -------------------------------------------------------------------------------

export async function requestExport(invoiceId: string): Promise<void> {
  const ok = await trigger(WEBHOOKS.exportApproved, { invoiceId });
  if (!ok) {
    await event(db(), invoiceId, null, 'exported', 'failed', {
      error: 'export workflow could not be started',
    });
    logger.warn(
      { invoiceId },
      'export trigger failed; the invoice stays APPROVED and can be retried',
    );
  }
}

export async function markExported(invoiceId: string, ref: string, executionId?: string | null) {
  return db().transaction(async (tx) => {
    const [inv] = await tx.select().from(invoices).where(eq(invoices.id, invoiceId)).for('update');
    if (!inv) throw notFound('Invoice');
    if (inv.status === 'EXPORTED') return { status: inv.status, ref: inv.exportedRef };
    if (inv.status !== 'APPROVED') throw conflict(`Invoice is ${inv.status}, not APPROVED`);
    await tx
      .update(invoices)
      .set({ status: 'EXPORTED', exportedRef: ref, exportError: null, completedAt: new Date() })
      .where(eq(invoices.id, invoiceId));
    // Running average per vendor, used by the 3× anomaly rule.
    if (inv.vendorId && inv.total) {
      await tx
        .update(vendors)
        .set({
          avgTotal: sql`round((${vendors.avgTotal} * ${vendors.invoiceCount} + ${inv.total}) / (${vendors.invoiceCount} + 1), 2)`,
          invoiceCount: sql`${vendors.invoiceCount} + 1`,
        })
        .where(eq(vendors.id, inv.vendorId));
    }
    await event(tx, invoiceId, inv.documentId, 'exported', 'ok', {
      ref,
      executionId: executionId ?? null,
    });
    return { status: 'EXPORTED' as const, ref };
  });
}

export async function markExportFailed(
  invoiceId: string,
  error: string,
  executionId?: string | null,
) {
  const inv = await getRow(invoiceId);
  if (inv.status !== 'APPROVED') return { status: inv.status };
  await db().transaction(async (tx) => {
    await tx
      .update(invoices)
      .set({ status: 'FAILED', exportError: error })
      .where(eq(invoices.id, invoiceId));
    await event(tx, invoiceId, inv.documentId, 'exported', 'failed', {
      error,
      executionId: executionId ?? null,
    });
  });
  await notify({
    kind: 'export_failed',
    title: `Export failed: invoice ${inv.invoiceNumber ?? invoiceId.slice(0, 8)}`,
    body: `The export workflow gave up after its retries.\nError: ${error}\nOpen the invoice and use "Retry export" once the target is reachable.`,
    invoiceId,
  });
  return { status: 'FAILED' as const };
}

/** FAILED by an export error → back to APPROVED and trigger the export again. */
export async function retryExport(invoiceId: string, user: AuthUser) {
  const inv = await getRow(invoiceId);
  if (inv.status !== 'FAILED' || !inv.exportError) {
    throw conflict('Only invoices whose export failed can be retried');
  }
  await db().transaction(async (tx) => {
    await tx
      .update(invoices)
      .set({ status: 'APPROVED', exportError: null })
      .where(eq(invoices.id, invoiceId));
    await tx.insert(reviewActions).values({ invoiceId, userId: user.id, action: 'RETRY_EXPORT' });
  });
  await requestExport(invoiceId);
  return { status: 'APPROVED' as const };
}

export async function exportLog(limit = 50) {
  return db()
    .select({
      id: exportAttempts.id,
      invoiceId: exportAttempts.invoiceId,
      target: exportAttempts.target,
      status: exportAttempts.status,
      ref: exportAttempts.ref,
      error: exportAttempts.error,
      executionId: exportAttempts.executionId,
      createdAt: exportAttempts.createdAt,
      invoiceNumber: invoices.invoiceNumber,
      total: invoices.total,
      currency: invoices.currency,
    })
    .from(exportAttempts)
    .innerJoin(invoices, eq(invoices.id, exportAttempts.invoiceId))
    .orderBy(desc(exportAttempts.createdAt))
    .limit(limit);
}
