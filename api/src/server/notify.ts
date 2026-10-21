import nodemailer from 'nodemailer';

import { config } from '../config.js';
import { db } from '../db/client.js';
import { notifications } from '../db/schema.js';
import { logger } from '../lib/logger.js';

export type NotificationKind =
  'anomaly' | 'due_soon' | 'digest' | 'export_failed' | 'workflow_error';

export interface Message {
  kind: NotificationKind;
  title: string;
  body: string;
  invoiceId?: string | null;
}

/** Delivers through the configured channel; every notification is also stored (dev inbox). */
export interface NotificationChannel {
  readonly name: 'dev' | 'slack' | 'email';
  send(message: Message): Promise<void>;
}

class DevChannel implements NotificationChannel {
  readonly name = 'dev' as const;
  async send(): Promise<void> {}
}

export class SlackChannel implements NotificationChannel {
  readonly name = 'slack' as const;
  constructor(
    private readonly webhookUrl: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async send(m: Message): Promise<void> {
    const link = m.invoiceId
      ? `\n<${config().APP_URL}/invoices/${m.invoiceId}|Open in InvoicePilot>`
      : '';
    const res = await this.fetchFn(this.webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `*${m.title}*\n${m.body}${link}` }),
    });
    if (!res.ok) throw new Error(`Slack answered ${res.status}`);
  }
}

class EmailChannel implements NotificationChannel {
  readonly name = 'email' as const;
  private transport = nodemailer.createTransport(config().SMTP_URL!);

  async send(m: Message): Promise<void> {
    const link = m.invoiceId ? `\n\n${config().APP_URL}/invoices/${m.invoiceId}` : '';
    await this.transport.sendMail({
      from: config().NOTIFY_EMAIL_FROM,
      to: config().NOTIFY_EMAIL_TO,
      subject: m.title,
      text: m.body + link,
    });
  }
}

let channel: NotificationChannel | undefined;

function current(): NotificationChannel {
  if (channel) return channel;
  const c = config();
  channel =
    c.NOTIFY_CHANNEL === 'slack'
      ? new SlackChannel(c.SLACK_WEBHOOK_URL!)
      : c.NOTIFY_CHANNEL === 'email'
        ? new EmailChannel()
        : new DevChannel();
  return channel;
}

export function setChannel(c: NotificationChannel | undefined): void {
  channel = c;
}

export async function notify(m: Message): Promise<{ id: string; delivered: boolean }> {
  const ch = current();
  let error: string | null = null;
  try {
    await ch.send(m);
  } catch (err) {
    error = (err as Error).message;
    logger.warn({ err, kind: m.kind }, 'notification delivery failed');
  }
  const [row] = await db()
    .insert(notifications)
    .values({
      kind: m.kind,
      channel: ch.name,
      title: m.title,
      body: m.body,
      invoiceId: m.invoiceId ?? null,
      delivered: error === null,
      error,
    })
    .returning({ id: notifications.id });
  return { id: row!.id, delivered: error === null };
}
