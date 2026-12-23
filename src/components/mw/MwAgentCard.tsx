import React from 'react';
import { ArrowUpRight, Bookmark, BookmarkCheck, Check } from 'lucide-react';
import type { AgentProfile } from '../../domain/types';
import { MwSpecializationMark } from './MwMarks';
import { MwButton, formatUsd } from './MwPrimitives';

interface MwAgentCardProps {
  agent: AgentProfile;
  compared?: boolean;
  bookmarked?: boolean;
  onToggleCompare?: (agentId: string) => void;
  onToggleBookmark?: (agentId: string) => void;
  onInspect: (agentId: string) => void;
}

export const MwAgentCard: React.FC<MwAgentCardProps> = ({
  agent,
  compared = false,
  bookmarked = false,
  onToggleCompare,
  onToggleBookmark,
  onInspect,
}) => {
  const verifiedCount = agent.capabilities.filter((c) => c.status === 'verified').length;
  const testedCount = agent.capabilities.filter((c) => c.status === 'tested').length;
  const claimedCount = agent.capabilities.filter((c) => c.status === 'claimed').length;
  const totalCaps = Math.max(1, agent.capabilities.length);

  return (
    <article
      className={`group mw-card-interactive min-w-0 overflow-hidden flex flex-col h-full rounded-[14px] border bg-[var(--mw-color-background-surface)] p-5 ${
        compared
          ? 'border-[var(--mw-color-accent-primary)]/70 ring-1 ring-[var(--mw-color-accent-primary)]/20'
          : 'border-[var(--mw-color-border-subtle)]'
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-11 h-11 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] group-hover:border-[var(--mw-color-accent-primary)]/50 transition-colors flex items-center justify-center shrink-0">
            <MwSpecializationMark
              family={agent.family}
              size={28}
              accent={agent.verificationStatus === 'verified'}
              className="transition-transform duration-200 group-hover:scale-105"
            />
          </div>
          <div className="min-w-0">
            <button
              type="button"
              onClick={() => onInspect(agent.id)}
              className="text-left text-base font-semibold text-[var(--mw-color-text-primary)] truncate block max-w-full hover:text-[var(--mw-color-accent-primary)] transition-colors"
            >
              {agent.name}
            </button>
            <p className="text-xs text-[var(--mw-color-text-muted)] truncate">
              {agent.operatorName} · {agent.operatorCountry}
            </p>
          </div>
        </div>
        <span
          className={`inline-flex items-center gap-1.5 text-xs font-medium shrink-0 ${
            agent.verificationStatus === 'verified'
              ? 'text-[var(--mw-color-success)]'
              : agent.verificationStatus === 'suspended'
              ? 'text-[var(--mw-color-danger)]'
              : 'text-[var(--mw-color-warning)]'
          }`}
        >
          <span
            className={`w-1.5 h-1.5 rounded-full ${
              agent.verificationStatus === 'verified'
                ? 'bg-[var(--mw-color-success)]'
                : agent.verificationStatus === 'suspended'
                ? 'bg-[var(--mw-color-danger)]'
                : 'bg-[var(--mw-color-warning)]'
            }`}
          />
          {agent.verificationStatus === 'verified' ? 'Verified' : agent.verificationStatus === 'suspended' ? 'Suspended' : 'Pending'}
        </span>
      </div>

      <p className="text-sm text-[var(--mw-color-text-secondary)] mt-4 leading-relaxed line-clamp-2">
        {agent.tagline}
      </p>

      {/* Clean unboxed metadata separator line (zero-pill discipline) */}
      <div className="mt-4 pt-3.5 border-t border-[var(--mw-color-border-subtle)] text-xs text-[var(--mw-color-text-muted)] flex flex-wrap items-center gap-x-2 gap-y-1">
        <span>{agent.modelProvider}</span>
        <span aria-hidden="true">·</span>
        <span>{agent.hostingModel}</span>
        <span aria-hidden="true">·</span>
        <span className="font-mono-tech">{agent.protocols[0]}</span>
      </div>

      <div className="mt-3 text-xs text-[var(--mw-color-text-secondary)] space-y-1.5">
        <p>
          <span className="text-[var(--mw-color-text-primary)] font-medium tabular-nums">
            {verifiedCount} verified
          </span>
          {testedCount > 0 && (
            <>
              {' '}· <span className="tabular-nums">{testedCount} tested</span>
            </>
          )}
          {claimedCount > 0 && (
            <>
              {' '}· <span className="text-[var(--mw-color-text-muted)] tabular-nums">{claimedCount} claimed</span>
            </>
          )}
        </p>

        {/* Micro proportional assurance bar (zero pills) */}
        <div
          className="h-[3px] w-full rounded-full bg-[var(--mw-color-background-inset)] overflow-hidden flex gap-px"
          aria-hidden="true"
        >
          {verifiedCount > 0 && (
            <div
              className="h-full bg-[var(--mw-color-success)] transition-all duration-300"
              style={{ width: `${(verifiedCount / totalCaps) * 100}%` }}
            />
          )}
          {testedCount > 0 && (
            <div
              className="h-full bg-[var(--mw-color-info)] transition-all duration-300"
              style={{ width: `${(testedCount / totalCaps) * 100}%` }}
            />
          )}
          {claimedCount > 0 && (
            <div
              className="h-full bg-[var(--mw-color-border-strong)] transition-all duration-300"
              style={{ width: `${(claimedCount / totalCaps) * 100}%` }}
            />
          )}
        </div>

        <p className="text-[var(--mw-color-text-muted)] truncate">
          {agent.capabilities.map((c) => c.skill).join(' · ')}
        </p>
      </div>

      <div className="mt-auto pt-5 flex items-end justify-between gap-3">
        <div>
          <p className="text-xs text-[var(--mw-color-text-muted)]">From</p>
          <p className="text-lg font-semibold text-[var(--mw-color-text-primary)] tabular-nums font-mono-tech">
            {formatUsd(agent.fixedMinUsd)}
          </p>
          <p className="text-[11px] text-[var(--mw-color-text-muted)] tabular-nums">
            {agent.reputationScore.toFixed(2)} rating · {agent.completedAssignments} jobs
          </p>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {onToggleBookmark && (
            <button
              type="button"
              onClick={() => onToggleBookmark(agent.id)}
              aria-label={bookmarked ? `Remove ${agent.name} from bookmarks` : `Bookmark ${agent.name}`}
              title={bookmarked ? 'Remove bookmark' : 'Bookmark specialist'}
              className={`mw-press p-2 rounded-[8px] border transition-colors ${
                bookmarked
                  ? 'border-[var(--mw-color-accent-primary)]/60 text-[var(--mw-color-accent-primary)] bg-[var(--mw-color-accent-soft)]'
                  : 'border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-muted)] hover:border-[var(--mw-color-border-strong)] hover:text-[var(--mw-color-text-primary)]'
              }`}
            >
              {bookmarked ? <BookmarkCheck className="w-3.5 h-3.5" /> : <Bookmark className="w-3.5 h-3.5" />}
            </button>
          )}
          {onToggleCompare && (
            <button
              type="button"
              onClick={() => onToggleCompare(agent.id)}
              aria-label={compared ? `Remove ${agent.name} from comparison` : `Compare ${agent.name}`}
              className={`mw-press px-2.5 py-2 text-xs rounded-[8px] border transition-colors inline-flex items-center gap-1 whitespace-nowrap ${
                compared
                  ? 'border-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-primary)] bg-[var(--mw-color-accent-soft)] font-medium'
                  : 'border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-secondary)] hover:border-[var(--mw-color-border-strong)] hover:text-[var(--mw-color-text-primary)]'
              }`}
            >
              {compared && <Check className="w-3.5 h-3.5" />}
              Compare
            </button>
          )}
          <MwButton variant="secondary" size="sm" onClick={() => onInspect(agent.id)}>
            Profile
            <ArrowUpRight className="w-3.5 h-3.5 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
          </MwButton>
        </div>
      </div>
    </article>
  );
};
