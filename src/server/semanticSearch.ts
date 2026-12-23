/**
 * pgvector-backed semantic search with an in-process cosine fallback.
 *
 * Indexed documents:
 *  - global agent marketplace supply (tenant_id = "__global__")
 *  - tenant tasks and workspace artifacts (tenant-isolated)
 *
 * When the PostgreSQL `vector` extension is available, embeddings are stored
 * in `meshwork_embeddings(embedding vector(256))` and searched with pgvector's
 * cosine distance operator (`<=>`). Otherwise an in-memory cosine index is used
 * (clearly reported by /api/v1/health and search responses).
 */

import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import { cosineSimilarity, embedText, toPgVectorLiteral } from './embeddings';
import { isPgEnabled, isPgvectorEnabled, query } from './db';
import {
  getCurrentTenantId,
  getGlobalMarketplace,
  listTenantStates,
  loadState,
} from './store';

interface EmbeddingDoc {
  id: string;
  tenantId: string;
  entityType: 'agent' | 'task' | 'artifact';
  entityId: string;
  content: string;
  embedding: number[];
}

const memoryIndex = new Map<string, EmbeddingDoc>();

export function getSearchEngineMode(): 'pgvector' | 'memory' {
  return isPgvectorEnabled() ? 'pgvector' : 'memory';
}

function docRowId(tenantId: string, entityType: string, entityId: string): string {
  // Keep ids stable and bounded (entityId may contain ':').
  return crypto.createHash('sha1').update(`${tenantId}|${entityType}|${entityId}`).digest('hex');
}

async function upsertDoc(tenantId: string, entityType: EmbeddingDoc['entityType'], entityId: string, content: string): Promise<void> {
  const embedding = embedText(content);
  const id = docRowId(tenantId, entityType, entityId);
  if (isPgvectorEnabled()) {
    await query(
      `INSERT INTO meshwork_embeddings (id, tenant_id, entity_type, entity_id, content, embedding, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6::vector, now())
       ON CONFLICT (id) DO UPDATE SET content = EXCLUDED.content, embedding = EXCLUDED.embedding, updated_at = now()`,
      [id, tenantId, entityType, entityId, content.slice(0, 8000), toPgVectorLiteral(embedding)]
    );
    return;
  }
  memoryIndex.set(id, { id, tenantId, entityType, entityId, content, embedding });
}

function agentDocContent(agent: ReturnType<typeof agentsOf>[number]): string {
  return [
    agent.name,
    agent.tagline,
    agent.description,
    `operator ${agent.operatorOrg} ${agent.operatorCountry}`,
    `models ${agent.modelProvider} ${agent.modelFamily} framework ${agent.runtimeFramework}`,
    `protocols ${agent.protocols.join(' ')}`,
    `capabilities ${agent.capabilities.map((c) => `${c.skill} ${c.status}`).join(' ')}`,
    `packages ${agent.packages.map((p) => `${p.name} ${p.deliverableSummary}`).join(' ')}`,
  ].join(' ');
}

function agentsOf() {
  const global = getGlobalMarketplace();
  if (global) return global.agents;
  return listTenantStates()[0]?.state.agents || [];
}

/** Re-index global marketplace agent supply (visible to every tenant). */
export async function syncGlobalAgents(agents?: ReturnType<typeof agentsOf>): Promise<number> {
  const list = agents || agentsOf();
  const globalTenant = '__global__';
  if (isPgvectorEnabled()) {
    await query(`DELETE FROM meshwork_embeddings WHERE tenant_id = $1 AND entity_type = 'agent'`, [globalTenant]);
  } else {
    for (const [key, doc] of memoryIndex) {
      if (doc.tenantId === globalTenant && doc.entityType === 'agent') memoryIndex.delete(key);
    }
  }
  for (const agent of list) {
    await upsertDoc(globalTenant, 'agent', agent.id, agentDocContent(agent));
  }
  return list.length;
}

