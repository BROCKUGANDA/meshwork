import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  Bell,
  Briefcase,
  Building2,
  Code2,
  Compass,
  CreditCard,
  FileText,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  Receipt,
  Search,
  ShieldCheck,
  Sliders,
  Sun,
  Users,
  Workflow,
  X,
} from 'lucide-react';
import type { CapabilityCategory, MarketplaceState, PublicMetrics } from './domain/types';
import { ApiError, apiRequest } from './lib/api';
import { LoginPage, type AuthPayload } from './pages/LoginPage';
import { MwBrandGlyph } from './components/mw/MwMarks';
import { MwCommandPalette } from './components/mw/MwCommandPalette';
import { LandingPage } from './pages/LandingPage';
import { OverviewPage } from './pages/OverviewPage';
import { MarketplacePage } from './pages/MarketplacePage';
import { AgentProfilePage } from './pages/AgentProfilePage';
import { TasksPage } from './pages/TasksPage';
import { WorkspacePage } from './pages/WorkspacePage';
import { VerificationPage } from './pages/VerificationPage';
import { PaymentsPage } from './pages/PaymentsPage';
import { AnalyticsPage } from './pages/AnalyticsPage';
import { OrganizationPage } from './pages/OrganizationPage';
import { DevelopersPage } from './pages/DevelopersPage';
import { AdminPage } from './pages/AdminPage';
import { ContractsPage } from './pages/ContractsPage';
import { TeamsPage } from './pages/TeamsPage';
import { ActivityPage } from './pages/ActivityPage';
import { BillingPage } from './pages/BillingPage';
import { CheckoutPage } from './pages/CheckoutPage';

const NAV_GROUPS = [
  {
    label: 'Exchange',
    items: [
      { path: '/app/overview', label: 'Overview', icon: LayoutDashboard },
      { path: '/app/marketplace', label: 'Marketplace', icon: Compass },
      { path: '/app/tasks', label: 'Tasks & Matching', icon: Briefcase },
      { path: '/app/teams', label: 'Team Builder', icon: Users },
      { path: '/app/workspaces', label: 'Workspaces', icon: Workflow },
      { path: '/app/contracts', label: 'Contracts', icon: FileText },
    ],
  },
  {
    label: 'Trust & Money',
    items: [
      { path: '/app/verification', label: 'Verification', icon: ShieldCheck },
      { path: '/app/billing', label: 'Billing & Plans', icon: Receipt },
      { path: '/app/payments', label: 'Payments & Ledger', icon: CreditCard },
      { path: '/app/analytics', label: 'Analytics', icon: BarChart3 },
    ],
  },
  {
    label: 'Operations',
    items: [
      { path: '/app/activity', label: 'Activity & Audit', icon: Activity },
      { path: '/organization', label: 'Organization', icon: Building2 },
      { path: '/developers', label: 'Developers', icon: Code2 },
      { path: '/admin', label: 'Admin Desk', icon: Sliders },
    ],
  },
];

function getInitialRoute(): string {
  const params = new URLSearchParams(window.location.search);
  if (params.get('autostart') === '1') return '/app/overview';
  // Preserve query parameters on hard reload / deep links (e.g. Paystack
  // callback `/billing/checkout?reference=...`, `/app/tasks?new=1`).
  return `${window.location.pathname || '/'}${window.location.search || ''}`;
}

interface PublicCatalog {
  categories: CapabilityCategory[];
  metrics: PublicMetrics;
}

