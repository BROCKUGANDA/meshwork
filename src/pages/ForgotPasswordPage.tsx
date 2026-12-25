import React, { useState } from 'react';
import { ArrowRight, Mail } from 'lucide-react';
import { MwLoadingSpinner } from '../components/mw/MwLoadingBoundary';
import { MwBrandGlyph } from '../components/mw/MwMarks';
import { apiRequest } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { validateFields, type FieldErrors } from '../lib/fieldValidation';
import { z } from 'zod';

const forgotEmailSchema = z.object({ email: z.string().email('Please enter a valid work email address.') });

export const ForgotPasswordPage: React.FC = () => {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const errors = validateFields(forgotEmailSchema, { email: email.trim() });
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }
    setFieldErrors({});
    setBusy(true);
    try {
      await apiRequest('/api/v1/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email: email.trim() }),
      });
      setDone(true);
    } catch (err) {
      setError(friendlyError(err, 'Unable to request a password reset.'));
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
          <h1 className="text-xl font-semibold tracking-tight">Reset your password</h1>
          <p className="text-xs text-[var(--mw-color-text-secondary)] mt-1 leading-relaxed">
            Enter your work email and we will send a password reset link if an account exists.
          </p>
          {done ? (
            <div className="mt-5 space-y-4">
              <div className="rounded-[10px] border border-[var(--mw-color-success)]/40 bg-[var(--mw-color-background-inset)] px-3.5 py-2.5 text-xs text-[var(--mw-color-text-primary)]">
                If an account exists for that email, a reset link has been sent — check your inbox and spam folder.
              </div>
              <a
                href="/login"
                className="mw-press w-full h-[42px] rounded-[9px] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-sm font-semibold inline-flex items-center justify-center gap-2"
              >
                Back to sign in <ArrowRight className="w-3.5 h-3.5" />
              </a>
            </div>
          ) : (
            <form onSubmit={submit} className="mt-5 space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="fp-email" className="text-xs font-medium text-[var(--mw-color-text-secondary)]">Work email</label>
                <div className="relative">
                  <Mail className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--mw-color-text-muted)]" />
                  <input
                    id="fp-email"
                    type="text"
                    inputMode="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(e) => { setEmail(e.target.value); setFieldErrors({}); }}
                    placeholder="you@company.com"
                    className={`w-full h-[42px] pl-9 pr-3 rounded-[9px] bg-[var(--mw-color-background-inset)] border text-sm focus:border-[var(--mw-color-accent-primary)] outline-none ${fieldErrors.email ? 'border-[var(--mw-color-danger)]' : 'border-[var(--mw-color-border-subtle)]'}`}
                  />
                </div>
                {fieldErrors.email && <p className="mt-1 text-[10px] text-[var(--mw-color-danger)]">{fieldErrors.email}</p>}
              </div>
              {(error) && (
                <div role="alert" className="rounded-[10px] border border-[var(--mw-color-danger)]/40 bg-[var(--mw-color-danger)]/10 px-3.5 py-2.5 text-xs text-[var(--mw-color-danger)]">
                  {error}
                </div>
              )}
              <button
                type="submit"
                disabled={busy}
                className="mw-press w-full h-[42px] rounded-[9px] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {busy ? <MwLoadingSpinner size={16} /> : <Mail className="w-4 h-4" />}
                {busy ? 'Sending…' : 'Send reset link'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
