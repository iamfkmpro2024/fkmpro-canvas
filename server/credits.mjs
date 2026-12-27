// SaaS wallet, holds, ledger and quotas. Amounts are stored as integer micro-credits (1 credit = 1,000,000).
// PostgreSQL when auth uses DATABASE_URL; in-memory mirror for auth-memory tests.
import crypto from 'node:crypto';
import { getAuthPool } from './auth.mjs';
import { platformConfig } from './settings.mjs';
import { isSaasMode } from './workspace.mjs';
import { HttpError, scrub } from './util.mjs';

export const MICRO = 1_000_000;
export const toMicro = (credits) => Math.round((Number(credits) || 0) * MICRO);
export const fromMicro = (micro) => (Number(micro) || 0) / MICRO;
export const roundCredits = (micro) => Math.round(fromMicro(micro) * 10000) / 10000;
export const fmtCredits = (micro) => `${roundCredits(micro).toFixed(2).replace('.', ',')} crédit${Math.abs(roundCredits(micro)) > 1 ? 's' : ''}`;

let pool = null;
let usePg = false;
let ready = false;

const mem = {
  wallets: new Map(), // key -> wallet
  holds: new Map(), // id -> hold
  quotas: new Map(), // key -> overrides
  ledger: [], // { id, workspaceKey, ... }
  usage: [], // { workspaceKey, kind, at }
  seq: 1,
};

function monthStart(d = new Date()) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}
function dayStart(d = new Date()) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
function nextReset(periodStart) {
  const d = new Date(periodStart);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
}
function cfg() {
  const s = platformConfig().saas || {};
  return {
    signupCredits: Number(s.signupCredits) || 0,
    monthlyCredits: Number(s.monthlyCredits) || 0,
    creditsPerUnit: s.creditsPerUnit || { cr: 1, $: 100, '€': 100, pts: 1 },
    textRequestCredits: Number(s.textRequestCredits) || 0,
    unknownPriceCredits: Number(s.unknownPriceCredits) || 0,
    dailyJobsLimit: Number(s.dailyJobsLimit) || 0,
    monthlyJobsLimit: Number(s.monthlyJobsLimit) || 0,
    maxConcurrentJobs: Number(s.maxConcurrentJobs) || 4,
  };
}
function normalizeUnit(unit) {
  const u = String(unit || '').trim().toLowerCase();
  if (!u || u === 'cr' || u.includes('credit')) return 'cr';
  if (u === '$' || u.includes('usd')) return '$';
  if (u === '€' || u.includes('eur')) return '€';
  if (u === 'pts' || u.includes('point')) return 'pts';
  return u;
}
// Server-authoritative SaaS price for a model job from its native provider estimate.
export function priceModelJob(model, estimate, kind) {
  const c = cfg();
  const provider = model?.provider || '';
  if (provider === 'demo' || provider === 'demo-agent') return { micro: 0, credits: 0, nativeAmount: 0, nativeUnit: 'free', rate: 0, source: 'demo' };
  const unit = normalizeUnit(estimate?.unit || model?.price?.unit || 'cr');
  const amount = estimate && estimate.amount !== null && estimate.amount !== undefined && Number.isFinite(Number(estimate.amount)) ? Number(estimate.amount) : null;
  let micro = 0; let source = 'native'; let rate = Number(c.creditsPerUnit?.[unit] ?? 1);
  if (amount !== null && amount >= 0) {
    micro = Math.max(0, Math.ceil(amount * rate * MICRO));
    if (micro === 0 && amount > 0) micro = 1;
  } else if (kind === 'text' || model?.kind === 'text') {
    source = 'textRequest'; rate = 1; micro = Math.max(0, Math.round(c.textRequestCredits * MICRO));
  } else {
    source = 'unknownPrice'; rate = 1; micro = Math.max(0, Math.round(c.unknownPriceCredits * MICRO));
  }
  return { micro, credits: roundCredits(micro), nativeAmount: amount, nativeUnit: unit, rate, source };
}
// Price of a free-form text call (assist / agent chat step).
export function textCallPrice() {
  const c = cfg();
  const micro = Math.max(0, Math.round(c.textRequestCredits * MICRO));
  return { micro, credits: roundCredits(micro), source: 'textRequest' };
}
export function creditsEnabled() { return isSaasMode(); }

