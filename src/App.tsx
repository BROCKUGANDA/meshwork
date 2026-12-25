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
import { getBillingPlan, planIdFromOrgPlan, trialActive } from './domain/billing';
import { ApiError, apiRequest } from './lib/api';
import { friendlyError } from './lib/friendlyError';
import { LoginPage, type AuthPayload } from './pages/LoginPage';
import { MwBrandGlyph } from './components/mw/MwMarks';
import { MwCommandPalette } from './components/mw/MwCommandPalette';
import { MwErrorBoundary } from './components/mw/MwErrorBoundary';
import { MwLoadingBoundary, MwLoadingSkeleton, MwSkeletonRow, MwSkeletonRows } from './components/mw/MwLoadingBoundary';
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
import { ForgotPasswordPage } from './pages/ForgotPasswordPage';
import { ResetPasswordPage } from './pages/ResetPasswordPage';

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

function getInitialTheme(): boolean {
  try {
    const stored = localStorage.getItem('meshwork-theme');
    if (stored === 'dark') return true;
    if (stored === 'light') return false;
  } catch {
    // Storage blocked; fall through to the OS preference below.
  }
  try {
    // Brand default is dark (MESHWORK espresso) unless the user stored an
    // explicit light choice; OS preference no longer overrides the brand.
    return true;
  } catch {
    return true;
  }
}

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

/** Props serialized next to a server-rendered marketing page (SSR hydration). */
interface SsrLanding {
  metrics: PublicMetrics;
  categories: CapabilityCategory[];
}

