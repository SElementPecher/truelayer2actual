import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  applyMapping,
  tidyCase,
  mappingFor,
  sourceValue,
  DEFAULT_MAPPING,
  FieldMappingSchema,
} from '../src/mapping.js';
import {
  mergeSamples,
  recordSamples,
  loadSamples,
  removeSamples,
  setSamplesPathForTests,
  toSample,
  rawFields,
  RECENT_COUNT,
  MAX_SAMPLES,
  selectSamples,
} from '../src/samples.js';
import type { SampleTransaction } from '../src/samples.js';
import type { TrueLayerTransaction } from '../src/clients/truelayer.js';

const txn = (over: Partial<TrueLayerTransaction> = {}): TrueLayerTransaction => ({
  transaction_id: 'id-1',
  timestamp: '2026-11-20T10:00:00Z',
  amount: -12.5,
  currency: 'GBP',
  transaction_type: 'DEBIT',
  transaction_classification: [],
  description: 'ACME REF',
  ...over,
});

describe('sourceValue', () => {
  const t = txn({
    merchant_name: 'Lidl',
    meta: {
      counter_party_preferred_name: 'Acme Energy',
      provider_merchant_name: 'Acme Council',
      provider_reference: 'REF12345',
    },
    transaction_classification: ['Bills', 'Energy'],
  });

  it('reads each TrueLayer field', () => {
    assert.equal(sourceValue(t, 'merchant_name'), 'Lidl');
    assert.equal(sourceValue(t, 'counter_party_preferred_name'), 'Acme Energy');
    assert.equal(sourceValue(t, 'provider_merchant_name'), 'Acme Council');
    assert.equal(sourceValue(t, 'provider_reference'), 'REF12345');
    assert.equal(sourceValue(t, 'description'), 'ACME REF');
    assert.equal(sourceValue(t, 'transaction_classification'), 'Bills, Energy');
  });

  it('treats blank, missing and none as empty', () => {
    assert.equal(sourceValue(txn({ merchant_name: '   ' }), 'merchant_name'), undefined);
    assert.equal(sourceValue(txn(), 'counter_party_preferred_name'), undefined);
    assert.equal(sourceValue(t, 'none'), undefined);
  });
});

describe('applyMapping', () => {
  it('defaults to merchant_name then description, notes from description', () => {
    assert.deepEqual(applyMapping(txn({ merchant_name: 'Lidl' }), DEFAULT_MAPPING), {
      payee_name: 'Lidl',
      notes: 'ACME REF',
    });
    assert.equal(applyMapping(txn(), DEFAULT_MAPPING).payee_name, 'ACME REF');
  });

  it('uses the chosen counterparty name and falls back to description when it is empty', () => {
    const mapping = {
      payee: 'counter_party_preferred_name',
      notes: 'description',
      tidyPayee: false,
      tidyNotes: false,
    } as const;
    const withName = txn({ meta: { counter_party_preferred_name: 'Acme Energy' } });
    assert.equal(applyMapping(withName, mapping).payee_name, 'Acme Energy');
    assert.equal(applyMapping(txn(), mapping).payee_name, 'ACME REF');
  });

  it('can take the payee from meta.provider_merchant_name, as Starling direct debits send it', () => {
    const t = txn({
      description: '000111222',
      meta: { provider_merchant_name: 'Acme Council' },
    });
    const mapped = applyMapping(t, {
      payee: 'provider_merchant_name',
      notes: 'description',
      tidyPayee: false,
      tidyNotes: false,
    });
    assert.equal(mapped.payee_name, 'Acme Council');
    assert.equal(mapped.notes, '000111222');
  });

  it('tidies the payee and the notes independently, and only when asked', () => {
    const t = txn({ merchant_name: 'ACME FOODS GB', description: 'DINNER MONEY' });
    const off = applyMapping(t, DEFAULT_MAPPING);
    const payeeOnly = applyMapping(t, { ...DEFAULT_MAPPING, tidyPayee: true });
    const notesOnly = applyMapping(t, { ...DEFAULT_MAPPING, tidyNotes: true });
    assert.deepEqual(off, { payee_name: 'ACME FOODS GB', notes: 'DINNER MONEY' });
    assert.deepEqual(payeeOnly, { payee_name: 'Acme Foods GB', notes: 'DINNER MONEY' });
    assert.deepEqual(notesOnly, { payee_name: 'ACME FOODS GB', notes: 'Dinner Money' });
  });

  it('leaves notes that are already mixed case, or blank, alone when tidying', () => {
    const mapping = { ...DEFAULT_MAPPING, tidyNotes: true };
    assert.equal(applyMapping(txn({ description: 'Dinner money' }), mapping).notes, 'Dinner money');
    assert.equal(
      applyMapping(txn({ description: 'x' }), { ...mapping, notes: 'provider_reference' }).notes,
      undefined
    );
  });

  it('tidies the description fallback too', () => {
    const on = applyMapping(txn({ description: 'COUNCIL ACCOUNT' }), { ...DEFAULT_MAPPING, tidyPayee: true });
    assert.equal(on.payee_name, 'Council Account');
  });

  it('can blank the notes', () => {
    assert.equal(
      applyMapping(txn(), { payee: 'description', notes: 'none', tidyPayee: false, tidyNotes: false }).notes,
      undefined
    );
  });
});