export async function initCredits() {
  pool = getAuthPool();
  usePg = !!pool;
  if (usePg) {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS saas_wallet (
        workspace_key text PRIMARY KEY,
        balance_micro bigint NOT NULL DEFAULT 0,
        reserved_micro bigint NOT NULL DEFAULT 0,
        monthly_allowance_micro bigint NOT NULL DEFAULT 0,
        period_start timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS saas_hold (
        id text PRIMARY KEY,
        workspace_key text NOT NULL,
        user_id text,
        job_id text,
        agent_run_id text,
        idempotency_key text,
        amount_micro bigint NOT NULL DEFAULT 0,
        settled_micro bigint,
        price_snapshot jsonb,
        status text NOT NULL DEFAULT 'held',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS saas_hold_idem_idx ON saas_hold (workspace_key, idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS saas_hold_ws_status_idx ON saas_hold (workspace_key, status);
      CREATE TABLE IF NOT EXISTS saas_ledger (
        id bigserial PRIMARY KEY,
        workspace_key text NOT NULL,
        user_id text,
        job_id text,
        hold_id text,
        agent_run_id text,
        kind text NOT NULL,
        delta_micro bigint NOT NULL DEFAULT 0,
        balance_after_micro bigint NOT NULL DEFAULT 0,
        metadata jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS saas_ledger_ws_idx ON saas_ledger (workspace_key, id DESC);
      CREATE TABLE IF NOT EXISTS saas_quota (
        workspace_key text PRIMARY KEY,
        monthly_allowance_micro bigint,
        daily_jobs_limit integer,
        monthly_jobs_limit integer,
        max_concurrent_jobs integer,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS saas_usage_event (
        id bigserial PRIMARY KEY,
        workspace_key text NOT NULL,
        user_id text,
        kind text NOT NULL,
        model_id text,
        provider text,
        job_id text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS saas_usage_ws_kind_idx ON saas_usage_event (workspace_key, kind, created_at);
    `);
  }
  ready = true;
}
export async function closeCredits() { pool = null; usePg = false; ready = false; }

function newId(prefix) { return `${prefix}_${crypto.randomBytes(10).toString('hex')}`; }
function ensureReady() { if (!ready) throw new HttpError(503, 'Wallet SaaS non initialisé.'); }

// ---------------------------------------------------------------- memory implementation
function memEnsureWallet(workspaceKey) {
  let w = mem.wallets.get(workspaceKey);
  if (!w) {
    const c = cfg(); const now = new Date();
    const isOrg = String(workspaceKey).startsWith('org_');
    const signup = isOrg ? 0 : toMicro(c.signupCredits);
    w = { workspaceKey, balanceMicro: signup, reservedMicro: 0, allowanceMicro: isOrg ? 0 : toMicro(c.monthlyCredits), periodStart: monthStart(now).toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString() };
    mem.wallets.set(workspaceKey, w);
    mem.ledger.push({ id: mem.seq++, workspaceKey, kind: 'grant', deltaMicro: signup, balanceAfterMicro: signup, metadata: { reason: isOrg ? 'organization_initial' : 'signup' }, createdAt: now.toISOString() });
  }
  return w;
}
function memRollover(w, userId, reason) {
  const now = new Date(); const p = new Date(w.periodStart);
  if (p.getUTCFullYear() === now.getUTCFullYear() && p.getUTCMonth() === now.getUTCMonth()) return false;
  const oldAvail = w.balanceMicro - w.reservedMicro;
  const newBalance = w.allowanceMicro + w.reservedMicro;
  const newAvail = newBalance - w.reservedMicro;
  w.balanceMicro = newBalance; w.periodStart = monthStart(now).toISOString(); w.updatedAt = now.toISOString();
  mem.ledger.push({ id: mem.seq++, workspaceKey: w.workspaceKey, userId, kind: 'period_reset', deltaMicro: newAvail - oldAvail, balanceAfterMicro: newAvail, metadata: { reason: reason || 'monthly_reset', periodStart: w.periodStart }, createdAt: now.toISOString() });
  return true;
}
function memLimits(workspaceKey, w) {
  const c = cfg(); const q = mem.quotas.get(workspaceKey) || {};
  return {
    dailyJobsLimit: q.dailyJobsLimit ?? c.dailyJobsLimit,
    monthlyJobsLimit: q.monthlyJobsLimit ?? c.monthlyJobsLimit,
    maxConcurrentJobs: q.maxConcurrentJobs ?? c.maxConcurrentJobs,
    monthlyAllowanceMicro: w.allowanceMicro,
  };
}
function memCounts(workspaceKey) {
  const now = Date.now();
  const day = dayStart().getTime();
  const w = mem.wallets.get(workspaceKey);
  const period = w ? new Date(w.periodStart).getTime() : day;
  const jobs = mem.usage.filter((u) => u.workspaceKey === workspaceKey && u.kind === 'job');
  const activeJobs = [...mem.holds.values()].filter((h) => h.workspaceKey === workspaceKey && h.status === 'held' && h.jobId).length;
  return { dailyJobs: jobs.filter((u) => u.at >= day).length, monthlyJobs: jobs.filter((u) => u.at >= period).length, activeJobs };
}
function memLedger(w, entry) {
  const row = { id: mem.seq++, workspaceKey: w.workspaceKey, createdAt: new Date().toISOString(), ...entry };
  mem.ledger.push(row);
  return row;
}
function memWalletView(workspaceKey, ledgerLimit = 50) {
  const w = memEnsureWallet(workspaceKey);
  memRollover(w, null);
  const limits = memLimits(workspaceKey, w);
  const counts = memCounts(workspaceKey);
  const available = w.balanceMicro - w.reservedMicro;
  return {
    workspaceKey,
    balanceMicro: w.balanceMicro, reservedMicro: w.reservedMicro, availableMicro: available,
    balanceCredits: roundCredits(w.balanceMicro), reservedCredits: roundCredits(w.reservedMicro), availableCredits: roundCredits(available),
    monthlyAllowanceCredits: roundCredits(w.allowanceMicro), monthlyAllowanceMicro: w.allowanceMicro,
    periodStart: w.periodStart, nextReset: nextReset(w.periodStart).toISOString(),
    limits: { dailyJobs: limits.dailyJobsLimit, monthlyJobs: limits.monthlyJobsLimit, maxConcurrentJobs: limits.maxConcurrentJobs },
    usage: counts,
    ledger: mem.ledger.filter((l) => l.workspaceKey === workspaceKey).slice(-ledgerLimit).reverse().map(publicLedgerRow),
  };
}
function publicLedgerRow(r) {
  const d = r.metadata && typeof r.metadata === 'string' ? (() => { try { return JSON.parse(r.metadata); } catch { return {}; } })() : (r.metadata || {});
  return {
    id: r.id, kind: r.kind, deltaMicro: Number(r.deltaMicro), deltaCredits: roundCredits(Number(r.deltaMicro)),
    balanceAfterMicro: Number(r.balanceAfterMicro), balanceAfterCredits: roundCredits(Number(r.balanceAfterMicro)),
    jobId: r.jobId || null, holdId: r.holdId || null, agentRunId: r.agentRunId || null, metadata: d, createdAt: r.createdAt,
  };
}

// ---------------------------------------------------------------- PostgreSQL implementation
async function withTx(fn) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const out = await fn(client); await client.query('COMMIT'); return out; }
  catch (e) { try { await client.query('ROLLBACK'); } catch { /* ignore */ } throw e; }
  finally { client.release(); }
}
async function pgLedger(client, { workspaceKey, userId = null, jobId = null, holdId = null, agentRunId = null, kind, deltaMicro, balanceAfterMicro, metadata = {} }) {
  await client.query('INSERT INTO saas_ledger (workspace_key,user_id,job_id,hold_id,agent_run_id,kind,delta_micro,balance_after_micro,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [workspaceKey, userId, jobId, holdId, agentRunId, kind, deltaMicro, balanceAfterMicro, JSON.stringify(metadata || {})]);
}
async function pgEnsureWalletTx(client, workspaceKey) {
  let r = await client.query('SELECT * FROM saas_wallet WHERE workspace_key=$1 FOR UPDATE', [workspaceKey]);
  if (r.rows[0]) return r.rows[0];
  const c = cfg(); const isOrg = String(workspaceKey).startsWith('org_');
  const signup = isOrg ? 0 : toMicro(c.signupCredits); const allowance = isOrg ? 0 : toMicro(c.monthlyCredits);
  const period = monthStart().toISOString();
  r = await client.query('INSERT INTO saas_wallet (workspace_key,balance_micro,reserved_micro,monthly_allowance_micro,period_start) VALUES ($1,$2,0,$3,$4) RETURNING *', [workspaceKey, signup, allowance, period]);
  await pgLedger(client, { workspaceKey, kind: 'grant', deltaMicro: signup, balanceAfterMicro: signup, metadata: { reason: isOrg ? 'organization_initial' : 'signup' } });
  return r.rows[0];
}
async function pgRolloverTx(client, wallet, userId = null, reason = 'monthly_reset') {
  const now = new Date(); const p = new Date(wallet.period_start);
  if (p.getUTCFullYear() === now.getUTCFullYear() && p.getUTCMonth() === now.getUTCMonth()) return wallet;
  const balance = Number(wallet.balance_micro); const reserved = Number(wallet.reserved_micro); const allowance = Number(wallet.monthly_allowance_micro);
  const oldAvail = balance - reserved; const newBalance = allowance + reserved; const newAvail = newBalance - reserved;
  const r = await client.query('UPDATE saas_wallet SET balance_micro=$2, period_start=$3, updated_at=now() WHERE workspace_key=$1 RETURNING *', [wallet.workspace_key, newBalance, monthStart(now).toISOString()]);
  await pgLedger(client, { workspaceKey: wallet.workspace_key, userId, kind: 'period_reset', deltaMicro: newAvail - oldAvail, balanceAfterMicro: newAvail, metadata: { reason, periodStart: monthStart(now).toISOString() } });
  return r.rows[0];
}
async function pgLimits(client, workspaceKey, wallet) {
  const c = cfg();
  const r = await client.query('SELECT * FROM saas_quota WHERE workspace_key=$1', [workspaceKey]);
  const q = r.rows[0] || {};
  return {
    dailyJobsLimit: q.daily_jobs_limit ?? c.dailyJobsLimit,
    monthlyJobsLimit: q.monthly_jobs_limit ?? c.monthlyJobsLimit,
    maxConcurrentJobs: q.max_concurrent_jobs ?? c.maxConcurrentJobs,
    monthlyAllowanceMicro: Number(wallet.monthly_allowance_micro),
  };
}
async function pgCounts(client, workspaceKey, periodStart) {
  const day = dayStart().toISOString();
  const d = await client.query("SELECT count(*)::int AS n FROM saas_usage_event WHERE workspace_key=$1 AND kind='job' AND created_at >= $2", [workspaceKey, day]);
  const m = await client.query("SELECT count(*)::int AS n FROM saas_usage_event WHERE workspace_key=$1 AND kind='job' AND created_at >= $2", [workspaceKey, periodStart]);
  const a = await client.query("SELECT count(*)::int AS n FROM saas_hold WHERE workspace_key=$1 AND status='held' AND job_id IS NOT NULL", [workspaceKey]);
  return { dailyJobs: d.rows[0]?.n || 0, monthlyJobs: m.rows[0]?.n || 0, activeJobs: a.rows[0]?.n || 0 };
}
async function pgWalletView(workspaceKey, ledgerLimit = 50) {
  return withTx(async (client) => {
    let wallet = await pgEnsureWalletTx(client, workspaceKey);
    wallet = await pgRolloverTx(client, wallet, null);
    const limits = await pgLimits(client, workspaceKey, wallet);
    const counts = await pgCounts(client, workspaceKey, wallet.period_start);
    const lr = await client.query('SELECT * FROM saas_ledger WHERE workspace_key=$1 ORDER BY id DESC LIMIT $2', [workspaceKey, ledgerLimit]);
    const balance = Number(wallet.balance_micro); const reserved = Number(wallet.reserved_micro); const available = balance - reserved;
    return {
      workspaceKey, balanceMicro: balance, reservedMicro: reserved, availableMicro: available,
      balanceCredits: roundCredits(balance), reservedCredits: roundCredits(reserved), availableCredits: roundCredits(available),
      monthlyAllowanceCredits: roundCredits(wallet.monthly_allowance_micro), monthlyAllowanceMicro: Number(wallet.monthly_allowance_micro),
      periodStart: new Date(wallet.period_start).toISOString(), nextReset: nextReset(wallet.period_start).toISOString(),
      limits: { dailyJobs: limits.dailyJobsLimit, monthlyJobs: limits.monthlyJobsLimit, maxConcurrentJobs: limits.maxConcurrentJobs },
      usage: counts,
      ledger: lr.rows.map((row) => publicLedgerRow({
        id: row.id, kind: row.kind, deltaMicro: row.delta_micro, balanceAfterMicro: row.balance_after_micro,
        jobId: row.job_id, holdId: row.hold_id, agentRunId: row.agent_run_id, metadata: row.metadata, createdAt: new Date(row.created_at).toISOString(),
      })),
    };
  });
}

// ---------------------------------------------------------------- public API
export async function getWallet(workspaceKey, { ledgerLimit = 50 } = {}) {
  ensureReady();
  if (!workspaceKey) throw new HttpError(400, 'Workspace manquant.');
  if (!usePg) return memWalletView(workspaceKey, ledgerLimit);
  return pgWalletView(workspaceKey, ledgerLimit);
}

// Reserve credits and create a hold for a generation job (atomic; checks credits and quotas).
export async function reserveJob({ workspaceKey, userId = null, jobId = null, amountMicro = 0, priceSnapshot = null, idempotencyKey = null, modelId = null, provider = null, agentRunId = null }) {
  ensureReady();
  const amount = Math.max(0, Math.round(Number(amountMicro) || 0));
  if (!usePg) {
    const w = memEnsureWallet(workspaceKey);
    memRollover(w, userId);
    if (idempotencyKey) {
      const existing = [...mem.holds.values()].find((h) => h.workspaceKey === workspaceKey && h.idempotencyKey === idempotencyKey);
      if (existing) { if (existing.jobId === jobId) return { ...existing, existing: true }; throw new HttpError(409, 'Requête déjà traitée.'); }
    }
    const limits = memLimits(workspaceKey, w);
    const counts = memCounts(workspaceKey);
    if (limits.dailyJobsLimit > 0 && counts.dailyJobs >= limits.dailyJobsLimit) throw new HttpError(429, `Quota journalier atteint (${limits.dailyJobsLimit} générations par jour).`);
    if (limits.monthlyJobsLimit > 0 && counts.monthlyJobs >= limits.monthlyJobsLimit) throw new HttpError(429, `Quota mensuel atteint (${limits.monthlyJobsLimit} générations par mois).`);
    if (counts.activeJobs >= limits.maxConcurrentJobs) throw new HttpError(429, `Trop de générations simultanées (${limits.maxConcurrentJobs} max). Attends qu’une génération se termine.`);
    const available = w.balanceMicro - w.reservedMicro;
    if (amount > available) throw new HttpError(402, `Solde de crédits SaaS insuffisant : ${fmtCredits(amount)} requis, ${fmtCredits(available)} disponible.`);
    const hold = { id: newId('hld'), workspaceKey, userId, jobId, agentRunId, idempotencyKey, amountMicro: amount, settledMicro: null, priceSnapshot, status: 'held', createdAt: new Date().toISOString() };
    mem.holds.set(hold.id, hold);
    w.reservedMicro += amount; w.updatedAt = hold.createdAt;
    mem.usage.push({ workspaceKey, kind: 'job', at: Date.now(), jobId });
    memLedger(w, { userId, jobId, holdId: hold.id, agentRunId, kind: 'reserve', deltaMicro: -amount, balanceAfterMicro: w.balanceMicro - w.reservedMicro, metadata: { modelId, provider } });
    return { ...hold, availableMicro: w.balanceMicro - w.reservedMicro, existing: false };
  }
  return withTx(async (client) => {
    let wallet = await pgEnsureWalletTx(client, workspaceKey);
    wallet = await pgRolloverTx(client, wallet, userId);
    if (idempotencyKey) {
      const ex = await client.query('SELECT * FROM saas_hold WHERE workspace_key=$1 AND idempotency_key=$2 FOR UPDATE', [workspaceKey, idempotencyKey]);
      if (ex.rows[0]) {
        const h = ex.rows[0];
        if (h.job_id === jobId) return { id: h.id, workspaceKey: h.workspace_key, userId: h.user_id, jobId: h.job_id, agentRunId: h.agent_run_id, idempotencyKey: h.idempotency_key, amountMicro: Number(h.amount_micro), priceSnapshot: h.price_snapshot, status: h.status, existing: true };
        throw new HttpError(409, 'Requête déjà traitée.');
      }
    }
    const limits = await pgLimits(client, workspaceKey, wallet);
    const counts = await pgCounts(client, workspaceKey, wallet.period_start);
    if (limits.dailyJobsLimit > 0 && counts.dailyJobs >= limits.dailyJobsLimit) throw new HttpError(429, `Quota journalier atteint (${limits.dailyJobsLimit} générations par jour).`);
    if (limits.monthlyJobsLimit > 0 && counts.monthlyJobs >= limits.monthlyJobsLimit) throw new HttpError(429, `Quota mensuel atteint (${limits.monthlyJobsLimit} générations par mois).`);
    if (counts.activeJobs >= limits.maxConcurrentJobs) throw new HttpError(429, `Trop de générations simultanées (${limits.maxConcurrentJobs} max). Attends qu’une génération se termine.`);
    const balance = Number(wallet.balance_micro); const reserved = Number(wallet.reserved_micro); const available = balance - reserved;
    if (amount > available) throw new HttpError(402, `Solde de crédits SaaS insuffisant : ${fmtCredits(amount)} requis, ${fmtCredits(available)} disponible.`);
    const id = newId('hld');
    const hr = await client.query(`INSERT INTO saas_hold (id,workspace_key,user_id,job_id,agent_run_id,idempotency_key,amount_micro,price_snapshot,status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'held') RETURNING *`,
      [id, workspaceKey, userId, jobId, agentRunId, idempotencyKey, amount, priceSnapshot ? JSON.stringify(priceSnapshot) : null]);
    await client.query('UPDATE saas_wallet SET reserved_micro=reserved_micro+$2, updated_at=now() WHERE workspace_key=$1', [workspaceKey, amount]);
    await client.query("INSERT INTO saas_usage_event (workspace_key,user_id,kind,model_id,provider,job_id) VALUES ($1,$2,'job',$3,$4,$5)", [workspaceKey, userId, modelId, provider, jobId]);
    await pgLedger(client, { workspaceKey, userId, jobId, holdId: id, agentRunId, kind: 'reserve', deltaMicro: -amount, balanceAfterMicro: available - amount, metadata: { modelId, provider } });
    const h = hr.rows[0];
    return { id: h.id, workspaceKey: h.workspace_key, userId: h.user_id, jobId: h.job_id, agentRunId: h.agent_run_id, idempotencyKey: h.idempotency_key, amountMicro: Number(h.amount_micro), priceSnapshot: h.price_snapshot, status: h.status, availableMicro: available - amount, existing: false };
  });
}

export async function getHold(holdId) {
  ensureReady(); if (!holdId) return null;
  if (!usePg) {
    const h = mem.holds.get(holdId);
    return h ? { ...h } : null;
  }
  const r = await pool.query('SELECT * FROM saas_hold WHERE id=$1', [holdId]);
  const h = r.rows[0]; if (!h) return null;
  return { id: h.id, workspaceKey: h.workspace_key, userId: h.user_id, jobId: h.job_id, agentRunId: h.agent_run_id, idempotencyKey: h.idempotency_key, amountMicro: Number(h.amount_micro), settledMicro: h.settled_micro == null ? null : Number(h.settled_micro), priceSnapshot: h.price_snapshot, status: h.status, createdAt: new Date(h.created_at).toISOString() };
}


// Admin/retry: move a review hold back to held (retry of an ambiguous job using the same reservation).
export async function reopenHold(holdId) {
  ensureReady(); if (!holdId) return false;
  if (!usePg) {
    const h = mem.holds.get(holdId); if (!h) return false;
    if (h.status === 'review') { h.status = 'held'; return true; }
    return h.status === 'held';
  }
  const r = await pool.query("UPDATE saas_hold SET status='held', updated_at=now() WHERE id=$1 AND status='review' RETURNING id", [holdId]);
  return !!r.rows[0];
}

// Hold stays reserved pending manual review (ambiguous provider error after submission).
export async function markHoldReview(holdId) {
  ensureReady(); if (!holdId) return false;
  if (!usePg) {
    const h = mem.holds.get(holdId); if (!h) return false;
    if (h.status === 'held') { h.status = 'review'; return true; }
    return false;
  }
  const r = await pool.query("UPDATE saas_hold SET status='review', updated_at=now() WHERE id=$1 AND status='held' RETURNING id", [holdId]);
  return !!r.rows[0];
}

export async function settleHold(holdId, actualMicro = null, metadata = {}) {
  ensureReady(); if (!holdId) return null;
  if (!usePg) {
    const h = mem.holds.get(holdId); if (!h) return null;
    if (h.status === 'settled') return { ...h };
    if (!['held', 'review'].includes(h.status)) return { ...h };
    const actual = actualMicro === null || actualMicro === undefined ? h.amountMicro : Math.max(0, Math.round(Number(actualMicro) || 0));
    const w = memEnsureWallet(h.workspaceKey);
    w.balanceMicro = w.balanceMicro - actual;
    w.reservedMicro = Math.max(0, w.reservedMicro - h.amountMicro);
    w.updatedAt = new Date().toISOString();
    h.settledMicro = actual; h.status = 'settled';
    const avail = w.balanceMicro - w.reservedMicro;
    memLedger(w, { userId: h.userId, jobId: h.jobId, holdId: h.id, agentRunId: h.agentRunId, kind: 'settle', deltaMicro: h.amountMicro - actual, balanceAfterMicro: avail, metadata: { ...metadata, reservedMicro: h.amountMicro, actualMicro: actual } });
    return { ...h, balanceAfterMicro: avail };
  }
  return withTx(async (client) => {
    const hr = await client.query('SELECT * FROM saas_hold WHERE id=$1 FOR UPDATE', [holdId]);
    const h = hr.rows[0]; if (!h) return null;
    if (h.status === 'settled') return getHold(holdId);
    if (!['held', 'review'].includes(h.status)) return getHold(holdId);
    const holdAmount = Number(h.amount_micro);
    const actual = actualMicro === null || actualMicro === undefined ? holdAmount : Math.max(0, Math.round(Number(actualMicro) || 0));
    const wr = await client.query('SELECT * FROM saas_wallet WHERE workspace_key=$1 FOR UPDATE', [h.workspace_key]);
    const w = wr.rows[0];
    const newBalance = Number(w.balance_micro) - actual;
    const newReserved = Math.max(0, Number(w.reserved_micro) - holdAmount);
    await client.query('UPDATE saas_wallet SET balance_micro=$2, reserved_micro=$3, updated_at=now() WHERE workspace_key=$1', [h.workspace_key, newBalance, newReserved]);
    await client.query("UPDATE saas_hold SET status='settled', settled_micro=$2, updated_at=now() WHERE id=$1", [holdId, actual]);
    const avail = newBalance - newReserved;
    await pgLedger(client, { workspaceKey: h.workspace_key, userId: h.user_id, jobId: h.job_id, holdId, agentRunId: h.agent_run_id, kind: 'settle', deltaMicro: holdAmount - actual, balanceAfterMicro: avail, metadata: { ...metadata, reservedMicro: holdAmount, actualMicro: actual } });
    return { id: h.id, workspaceKey: h.workspace_key, jobId: h.job_id, amountMicro: holdAmount, settledMicro: actual, status: 'settled', balanceAfterMicro: avail };
  });
}

export async function releaseHold(holdId, reason = 'released') {
  ensureReady(); if (!holdId) return null;
  if (!usePg) {
    const h = mem.holds.get(holdId); if (!h) return null;
    if (!['held', 'review'].includes(h.status)) return { ...h };
    const w = memEnsureWallet(h.workspaceKey);
    w.reservedMicro = Math.max(0, w.reservedMicro - h.amountMicro); w.updatedAt = new Date().toISOString();
    h.status = 'released';
    memLedger(w, { userId: h.userId, jobId: h.jobId, holdId: h.id, agentRunId: h.agentRunId, kind: 'release', deltaMicro: h.amountMicro, balanceAfterMicro: w.balanceMicro - w.reservedMicro, metadata: { reason } });
    return { ...h };
  }
  return withTx(async (client) => {
    const hr = await client.query('SELECT * FROM saas_hold WHERE id=$1 FOR UPDATE', [holdId]);
    const h = hr.rows[0]; if (!h) return null;
    if (!['held', 'review'].includes(h.status)) return h;
    const amount = Number(h.amount_micro);
    const wr = await client.query('SELECT * FROM saas_wallet WHERE workspace_key=$1 FOR UPDATE', [h.workspace_key]);
    const w = wr.rows[0];
    const newReserved = Math.max(0, Number(w.reserved_micro) - amount);
    await client.query('UPDATE saas_wallet SET reserved_micro=$2, updated_at=now() WHERE workspace_key=$1', [h.workspace_key, newReserved]);
    await client.query("UPDATE saas_hold SET status='released', updated_at=now() WHERE id=$1", [holdId]);
    const avail = Number(w.balance_micro) - newReserved;
    await pgLedger(client, { workspaceKey: h.workspace_key, userId: h.user_id, jobId: h.job_id, holdId, agentRunId: h.agent_run_id, kind: 'release', deltaMicro: amount, balanceAfterMicro: avail, metadata: { reason } });
    return { id: h.id, workspaceKey: h.workspace_key, jobId: h.job_id, amountMicro: amount, status: 'released', balanceAfterMicro: avail };
  });
}

// Immediate charge for a text call (assist / agent chat step). Returns { micro, credits }.
export async function chargeTextCall({ workspaceKey, userId = null, reason = 'text', agentRunId = null, modelId = null, amountMicro = null }) {
  ensureReady();
  if (!isSaasMode()) return { micro: 0, credits: 0 };
  const price = textCallPrice();
  const amount = amountMicro === null ? price.micro : Math.max(0, Math.round(Number(amountMicro) || 0));
  if (amount === 0) return { micro: 0, credits: 0, reason };
  if (!usePg) {
    const w = memEnsureWallet(workspaceKey); memRollover(w, userId);
    const avail = w.balanceMicro - w.reservedMicro;
    if (amount > avail) throw new HttpError(402, `Solde de crédits SaaS insuffisant : ${fmtCredits(amount)} requis, ${fmtCredits(avail)} disponible.`);
    w.balanceMicro -= amount; w.updatedAt = new Date().toISOString();
    memLedger(w, { userId, agentRunId, kind: 'text', deltaMicro: -amount, balanceAfterMicro: w.balanceMicro - w.reservedMicro, metadata: { reason, modelId } });
    return { micro: amount, credits: roundCredits(amount), reason };
  }
  return withTx(async (client) => {
    let wallet = await pgEnsureWalletTx(client, workspaceKey);
    wallet = await pgRolloverTx(client, wallet, userId);
    const balance = Number(wallet.balance_micro); const reserved = Number(wallet.reserved_micro); const avail = balance - reserved;
    if (amount > avail) throw new HttpError(402, `Solde de crédits SaaS insuffisant : ${fmtCredits(amount)} requis, ${fmtCredits(avail)} disponible.`);
    await client.query('UPDATE saas_wallet SET balance_micro=balance_micro-$2, updated_at=now() WHERE workspace_key=$1', [workspaceKey, amount]);
    await client.query("INSERT INTO saas_usage_event (workspace_key,user_id,kind,model_id) VALUES ($1,$2,'text',$3)", [workspaceKey, userId, modelId]);
    await pgLedger(client, { workspaceKey, userId, agentRunId, kind: 'text', deltaMicro: -amount, balanceAfterMicro: avail - amount, metadata: { reason, modelId } });
    return { micro: amount, credits: roundCredits(amount), reason };
  });
}
export async function refundTextCall({ workspaceKey, userId = null, reason = 'refund', agentRunId = null, amountMicro = 0 }) {
  ensureReady();
  const amount = Math.max(0, Math.round(Number(amountMicro) || 0));
  if (!isSaasMode() || !amount) return;
  if (!usePg) {
    const w = memEnsureWallet(workspaceKey);
    w.balanceMicro += amount; w.updatedAt = new Date().toISOString();
    memLedger(w, { userId, agentRunId, kind: 'refund', deltaMicro: amount, balanceAfterMicro: w.balanceMicro - w.reservedMicro, metadata: { reason } });
    return;
  }
  await withTx(async (client) => {
    const wallet = await pgEnsureWalletTx(client, workspaceKey);
    await client.query('UPDATE saas_wallet SET balance_micro=balance_micro+$2, updated_at=now() WHERE workspace_key=$1', [workspaceKey, amount]);
    const avail = Number(wallet.balance_micro) + amount - Number(wallet.reserved_micro);
    await pgLedger(client, { workspaceKey, userId, agentRunId, kind: 'refund', deltaMicro: amount, balanceAfterMicro: avail, metadata: { reason } });
  });
}

// Admin adjustment: grant/refund/set balance/allowance and/or quota overrides for a workspace.
export async function adminAdjustWallet({ workspaceKey, userId = null, deltaMicro = null, setBalanceMicro = null, monthlyAllowanceMicro = null, quota = null, reason = 'admin', metadata = {} }) {
  ensureReady();
  if (!workspaceKey) throw new HttpError(400, 'Workspace manquant.');
  if (!usePg) {
    const w = memEnsureWallet(workspaceKey);
    const availBefore = w.balanceMicro - w.reservedMicro;
    if (setBalanceMicro !== null && setBalanceMicro !== undefined) {
      const desired = Math.max(0, Math.round(Number(setBalanceMicro) || 0));
      if (desired < w.reservedMicro) throw new HttpError(400, 'Le solde ne peut pas être inférieur aux crédits réservés.');
      const delta = desired - w.balanceMicro; w.balanceMicro = desired;
      memLedger(w, { userId, kind: 'adjust', deltaMicro: delta, balanceAfterMicro: w.balanceMicro - w.reservedMicro, metadata: { ...metadata, reason, setBalance: true } });
    } else if (deltaMicro !== null && deltaMicro !== undefined) {
      const delta = Math.round(Number(deltaMicro) || 0);
      if (w.balanceMicro + delta < w.reservedMicro) throw new HttpError(400, 'Ajustement impossible : solde inférieur aux crédits réservés.');
      w.balanceMicro += delta;
      memLedger(w, { userId, kind: 'adjust', deltaMicro: delta, balanceAfterMicro: w.balanceMicro - w.reservedMicro, metadata: { ...metadata, reason } });
    }
    if (monthlyAllowanceMicro !== null && monthlyAllowanceMicro !== undefined) w.allowanceMicro = Math.max(0, Math.round(Number(monthlyAllowanceMicro) || 0));
    if (quota && typeof quota === 'object') {
      const cur = mem.quotas.get(workspaceKey) || {};
      const next = { ...cur };
      for (const [k, kk] of [['dailyJobsLimit', 'dailyJobsLimit'], ['monthlyJobsLimit', 'monthlyJobsLimit'], ['maxConcurrentJobs', 'maxConcurrentJobs']]) {
        if (quota[k] !== undefined && quota[k] !== null && quota[k] !== '') next[kk] = Math.max(0, Math.round(Number(quota[k])));
      }
      mem.quotas.set(workspaceKey, next);
    }
    w.updatedAt = new Date().toISOString();
    return memWalletView(workspaceKey);
  }
  return withTx(async (client) => {
    let wallet = await pgEnsureWalletTx(client, workspaceKey);
    if (setBalanceMicro !== null && setBalanceMicro !== undefined) {
      const desired = Math.max(0, Math.round(Number(setBalanceMicro) || 0));
      if (desired < Number(wallet.reserved_micro)) throw new HttpError(400, 'Le solde ne peut pas être inférieur aux crédits réservés.');
      const delta = desired - Number(wallet.balance_micro);
      await client.query('UPDATE saas_wallet SET balance_micro=$2, updated_at=now() WHERE workspace_key=$1', [workspaceKey, desired]);
      await pgLedger(client, { workspaceKey, userId, kind: 'adjust', deltaMicro: delta, balanceAfterMicro: desired - Number(wallet.reserved_micro), metadata: { ...metadata, reason, setBalance: true } });
    } else if (deltaMicro !== null && deltaMicro !== undefined) {
      const delta = Math.round(Number(deltaMicro) || 0);
      if (Number(wallet.balance_micro) + delta < Number(wallet.reserved_micro)) throw new HttpError(400, 'Ajustement impossible : solde inférieur aux crédits réservés.');
      await client.query('UPDATE saas_wallet SET balance_micro=balance_micro+$2, updated_at=now() WHERE workspace_key=$1', [workspaceKey, delta]);
      await pgLedger(client, { workspaceKey, userId, kind: 'adjust', deltaMicro: delta, balanceAfterMicro: Number(wallet.balance_micro) + delta - Number(wallet.reserved_micro), metadata: { ...metadata, reason } });
    }
    if (monthlyAllowanceMicro !== null && monthlyAllowanceMicro !== undefined) {
      await client.query('UPDATE saas_wallet SET monthly_allowance_micro=$2, updated_at=now() WHERE workspace_key=$1', [workspaceKey, Math.max(0, Math.round(Number(monthlyAllowanceMicro) || 0))]);
    }
    if (quota && typeof quota === 'object') {
      const fields = [];
      const vals = [workspaceKey];
      for (const [col, key] of [['daily_jobs_limit', 'dailyJobsLimit'], ['monthly_jobs_limit', 'monthlyJobsLimit'], ['max_concurrent_jobs', 'maxConcurrentJobs']]) {
        if (quota[key] !== undefined && quota[key] !== null && quota[key] !== '') { vals.push(Math.max(0, Math.round(Number(quota[key])))); fields.push(`${col}=$${vals.length}`); }
      }
      await client.query('INSERT INTO saas_quota (workspace_key) VALUES ($1) ON CONFLICT (workspace_key) DO NOTHING', [workspaceKey]);
      if (fields.length) await client.query(`UPDATE saas_quota SET ${fields.join(', ')}, updated_at=now() WHERE workspace_key=$1`, vals);
    }
    return null;
  }).then(() => pgWalletView(workspaceKey));
}

// Admin: list review/pending holds for a workspace or all workspaces.
export async function listReviewHolds(workspaceKey = null, limit = 100) {
  ensureReady();
  if (!usePg) {
    return [...mem.holds.values()].filter((h) => h.status === 'review' && (!workspaceKey || h.workspaceKey === workspaceKey)).slice(-limit).reverse().map((h) => ({ ...h, amountCredits: roundCredits(h.amountMicro) }));
  }
  const args = []; let where = "status='review'"; if (workspaceKey) { args.push(workspaceKey); where += ` AND workspace_key=$1`; }
  args.push(limit);
  const r = await pool.query(`SELECT * FROM saas_hold WHERE ${where} ORDER BY created_at DESC LIMIT $${args.length}`, args);
  return r.rows.map((h) => ({ id: h.id, workspaceKey: h.workspace_key, userId: h.user_id, jobId: h.job_id, agentRunId: h.agent_run_id, amountMicro: Number(h.amount_micro), amountCredits: roundCredits(h.amount_micro), priceSnapshot: h.price_snapshot, status: h.status, createdAt: new Date(h.created_at).toISOString() }));
}
export function creditsStorage() { return usePg ? 'postgres' : 'memory'; }
