// SaaS credits unit tests (memory wallet): conversion, reservation, settlement, release, quotas, idempotency.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  initCredits, priceModelJob, reserveJob, getWallet, settleHold, releaseHold, getHold, adminAdjustWallet,
  chargeTextCall, refundTextCall, MICRO,
} from '../server/credits.mjs';
import { setSaasMode } from '../server/workspace.mjs';

setSaasMode(true);
await initCredits();

test('native provider costs convert to SaaS credits in micro-credits', () => {
  const free = priceModelJob({ provider: 'demo' }, { amount: 5, unit: 'cr' }, 'image');
  assert.equal(free.micro, 0);
  const img = priceModelJob({ provider: 'guagu', kind: 'image' }, { amount: 2.5, unit: 'cr' }, 'image');
  assert.equal(img.micro, 2.5 * MICRO);
  assert.equal(img.credits, 2.5);
  const usd = priceModelJob({ provider: 'api_wivy123', kind: 'video', price: { unit: 'USD' } }, { amount: 0.066629, unit: 'USD' }, 'video');
  assert.equal(usd.micro, Math.ceil(0.066629 * 100 * MICRO));
  assert.equal(usd.nativeUnit, '$');
  const text = priceModelJob({ provider: 'goodapi', kind: 'text', price: { per: 'tokens', unit: 'cr' } }, { amount: null, unit: 'cr' }, 'text');
  assert.equal(text.credits, 1);
  const unknown = priceModelJob({ provider: 'goodapi', kind: 'image' }, { amount: null, unit: 'cr' }, 'image');
  assert.equal(unknown.credits, 2);
});

test('reservation, settlement, release and idempotency keep balances consistent', async () => {
  const ws = 'user_credits_test_1';
  const w0 = await getWallet(ws);
  assert.equal(w0.availableCredits, 20);
  assert.equal(w0.monthlyAllowanceCredits, 100);
  assert.equal(w0.limits.dailyJobs, 20);

  const h1 = await reserveJob({ workspaceKey: ws, userId: 'u1', jobId: 'job1', amountMicro: 5 * MICRO, idempotencyKey: 'req-1', modelId: 'm', provider: 'guagu' });
  assert.equal(h1.amountMicro, 5 * MICRO);
  const w1 = await getWallet(ws);
  assert.equal(w1.availableCredits, 15);
  assert.equal(w1.reservedCredits, 5);
  assert.equal(w1.balanceCredits, 20);

  // same idempotency key returns the existing hold; another job with the same key is refused
  const dup = await reserveJob({ workspaceKey: ws, userId: 'u1', jobId: 'job1', amountMicro: 5 * MICRO, idempotencyKey: 'req-1' });
  assert.equal(dup.id, h1.id);
  await assert.rejects(() => reserveJob({ workspaceKey: ws, userId: 'u1', jobId: 'job3', amountMicro: 5 * MICRO, idempotencyKey: 'req-1' }), (e) => e.status === 409);

  // insufficient balance is refused without changing anything
  await assert.rejects(() => reserveJob({ workspaceKey: ws, userId: 'u1', jobId: 'job_big', amountMicro: 16 * MICRO }), (e) => e.status === 402);

  // settle for less than reserved: difference is released
  await settleHold(h1.id, 3 * MICRO);
  const w2 = await getWallet(ws);
  assert.equal(w2.reservedCredits, 0);
  assert.equal(w2.balanceCredits, 17);
  assert.equal(w2.availableCredits, 17);
  assert.equal((await getHold(h1.id)).status, 'settled');

  // settle is idempotent
  await settleHold(h1.id, 5 * MICRO);
  assert.equal((await getWallet(ws)).availableCredits, 17);

  const h2 = await reserveJob({ workspaceKey: ws, userId: 'u1', jobId: 'job4', amountMicro: 4 * MICRO });
  await releaseHold(h2.id, 'test');
  const w3 = await getWallet(ws);
  assert.equal(w3.availableCredits, 17);
  assert.equal(w3.reservedCredits, 0);
  assert.equal((await getHold(h2.id)).status, 'released');
});

test('quotas (daily jobs and concurrency) reject over-limit reservations', async () => {
  const ws = 'user_credits_test_2';
  await adminAdjustWallet({ workspaceKey: ws, quota: { dailyJobsLimit: 0, monthlyJobsLimit: 10, maxConcurrentJobs: 1 } });
  const h1 = await reserveJob({ workspaceKey: ws, jobId: 'q1', amountMicro: MICRO });
  // second concurrent job is refused (max 1 active)
  await assert.rejects(() => reserveJob({ workspaceKey: ws, jobId: 'q2', amountMicro: MICRO }), (e) => e.status === 429 && /simultanées/.test(e.message));
  await settleHold(h1.id, MICRO);
  // one job already today => daily quota reached
  await adminAdjustWallet({ workspaceKey: ws, quota: { dailyJobsLimit: 1 } });
  await assert.rejects(() => reserveJob({ workspaceKey: ws, jobId: 'q3', amountMicro: MICRO }), (e) => e.status === 429 && /Quota journalier/.test(e.message));
});

test('admin adjustments, text charges and refunds update the ledger', async () => {
  const ws = 'user_credits_test_3';
  const a = await adminAdjustWallet({ workspaceKey: ws, deltaMicro: 10 * MICRO, reason: 'geste' });
  assert.equal(a.availableCredits, 30);
  assert.ok(a.ledger.some((l) => l.kind === 'adjust' && l.deltaCredits === 10 && l.metadata.reason === 'geste'));
  const b = await adminAdjustWallet({ workspaceKey: ws, setBalanceMicro: 12 * MICRO, monthlyAllowanceMicro: 50 * MICRO, quota: { dailyJobsLimit: 5 } });
  assert.equal(b.availableCredits, 12);
  assert.equal(b.monthlyAllowanceCredits, 50);
  assert.equal(b.limits.dailyJobs, 5);
  await assert.rejects(() => adminAdjustWallet({ workspaceKey: ws, deltaMicro: -100 * MICRO }), (e) => e.status === 400);

  const charge = await chargeTextCall({ workspaceKey: ws, userId: 'u', reason: 'assist' });
  assert.equal(charge.credits, 1);
  assert.equal((await getWallet(ws)).availableCredits, 11);
  await refundTextCall({ workspaceKey: ws, userId: 'u', reason: 'assist_failed', amountMicro: charge.micro });
  const w = await getWallet(ws);
  assert.equal(w.availableCredits, 12);
  assert.ok(w.ledger.some((l) => l.kind === 'refund'));
});