describe('tidyCase', () => {
  it('gives all-capitals words normal capitalisation', () => {
    assert.equal(tidyCase('ACME FOODS GB'), 'Acme Foods GB');
    assert.equal(tidyCase('PIZZA HOUSE EXAMPLE'), 'Pizza House Example');
  });

  it('handles hyphens and apostrophes', () => {
    assert.equal(tidyCase('ALEX EXAMPLE-SMITH'), 'Alex Example-Smith');
    assert.equal(tidyCase("O'BRIENS SHOP"), "O'Briens Shop");
  });

  it('leaves short acronyms, mixed case and codes with digits alone', () => {
    assert.equal(tidyCase('KFC'), 'KFC');
    assert.equal(tidyCase('B&M - 10191'), 'B&M - 10191');
    assert.equal(tidyCase('Amazon Prime'), 'Amazon Prime');
    assert.equal(tidyCase("McDonald's"), "McDonald's");
    assert.equal(tidyCase('REF12345'), 'REF12345');
    assert.equal(tidyCase('7ABCDEF'), '7ABCDEF');
  });

  it('keeps spacing and empty input', () => {
    assert.equal(tidyCase('A  LONGWORD'), 'A  Longword');
    assert.equal(tidyCase(''), '');
  });
});

describe('FieldMappingSchema and mappingFor', () => {
  it('fills in defaults and rejects unknown fields', () => {
    assert.deepEqual(FieldMappingSchema.parse({}), DEFAULT_MAPPING);
    assert.equal(FieldMappingSchema.safeParse({ payee: 'amount' }).success, false);
    assert.equal(FieldMappingSchema.safeParse({ payee: 'none' }).success, false);
  });

  it('returns the saved mapping for a connection, else the defaults', () => {
    const saved = { c1: { payee: 'provider_reference', notes: 'none', tidyPayee: true, tidyNotes: true } } as const;
    assert.deepEqual(mappingFor(saved, 'c1'), saved.c1);
    assert.deepEqual(mappingFor(saved, 'other'), DEFAULT_MAPPING);
    assert.deepEqual(mappingFor(undefined, 'c1'), DEFAULT_MAPPING);
  });
});

describe('rawFields', () => {
  it('lists the descriptive fields the bank sent, including its own meta keys', () => {
    const raw = rawFields(
      txn({
        merchant_name: 'Lidl',
        status: 'booked',
        transaction_category: 'DIRECT_DEBIT',
        transaction_classification: ['Bills', 'Council'],
        meta: {
          counter_party_preferred_name: 'Acme Council',
          provider_reference: 'REF12345',
          provider_category: 'DIRECT_DEBIT',
          mandate_ref: 'M-9',
        },
      })
    );
    assert.equal(raw.merchant_name, 'Lidl');
    assert.equal(raw.transaction_category, 'DIRECT_DEBIT');
    assert.equal(raw.transaction_classification, 'Bills, Council');
    assert.equal(raw['meta.counter_party_preferred_name'], 'Acme Council');
    assert.equal(raw['meta.provider_category'], 'DIRECT_DEBIT');
    assert.equal(raw['meta.mandate_ref'], 'M-9');
  });

  it('leaves out ids, account numbers, empty values and nested objects', () => {
    const raw = rawFields(
      txn({
        meta: {
          provider_id: 'bank-123',
          transaction_id: 'x',
          iban: 'GB00TEST',
          sort_code: '00-00-00',
          account_number: '12345678',
          blank: '   ',
          nested: { a: 1 },
          flag: true,
          count: 3,
        },
      })
    );
    assert.deepEqual(Object.keys(raw).sort(), ['description', 'meta.count', 'meta.flag', 'transaction_type']);
    assert.equal(JSON.stringify(raw).includes('bank-123'), false);
  });

  it('truncates very long values', () => {
    const raw = rawFields(txn({ meta: { note: 'x'.repeat(500) } }));
    assert.equal(raw['meta.note'].length, 200);
  });

  it('is stored on samples but never includes running balance', () => {
    const s = toSample(txn({ running_balance: { amount: 99, currency: 'GBP' } }), false);
    assert.ok(s.raw);
    assert.equal(JSON.stringify(s.raw).includes('99'), false);
  });
});