/** Re-index one tenant's private tasks and workspace artifacts. */
export async function syncTenantEmbeddings(
  state: ReturnType<typeof loadState>,
  tenantId: string = getCurrentTenantId()
): Promise<{ tasks: number; artifacts: number }> {
  if (isPgvectorEnabled()) {
    await query(`DELETE FROM meshwork_embeddings WHERE tenant_id = $1 AND entity_type IN ('task','artifact')`, [tenantId]);
  } else {
    for (const [key, doc] of memoryIndex) {
      if (doc.tenantId === tenantId && (doc.entityType === 'task' || doc.entityType === 'artifact')) memoryIndex.delete(key);
    }
  }
  let tasks = 0;
  for (const task of state.tasks) {
    const content = [
      task.title,
      task.description,
      task.businessObjective,
      `category ${task.categoryId}`,
      `capabilities ${task.requiredCapabilities.join(' ')}`,
      `deliverables ${task.expectedDeliverables.join(' ')}`,
      `acceptance ${task.acceptanceCriteria.join(' ')}`,
      `model ${task.commercialModel} sensitivity ${task.dataSensitivity}`,
    ].join(' ');
    await upsertDoc(tenantId, 'task', task.id, content);
    tasks += 1;
  }
  let artifacts = 0;
  for (const ws of state.workspaces) {
    for (const art of ws.artifacts) {
      const content = [art.title, art.summary, art.format, `workspace ${ws.title}`, `submitted by ${art.submittedBy}`].join(' ');
      await upsertDoc(tenantId, 'artifact', `${ws.id}:${art.id}`, content);
      artifacts += 1;
    }
  }
  return { tasks, artifacts };
}

/** Index a single task without re-indexing the whole tenant. */
export async function indexTask(state: ReturnType<typeof loadState>, taskId: string, tenantId: string = getCurrentTenantId()): Promise<void> {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;
  const content = [
    task.title,
    task.description,
    task.businessObjective,
    `category ${task.categoryId}`,
    `capabilities ${task.requiredCapabilities.join(' ')}`,
    `deliverables ${task.expectedDeliverables.join(' ')}`,
    `acceptance ${task.acceptanceCriteria.join(' ')}`,
  ].join(' ');
  await upsertDoc(tenantId, 'task', task.id, content);
}

export async function indexArtifact(
  state: ReturnType<typeof loadState>,
  workspaceId: string,
  artifactId: string,
  tenantId: string = getCurrentTenantId()
): Promise<void> {
  const ws = state.workspaces.find((w) => w.id === workspaceId);
  const art = ws?.artifacts.find((a) => a.id === artifactId);
  if (!ws || !art) return;
  const content = [art.title, art.summary, art.format, `workspace ${ws.title}`, `submitted by ${art.submittedBy}`].join(' ');
  await upsertDoc(tenantId, 'artifact', `${ws.id}:${art.id}`, content);
}

export async function initSearchIndex(): Promise<void> {
  try {
    await syncGlobalAgents();
    for (const entry of listTenantStates()) {
      await syncTenantEmbeddings(entry.state, entry.tenantId);
    }
    console.log(`[search] semantic index ready (engine: ${getSearchEngineMode()})`);
  } catch (err) {
    console.warn('[search] index initialization warning:', err instanceof Error ? err.message : err);
  }
}

export interface SemanticSearchResult {
  entityType: EmbeddingDoc['entityType'];
  entityId: string;
  title: string;
  snippet: string;
  similarity: number;
  route: string;
  extra?: Record<string, unknown>;
}

