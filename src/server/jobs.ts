/**
 * Durable background job queue.
 *
 * PostgreSQL backed when DATABASE_URL is configured (FOR UPDATE SKIP LOCKED
 * leases, retries with exponential backoff, dead-letter state). A JSON file
 * fallback keeps local zero-setup development working. Used for:
 *  - outbound webhook delivery
 *  - A2A delegation dispatch
 *  - independent evaluator dispatch
 *  - asynchronous settlement/evidence fan-out
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { PoolClient } from 'pg';
import { getPool, isPgEnabled, query } from './db';

export type JobStatus = 'pending' | 'running' | 'done' | 'dead' | 'cancelled';

export interface JobRecord {
  id: string;
  tenantId: string;
  type: string;
  payload: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  runAfter: string;
  lockedAt?: string | null;
  lockedBy?: string | null;
  lastError?: string | null;
  dedupeKey?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type JobHandler = (job: JobRecord) => Promise<void>;

const handlers = new Map<string, JobHandler>();
const WORKER_ID = `worker-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
const DATA_DIR = path.resolve(process.cwd(), '.data');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');
let memoryJobs: JobRecord[] | null = null;
let workerTimer: NodeJS.Timeout | null = null;
let processing = false;

function retryBaseMs(): number {
  const n = Number(process.env.JOB_RETRY_BASE_MS || 5000);
  return Number.isFinite(n) && n >= 0 ? n : 5000;
}

function backoffMs(attempts: number): number {
  return Math.min(3_600_000, retryBaseMs() * Math.pow(2, Math.max(0, attempts - 1)));
}

function loadMemoryJobs(): JobRecord[] {
  if (memoryJobs) return memoryJobs;
  try {
    if (fs.existsSync(JOBS_FILE)) {
      memoryJobs = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf-8')) as JobRecord[];
    } else {
      memoryJobs = [];
    }
  } catch (err) {
    // Corrupt queue file: quarantine the evidence instead of silently wiping it,
    // then surface the error loudly (the next save recreates an empty queue).
    try {
      fs.renameSync(JOBS_FILE, `${JOBS_FILE}.corrupt-${Date.now()}`);
    } catch {
      /* best-effort quarantine */
    }
    console.error(`[jobs] queue file ${JOBS_FILE} is corrupt and was quarantined:`, err instanceof Error ? err.message : String(err));
    memoryJobs = [];
  }
  return memoryJobs;
}

function saveMemoryJobs(): void {
  if (!memoryJobs) return;
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${JOBS_FILE}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(memoryJobs, null, 2), 'utf-8');
    fs.renameSync(tmp, JOBS_FILE);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
}

function rowToJob(row: Record<string, unknown>): JobRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    type: String(row.type),
    payload: (row.payload || {}) as Record<string, unknown>,
    status: String(row.status) as JobStatus,
    attempts: Number(row.attempts || 0),
    maxAttempts: Number(row.max_attempts || 5),
    runAfter: new Date(row.run_after as string | Date).toISOString(),
    lockedAt: row.locked_at ? new Date(row.locked_at as string | Date).toISOString() : null,
    lockedBy: (row.locked_by as string) || null,
    lastError: (row.last_error as string) || null,
    dedupeKey: (row.dedupe_key as string) || null,
    createdAt: new Date(row.created_at as string | Date).toISOString(),
    updatedAt: new Date(row.updated_at as string | Date).toISOString(),
  };
}

export function registerJobHandler(type: string, handler: JobHandler): void {
  handlers.set(type, handler);
}

