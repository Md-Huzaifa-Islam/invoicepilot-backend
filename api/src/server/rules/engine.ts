import { bankFingerprint, last4 } from '../../lib/bank.js';
import { daysBetween, isIsoDate } from '../../lib/dates.js';
import { formatMoney, fromCents, toCents } from '../../lib/money.js';
import {
  FIELD_LABELS,
  FIELD_NAMES,
  type ExtractedFields,
  type LineItemRow,
  type RuleResult,
} from '../types.js';

/** Amounts within one cent are equal (spec §4.3: ±0.01). */
export const TOLERANCE_CENTS = 1;
export const DUPLICATE_WINDOW_DAYS = 7;
export const ANOMALY_FACTOR = 3;

export interface VendorFacts {
  id: string;
  name: string;
  requiresPo: boolean;
  avgTotal: string;
  invoiceCount: number;
  bankFingerprint: string | null;
  bankLast4: string | null;
}

export interface OtherInvoice {
  id: string;
  invoiceNumber: string | null;
  total: string | null;
  invoiceDate: string | null;
}

export interface RuleContext {
  today: string;
  vendor: VendorFacts | null;
  /** Earlier invoices from the same vendor (excluding this one and rejected duplicates). */
  others: OtherInvoice[];
}

export interface Draft {
  fields: ExtractedFields;
  lineItems: LineItemRow[];
}

const v = (fields: ExtractedFields, name: keyof ExtractedFields) => {
  const value = fields[name]?.value;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
};
const normNumber = (s: string | null) => (s ? s.toUpperCase().replace(/[^A-Z0-9]/g, '') : null);

function rule(
  id: string,
  label: string,
  passed: boolean,
  message: string,
  fields: string[],
  extra: Partial<RuleResult> = {},
): RuleResult {
  return {
    id,
    label,
    passed,
    severity: 'error',
    message: passed ? '' : message,
    fields: passed ? [] : fields,
    ...extra,
  };
}

export function runRules(draft: Draft, ctx: RuleContext): RuleResult[] {
  const f = draft.fields;
  const results: RuleResult[] = [];

  // Required fields: nothing gets paid without these.
  const required = ['vendorName', 'invoiceNumber', 'invoiceDate', 'total'] as const;
  const missing = required.filter((n) => v(f, n) === null);
  results.push(
    rule(
      'required_fields',
      'Required fields present',
      missing.length === 0,
      `Missing: ${missing.map((n) => FIELD_LABELS[n]).join(', ')}`,
      [...missing],
    ),
  );

  // Math: line items add up to the subtotal; subtotal + tax = total.
  const subtotal = toCents(v(f, 'subtotal'));
  const tax = toCents(v(f, 'tax'));
  const total = toCents(v(f, 'total'));
  const amounts = draft.lineItems.map((li) => toCents(li.amount.value));
  if (draft.lineItems.length > 0 && subtotal !== null && amounts.every((a) => a !== null)) {
    const sum = (amounts as number[]).reduce((a, b) => a + b, 0);
    const diff = Math.abs(sum - subtotal);
    results.push(
      rule(
        'math_line_items',
        'Line items add up to the subtotal',
        diff <= TOLERANCE_CENTS,
        `Line items add up to ${fromCents(sum)}, but the subtotal says ${fromCents(subtotal)} (off by ${fromCents(diff)})`,
        ['subtotal', 'lineItems'],
      ),
    );
  }
  if (subtotal !== null && tax !== null && total !== null) {
    const diff = Math.abs(subtotal + tax - total);
    results.push(
      rule(
        'math_total',
        'Subtotal + tax = total',
        diff <= TOLERANCE_CENTS,
        `${fromCents(subtotal)} + ${fromCents(tax)} = ${fromCents(subtotal + tax)}, but the total says ${fromCents(total)}`,
        ['subtotal', 'tax', 'total'],
      ),
    );
  }

  // Dates.
  const invoiceDate = v(f, 'invoiceDate');
  const dueDate = v(f, 'dueDate');
  if (invoiceDate && isIsoDate(invoiceDate)) {
    results.push(
      rule(
        'invoice_date_not_future',
        'Invoice date is not in the future',
        invoiceDate <= ctx.today,
        `Invoice date ${invoiceDate} is in the future`,
        ['invoiceDate'],
      ),
    );
    if (dueDate && isIsoDate(dueDate)) {
      results.push(
        rule(
          'due_after_invoice',
          'Due date on or after the invoice date',
          dueDate >= invoiceDate,
          `Due date ${dueDate} is before the invoice date ${invoiceDate}`,
          ['dueDate', 'invoiceDate'],
        ),
      );
    }
  }

  // Vendor master.
  results.push(
    rule(
      'known_vendor',
      'Vendor is in the vendor master',
      ctx.vendor !== null,
      `New vendor "${v(f, 'vendorName') ?? 'unknown'}" is not in the vendor master: check it is genuine before paying`,
      ['vendorName'],
      { severity: 'warning' },
    ),
  );

  // Duplicates.
  const number = normNumber(v(f, 'invoiceNumber'));
  const sameNumber = number
    ? ctx.others.find((o) => normNumber(o.invoiceNumber) === number)
    : undefined;
  results.push(
    rule(
      'duplicate_number',
      'Invoice number not seen before for this vendor',
      !sameNumber,
      `Possible duplicate: invoice ${v(f, 'invoiceNumber')} from this vendor was already received`,
      ['invoiceNumber'],
      {
        anomaly: true,
        related: sameNumber
          ? { invoiceId: sameNumber.id, invoiceNumber: sameNumber.invoiceNumber }
          : null,
      },
    ),
  );
  const similar =
    total !== null && invoiceDate && isIsoDate(invoiceDate)
      ? ctx.others.find(
          (o) =>
            o !== sameNumber &&
            toCents(o.total) === total &&
            o.invoiceDate !== null &&
            Math.abs(daysBetween(o.invoiceDate, invoiceDate)) <= DUPLICATE_WINDOW_DAYS,
        )
      : undefined;
  results.push(
    rule(
      'duplicate_amount_date',
      'No invoice with the same total within 7 days',
      !similar,
      `Possible duplicate: invoice ${similar?.invoiceNumber ?? ''} from this vendor has the same total (${formatMoney(v(f, 'total'))}) and is dated within ${DUPLICATE_WINDOW_DAYS} days`,
      ['total', 'invoiceDate'],
      {
        anomaly: true,
        related: similar ? { invoiceId: similar.id, invoiceNumber: similar.invoiceNumber } : null,
      },
    ),
  );

  // Anomalies that need the vendor's history.
  if (ctx.vendor) {
    const avg = toCents(ctx.vendor.avgTotal) ?? 0;
    if (avg > 0 && total !== null) {
      results.push(
        rule(
          'total_vs_average',
          `Total within ${ANOMALY_FACTOR}× the vendor's average`,
          total <= ANOMALY_FACTOR * avg,
          `Total ${fromCents(total)} is ${(total / avg).toFixed(1)}× this vendor's average of ${fromCents(avg)}`,
          ['total'],
          { anomaly: true },
        ),
      );
    }
    const account = v(f, 'bankAccount');
    if (ctx.vendor.bankFingerprint && account) {
      results.push(
        rule(
          'bank_details_changed',
          'Bank details match the vendor record',
          bankFingerprint(account) === ctx.vendor.bankFingerprint,
          `Bank details changed: the invoice asks for payment to an account ending ${last4(account)}, the vendor record has one ending ${ctx.vendor.bankLast4 ?? '????'}. Confirm with the vendor by phone before paying (common invoice-fraud pattern)`,
          ['bankAccount'],
          { anomaly: true },
        ),
      );
    }
    if (ctx.vendor.requiresPo) {
      results.push(
        rule(
          'po_required',
          'PO number present (vendor requires one)',
          v(f, 'poNumber') !== null,
          `${ctx.vendor.name} requires a purchase order number, but none is on the invoice`,
          ['poNumber'],
        ),
      );
    }
  }
  return results;
}

