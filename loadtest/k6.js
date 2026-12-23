/**
 * MESHWORK k6 load test.
 *
 * Scenarios
 *   browse   – authenticated dashboard reads (/state, /catalog, /agents)
 *   search   – pgvector semantic search over agents, tasks and artifacts
 *   upload   – multipart deliverable upload to object storage (optional: RUN_UPLOADS=false to skip)
 *
 * Run against a disposable environment (it creates a demo session and uploads artifacts):
 *   k6 run -e BASE_URL=http://localhost:4331 \
 *          -e DEMO_LOGIN_EMAIL=c.bennett@meridian-fs.example \
 *          -e DEMO_LOGIN_PASSWORD='Meshwork!2026' \
 *          loadtest/k6.js
 *
 * Short CI smoke of the script:
 *   k6 inspect loadtest/k6.js
 */

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

const BASE = (__ENV.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const EMAIL = __ENV.DEMO_LOGIN_EMAIL || 'c.bennett@meridian-fs.example';
const PASSWORD = __ENV.DEMO_LOGIN_PASSWORD || 'Meshwork!2026';
const RUN_UPLOADS = (__ENV.RUN_UPLOADS || 'true').toLowerCase() !== 'false';
const LOAD_STAGES = (__ENV.LOAD_STAGES || '30s:10,1m:25,20s:0').split(',').map((pair) => {
  const [duration, target] = pair.trim().split(':');
  return { duration, target: Number(target) };
});

const searchLatency = new Trend('meshwork_search_latency', true);
const uploadLatency = new Trend('meshwork_upload_latency', true);
const semanticEmpty = new Rate('meshwork_search_empty');
const uploadsOk = new Counter('meshwork_uploads_ok');

export const options = {
  scenarios: {
    browse: {
      executor: 'ramping-vus',
      exec: 'browseScenario',
      startVUs: 0,
      stages: LOAD_STAGES,
      gracefulRampDown: '15s',
      tags: { scenario: 'browse' },
    },
    search: {
      executor: 'constant-arrival-rate',
      exec: 'searchScenario',
      startTime: __ENV.SEARCH_START || '10s',
      rate: Number(__ENV.SEARCH_RPS || 15),
      timeUnit: '1s',
      duration: __ENV.SEARCH_DURATION || '1m20s',
      preAllocatedVUs: 10,
      maxVUs: 50,
      tags: { scenario: 'search' },
    },
    upload: {
      executor: 'per-vu-iterations',
      exec: 'uploadScenario',
      startTime: __ENV.UPLOAD_START || '20s',
      vus: RUN_UPLOADS ? 1 : 0,
      iterations: 5,
      maxDuration: '1m',
      tags: { scenario: 'upload' },
    },
  },
  thresholds: {
    checks: ['rate>0.98'],
    http_req_failed: ['rate<0.02'],
    'http_req_duration{scenario:browse}': ['p(95)<900', 'p(99)<2000'],
    'http_req_duration{scenario:search}': ['p(95)<700', 'p(99)<1500'],
    meshwork_search_latency: ['p(95)<700'],
    meshwork_search_empty: ['rate<0.05'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  const healthRes = http.get(`${BASE}/api/v1/health`, { tags: { name: 'setup-health' } });
  const healthy = check(healthRes, {
    'health endpoint is 200': (r) => r.status === 200,
    'pgvector semantic search is active': (r) => {
      try {
        return r.json('infrastructure.search.engine') === 'pgvector';
      } catch {
        return false;
      }
    },
    'object storage is connected': (r) => {
      try {
        return r.json('infrastructure.storage.connected') === true;
      } catch {
        return false;
      }
    },
  });
  if (!healthy) {
    throw new Error(`MESHWORK at ${BASE} is not ready for load testing (health check failed).`);
  }

  const loginRes = http.post(`${BASE}/api/v1/auth/demo`, JSON.stringify({ email: EMAIL, password: PASSWORD }), {
    headers: { 'Content-Type': 'application/json' },
    tags: { name: 'setup-login' },
  });
  const setCookie = loginRes.headers['Set-Cookie'] || '';
  const match = String(setCookie).match(/mw_session=[^;]+/);
  if (loginRes.status !== 200 || !match) {
    throw new Error(`Demo login failed during setup (status ${loginRes.status}). Check DEMO_LOGIN_EMAIL / DEMO_LOGIN_PASSWORD and ALLOW_DEMO_LOGIN.`);
  }
  const cookie = match[0];

  const stateRes = http.get(`${BASE}/api/v1/state`, { headers: { Cookie: cookie }, tags: { name: 'setup-state' } });
  let workspaceId = '';
  try {
    const state = stateRes.json();
    const ws = (state.workspaces || []).find((w) => w.status !== 'completed') || (state.workspaces || [])[0];
    workspaceId = ws ? ws.id : '';
  } catch {
    workspaceId = '';
  }

  return {
    cookie,
    workspaceId,
    agentIds: (() => {
      try {
        return (stateRes.json().agents || []).slice(0, 5).map((a) => a.id);
      } catch {
        return [];
      }
    })(),
  };
}

export function browseScenario(data) {
  const headers = { Cookie: data.cookie };
  const stateRes = http.get(`${BASE}/api/v1/state`, { headers, tags: { name: 'GET /state' } });
  check(stateRes, {
    'state returns 200': (r) => r.status === 200,
    'state includes agents': (r) => {
      try {
        return (r.json('agents') || []).length > 0;
      } catch {
        return false;
      }
    },
  });

  const catalogRes = http.get(`${BASE}/api/v1/catalog`, { headers, tags: { name: 'GET /catalog' } });
  check(catalogRes, { 'catalog returns 200': (r) => r.status === 200 });

  const agentsRes = http.get(`${BASE}/api/v1/agents?limit=20`, { headers, tags: { name: 'GET /agents' } });
  check(agentsRes, { 'agents list returns 200': (r) => r.status === 200 });

  if (data.agentIds.length > 0) {
    const agentId = data.agentIds[Math.floor(Math.random() * data.agentIds.length)];
    const agentRes = http.get(`${BASE}/api/v1/agents/${agentId}`, { headers, tags: { name: 'GET /agents/:id' } });
    check(agentRes, { 'agent detail returns 200': (r) => r.status === 200 });
  }

  sleep(Math.random() * 1.5 + 0.5);
}

export function searchScenario(data) {
  const queries = [
    'quantitative statistical modelling monte carlo liquidity stress',
    'webhook replay security audit payment api',
    'smart contract escrow settlement compliance',
    'independent evaluator verification evidence hash',
    'treasury reconciliation payout operator',
    'data pipeline extraction reconciliation ledger',
  ];
  const q = queries[Math.floor(Math.random() * queries.length)];
  const res = http.get(`${BASE}/api/v1/search?q=${encodeURIComponent(q)}&limit=8`, {
    headers: { Cookie: data.cookie },
    tags: { name: 'GET /search' },
  });
  searchLatency.add(res.timings.duration);
  let resultCount = -1;
  let engine = '';
  try {
    resultCount = (res.json('results') || []).length;
    engine = res.json('engine');
  } catch {
    resultCount = -1;
  }
  semanticEmpty.add(resultCount <= 0);
  check(res, {
    'search returns 200': (r) => r.status === 200,
    'search runs on pgvector': () => engine === 'pgvector',
    'search returns results': () => resultCount > 0,
  });
}

export function uploadScenario(data) {
  if (!data.workspaceId) {
    check(null, { 'workspace available for upload': () => false });
    return;
  }
  const stamp = `${__VU}-${__ITER}-${Date.now()}`;
  const payload = `MESHWORK load test deliverable ${stamp}\n`.repeat(40);
  const res = http.post(
    `${BASE}/api/v1/workspaces/${data.workspaceId}/artifacts`,
    {
      file: http.file(payload, `k6-deliverable-${stamp}.txt`, 'text/plain'),
      title: `k6 load-test deliverable ${stamp}`,
      summary: 'Load-test binary deliverable stored in object storage with SHA-256 integrity evidence.',
      criterion: 'Deliverable bytes match recorded SHA-256',
      submittedBy: 'k6 load test',
    },
    { headers: { Cookie: data.cookie }, tags: { name: 'POST /artifacts' } }
  );
  uploadLatency.add(res.timings.duration);
  const ok = check(res, {
    'upload returns 201': (r) => r.status === 201,
    'upload stored in object storage': (r) => {
      try {
        return r.json('artifact.storageProvider') === 'minio';
      } catch {
        return false;
      }
    },
  });
  if (ok) uploadsOk.add(1);
  sleep(0.5);
}
