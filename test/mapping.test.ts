import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  applyMapping,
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
  SAMPLE_LIMIT,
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
    meta: { counter_party_preferred_name: 'Acme Energy', provider_reference: 'REF12345' },
    transaction_classification: ['Bills', 'Energy'],
  });

  it('reads each TrueLayer field', () => {
    assert.equal(sourceValue(t, 'merchant_name'), 'Lidl');
    assert.equal(sourceValue(t, 'counter_party_preferred_name'), 'Acme Energy');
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
    const mapping = { payee: 'counter_party_preferred_name', notes: 'description' } as const;
    const withName = txn({ meta: { counter_party_preferred_name: 'Acme Energy' } });
    assert.equal(applyMapping(withName, mapping).payee_name, 'Acme Energy');
    assert.equal(applyMapping(txn(), mapping).payee_name, 'ACME REF');
  });

  it('can blank the notes', () => {
    assert.equal(applyMapping(txn(), { payee: 'description', notes: 'none' }).notes, undefined);
  });
});

describe('FieldMappingSchema and mappingFor', () => {
  it('fills in defaults and rejects unknown fields', () => {
    assert.deepEqual(FieldMappingSchema.parse({}), DEFAULT_MAPPING);
    assert.equal(FieldMappingSchema.safeParse({ payee: 'amount' }).success, false);
    assert.equal(FieldMappingSchema.safeParse({ payee: 'none' }).success, false);
  });

  it('returns the saved mapping for a connection, else the defaults', () => {
    const saved = { c1: { payee: 'provider_reference', notes: 'none' } } as const;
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

  it('flips the sign for cards so a spend is negative', () => {
    assert.equal(toSample(txn({ amount: 9 }), true).amount, -9);
    assert.equal(toSample(txn({ amount: -9 }), false).amount, -9);
  });

  it('merges newest first, drops repeats and caps the list', () => {
    const mk = (day: number): SampleTransaction => ({
      timestamp: `2026-11-${String(day).padStart(2, '0')}T00:00:00Z`,
      amount: -1,
      description: `d${day}`,
    });
    const existing = [mk(3), mk(2), mk(1)];
    const merged = mergeSamples(existing, [mk(9), mk(8), mk(7), mk(3)]);
    assert.equal(merged.length, SAMPLE_LIMIT);
    assert.deepEqual(
      merged.map((s) => s.description),
      ['d9', 'd8', 'd7', 'd3', 'd2']
    );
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
