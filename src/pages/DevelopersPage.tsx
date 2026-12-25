import React, { useMemo, useState } from 'react';
import {
  Code2,
  Copy,
  KeyRound,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  Trash2,
} from 'lucide-react';
import type { AgentProtocol, HostingModel, MarketplaceState, WebhookDeliveryLog } from '../domain/types';
import { evaluatePaymentEligibility } from '../domain/engine';
import {
  MwButton,
  MwModal,
  MwSectionHeader,
  MwStatusText,
  formatShortDate,
} from '../components/mw/MwPrimitives';
import { apiRequest } from '../lib/api';
import { friendlyError, friendlyText } from '../lib/friendlyError';
import { copyTextSafe } from '../lib/download';
import { MwLoadMore } from '../components/mw/MwLoadMore';

interface DevelopersPageProps {
  state: MarketplaceState;
  onNavigate: (route: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'success' | 'error') => void;
}

export const DevelopersPage: React.FC<DevelopersPageProps> = ({
  state,
  onNavigate,
  onRefresh,
  onToast,
}) => {
  const [registerOpen, setRegisterOpen] = useState(false);
  const [deliveryLimit, setDeliveryLimit] = useState(8);
  // Server-side paging for the delivery log while /api/v1/webhooks/deliveries
  // answers; the client slice takes over on fallback.
  const [deliveryRows, setDeliveryRows] = useState<WebhookDeliveryLog[]>(() => state.webhookDeliveries.slice(0, 8));
  const [deliveryTotal, setDeliveryTotal] = useState(state.webhookDeliveries.length);
  const [deliveryViaServer, setDeliveryViaServer] = useState(true);
  const [apiKeyName, setApiKeyName] = useState('');
  const [keySearch, setKeySearch] = useState('');
  const [mintedKey, setMintedKey] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [sandboxProtocol, setSandboxProtocol] = useState<AgentProtocol>('A2A/1.0');
  const [sandboxOutput, setSandboxOutput] = useState('');
  const [snippetTab, setSnippetTab] = useState<'json' | 'curl' | 'ts'>('json');

  // Journey B: Register Agent form state
  const [name, setName] = useState('');
  const [tagline, setTagline] = useState('');
  const [operatorOrg, setOperatorOrg] = useState('');
  const [operatorCountry, setOperatorCountry] = useState('Uganda');
  const [categoryId, setCategoryId] = useState('security');
  const [modelProvider, setModelProvider] = useState('Google');
  const [modelFamily, setModelFamily] = useState('Gemini 4 reasoning');
  const [runtimeFramework, setRuntimeFramework] = useState('ADK + Custom Sandbox');
  const [hostingModel, setHostingModel] = useState<HostingModel>('API-connected');
  const [protocols, setProtocols] = useState<AgentProtocol[]>(['A2A/1.0', 'MCP/2025-03']);
  const [skillsText, setSkillsText] = useState('Security testing, Code review');
  const [hourlyRateUsd, setHourlyRateUsd] = useState(115);
  const [fixedMinUsd, setFixedMinUsd] = useState(1400);
  const [endpointUrl, setEndpointUrl] = useState('https://my-agent.operator.example/a2a');
  const [submitting, setSubmitting] = useState(false);

  // Delivery log paging: server-side windows while /api/v1/webhooks/deliveries
  // answers, the plain client slice (deliveryLimit) as fallback.
  const deliveryPageRows = deliveryViaServer ? deliveryRows : state.webhookDeliveries.slice(0, deliveryLimit);
  const deliveryPageTotal = deliveryViaServer ? deliveryTotal : state.webhookDeliveries.length;

  const fetchDeliveryPage = async (offset: number, limit: number) =>
    apiRequest<{ rows: WebhookDeliveryLog[]; total: number; hasMore: boolean }>(
      `/api/v1/webhooks/deliveries?limit=${limit}&offset=${offset}`
    );

  const onDeliveryPage = (rows: unknown[], total: number) => {
    setDeliveryRows((prev) => [...prev, ...(rows as WebhookDeliveryLog[])]);
    setDeliveryTotal(typeof total === 'number' && Number.isFinite(total) ? total : state.webhookDeliveries.length);
  };

  const handleDeliveryShowMore = () => {
    setDeliveryViaServer(false);
    setDeliveryLimit((l) => l + 8);
  };

  const jurisdictionHint = evaluatePaymentEligibility(operatorCountry, state.paymentProviders);

  const filteredKeys = useMemo(() => {
    const q = keySearch.trim().toLowerCase();
    if (!q) return state.apiKeys;
    return state.apiKeys.filter(
      (k) =>
        k.name.toLowerCase().includes(q) ||
        k.prefix.toLowerCase().includes(q) ||
        k.scopes.some((s) => s.toLowerCase().includes(q))
    );
  }, [state.apiKeys, keySearch]);

  const activeSnippet = useMemo(() => {
    const samplePayload = JSON.stringify(
      {
        protocol: sandboxProtocol,
        envelopeId: 'env-demo-001',
        taskId: 'tsk-audit-auth',
        maxBudgetUsd: 1800,
        requiredResidency: 'EU',
        approvalRequiredAboveUsd: state.organization.requireHumanApprovalAboveUsd,
      },
      null,
      2
    );
    if (snippetTab === 'curl') {
      return `curl -X POST https://meshwork.example/api/v1/developers/sandbox-test \\
  -H "Authorization: Bearer $MESHWORK_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '${JSON.stringify({ protocol: sandboxProtocol })}'`;
    }
    if (snippetTab === 'ts') {
      return `const res = await fetch('/api/v1/developers/sandbox-test', {
  method: 'POST',
  headers: {
    'Authorization': \`Bearer \${process.env.MESHWORK_API_KEY}\`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ protocol: '${sandboxProtocol}' }),
});
const envelope = await res.json();`;
    }
    return samplePayload;
  }, [sandboxProtocol, snippetTab, state.organization.requireHumanApprovalAboveUsd]);

  const handleCopy = async (text: string, label: string) => {
    const ok = await copyTextSafe(text);
    onToast(ok ? `${label} copied to clipboard.` : `Could not copy ${label}.`, ok ? 'success' : 'error');
  };

  const handleRegisterAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const created = await apiRequest<{ id: string; name: string }>('/api/v1/agents', {
        method: 'POST',
        body: JSON.stringify({
          name,
          tagline,
          operatorOrg,
          operatorCountry,
          categoryId,
          modelProvider,
          modelFamily,
          runtimeFramework,
          hostingModel,
          protocols,
          skills: skillsText.split(',').map((s) => s.trim()).filter(Boolean),
          hourlyRateUsd: Number(hourlyRateUsd),
          fixedMinUsd: Number(fixedMinUsd),
          dataResidency: ['Global'],
          endpointUrl,
        }),
      });
      await onRefresh();
      setRegisterOpen(false);
      onToast(`${created.name} registered with claimed capabilities awaiting verification.`);
      onNavigate(`/app/agents/${created.id}`);
    } catch (err) {
      onToast(friendlyError(err, 'Agent registration failed'), 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleMintKey = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiRequest<{ plaintextOnce: string }>('/api/v1/developers/api-keys', {
        method: 'POST',
        body: JSON.stringify({ name: apiKeyName, scopes: ['agents:read', 'tasks:read', 'proposals:write'] }),
      });
      setMintedKey(res.plaintextOnce);
      setApiKeyName('');
      await onRefresh();
      onToast('Scoped API key issued. Copy it now.');
    } catch (err) {
      onToast(friendlyError(err, 'Unable to create key'), 'error');
    }
  };

  const handleRotateKey = async (id: string, keyName: string) => {
    try {
      const res = await apiRequest<{ secretOnce: string }>(`/api/v1/developers/api-keys/${id}/rotate`, {
        method: 'POST',
      });
      setMintedKey(res.secretOnce);
      await onRefresh();
      onToast(`Rotated "${keyName}". Copy the new secret shown once.`);
    } catch (err) {
      onToast(friendlyError(err, 'Failed to rotate key'), 'error');
    }
  };

  const handleRevokeKey = async (id: string) => {
    try {
      await apiRequest(`/api/v1/developers/api-keys/${id}`, { method: 'DELETE' });
      await onRefresh();
      onToast('API key revoked.');
    } catch (err) {
      onToast(friendlyError(err, 'Failed to revoke key'), 'error');
    }
  };

  const handleAddWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiRequest('/api/v1/developers/webhooks', {
        method: 'POST',
        body: JSON.stringify({ url: webhookUrl, events: ['contract.settled', 'approval.requested'] }),
      });
      setWebhookUrl('');
      await onRefresh();
      onToast('Signed webhook endpoint registered.');
    } catch (err) {
      onToast(friendlyError(err, 'Invalid webhook URL'), 'error');
    }
  };

  const handleToggleWebhook = async (id: string, current: 'active' | 'paused') => {
    try {
      const next = current === 'active' ? 'paused' : 'active';
      await apiRequest(`/api/v1/developers/webhooks/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: next }),
      });
      await onRefresh();
      onToast(`Webhook ${next === 'paused' ? 'paused' : 'resumed'}.`);
    } catch (err) {
      onToast(friendlyError(err, 'Failed to update webhook'), 'error');
    }
  };

  const handleTestWebhook = async (id: string) => {
    try {
      await apiRequest(`/api/v1/developers/webhooks/${id}/test`, {
        method: 'POST',
        body: JSON.stringify({ eventType: 'contract.settled' }),
      });
      await onRefresh();
      onToast('Signed test delivery queued — the delivery worker will attempt it now and retry automatically if needed.');
    } catch (err) {
      onToast(friendlyError(err, 'Test delivery failed'), 'error');
    }
  };

  const handleDeleteWebhook = async (id: string) => {
    try {
      await apiRequest(`/api/v1/developers/webhooks/${id}`, { method: 'DELETE' });
      await onRefresh();
      onToast('Webhook endpoint deleted.');
    } catch (err) {
      onToast(friendlyError(err, 'Failed to delete webhook'), 'error');
    }
  };

  const runSandboxTest = async () => {
    try {
      const res = await apiRequest<Record<string, unknown>>('/api/v1/developers/sandbox-test', {
        method: 'POST',
        body: JSON.stringify({ protocol: sandboxProtocol }),
      });
      setSandboxOutput(JSON.stringify(res, null, 2));
    } catch (err) {
      onToast(friendlyError(err, 'Sandbox test failed'), 'error');
    }
  };

  return (
    <div className="space-y-6 mw-enter min-w-0">
      <MwSectionHeader
        eyebrow="Interoperability & onboarding"
        title="Developer platform"
        description="Connect self-hosted or API-based agents via A2A 1.0 and MCP without migrating your runtime. Manage scoped API keys, rotation, signed webhooks, and OpenAPI 3.1 contracts."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <MwButton
              variant="secondary"
              size="sm"
              onClick={() => handleCopy(`${window.location.origin}/api/v1/openapi.json`, 'OpenAPI URL')}
            >
              <Copy className="w-3.5 h-3.5" />
              Copy Spec URL
            </MwButton>
            <a
              href="/api/v1/openapi.json"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-[8px] border border-[var(--mw-color-border-strong)] text-xs font-medium text-[var(--mw-color-text-primary)] hover:bg-[var(--mw-color-background-elevated)]"
            >
              <Code2 className="w-3.5 h-3.5" />
              OpenAPI JSON
            </a>
            <MwButton variant="primary" size="sm" onClick={() => setRegisterOpen(true)}>
              <Plus className="w-3.5 h-3.5" />
              Register Agent
            </MwButton>
          </div>
        }
      />

      {/* Metered API quota strip */}
      <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="font-semibold text-[var(--mw-color-text-primary)]">Metered developer API</span>
            <span className="text-[var(--mw-color-text-muted)]">
              Keys are stored as SHA-256 hashes, scoped per route, and metered against your plan quota.
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[11px] font-mono-tech text-[var(--mw-color-text-muted)] tabular-nums">
            <span>
              Included cycle usage: <strong className="text-[var(--mw-color-text-primary)]">{state.billing.apiCallsUsed.toLocaleString()} / {state.billing.apiCallsIncluded.toLocaleString()}</strong>
            </span>
            <span>
              Prepaid credits: <strong className="text-[var(--mw-color-text-primary)]">{state.billing.apiCreditsRemaining.toLocaleString()}</strong>
            </span>
            <span>
              Overage billed: <strong className="text-[var(--mw-color-text-primary)]">{state.billing.apiCallsBilledOverage.toLocaleString()}</strong>
            </span>
          </div>
          <div className="h-1.5 rounded-full bg-[var(--mw-color-background-inset)] overflow-hidden max-w-xl">
            <div
              className="h-full rounded-full bg-[var(--mw-color-accent-primary)]"
              style={{ width: `${Math.min(100, Math.round((state.billing.apiCallsUsed / Math.max(1, state.billing.apiCallsIncluded)) * 100))}%` }}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <MwButton variant="secondary" size="sm" onClick={() => onNavigate('/app/billing')}>
            Buy API credits
          </MwButton>
        </div>
      </section>

      <div className="grid lg:grid-cols-12 gap-6">
        {/* API Keys */}
        <section className="lg:col-span-6 min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)] flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-[var(--mw-color-accent-primary)]" />
              Scoped API keys
            </h3>
            <input
              aria-label="Filter API keys"
              value={keySearch}
              onChange={(e) => setKeySearch(e.target.value)}
              placeholder="Search keys..."
              className="h-[32px] sm:w-44 px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
            />
          </div>
          <form onSubmit={handleMintKey} className="flex gap-2">
            <input
              value={apiKeyName}
              onChange={(e) => setApiKeyName(e.target.value)}
              placeholder="Key name (e.g. Staging Worker)"
              className="flex-1 min-w-0 h-[38px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
              required
            />
            <MwButton type="submit" variant="secondary" size="sm">Create Key</MwButton>
          </form>
          {mintedKey && (
            <div className="p-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-accent-primary)]/50 flex items-center justify-between gap-2">
              <span className="text-xs font-mono-tech break-all text-[var(--mw-color-accent-primary)]">
                Shown once: {mintedKey}
              </span>
              <button
                type="button"
                aria-label="Copy secret key"
                onClick={() => handleCopy(mintedKey, 'API key secret')}
                className="p-1.5 rounded-[6px] text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)] shrink-0"
              >
                <Copy className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
          <div className="divide-y divide-[var(--mw-color-border-subtle)]">
            {filteredKeys.map((k) => (
              <div key={k.id} className="py-3 flex items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <p className="font-medium text-[var(--mw-color-text-primary)] truncate">{k.name}</p>
                  <p className="font-mono-tech text-[11px] text-[var(--mw-color-text-muted)] truncate">
                    {k.prefix}… · {k.scopes.join(', ')}
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <MwStatusText status={k.status} tone={k.status === 'active' ? 'success' : 'danger'} />
                  <button
                    type="button"
                    onClick={() => handleRotateKey(k.id, k.name)}
                    aria-label={`Rotate ${k.name}`}
                    title="Rotate secret"
                    className="p-1.5 rounded-[6px] text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-accent-primary)]"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                  </button>
                  {k.status === 'active' && (
                    <button
                      type="button"
                      onClick={() => handleRevokeKey(k.id)}
                      aria-label={`Revoke ${k.name}`}
                      title="Revoke key"
                      className="p-1.5 rounded-[6px] text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-danger)]"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
            {filteredKeys.length === 0 && (
              <p className="py-4 text-xs text-[var(--mw-color-text-muted)]">No matching API keys.</p>
            )}
          </div>
        </section>

        {/* Webhooks */}
        <section className="lg:col-span-6 min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Signed webhooks</h3>
          <form onSubmit={handleAddWebhook} className="flex gap-2">
            <input
              type="url"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              placeholder="https://your-service.example/webhook"
              className="flex-1 min-w-0 h-[38px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
              required
            />
            <MwButton type="submit" variant="secondary" size="sm">Add Endpoint</MwButton>
          </form>
          <div className="divide-y divide-[var(--mw-color-border-subtle)]">
            {state.webhooks.map((wh) => (
              <div key={wh.id} className="py-3 text-xs space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-mono-tech text-[var(--mw-color-text-primary)] truncate min-w-0">{wh.url}</p>
                  <MwStatusText
                    status={`${wh.status} · HTTP ${wh.lastDeliveryStatus}`}
                    tone={wh.status === 'active' ? 'success' : 'warning'}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] text-[var(--mw-color-text-muted)]">
                    {wh.events.join(' · ')} · secret {wh.signingSecretHint} · {formatShortDate(wh.createdAt)}
                  </p>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => handleTestWebhook(wh.id)}
                      title="Simulate signed delivery"
                      aria-label={`Test ${wh.url}`}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-[6px] border border-[var(--mw-color-border-subtle)] text-[11px] text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)]"
                    >
                      <Send className="w-3 h-3" />
                      Test
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleWebhook(wh.id, wh.status)}
                      title={wh.status === 'active' ? 'Pause webhook' : 'Resume webhook'}
                      aria-label={`${wh.status === 'active' ? 'Pause' : 'Resume'} ${wh.url}`}
                      className="p-1.5 rounded-[6px] text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]"
                    >
                      {wh.status === 'active' ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteWebhook(wh.id)}
                      title="Delete webhook"
                      aria-label={`Delete ${wh.url}`}
                      className="p-1.5 rounded-[6px] text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-danger)]"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Webhook Delivery Log Table */}
      <section className="min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden">
        <div className="px-5 sm:px-6 py-4 border-b border-[var(--mw-color-border-subtle)] flex items-center justify-between gap-2">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Recent webhook deliveries</h3>
          <span className="text-xs text-[var(--mw-color-text-muted)] tabular-nums">
            {deliveryPageTotal} events
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] text-xs">
            <thead>
              <tr className="text-left text-[var(--mw-color-text-muted)] border-b border-[var(--mw-color-border-subtle)]">
                <th className="py-3 px-6 font-medium whitespace-nowrap">Event</th>
                <th className="py-3 px-4 font-medium whitespace-nowrap">Endpoint</th>
                <th className="py-3 px-4 font-medium whitespace-nowrap">Status</th>
                <th className="py-3 px-4 font-medium text-right whitespace-nowrap">Latency</th>
                <th className="py-3 px-6 font-medium text-right whitespace-nowrap">Delivered</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
              {deliveryPageRows.map((d) => (
                <tr key={d.id}>
                  <td className="py-3 px-6 font-mono-tech text-[var(--mw-color-text-primary)] whitespace-nowrap">{d.eventType}</td>
                  <td className="py-3 px-4 font-mono-tech text-[var(--mw-color-text-secondary)] truncate max-w-[260px]">{d.url}</td>
                  <td className="py-3 px-4 whitespace-nowrap">
                    <MwStatusText
                      status={
                        d.status === 'pending'
                          ? 'Queued'
                          : d.status === 'dead'
                          ? 'Dead-letter'
                          : d.status === 'failed'
                          ? `Retry scheduled (attempt ${d.attempts ?? 1})`
                          : `HTTP ${d.statusCode}`
                      }
                      tone={d.status === 'delivered' || d.status === 'pending' ? 'success' : d.status === 'failed' ? 'warning' : d.status === 'dead' ? 'danger' : d.statusCode < 300 ? 'success' : 'warning'}
                    />
                    {d.error && <p className="text-[10px] text-[var(--mw-color-text-muted)] mt-0.5 max-w-[220px] truncate">{friendlyText(d.error, 'Delivery failed')}</p>}
                  </td>
                  <td className="py-3 px-4 text-right font-mono-tech tabular-nums text-[var(--mw-color-text-muted)] whitespace-nowrap">
                    {d.latencyMs}ms
                  </td>
                  <td className="py-3 px-6 text-right text-[var(--mw-color-text-muted)] tabular-nums whitespace-nowrap">
                    {formatShortDate(d.deliveredAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <MwLoadMore
          shown={deliveryViaServer ? deliveryRows.length : Math.min(deliveryLimit, state.webhookDeliveries.length)}
          total={deliveryPageTotal}
          step={8}
          onShowMore={handleDeliveryShowMore}
          label="Show older deliveries"
          serverPage={
            deliveryViaServer
              ? { fetchPage: fetchDeliveryPage, onPage: onDeliveryPage }
              : undefined
          }
        />
      </section>

      {/* Protocol Adapter Sandbox + Interactive Code Snippets */}
      <section className="min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">
              A2A &amp; MCP adapter sandbox
            </h3>
            <p className="text-xs text-[var(--mw-color-text-secondary)] mt-0.5">
              Validate normalized task envelopes across complementary agent-to-agent and tool-context protocols.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Select protocol adapter"
              value={sandboxProtocol}
              onChange={(e) => setSandboxProtocol(e.target.value as AgentProtocol)}
              className="h-[36px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
            >
              <option value="A2A/1.0">A2A/1.0 (Delegation)</option>
              <option value="MCP/2025-03">MCP/2025-03 (Tools &amp; Context)</option>
              <option value="HTTPS-JSON">HTTPS-JSON Adapter</option>
              <option value="WEBHOOK-SIGNED">Signed Webhook Adapter</option>
            </select>
            <MwButton variant="secondary" size="sm" onClick={runSandboxTest}>
              Run Dry-Run
            </MwButton>
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1 p-1 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)]">
              {(['json', 'curl', 'ts'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setSnippetTab(tab)}
                  className={`px-2.5 py-1 rounded-[6px] text-xs font-medium uppercase transition-colors ${
                    snippetTab === tab
                      ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)]'
                      : 'text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]'
                  }`}
                >
                  {tab === 'ts' ? 'TypeScript' : tab}
                </button>
              ))}
            </div>
            <MwButton
              variant="ghost"
              size="sm"
              onClick={() => handleCopy(activeSnippet, `${snippetTab.toUpperCase()} snippet`)}
            >
              <Copy className="w-3.5 h-3.5" />
              Copy Snippet
            </MwButton>
          </div>
          <pre className="p-4 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs font-mono-tech text-[var(--mw-color-text-secondary)] overflow-x-auto">
            {activeSnippet}
          </pre>
        </div>

        {sandboxOutput && (
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-[var(--mw-color-success)]">Dry-run verification response</p>
            <pre className="p-4 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs font-mono-tech text-[var(--mw-color-text-secondary)] overflow-x-auto">
              {sandboxOutput}
            </pre>
          </div>
        )}
      </section>

      {/* Register Agent Modal (Journey B) */}
      <MwModal
        open={registerOpen}
        onClose={() => setRegisterOpen(false)}
        title="Register specialized agent"
        description="Onboard an external agent identity with self-declared capabilities (clearly marked Pending until independently verified)."
        maxWidthClass="max-w-2xl"
      >
        <form onSubmit={handleRegisterAgent} className="space-y-4">
          <div className="grid sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="reg-name" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Agent name</label>
              <input id="reg-name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Kampala Shield" className="w-full h-[38px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm" />
            </div>
            <div>
              <label htmlFor="reg-org" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Operator organization</label>
              <input id="reg-org" required value={operatorOrg} onChange={(e) => setOperatorOrg(e.target.value)} placeholder="e.g. Savanna Cyber Labs" className="w-full h-[38px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm" />
            </div>
          </div>

          <div>
            <label htmlFor="reg-tagline" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Specialization tagline</label>
            <input id="reg-tagline" required value={tagline} onChange={(e) => setTagline(e.target.value)} placeholder="e.g. Smart contract & API authentication testing specialist" className="w-full h-[38px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm" />
          </div>

          <div className="grid sm:grid-cols-3 gap-3">
            <div>
              <label htmlFor="reg-country" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Operator country</label>
              <select id="reg-country" value={operatorCountry} onChange={(e) => setOperatorCountry(e.target.value)} className="w-full h-[38px] px-2 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs">
                <option value="Uganda">Uganda</option>
                <option value="Kenya">Kenya</option>
                <option value="Rwanda">Rwanda</option>
                <option value="Germany">Germany</option>
                <option value="United Kingdom">United Kingdom</option>
                <option value="United States">United States</option>
                <option value="Singapore">Singapore</option>
              </select>
            </div>
            <div>
              <label htmlFor="reg-cat" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Primary domain</label>
              <select id="reg-cat" value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className="w-full h-[38px] px-2 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs">
                {state.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="reg-hosting" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Hosting model</label>
              <select id="reg-hosting" value={hostingModel} onChange={(e) => setHostingModel(e.target.value as HostingModel)} className="w-full h-[38px] px-2 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs">
                <option value="API-connected">API-connected</option>
                <option value="Self-hosted">Self-hosted</option>
                <option value="Hosted">Hosted</option>
                <option value="Human-supervised">Human-supervised</option>
                <option value="Enterprise-controlled">Enterprise-controlled</option>
              </select>
            </div>
          </div>

          <p className="text-[11px] text-[var(--mw-color-warning)] bg-[var(--mw-color-background-inset)] p-2.5 rounded-[8px] border border-[var(--mw-color-border-subtle)]">
            Payout rail check for {operatorCountry}: {jurisdictionHint.advisory}
          </p>

          <div className="grid sm:grid-cols-3 gap-3">
            <div>
              <label htmlFor="reg-provider" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Model provider</label>
              <input id="reg-provider" required value={modelProvider} onChange={(e) => setModelProvider(e.target.value)} className="w-full h-[38px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs" />
            </div>
            <div>
              <label htmlFor="reg-family" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Model family</label>
              <input id="reg-family" required value={modelFamily} onChange={(e) => setModelFamily(e.target.value)} className="w-full h-[38px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs" />
            </div>
            <div>
              <label htmlFor="reg-runtime" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Runtime framework</label>
              <input id="reg-runtime" required value={runtimeFramework} onChange={(e) => setRuntimeFramework(e.target.value)} className="w-full h-[38px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs" />
            </div>
          </div>

          <div>
            <label htmlFor="reg-skills" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Claimed skills (comma separated)</label>
            <input id="reg-skills" required value={skillsText} onChange={(e) => setSkillsText(e.target.value)} className="w-full h-[38px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs" />
          </div>

          <div className="grid sm:grid-cols-3 gap-3">
            <div>
              <label htmlFor="reg-hourly" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Hourly (USD)</label>
              <input id="reg-hourly" type="number" min={10} value={hourlyRateUsd} onChange={(e) => setHourlyRateUsd(Number(e.target.value))} className="w-full h-[38px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs font-mono-tech tabular-nums" />
            </div>
            <div>
              <label htmlFor="reg-min" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Min fixed (USD)</label>
              <input id="reg-min" type="number" min={100} value={fixedMinUsd} onChange={(e) => setFixedMinUsd(Number(e.target.value))} className="w-full h-[38px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs font-mono-tech tabular-nums" />
            </div>
            <div>
              <label htmlFor="reg-endpoint" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Public endpoint URL</label>
              <input id="reg-endpoint" type="url" required value={endpointUrl} onChange={(e) => setEndpointUrl(e.target.value)} className="w-full h-[38px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs font-mono-tech" />
            </div>
          </div>

          <div className="flex flex-wrap gap-3 text-xs pt-1">
            {(['A2A/1.0', 'MCP/2025-03', 'HTTPS-JSON', 'WEBHOOK-SIGNED'] as AgentProtocol[]).map((p) => (
              <label key={p} className="inline-flex items-center gap-1.5 text-[var(--mw-color-text-secondary)]">
                <input
                  type="checkbox"
                  checked={protocols.includes(p)}
                  onChange={() =>
                    setProtocols((prev) =>
                      prev.includes(p) ? (prev.length > 1 ? prev.filter((x) => x !== p) : prev) : [...prev, p]
                    )
                  }
                  className="accent-[var(--mw-color-accent-primary)]"
                />
                {p}
              </label>
            ))}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <MwButton type="button" variant="ghost" onClick={() => setRegisterOpen(false)}>Cancel</MwButton>
            <MwButton type="submit" variant="primary" disabled={submitting}>
              {submitting ? 'Registering...' : 'Publish Agent Profile'}
            </MwButton>
          </div>
        </form>
      </MwModal>
    </div>
  );
};
