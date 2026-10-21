import { eq } from 'drizzle-orm';
import { z } from 'zod';

import { db, type DbOrTx } from '../db/client.js';
import { settings as settingsTable } from '../db/schema.js';

export const settingsSchema = z.object({
  /** Fields below this confidence go to review. */
  confidenceThreshold: z.number().min(0.5).max(0.99).default(0.85),
  autoApprove: z.boolean().default(true),
  /** Totals above this need a finance-admin approval after the clerk; null disables. */
  approvalLimit: z.number().min(0).nullable().default(5000),
  exportTarget: z.enum(['csv', 'sheets', 'xero']).default('csv'),
  /** Demo switch: make the export fail so the retry + notification path can be shown. */
  simulateExportFailure: z.boolean().default(false),
});
export type AppSettings = z.infer<typeof settingsSchema>;

const KEY = 'app';

export async function getSettings(tx: DbOrTx = db()): Promise<AppSettings> {
  const [row] = await tx.select().from(settingsTable).where(eq(settingsTable.key, KEY));
  return settingsSchema.parse(row?.value ?? {});
}

export async function putSettings(
  patch: Partial<AppSettings>,
  tx: DbOrTx = db(),
): Promise<AppSettings> {
  const next = settingsSchema.parse({ ...(await getSettings(tx)), ...patch });
  await tx
    .insert(settingsTable)
    .values({ key: KEY, value: next })
    .onConflictDoUpdate({ target: settingsTable.key, set: { value: next } });
  return next;
}