export async function enqueueJob(params: {
  tenantId: string;
  type: string;
  payload: Record<string, unknown>;
  dedupeKey?: string;
  maxAttempts?: number;
  delayMs?: number;
}): Promise<{ id: string; duplicate: boolean }> {
  const id = `job-${crypto.randomBytes(5).toString('hex')}`;
  const requestedMaxRaw = params.maxAttempts;
  const requestedMax = requestedMaxRaw !== undefined && Number.isFinite(requestedMaxRaw) ? requestedMaxRaw : 5;
  const maxAttempts = Math.max(1, Math.min(20, requestedMax));
  const delayRaw = params.delayMs;
  const delayMs = delayRaw !== undefined && Number.isFinite(delayRaw) ? Math.max(0, delayRaw) : 0;
  const runAfter = new Date(Date.now() + delayMs).toISOString();
  if (isPgEnabled()) {
    if (params.dedupeKey) {
      const existing = await query<{ id: string }>(
        `SELECT id FROM meshwork_jobs WHERE dedupe_key = $1 AND tenant_id = $2 AND type = $3`,
        [params.dedupeKey, params.tenantId, params.type]
      );
      if (existing.rows[0]) return { id: existing.rows[0].id, duplicate: true };
    }
    try {
      await query(
        `INSERT INTO meshwork_jobs (id, tenant_id, type, payload, max_attempts, run_after, dedupe_key)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6::timestamptz, $7)`,
        [id, params.tenantId, params.type, JSON.stringify(params.payload), maxAttempts, runAfter, params.dedupeKey || null]
      );
      return { id, duplicate: false };
    } catch (err) {
      if (params.dedupeKey) {
        const existing = await query<{ id: string }>(
          `SELECT id FROM meshwork_jobs WHERE dedupe_key = $1 AND tenant_id = $2 AND type = $3`,
          [params.dedupeKey, params.tenantId, params.type]
        );
        if (existing.rows[0]) return { id: existing.rows[0].id, duplicate: true };
      }
      throw err;
    }
  }
  const jobs = loadMemoryJobs();
  if (params.dedupeKey) {
    const existing = jobs.find(
      (j) => j.dedupeKey === params.dedupeKey && j.tenantId === params.tenantId && j.type === params.type
    );
    if (existing) return { id: existing.id, duplicate: true };
  }
  const now = new Date().toISOString();
  jobs.push({
    id,
    tenantId: params.tenantId,
    type: params.type,
    payload: params.payload,
    status: 'pending',
    attempts: 0,
    maxAttempts,
    runAfter,
    dedupeKey: params.dedupeKey || null,
    createdAt: now,
    updatedAt: now,
  });
  saveMemoryJobs();
  return { id, duplicate: false };
}

function staleLeaseMs(): number {
  const minutes = Number(process.env.JOB_STALE_LEASE_MIN || 30);
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 30 * 60_000;
}

async function recoverStaleJobs(): Promise<void> {
  const cutoff = new Date(Date.now() - staleLeaseMs()).toISOString();
  if (isPgEnabled()) {
    await query(
      `UPDATE meshwork_jobs SET status = 'pending', locked_at = NULL, locked_by = NULL, updated_at = now(), attempts = 0
       WHERE status = 'running' AND locked_at < $1::timestamptz`,
      [cutoff]
    );
    return;
  }
  const jobs = loadMemoryJobs();
  let changed = false;
  const now = Date.now();
  for (const job of jobs) {
    if (job.status !== 'running') continue;
    const lockedAt = job.lockedAt ? new Date(job.lockedAt).getTime() : 0;
    if (lockedAt > now - staleLeaseMs()) continue;
    job.status = 'pending';
    job.lockedAt = null;
    job.lockedBy = null;
    job.attempts = 0;
    changed = true;
  }
  if (changed) saveMemoryJobs();
}

async function claimDueJobs(limit: number): Promise<JobRecord[]> {
  if (isPgEnabled()) {
    const res = await getPool().query(
      `WITH due AS (
         SELECT id FROM meshwork_jobs
         WHERE status = 'pending' AND run_after <= now()
         ORDER BY run_after ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE meshwork_jobs j
       SET status = 'running', locked_at = now(), locked_by = $2, attempts = j.attempts + 1, updated_at = now()
       FROM due
       WHERE j.id = due.id
       RETURNING j.*`,
      [limit, WORKER_ID]
    );
    return res.rows.map(rowToJob);
  }
  const jobs = loadMemoryJobs();
  const now = Date.now();
  const due = jobs
    .filter((j) => j.status === 'pending' && new Date(j.runAfter).getTime() <= now)
    .sort((a, b) => new Date(a.runAfter).getTime() - new Date(b.runAfter).getTime())
    .slice(0, limit);
  const claimed: JobRecord[] = [];
  for (const job of due) {
    job.status = 'running';
    job.attempts += 1;
    job.lockedAt = new Date().toISOString();
    job.lockedBy = WORKER_ID;
    job.updatedAt = new Date().toISOString();
    claimed.push(job);
  }
  if (claimed.length) saveMemoryJobs();
  return claimed;
}

async function completeJob(job: JobRecord): Promise<void> {
  if (isPgEnabled()) {
    await query(
      `UPDATE meshwork_jobs SET status = 'done', locked_at = NULL, locked_by = NULL, last_error = NULL, updated_at = now() WHERE id = $1`,
      [job.id]
    );
    return;
  }
  const jobs = loadMemoryJobs();
  const target = jobs.find((j) => j.id === job.id);
  if (target) {
    target.status = 'done';
    target.lockedAt = null;
    target.lockedBy = null;
    target.lastError = null;
    target.updatedAt = new Date().toISOString();
    saveMemoryJobs();
  }
}

async function failJob(job: JobRecord, error: unknown): Promise<void> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  const dead = job.attempts >= job.maxAttempts;
  const runAfter = new Date(Date.now() + backoffMs(job.attempts)).toISOString();
  if (isPgEnabled()) {
    await query(
      `UPDATE meshwork_jobs
       SET status = $2, last_error = $3, run_after = $4::timestamptz, locked_at = NULL, locked_by = NULL, updated_at = now()
       WHERE id = $1`,
      [job.id, dead ? 'dead' : 'pending', message, runAfter]
    );
    return;
  }
  const jobs = loadMemoryJobs();
  const target = jobs.find((j) => j.id === job.id);
  if (target) {
    target.status = dead ? 'dead' : 'pending';
    target.lastError = message;
    target.runAfter = runAfter;
    target.lockedAt = null;
    target.lockedBy = null;
    target.updatedAt = new Date().toISOString();
    saveMemoryJobs();
  }
}

