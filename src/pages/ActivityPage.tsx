import React, { useMemo, useState } from 'react';
import { Bell, CheckCheck, Download, Eye, Mail, RefreshCw, Send, Trash2 } from 'lucide-react';
import type { EmailOutboxItem, MarketplaceState, NotificationPrefs } from '../domain/types';
import { apiRequest } from '../lib/api';
import { friendlyError, friendlyText } from '../lib/friendlyError';
import { downloadExportFile } from '../lib/download';
import {
  MwButton,
  MwModal,
  MwSectionHeader,
  MwStatusText,
  MwSurface,
  formatShortDate,
} from '../components/mw/MwPrimitives';

interface ActivityPageProps {
  state: MarketplaceState;
  onNavigate: (route: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'success' | 'error') => void;
}

export const ActivityPage: React.FC<ActivityPageProps> = ({
  state,
  onNavigate,
  onRefresh,
  onToast,
}) => {
  const [tab, setTab] = useState<'audit' | 'notifications' | 'webhooks' | 'emails'>(() => {
    const requested = new URLSearchParams(window.location.search).get('tab');
    return requested === 'emails' || requested === 'notifications' || requested === 'webhooks' ? requested : 'audit';
  });
  const [outcomeFilter, setOutcomeFilter] = useState<'all' | 'allowed' | 'denied' | 'flagged'>('all');
  const [query, setQuery] = useState('');
  const [emailFilter, setEmailFilter] = useState<'all' | 'sent' | 'simulated' | 'failed' | 'skipped'>('all');
  const [emailQuery, setEmailQuery] = useState('');
  const [previewEmail, setPreviewEmail] = useState<EmailOutboxItem | null>(null);
  const [testEmailTo, setTestEmailTo] = useState(
    state.organization.billingEmail || state.organization.members[0]?.email || ''
  );
  const [sendingTest, setSendingTest] = useState(false);
  const [retryingEmailId, setRetryingEmailId] = useState<string | null>(null);

  const emailCounts = useMemo(() => {
    const counts = { sent: 0, simulated: 0, failed: 0, skipped: 0 };
    for (const m of state.emailOutbox) counts[m.status] += 1;
    return counts;
  }, [state.emailOutbox]);

  const filteredEmails = useMemo(() => {
    const q = emailQuery.trim().toLowerCase();
    return state.emailOutbox.filter((m) => {
      if (emailFilter !== 'all' && m.status !== emailFilter) return false;
      if (q) {
        const hay = `${m.subject} ${m.eventType} ${m.to.join(' ')} ${m.category} ${m.resourceId || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [state.emailOutbox, emailFilter, emailQuery]);

  const sendTestEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testEmailTo.trim()) return;
    setSendingTest(true);
    try {
      const res = await apiRequest<{ status: string; to: string[] }>('/api/v1/emails/test', {
        method: 'POST',
        body: JSON.stringify({ to: testEmailTo.trim() }),
      });
      await onRefresh();
      onToast(
        res.status === 'sent'
          ? 'Test email accepted for delivery.'
          : 'Test email saved to the sandbox outbox (no external delivery).'
      );
    } catch (err) {
      onToast(friendlyError(err, 'Unable to send test email'), 'error');
    } finally {
      setSendingTest(false);
    }
  };

  const retryEmail = async (id: string) => {
    setRetryingEmailId(id);
    try {
      const res = await apiRequest<EmailOutboxItem>(`/api/v1/emails/${id}/retry`, { method: 'POST' });
      await onRefresh();
      onToast(
        res.status === 'sent'
          ? 'Email accepted for delivery.'
          : res.status === 'simulated'
          ? 'Email remains in the sandbox outbox (no external delivery).'
          : `Email could not be sent${res.error ? ` — ${friendlyText(res.error, 'delivery failed')}` : ''}`,
        res.status === 'failed' ? 'error' : 'success'
      );
    } catch (err) {
      onToast(friendlyError(err, 'Retry failed'), 'error');
    } finally {
      setRetryingEmailId(null);
    }
  };

  const filteredAudit = useMemo(() => {
    const q = query.trim().toLowerCase();
    return state.auditLog.filter((e) => {
      if (outcomeFilter !== 'all' && e.outcome !== outcomeFilter) return false;
      if (q) {
        return `${e.actor} ${e.action} ${e.resource} ${e.detail}`.toLowerCase().includes(q);
      }
      return true;
    });
  }, [state.auditLog, outcomeFilter, query]);

  const togglePref = async (key: keyof NotificationPrefs) => {
    try {
      await apiRequest('/api/v1/organization/notifications-prefs', {
        method: 'PATCH',
        body: JSON.stringify({ [key]: !state.notificationPrefs[key] }),
      });
      await onRefresh();
    } catch (err) {
      onToast(friendlyError(err, 'Unable to save preference'), 'error');
    }
  };

  const markRead = async (id: string) => {
    await apiRequest(`/api/v1/notifications/${id}/read`, { method: 'PATCH' });
    await onRefresh();
  };

  const clearRead = async () => {
    await apiRequest('/api/v1/notifications/clear', { method: 'DELETE' });
    await onRefresh();
    onToast('Cleared read notifications.');
  };

  const exportAudit = async (format: 'csv' | 'json') => {
    try {
      await downloadExportFile('audit', format);
      onToast(`Downloaded audit log (${format.toUpperCase()}).`);
    } catch (err) {
      onToast(friendlyError(err, 'Export failed'), 'error');
    }
  };

  return (
    <div className="space-y-8 mw-enter">
      <MwSectionHeader
        eyebrow="Governance & telemetry"
        title="Activity, Audit & Alerts"
        description="Inspect immutable security audit events, webhook delivery logs, and notification preferences across your exchange workspace."
        action={
          <div className="flex flex-wrap gap-2">
            <MwButton variant="secondary" size="sm" onClick={() => exportAudit('csv')}>
              <Download className="w-3.5 h-3.5" /> Audit CSV
            </MwButton>
            <MwButton variant="secondary" size="sm" onClick={() => exportAudit('json')}>
              <Download className="w-3.5 h-3.5" /> Audit JSON
            </MwButton>
          </div>
        }
      />

      {/* Tabs */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="inline-flex items-center gap-1 p-1 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] self-start">
          {[
            { id: 'audit', label: `Audit Log (${state.auditLog.length})` },
            { id: 'notifications', label: `Notifications (${state.notifications.length})` },
            { id: 'emails', label: `Email Outbox (${state.emailOutbox.length})` },
            { id: 'webhooks', label: `Webhook Deliveries (${state.webhookDeliveries.length})` },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id as typeof tab)}
              className={`px-3 py-1.5 rounded-[7px] text-xs font-medium whitespace-nowrap transition-colors ${
                tab === t.id
                  ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)]'
                  : 'text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {tab === 'audit' && (
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={outcomeFilter}
              onChange={(e) => setOutcomeFilter(e.target.value as typeof outcomeFilter)}
              aria-label="Filter audit outcomes"
              className="h-[36px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] text-xs text-[var(--mw-color-text-primary)]"
            >
              <option value="all">All outcomes</option>
              <option value="allowed">Allowed</option>
              <option value="denied">Denied</option>
              <option value="flagged">Flagged</option>
            </select>
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search actor, action, resource..."
              className="h-[36px] w-full sm:w-[220px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] text-xs text-[var(--mw-color-text-primary)] placeholder:text-[var(--mw-color-text-muted)]"
            />
          </div>
        )}
      </div>

      {tab === 'audit' && (
        <MwSurface className="p-0 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[700px] text-left text-xs">
              <thead className="border-b border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-muted)]">
                <tr>
                  <th className="py-3 px-4 font-medium">Timestamp</th>
                  <th className="py-3 px-4 font-medium">Actor</th>
                  <th className="py-3 px-4 font-medium">Action</th>
                  <th className="py-3 px-4 font-medium">Resource</th>
                  <th className="py-3 px-4 font-medium">Outcome</th>
                  <th className="py-3 px-4 font-medium">Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
                {filteredAudit.map((ev) => (
                  <tr key={ev.id} className="hover:bg-[var(--mw-color-background-elevated)]/30">
                    <td className="py-3 px-4 whitespace-nowrap font-mono-tech text-[var(--mw-color-text-muted)] tabular-nums">
                      {formatShortDate(ev.timestamp)}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap text-[var(--mw-color-text-primary)] font-medium">{ev.actor}</td>
                    <td className="py-3 px-4 whitespace-nowrap font-mono-tech text-[var(--mw-color-text-secondary)]">{ev.action}</td>
                    <td className="py-3 px-4 whitespace-nowrap font-mono-tech text-[var(--mw-color-text-muted)]">{ev.resource}</td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      <MwStatusText
                        tone={ev.outcome === 'allowed' ? 'success' : ev.outcome === 'denied' ? 'danger' : 'warning'}
                        status={ev.outcome}
                      />
                    </td>
                    <td className="py-3 px-4 text-[var(--mw-color-text-secondary)]">{ev.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </MwSurface>
      )}

      {tab === 'notifications' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <div className="lg:col-span-8 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs text-[var(--mw-color-text-muted)]">
                {state.notifications.filter((n) => !n.read).length} unread alerts
              </span>
              <div className="flex gap-2">
                <MwButton
                  variant="secondary"
                  size="sm"
                  onClick={async () => {
                    await apiRequest('/api/v1/notifications/read-all', { method: 'PATCH' });
                    await onRefresh();
                  }}
                >
                  <CheckCheck className="w-3.5 h-3.5" /> Mark all read
                </MwButton>
                <MwButton variant="secondary" size="sm" onClick={clearRead}>
                  <Trash2 className="w-3.5 h-3.5" /> Clear read
                </MwButton>
              </div>
            </div>

            <MwSurface className="p-0 divide-y divide-[var(--mw-color-border-subtle)]">
              {state.notifications.map((n) => (
                <div key={n.id} className="p-4 flex items-start justify-between gap-4">
                  <div className="min-w-0 space-y-1">
                    <button
                      type="button"
                      onClick={() => onNavigate(n.targetRoute)}
                      className={`text-sm font-medium text-left hover:underline ${
                        n.read ? 'text-[var(--mw-color-text-secondary)]' : 'text-[var(--mw-color-text-primary)]'
                      }`}
                    >
                      {n.title}
                    </button>
                    <p className="text-xs text-[var(--mw-color-text-muted)]">{n.body}</p>
                    <p className="text-[11px] text-[var(--mw-color-text-muted)]">
                      {n.category} · {formatShortDate(n.timestamp)}
                    </p>
                  </div>
                  {!n.read && (
                    <button
                      type="button"
                      onClick={() => markRead(n.id)}
                      className="text-xs text-[var(--mw-color-accent-primary)] hover:underline whitespace-nowrap shrink-0"
                    >
                      Mark read
                    </button>
                  )}
                </div>
              ))}
            </MwSurface>
          </div>

          <MwSurface className="lg:col-span-4 p-5 space-y-4">
            <div className="flex items-center gap-2">
              <Bell className="w-4 h-4 text-[var(--mw-color-text-muted)]" />
              <h2 className="text-sm font-semibold">Alert preferences</h2>
            </div>
            <div className="divide-y divide-[var(--mw-color-border-subtle)]">
              {(['approval', 'proposal', 'verification', 'payment', 'security'] as const).map((cat) => (
                <label key={cat} className="py-3 flex items-center justify-between gap-3 cursor-pointer text-xs">
                  <span className="capitalize text-[var(--mw-color-text-primary)]">{cat} alerts</span>
                  <input
                    type="checkbox"
                    checked={Boolean(state.notificationPrefs[cat])}
                    onChange={() => togglePref(cat)}
                    className="w-4 h-4 accent-[var(--mw-color-accent-primary)]"
                  />
                </label>
              ))}
            </div>
          </MwSurface>
        </div>
      )}

      {tab === 'emails' && (
        <div className="space-y-4">
          <div className="grid lg:grid-cols-12 gap-4 items-start">
            <MwSurface className="lg:col-span-8 p-4 sm:p-5 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Mail className="w-4 h-4 text-[var(--mw-color-accent-primary)]" />
                  <h3 className="text-sm font-semibold text-[var(--mw-color-text-primary)]">
                    Transactional email outbox
                  </h3>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono-tech text-[var(--mw-color-text-muted)]">
                  <span><strong className="text-[var(--mw-color-success)]">{emailCounts.sent}</strong> sent</span>
                  <span><strong className="text-[var(--mw-color-warning)]">{emailCounts.simulated}</strong> simulated</span>
                  <span><strong className="text-[var(--mw-color-danger)]">{emailCounts.failed}</strong> failed</span>
                  <span><strong>{emailCounts.skipped}</strong> skipped</span>
                </div>
              </div>
              <p className="text-xs text-[var(--mw-color-text-secondary)] leading-relaxed">
                Every auditable platform event renders a themed MESHWORK email. When email delivery is active, messages are sent immediately; in sandbox mode they are kept here and marked <strong>simulated</strong> — never reported as delivered.
              </p>
            </MwSurface>
            <MwSurface className="lg:col-span-4 p-4 sm:p-5 space-y-3">
              <form onSubmit={sendTestEmail} className="space-y-2">
                <label className="text-xs font-medium text-[var(--mw-color-text-primary)]" htmlFor="test-email-recipient">
                  Send themed test email
                </label>
                <div className="flex gap-2">
                  <input
                    id="test-email-recipient"
                    type="email"
                    value={testEmailTo}
                    onChange={(e) => setTestEmailTo(e.target.value)}
                    placeholder="name@company.com"
                    required
                    className="flex-1 min-w-0 h-[34px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
                  />
                  <MwButton type="submit" variant="secondary" size="sm" disabled={sendingTest}>
                    <Send className="w-3.5 h-3.5" /> {sendingTest ? 'Sending…' : 'Send'}
                  </MwButton>
                </div>
                <p className="text-[11px] text-[var(--mw-color-text-muted)]">
                  Delivery status is shown for every message. Failed and skipped emails can be retried from the list.
                </p>
              </form>
            </MwSurface>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <p className="text-xs text-[var(--mw-color-text-muted)]">
              Showing {filteredEmails.length} of {state.emailOutbox.length} outbox records
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Filter email delivery status"
                value={emailFilter}
                onChange={(e) => setEmailFilter(e.target.value as typeof emailFilter)}
                className="h-[36px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] text-xs text-[var(--mw-color-text-primary)]"
              >
                <option value="all">All statuses</option>
                <option value="sent">Sent</option>
                <option value="simulated">Simulated</option>
                <option value="failed">Failed</option>
                <option value="skipped">Skipped</option>
              </select>
              <input
                type="text"
                value={emailQuery}
                onChange={(e) => setEmailQuery(e.target.value)}
                placeholder="Search subject, event, recipient..."
                className="h-[36px] w-full sm:w-[230px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] text-xs text-[var(--mw-color-text-primary)] placeholder:text-[var(--mw-color-text-muted)]"
              />
            </div>
          </div>

          {filteredEmails.length === 0 ? (
            <MwSurface className="p-8 text-center text-xs text-[var(--mw-color-text-muted)]">
              No emails match this filter. Trigger any exchange event or send a test email above.
            </MwSurface>
          ) : (
            <MwSurface className="p-0 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[860px] text-left text-xs">
                  <thead className="border-b border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-muted)]">
                    <tr>
                      <th className="py-3 px-4 font-medium">Event / Subject</th>
                      <th className="py-3 px-4 font-medium">Recipients</th>
                      <th className="py-3 px-4 font-medium">Category</th>
                      <th className="py-3 px-4 font-medium">Status</th>
                      <th className="py-3 px-4 font-medium">Created</th>
                      <th className="py-3 px-4 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
                    {filteredEmails.map((m) => (
                      <tr key={m.id} className="hover:bg-[var(--mw-color-background-elevated)]/30 align-top">
                        <td className="py-3 px-4 max-w-[320px]">
                          <p className="font-medium text-[var(--mw-color-text-primary)]">{m.subject}</p>
                          <p className="font-mono-tech text-[10px] text-[var(--mw-color-text-muted)] mt-0.5 break-all">
                            {m.eventType} · {m.template}
                            {m.resourceId ? ` · ${m.resourceId}` : ''}
                          </p>
                          {m.error && (
                            <p className="text-[11px] text-[var(--mw-color-warning)] mt-1 line-clamp-2">{friendlyText(m.error, 'Delivery failed')}</p>
                          )}
                        </td>
                        <td className="py-3 px-4 max-w-[200px]">
                          <p className="font-mono-tech text-[11px] text-[var(--mw-color-text-secondary)] break-all">
                            {m.to.join(', ')}
                          </p>
                          {m.deliveryStatus && (
                            <p className="text-[10px] text-[var(--mw-color-text-muted)] mt-0.5">
                              delivery:{' '}
                              {m.deliveryStatus === 'accepted'
                                ? 'accepted'
                                : m.deliveryStatus === 'sandboxed' || m.deliveryStatus.startsWith('simulated')
                                ? 'sandbox only'
                                : m.deliveryStatus.replace(/_/g, ' ')}
                            </p>
                          )}
                        </td>
                        <td className="py-3 px-4 capitalize text-[var(--mw-color-text-secondary)] whitespace-nowrap">{m.category}</td>
                        <td className="py-3 px-4 whitespace-nowrap">
                          <MwStatusText
                            status={m.status}
                            tone={m.status === 'sent' ? 'success' : m.status === 'simulated' ? 'warning' : m.status === 'failed' ? 'danger' : 'muted'}
                          />
                          <p className="text-[10px] text-[var(--mw-color-text-muted)] mt-0.5">
                            {m.status === 'sent' ? 'Email service' : 'Sandbox outbox'}
                          </p>
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap font-mono-tech text-[var(--mw-color-text-muted)] tabular-nums">
                          {formatShortDate(m.createdAt)}
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setPreviewEmail(m)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-[6px] border border-[var(--mw-color-border-subtle)] text-[11px] text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)]"
                            >
                              <Eye className="w-3 h-3" /> Preview
                            </button>
                            {m.status !== 'sent' && (
                              <button
                                type="button"
                                disabled={retryingEmailId === m.id}
                                onClick={() => retryEmail(m.id)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-[6px] border border-[var(--mw-color-border-subtle)] text-[11px] text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-accent-primary)] disabled:opacity-50"
                              >
                                <RefreshCw className={`w-3 h-3 ${retryingEmailId === m.id ? 'animate-spin' : ''}`} /> Retry
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </MwSurface>
          )}
        </div>
      )}

      {tab === 'webhooks' && (
        <MwSurface className="p-0 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-left text-xs">
              <thead className="border-b border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-muted)]">
                <tr>
                  <th className="py-3 px-4 font-medium">Delivered</th>
                  <th className="py-3 px-4 font-medium">Event</th>
                  <th className="py-3 px-4 font-medium">Status</th>
                  <th className="py-3 px-4 font-medium">Latency</th>
                  <th className="py-3 px-4 font-medium">Endpoint</th>
                  <th className="py-3 px-4 font-medium">Summary</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
                {state.webhookDeliveries.map((d) => (
                  <tr key={d.id} className="hover:bg-[var(--mw-color-background-elevated)]/30">
                    <td className="py-3 px-4 whitespace-nowrap font-mono-tech text-[var(--mw-color-text-muted)] tabular-nums">
                      {formatShortDate(d.deliveredAt)}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap font-mono-tech text-[var(--mw-color-text-primary)]">{d.eventType}</td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      <MwStatusText tone={d.statusCode < 300 ? 'success' : 'warning'} status={`HTTP ${d.statusCode}`} />
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap font-mono-tech tabular-nums text-[var(--mw-color-text-secondary)]">
                      {d.latencyMs}ms
                    </td>
                    <td className="py-3 px-4 max-w-[200px] truncate font-mono-tech text-[var(--mw-color-text-muted)]">{d.url}</td>
                    <td className="py-3 px-4 text-[var(--mw-color-text-secondary)]">{d.payloadSummary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </MwSurface>
      )}

      <MwModal
        open={Boolean(previewEmail)}
        onClose={() => setPreviewEmail(null)}
        title={previewEmail ? previewEmail.subject : 'Email preview'}
        description={
          previewEmail
            ? `${previewEmail.eventType} · to ${previewEmail.to.join(', ')} · status ${previewEmail.status}`
            : undefined
        }
        maxWidthClass="max-w-3xl"
      >
        {previewEmail && (
          <div className="space-y-3">
            <div className="rounded-[10px] border border-[var(--mw-color-border-subtle)] overflow-hidden bg-[#1D191A]">
              <iframe
                title={`Email preview: ${previewEmail.subject}`}
                srcDoc={previewEmail.html}
                sandbox=""
                className="w-full h-[560px] border-0 bg-[#1D191A]"
              />
            </div>
            <p className="text-[11px] text-[var(--mw-color-text-muted)] font-mono-tech break-all">
              From {previewEmail.from} · Delivery reference {previewEmail.idempotencyKey}
            </p>
          </div>
        )}
      </MwModal>
    </div>
  );
};