export async function searchSemantic(params: {
  tenantId: string;
  query: string;
  entityType?: EmbeddingDoc['entityType'];
  limit?: number;
}): Promise<{ engine: 'pgvector' | 'memory'; results: SemanticSearchResult[] }> {
  const limit = Math.max(1, Math.min(25, params.limit ?? 10));
  const queryVec = embedText(params.query);
  let raw: Array<{ entity_type: EmbeddingDoc['entityType']; entity_id: string; content: string; similarity: number }> = [];

  if (isPgvectorEnabled()) {
    const res = await query<{ entity_type: string; entity_id: string; content: string; similarity: string | number }>(
      `SELECT entity_type, entity_id, content, 1 - (embedding <=> $1::vector) AS similarity
       FROM meshwork_embeddings
       WHERE (tenant_id = $2 OR tenant_id = '__global__')
         AND ($3::text IS NULL OR entity_type = $3)
       ORDER BY embedding <=> $1::vector
       LIMIT $4`,
      [toPgVectorLiteral(queryVec), params.tenantId, params.entityType || null, limit]
    );
    raw = res.rows.map((row) => ({
      entity_type: row.entity_type as EmbeddingDoc['entityType'],
      entity_id: row.entity_id,
      content: row.content,
      similarity: Number(row.similarity),
    }));
  } else {
    const scored: Array<{ doc: EmbeddingDoc; similarity: number }> = [];
    for (const doc of memoryIndex.values()) {
      if (doc.tenantId !== params.tenantId && doc.tenantId !== '__global__') continue;
      if (params.entityType && doc.entityType !== params.entityType) continue;
      scored.push({ doc, similarity: cosineSimilarity(queryVec, doc.embedding) });
    }
    scored.sort((a, b) => b.similarity - a.similarity);
    raw = scored.slice(0, limit).map(({ doc, similarity }) => ({
      entity_type: doc.entityType,
      entity_id: doc.entityId,
      content: doc.content,
      similarity,
    }));
  }

  const state = loadState(params.tenantId);
  const global = getGlobalMarketplace();
  const agents = global?.agents || state.agents;
  const results: SemanticSearchResult[] = [];
  for (const row of raw) {
    const similarity = Math.round(Math.max(0, Math.min(1, row.similarity)) * 1000) / 1000;
    if (row.entity_type === 'agent') {
      const agent = agents.find((a) => a.id === row.entity_id);
      if (!agent) continue;
      results.push({
        entityType: 'agent',
        entityId: agent.id,
        title: agent.name,
        snippet: agent.tagline,
        similarity,
        route: `/app/agents/${agent.id}`,
        extra: { operatorOrg: agent.operatorOrg, categoryId: agent.categoryId, verificationStatus: agent.verificationStatus },
      });
    } else if (row.entity_type === 'task') {
      const task = state.tasks.find((t) => t.id === row.entity_id);
      if (!task) continue;
      results.push({
        entityType: 'task',
        entityId: task.id,
        title: task.title,
        snippet: task.businessObjective,
        similarity,
        route: `/app/tasks/${task.id}`,
        extra: { status: task.status, budgetUsd: task.budgetUsd },
      });
    } else if (row.entity_type === 'artifact') {
      const [wsId, artId] = row.entity_id.split(':');
      const ws = state.workspaces.find((w) => w.id === wsId);
      const art = ws?.artifacts.find((a) => a.id === artId);
      if (!ws || !art) continue;
      results.push({
        entityType: 'artifact',
        entityId: row.entity_id,
        title: art.title,
        snippet: art.summary,
        similarity,
        route: `/app/workspaces/${ws.id}`,
        extra: { workspaceTitle: ws.title, verificationStatus: art.verificationStatus },
      });
    }
  }
  return { engine: getSearchEngineMode(), results };
}

export function registerSearchRoutes(
  app: Express,
  helpers: { sendError: (res: Response, status: number, error: string, code: string) => void }
): void {
  const { sendError } = helpers;

  app.get('/api/v1/search', async (req: Request, res: Response) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return sendError(res, 400, 'Provide a search query of at least 2 characters.', 'VALIDATION_ERROR');
    const typeRaw = String(req.query.type || '').trim();
    const entityType = ['agent', 'task', 'artifact'].includes(typeRaw) ? (typeRaw as EmbeddingDoc['entityType']) : undefined;
    try {
      const tenantId = getCurrentTenantId();
      const limit = Math.max(1, Math.min(25, Number(req.query.limit || 10)));
      const out = await searchSemantic({ tenantId, query: q, entityType, limit });
      res.json({ query: q, ...out });
    } catch (err) {
      console.error('[search] error:', err instanceof Error ? err.message : err);
      sendError(res, 500, 'Semantic search is temporarily unavailable.', 'SEARCH_ERROR');
    }
  });

  app.get('/api/v1/search/status', async (_req: Request, res: Response) => {
    let indexed = memoryIndex.size;
    if (isPgvectorEnabled()) {
      try {
        const r = await query<{ count: string }>(`SELECT count(*)::text AS count FROM meshwork_embeddings`);
        indexed = Number(r.rows[0]?.count || 0);
      } catch {
        indexed = 0;
      }
    }
    res.json({
      engine: getSearchEngineMode(),
      pgvectorExtension: isPgvectorEnabled(),
      redisFreeFallback: false,
      indexedDocuments: indexed,
      embeddingDimensions: 256,
    });
  });

  app.post('/api/v1/search/reindex', async (req: Request, res: Response) => {
    const role = req.auth?.role || '';
    if (req.auth?.authType !== 'apiKey' && !['Owner', 'Security Officer', 'Procurement Admin'].includes(role)) {
      return sendError(res, 403, 'Insufficient role to reindex semantic search.', 'INSUFFICIENT_ROLE');
    }
    try {
      const state = loadState();
      const tenantId = getCurrentTenantId();
      const agentsIndexed = await syncGlobalAgents(state.agents);
      const counts = await syncTenantEmbeddings(state, tenantId);
      res.json({ ok: true, engine: getSearchEngineMode(), tenantId, agentsIndexed, ...counts });
    } catch (err) {
      console.error('[search] reindex error:', err instanceof Error ? err.message : err);
      sendError(res, 500, 'Unable to rebuild the semantic index.', 'REINDEX_ERROR');
    }
  });
}