function AppRoot({ ssrLanding }: { ssrLanding?: SsrLanding | null }) {
  const [route, setRoute] = useState<string>(getInitialRoute);
  const [auth, setAuth] = useState<AuthPayload | null>(null);
  const [catalog, setCatalog] = useState<PublicCatalog | null>(
    ssrLanding ? { categories: ssrLanding.categories, metrics: ssrLanding.metrics } : null
  );
  const [state, setState] = useState<MarketplaceState | null>(null);
  const [metrics, setMetrics] = useState<PublicMetrics | null>(null);
  // SSR marketing pages hydrate with the server-rendered tree already painted,
  // so the boot spinner must not replace it before hydration settles.
  const [loading, setLoading] = useState(!ssrLanding);
  const [error, setError] = useState('');
  const [isDark, setIsDark] = useState(getInitialTheme());
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [toast, setToast] = useState<{ message: string; tone: 'success' | 'error' } | null>(null);
  const [trialTick, setTrialTick] = useState(Date.now());
  const [sseDisconnected, setSseDisconnected] = useState(false);
  const [sseRetryKey, setSseRetryKey] = useState(0);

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
        if (!cancelled) setError(friendlyError(err, 'Unable to load MESHWORK control plane'));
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
    try {
      const stored = localStorage.getItem('meshwork-theme');
      const noStored = stored !== 'dark' && stored !== 'light';
      // Only persist an explicit choice: an untouched OS preference must keep
      // following the system until the user toggles.
      if (!noStored || isDark !== getInitialTheme()) {
        localStorage.setItem('meshwork-theme', isDark ? 'dark' : 'light');
      }
    } catch {
      /* storage blocked; theme still applies for this session */
    }
    document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) themeMeta.setAttribute('content', isDark ? '#0B0908' : '#F5F2EE');
  }, [isDark]);

  // Refresh the trial countdown label once a minute while a trial window exists.
  useEffect(() => {
    if (!state?.organization?.trialEndsAt) return;
    const timer = window.setInterval(() => setTrialTick(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [state?.organization?.trialEndsAt]);

  // Listen to SSE live execution updates once authenticated.
  // Bounded reconnect with backoff, one debounced resync refresh per burst, and a
  // resync call whenever the stream comes back after an error.
  useEffect(() => {
    if (!auth?.authenticated) return;
    let es: EventSource | null = null;
    let closed = false;
    let attempts = 0;
    const MAX_RECONNECT_ATTEMPTS = 6;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let resyncOnOpen = false;

    const debouncedRefresh = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        refresh().catch(() => {});
      }, 400);
    };

    const stop = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      if (es) {
        try {
          es.close();
        } catch {
          /* already dead */
        }
        es = null;
      }
    };

    const open = () => {
      es = new EventSource('/api/v1/events/stream');
      es.onopen = () => {
        attempts = 0;
        setSseDisconnected(false);
        if (resyncOnOpen) {
          resyncOnOpen = false;
          debouncedRefresh();
        }
      };
      es.onmessage = (evt) => {
        try {
          const data = JSON.parse(evt.data);
          if (data?.type && data.type !== 'connected') {
            debouncedRefresh();
          }
        } catch {
          // Ignore malformed heartbeats
        }
      };
      es.onerror = () => {
        if (!auth?.authenticated || closed) {
          stop();
          return;
        }
        attempts += 1;
        if (attempts >= MAX_RECONNECT_ATTEMPTS) {
          // Give up reconnecting until the session reloads or refreshes state;
          // never retry forever against a dead or 401 endpoint.
          setSseDisconnected(true);
          stop();
          return;
        }
        resyncOnOpen = true;
        stop();
        const backoff = Math.min(1000 * 2 ** (attempts - 1), 10000);
        reconnectTimer = setTimeout(() => {
          if (!closed && auth?.authenticated) open();
        }, backoff);
      };
    };
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (closed || !auth?.authenticated) return;
      if (es && es.readyState !== EventSource.CLOSED) return;
      attempts = 0;
      resyncOnOpen = true;
      open();
    };
    window.addEventListener('visibilitychange', onVisible);
    open();
    return () => {
      closed = true;
      window.removeEventListener('visibilitychange', onVisible);
      stop();
    };
  }, [auth?.authenticated, refresh, sseRetryKey]);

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
        setError(friendlyError(err, 'Unable to load your workspace.'));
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
        showToast(friendlyError(err, 'Unable to switch organization'), 'error');
        // Surface the failure so the spinner branch is never permanent: the
        // `error && !state` retry screen replaces it.
        setError(friendlyError(err, 'Unable to switch organization'));
      }
    },
    [refresh, showToast, setError]
  );

  useEffect(() => {
    const onPop = () => setRoute(window.location.pathname + window.location.search);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Normalize trailing-slash deep links (and bare /app) without adding history
  // entries, so unknown-route matching never sees them as 404s.
  useEffect(() => {
    const raw = window.location.pathname;
    if (raw.length > 1 && raw.endsWith('/')) {
      const stripped = raw.replace(/\/+$/, '') || '/';
      window.history.replaceState({}, '', stripped + window.location.search);
      setRoute(stripped + window.location.search);
      return;
    }
    if (raw === '/app') {
      window.history.replaceState({}, '', '/app/overview' + window.location.search);
      setRoute('/app/overview' + window.location.search);
    }
  }, [route]);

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
  // Trailing slashes normalized for matching; the URL itself is corrected by the
  // redirect below so bookmarks like /app/tasks/ keep working.
  const normPathname = pathname.length > 1 && pathname.endsWith('/') ? pathname.replace(/\/+$/, '') : pathname;
  const searchParams = new URLSearchParams(searchStr || '');
  const unreadCount = state?.notifications.filter((n) => !n.read).length || 0;

  const markAllRead = async () => {
    await apiRequest('/api/v1/notifications/read-all', { method: 'PATCH' });
    await refresh();
  };

  if (loading) {
    return <MwLoadingSkeleton title="Loading MESHWORK exchange…" subtitle="Waking the exchange control plane" rows={8} />;
  }

  // Public landing route (renders from the public catalog without a session).
  // A hydrated SSR marketing page (/pricing is server-rendered for crawlers)
  // keeps its server-rendered tree on the client too, so hydration matches.
  const isSsrLanding = Boolean(ssrLanding) && normPathname === '/pricing';
  if (pathname === '/' || pathname === '' || isSsrLanding) {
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
      <MwErrorBoundary name="landing">
        <LandingPage metrics={landingMetrics} categories={landingCategories} onEnterApp={(r) => navigate(r || '/app/overview')} />
        {toast && (
          <div className="fixed bottom-5 right-5 z-50 px-4 py-3 rounded-[10px] border border-[var(--mw-color-border-strong)] bg-[var(--mw-color-background-surface)] text-xs font-medium text-[var(--mw-color-text-primary)]">
            {toast.message}
          </div>
        )}
      </MwErrorBoundary>
    );
  }

  if (normPathname === '/forgot-password') {
    return (
      <MwErrorBoundary name="forgot-password">
        <ForgotPasswordPage />
      </MwErrorBoundary>
    );
  }

  if (normPathname === '/reset-password') {
    return (
      <MwErrorBoundary name="reset-password">
        <ResetPasswordPage />
      </MwErrorBoundary>
    );
  }

  // Any other route requires an authenticated session.
  if (!auth?.authenticated) {
    const loginRedirect =
      normPathname === '/login' ? searchParams.get('next') || '/app/overview' : route;
    return (
      <MwErrorBoundary name="login">
        <LoginPage
          redirectTo={loginRedirect}
          onAuthenticated={handleAuthenticated}
          onBackToHome={() => navigate('/')}
          onToast={showToast}
          initialMode={normPathname === '/register' ? 'register' : undefined}
        />
      </MwErrorBoundary>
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
      <MwLoadingSkeleton
        title="Preparing your workspace…"
        subtitle="Loading tenant state, ledger and live exchange data"
        rows={8}
      />
    );
  }

  // Checkout return / sandbox simulator (authenticated, reference-scoped)
  if (normPathname === '/billing/checkout') {
    return (
      <MwErrorBoundary name="checkout">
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
      </MwErrorBoundary>
    );
  }

  // Parse parameterized routes
  const agentMatch = normPathname.match(/^\/app\/agents\/([^/]+)$/);
  const taskMatch = normPathname.match(/^\/app\/tasks\/([^/]+)$/);
  const wsMatch = normPathname.match(/^\/app\/workspaces\/([^/]+)$/);

  const activeNavLabel = (() => {
    if (agentMatch) return 'Agent Profile';
    if (taskMatch) return 'Assignment Details';
    if (wsMatch) return 'Collaboration Workspace';
    for (const group of NAV_GROUPS) {
      const hit = group.items.find((i) => normPathname === i.path || normPathname.startsWith(`${i.path}/`));
      if (hit) return hit.label;
    }
    return 'Not found';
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
    if (normPathname === '/app/marketplace') {
      return (
        <MwLoadingBoundary name="Marketplace" rows={10} fallback={<div className="space-y-6 sm:space-y-8 mw-enter min-w-0"><div className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4"><MwSkeletonRows rows={10} rowHeight="20px" /></div></div>}>
          <MarketplacePage
            state={state}
            initialCategory={searchParams.get('category') || 'all'}
            onNavigate={navigate}
            onRefresh={refresh}
            onToast={showToast}
          />
        </MwLoadingBoundary>
      );
    }
    if (normPathname === '/app/teams') {
      return <TeamsPage state={state} onNavigate={navigate} onRefresh={refresh} onToast={showToast} />;
    }
    if (normPathname === '/app/contracts') {
      return <ContractsPage state={state} onNavigate={navigate} onRefresh={refresh} onToast={showToast} />;
    }
    if (normPathname === '/app/activity') {
      return <ActivityPage state={state} onNavigate={navigate} onRefresh={refresh} onToast={showToast} />;
    }
    if (normPathname === '/app/tasks' || taskMatch) {
      return (
        <MwLoadingBoundary name="Tasks" rows={8} fallback={<div className="space-y-6 mw-enter"><div className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4"><MwSkeletonRows rows={8} rowHeight="20px" /></div></div>}>
          <TasksPage
            state={state}
            selectedTaskId={taskMatch?.[1]}
            openCreateInitially={searchParams.get('new') === '1'}
            onNavigate={navigate}
            onRefresh={refresh}
            onToast={showToast}
          />
        </MwLoadingBoundary>
      );
    }
    if (normPathname === '/app/workspaces' || wsMatch) {
      return (
        <MwLoadingBoundary name="Workspace" rows={8} fallback={<div className="space-y-6 mw-enter"><div className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4"><MwSkeletonRows rows={8} rowHeight="20px" /></div></div>}>
          <WorkspacePage
            state={state}
            workspaceId={wsMatch?.[1]}
            onNavigate={navigate}
            onRefresh={refresh}
            onToast={showToast}
          />
        </MwLoadingBoundary>
      );
    }
    if (normPathname === '/app/verification') {
      return (
        <VerificationPage
          state={state}
          onRefresh={refresh}
          onToast={showToast}
          onNavigate={navigate}
        />
      );
    }
    if (normPathname === '/app/billing') {
      return (
        <MwLoadingBoundary name="Billing" rows={6} fallback={<div className="space-y-6 sm:space-y-8 mw-enter min-w-0"><div className="grid sm:grid-cols-3 gap-4"><MwSkeletonRow height="144px" className="rounded-[14px]" /><MwSkeletonRow height="144px" className="rounded-[14px]" /><MwSkeletonRow height="144px" className="rounded-[14px]" /></div><div className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4"><MwSkeletonRows rows={6} rowHeight="20px" /></div></div>}>
          <BillingPage
            state={state}
            initialPlanId={searchParams.get('plan') || undefined}
            initialInterval={searchParams.get('interval') === 'annual' ? 'annual' : undefined}
            onRefresh={refresh}
            onNavigate={navigate}
            onToast={showToast}
          />
        </MwLoadingBoundary>
      );
    }
    if (normPathname === '/app/payments') {
      return (
        <PaymentsPage
          state={state}
          onRefresh={refresh}
          onToast={showToast}
          onNavigate={navigate}
        />
      );
    }
    if (normPathname === '/app/analytics') {
      return <AnalyticsPage state={state} />;
    }
    if (normPathname === '/organization') {
      return <OrganizationPage state={state} onRefresh={refresh} onToast={showToast} />;
    }
    if (normPathname === '/developers') {
      return <DevelopersPage state={state} onNavigate={navigate} onRefresh={refresh} onToast={showToast} />;
    }
    if (normPathname === '/admin') {
      return <AdminPage state={state} onRefresh={refresh} onToast={showToast} />;
    }
    if (normPathname === '/app/overview') {
      return (
        <MwLoadingBoundary name="Overview" rows={10} fallback={<div className="space-y-6 sm:space-y-8 mw-enter min-w-0"><div className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4"><MwSkeletonRows rows={10} rowHeight="20px" /></div></div>}>
          <OverviewPage state={state} onNavigate={navigate} />
        </MwLoadingBoundary>
      );
    }
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] gap-3 text-center px-4">
        <h2 className="text-lg font-semibold text-[var(--mw-color-text-primary)]">Page not found</h2>
        <p className="text-sm text-[var(--mw-color-text-secondary)]">
          The workspace page <span className="font-mono-tech break-all">{normPathname}</span> does not exist.
        </p>
        <button
          type="button"
          onClick={() => navigate('/app/overview')}
          className="px-4 py-2 rounded-[8px] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-sm font-semibold"
        >
          Back to Overview
        </button>
      </div>
    );
  };

  const trialRemainingLabel = (endsAt: string, now: number = Date.now()): string => {
    const ms = new Date(endsAt).getTime() - now;
    if (!Number.isFinite(ms) || ms <= 0) return 'less than a minute';
    const days = Math.floor(ms / 86_400_000);
    const hours = Math.floor((ms % 86_400_000) / 3_600_000);
    const minutes = Math.floor((ms % 3_600_000) / 60_000);
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${minutes}m`;
    if (minutes > 0) return `${minutes}m`;
    return 'less than a minute';
  };

  const trialUpgradeBanner = (() => {
    if (!state) return null;
    const org = state.organization;
    if (!org?.trialStartAt || !org?.trialEndsAt) return null;
    if (Date.now() < new Date(org.trialEndsAt).getTime()) return null;
    const paid = (state.subscriptions || []).some((s) => {
      if (s.status !== 'active') return false;
      const plan = getBillingPlan(planIdFromOrgPlan(s.planId || ''));
      return Boolean(plan && plan.monthlyPriceUsd > 0);
    });
    if (paid) return null;
    return true;
  })();

  const trialCountdownBanner = (() => {
    if (!state) return null;
    const org = state.organization;
    if (!org?.trialStartAt || !org?.trialEndsAt) return null;
    if (!trialActive({ organization: org })) return null;
    const paid = (state.subscriptions || []).some((s) => {
      if (s.status !== 'active') return false;
      const plan = getBillingPlan(planIdFromOrgPlan(s.planId || ''));
      return Boolean(plan && plan.monthlyPriceUsd > 0);
    });
    if (paid) return null;
    return true;
  })();

  return (
    <MwErrorBoundary name="workspace">
      {trialUpgradeBanner && (
        <div className="w-full bg-[var(--mw-color-danger)]/10 border-b border-[var(--mw-color-danger)]/30 px-4 py-2.5 text-xs font-medium text-[var(--mw-color-text-primary)] flex items-center justify-center gap-3 flex-wrap">
          <span>Your 2-day trial has ended — upgrade to keep access to live collaboration.</span>
          <button
            type="button"
            onClick={() => navigate('/app/billing?plan=enterprise_growth')}
            className="px-2.5 py-1 rounded-[8px] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-[11px] font-semibold"
          >
            Upgrade now
          </button>
        </div>
      )}
      {trialCountdownBanner && (
        <div className="w-full bg-[var(--mw-color-accent-primary)]/10 border-b border-[var(--mw-color-accent-primary)]/30 px-4 py-2 text-xs font-medium text-[var(--mw-color-text-primary)] flex items-center justify-center gap-3 flex-wrap">
          <span>Your 2-day trial ends in {trialRemainingLabel(state?.organization.trialEndsAt || '', trialTick)} — upgrade anytime to keep access.</span>
          <button
            type="button"
            onClick={() => navigate('/app/billing?plan=enterprise_growth')}
            className="px-2.5 py-1 rounded-[8px] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-[11px] font-semibold"
          >
            Upgrade now
          </button>
        </div>
      )}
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
              className="lg:hidden p-2 -ml-2 min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-[8px] text-[var(--mw-color-text-secondary)] hover:bg-[var(--mw-color-background-elevated)]"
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
              className="mw-press min-w-[44px] min-h-[44px] px-2.5 sm:px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)] hover:border-[var(--mw-color-border-strong)] transition-colors inline-flex items-center justify-center gap-2 text-xs"
            >
              <Search className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden md:inline whitespace-nowrap">Jump to…</span>
              <kbd className="mw-kbd hidden md:inline-flex">⌘K</kbd>
            </button>

            <button
              type="button"
              onClick={() => setIsDark((d) => !d)}
              aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
              className="mw-press p-2 min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-[8px] border border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)] hover:bg-[var(--mw-color-background-elevated)] transition-colors"
            >
              {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>

            <button
              type="button"
              onClick={() => setNotifOpen((o) => !o)}
              aria-label={`Notifications (${unreadCount} unread)`}
              className="mw-press relative p-2 min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-[8px] border border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)] hover:bg-[var(--mw-color-background-elevated)] transition-colors"
            >
              <Bell className="w-4 h-4" />
              {unreadCount > 0 && (
                <span className="absolute top-0 right-0 min-w-[16px] h-[16px] max-w-[20px] px-1 rounded-full bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-[10px] font-bold flex items-center justify-center tabular-nums overflow-hidden text-ellipsis whitespace-nowrap">
                  {unreadCount > 99 ? '99+' : unreadCount}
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

        {state && state.subscriptions.some((s) => s.status === 'past_due') && (
          <div className="mx-4 sm:mx-8 mt-4 rounded-[10px] border border-[var(--mw-color-danger)]/40 bg-[var(--mw-color-danger)]/10 px-4 py-2.5 flex items-center justify-between gap-3 text-xs sm:text-sm">
            <span className="text-[var(--mw-color-danger)] font-medium">
              Payment failed - update card or lose access
            </span>
            <button
              type="button"
              onClick={() => navigate('/app/billing')}
              className="mw-press rounded-[8px] border border-[var(--mw-color-danger)] px-3 py-1.5 text-[var(--mw-color-danger)] font-medium hover:bg-[var(--mw-color-danger)]/10 transition-colors"
            >
              Update billing
            </button>
          </div>
        )}

        {sseDisconnected && auth?.authenticated && (
          <div className="mx-4 sm:mx-8 mt-4 rounded-[10px] border border-[var(--mw-color-danger)]/40 bg-[var(--mw-color-danger)]/10 px-4 py-2.5 flex items-center justify-between gap-3 text-xs sm:text-sm">
            <span className="text-[var(--mw-color-danger)] font-medium">
              Live updates disconnected — reconnecting stopped after repeated failures.
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setSseRetryKey((k) => k + 1)}
                className="mw-press rounded-[8px] border border-[var(--mw-color-danger)] px-3 py-1.5 text-[var(--mw-color-danger)] font-medium hover:bg-[var(--mw-color-danger)]/10 transition-colors"
              >
                Reconnect
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="mw-press rounded-[8px] border border-[var(--mw-color-danger)] px-3 py-1.5 text-[var(--mw-color-danger)] font-medium hover:bg-[var(--mw-color-danger)]/10 transition-colors"
              >
                Reload
              </button>
            </div>
          </div>
        )}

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
        onToast={showToast}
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
    </MwErrorBoundary>
  );
}

/**
 * Global catch-all boundary around the whole control plane: any render error
 * anywhere below (router shell, page-level boundaries, fallbacks) falls back to
 * the branded MESHWORK error card instead of a white blank screen.
 */
export default function App({ ssrLanding }: { ssrLanding?: SsrLanding | null }) {
  return (
    <MwErrorBoundary name="control plane">
      <AppRoot ssrLanding={ssrLanding ?? null} />
    </MwErrorBoundary>
  );
}
