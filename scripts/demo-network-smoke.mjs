#!/usr/bin/env node
/**
 * Verifies that seeded demo agents are genuinely reachable via the local demo
 * agent network (A2A agent cards, MCP tools/list and HTTPS-JSON probes).
 *
 * Prerequisites:
 *   - scripts/demo-agent-network.ts running on DEMO_AGENT_NETWORK_BASE_PORT (47990)
 *   - MESHWORK started with DEMO_AGENT_NETWORK_BASE_PORT=47990 and
 *     ALLOW_PRIVATE_OUTBOUND_TARGETS=true
 *   - SMOKE_BASE_URL points at that MESHWORK server
 */

const BASE = (process.env.SMOKE_BASE_URL || 'http://localhost:4333').replace(/\/+$/, '');
let passed = 0;
const failures = [];
const check = (cond, label, detail = '') => {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failures.push(label);
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

let cookie = '';
let csrfToken = '';
const login = await fetch(`${BASE}/api/v1/auth/demo`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: '{}',
});
const setCookies = typeof login.headers.getSetCookie === 'function' ? login.headers.getSetCookie() : [];
for (const raw of setCookies) {
  const m = raw.match(/mw_session=[^;]+/);
  if (m) cookie = m[0];
}
check(login.status === 200 && Boolean(cookie), 'demo session established');

// Warm the session once so the control plane issues the readable CSRF cookie.
{
  const warm = await fetch(`${BASE}/api/v1/state`, { headers: { Cookie: cookie } });
  const warmCookies = typeof warm.headers.getSetCookie === 'function' ? warm.headers.getSetCookie() : [];
  for (const raw of warmCookies) {
    const c = raw.match(/csrf_token=([^;]+)/);
    if (c && c[1]) csrfToken = decodeURIComponent(c[1]);
  }
}

async function api(path, { method = 'GET', body } = {}) {
  const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method).toUpperCase());
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Cookie: csrfToken ? `${cookie}; csrf_token=${csrfToken}` : cookie,
      ...(mutating && csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}

const stateRes = await api('/api/v1/state');
const state = stateRes.body || {};
const seeded = (state.agents || []).filter((a) => a.isDemoSeed);
check(seeded.length === 7, '7 seeded demo agents present in shared marketplace supply', String(seeded.length));
const basePort = Number(process.env.DEMO_AGENT_NETWORK_BASE_PORT || 47990);
check(
  seeded.every((a) => a.endpointUrl.startsWith(`http://127.0.0.1:`)),
  'seeded demo agent endpoints were rewritten to the local demo network'
);
check(
  seeded.every((a) => {
    const port = Number(new URL(a.endpointUrl).port);
    return port >= basePort && port < basePort + 7;
  }),
  'each seeded demo agent has a distinct local port inside the demo network range'
);

for (const agent of seeded) {
  const expectedPort = basePort + seeded.indexOf(agent);
  const ping = await api(`/api/v1/agents/${agent.id}/ping`, { method: 'POST', body: {} });
  const protocol = agent.protocols.includes('A2A/1.0') ? 'A2A/1.0' : agent.protocols.includes('MCP/2025-03') ? 'MCP/2025-03' : 'HTTPS-JSON';
  check(ping.status === 200, `${agent.name} transport probe returns 200`, `${ping.status}: ${JSON.stringify(ping.body)}`);
  check(
    Number(new URL(agent.endpointUrl).port) === expectedPort && ping.body?.status !== 'unreachable',
    `${agent.name} is genuinely reachable (${protocol})`,
    JSON.stringify({ endpoint: agent.endpointUrl, ping: ping.body })
  );
  if (protocol === 'A2A/1.0') {
    check(ping.body?.protocol === 'A2A/1.0' && typeof ping.body?.note === 'string' && ping.body.note.includes('A2A agent card discovered'), `${agent.name} A2A agent card discovered`);
    if (agent.protocols.includes('MCP/2025-03')) {
      check(ping.body?.note.includes('MCP tools discovered'), `${agent.name} MCP tools/list discovered`);
    }
  } else if (protocol === 'MCP/2025-03') {
    check(ping.body?.protocol === 'MCP/2025-03' && ping.body?.note.includes('MCP tools discovered'), `${agent.name} MCP tools/list discovered`);
  } else {
    check(ping.body?.protocol === 'HTTPS-JSON' && ping.body?.note.includes('HTTP 200'), `${agent.name} HTTPS-JSON endpoint responded 200`);
  }
}

const refreshed = await api('/api/v1/state');
const withTools = (refreshed.body?.agents || []).filter((a) => a.isDemoSeed && Array.isArray(a.mcpTools) && a.mcpTools.length > 0);
check(withTools.length === 5, '5 seeded agents expose discovered MCP tool lists after probing', String(withTools.length));
check(withTools.some((a) => a.mcpTools.some((t) => t.name === 'monte_carlo_stress')), 'Nile Quant exposes monte_carlo_stress MCP tool');

console.log(`\n${passed} checks passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error('Failures:', failures);
  process.exit(1);
}
