import { and, between, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';

import { db } from '../db/client.js';
import { corrections, invoices, pipelineEvents, vendors } from '../db/schema.js';
import { addDays, today } from '../lib/dates.js';
import { FIELD_LABELS, FIELD_NAMES } from './types.js';

/** Statuses where a human (or the auto-approval) has made the final call on the fields. */
const DECIDED = ['APPROVED', 'PENDING_ADMIN', 'EXPORTED', 'REJECTED'] as const;

export async function dashboard() {
  const d = db();
  const byStatus = await d
    .select({ status: invoices.status, n: sql<number>`count(*)::int` })
    .from(invoices)
    .groupBy(invoices.status);

  // Auto-approval rate: of the invoices the pipeline routed, how many went straight through.
  const [routed] = await d
    .select({ n: sql<number>`count(*)::int` })
    .from(pipelineEvents)
    .where(eq(pipelineEvents.stage, 'validated'));
  // Straight-through: the first validation routed it to APPROVED (no person involved).
  // Auto-routed to PENDING_ADMIN still needed a person, so it doesn't count.
  const [auto] = await d
    .select({ n: sql<number>`count(distinct ${pipelineEvents.invoiceId})::int` })
    .from(pipelineEvents)
    .where(
      and(
        eq(pipelineEvents.stage, 'validated'),
        sql`${pipelineEvents.detail}->>'status' = 'APPROVED'`,
      ),
    );

  // Processing time: received → exported or rejected.
  const [timing] = await d
    .select({
      avgMinutes: sql<
        number | null
      >`avg(extract(epoch from (${invoices.completedAt} - ${invoices.createdAt})) / 60)::float`,
      medianMinutes: sql<
        number | null
      >`percentile_cont(0.5) within group (order by extract(epoch from (${invoices.completedAt} - ${invoices.createdAt})) / 60)::float`,
      avgExtractionMs: sql<number | null>`avg(${invoices.extractionMs})::float`,
    })
    .from(invoices)
    .where(sql`${invoices.completedAt} is not null`);
  const [autoTiming] = await d
    .select({
      avgSeconds: sql<
        number | null
      >`avg(extract(epoch from (${invoices.completedAt} - ${invoices.createdAt})))::float`,
    })
    .from(invoices)
    .where(
      and(
        eq(invoices.status, 'EXPORTED'),
        sql`exists (select 1 from pipeline_events e where e.invoice_id = ${invoices.id} and e.stage = 'validated' and e.detail->>'status' = 'APPROVED')`,
      ),
    );

  // Field-level accuracy from corrections: a field counts as correct when nobody corrected it
  // on an invoice whose review finished.
  const [decided] = await d
    .select({ n: sql<number>`count(*)::int` })
    .from(invoices)
    .where(and(inArray(invoices.status, [...DECIDED]), sql`${invoices.extracted} is not null`));
  const corrected = await d
    .select({
      field: sql<string>`split_part(${corrections.field}, '.', 1)`,
      n: sql<number>`count(distinct ${corrections.invoiceId})::int`,
    })
    .from(corrections)
    .innerJoin(invoices, eq(invoices.id, corrections.invoiceId))
    .where(inArray(invoices.status, [...DECIDED]))
    .groupBy(sql`split_part(${corrections.field}, '.', 1)`);
  const n = decided?.n ?? 0;
  const fixes = new Map(corrected.map((r) => [r.field, r.n]));
  const fieldAccuracy = FIELD_NAMES.map((f) => ({
    field: f,
    label: FIELD_LABELS[f],
    corrected: fixes.get(f) ?? 0,
    accuracy: n ? 1 - (fixes.get(f) ?? 0) / n : null,
  }));
  const totalFixes = FIELD_NAMES.reduce((s, f) => s + (fixes.get(f) ?? 0), 0);

  const topVendors = await d
    .select({
      vendorId: vendors.id,
      name: vendors.name,
      currency: invoices.currency,
      spend: sql<string>`sum(${invoices.total})::text`,
      invoices: sql<number>`count(*)::int`,
    })
    .from(invoices)
    .innerJoin(vendors, eq(vendors.id, invoices.vendorId))
    .where(inArray(invoices.status, ['APPROVED', 'EXPORTED']))
    .groupBy(vendors.id, vendors.name, invoices.currency)
    .orderBy(desc(sql`sum(${invoices.total})`))
    .limit(8);

  const from = today();
  const upcoming = await d
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      dueDate: invoices.dueDate,
      total: invoices.total,
      currency: invoices.currency,
      status: invoices.status,
      vendor: sql<
        string | null
      >`coalesce(${vendors.name}, ${invoices.fields}->'vendorName'->>'value')`,
    })
    .from(invoices)
    .leftJoin(vendors, eq(vendors.id, invoices.vendorId))
    .where(
      and(
        between(invoices.dueDate, from, addDays(from, 14)),
        notInArray(invoices.status, ['REJECTED']),
      ),
    )
    .orderBy(invoices.dueDate)
    .limit(20);
  const upcomingTotals = await d
    .select({
      currency: invoices.currency,
      total: sql<string>`sum(${invoices.total})::text`,
      n: sql<number>`count(*)::int`,
    })
    .from(invoices)
    .where(
      and(
        between(invoices.dueDate, from, addDays(from, 14)),
        notInArray(invoices.status, ['REJECTED']),
      ),
    )
    .groupBy(invoices.currency);

  // Caught at intake (what the first validation flagged), so a later fix doesn't erase it.
  const caught = await d.execute<{ id: string; n: number }>(sql`
    select r as id, count(distinct e.invoice_id)::int as n
    from pipeline_events e, jsonb_array_elements_text(coalesce(e.detail->'failedRules', '[]'::jsonb)) r
    where e.stage = 'validated'
    group by 1`);
  const byRule = Object.fromEntries(caught.rows.map((r) => [r.id, r.n]));
  const ANOMALY_RULES = [
    'duplicate_number',
    'duplicate_amount_date',
    'total_vs_average',
    'bank_details_changed',
  ];
  const [exactDupes] = await d
    .select({ n: sql<number>`count(*)::int` })
    .from(pipelineEvents)
    .where(
      and(
        eq(pipelineEvents.stage, 'received'),
        sql`(${pipelineEvents.detail}->>'duplicateFile')::boolean`,
      ),
    );

  const since = addDays(from, -29);
  const daily = await d.execute<{
    day: string;
    received: number;
    auto: number;
    reviewed: number;
  }>(sql`
    select to_char(d, 'YYYY-MM-DD') as day,
      (select count(*)::int from invoices i where i.created_at::date = d) as received,
      (select count(*)::int from pipeline_events e where e.stage = 'validated' and e.detail->>'status' = 'APPROVED' and e.created_at::date = d) as auto,
      (select count(*)::int from review_actions ra where ra.action in ('APPROVE','ADMIN_APPROVE','REJECT','DUPLICATE') and ra.created_at::date = d) as reviewed
    from generate_series(${since}::date, ${from}::date, interval '1 day') d
    order by d`);

  return {
    byStatus: Object.fromEntries(byStatus.map((r) => [r.status, r.n])),
    totals: { invoices: byStatus.reduce((s, r) => s + r.n, 0), routed: routed?.n ?? 0 },
    autoApproval: {
      auto: auto?.n ?? 0,
      routed: routed?.n ?? 0,
      rate: routed?.n ? (auto?.n ?? 0) / routed.n : null,
    },
    processing: {
      avgMinutes: timing?.avgMinutes ?? null,
      medianMinutes: timing?.medianMinutes ?? null,
      autoPathSeconds: autoTiming?.avgSeconds ?? null,
      avgExtractionMs: timing?.avgExtractionMs ?? null,
    },
    accuracy: {
      decidedInvoices: n,
      corrections: totalFixes,
      overall: n ? 1 - totalFixes / (n * FIELD_NAMES.length) : null,
      fields: fieldAccuracy,
    },
    topVendors,
    upcoming: { items: upcoming, totals: upcomingTotals },
    anomalies: {
      byRule,
      exactDuplicateFiles: exactDupes?.n ?? 0,
      mathErrors: (byRule.math_line_items ?? 0) + (byRule.math_total ?? 0),
      fraudSignals:
        ANOMALY_RULES.reduce((s, id) => s + (byRule[id] ?? 0), 0) + (exactDupes?.n ?? 0),
    },
    daily: daily.rows,
    generatedAt: new Date().toISOString(),
    today: from,
  };
}