function keepLeaseAlive(job: JobRecord): () => void {
  // Refresh the lease while the handler runs so a legitimate long-running job is
  // never re-claimed by recoverStaleJobs (double-fire). A crashed worker stops
  // heartbeating and the lease expires on its own.
  const interval = Math.max(5_000, Math.min(staleLeaseMs() / 3, 30_000));
  const timer = setInterval(() => {
    try {
      if (isPgEnabled()) {
        query(
          `UPDATE meshwork_jobs SET locked_at = now() WHERE id = $1 AND locked_by = $2`,
          [job.id, WORKER_ID]
        ).catch(() => undefined);
      } else {
        job.lockedAt = new Date().toISOString();
        saveMemoryJobs();
      }
    } catch {
      /* lease refresh is best-effort */
    }
  }, interval);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Process currently due jobs once. Exported for tests and the worker loop. */
export async function processDueJobs(limit = 10): Promise<{ processed: number; succeeded: number; failed: number }> {
  if (processing) return { processed: 0, succeeded: 0, failed: 0 };
  processing = true;
  let succeeded = 0;
  let failed = 0;
  try {
    const jobs = await claimDueJobs(limit);
    for (const job of jobs) {
      const handler = handlers.get(job.type);
      if (!handler) {
        await failJob(job, new Error(`No handler registered for job type "${job.type}".`));
        failed += 1;
        continue;
      }
      const heartbeat = keepLeaseAlive(job);
      try {
        await handler(job);
        await completeJob(job);
        succeeded += 1;
      } catch (err) {
        console.warn(`[jobs] ${job.type} ${job.id} attempt ${job.attempts} failed:`, err instanceof Error ? err.message : err);
        await failJob(job, err);
        failed += 1;
      } finally {
        heartbeat();
      }
    }
    return { processed: jobs.length, succeeded, failed };
  } finally {
    processing = false;
  }
}

export function startWorker(options?: { pollMs?: number }): void {
  if (workerTimer) return;
  const pollMs = options?.pollMs ?? Number(process.env.JOB_POLL_MS || 1500);
  const safePollMs = Number.isFinite(pollMs) && pollMs > 0 ? Math.max(100, pollMs) : 1500;
  recoverStaleJobs().catch(() => undefined);
  workerTimer = setInterval(() => {
    processDueJobs(10).catch((err) => console.error('[jobs] poll error:', err instanceof Error ? err.message : err));
  }, safePollMs);
  workerTimer.unref?.();
}

export async function stopWorker(): Promise<void> {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
}

export async function listJobs(params?: { tenantId?: string; status?: string; limit?: number }): Promise<JobRecord[]> {
  const limit = Math.min(200, Math.max(1, params?.limit ?? 50));
  const tenantId = params?.tenantId;
  if (isPgEnabled()) {
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (tenantId !== undefined) {
      values.push(tenantId);
      clauses.push(`tenant_id = $${values.length}`);
    }
    if (params?.status) {
      values.push(params.status);
      clauses.push(`status = $${values.length}`);
    }
    values.push(limit);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await query(`SELECT * FROM meshwork_jobs ${where} ORDER BY created_at DESC LIMIT $${values.length}`, values);
    return res.rows.map(rowToJob);
  }
  return loadMemoryJobs()
    .filter(
      (j) =>
        (tenantId === undefined || j.tenantId === tenantId) &&
        (!params?.status || j.status === params.status)
    )
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, limit);
}

export async function jobStats(tenantId?: string): Promise<Record<string, number>> {
  if (isPgEnabled()) {
    const res = tenantId !== undefined
      ? await query<{ status: string; count: string }>(
          `SELECT status, count(*)::text AS count FROM meshwork_jobs WHERE tenant_id = $1 GROUP BY status`,
          [tenantId]
        )
      : await query<{ status: string; count: string }>(`SELECT status, count(*)::text AS count FROM meshwork_jobs GROUP BY status`);
    const out: Record<string, number> = { pending: 0, running: 0, done: 0, dead: 0, cancelled: 0 };
    for (const row of res.rows) out[row.status] = Number(row.count);
    return out;
  }
  const out: Record<string, number> = { pending: 0, running: 0, done: 0, dead: 0, cancelled: 0 };
  for (const job of loadMemoryJobs()) {
    if (tenantId === undefined || job.tenantId === tenantId) out[job.status] = (out[job.status] || 0) + 1;
  }
  return out;
}
