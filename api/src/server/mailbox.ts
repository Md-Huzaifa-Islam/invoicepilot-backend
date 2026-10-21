import { mkdir, readFile, rename } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { conflict } from '../app/http.js';
import { config } from '../config.js';
import { db } from '../db/client.js';
import { emailMessages } from '../db/schema.js';

/**
 * The mock mailbox is a folder tree shared with n8n:
 *   inbox-drop/.staging/<f>    the simulator writes here, then renames into incoming/
 *   inbox-drop/incoming/<f>    n8n's folder watcher fires on each new folder
 *   inbox-drop/processing/<f>  claimed by one workflow run (atomic rename)
 *   inbox-drop/processed/<f>   done
 */
export const ACCEPTED_EXT = ['.pdf', '.png', '.jpg', '.jpeg'];
export const IGNORED = 'ignored (not a PDF or image)';

const root = () => path.resolve(config().INBOX_DROP_DIR);
export const folderName = z.string().regex(/^[A-Za-z0-9._-]+$/, 'Invalid folder name');

export const messageSchema = z.object({
  messageId: z.string().min(1).max(300),
  from: z.string().min(1).max(300),
  subject: z.string().max(500).default(''),
  receivedAt: z.string().optional(),
  attachments: z
    .array(
      z.object({
        filename: z.string().min(1).max(200),
        contentType: z.string().max(100).default(''),
      }),
    )
    .default([]),
});
export type MailMessage = z.infer<typeof messageSchema>;

export const accepted = (filename: string) =>
  ACCEPTED_EXT.includes(path.extname(filename).toLowerCase());

/** Logs the e-mail with a per-attachment outcome (accepted ones are "queued" until stored). */
export async function register(m: MailMessage) {
  const attachments = m.attachments.map((a) => ({
    filename: a.filename,
    outcome: accepted(a.filename) ? 'queued' : IGNORED,
  }));
  const [row] = await db()
    .insert(emailMessages)
    .values({
      messageId: m.messageId,
      fromAddress: m.from,
      subject: m.subject,
      attachments,
      receivedAt: m.receivedAt ? new Date(m.receivedAt) : new Date(),
    })
    .onConflictDoNothing({ target: emailMessages.messageId })
    .returning({ id: emailMessages.id });
  return { registered: Boolean(row), attachments };
}

/**
 * Claims a newly arrived folder for one workflow run. The rename is atomic, so if the watcher
 * fires twice (restart, re-scan) only one run gets the message.
 */
export async function claim(folder: string) {
  const from = path.join(root(), 'incoming', folder);
  const to = path.join(root(), 'processing', folder);
  await mkdir(path.dirname(to), { recursive: true });
  try {
    await rename(from, to);
  } catch {
    throw conflict(`Message ${folder} was already claimed or does not exist`);
  }
  const message = messageSchema.parse(
    JSON.parse(await readFile(path.join(to, 'message.json'), 'utf8')),
  );
  const { attachments } = await register(message);
  // Paths as n8n sees the shared folder.
  const n8nRoot = config().N8N_INBOX_DROP_DIR;
  const files = message.attachments.map((a) => ({
    filename: a.filename,
    contentType: a.contentType,
    path: `${n8nRoot}/processing/${folder}/${a.filename}`,
    accepted: accepted(a.filename),
  }));
  if (!files.some((f) => f.accepted)) await finish(folder);
  return {
    messageId: message.messageId,
    from: message.from,
    subject: message.subject,
    folder,
    attachments: files,
    outcomes: attachments,
  };
}

export async function finish(folder: string) {
  const from = path.join(root(), 'processing', folder);
  const to = path.join(root(), 'processed', folder);
  await mkdir(path.dirname(to), { recursive: true });
  await rename(from, to).catch(() => undefined); // already finished: fine
  return { ok: true };
}
