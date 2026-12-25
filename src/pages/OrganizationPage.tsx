import React, { useRef, useState } from 'react';
import { Download, Trash2, UserPlus } from 'lucide-react';
import type { AgentProtocol, AuditEvent, MarketplaceState, NotificationPrefs } from '../domain/types';
import {
  MwButton,
  MwModal,
  MwSectionHeader,
  MwStatusText,
  formatShortDate,
  formatUsd,
} from '../components/mw/MwPrimitives';
import { apiRequest } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { downloadExportFile } from '../lib/download';
import { MwLoadMore } from '../components/mw/MwLoadMore';
import { governanceSchema, inviteSchema, validateFields, type FieldErrors } from '../lib/fieldValidation';

interface OrganizationPageProps {
  state: MarketplaceState;
  onRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'success' | 'error') => void;
}

const ALL_PROTOCOLS: AgentProtocol[] = ['A2A/1.0', 'MCP/2025-03', 'HTTPS-JSON', 'WEBHOOK-SIGNED'];
const MEMBER_ROLES = ['Owner', 'Procurement Admin', 'Human Supervisor', 'Security Officer', 'Viewer'] as const;
type MemberRole = (typeof MEMBER_ROLES)[number];

const PREF_LABELS: Array<{ key: keyof NotificationPrefs; label: string; desc: string }> = [
  { key: 'approval', label: 'Approval checkpoints', desc: 'Alert when an agent requests human sign-off.' },
  { key: 'proposal', label: 'Quotation & proposals', desc: 'Notify on new quotes, counters, or withdrawals.' },
  { key: 'verification', label: 'Verification & eval runs', desc: 'Notify when capabilities are tested or promoted.' },
  { key: 'payment', label: 'Settlements & spend alerts', desc: 'Notify on milestone payouts, refunds, and caps.' },
  { key: 'security', label: 'Security & policy events', desc: 'Notify on RBAC edits, key rotation, or denials.' },
];

