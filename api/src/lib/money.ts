/** Money as integer cents, so 0.1 + 0.2 problems never reach a rule. */
export function toCents(value: unknown): number | null {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  const s = String(value).trim();
  if (!/^-?\d+(\.\d{1,4})?$/.test(s)) return null;
  const negative = s.startsWith('-');
  const [whole, frac = ''] = s.replace('-', '').split('.');
  const cents = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
  // Round half up on a third decimal ("10.005" → 1001).
  const extra = frac.length > 2 && Number(frac[2]) >= 5 ? 1 : 0;
  return (negative ? -1 : 1) * (cents + extra);
}

export function fromCents(cents: number): string {
  const negative = cents < 0;
  const abs = Math.abs(cents);
  return `${negative ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export function formatMoney(
  value: string | number | null | undefined,
  currency?: string | null,
): string {
  if (value === null || value === undefined) return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  const text = n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency ? `${currency} ${text}` : text;
}
