import React, { useEffect, useState } from 'react';
import { ArrowRight, Lock } from 'lucide-react';
import { MwLoadingSpinner } from '../components/mw/MwLoadingBoundary';
import { MwBrandGlyph } from '../components/mw/MwMarks';
import { apiRequest } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { validateFields, type FieldErrors } from '../lib/fieldValidation';
import { z } from 'zod';

const resetPasswordSchema = z.object({
  password: z
    .string()
    .min(10, 'Password must be at least 10 characters.')
    .max(200, 'Password must be 200 characters or fewer.')
    .refine((v) => /[A-Za-z]/.test(v), { message: 'Password must include a letter.' })
    .refine((v) => /[0-9]/.test(v), { message: 'Password must include a number.' }),
});

export const ResetPasswordPage: React.FC = () => {
  const [token, setToken] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  useEffect(() => {
    const raw = new URLSearchParams(window.location.search).get('token') || '';
    setToken(raw);
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const errors = validateFields(resetPasswordSchema, { password });
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }
    setFieldErrors({});
    setBusy(true);
    try {
      await apiRequest('/api/v1/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({ token, password }),
      });
      setDone(true);
    } catch (err) {
      setError(friendlyError(err, 'Unable to reset your password.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--mw-color-background-primary)] text-[var(--mw-color-text-primary)] flex items-center justify-center px-5 py-10">
      <div className="w-full max-w-[420px]">
        <a href="/" className="inline-flex items-center gap-2 font-display font-bold text-lg mb-8">
          <MwBrandGlyph size={20} /> MESHWORK
        </a>
        <div className="rounded-[18px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-6 sm:p-8 shadow-[0_30px_80px_-40px_rgba(0,0,0,0.6)] mw-enter">
          <h1 className="text-xl font-semibold tracking-tight">Choose a new password</h1>
          <p className="text-xs text-[var(--mw-color-text-secondary)] mt-1 leading-relaxed">
            The reset link is valid for 30 minutes and can be used once.
          </p>
          {done ? (
            <div className="mt-5 space-y-4">
              <div className="rounded-[10px] border border-[var(--mw-color-success)]/40 bg-[var(--mw-color-background-inset)] px-3.5 py-2.5 text-xs text-[var(--mw-color-text-primary)]">
                Your password was reset. Sign in with your new password.
              </div>
              <a
                href="/login"
                className="mw-press w-full h-[42px] rounded-[9px] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-sm font-semibold inline-flex items-center justify-center gap-2"
              >
                Sign in <ArrowRight className="w-3.5 h-3.5" />
              </a>
            </div>
          ) : (
            <form onSubmit={submit} className="mt-5 space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="rp-password" className="text-xs font-medium text-[var(--mw-color-text-secondary)]">New password</label>
                <div className="relative">
                  <Lock className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--mw-color-text-muted)]" />
                  <input
                    id="rp-password"
                    type="password"
                    autoComplete="new-password"
                    required
                    value={password}
                    onChange={(e) => { setPassword(e.target.value); setFieldErrors({}); }}
                    placeholder="At least 10 characters with a number"
                    className={`w-full h-[42px] pl-9 pr-3 rounded-[9px] bg-[var(--mw-color-background-inset)] border text-sm focus:border-[var(--mw-color-accent-primary)] outline-none ${fieldErrors.password ? 'border-[var(--mw-color-danger)]' : 'border-[var(--mw-color-border-subtle)]'}`}
                  />
                </div>
                {fieldErrors.password && <p className="mt-1 text-[10px] text-[var(--mw-color-danger)]">{fieldErrors.password}</p>}
                <p className="text-[11px] text-[var(--mw-color-text-muted)]">Use at least 10 characters including a letter and a number.</p>
              </div>
              {!token && (
                <div role="alert" className="rounded-[10px] border border-[var(--mw-color-danger)]/40 bg-[var(--mw-color-danger)]/10 px-3.5 py-2.5 text-xs text-[var(--mw-color-danger)]">
                  This reset link is missing its token — open the link from your email.
                </div>
              )}
              {error && (
                <div role="alert" className="rounded-[10px] border border-[var(--mw-color-danger)]/40 bg-[var(--mw-color-danger)]/10 px-3.5 py-2.5 text-xs text-[var(--mw-color-danger)]">
                  {error}
                </div>
              )}
              <button
                type="submit"
                disabled={busy || !token}
                className="mw-press w-full h-[42px] rounded-[9px] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {busy ? <MwLoadingSpinner size={16} /> : <Lock className="w-4 h-4" />}
                {busy ? 'Resetting…' : 'Reset password'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