export interface RoutingSettings {
  confidenceThreshold: number;
  autoApprove: boolean;
  /** Totals above this need a finance-admin approval after the clerk (null = never). */
  approvalLimit: number | null;
}

export interface RoutingDecision {
  status: 'APPROVED' | 'PENDING_ADMIN' | 'NEEDS_REVIEW';
  reasons: string[];
  lowConfidence: string[];
  overallConfidence: number;
  anomalies: RuleResult[];
}

export function lowConfidenceFields(draft: Draft, threshold: number): string[] {
  const low: string[] = FIELD_NAMES.filter((n) => (draft.fields[n]?.confidence ?? 0) < threshold);
  draft.lineItems.forEach((li, i) => {
    for (const cell of ['description', 'qty', 'unitPrice', 'amount'] as const) {
      if (li[cell].confidence < threshold) low.push(`lineItems.${i}.${cell}`);
    }
  });
  return low;
}

export function overallConfidence(draft: Draft): number {
  const values = [
    ...FIELD_NAMES.map((n) => draft.fields[n]?.confidence ?? 0),
    ...draft.lineItems.flatMap((li) => [li.qty, li.unitPrice, li.amount].map((c) => c.confidence)),
  ];
  return Math.round(Math.min(...values) * 1000) / 1000;
}

/**
 * Auto-approve only when every field is at or above the threshold and no rule failed; any
 * failed rule (red or amber) sends the invoice to a human, never straight to export.
 */
export function route(draft: Draft, rules: RuleResult[], s: RoutingSettings): RoutingDecision {
  const low = lowConfidenceFields(draft, s.confidenceThreshold);
  const failed = rules.filter((r) => !r.passed);
  const reasons: string[] = failed.map((r) => r.message);
  if (low.length > 0) {
    const named = low.slice(0, 6).map((n) => {
      if (n.startsWith('lineItems.')) return `line ${Number(n.split('.')[1]) + 1}`;
      return `${FIELD_LABELS[n as keyof typeof FIELD_LABELS]} (${Math.round((draft.fields[n as keyof ExtractedFields]?.confidence ?? 0) * 100)}%)`;
    });
    const unique = [...new Set(named)];
    reasons.push(
      `Low extraction confidence: ${unique.join(', ')}${low.length > 6 ? ` and ${low.length - 6} more` : ''}`,
    );
  }
  const total = toCents(draft.fields.total.value);
  let status: RoutingDecision['status'] = 'NEEDS_REVIEW';
  if (failed.length === 0 && low.length === 0) {
    if (!s.autoApprove) reasons.push('Auto-approval is turned off in settings');
    else if (s.approvalLimit !== null && total !== null && total > s.approvalLimit * 100) {
      status = 'PENDING_ADMIN';
      reasons.push(
        `Total above the ${formatMoney(s.approvalLimit)} approval limit: needs a finance admin`,
      );
    } else status = 'APPROVED';
  }
  return {
    status,
    reasons,
    lowConfidence: low,
    overallConfidence: overallConfidence(draft),
    anomalies: failed.filter((r) => r.anomaly),
  };
}
