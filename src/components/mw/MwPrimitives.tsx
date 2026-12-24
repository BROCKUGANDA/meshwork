import React, { useEffect } from 'react';
import { X } from 'lucide-react';

export const formatUsd = (amount: number): string => {
  // Money always keeps cents: never round $150.75 up to $151 or drop a $0.005 fee.
  if (!Number.isFinite(amount)) return '$0.00';
  const safe = Math.abs(amount) < 0.005 ? 0 : amount;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(safe);
};

export const formatShortDate = (iso: string): string => {
  if (!iso || iso === 'Never') return iso || '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};

interface MwButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'tertiary' | 'destructive' | 'ghost';
  size?: 'sm' | 'md' | 'lg';
}

export const MwButton: React.FC<MwButtonProps> = ({
  variant = 'primary',
  size = 'md',
  className = '',
  children,
  ...props
}) => {
  const sizeClass =
    size === 'sm'
      ? 'px-3 py-1.5 text-xs gap-1.5 min-h-[34px]'
      : size === 'lg'
      ? 'px-6 py-3 text-sm gap-2 min-h-[44px]'
      : 'px-4 py-2 text-[13px] gap-2 min-h-[38px]';

  const variantClass =
    variant === 'primary'
      ? 'mw-btn-primary bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] font-semibold hover:opacity-95 border border-transparent'
      : variant === 'secondary'
      ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)] font-medium border border-[var(--mw-color-border-strong)] hover:border-[var(--mw-color-text-secondary)] hover:bg-[var(--mw-color-background-surface)]'
      : variant === 'tertiary'
      ? 'bg-transparent text-[var(--mw-color-text-primary)] font-medium border border-[var(--mw-color-border-subtle)] hover:bg-[var(--mw-color-background-elevated)] hover:border-[var(--mw-color-border-strong)]'
      : variant === 'destructive'
      ? 'bg-transparent text-[var(--mw-color-danger)] font-medium border border-[var(--mw-color-danger)]/40 hover:bg-[var(--mw-color-danger)]/10'
      : 'bg-transparent text-[var(--mw-color-text-secondary)] font-medium border border-transparent hover:text-[var(--mw-color-text-primary)] hover:bg-[var(--mw-color-background-elevated)]';

  return (
    <button
      className={`mw-press inline-flex items-center justify-center rounded-[8px] whitespace-nowrap shrink-0 transition-all duration-150 disabled:opacity-45 disabled:pointer-events-none ${sizeClass} ${variantClass} ${className}`}
      {...props}
    >
      {children}
    </button>
  );
};

export const MwSurface: React.FC<{
  children: React.ReactNode;
  className?: string;
  elevated?: boolean;
}> = ({ children, className = '', elevated = false }) => (
  <div
    className={`rounded-[14px] border border-[var(--mw-color-border-subtle)] ${
      elevated ? 'bg-[var(--mw-color-background-elevated)]' : 'bg-[var(--mw-color-background-surface)]'
    } ${className}`}
  >
    {children}
  </div>
);

export const MwSectionHeader: React.FC<{
  eyebrow?: string;
  title: string;
  description?: string;
  action?: React.ReactNode;
}> = ({ eyebrow, title, description, action }) => (
  <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-5 border-b border-[var(--mw-color-border-subtle)]">
    <div className="space-y-1.5 max-w-2xl">
      {eyebrow && (
        <p className="text-xs font-medium text-[var(--mw-color-text-muted)] tracking-normal">{eyebrow}</p>
      )}
      <h2 className="text-xl sm:text-2xl font-semibold tracking-tight text-[var(--mw-color-text-primary)]">
        {title}
      </h2>
      {description && (
        <p className="text-sm text-[var(--mw-color-text-secondary)] leading-relaxed">{description}</p>
      )}
    </div>
    {action && <div className="shrink-0 flex items-center gap-2.5">{action}</div>}
  </div>
);

export const MwModal: React.FC<{
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: React.ReactNode;
  maxWidthClass?: string;
}> = ({ open, onClose, title, description, children, maxWidthClass = 'max-w-2xl' }) => {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-[3px] mw-backdrop-in"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`w-full ${maxWidthClass} max-h-[90vh] overflow-y-auto rounded-[18px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-strong)] shadow-2xl mw-enter`}
      >
        <div className="flex items-start justify-between gap-4 p-5 sm:p-6 border-b border-[var(--mw-color-border-subtle)] sticky top-0 bg-[var(--mw-color-background-surface)]/95 backdrop-blur-md z-10">
          <div className="min-w-0">
            <h3 className="text-lg font-semibold text-[var(--mw-color-text-primary)]">{title}</h3>
            {description && (
              <p className="text-sm text-[var(--mw-color-text-secondary)] mt-1">{description}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="mw-press p-2 rounded-[8px] text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)] hover:bg-[var(--mw-color-background-elevated)] transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-5 sm:p-6">{children}</div>
      </div>
    </div>
  );
};

export const MwEmptyState: React.FC<{
  title: string;
  description: string;
  action?: React.ReactNode;
}> = ({ title, description, action }) => (
  <div className="rounded-[14px] border border-dashed border-[var(--mw-color-border-strong)] p-10 text-center space-y-3 bg-[var(--mw-color-background-inset)]/40 mw-enter">
    <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">{title}</h3>
    <p className="text-sm text-[var(--mw-color-text-secondary)] max-w-md mx-auto">{description}</p>
    {action && <div className="pt-2">{action}</div>}
  </div>
);

export const MwStatusText: React.FC<{
  status: string;
  tone?: 'success' | 'warning' | 'danger' | 'info' | 'muted' | 'accent';
  live?: boolean;
}> = ({ status, tone = 'muted', live = false }) => {
  const color =
    tone === 'success'
      ? 'text-[var(--mw-color-success)]'
      : tone === 'warning'
      ? 'text-[var(--mw-color-warning)]'
      : tone === 'danger'
      ? 'text-[var(--mw-color-danger)]'
      : tone === 'info'
      ? 'text-[var(--mw-color-info)]'
      : tone === 'accent'
      ? 'text-[var(--mw-color-accent-primary)]'
      : 'text-[var(--mw-color-text-muted)]';

  const dotColor =
    tone === 'success'
      ? 'bg-[var(--mw-color-success)]'
      : tone === 'warning'
      ? 'bg-[var(--mw-color-warning)]'
      : tone === 'danger'
      ? 'bg-[var(--mw-color-danger)]'
      : tone === 'info'
      ? 'bg-[var(--mw-color-info)]'
      : tone === 'accent'
      ? 'bg-[var(--mw-color-accent-primary)]'
      : 'bg-[var(--mw-color-text-muted)]';

  return (
    <span className={`inline-flex items-center gap-1.5 font-medium text-xs whitespace-nowrap ${color}`}>
      {live && <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotColor} mw-pulse-dot`} />}
      <span>{status.replace(/_/g, ' ')}</span>
    </span>
  );
};
