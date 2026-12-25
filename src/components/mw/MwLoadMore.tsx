import React from 'react';
import { ChevronDown } from 'lucide-react';
import { MwButton } from './MwPrimitives';

interface MwLoadMoreProps {
  /** Rows currently visible (the rendered slice length). */
  shown: number;
  /** Total rows available. */
  total: number;
  /** How many extra rows one click reveals. */
  step?: number;
  onShowMore: () => void;
  label?: string;
}

/**
 * Consistent "show next chunk" control for silently capped lists: reveals the
 * next client-side chunk until every row is visible, then hides itself.
 */
export const MwLoadMore: React.FC<MwLoadMoreProps> = ({
  shown,
  total,
  step = 10,
  onShowMore,
  label = 'Show more',
}) => {
  if (total <= shown) return null;
  const remaining = total - shown;
  return (
    <div className="px-4 sm:px-6 py-3 border-t border-[var(--mw-color-border-subtle)] flex items-center justify-center gap-3 flex-wrap">
      <MwButton type="button" variant="tertiary" size="sm" onClick={onShowMore}>
        {label} ({remaining} more) <ChevronDown className="w-3.5 h-3.5" />
      </MwButton>
    </div>
  );
};
