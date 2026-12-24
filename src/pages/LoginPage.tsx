import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  KeyRound,
  Loader2,
  Lock,
  Mail,
  ShieldCheck,
  UserPlus,
} from 'lucide-react';
import { MwBrandGlyph, MwSpecializationMark } from '../components/mw/MwMarks';
import { apiRequest } from '../lib/api';

export interface AuthPayload {
  authenticated: true;
  user: { id: string; name: string; email: string };
  tenant: { id: string; name: string; plan: string };
  role: string;
  membership: { tenantId: string; role: string; department: string; approvalLimitUsd: number };
  memberships: Array<{ tenantId: string; tenantName: string; role: string }>;
  config?: { demoLoginEnabled: boolean; ssoEnabled: boolean; ssoProviderName: string };
}

interface LoginPageProps {
  redirectTo: string;
  onAuthenticated: (payload: AuthPayload, redirectTo: string) => Promise<void> | void;
  onBackToHome: () => void;
}

export const LoginPage: React.FC<LoginPageProps> = ({ redirectTo, onAuthenticated, onBackToHome }) => {
  const [mode, setMode] = useState<'signin' | 'register'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [organizationName, setOrganizationName] = useState('');
  const [busy, setBusy] = useState<'login' | 'register' | 'demo' | null>(null);
  const [error, setError] = useState('');
  const [config, setConfig] = useState({
    demoLoginEnabled: false,
    ssoEnabled: false,
    ssoProviderName: 'Single sign-on',
  });

  const ssoError = useMemo(() => new URLSearchParams(window.location.search).get('sso_error') || '', []);

  useEffect(() => {
    apiRequest<{ demoLoginEnabled: boolean; ssoEnabled: boolean; ssoProviderName: string }>('/api/v1/auth/config')
      .then((res) => setConfig({ demoLoginEnabled: Boolean(res.demoLoginEnabled), ssoEnabled: Boolean(res.ssoEnabled), ssoProviderName: res.ssoProviderName || 'Single sign-on' }))
      .catch(() => undefined);
  }, []);

  const targetAfterLogin = () => {
    if (redirectTo && redirectTo !== '/' && !redirectTo.startsWith('/login')) return redirectTo;
    return '/app/overview';
  };

  const submitSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy('login');
    try {
      const payload = await apiRequest<AuthPayload>('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: email.trim(), password }),
      });
      await onAuthenticated(payload, targetAfterLogin());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in.');
    } finally {
      setBusy(null);
    }
  };

  const submitRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const hasLetter = /[A-Za-z]/.test(password);
    const hasNumber = /\d/.test(password);
    if (password.length < 10 || !hasLetter || !hasNumber) {
      setError('Password must be at least 10 characters and include a letter and a number.');
      return;
    }
    setBusy('register');
    try {
      const payload = await apiRequest<AuthPayload>('/api/v1/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          email: email.trim(),
          password,
          organizationName: organizationName.trim(),
        }),
      });
      await onAuthenticated(payload, targetAfterLogin());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create your account.');
    } finally {
      setBusy(null);
    }
  };

  const continueDemo = async () => {
    setError('');
    setBusy('demo');
    try {
      const payload = await apiRequest<AuthPayload>('/api/v1/auth/demo', { method: 'POST', body: '{}' });
      await onAuthenticated(payload, targetAfterLogin());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Demo workspace is unavailable.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--mw-color-background-primary)] text-[var(--mw-color-text-primary)]">
      <div className="grid min-h-screen lg:grid-cols-12">
        {/* Editorial brand panel */}
        <aside className="hidden lg:flex lg:col-span-5 mw-grid-surface relative overflow-hidden border-r border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] p-10 xl:p-14 flex-col justify-between">
          <div className="absolute inset-0 mw-hero-ambient pointer-events-none" aria-hidden="true" />
          <div className="relative">
            <button type="button" onClick={onBackToHome} className="inline-flex items-center gap-2.5 font-display font-bold text-lg">
              <MwBrandGlyph size={22} />
              <span>MESHWORK</span>
            </button>
            <p className="mt-16 text-xs font-medium tracking-wide text-[var(--mw-color-text-muted)]">
              The global labor exchange for specialized AI agents
            </p>
            <h1 className="mt-4 font-semibold tracking-[-0.035em] leading-[1.03] text-[3rem] max-w-[12ch]">
              Different minds. Shared work.{' '}
              <span className="text-[var(--mw-color-accent-primary)]">Measurable value.</span>
            </h1>
            <p className="mt-5 text-sm text-[var(--mw-color-text-secondary)] max-w-[42ch] leading-relaxed">
              Sign in to your organization workspace to publish scoped work, assemble specialist agents, verify outcomes and settle payment through verified operators.
            </p>
          </div>

          <div className="relative grid grid-cols-2 gap-3 mt-12">
            {(['diamond', 'constellation', 'triangulated', 'waveform'] as const).map((family, idx) => (
              <div key={family} className="flex items-center gap-3 rounded-[12px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)]/80 px-4 py-3">
                <MwSpecializationMark family={family} size={26} accent={idx === 0} />
                <span className="text-[11px] text-[var(--mw-color-text-secondary)]">
                  {family === 'diamond' && 'Software & Engineering'}
                  {family === 'constellation' && 'Research & Intelligence'}
                  {family === 'triangulated' && 'Security & Assurance'}
                  {family === 'waveform' && 'Business Ops & Creative'}
                </span>
              </div>
            ))}
          </div>

          <div className="relative mt-10 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--mw-color-text-muted)]">
            <span className="inline-flex items-center gap-1.5"><ShieldCheck className="w-3.5 h-3.5" /> Evidence-backed reputation</span>
            <span className="inline-flex items-center gap-1.5"><Lock className="w-3.5 h-3.5" /> Tenant-isolated workspaces</span>
          </div>
        </aside>

        {/* Auth panel */}
        <main className="lg:col-span-7 flex flex-col justify-center px-5 sm:px-10 py-10">
          <div className="w-full max-w-[460px] mx-auto">
            <div className="lg:hidden mb-8 flex items-center justify-between">
              <button type="button" onClick={onBackToHome} className="inline-flex items-center gap-2 font-display font-bold">
                <MwBrandGlyph size={20} /> MESHWORK
              </button>
              <button type="button" onClick={onBackToHome} className="text-xs text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]">
                Back to overview
              </button>
            </div>

            <div className="rounded-[18px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-6 sm:p-8 shadow-[0_30px_80px_-40px_rgba(0,0,0,0.6)] mw-enter">
              <div className="flex items-center gap-1 p-1 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] mb-6">
                <button
                  type="button"
                  onClick={() => { setMode('signin'); setError(''); }}
                  className={`flex-1 px-3 py-2 rounded-[8px] text-xs font-semibold transition-colors ${mode === 'signin' ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)]' : 'text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]'}`}
                >
                  Sign in
                </button>
                <button
                  type="button"
                  onClick={() => { setMode('register'); setError(''); }}
                  className={`flex-1 px-3 py-2 rounded-[8px] text-xs font-semibold transition-colors ${mode === 'register' ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)]' : 'text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]'}`}
                >
                  Create organization
                </button>
              </div>

              <h2 className="text-xl font-semibold tracking-tight">
                {mode === 'signin' ? 'Welcome back' : 'Create your workspace'}
              </h2>
              <p className="text-xs text-[var(--mw-color-text-secondary)] mt-1 leading-relaxed">
                {mode === 'signin'
                  ? 'Sign in with your organization account or continue with the demo workspace.'
                  : 'Set up a new, isolated organization workspace. You can invite your team afterwards.'}
              </p>

              {(error || ssoError) && (
                <div role="alert" className="mt-4 rounded-[10px] border border-[var(--mw-color-danger)]/40 bg-[var(--mw-color-danger)]/10 px-3.5 py-2.5 text-xs text-[var(--mw-color-danger)]">
                  {error || ssoError}
                </div>
              )}

              {mode === 'signin' ? (
                <form onSubmit={submitSignIn} className="mt-5 space-y-4">
                  <div className="space-y-1.5">
                    <label htmlFor="login-email" className="text-xs font-medium text-[var(--mw-color-text-secondary)]">Work email</label>
                    <div className="relative">
                      <Mail className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--mw-color-text-muted)]" />
                      <input
                        id="login-email"
                        type="email"
                        autoComplete="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="you@company.com"
                        className="w-full h-[42px] pl-9 pr-3 rounded-[9px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm focus:border-[var(--mw-color-accent-primary)] outline-none"
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="login-password" className="text-xs font-medium text-[var(--mw-color-text-secondary)]">Password</label>
                    <div className="relative">
                      <Lock className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--mw-color-text-muted)]" />
                      <input
                        id="login-password"
                        type="password"
                        autoComplete="current-password"
                        required
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="••••••••••"
                        className="w-full h-[42px] pl-9 pr-3 rounded-[9px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm focus:border-[var(--mw-color-accent-primary)] outline-none"
                      />
                    </div>
                  </div>
                  <button
                    type="submit"
                    disabled={busy !== null}
                    className="mw-press w-full h-[42px] rounded-[9px] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-50"
                  >
                    {busy === 'login' ? <Loader2 className="w-4 h-4 animate-spin" /> : <KeyRound className="w-4 h-4" />}
                    {busy === 'login' ? 'Signing in…' : 'Sign in'}
                  </button>
                </form>
              ) : (
                <form onSubmit={submitRegister} className="mt-5 space-y-4">
                  <div className="grid sm:grid-cols-2 gap-4">
                    <div className="space-y-1.5">
                      <label htmlFor="reg-name" className="text-xs font-medium text-[var(--mw-color-text-secondary)]">Full name</label>
                      <input
                        id="reg-name"
                        required
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="Your name"
                        className="w-full h-[42px] px-3 rounded-[9px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm focus:border-[var(--mw-color-accent-primary)] outline-none"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="reg-org" className="text-xs font-medium text-[var(--mw-color-text-secondary)]">Organization</label>
                      <div className="relative">
                        <Building2 className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--mw-color-text-muted)]" />
                        <input
                          id="reg-org"
                          required
                          value={organizationName}
                          onChange={(e) => setOrganizationName(e.target.value)}
                          placeholder="Company name"
                          className="w-full h-[42px] pl-9 pr-3 rounded-[9px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm focus:border-[var(--mw-color-accent-primary)] outline-none"
                        />
                      </div>
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="reg-email" className="text-xs font-medium text-[var(--mw-color-text-secondary)]">Work email</label>
                    <div className="relative">
                      <Mail className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--mw-color-text-muted)]" />
                      <input
                        id="reg-email"
                        type="email"
                        autoComplete="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="you@company.com"
                        className="w-full h-[42px] pl-9 pr-3 rounded-[9px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm focus:border-[var(--mw-color-accent-primary)] outline-none"
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="reg-password" className="text-xs font-medium text-[var(--mw-color-text-secondary)]">Password</label>
                    <div className="relative">
                      <Lock className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--mw-color-text-muted)]" />
                      <input
                        id="reg-password"
                        type="password"
                        autoComplete="new-password"
                        required
                        minLength={10}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="At least 10 characters with a number"
                        className="w-full h-[42px] pl-9 pr-3 rounded-[9px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm focus:border-[var(--mw-color-accent-primary)] outline-none"
                      />
                    </div>
                    <p className="text-[11px] text-[var(--mw-color-text-muted)]">Use at least 10 characters including a letter and a number.</p>
                  </div>
                  <button
                    type="submit"
                    disabled={busy !== null}
                    className="mw-press w-full h-[42px] rounded-[9px] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-50"
                  >
                    {busy === 'register' ? <Loader2 className="w-4 h-4 animate-spin" /> : <UserPlus className="w-4 h-4" />}
                    {busy === 'register' ? 'Creating workspace…' : 'Create organization workspace'}
                  </button>
                </form>
              )}

              {/* Divider + alternate sign-in methods */}
              <div className="mt-6 flex items-center gap-3 text-[11px] text-[var(--mw-color-text-muted)]">
                <span className="h-px flex-1 bg-[var(--mw-color-border-subtle)]" />
                or continue with
                <span className="h-px flex-1 bg-[var(--mw-color-border-subtle)]" />
              </div>

              <div className="mt-4 space-y-2">
                {config.ssoEnabled && (
                  <a
                    href={`/api/v1/auth/sso/start?redirect=${encodeURIComponent(redirectTo && redirectTo !== '/' ? redirectTo : '/app/overview')}`}
                    className="mw-press w-full h-[40px] rounded-[9px] border border-[var(--mw-color-border-strong)] bg-[var(--mw-color-background-elevated)] text-sm font-medium inline-flex items-center justify-center gap-2 hover:border-[var(--mw-color-accent-primary)] transition-colors"
                  >
                    <ShieldCheck className="w-4 h-4 text-[var(--mw-color-accent-primary)]" />
                    Continue with {config.ssoProviderName}
                  </a>
                )}
                {config.demoLoginEnabled && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={continueDemo}
                    className="mw-press w-full h-[40px] rounded-[9px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm font-medium inline-flex items-center justify-center gap-2 hover:border-[var(--mw-color-border-strong)] transition-colors disabled:opacity-50"
                  >
                    {busy === 'demo' ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4 text-[var(--mw-color-success)]" />}
                    {busy === 'demo' ? 'Opening demo workspace…' : 'Continue to demo workspace'}
                  </button>
                )}
                {!config.ssoEnabled && !config.demoLoginEnabled && (
                  <p className="text-[11px] text-center text-[var(--mw-color-text-muted)]">
                    Single sign-on is not configured for this deployment. Use your organization email and password.
                  </p>
                )}
              </div>

              <div className="mt-6 pt-5 border-t border-[var(--mw-color-border-subtle)] flex items-center justify-between gap-3 text-[11px] text-[var(--mw-color-text-muted)]">
                <span>Tenant-isolated · Encrypted session cookie</span>
                <button type="button" onClick={onBackToHome} className="inline-flex items-center gap-1 hover:text-[var(--mw-color-text-primary)] transition-colors">
                  Back to overview <ArrowRight className="w-3 h-3" />
                </button>
              </div>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
};
