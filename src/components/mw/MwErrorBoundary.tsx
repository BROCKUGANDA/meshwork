import React from 'react';
import { friendlyError } from '../../lib/friendlyError';

interface MwErrorBoundaryProps {
  children: React.ReactNode;
  name?: string;
}

interface MwErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

/**
 * Render-time error boundary. A missing/odd server field must never unmount the
 * whole React root: catch it here, log it, and show a recoverable fallback.
 */
export class MwErrorBoundary extends React.Component<MwErrorBoundaryProps, MwErrorBoundaryState> {
  constructor(props: MwErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): MwErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(`[MESHWORK] Render error in ${this.props.name || 'app'}:`, error, info.componentStack || '');
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen flex items-center justify-center p-6 bg-[var(--mw-color-background-primary)]">
          <div className="max-w-md rounded-[14px] border border-[var(--mw-color-danger)]/40 bg-[var(--mw-color-background-surface)] p-6 space-y-3">
            <h1 className="text-lg font-semibold text-[var(--mw-color-text-primary)]">Something went wrong</h1>
            <p className="text-sm text-[var(--mw-color-text-secondary)]">
              MESHWORK hit a render error in {this.props.name || 'this view'}. The error has been logged; reload to recover.
            </p>
            <p className="text-xs font-mono text-[var(--mw-color-danger)] break-all">
              {this.state.error ? friendlyError(this.state.error, 'Something went wrong while rendering this view.') : 'Unknown render error'}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-2 rounded-[8px] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-sm font-semibold"
            >
              Reload MESHWORK
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
