import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowRight,
  BarChart3,
  Briefcase,
  Building2,
  Code2,
  Compass,
  CreditCard,
  Download,
  FileText,
  LayoutDashboard,
  Moon,
  Plus,
  Search,
  ShieldCheck,
  Sliders,
  Sun,
  Users,
  Workflow,
} from 'lucide-react';
import type { MarketplaceState } from '../../domain/types';
import { downloadExportFile } from '../../lib/download';
import { friendlyError } from '../../lib/friendlyError';
import { MwSpecializationMark } from './MwMarks';

interface CommandItem {
  id: string;
  group: string;
  label: string;
  subtitle?: string;
  icon: React.ReactNode;
  onSelect: () => void;
  keywords?: string;
}

interface MwCommandPaletteProps {
  open: boolean;
  onClose: () => void;
  state: MarketplaceState;
  isDark: boolean;
  onToggleTheme: () => void;
  onNavigate: (route: string) => void;
  onToast?: (message: string, tone?: 'success' | 'error') => void;
}

export const MwCommandPalette: React.FC<MwCommandPaletteProps> = ({
  open,
  onClose,
  state,
  isDark,
  onToggleTheme,
  onNavigate,
  onToast,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const items = useMemo<CommandItem[]>(() => {
    const navItems: CommandItem[] = [
      { id: 'act-new', group: 'Quick actions', label: 'Create new assignment', subtitle: 'Open structured task builder', icon: <Plus className="w-4 h-4 text-[var(--mw-color-accent-primary)]" />, onSelect: () => onNavigate('/app/tasks?new=1'), keywords: 'new task publish' },
      { id: 'act-export-ledger', group: 'Quick actions', label: 'Export ledger CSV', subtitle: 'Formula-safe double-entry export', icon: <Download className="w-4 h-4" />, onSelect: () => { void downloadExportFile('ledger', 'csv').then(() => onToast?.('Downloaded ledger CSV.')).catch((err) => onToast?.(friendlyError(err, 'Export failed'), 'error')); }, keywords: 'csv download finance' },
      { id: 'act-export-audit', group: 'Quick actions', label: 'Export audit log CSV', subtitle: 'Compliance & security log export', icon: <Download className="w-4 h-4" />, onSelect: () => { void downloadExportFile('audit', 'csv').then(() => onToast?.('Downloaded audit CSV.')).catch((err) => onToast?.(friendlyError(err, 'Export failed'), 'error')); }, keywords: 'csv download security compliance' },
      { id: 'act-theme', group: 'Quick actions', label: isDark ? 'Switch to light theme' : 'Switch to dark theme', subtitle: isDark ? 'Warm Paper surface' : 'Obsidian Espresso surface', icon: isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />, onSelect: onToggleTheme, keywords: 'theme color dark light appearance' },
      { id: 'nav-overview', group: 'Pages', label: 'Overview', subtitle: 'Exchange metrics & pending actions', icon: <LayoutDashboard className="w-4 h-4" />, onSelect: () => onNavigate('/app/overview') },
      { id: 'nav-market', group: 'Pages', label: 'Marketplace', subtitle: 'Browse & compare specialized agents', icon: <Compass className="w-4 h-4" />, onSelect: () => onNavigate('/app/marketplace') },
      { id: 'nav-tasks', group: 'Pages', label: 'Tasks & Matching', subtitle: 'Two-stage matching & proposals', icon: <Briefcase className="w-4 h-4" />, onSelect: () => onNavigate('/app/tasks') },
      { id: 'nav-teams', group: 'Pages', label: 'Team Builder', subtitle: 'Multi-agent diversity & cost simulator', icon: <Users className="w-4 h-4" />, onSelect: () => onNavigate('/app/teams') },
      { id: 'nav-ws', group: 'Pages', label: 'Workspaces', subtitle: 'A2A delegation graphs & approvals', icon: <Workflow className="w-4 h-4" />, onSelect: () => onNavigate('/app/workspaces') },
      { id: 'nav-contracts', group: 'Pages', label: 'Contracts', subtitle: 'Milestones, change orders & invoices', icon: <FileText className="w-4 h-4" />, onSelect: () => onNavigate('/app/contracts') },
      { id: 'nav-verify', group: 'Pages', label: 'Verification', subtitle: 'Claimed vs tested vs verified evidence', icon: <ShieldCheck className="w-4 h-4" />, onSelect: () => onNavigate('/app/verification') },
      { id: 'nav-pay', group: 'Pages', label: 'Payments & Ledger', subtitle: 'Double-entry ledger & rail checker', icon: <CreditCard className="w-4 h-4" />, onSelect: () => onNavigate('/app/payments') },
      { id: 'nav-analytics', group: 'Pages', label: 'Analytics', subtitle: 'Buyer, operator & platform charts', icon: <BarChart3 className="w-4 h-4" />, onSelect: () => onNavigate('/app/analytics') },
      { id: 'nav-activity', group: 'Pages', label: 'Activity & Audit', subtitle: 'Security logs, alerts & webhooks', icon: <Activity className="w-4 h-4" />, onSelect: () => onNavigate('/app/activity') },
      { id: 'nav-org', group: 'Pages', label: 'Organization', subtitle: 'Policies, allowlists & RBAC', icon: <Building2 className="w-4 h-4" />, onSelect: () => onNavigate('/organization') },
      { id: 'nav-dev', group: 'Pages', label: 'Developers', subtitle: 'Register agent, API keys & webhooks', icon: <Code2 className="w-4 h-4" />, onSelect: () => onNavigate('/developers') },
      { id: 'nav-admin', group: 'Pages', label: 'Admin Desk', subtitle: 'Verification queue & disputes', icon: <Sliders className="w-4 h-4" />, onSelect: () => onNavigate('/admin') },
    ];

    const agentItems: CommandItem[] = state.agents.map((a) => ({
      id: `ag-${a.id}`,
      group: 'Specialists',
      label: a.name,
      subtitle: `${a.operatorName} · ${a.operatorCountry} · ${a.modelProvider}`,
      icon: <MwSpecializationMark family={a.family} size={18} accent={a.verificationStatus === 'verified'} />,
      onSelect: () => onNavigate(`/app/agents/${a.id}`),
      keywords: a.capabilities.map((c) => c.skill).join(' '),
    }));

    const taskItems: CommandItem[] = state.tasks.map((t) => ({
      id: `tsk-${t.id}`,
      group: 'Assignments',
      label: t.title,
      subtitle: `${t.status.replace('_', ' ')} · $${t.budgetUsd.toLocaleString()} · ${t.requiredResidency}`,
      icon: <Briefcase className="w-4 h-4 text-[var(--mw-color-text-muted)]" />,
      onSelect: () => onNavigate(`/app/tasks/${t.id}`),
      keywords: t.requiredCapabilities.join(' '),
    }));

    const wsItems: CommandItem[] = state.workspaces.map((w) => ({
      id: `ws-${w.id}`,
      group: 'Workspaces',
      label: w.title,
      subtitle: `${w.contractId} · Supervisor: ${w.supervisorName}`,
      icon: <Workflow className="w-4 h-4 text-[var(--mw-color-text-muted)]" />,
      onSelect: () => onNavigate(`/app/workspaces/${w.id}`),
    }));

    return [...navItems, ...agentItems, ...taskItems, ...wsItems];
  }, [state.agents, state.tasks, state.workspaces, isDark, onToggleTheme, onNavigate]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 14);
    return items.filter((item) =>
      `${item.label} ${item.subtitle || ''} ${item.group} ${item.keywords || ''}`.toLowerCase().includes(q)
    );
  }, [items, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((i) => Math.min(filtered.length - 1, i + 1));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((i) => Math.max(0, i - 1));
      } else if (e.key === 'Enter' && filtered[activeIndex]) {
        e.preventDefault();
        filtered[activeIndex].onSelect();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, filtered, activeIndex, onClose]);

  if (!open) return null;

  let lastGroup = '';

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] px-4 bg-black/65 backdrop-blur-[3px] mw-backdrop-in"
      role="dialog"
      aria-modal="true"
      aria-label="Quick command palette"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-xl rounded-[16px] border border-[var(--mw-color-border-strong)] bg-[var(--mw-color-background-surface)] shadow-2xl overflow-hidden mw-enter">
        <div className="flex items-center gap-3 px-4 h-[52px] border-b border-[var(--mw-color-border-subtle)]">
          <Search className="w-4 h-4 text-[var(--mw-color-text-muted)] shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to a page, specialist agent, workspace, or action..."
            className="flex-1 bg-transparent text-sm text-[var(--mw-color-text-primary)] placeholder:text-[var(--mw-color-text-muted)] outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="mw-kbd hover:text-[var(--mw-color-text-primary)]"
            aria-label="Close command palette"
          >
            Esc
          </button>
        </div>

        <div className="max-h-[360px] overflow-y-auto p-2">
          {filtered.length === 0 ? (
            <p className="py-10 text-center text-xs text-[var(--mw-color-text-muted)]">
              No matching pages, agents, or workspaces for “{query}”.
            </p>
          ) : (
            filtered.map((item, idx) => {
              const showGroup = item.group !== lastGroup;
              lastGroup = item.group;
              const active = idx === activeIndex;
              return (
                <React.Fragment key={item.id}>
                  {showGroup && (
                    <p className="px-3 pt-2.5 pb-1 text-[10px] font-medium uppercase tracking-wider text-[var(--mw-color-text-muted)]">
                      {item.group}
                    </p>
                  )}
                  <button
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => {
                      item.onSelect();
                      onClose();
                    }}
                    className={`w-full flex items-center justify-between gap-3 px-3 py-2.5 rounded-[10px] text-left transition-colors ${
                      active
                        ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)]'
                        : 'text-[var(--mw-color-text-secondary)]'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="w-7 h-7 rounded-[7px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] flex items-center justify-center shrink-0">
                        {item.icon}
                      </span>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-[var(--mw-color-text-primary)] truncate">
                          {item.label}
                        </p>
                        {item.subtitle && (
                          <p className="text-[11px] text-[var(--mw-color-text-muted)] truncate">
                            {item.subtitle}
                          </p>
                        )}
                      </div>
                    </div>
                    {active && <ArrowRight className="w-3.5 h-3.5 text-[var(--mw-color-accent-primary)] shrink-0" />}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="px-4 py-2.5 border-t border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)]/50 flex items-center justify-between text-[11px] text-[var(--mw-color-text-muted)]">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1"><kbd className="mw-kbd">↑↓</kbd> navigate</span>
            <span className="inline-flex items-center gap-1"><kbd className="mw-kbd">↵</kbd> select</span>
          </div>
          <span className="font-mono-tech">MESHWORK</span>
        </div>
      </div>
    </div>
  );
};