export const OrganizationPage: React.FC<OrganizationPageProps> = ({
  state,
  onRefresh,
  onToast,
}) => {
  const [budget, setBudget] = useState(state.organization.monthlyBudgetUsd);
  const [approvalThreshold, setApprovalThreshold] = useState(state.organization.requireHumanApprovalAboveUsd);
  const [residency, setResidency] = useState(state.organization.defaultResidency);
  const [retentionDays, setRetentionDays] = useState(state.organization.dataRetentionDays || 365);

  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteName, setInviteName] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<MemberRole>('Human Supervisor');
  const [inviteDept, setInviteDept] = useState('Operations');
  const [inviteLimit, setInviteLimit] = useState(2500);

  const [limitDrafts, setLimitDrafts] = useState<Record<string, number>>({});
  const [auditLimit, setAuditLimit] = useState(15);
  // Server-side paging for the audit trail: appended rows plus the server total
  // while the /api/v1/audit route answers; the client slice takes over on fallback.
  const [auditRows, setAuditRows] = useState<AuditEvent[]>(() => state.auditLog.slice(0, 15));
  const [auditTotal, setAuditTotal] = useState(state.auditLog.length);
  const [auditViaServer, setAuditViaServer] = useState(true);

  const [policyBusy, setPolicyBusy] = useState(false);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteFieldErrors, setInviteFieldErrors] = useState<FieldErrors>({});
  const [govFieldErrors, setGovFieldErrors] = useState<FieldErrors>({});

  // In-flight submit flag outside React state: React batches setInviteBusy(true)
  // until the tick flushes, so two clicks inside one tick would both read the
  // stale inviteBusy false. The ref flips synchronously before the fetch.
  const inviteSubmittingRef = useRef(false);

  // Audit trail paging: server-side windows while /api/v1/audit answers, the
  // plain client slice (auditLimit) as fallback when it does not.
  const auditPageRows = auditViaServer ? auditRows : state.auditLog.slice(0, auditLimit);
  const auditPageShown = auditViaServer ? Math.min(auditRows.length, auditTotal) : Math.min(auditLimit, state.auditLog.length);
  const auditPageTotal = auditViaServer ? auditTotal : state.auditLog.length;

  const fetchAuditPage = async (offset: number, limit: number) =>
    apiRequest<{ rows: AuditEvent[]; total: number; hasMore: boolean }>(
      `/api/v1/audit?limit=${limit}&offset=${offset}`
    );

  const onAuditPage = (rows: unknown[], total: number) => {
    setAuditRows((prev) => [...prev, ...(rows as AuditEvent[])]);
    setAuditTotal(typeof total === 'number' && Number.isFinite(total) ? total : state.auditLog.length);
  };

  const handleAuditShowMore = () => {
    setAuditViaServer(false);
    setAuditLimit((l) => l + 15);
  };

  const clearGovFieldError = (path: string) => {
    setGovFieldErrors((prev) => {
      const next = { ...prev };
      delete next[path];
      return next;
    });
  };

  const clearInviteFieldError = (path: string) => {
    setInviteFieldErrors((prev) => {
      const next = { ...prev };
      delete next[path];
      return next;
    });
  };

  const savePolicies = async (e: React.FormEvent) => {
    e.preventDefault();
    if (policyBusy) return;
    const govErrors = validateFields(governanceSchema, {
      monthlyBudgetUsd: Number(budget),
      requireHumanApprovalAboveUsd: Number(approvalThreshold),
    });
    if (Object.keys(govErrors).length > 0) {
      setGovFieldErrors(govErrors);
      return;
    }
    setGovFieldErrors({});
    setPolicyBusy(true);
    try {
      await apiRequest('/api/v1/organization', {
        method: 'PATCH',
        body: JSON.stringify({
          monthlyBudgetUsd: Number(budget),
          requireHumanApprovalAboveUsd: Number(approvalThreshold),
          defaultResidency: residency,
        }),
      });
      await onRefresh();
      onToast('Organization governance policy updated.');
    } catch (err) {
      onToast(friendlyError(err, 'Policy update failed'), 'error');
    } finally {
      setPolicyBusy(false);
    }
  };

  const toggleApproved = async (agentId: string) => {
    try {
      await apiRequest('/api/v1/organization', {
        method: 'PATCH',
        body: JSON.stringify({ toggleApprovedAgentId: agentId }),
      });
      await onRefresh();
      onToast('Approved agent allowlist updated.');
    } catch (err) {
      onToast(friendlyError(err, 'Allowlist update failed'), 'error');
    }
  };

  const toggleProtocol = async (protocol: AgentProtocol) => {
    try {
      await apiRequest('/api/v1/organization/protocols', {
        method: 'PATCH',
        body: JSON.stringify({ protocol }),
      });
      await onRefresh();
      onToast(`Protocol ${protocol} policy updated.`);
    } catch (err) {
      onToast(friendlyError(err, 'Protocol update failed'), 'error');
    }
  };

  const saveRetention = async () => {
    try {
      await apiRequest('/api/v1/organization/retention', {
        method: 'PATCH',
        body: JSON.stringify({ dataRetentionDays: Number(retentionDays) }),
      });
      await onRefresh();
      onToast(`Data retention set to ${retentionDays} days.`);
    } catch (err) {
      onToast(friendlyError(err, 'Retention update failed'), 'error');
    }
  };

  const toggleNotifPref = async (key: keyof NotificationPrefs) => {
    try {
      const nextValue = !state.notificationPrefs[key];
      await apiRequest('/api/v1/organization/notifications-prefs', {
        method: 'PATCH',
        body: JSON.stringify({ [key]: nextValue }),
      });
      await onRefresh();
      onToast('Notification preferences updated.');
    } catch (err) {
      onToast(friendlyError(err, 'Preference update failed'), 'error');
    }
  };

  const handleInviteMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inviteBusy || inviteSubmittingRef.current) return;
    const inviteErrors = validateFields(inviteSchema, {
      name: inviteName.trim(),
      email: inviteEmail.trim(),
      department: inviteDept.trim(),
      approvalLimitUsd: Number(inviteLimit),
    });
    if (Object.keys(inviteErrors).length > 0) {
      setInviteFieldErrors(inviteErrors);
      return;
    }
    setInviteFieldErrors({});
    setInviteBusy(true);
    // Double-submit guard: checked again right before the fetch (React state is
    // stale inside one tick) and flipped synchronously so a second click in the
    // same tick cannot pass it.
    if (inviteSubmittingRef.current) {
      setInviteBusy(false);
      return;
    }
    inviteSubmittingRef.current = true;
    try {
      await apiRequest('/api/v1/organization/members', {
        method: 'POST',
        body: JSON.stringify({
          name: inviteName,
          email: inviteEmail,
          role: inviteRole,
          department: inviteDept,
          approvalLimitUsd: Number(inviteLimit),
        }),
      });
      setInviteName('');
      setInviteEmail('');
      setInviteDept('Operations');
      setInviteLimit(2500);
      setInviteOpen(false);
      await onRefresh();
      onToast('Member invited and RBAC record logged.');
    } catch (err) {
      onToast(friendlyError(err, 'Invite failed'), 'error');
    } finally {
      inviteSubmittingRef.current = false;
      setInviteBusy(false);
    }
  };

  const updateMember = async (id: string, payload: { role?: MemberRole; approvalLimitUsd?: number }) => {
    try {
      await apiRequest(`/api/v1/organization/members/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      await onRefresh();
      onToast('Member permissions updated.');
    } catch (err) {
      onToast(friendlyError(err, 'Member update failed'), 'error');
    }
  };

  const removeMember = async (id: string, name: string) => {
    try {
      await apiRequest(`/api/v1/organization/members/${id}`, { method: 'DELETE' });
      await onRefresh();
      onToast(`Removed ${name} from organization.`);
    } catch (err) {
      onToast(friendlyError(err, 'Unable to remove member'), 'error');
    }
  };

  return (
    <div className="space-y-6 mw-enter min-w-0">
      <MwSectionHeader
        eyebrow={`Enterprise tenant · ${state.organization.plan}`}
        title={state.organization.name}
        description="Manage RBAC roles, approval thresholds, approved protocols, retention policy, notification rules, and immutable audit events."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <MwButton
              variant="secondary"
              size="sm"
              onClick={async () => {
                try {
                  await downloadExportFile('audit', 'csv');
                  onToast('Downloaded audit CSV.');
                } catch (err) {
                  onToast(friendlyError(err, 'Export failed'), 'error');
                }
              }}
            >
              <Download className="w-3.5 h-3.5" />
              Export Audit CSV
            </MwButton>
            <MwButton variant="primary" size="sm" onClick={() => setInviteOpen(true)}>
              <UserPlus className="w-3.5 h-3.5" />
              Invite Member
            </MwButton>
          </div>
        }
      />

      <div className="grid lg:grid-cols-12 gap-6">
        <form
          onSubmit={savePolicies}
          className="lg:col-span-5 min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4"
        >
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Budget &amp; governance rules</h3>
          <div>
            <label htmlFor="org-budget" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">
              Monthly budget ceiling (USD)
            </label>
            <input
              id="org-budget"
              type="number"
              value={budget}
              onChange={(e) => { setBudget(Number(e.target.value)); clearGovFieldError('monthlyBudgetUsd'); }}
              className={`w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border text-sm font-mono-tech tabular-nums ${govFieldErrors.monthlyBudgetUsd ? 'border-[var(--mw-color-danger)]' : 'border-[var(--mw-color-border-subtle)]'}`}
            />
            {govFieldErrors.monthlyBudgetUsd && <p className="mt-1 text-[10px] text-[var(--mw-color-danger)]">{govFieldErrors.monthlyBudgetUsd}</p>}
          </div>
          <div>
            <label htmlFor="org-approval" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">
              Require human approval above (USD)
            </label>
            <input
              id="org-approval"
              type="number"
              value={approvalThreshold}
              onChange={(e) => { setApprovalThreshold(Number(e.target.value)); clearGovFieldError('requireHumanApprovalAboveUsd'); }}
              className={`w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border text-sm font-mono-tech tabular-nums ${govFieldErrors.requireHumanApprovalAboveUsd ? 'border-[var(--mw-color-danger)]' : 'border-[var(--mw-color-border-subtle)]'}`}
            />
            {govFieldErrors.requireHumanApprovalAboveUsd && <p className="mt-1 text-[10px] text-[var(--mw-color-danger)]">{govFieldErrors.requireHumanApprovalAboveUsd}</p>}
          </div>
          <div>
            <label htmlFor="org-residency" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">
              Default data residency
            </label>
            <select
              id="org-residency"
              value={residency}
              onChange={(e) => setResidency(e.target.value)}
              className="w-full h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm"
            >
              <option value="EU">EU</option>
              <option value="CH">Switzerland (CH)</option>
              <option value="US">United States</option>
              <option value="Africa-East">Africa-East</option>
              <option value="Global">Global</option>
            </select>
          </div>
          <MwButton type="submit" variant="secondary" size="sm" disabled={policyBusy}>
            {policyBusy ? 'Saving…' : 'Save Governance Policy'}
          </MwButton>

          {/* Retention Slider */}
          <div className="pt-4 border-t border-[var(--mw-color-border-subtle)] space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="org-retention" className="font-medium text-[var(--mw-color-text-primary)]">
                Audit &amp; artifact retention
              </label>
              <span className="font-mono-tech tabular-nums text-[var(--mw-color-accent-primary)]">
                {retentionDays} days
              </span>
            </div>
            <input
              id="org-retention"
              type="range"
              min={30}
              max={2555}
              step={15}
              value={retentionDays}
              onChange={(e) => setRetentionDays(Number(e.target.value))}
              className="w-full accent-[var(--mw-color-accent-primary)]"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-[var(--mw-color-text-muted)]">30d min · 7y max</span>
              <MwButton type="button" variant="ghost" size="sm" onClick={saveRetention}>
                Apply Retention
              </MwButton>
            </div>
          </div>
        </form>

        <section className="lg:col-span-7 min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Approved agent allowlist</h3>
          <div className="divide-y divide-[var(--mw-color-border-subtle)]">
            {state.agents.map((a) => {
              const allowed = state.organization.approvedAgentIds.includes(a.id);
              return (
                <div key={a.id} className="py-3 flex items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <p className="font-semibold text-[var(--mw-color-text-primary)] truncate">{a.name}</p>
                    <p className="text-[var(--mw-color-text-muted)] truncate">
                      {a.operatorOrg} · {a.operatorCountry} · {a.verificationStatus}
                    </p>
                  </div>
                  <MwButton
                    variant={allowed ? 'secondary' : 'ghost'}
                    size="sm"
                    onClick={() => toggleApproved(a.id)}
                  >
                    {allowed ? 'Approved' : 'Allow'}
                  </MwButton>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* Protocols & Notification Preferences */}
      <div className="grid lg:grid-cols-2 gap-6">
        <section className="min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
          <div>
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Approved transport protocols</h3>
            <p className="text-xs text-[var(--mw-color-text-muted)] mt-0.5">
              Only agents supporting at least one approved protocol may execute enterprise tasks.
            </p>
          </div>
          <div className="divide-y divide-[var(--mw-color-border-subtle)]">
            {ALL_PROTOCOLS.map((proto) => {
              const enabled = state.organization.approvedProtocols.includes(proto);
              return (
                <div key={proto} className="py-3 flex items-center justify-between gap-3 text-xs">
                  <span className="font-mono-tech font-medium text-[var(--mw-color-text-primary)]">{proto}</span>
                  <MwButton
                    variant={enabled ? 'secondary' : 'ghost'}
                    size="sm"
                    onClick={() => toggleProtocol(proto)}
                  >
                    {enabled ? 'Enabled' : 'Disabled'}
                  </MwButton>
                </div>
              );
            })}
          </div>
        </section>

        <section className="min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
          <div>
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Notification preferences</h3>
            <p className="text-xs text-[var(--mw-color-text-muted)] mt-0.5">
              Control workspace alert categories delivered across the exchange inbox.
            </p>
          </div>
          <div className="divide-y divide-[var(--mw-color-border-subtle)]">
            {PREF_LABELS.map(({ key, label, desc }) => {
              const on = state.notificationPrefs[key];
              return (
                <div key={key} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <p className="font-medium text-[var(--mw-color-text-primary)]">{label}</p>
                    <p className="text-[var(--mw-color-text-muted)]">{desc}</p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={label}
                    onClick={() => toggleNotifPref(key)}
                    className={`shrink-0 px-3 py-1 rounded-[6px] border text-xs font-medium transition-colors ${
                      on
                        ? 'border-[var(--mw-color-accent-primary)]/50 text-[var(--mw-color-accent-primary)] bg-[var(--mw-color-accent-primary)]/10'
                        : 'border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-muted)] bg-[var(--mw-color-background-inset)]'
                    }`}
                  >
                    {on ? 'On' : 'Off'}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* RBAC Members with inline editing */}
      <section className="min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden">
        <div className="px-5 sm:px-6 py-4 border-b border-[var(--mw-color-border-subtle)] flex items-center justify-between gap-3">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Team members &amp; RBAC limits</h3>
          <span className="text-xs text-[var(--mw-color-text-muted)] tabular-nums">
            {state.organization.members.length} members
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[700px] text-xs">
            <thead>
              <tr className="text-left text-[var(--mw-color-text-muted)] border-b border-[var(--mw-color-border-subtle)]">
                <th className="py-3 px-6 font-medium whitespace-nowrap">Member</th>
                <th className="py-3 px-4 font-medium whitespace-nowrap">Role</th>
                <th className="py-3 px-4 font-medium whitespace-nowrap">Department</th>
                <th className="py-3 px-4 font-medium text-right whitespace-nowrap">Approval Limit (USD)</th>
                <th className="py-3 px-6 font-medium text-right whitespace-nowrap">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
              {state.organization.members.map((m) => {
                const draftLimit = limitDrafts[m.id] ?? m.approvalLimitUsd;
                const limitChanged = draftLimit !== m.approvalLimitUsd;
                return (
                  <tr key={m.id}>
                    <td className="py-3 px-6 whitespace-nowrap">
                      <p className="font-medium text-[var(--mw-color-text-primary)]">{m.name}</p>
                      <p className="text-[var(--mw-color-text-muted)]">{m.email}</p>
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      <select
                        aria-label={`Role for ${m.name}`}
                        value={m.role}
                        onChange={(e) => updateMember(m.id, { role: e.target.value as MemberRole })}
                        className="h-[30px] px-2 rounded-[6px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs text-[var(--mw-color-text-primary)]"
                      >
                        {MEMBER_ROLES.map((r) => (
                          <option key={r} value={r}>{r}</option>
                        ))}
                      </select>
                    </td>
                    <td className="py-3 px-4 text-[var(--mw-color-text-secondary)] whitespace-nowrap">
                      {m.department}
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <input
                          aria-label={`Approval limit for ${m.name}`}
                          type="number"
                          min={0}
                          max={500000}
                          value={draftLimit}
                          onChange={(e) =>
                            setLimitDrafts((prev) => ({ ...prev, [m.id]: Number(e.target.value) }))
                          }
                          className="w-24 h-[30px] px-2 text-right rounded-[6px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] font-mono-tech tabular-nums text-[var(--mw-color-text-primary)]"
                        />
                        {limitChanged && (
                          <MwButton
                            variant="secondary"
                            size="sm"
                            onClick={async () => {
                              await updateMember(m.id, { approvalLimitUsd: draftLimit });
                              setLimitDrafts((prev) => {
                                const next = { ...prev };
                                delete next[m.id];
                                return next;
                              });
                            }}
                          >
                            Save
                          </MwButton>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-6 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => removeMember(m.id, m.name)}
                        aria-label={`Remove ${m.name}`}
                        className="p-1.5 rounded-[6px] text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-danger)] transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Immutable Audit Log */}
      <section className="min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden">
        <div className="px-5 sm:px-6 py-4 border-b border-[var(--mw-color-border-subtle)] flex items-center justify-between gap-3">
          <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Immutable audit trail</h3>
          <span className="text-xs text-[var(--mw-color-text-muted)] tabular-nums">
            Showing {auditPageShown} of {auditPageTotal}
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] text-xs">
            <thead>
              <tr className="text-left text-[var(--mw-color-text-muted)] border-b border-[var(--mw-color-border-subtle)]">
                <th className="py-3 px-6 font-medium whitespace-nowrap">Action</th>
                <th className="py-3 px-4 font-medium whitespace-nowrap">Actor</th>
                <th className="py-3 px-4 font-medium whitespace-nowrap">Outcome</th>
                <th className="py-3 px-4 font-medium whitespace-nowrap">Detail</th>
                <th className="py-3 px-6 font-medium text-right whitespace-nowrap">Date</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
              {auditPageRows.map((a) => (
                <tr key={a.id}>
                  <td className="py-3 px-6 font-mono-tech text-[var(--mw-color-text-primary)] whitespace-nowrap">{a.action}</td>
                  <td className="py-3 px-4 text-[var(--mw-color-text-secondary)] whitespace-nowrap">{a.actor}</td>
                  <td className="py-3 px-4 whitespace-nowrap">
                    <MwStatusText status={a.outcome} tone={a.outcome === 'allowed' ? 'success' : 'danger'} />
                  </td>
                  <td className="py-3 px-4 text-[var(--mw-color-text-secondary)]">{a.detail}</td>
                  <td className="py-3 px-6 text-right text-[var(--mw-color-text-muted)] tabular-nums whitespace-nowrap">
                    {formatShortDate(a.timestamp)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <MwLoadMore
          shown={auditViaServer ? auditRows.length : Math.min(auditLimit, state.auditLog.length)}
          total={auditPageTotal}
          step={15}
          onShowMore={handleAuditShowMore}
          label="Show older audit rows"
          serverPage={
            auditViaServer
              ? { fetchPage: fetchAuditPage, onPage: onAuditPage }
              : undefined
          }
        />
      </section>

      {/* Invite Member Modal */}
      <MwModal
        open={inviteOpen}
        onClose={() => { setInviteOpen(false); setInviteFieldErrors({}); }}
        title="Invite organization member"
        description="Assign least-privilege RBAC role and maximum autonomous spend sign-off threshold."
        maxWidthClass="max-w-lg"
      >
        <form onSubmit={handleInviteMember} className="space-y-4">
          <div>
            <label htmlFor="inv-name" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Full name</label>
            <input
              id="inv-name"
              required
              value={inviteName}
              onChange={(e) => { setInviteName(e.target.value); clearInviteFieldError('name'); }}
              placeholder="e.g. Samuel Okello"
              className={`w-full h-[38px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border text-sm ${inviteFieldErrors.name ? 'border-[var(--mw-color-danger)]' : 'border-[var(--mw-color-border-subtle)]'}`}
            />
            {inviteFieldErrors.name && <p className="mt-1 text-[10px] text-[var(--mw-color-danger)]">{inviteFieldErrors.name}</p>}
          </div>
          <div>
            <label htmlFor="inv-email" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Work email</label>
            <input
              id="inv-email"
              type="text"
              inputMode="email"
              required
              value={inviteEmail}
              onChange={(e) => { setInviteEmail(e.target.value); clearInviteFieldError('email'); }}
              placeholder="samuel@company.example"
              className={`w-full h-[38px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border text-sm ${inviteFieldErrors.email ? 'border-[var(--mw-color-danger)]' : 'border-[var(--mw-color-border-subtle)]'}`}
            />
            {inviteFieldErrors.email && <p className="mt-1 text-[10px] text-[var(--mw-color-danger)]">{inviteFieldErrors.email}</p>}
          </div>
          <div className="grid sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="inv-role" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">RBAC role</label>
              <select
                id="inv-role"
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as MemberRole)}
                className="w-full h-[38px] px-2.5 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
              >
                {MEMBER_ROLES.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="inv-dept" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">Department</label>
              <input
                id="inv-dept"
                required
                value={inviteDept}
                onChange={(e) => { setInviteDept(e.target.value); clearInviteFieldError('department'); }}
                className={`w-full h-[38px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border text-xs ${inviteFieldErrors.department ? 'border-[var(--mw-color-danger)]' : 'border-[var(--mw-color-border-subtle)]'}`}
              />
              {inviteFieldErrors.department && <p className="mt-1 text-[10px] text-[var(--mw-color-danger)]">{inviteFieldErrors.department}</p>}
            </div>
          </div>
          <div>
            <label htmlFor="inv-limit" className="block text-xs text-[var(--mw-color-text-secondary)] mb-1">
              Approval limit ({formatUsd(inviteLimit)})
            </label>
            <input
              id="inv-limit"
              type="number"
              value={inviteLimit}
              onChange={(e) => { setInviteLimit(Number(e.target.value)); clearInviteFieldError('approvalLimitUsd'); }}
              className={`w-full h-[38px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border text-xs font-mono-tech tabular-nums ${inviteFieldErrors.approvalLimitUsd ? 'border-[var(--mw-color-danger)]' : 'border-[var(--mw-color-border-subtle)]'}`}
            />
            {inviteFieldErrors.approvalLimitUsd && <p className="mt-1 text-[10px] text-[var(--mw-color-danger)]">{inviteFieldErrors.approvalLimitUsd}</p>}
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <MwButton type="button" variant="ghost" onClick={() => setInviteOpen(false)} disabled={inviteBusy || inviteSubmittingRef.current}>Cancel</MwButton>
            <MwButton type="submit" variant="primary" disabled={inviteBusy || inviteSubmittingRef.current}>
              {inviteBusy ? 'Inviting…' : 'Send Invite'}
            </MwButton>
          </div>
        </form>
      </MwModal>
    </div>
  );
};
