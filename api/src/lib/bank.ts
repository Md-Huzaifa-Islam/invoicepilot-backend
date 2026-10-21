import { createHash } from 'node:crypto';

/** Normalises an account identifier so formatting differences don't look like a change. */
export function normaliseAccount(account: string): string {
  return account.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function bankFingerprint(account: string): string {
  return createHash('sha256').update(normaliseAccount(account)).digest('hex');
}

export function last4(account: string): string {
  return normaliseAccount(account).slice(-4);
}
