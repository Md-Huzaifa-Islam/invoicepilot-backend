import { z } from 'zod';

export const FIELD_NAMES = [
  'vendorName',
  'vendorTaxId',
  'invoiceNumber',
  'invoiceDate',
  'dueDate',
  'currency',
  'subtotal',
  'tax',
  'total',
  'poNumber',
  'paymentTerms',
  'bankDetailsPresent',
  'bankAccount',
] as const;
export type FieldName = (typeof FIELD_NAMES)[number];

export const FIELD_LABELS: Record<FieldName, string> = {
  vendorName: 'Vendor',
  vendorTaxId: 'Vendor tax ID',
  invoiceNumber: 'Invoice number',
  invoiceDate: 'Invoice date',
  dueDate: 'Due date',
  currency: 'Currency',
  subtotal: 'Subtotal',
  tax: 'Tax',
  total: 'Total',
  poNumber: 'PO number',
  paymentTerms: 'Payment terms',
  bankDetailsPresent: 'Bank details present',
  bankAccount: 'Bank account',
};

export const bboxSchema = z.object({
  page: z.number().int().min(0),
  x0: z.number().min(0).max(1),
  y0: z.number().min(0).max(1),
  x1: z.number().min(0).max(1),
  y1: z.number().min(0).max(1),
});

export const fieldValueSchema = z.object({
  value: z.union([z.string(), z.boolean(), z.null()]),
  confidence: z.number().min(0).max(1),
  sourceText: z.string().nullish(),
  bbox: bboxSchema.nullish(),
  /** Set when a reviewer changed the value. */
  edited: z.boolean().optional(),
});
export type FieldValue = z.infer<typeof fieldValueSchema>;

export const lineItemSchema = z.object({
  description: fieldValueSchema,
  qty: fieldValueSchema,
  unitPrice: fieldValueSchema,
  amount: fieldValueSchema,
  bbox: bboxSchema.nullish(),
});
export type LineItemRow = z.infer<typeof lineItemSchema>;

export const fieldsSchema = z.object(
  Object.fromEntries(FIELD_NAMES.map((n) => [n, fieldValueSchema])) as Record<
    FieldName,
    typeof fieldValueSchema
  >,
);
export type ExtractedFields = z.infer<typeof fieldsSchema>;

export const pageInfoSchema = z.object({
  width: z.number(),
  height: z.number(),
  rotation: z.number().default(0),
  ocr: z.boolean().default(false),
});
export type PageInfo = z.infer<typeof pageInfoSchema>;

/** The extractor's /extract response, as n8n forwards it. */
export const extractionSchema = z.object({
  fields: fieldsSchema,
  lineItems: z.array(lineItemSchema),
  document: z.object({
    kind: z.enum(['text', 'scanned', 'image']),
    pages: z.array(pageInfoSchema).min(1),
    textChars: z.number().int(),
    ocrMeanConfidence: z.number().nullish(),
  }),
  extractedBy: z.string(),
  extractionMs: z.number().int(),
  warnings: z.array(z.string()).default([]),
});
export type Extraction = z.infer<typeof extractionSchema>;

export type RuleSeverity = 'error' | 'warning';
export interface RuleResult {
  id: string;
  label: string;
  passed: boolean;
  severity: RuleSeverity;
  /** Shown to the reviewer when the rule fails (empty when it passes). */
  message: string;
  /** Fields to highlight red when the rule fails. */
  fields: string[];
  /** Fraud/anomaly signals get a notification. */
  anomaly?: boolean;
  related?: { invoiceId: string; invoiceNumber: string | null } | null;
}

export const INVOICE_STATUSES = [
  'RECEIVED',
  'EXTRACTED',
  'NEEDS_REVIEW',
  'APPROVED',
  'PENDING_ADMIN',
  'REJECTED',
  'EXPORTED',
  'FAILED',
] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];
