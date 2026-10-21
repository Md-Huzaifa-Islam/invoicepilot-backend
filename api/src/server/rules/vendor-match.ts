import { token_set_ratio } from 'fuzzball';

export interface VendorCandidate {
  id: string;
  name: string;
  aliases: string[];
  taxId: string | null;
}

export interface VendorMatch {
  vendorId: string;
  score: number; // 0–100
  by: 'taxId' | 'name' | 'alias';
}

/** Matched at or above this token-set similarity (0–100). */
export const MATCH_THRESHOLD = 88;

const normaliseId = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const clean = (s: string) =>
  s
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Finds the vendor-master entry for an extracted name / tax ID. A matching tax ID wins; else the
 * best token-set ratio (the same algorithm as rapidfuzz.fuzz.token_set_ratio) over the name and
 * aliases, so "BluePeak Cloud Services Limited" finds "Bluepeak Cloud Services Ltd".
 */
export function matchVendor(
  name: string | null,
  taxId: string | null,
  vendors: VendorCandidate[],
): VendorMatch | null {
  if (taxId) {
    const id = normaliseId(taxId);
    const hit = vendors.find((v) => v.taxId && normaliseId(v.taxId) === id);
    if (hit) return { vendorId: hit.id, score: 100, by: 'taxId' };
  }
  if (!name) return null;
  let best: VendorMatch | null = null;
  for (const v of vendors) {
    const options: [string, 'name' | 'alias'][] = [
      [v.name, 'name'],
      ...v.aliases.map((a): [string, 'alias'] => [a, 'alias']),
    ];
    for (const [candidate, by] of options) {
      const score = token_set_ratio(clean(name), clean(candidate), { full_process: false });
      if (!best || score > best.score) best = { vendorId: v.id, score, by };
    }
  }
  return best && best.score >= MATCH_THRESHOLD ? best : null;
}
