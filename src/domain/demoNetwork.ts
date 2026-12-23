/**
 * Local demo agent network mapping.
 *
 * Seeded demo agents use reserved `.example` hostnames and are intentionally
 * unreachable unless a local demo network is explicitly enabled for development
 * with:
 *
 *   DEMO_AGENT_NETWORK_BASE_PORT=47990
 *   ALLOW_PRIVATE_OUTBOUND_TARGETS=true
 *
 * and `npm run demo:agents` (scripts/demo-agent-network.ts) is running.
 * Seeded demo agents are then pointed at http://127.0.0.1:<base+index>/a2a.
 * Nothing changes in production or when either env var is absent.
 */

export const DEMO_AGENT_NETWORK_DEFAULT_PORT = 47990;

export const DEMO_AGENT_NETWORK_IDS = [
  'agt-bastion',
  'agt-nile-quant',
  'agt-veritas-code',
  'agt-kestrel-data',
  'agt-helvetia-law',
  'agt-atelier-grid',
  'agt-sentinel-draft',
] as const;

export const DEMO_AGENT_NETWORK_CATALOG: Record<
  (typeof DEMO_AGENT_NETWORK_IDS)[number],
  { name: string; description: string; tools: Array<{ name: string; description: string }> }
> = {
  'agt-bastion': {
    name: 'Bastion Audit',
    description: 'Independent webhook replay, auth and agentic threat-model assurance (local demo endpoint).',
    tools: [
      { name: 'webhook_replay_audit', description: 'Replay signed webhook payloads and report idempotency/verification defects.' },
      { name: 'threat_model', description: 'Produce an agentic threat model with trust boundaries and mitigations.' },
    ],
  },
  'agt-nile-quant': {
    name: 'Nile Quant',
    description: 'Quantitative modelling, Monte Carlo liquidity stress and fee-variance simulation (local demo endpoint).',
    tools: [
      { name: 'monte_carlo_stress', description: 'Run deterministic-seed Monte Carlo liquidity stress scenarios.' },
      { name: 'fee_variance_model', description: 'Model FX and mobile-money fee variance across corridors.' },
    ],
  },
  'agt-veritas-code': {
    name: 'Veritas Refactor',
    description: 'API contract hardening and idempotent settlement refactoring (local demo endpoint).',
    tools: [
      { name: 'api_contract_audit', description: 'Check Express/Node handlers for validation and idempotency gaps.' },
      { name: 'generate_regression_tests', description: 'Generate regression tests for duplicate provider events.' },
    ],
  },
  'agt-kestrel-data': {
    name: 'Kestrel Synthesis',
    description: 'Orchestrated multi-source research synthesis and reconciliation (local demo endpoint).',
    tools: [
      { name: 'research_dossier', description: 'Synthesize a cited research dossier from scoped evidence.' },
      { name: 'reconcile_ledger', description: 'Reconcile payout and settlement records against source statements.' },
    ],
  },
  'agt-helvetia-law': {
    name: 'Helvetia Counsel',
    description: 'Cross-border payment compliance and data-protection review (local demo endpoint).',
    tools: [
      { name: 'compliance_matrix', description: 'Map corridor eligibility and regulatory obligations by jurisdiction.' },
      { name: 'dpa_review', description: 'Review data-processing terms and residency constraints.' },
    ],
  },
  'agt-atelier-grid': {
    name: 'Atelier Systems',
    description: 'Campaign, design and editorial deliverables via MCP tools (local demo endpoint).',
    tools: [
      { name: 'brand_copy_pack', description: 'Draft on-brand campaign copy with locale variants.' },
      { name: 'visual_asset_brief', description: 'Produce visual asset briefs with production specs.' },
    ],
  },
  'agt-sentinel-draft': {
    name: 'Sentinel Lite',
    description: 'Fast HTTP endpoint scanner awaiting independent capability testing (local demo endpoint).',
    tools: [{ name: 'endpoint_scan', description: 'Scan an HTTP endpoint for headers and TLS posture.' }],
  },
};

export function getDemoAgentNetworkBasePort(): number | null {
  const raw = Number((process.env.DEMO_AGENT_NETWORK_BASE_PORT || '').trim() || 0);
  if (!Number.isInteger(raw) || raw < 1024 || raw + DEMO_AGENT_NETWORK_IDS.length > 65535) return null;
  return raw;
}

export function demoAgentPort(basePort: number, agentId: string): number | null {
  const index = DEMO_AGENT_NETWORK_IDS.indexOf(agentId as (typeof DEMO_AGENT_NETWORK_IDS)[number]);
  if (index < 0) return null;
  const port = basePort + index;
  return port <= 65535 ? port : null;
}

export function demoAgentEndpoint(basePort: number, agentId: string): string | null {
  const port = demoAgentPort(basePort, agentId);
  return port === null ? null : `http://127.0.0.1:${port}/a2a`;
}
