import { and, between, eq, gte, inArray, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '../db/client.js';
import { invoices, notifications, pipelineEvents, reviewActions, vendors } from '../db/schema.js';
import { addDays, today } from '../lib/dates.js';
import { formatMoney } from '../lib/money.js';
import { event, getRow } from './invoices.js';
import { notify, type NotificationKind } from './notify.js';

const HOUR = 3_600_000;

async function sentRecently(kind: NotificationKind, invoiceId: string | null, sinceMs: number) {
  const [row] = await db()
    .select({ n: sql<number>`count(*)::int` })
    .from(notifications)
    .where(
      and(
        eq(notifications.kind, kind),
        invoiceId ? eq(notifications.invoiceId, invoiceId) : sql`true`,
        gte(notifications.createdAt, new Date(Date.now() - sinceMs)),
      ),
    );
  return (row?.n ?? 0) > 0;
}

async function label(invoiceId: string) {
  const [row] = await db()
    .select({ inv: invoices, vendor: vendors.name })
    .from(invoices)
    .leftJoin(vendors, eq(vendors.id, invoices.vendorId))
    .where(eq(invoices.id, invoiceId));
  if (!row) return { text: invoiceId.slice(0, 8), inv: null };
  const vendor =
    row.vendor ?? (row.inv.fields?.vendorName.value as string | null) ?? 'Unknown vendor';
  return { text: `${vendor} ${row.inv.invoiceNumber ?? ''}`.trim(), inv: row.inv };
}

export async function composeAndSend(
  kind: 'anomaly' | 'due_soon' | 'digest' | 'workflow_error',
  payload: unknown,
) {
  switch (kind) {
    case 'anomaly':
      return anomaly(z.object({ invoiceId: z.string().uuid() }).parse(payload));
    case 'due_soon':
      return dueSoon();
    case 'digest':
      return digest(z.object({ force: z.boolean().default(false) }).parse(payload ?? {}));
    case 'workflow_error':
      return workflowError(
        z
          .object({
            workflow: z.string().default('unknown workflow'),
            node: z.string().nullish(),
            message: z.string().default('unknown error'),
            executionId: z.union([z.string(), z.number()]).nullish(),
            invoiceId: z.string().uuid().nullish(),
          })
          .parse(payload ?? {}),
      );
  }
}

async function anomaly({ invoiceId }: { invoiceId: string }) {
  // n8n may retry the webhook; one alert per invoice per hour is enough.
  if (await sentRecently('anomaly', invoiceId, HOUR))
    return { sent: 0, skipped: 'already notified' };
  const { text, inv } = await label(invoiceId);
  const failing = (inv?.ruleResults ?? []).filter((r) => r.anomaly && !r.passed);
  if (!inv || failing.length === 0) return { sent: 0, skipped: 'no anomalies' };
  const body = [
    `${failing.length === 1 ? 'A check' : `${failing.length} checks`} flagged ${text} (${formatMoney(inv.total, inv.currency)}):`,
    ...failing.map((r) => `• ${r.message}`),
    'The invoice is held for review and will not be exported until someone approves it.',
  ].join('\n');
  await notify({ kind: 'anomaly', title: `Anomaly: ${text}`, body, invoiceId });
  await event(db(), invoiceId, inv.documentId, 'notified', 'info', {
    kind: 'anomaly',
    rules: failing.map((r) => r.id),
  });
  return { sent: 1 };
}

async function dueSoon() {
  const from = today();
  const to = addDays(from, 3);
  const rows = await db()
    .select({ inv: invoices, vendor: vendors.name })
    .from(invoices)
    .leftJoin(vendors, eq(vendors.id, invoices.vendorId))
    .where(
      and(
        between(invoices.dueDate, from, to),
        notInArray(invoices.status, ['EXPORTED', 'REJECTED']),
      ),
    );
  let sent = 0;
  for (const { inv, vendor } of rows) {
    if (await sentRecently('due_soon', inv.id, 24 * HOUR)) continue;
    const who = vendor ?? (inv.fields?.vendorName.value as string | null) ?? 'Unknown vendor';
    await notify({
      kind: 'due_soon',
      title:
        `Due ${inv.dueDate === from ? 'today' : `on ${inv.dueDate}`}: ${who} ${inv.invoiceNumber ?? ''}`.trim(),
      body: `${formatMoney(inv.total, inv.currency)} is due ${inv.dueDate} and the invoice is still ${inv.status.replace('_', ' ').toLowerCase()} (not exported for payment).`,
      invoiceId: inv.id,
    });
    sent += 1;
  }
  return { sent, checked: rows.length };
}

async function digest({ force }: { force: boolean }) {
  if (!force && (await sentRecently('digest', null, 20 * HOUR)))
    return { sent: 0, skipped: 'already sent today' };
  const since = new Date(Date.now() - 24 * HOUR);
  const count = async (where: ReturnType<typeof and>) =>
    (
      await db()
        .select({ n: sql<number>`count(*)::int` })
        .from(invoices)
        .where(where)
    )[0]?.n ?? 0;
  const received = await count(gte(invoices.createdAt, since));
  const exported = await count(
    and(eq(invoices.status, 'EXPORTED'), gte(invoices.completedAt, since)),
  );
  const rejected = await count(
    and(eq(invoices.status, 'REJECTED'), gte(invoices.completedAt, since)),
  );
  const waiting = await count(inArray(invoices.status, ['NEEDS_REVIEW', 'PENDING_ADMIN']));
  const failed = await count(eq(invoices.status, 'FAILED'));
  const [auto] = await db()
    .select({ n: sql<number>`count(*)::int` })
    .from(reviewActions)
    .where(and(eq(reviewActions.action, 'AUTO_APPROVE'), gte(reviewActions.createdAt, since)));
  const [anomalies] = await db()
    .select({ n: sql<number>`count(*)::int` })
    .from(pipelineEvents)
    .where(and(eq(pipelineEvents.stage, 'notified'), gte(pipelineEvents.createdAt, since)));
  const due = await db()
    .select({
      currency: invoices.currency,
      total: sql<string>`coalesce(sum(${invoices.total}), 0)::text`,
    })
    .from(invoices)
    .where(
      and(
        between(invoices.dueDate, today(), addDays(today(), 7)),
        notInArray(invoices.status, ['REJECTED']),
      ),
    )
    .groupBy(invoices.currency);
  const body = [
    `Last 24 hours: ${received} received, ${auto?.n ?? 0} auto-approved, ${exported} exported, ${rejected} rejected, ${anomalies?.n ?? 0} anomalies flagged.`,
    `Waiting for review: ${waiting}.${failed ? ` Failed: ${failed}.` : ''}`,
    due.length
      ? `Due in the next 7 days: ${due.map((d) => formatMoney(d.total, d.currency)).join(', ')}.`
      : 'Nothing due in the next 7 days.',
  ].join('\n');
  await notify({ kind: 'digest', title: `InvoicePilot daily digest (${today()})`, body });
  return { sent: 1 };
}

async function workflowError(p: {
  workflow: string;
  node?: string | null;
  message: string;
  executionId?: string | number | null;
  invoiceId?: string | null;
}) {
  if (p.invoiceId) {
    const inv = await getRow(p.invoiceId).catch(() => null);
    if (inv) {
      await event(db(), inv.id, inv.documentId, 'error', 'failed', {
        workflow: p.workflow,
        node: p.node ?? null,
        message: p.message,
        executionId: p.executionId ?? null,
      });
      if (['RECEIVED', 'EXTRACTED'].includes(inv.status)) {
        await db().update(invoices).set({ status: 'FAILED' }).where(eq(invoices.id, inv.id));
      }
    }
  }
  await notify({
    kind: 'workflow_error',
    title: `Workflow failed: ${p.workflow}`,
    body: `${p.node ? `Node "${p.node}": ` : ''}${p.message}${p.executionId ? `\nExecution ${p.executionId}` : ''}`,
    invoiceId: p.invoiceId ?? null,
  });
  return { sent: 1 };
}
