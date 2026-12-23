import test from 'node:test';
import assert from 'node:assert/strict';
import { EMBEDDING_DIM, cosineSimilarity, embedText, toPgVectorLiteral } from './embeddings';
import { payoutRailForCountry } from './payouts';
import { getPaystackBaseUrl } from './payments';

test('local embeddings are deterministic, normalized 256-dim vectors', () => {
  const a = embedText('Quantitative statistical modelling and Monte Carlo simulation for liquidity stress');
  const b = embedText('Quantitative statistical modelling and Monte Carlo simulation for liquidity stress');
  const c = embedText('Smart contract webhook replay security audit for payment APIs');
  assert.equal(a.length, EMBEDDING_DIM);
  assert.deepEqual(a, b);
  const norm = Math.sqrt(a.reduce((sum, x) => sum + x * x, 0));
  assert.ok(Math.abs(norm - 1) < 0.001, `expected unit vector, norm=${norm}`);
  assert.ok(cosineSimilarity(a, b) > 0.999);
  assert.ok(cosineSimilarity(a, c) < cosineSimilarity(a, b));
  // Empty input still yields a valid non-zero vector (pgvector rejects NaN/zero-norm? zero is accepted, non-zero is safer)
  const empty = embedText('');
  assert.equal(empty.length, EMBEDDING_DIM);
  assert.ok(empty.some((x) => x !== 0));
  assert.match(toPgVectorLiteral(a), /^\[-?[0-9.,-]+\]$/);
});

test('fuzzy terminology matches across morphological variants', () => {
  const query = embedText('webhook security auditing');
  const doc = embedText('Independent webhook replay security audit with signed callbacks');
  const unrelated = embedText('Liquidity stress workbook with treasury scenario tables');
  assert.ok(cosineSimilarity(query, doc) > cosineSimilarity(query, unrelated));
});

test('payout rail maps Paystack-supported corridors and keeps others provider-independent', () => {
  const kenya = payoutRailForCountry('Kenya');
  assert.equal(kenya.paystackSupported, true);
  assert.equal(kenya.provider, 'paystack');
  assert.equal(kenya.currency, 'KES');
  assert.ok(kenya.recipientTypes.includes('kepss'));

  const nigeria = payoutRailForCountry('nigeria');
  assert.equal(nigeria.currency, 'NGN');
  assert.equal(nigeria.provider, 'paystack');

  const uganda = payoutRailForCountry('Uganda');
  assert.equal(uganda.paystackSupported, false);
  assert.equal(uganda.provider, 'regional_partner');
  assert.equal(uganda.currency, 'USD');

  const germany = payoutRailForCountry('Germany');
  assert.equal(germany.paystackSupported, false);
  assert.equal(germany.provider, 'enterprise_wire');
});

test('Paystack base URL can be overridden for mock-server tests', () => {
  const previous = process.env.PAYSTACK_BASE_URL;
  try {
    delete process.env.PAYSTACK_BASE_URL;
    assert.equal(getPaystackBaseUrl(), 'https://api.paystack.co');
    process.env.PAYSTACK_BASE_URL = 'http://127.0.0.1:47998/';
    assert.equal(getPaystackBaseUrl(), 'http://127.0.0.1:47998');
  } finally {
    if (previous === undefined) delete process.env.PAYSTACK_BASE_URL;
    else process.env.PAYSTACK_BASE_URL = previous;
  }
});
