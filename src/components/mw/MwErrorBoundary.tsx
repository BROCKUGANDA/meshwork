import React from 'react';
import { RotateCw } from 'lucide-react';
import { friendlyError } from '../../lib/friendlyError';
import { MwBrandGlyph, MwSpecializationMark } from './MwMarks';
import { MwButton } from './MwPrimitives';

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
 *
 * The fallback is fully branded (espresso/chartreuse palette vars, geometric
 * mark, friendly sentence) so a render failure never degrades to a white blank.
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
      const view = this.props.name || 'this view';
      const sentence = friendlyError(
        this.state.error,
        `MESHWORK hit a render error in ${view} - reload to recover.`
      );
      return (
        <div className="fixed inset-0 z-[9999] min-h-screen flex items-center justify-center p-6 bg-[var(--mw-color-background-primary)] mw-enter">
          <div className="w-full max-w-md rounded-[18px] border border-[var(--mw-color-border-strong)] bg-[var(--mw-color-background-surface)] p-8 sm:p-10 text-center space-y-5 shadow-2xl">
            <div className="flex flex-col items-center gap-4">
              <MwSpecializationMark family="diamond" size={64} accent aria-hidden="true" />
              <span className="inline-flex items-center gap-2 text-xs font-mono-tech text-[var(--mw-color-text-muted)]">
                <MwBrandGlyph size={14} />
                MESHWORK · render error in {view}
              </span>
            </div>
            <h1 className="text-xl sm:text-2xl font-display font-semibold tracking-tight text-[var(--mw-color-text-primary)]">
              The exchange hit a snag
            </h1>
            <p className="text-sm text-[var(--mw-color-text-secondary)] leading-relaxed">{sentence}</p>
            <p className="text-xs text-[var(--mw-color-text-muted)]">
              The error was logged. Reload MESHWORK to recover.
            </p>
            <div className="pt-2 flex justify-center">
              <MwButton
                type="button"
                variant="primary"
                size="md"
                onClick={() => window.location.reload()}
              >
                <RotateCw className="w-4 h-4" /> Reload MESHWORK
              </MwButton>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