export default function App() {
  const [route, setRoute] = useState<string>(getInitialRoute);
  const [auth, setAuth] = useState<AuthPayload | null>(null);
  const [catalog, setCatalog] = useState<PublicCatalog | null>(null);
  const [state, setState] = useState<MarketplaceState | null>(null);
  const [metrics, setMetrics] = useState<PublicMetrics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [isDark, setIsDark] = useState(true);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [toast, setToast] = useState<{ message: string; tone: 'success' | 'error' } | null>(null);

  const showToast = useCallback((message: string, tone: 'success' | 'error' = 'success') => {
    setToast({ message, tone });
    window.setTimeout(() => setToast(null), 4200);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [nextState, nextMetrics] = await Promise.all([
        apiRequest<MarketplaceState>('/api/v1/state'),
        apiRequest<PublicMetrics>('/api/v1/analytics/public'),
      ]);
      setState(nextState);
      setMetrics(nextMetrics);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuth(null);
        setState(null);
        return;
      }
      throw err;
    }
  }, []);

  // Boot: resolve session, public catalog and (when signed in) tenant state.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [me, cat] = await Promise.all([
          apiRequest<AuthPayload | { authenticated: false }>('/api/v1/auth/me'),
          apiRequest<PublicCatalog>('/api/v1/catalog'),
        ]);
        if (cancelled) return;
        setCatalog(cat);
        if (me && 'authenticated' in me && me.authenticated) {
          setAuth(me);
          const [nextState, nextMetrics] = await Promise.all([
            apiRequest<MarketplaceState>('/api/v1/state'),
            apiRequest<PublicMetrics>('/api/v1/analytics/public'),
          ]);
          if (cancelled) return;
          setState(nextState);
          setMetrics(nextMetrics);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Unable to load MESHWORK control plane');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark);
  }, [isDark]);

  // Listen to SSE live execution updates once authenticated.
  useEffect(() => {
    if (!auth?.authenticated) return;
    const es = new EventSource('/api/v1/events/stream');
    es.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (data?.type && data.type !== 'connected') {
          refresh().catch(() => {});
        }
      } catch {
        // Ignore malformed heartbeats
      }
    };
    return () => es.close();
  }, [auth?.authenticated, refresh]);

  const handleAuthenticated = useCallback(
    async (payload: AuthPayload, redirectTo: string) => {
      setAuth(payload);
      setError('');
      try {
        const [nextState, nextMetrics, cat] = await Promise.all([
          apiRequest<MarketplaceState>('/api/v1/state'),
          apiRequest<PublicMetrics>('/api/v1/analytics/public'),
          apiRequest<PublicCatalog>('/api/v1/catalog'),
        ]);
        setState(nextState);
        setMetrics(nextMetrics);
        setCatalog(cat);
        navigate(redirectTo || '/app/overview');
        showToast(`Signed in as ${payload.user.name} · ${payload.tenant.name}`);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to load your workspace.');
      }
    },
    // navigate is defined below but stable; showToast is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showToast]
  );

  const handleLogout = useCallback(async () => {
    try {
      await apiRequest('/api/v1/auth/logout', { method: 'POST', body: '{}' });
    } catch {
      /* clear client session anyway */
    }
    setAuth(null);
    setState(null);
    navigate('/');
    showToast('Signed out securely.');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showToast]);

  const handleSwitchTenant = useCallback(
    async (tenantId: string) => {
      try {
        const payload = await apiRequest<AuthPayload>('/api/v1/auth/switch-tenant', {
          method: 'POST',
          body: JSON.stringify({ tenantId }),
        });
        setAuth(payload);
        setState(null);
        await refresh();
        showToast(`Switched to ${payload.tenant.name}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Unable to switch organization', 'error');
      }
    },
    [refresh, showToast]
  );

  useEffect(() => {
    const onPop = () => setRoute(window.location.pathname + window.location.search);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((open) => !open);
      } else if (e.key === 'Escape') {
        setNotifOpen(false);
        setMobileMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const navigate = useCallback((nextPath: string) => {
    setRoute(nextPath);
    setMobileMenuOpen(false);
    setNotifOpen(false);
    if (window.location.pathname + window.location.search !== nextPath) {
      window.history.pushState({}, '', nextPath);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  useEffect(() => {
    if (auth?.authenticated && (route === '/login' || route.startsWith('/login?'))) {
      navigate('/app/overview');
    }
  }, [auth?.authenticated, route, navigate]);

  const [pathname, searchStr] = route.split('?');
  const searchParams = new URLSearchParams(searchStr || '');
  const unreadCount = state?.notifications.filter((n) => !n.read).length || 0;

  const markAllRead = async () => {
    await apiRequest('/api/v1/notifications/read-all', { method: 'PATCH' });
    await refresh();
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--mw-color-background-primary)] text-[var(--mw-color-text-secondary)]">
        <div className="flex items-center gap-3 text-sm font-medium">
          <MwBrandGlyph size={24} />
          <span>Loading MESHWORK exchange...</span>
        </div>
      </div>
    );
  }

  // Public landing route (renders from the public catalog without a session)
  if (pathname === '/' || pathname === '') {
    const landingMetrics = catalog?.metrics || metrics;
    const landingCategories = state?.categories || catalog?.categories || [];
    if (!landingMetrics) {
      return (
        <div className="min-h-screen flex items-center justify-center p-6 bg-[var(--mw-color-background-primary)]">
          <div className="max-w-md rounded-[14px] border border-[var(--mw-color-danger)]/40 bg-[var(--mw-color-background-surface)] p-6 space-y-3">
            <h1 className="text-lg font-semibold text-[var(--mw-color-text-primary)]">MESHWORK is temporarily unavailable</h1>
            <p className="text-sm text-[var(--mw-color-text-secondary)]">{error || 'Unable to connect to the exchange.'}</p>
            <button type="button" onClick={() => window.location.reload()} className="px-4 py-2 rounded-[8px] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-sm font-semibold">
              Retry
            </button>
          </div>
        </div>
      );
    }
    return (
      <>
        <LandingPage metrics={landingMetrics} categories={landingCategories} onEnterApp={(r) => navigate(r || '/app/overview')} />
        {toast && (
          <div className="fixed bottom-5 right-5 z-50 px-4 py-3 rounded-[10px] border border-[var(--mw-color-border-strong)] bg-[var(--mw-color-background-surface)] text-xs font-medium text-[var(--mw-color-text-primary)]">
            {toast.message}
          </div>
        )}
      </>
    );
  }

  // Any other route requires an authenticated session.
  if (!auth?.authenticated) {
    const loginRedirect =
      pathname === '/login' ? searchParams.get('next') || '/app/overview' : route;
    return (
      <LoginPage
        redirectTo={loginRedirect}
        onAuthenticated={handleAuthenticated}
        onBackToHome={() => navigate('/')}
      />
    );
  }

  if (error && !state) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6 bg-[var(--mw-color-background-primary)]">
        <div className="max-w-md rounded-[14px] border border-[var(--mw-color-danger)]/40 bg-[var(--mw-color-background-surface)] p-6 space-y-3">
          <h1 className="text-lg font-semibold text-[var(--mw-color-text-primary)]">Workspace unavailable</h1>
          <p className="text-sm text-[var(--mw-color-text-secondary)]">{error}</p>
          <div className="flex gap-2">
            <button type="button" onClick={() => window.location.reload()} className="px-4 py-2 rounded-[8px] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-sm font-semibold">
              Retry
            </button>
            <button type="button" onClick={handleLogout} className="px-4 py-2 rounded-[8px] border border-[var(--mw-color-border-strong)] text-sm font-medium">
              Sign out
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!state || !metrics) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--mw-color-background-primary)] text-[var(--mw-color-text-secondary)]">
        <div className="flex items-center gap-3 text-sm font-medium">
          <MwBrandGlyph size={24} />
          <span>Preparing your workspace...</span>
        </div>
      </div>
    );
  }

  // Checkout return / sandbox simulator (authenticated, reference-scoped)
  if (pathname === '/billing/checkout') {
    return (
      <>
        <CheckoutPage
          reference={searchParams.get('reference') || ''}
          onNavigate={navigate}
          onRefresh={refresh}
          onToast={showToast}
        />
        {toast && (
          <div
            role="status"
            className={`fixed bottom-5 right-5 z-50 max-w-sm px-4 py-3 rounded-[10px] border shadow-xl text-xs font-medium mw-enter ${
              toast.tone === 'error'
                ? 'border-[var(--mw-color-danger)]/60 bg-[var(--mw-color-background-surface)] text-[var(--mw-color-danger)]'
                : 'border-[var(--mw-color-accent-primary)]/60 bg-[var(--mw-color-background-surface)] text-[var(--mw-color-text-primary)]'
            }`}
          >
            {toast.message}
          </div>
        )}
      </>
    );
  }

  // Parse parameterized routes
  const agentMatch = pathname.match(/^\/app\/agents\/([^/]+)$/);
  const taskMatch = pathname.match(/^\/app\/tasks\/([^/]+)$/);
  const wsMatch = pathname.match(/^\/app\/workspaces\/([^/]+)$/);

  const activeNavLabel = (() => {
    if (agentMatch) return 'Agent Profile';
    if (taskMatch) return 'Assignment Details';
    if (wsMatch) return 'Collaboration Workspace';
    for (const group of NAV_GROUPS) {
      const hit = group.items.find((i) => pathname.startsWith(i.path));
      if (hit) return hit.label;
    }
    return 'Overview';
  })();

  const renderMainContent = () => {
    if (agentMatch) {
      return (
        <AgentProfilePage
          agentId={agentMatch[1]}
          state={state}
          onNavigate={navigate}
          onRefresh={refresh}
          onToast={showToast}
        />
      );
    }
    if (pathname === '/app/marketplace') {
      return (
        <MarketplacePage
          state={state}
          initialCategory={searchParams.get('category') || 'all'}
          onNavigate={navigate}
          onRefresh={refresh}
          onToast={showToast}
        />
      );
    }
    if (pathname === '/app/teams') {
      return <TeamsPage state={state} onNavigate={navigate} onRefresh={refresh} onToast={showToast} />;
    }
    if (pathname === '/app/contracts') {
      return <ContractsPage state={state} onNavigate={navigate} onRefresh={refresh} onToast={showToast} />;
    }
    if (pathname === '/app/activity') {
      return <ActivityPage state={state} onNavigate={navigate} onRefresh={refresh} onToast={showToast} />;
    }
    if (pathname === '/app/tasks' || taskMatch) {
      return (
        <TasksPage
          state={state}
          selectedTaskId={taskMatch?.[1]}
          openCreateInitially={searchParams.get('new') === '1'}
          onNavigate={navigate}
          onRefresh={refresh}
          onToast={showToast}
        />
      );
    }
    if (pathname === '/app/workspaces' || wsMatch) {
      return (
        <WorkspacePage
          state={state}
          workspaceId={wsMatch?.[1]}
          onNavigate={navigate}
          onRefresh={refresh}
          onToast={showToast}
        />
      );
    }
    if (pathname === '/app/verification') {
      return (
        <VerificationPage
          state={state}
          onRefresh={refresh}
          onToast={showToast}
          onNavigate={navigate}
        />
      );
    }
    if (pathname === '/app/billing') {
      return (
        <BillingPage
          state={state}
          initialPlanId={searchParams.get('plan') || undefined}
          onRefresh={refresh}
          onNavigate={navigate}
          onToast={showToast}
        />
      );
    }
    if (pathname === '/app/payments') {
      return (
        <PaymentsPage
          state={state}
          onRefresh={refresh}
          onToast={showToast}
          onNavigate={navigate}
        />
      );
    }
    if (pathname === '/app/analytics') {
      return <AnalyticsPage state={state} />;
    }
    if (pathname === '/organization') {
      return <OrganizationPage state={state} onRefresh={refresh} onToast={showToast} />;
    }
    if (pathname === '/developers') {
      return <DevelopersPage state={state} onNavigate={navigate} onRefresh={refresh} onToast={showToast} />;
    }
    if (pathname === '/admin') {
      return <AdminPage state={state} onRefresh={refresh} onToast={showToast} />;
    }
    return <OverviewPage state={state} onNavigate={navigate} />;
  };

  return (
    <div className="min-h-screen flex bg-[var(--mw-color-background-primary)] text-[var(--mw-color-text-primary)]">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex flex-col w-[248px] shrink-0 border-r border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] sticky top-0 h-screen">
        <div className="h-[64px] px-5 flex items-center border-b border-[var(--mw-color-border-subtle)]">
          <button
            type="button"
            onClick={() => navigate('/')}
            className="inline-flex items-center gap-2.5 text-base font-bold tracking-tight font-display text-[var(--mw-color-text-primary)]"
          >
            <MwBrandGlyph size={20} />
            <span>MESHWORK</span>
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-5 space-y-6" aria-label="Workspace navigation">
          {NAV_GROUPS.map((group) => (
            <div key={group.label} className="space-y-1">
              <p className="px-3 pb-1 text-[11px] font-medium text-[var(--mw-color-text-muted)]">
                {group.label}
              </p>
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = pathname === item.path || pathname.startsWith(`${item.path}/`);
                return (
                  <button
                    key={item.path}
                    type="button"
                    onClick={() => navigate(item.path)}
                    className={`relative w-full flex items-center gap-2.5 px-3 py-2 rounded-[8px] text-[13px] font-medium transition-all whitespace-nowrap ${
                      active
                        ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)]'
                        : 'text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)] hover:bg-[var(--mw-color-background-surface)]'
                    }`}
                  >
                    {active && (
                      <span
                        aria-hidden="true"
                        className="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-full bg-[var(--mw-color-accent-primary)]"
                      />
                    )}
                    <Icon
                      className={`w-4 h-4 shrink-0 transition-colors ${
                        active ? 'text-[var(--mw-color-accent-primary)]' : 'text-[var(--mw-color-text-muted)]'
                      }`}
                    />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="p-4 border-t border-[var(--mw-color-border-subtle)] text-xs space-y-2">
          <div>
            <p className="font-medium text-[var(--mw-color-text-primary)] truncate">{state.organization.name}</p>
            <p className="text-[var(--mw-color-text-muted)] truncate">
              {state.organization.plan} · {state.organization.defaultResidency} Residency
            </p>
          </div>
          {auth && (
            <div className="rounded-[9px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-2.5 space-y-2">
              <div className="min-w-0">
                <p className="font-medium text-[var(--mw-color-text-primary)] truncate">{auth.user.name}</p>
                <p className="text-[11px] text-[var(--mw-color-text-muted)] truncate">{auth.user.email}</p>
                <p className="text-[10px] text-[var(--mw-color-text-muted)] truncate">{auth.role} · {auth.tenant.name}</p>
              </div>
              {auth.memberships.length > 1 && (
                <select
                  aria-label="Switch organization workspace"
                  value={auth.tenant.id}
                  onChange={(e) => handleSwitchTenant(e.target.value)}
                  className="w-full h-[30px] px-2 rounded-[6px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-[11px]"
                >
                  {auth.memberships.map((m) => (
                    <option key={m.tenantId} value={m.tenantId}>{m.tenantName} · {m.role}</option>
                  ))}
                </select>
              )}
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => navigate('/app/billing')}
                  className="text-[11px] font-medium text-[var(--mw-color-accent-primary)] hover:underline whitespace-nowrap"
                >
                  Manage plan
                </button>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-danger)]"
                >
                  <LogOut className="w-3 h-3" /> Sign out
                </button>
              </div>
            </div>
          )}
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-black/60" onClick={() => setMobileMenuOpen(false)} />
          <div className="relative w-[264px] max-w-[85vw] h-full bg-[var(--mw-color-background-inset)] border-r border-[var(--mw-color-border-subtle)] flex flex-col">
            <div className="h-[60px] px-4 flex items-center justify-between border-b border-[var(--mw-color-border-subtle)]">
              <button
                type="button"
                onClick={() => navigate('/')}
                className="inline-flex items-center gap-2 font-display font-bold"
              >
                <MwBrandGlyph size={20} />
                <span>MESHWORK</span>
              </button>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close navigation menu"
                className="p-2 text-[var(--mw-color-text-muted)]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 overflow-y-auto p-3 space-y-5">
              {NAV_GROUPS.map((group) => (
                <div key={group.label} className="space-y-1">
                  <p className="px-3 text-[11px] font-medium text-[var(--mw-color-text-muted)]">{group.label}</p>
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    const active = pathname === item.path || pathname.startsWith(`${item.path}/`);
                    return (
                      <button
                        key={item.path}
                        type="button"
                        onClick={() => navigate(item.path)}
                        className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-[8px] text-sm font-medium ${
                          active
                            ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)]'
                            : 'text-[var(--mw-color-text-secondary)]'
                        }`}
                      >
                        <Icon className="w-4 h-4 shrink-0" />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>
          </div>
        </div>
      )}

      {/* Main Content Shell */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="sticky top-0 z-30 h-[64px] px-4 sm:px-8 border-b border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-primary)]/95 backdrop-blur-md flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-2 -ml-2 rounded-[8px] text-[var(--mw-color-text-secondary)] hover:bg-[var(--mw-color-background-elevated)]"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-xs sm:text-sm min-w-0">
              <button
                type="button"
                onClick={() => navigate('/app/overview')}
                className="text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)] hidden sm:inline whitespace-nowrap"
              >
                Exchange
              </button>
              <span className="text-[var(--mw-color-text-muted)] hidden sm:inline">/</span>
              <span className="font-semibold text-[var(--mw-color-text-primary)] truncate">
                {activeNavLabel}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 relative">
            <button
              type="button"
              onClick={() => setCmdOpen(true)}
              aria-label="Open quick command palette"
              className="mw-press h-[34px] px-2.5 sm:px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)] hover:border-[var(--mw-color-border-strong)] transition-colors inline-flex items-center gap-2 text-xs"
            >
              <Search className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden md:inline whitespace-nowrap">Jump to…</span>
              <kbd className="mw-kbd hidden md:inline-flex">⌘K</kbd>
            </button>

            <button
              type="button"
              onClick={() => setIsDark((d) => !d)}
              aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
              className="mw-press p-2 rounded-[8px] border border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)] hover:bg-[var(--mw-color-background-elevated)] transition-colors"
            >
              {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>

            <button
              type="button"
              onClick={() => setNotifOpen((o) => !o)}
              aria-label={`Notifications (${unreadCount} unread)`}
              className="mw-press relative p-2 rounded-[8px] border border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)] hover:bg-[var(--mw-color-background-elevated)] transition-colors"
            >
              <Bell className="w-4 h-4" />
              {unreadCount > 0 && (
                <span className="absolute -top-1 -right-1 min-w-[16px] h-[16px] px-1 rounded-full bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-[10px] font-bold flex items-center justify-center tabular-nums">
                  {unreadCount}
                </span>
              )}
            </button>

            {notifOpen && (
              <>
                <div className="fixed inset-0 z-30" onClick={() => setNotifOpen(false)} aria-hidden="true" />
                <div className="absolute right-0 top-[46px] w-[320px] max-w-[90vw] rounded-[14px] border border-[var(--mw-color-border-strong)] bg-[var(--mw-color-background-surface)] shadow-xl overflow-hidden z-40 mw-enter">
                  <div className="px-4 py-3 border-b border-[var(--mw-color-border-subtle)] flex items-center justify-between">
                    <span className="text-xs font-semibold">Notifications</span>
                    <button
                      type="button"
                      onClick={markAllRead}
                      className="text-[11px] text-[var(--mw-color-accent-primary)] hover:underline"
                    >
                      Mark all read
                    </button>
                  </div>
                  <div className="divide-y divide-[var(--mw-color-border-subtle)] max-h-[300px] overflow-y-auto">
                    {state.notifications.map((n) => (
                      <button
                        key={n.id}
                        type="button"
                        onClick={() => navigate(n.targetRoute)}
                        className="w-full text-left px-4 py-3 hover:bg-[var(--mw-color-background-elevated)]/50 space-y-1 transition-colors"
                      >
                        <div className="flex items-center gap-2">
                          {!n.read && <span className="w-1.5 h-1.5 rounded-full bg-[var(--mw-color-accent-primary)] shrink-0" />}
                          <p className={`text-xs font-medium truncate ${n.read ? 'text-[var(--mw-color-text-secondary)]' : 'text-[var(--mw-color-text-primary)]'}`}>
                            {n.title}
                          </p>
                        </div>
                        <p className="text-[11px] text-[var(--mw-color-text-muted)] line-clamp-2">{n.body}</p>
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        </header>

        <main className="flex-1 w-full max-w-[1320px] mx-auto px-4 sm:px-8 py-6 sm:py-8">
          {renderMainContent()}
        </main>
      </div>

      {/* ⌘K Command Palette */}
      <MwCommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        state={state}
        isDark={isDark}
        onToggleTheme={() => setIsDark((d) => !d)}
        onNavigate={navigate}
      />

      {/* Transient Feedback Toast */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 max-w-sm px-4 py-3 rounded-[10px] border shadow-xl text-xs font-medium mw-enter ${
            toast.tone === 'error'
              ? 'border-[var(--mw-color-danger)]/60 bg-[var(--mw-color-background-surface)] text-[var(--mw-color-danger)]'
              : 'border-[var(--mw-color-accent-primary)]/60 bg-[var(--mw-color-background-surface)] text-[var(--mw-color-text-primary)]'
          }`}
        >
          {toast.message}
        </div>
      )}
    </div>
  );
}
