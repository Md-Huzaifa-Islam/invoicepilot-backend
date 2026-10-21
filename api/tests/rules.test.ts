import { describe, expect, it } from 'vitest';

import { bankFingerprint } from '../src/lib/bank.js';
import { toCents } from '../src/lib/money.js';
import { route, runRules, type Draft, type RuleContext } from '../src/server/rules/engine.js';
import { matchVendor } from '../src/server/rules/vendor-match.js';
import { CLEAN, extraction, NORTHWIND_ACCOUNT, type Values } from './helpers.js';

const vendor = {
  id: 'v1',
  name: 'Northwind Office Supply Co.',
  requiresPo: false,
  avgTotal: '900.00',
  invoiceCount: 10,
  bankFingerprint: bankFingerprint(NORTHWIND_ACCOUNT),
  bankLast4: '9310',
};
const ctx = (over: Partial<RuleContext> = {}): RuleContext => ({
  today: '2026-10-21',
  vendor,
  others: [],
  ...over,
});
const draft = (values: Values = {}, lines?: [string, string, string, string][]): Draft => {
  const x = extraction(values, { lines });
  return { fields: x.fields, lineItems: x.lineItems };
};
const failed = (d: Draft, c = ctx()) =>
  runRules(d, c)
    .filter((r) => !r.passed)
    .map((r) => r.id);
const settings = { confidenceThreshold: 0.85, autoApprove: true, approvalLimit: 5000 };

describe('money', () => {
  it('parses decimals into integer cents', () => {
    expect(toCents('108.25')).toBe(10825);
    expect(toCents('0.1')).toBe(10);
    expect(toCents('-3.50')).toBe(-350);
    expect(toCents('10.005')).toBe(1001);
    expect(toCents('abc')).toBeNull();
    expect(toCents(null)).toBeNull();
  });
});

describe('math rules', () => {
  it('passes a consistent invoice', () => {
    expect(failed(draft())).toEqual([]);
  });

  it('line items vs subtotal: 0.01 off passes, 0.02 off fails', () => {
    expect(failed(draft({ subtotal: '100.01', total: '108.26' }))).toEqual([]);
    const off = draft({ subtotal: '100.02', total: '108.27' });
    expect(failed(off)).toEqual(['math_line_items']);
    const r = runRules(off, ctx()).find((x) => x.id === 'math_line_items')!;
    expect(r.message).toContain('off by 0.02');
    expect(r.fields).toContain('subtotal');
  });

  it('subtotal + tax vs total: 0.01 off passes, 0.02 off fails', () => {
    expect(failed(draft({ total: '108.26' }))).toEqual([]);
    expect(failed(draft({ total: '108.27' }))).toEqual(['math_total']);
    expect(failed(draft({ total: '208.25' }))).toEqual(['math_total']);
  });

  it('skips the line-item check when there are no line items', () => {
    const d = draft();
    d.lineItems = [];
    expect(runRules(d, ctx()).some((r) => r.id === 'math_line_items')).toBe(false);
  });
});

describe('date rules', () => {
  it('due date before the invoice date fails; same day passes', () => {
    expect(failed(draft({ dueDate: '2026-09-15' }))).toEqual(['due_after_invoice']);
    expect(failed(draft({ dueDate: '2026-09-16' }))).toEqual([]);
  });

  it('invoice date in the future fails; today passes', () => {
    expect(failed(draft({ invoiceDate: '2026-10-22', dueDate: '2026-11-21' }))).toEqual([
      'invoice_date_not_future',
    ]);
    expect(failed(draft({ invoiceDate: '2026-10-21', dueDate: '2026-11-20' }))).toEqual([]);
  });
});

describe('required fields', () => {
  it('flags missing total and invoice number', () => {
    const r = runRules(draft({ total: null, invoiceNumber: null }), ctx()).find(
      (x) => x.id === 'required_fields',
    )!;
    expect(r.passed).toBe(false);
    expect(r.fields).toEqual(['invoiceNumber', 'total']);
  });
});

describe('vendor rules', () => {
  it('an unknown vendor is a warning (amber) that blocks auto-approval', () => {
    const results = runRules(draft(), ctx({ vendor: null }));
    const r = results.find((x) => x.id === 'known_vendor')!;
    expect(r.passed).toBe(false);
    expect(r.severity).toBe('warning');
    expect(route(draft(), results, settings).status).toBe('NEEDS_REVIEW');
  });

  it('missing PO fails only for vendors that require one', () => {
    expect(failed(draft({ poNumber: null }))).toEqual([]);
    expect(
      failed(draft({ poNumber: null }), ctx({ vendor: { ...vendor, requiresPo: true } })),
    ).toEqual(['po_required']);
  });

  it('bank change: different account fails, same account in another format passes', () => {
    expect(failed(draft({ bankAccount: 'GB02MIDL40051572880314' }))).toEqual([
      'bank_details_changed',
    ]);
    expect(failed(draft({ bankAccount: '021000089 004417829310' }))).toEqual([]);
    const r = runRules(draft({ bankAccount: 'GB02MIDL40051572880314' }), ctx()).find(
      (x) => x.id === 'bank_details_changed',
    )!;
    expect(r.anomaly).toBe(true);
    expect(r.message).toContain('ending 0314');
    expect(r.message).toContain('ending 9310');
  });

  it('no stored bank details: nothing to compare', () => {
    expect(
      failed(
        draft({ bankAccount: 'GB02MIDL40051572880314' }),
        ctx({ vendor: { ...vendor, bankFingerprint: null } }),
      ),
    ).toEqual([]);
  });

  it('total above 3x the vendor average fails; exactly 3x passes', () => {
    const lines: [string, string, string, string][] = [['Big job', '1', '2700.00', '2700.00']];
    expect(failed(draft({ subtotal: '2700.00', tax: '0.00', total: '2700.00' }, lines))).toEqual(
      [],
    );
    expect(
      failed(
        draft({ subtotal: '2700.01', tax: '0.00', total: '2700.01' }, [
          ['Big job', '1', '2700.01', '2700.01'],
        ]),
      ),
    ).toEqual(['total_vs_average']);
  });
});

