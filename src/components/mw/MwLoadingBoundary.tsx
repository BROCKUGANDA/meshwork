import React, { Suspense } from 'react';
import { MwBrandGlyph, MwSpecializationMark } from './MwMarks';

/**
 * Branded skeleton row: theme vars (espresso dark by default, warm paper light)
 * plus a chartreuse-tinted shimmer that matches the MESHWORK palette.
 */
export const MwSkeletonRow: React.FC<{
  width?: string;
  height?: string;
  className?: string;
}> = ({ width = '100%', height = '18px', className = '' }) => (
  <div
    className={`rounded-[6px] bg-[var(--mw-color-background-inset)] mw-skeleton-shimmer ${className}`}
    style={{ width, height }}
    aria-hidden="true"
  />
);

interface MwSkeletonRowsProps {
  rows?: number;
  rowHeight?: string;
  lastWidth?: string;
  className?: string;
}

/** Stacked skeleton rows with staggered shimmer, matching list-page tables. */
export const MwSkeletonRows: React.FC<MwSkeletonRowsProps> = ({
  rows = 6,
  rowHeight = '18px',
  lastWidth = '62%',
  className = '',
}) => (
  <div className={`space-y-3 ${className}`} aria-hidden="true">
    {Array.from({ length: rows }, (_, i) => (
      <MwSkeletonRow
        key={i}
        height={rowHeight}
        width={i === rows - 1 ? lastWidth : undefined}
        className={i % 2 === 1 ? 'opacity-85' : ''}
      />
    ))}
  </div>
);

/** Branded spinner built from the MESHWORK geometric marks. */
export const MwLoadingSpinner: React.FC<{ size?: number; label?: string; className?: string }> = ({
  size = 28,
  label,
  className = '',
}) => (
  <span className={`inline-flex items-center gap-2.5 ${className}`}>
    <span className="mw-loading-spin flex items-center justify-center" style={{ width: size, height: size }}>
      <MwBrandGlyph size={size} />
    </span>
    {label && <span className="text-xs font-medium text-[var(--mw-color-text-secondary)]">{label}</span>}
  </span>
);

/** Branded full-screen loading card: geometric mark, friendly line, skeleton rows. */
export const MwLoadingSkeleton: React.FC<{
  title?: string;
  subtitle?: string;
  rows?: number;
  rowHeight?: string;
}> = ({ title = 'Loading MESHWORK exchange…', subtitle, rows = 6, rowHeight = '18px' }) => (
  <div className="min-h-screen flex items-center justify-center p-6 bg-[var(--mw-color-background-primary)]">
    <div className="w-full max-w-xl space-y-6 text-center">
      <div className="flex justify-center">
        <MwSpecializationMark family="diamond" size={56} accent aria-hidden="true" className="mw-loading-mark" />
      </div>
      <div className="space-y-2">
        <h2 className="text-lg sm:text-xl font-display font-semibold tracking-tight text-[var(--mw-color-text-primary)]">
          {title}
        </h2>
        {subtitle && <p className="text-sm text-[var(--mw-color-text-secondary)]">{subtitle}</p>}
      </div>
      <div className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6">
        <MwLoadingSpinner size={20} label="Syncing the exchange…" className="justify-center mb-4 w-full" />
        <MwSkeletonRows rows={rows} rowHeight={rowHeight} />
      </div>
    </div>
  </div>
);

interface MwLoadingBoundaryProps {
  children: React.ReactNode;
  /** Boundary name used in the branded fallback title. */
  name?: string;
  /** Number of skeleton rows in the fallback. */
  rows?: number;
  /** Optional custom fallback; defaults to the branded skeleton screen. */
  fallback?: React.ReactNode;
}

/**
 * Suspense loading boundary with branded fallback: any suspended data-loading
 * path renders the MESHWORK skeleton card (espresso dark by default, light vars
 * via CSS) instead of a browser-default white blank.
 */
export const MwLoadingBoundary: React.FC<MwLoadingBoundaryProps> = ({
  children,
  name,
  rows = 6,
  fallback,
}) => (
  <Suspense
    fallback={
      fallback ?? (
        <MwLoadingSkeleton title={`Loading ${name || 'MESHWORK'}…`} rows={rows} />
      )
    }
  >
    {children}
  </Suspense>
);
