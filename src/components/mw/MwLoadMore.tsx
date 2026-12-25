import React, { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { MwButton } from './MwPrimitives';
import { MwLoadingSpinner } from './MwLoadingBoundary';

interface MwLoadMoreProps {
  /** Rows currently visible (the rendered slice length). */
  shown: number;
  /** Total rows available. */
  total: number;
  /** How many extra rows one click reveals. */
  step?: number;
  onShowMore: () => void;
  label?: string;
  /** Optional server-side paging: replaces the client chunk reveal while it works. */
  serverPage?: {
    fetchPage: (offset: number, limit: number) => Promise<{ rows: unknown[]; total: number; hasMore: boolean } | null>;
    onPage: (rows: unknown[], total: number) => void;
  };
}

/**
 * Consistent "show next chunk" control for silently capped lists: reveals the
 * next chunk until every row is visible, then hides itself. With `serverPage`
 * the next chunk is fetched server-side (?limit&offset) and appended through
 * `onPage`; when that fetch throws or returns nothing usable the click falls
 * back to the plain client `onShowMore()` chunk exactly as before.
 */
export const MwLoadMore: React.FC<MwLoadMoreProps> = ({
  shown,
  total,
  step = 10,
  onShowMore,
  label = 'Show more',
  serverPage,
}) => {
  const [busy, setBusy] = useState(false);
  const [exhausted, setExhausted] = useState(false);

  const handleShowMore = async () => {
    if (busy) return;
    if (!serverPage) {
      onShowMore();
      return;
    }
    setBusy(true);
    try {
      const result = await serverPage.fetchPage(shown, step || 10);
      if (result && Array.isArray(result.rows)) {
        serverPage.onPage(result.rows, result.total);
        const revealed = shown + result.rows.length;
        if (!result.hasMore || revealed >= result.total) setExhausted(true);
      } else {
        // Server page unusable: keep the client chunk fallback untouched.
        onShowMore();
      }
    } catch {
      onShowMore();
    } finally {
      setBusy(false);
    }
  };

  if (total <= shown || exhausted) return null;
  const remaining = total - shown;
  return (
    <div className="px-4 sm:px-6 py-3 border-t border-[var(--mw-color-border-subtle)] flex items-center justify-center gap-3 flex-wrap">
      <MwButton
        type="button"
        variant="tertiary"
        size="sm"
        onClick={handleShowMore}
        disabled={busy}
      >
        {label} ({remaining} more) {busy ? <MwLoadingSpinner size={14} /> : <ChevronDown className="w-3.5 h-3.5" />}
      </MwButton>
    </div>
  );
};
