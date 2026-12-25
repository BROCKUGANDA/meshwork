/**
 * MESHWORK PostgreSQL layer.
 *
 * When DATABASE_URL is configured, PostgreSQL is the durable source of truth
 * for tenant state, accounts, sessions, durable jobs and SSO handshakes.
 * Without DATABASE_URL the application falls back to local JSON persistence
 * (clearly reported in /api/v1/health) so development remains zero-setup.
 */

import { Pool, type PoolClient } from 'pg';

let pool: Pool | null = null;
let initialised = false;
let vectorEnabled = false;

export function isPgEnabled(): boolean {
  return Boolean((process.env.DATABASE_URL || '').trim());
}

export function isPgvectorEnabled(): boolean {
  return isPgEnabled() && vectorEnabled;
}

export function getPool(): Pool {
  if (!isPgEnabled()) throw new Error('DATABASE_URL is not configured.');
  if (!pool) {
    const urlSslMode = String(process.env.DATABASE_URL || '').match(/sslmode=([a-z-]+)/i)?.[1]?.toLowerCase();
    const sslRequired =
      (process.env.DATABASE_SSL || '').toLowerCase() === 'true' ||
      urlSslMode === 'require' ||
      urlSslMode === 'verify-ca' ||
      urlSslMode === 'verify-full';
    const insecureTls = (process.env.DATABASE_SSL_INSECURE || '').toLowerCase() === 'true';
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: Number(process.env.DATABASE_POOL_MAX || 10),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      // Verify the server certificate by default (rejectUnauthorized true).
      // Disabling verification is an explicit operator opt-in only.
      ssl: sslRequired ? { rejectUnauthorized: !insecureTls } : undefined,
    });
    pool.on('error', (err) => {
      console.error('[db] idle client error:', err.message);
    });
  }
  return pool;
}

export async function query<T extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  params: unknown[] = []
): Promise<{ rows: T[]; rowCount: number }> {
  const result = await getPool().query(text, params);
  return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS meshwork_tenant_states (
    tenant_id text PRIMARY KEY,
    state jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS meshwork_users (
    id text PRIMARY KEY,
    email text NOT NULL UNIQUE,
    name text NOT NULL,
    password_hash text,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS meshwork_tenants (
    id text PRIMARY KEY,
    name text NOT NULL,
    plan text NOT NULL DEFAULT 'Operator Exchange',
    billing_email text,
    created_at timestamptz NOT NULL DEFAULT now(),
    trial_start_at timestamptz,
    trial_ends_at timestamptz
  )`,
  `CREATE TABLE IF NOT EXISTS meshwork_memberships (
    user_id text NOT NULL REFERENCES meshwork_users(id) ON DELETE CASCADE,
    tenant_id text NOT NULL REFERENCES meshwork_tenants(id) ON DELETE CASCADE,
    role text NOT NULL DEFAULT 'Owner',
    department text NOT NULL DEFAULT 'Operations',
    approval_limit_usd numeric NOT NULL DEFAULT 25000,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, tenant_id)
  )`,
  `CREATE TABLE IF NOT EXISTS meshwork_sessions (
    token_hash text PRIMARY KEY,
    user_id text NOT NULL REFERENCES meshwork_users(id) ON DELETE CASCADE,
    tenant_id text NOT NULL REFERENCES meshwork_tenants(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    user_agent text
  )`,
  `CREATE INDEX IF NOT EXISTS idx_meshwork_sessions_expires ON meshwork_sessions(expires_at)`,
  `CREATE TABLE IF NOT EXISTS meshwork_jobs (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    type text NOT NULL,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL DEFAULT 'pending',
    attempts integer NOT NULL DEFAULT 0,
    max_attempts integer NOT NULL DEFAULT 5,
    run_after timestamptz NOT NULL DEFAULT now(),
    locked_at timestamptz,
    locked_by text,
    last_error text,
    dedupe_key text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_meshwork_jobs_due ON meshwork_jobs(status, run_after)`,
  `CREATE TABLE IF NOT EXISTS meshwork_oidc_states (
    state text PRIMARY KEY,
    nonce text NOT NULL,
    code_verifier text NOT NULL,
    redirect_to text NOT NULL DEFAULT '/app/overview',
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS meshwork_audit_platform (
    id bigserial PRIMARY KEY,
    action text NOT NULL,
    actor text,
    detail text,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
];

export async function initDb(): Promise<void> {
  if (!isPgEnabled() || initialised) return;
  const client = await getPool().connect();
  try {
    for (const sql of SCHEMA_STATEMENTS) {
      await client.query(sql);
    }
    // Dedupe keys are scoped per (tenant, type): the same key in two tenants is
    // two different jobs. Legacy column-level UNIQUE would reject cross-tenant
    // inserts; replace it with a scoped partial unique index.
    try {
      const uniques = await client.query(
        `SELECT conname FROM pg_constraint WHERE conrelid = 'meshwork_jobs'::regclass AND contype = 'u'`
      );
      for (const row of uniques.rows) {
        const cols = await client.query(
          `SELECT a.attname FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey) WHERE c.conname = $1`,
          [row.conname]
        );
        const names = cols.rows.map((r: { attname: string }) => r.attname).join(',');
        if (names === 'dedupe_key') {
          await client.query(`ALTER TABLE meshwork_jobs DROP CONSTRAINT IF EXISTS ${row.conname}`);
        }
      }
      await client.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_meshwork_jobs_dedupe_scope ON meshwork_jobs (tenant_id, type, dedupe_key) WHERE dedupe_key IS NOT NULL`
      );
    } catch {
      /* legacy schema without the catalog shape: scoped lookups still apply */
    }
    // pgvector semantic search (optional: degrades gracefully when the
    // extension is unavailable; install vector extension in production).
    try {
      await client.query('CREATE EXTENSION IF NOT EXISTS vector');
      await client.query(`
        CREATE TABLE IF NOT EXISTS meshwork_embeddings (
          id text PRIMARY KEY,
          tenant_id text NOT NULL,
          entity_type text NOT NULL,
          entity_id text NOT NULL,
          content text NOT NULL,
          embedding vector(256) NOT NULL,
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await client.query(
        `CREATE INDEX IF NOT EXISTS idx_meshwork_embeddings_scope ON meshwork_embeddings(tenant_id, entity_type)`
      );
      try {
        await client.query(
          `CREATE INDEX IF NOT EXISTS idx_meshwork_embeddings_hnsw ON meshwork_embeddings USING hnsw (embedding vector_cosine_ops)`
        );
      } catch {
        // HNSW unavailable on older pgvector; exact search still works.
      }
      vectorEnabled = true;
      console.log('[db] pgvector semantic search enabled');
    } catch (err) {
      vectorEnabled = false;
      console.warn('[db] pgvector extension unavailable; semantic search will use in-process fallback:', err instanceof Error ? err.message : err);
    }
    initialised = true;
  } finally {
    client.release();
  }
}

export async function closeDb(): Promise<void> {
  if (pool) {
    await pool.end().catch(() => undefined);
    pool = null;
  }
  initialised = false;
  vectorEnabled = false;
}

export function __setVectorEnabledForTests(enabled: boolean): void {
  vectorEnabled = enabled;
}
