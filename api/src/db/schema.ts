import { sql } from 'drizzle-orm';
import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import type { ExtractedFields, LineItemRow, PageInfo, RuleResult } from '../server/types.js';

const id = () => uuid('id').primaryKey().defaultRandom();
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

export const roleEnum = pgEnum('role', ['CLERK', 'ADMIN']);
export const sourceEnum = pgEnum('document_source', ['UPLOAD', 'EMAIL']);
export const statusEnum = pgEnum('invoice_status', [
  'RECEIVED',
  'EXTRACTED',
  'NEEDS_REVIEW',
  'APPROVED',
  'PENDING_ADMIN',
  'REJECTED',
  'EXPORTED',
  'FAILED',
]);
export const actionEnum = pgEnum('review_action', [
  'AUTO_APPROVE',
  'APPROVE',
  'ADMIN_APPROVE',
  'REJECT',
  'DUPLICATE',
  'REEXTRACT',
  'RETRY_EXPORT',
]);

export const users = pgTable('users', {
  id: id(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  role: roleEnum('role').notNull().default('CLERK'),
  createdAt: createdAt(),
});

export const vendors = pgTable(
  'vendors',
  {
    id: id(),
    name: text('name').notNull(),
    aliases: text('aliases')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    taxId: text('tax_id'),
    /** sha256 of the normalised bank account; the account itself is never stored. */
    bankFingerprint: text('bank_fingerprint'),
    /** Last 4 characters, for display ("•••• 2619"). */
    bankLast4: text('bank_last4'),
    requiresPo: boolean('requires_po').notNull().default(false),
    avgTotal: numeric('avg_total', { precision: 14, scale: 2 }).notNull().default('0'),
    invoiceCount: integer('invoice_count').notNull().default(0),
    currency: text('currency'),
    email: text('email'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('vendors_name_key').on(sql`lower(${t.name})`)],
);

export const documents = pgTable('documents', {
  id: id(),
  filename: text('filename').notNull(),
  mime: text('mime').notNull(),
  size: integer('size').notNull(),
  sha256: text('sha256').notNull().unique(),
  storagePath: text('storage_path').notNull(),
  source: sourceEnum('source').notNull(),
  senderEmail: text('sender_email'),
  emailMessageId: text('email_message_id'),
  pages: integer('pages'),
  pageInfo: jsonb('page_info').$type<PageInfo[]>(),
  createdAt: createdAt(),
});

export const invoices = pgTable(
  'invoices',
  {
    id: id(),
    documentId: uuid('document_id')
      .notNull()
      .unique()
      .references(() => documents.id, { onDelete: 'cascade' }),
    vendorId: uuid('vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    status: statusEnum('status').notNull().default('RECEIVED'),
    /** Current values (after any reviewer edits). */
    fields: jsonb('fields').$type<ExtractedFields>(),
    lineItems: jsonb('line_items').$type<LineItemRow[]>(),
    /** What the extractor returned, kept for accuracy stats and "reset field". */
    extracted: jsonb('extracted').$type<{ fields: ExtractedFields; lineItems: LineItemRow[] }>(),
    total: numeric('total', { precision: 14, scale: 2 }),
    currency: text('currency'),
    invoiceNumber: text('invoice_number'),
    invoiceDate: date('invoice_date'),
    dueDate: date('due_date'),
    overallConfidence: real('overall_confidence'),
    ruleResults: jsonb('rule_results').$type<RuleResult[]>(),
    reviewReasons: text('review_reasons')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    extractedBy: text('extracted_by'),
    extractionMs: integer('extraction_ms'),
    warnings: text('warnings')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    exportedRef: text('exported_ref'),
    exportError: text('export_error'),
    duplicateOfId: uuid('duplicate_of_id'),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('invoices_vendor_number_idx').on(t.vendorId, t.invoiceNumber),
    index('invoices_status_idx').on(t.status, t.createdAt),
    index('invoices_due_idx').on(t.dueDate),
  ],
);

export const corrections = pgTable(
  'corrections',
  {
    id: id(),
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'cascade' }),
    field: text('field').notNull(),
    before: text('before'),
    after: text('after'),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('corrections_invoice_idx').on(t.invoiceId)],
);

export const reviewActions = pgTable(
  'review_actions',
  {
    id: id(),
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    action: actionEnum('action').notNull(),
    reason: text('reason'),
    createdAt: createdAt(),
  },
  (t) => [index('review_actions_invoice_idx').on(t.invoiceId)],
);

export const pipelineEvents = pgTable(
  'pipeline_events',
  {
    id: id(),
    invoiceId: uuid('invoice_id').references(() => invoices.id, { onDelete: 'cascade' }),
    documentId: uuid('document_id').references(() => documents.id, { onDelete: 'cascade' }),
    /** received | extracted | validated | reviewed | exported | notified | error */
    stage: text('stage').notNull(),
    /** ok | failed | info */
    status: text('status').notNull(),
    detail: jsonb('detail').$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
  (t) => [index('pipeline_events_invoice_idx').on(t.invoiceId, t.createdAt)],
);

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: updatedAt(),
});

/** Every export attempt (the export log); a SUCCESS row makes later attempts no-ops. */
export const exportAttempts = pgTable(
  'export_attempts',
  {
    id: id(),
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'cascade' }),
    target: text('target').notNull(),
    status: text('status').notNull(), // SUCCESS | FAILED
    ref: text('ref'),
    error: text('error'),
    executionId: text('execution_id'),
    createdAt: createdAt(),
  },
  (t) => [index('export_attempts_invoice_idx').on(t.invoiceId, t.createdAt)],
);

/** Notifications as delivered (always stored; the dev inbox shows them in mock mode). */
export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    kind: text('kind').notNull(), // anomaly | due_soon | digest | export_failed | workflow_error
    channel: text('channel').notNull(), // dev | slack | email
    title: text('title').notNull(),
    body: text('body').notNull(),
    invoiceId: uuid('invoice_id').references(() => invoices.id, { onDelete: 'set null' }),
    delivered: boolean('delivered').notNull().default(true),
    error: text('error'),
    createdAt: createdAt(),
  },
  (t) => [index('notifications_kind_idx').on(t.kind, t.createdAt)],
);

/** Email intake log: one row per message, with what happened to each attachment. */
export const emailMessages = pgTable('email_messages', {
  id: id(),
  messageId: text('message_id').notNull().unique(),
  fromAddress: text('from_address').notNull(),
  subject: text('subject').notNull().default(''),
  attachments: jsonb('attachments')
    .$type<{ filename: string; outcome: string; documentId?: string; invoiceId?: string }[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: createdAt(),
});