describe('samples', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 't2a-samples-'));
    setSamplesPathForTests(path.join(dir, 'samples.json'));
  });
  afterEach(() => {
    setSamplesPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps only what the page needs: no ids or balances', () => {
    const s = toSample(
      txn({
        merchant_name: 'Lidl',
        running_balance: { amount: 5, currency: 'GBP' },
        normalised_provider_transaction_id: 'secret-id',
      }),
      false
    );
    assert.equal(JSON.stringify(s).includes('secret-id'), false);
    assert.equal('running_balance' in s, false);
    assert.equal(s.merchant_name, 'Lidl');
  });

  it('keeps provider_merchant_name on the sample so it can be previewed', () => {
    const s = toSample(txn({ meta: { provider_merchant_name: 'Acme Council' } }), false);
    assert.equal(s.meta?.provider_merchant_name, 'Acme Council');
  });

  it('flips the sign for cards so a spend is negative', () => {
    assert.equal(toSample(txn({ amount: 9 }), true).amount, -9);
    assert.equal(toSample(txn({ amount: -9 }), false).amount, -9);
  });

  it('merges newest first, drops repeats and keeps the newest few', () => {
    const mk = (day: number): SampleTransaction => ({
      timestamp: `2026-11-${String(day).padStart(2, '0')}T00:00:00Z`,
      amount: -1,
      description: `d${day}`,
    });
    const existing = [mk(3), mk(2), mk(1)];
    const merged = mergeSamples(existing, [mk(9), mk(8), mk(7), mk(3)]);
    assert.equal(merged.length, RECENT_COUNT);
    assert.deepEqual(
      merged.map((s) => s.description),
      ['d9', 'd8', 'd7', 'd3', 'd2']
    );
  });

  describe('selectSamples', () => {
    const mk = (
      day: number,
      amount: number,
      category?: string,
      providerCategory?: string
    ): SampleTransaction => ({
      timestamp: `2026-11-${String(day).padStart(2, '0')}T00:00:00Z`,
      amount,
      description: `d${day}`,
      raw: {
        ...(category ? { transaction_category: category } : {}),
        ...(providerCategory ? { 'meta.provider_category': providerCategory } : {}),
      },
    });

    it('keeps the latest credit and debit even when they are old', () => {
      const pool = [
        ...[20, 19, 18, 17, 16, 15].map((d) => mk(d, -5, 'PURCHASE')),
        mk(2, 100, 'PURCHASE'),
      ];
      const picked = selectSamples(pool);
      assert.ok(picked.some((s) => s.amount > 0));
      assert.ok(picked.some((s) => s.amount < 0));
    });

    it('keeps one example of each kind of transaction', () => {
      const pool = [
        ...[20, 19, 18, 17, 16, 15].map((d) => mk(d, -5, 'PURCHASE')),
        mk(5, -50, 'DIRECT_DEBIT'),
        mk(4, -9, 'TRANSFER'),
        mk(3, -9, 'TRANSFER', 'FASTER_PAYMENT'),
      ];
      const picked = selectSamples(pool);
      const kinds = picked.map((s) => `${s.raw?.transaction_category}|${s.raw?.['meta.provider_category'] ?? ''}`);
      assert.ok(kinds.includes('DIRECT_DEBIT|'));
      assert.ok(kinds.includes('TRANSFER|'));
      assert.ok(kinds.includes('TRANSFER|FASTER_PAYMENT'));
    });

    it('treats the same category as different for money in and out', () => {
      const picked = selectSamples([mk(9, -5, 'TRANSFER'), mk(2, 5, 'TRANSFER')], 1);
      assert.deepEqual(picked.map((s) => s.amount).sort(), [-5, 5]);
    });

    it('drops an older example when a newer one of the same kind arrives', () => {
      const old = [mk(1, -5, 'DIRECT_DEBIT')];
      const filler = [20, 19, 18, 17, 16].map((d) => mk(d, -1, 'PURCHASE'));
      const merged = mergeSamples(old, [mk(10, -7, 'DIRECT_DEBIT'), ...filler]);
      const dd = merged.filter((s) => s.raw?.transaction_category === 'DIRECT_DEBIT');
      assert.deepEqual(dd.map((s) => s.description), ['d10']);
    });

    it('caps the list and keeps the newest transactions first in line', () => {
      const pool = Array.from({ length: 60 }, (_, i) => mk(28 - (i % 28), i % 2 ? 5 : -5, `CAT${i}`));
      const picked = selectSamples(pool);
      assert.equal(picked.length, MAX_SAMPLES);
      const newest = [...pool].sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, RECENT_COUNT);
      for (const s of newest) assert.ok(picked.includes(s));
      assert.deepEqual(
        picked.map((s) => s.timestamp),
        [...picked.map((s) => s.timestamp)].sort().reverse()
      );
    });
  });

  it('records, reloads and removes samples per connection', async () => {
    await recordSamples('c1', [txn({ description: 'one' })], false);
    await recordSamples('c2', [txn({ description: 'two' })], false);
    assert.equal(loadSamples('c1')[0].description, 'one');
    assert.equal(loadSamples('c2')[0].description, 'two');
    await removeSamples('c1');
    assert.deepEqual(loadSamples('c1'), []);
    assert.equal(loadSamples('c2').length, 1);
  });

  it('does not throw when nothing was fetched or the file is unreadable', async () => {
    await recordSamples('c1', [], false);
    fs.writeFileSync(path.join(dir, 'samples.json'), '{not json');
    assert.deepEqual(loadSamples('c1'), []);
    await recordSamples('c1', [txn()], false);
    assert.equal(loadSamples('c1').length, 1);
  });
});