describe('duplicate rules', () => {
  const other = { id: 'o1', invoiceNumber: 'nw 10475', total: '999.00', invoiceDate: '2026-08-01' };

  it('same vendor + invoice number (ignoring case/spacing) is a duplicate', () => {
    const r = runRules(draft(), ctx({ others: [other] })).find((x) => x.id === 'duplicate_number')!;
    expect(r.passed).toBe(false);
    expect(r.related).toEqual({ invoiceId: 'o1', invoiceNumber: 'nw 10475' });
  });

  it('same total within 7 days is a possible duplicate; 8 days is not', () => {
    const near = { id: 'o2', invoiceNumber: 'NW-1', total: '108.25', invoiceDate: '2026-09-23' };
    const far = { ...near, invoiceDate: '2026-09-24' };
    expect(failed(draft(), ctx({ others: [near] }))).toEqual(['duplicate_amount_date']);
    expect(failed(draft(), ctx({ others: [far] }))).toEqual([]);
  });

  it('different total on the same day is not a duplicate', () => {
    expect(
      failed(
        draft(),
        ctx({
          others: [{ id: 'o3', invoiceNumber: 'NW-2', total: '108.26', invoiceDate: '2026-09-16' }],
        }),
      ),
    ).toEqual([]);
  });
});

describe('routing', () => {
  it('high-confidence clean invoice auto-approves', () => {
    const d = draft();
    expect(route(d, runRules(d, ctx()), settings)).toMatchObject({
      status: 'APPROVED',
      reasons: [],
    });
  });

  it('any red rule never auto-approves, even at full confidence', () => {
    for (const values of [
      { total: '108.27' },
      { bankAccount: 'GB02MIDL40051572880314' },
      { dueDate: '2026-01-01' },
    ] as Values[]) {
      const d = draft(values);
      for (const f of Object.values(d.fields)) f.confidence = 1;
      expect(route(d, runRules(d, ctx()), settings).status).toBe('NEEDS_REVIEW');
    }
  });

  it('a field below the threshold goes to review with the field named', () => {
    const x = extraction({}, { confidence: { dueDate: 0.84 } });
    const d = { fields: x.fields, lineItems: x.lineItems };
    const decision = route(d, runRules(d, ctx()), settings);
    expect(decision.status).toBe('NEEDS_REVIEW');
    expect(decision.reasons).toEqual(['Low extraction confidence: Due date (84%)']);
    expect(decision.lowConfidence).toEqual(['dueDate']);
  });

  it('exactly at the threshold passes', () => {
    const x = extraction({}, { confidence: { dueDate: 0.85 } });
    const d = { fields: x.fields, lineItems: x.lineItems };
    expect(route(d, runRules(d, ctx()), settings).status).toBe('APPROVED');
  });

  it('above the approval limit goes to a finance admin', () => {
    const lines: [string, string, string, string][] = [['Servers', '1', '2000.00', '2000.00']];
    const d = draft({ subtotal: '2000.00', tax: '0.00', total: '2000.00' }, lines);
    expect(route(d, runRules(d, ctx()), { ...settings, approvalLimit: 1999 }).status).toBe(
      'PENDING_ADMIN',
    );
    expect(route(d, runRules(d, ctx()), { ...settings, approvalLimit: 2000 }).status).toBe(
      'APPROVED',
    );
    expect(route(d, runRules(d, ctx()), { ...settings, approvalLimit: null }).status).toBe(
      'APPROVED',
    );
  });

  it('auto-approval can be turned off', () => {
    const d = draft();
    const decision = route(d, runRules(d, ctx()), { ...settings, autoApprove: false });
    expect(decision.status).toBe('NEEDS_REVIEW');
    expect(decision.reasons).toEqual(['Auto-approval is turned off in settings']);
  });
});

describe('vendor matching', () => {
  const master = [
    {
      id: 'bp',
      name: 'Bluepeak Cloud Services Ltd',
      aliases: ['Bluepeak Cloud'],
      taxId: 'GB 284 6612 09',
    },
    { id: 'cs', name: 'Cedar & Stone Legal LLP', aliases: [], taxId: null },
  ];

  it('matches suffix and punctuation variants', () => {
    expect(matchVendor('BluePeak Cloud Services Limited', null, master)?.vendorId).toBe('bp');
    expect(matchVendor('Cedar and Stone Legal', null, master)?.vendorId).toBe('cs');
  });

  it('a matching tax ID wins regardless of the name', () => {
    expect(matchVendor('BP Ltd', 'GB284661209', master)).toEqual({
      vendorId: 'bp',
      score: 100,
      by: 'taxId',
    });
  });

  it('an unrelated name does not match', () => {
    expect(matchVendor('Verdant Catering Co.', null, master)).toBeNull();
    expect(matchVendor(null, null, master)).toBeNull();
  });

  it('keeps CLEAN fixture consistent', () => {
    expect(CLEAN.total).toBe('108.25');
  });
});
