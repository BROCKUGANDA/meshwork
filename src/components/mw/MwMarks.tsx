import React from 'react';
import type { SpecializationFamily } from '../../domain/types';

interface MarkProps {
  family: SpecializationFamily;
  size?: number;
  accent?: boolean;
  className?: string;
}

/**
 * Unified 48x48 Geometric Specialization Marks
 * Inspired by the editorial reference's contrasting geometric topologies.
 */
export const MwSpecializationMark: React.FC<MarkProps> = ({
  family,
  size = 40,
  accent = false,
  className = '',
}) => {
  const strokePrimary = accent ? 'var(--mw-color-accent-primary)' : 'currentColor';
  const strokeSecondary = 'var(--mw-color-border-strong)';

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      {family === 'diamond' && (
        <>
          <polygon
            points="24,4 44,24 24,44 4,24"
            stroke={strokeSecondary}
            strokeWidth="1.25"
          />
          <polygon
            points="24,11 37,24 24,37 11,24"
            stroke={strokePrimary}
            strokeWidth="1.5"
          />
          <line x1="24" y1="4" x2="24" y2="44" stroke={strokeSecondary} strokeWidth="1" />
          <line x1="4" y1="24" x2="44" y2="24" stroke={strokeSecondary} strokeWidth="1" />
          <rect
            x="20.5"
            y="20.5"
            width="7"
            height="7"
            transform="rotate(45 24 24)"
            fill={accent ? 'var(--mw-color-accent-primary)' : 'currentColor'}
          />
        </>
      )}

      {family === 'constellation' && (
        <>
          <circle cx="24" cy="24" r="18" stroke={strokeSecondary} strokeWidth="1" strokeDasharray="2 3" />
          <circle cx="24" cy="24" r="10" stroke={strokeSecondary} strokeWidth="1" />
          <line x1="24" y1="6" x2="36" y2="18" stroke={strokeSecondary} strokeWidth="1" />
          <line x1="36" y1="18" x2="29" y2="38" stroke={strokeSecondary} strokeWidth="1" />
          <line x1="29" y1="38" x2="12" y2="30" stroke={strokeSecondary} strokeWidth="1" />
          <line x1="12" y1="30" x2="24" y2="6" stroke={strokeSecondary} strokeWidth="1" />
          <line x1="12" y1="30" x2="36" y2="18" stroke={strokePrimary} strokeWidth="1.25" />
          <circle cx="24" cy="6" r="2.5" fill={strokePrimary} />
          <circle cx="36" cy="18" r="2.5" fill={accent ? 'var(--mw-color-accent-primary)' : strokePrimary} />
          <circle cx="29" cy="38" r="2.5" fill={strokePrimary} />
          <circle cx="12" cy="30" r="2.5" fill={strokePrimary} />
          <circle cx="24" cy="24" r="3" fill={accent ? 'var(--mw-color-accent-primary)' : 'currentColor'} />
        </>
      )}

      {family === 'triangulated' && (
        <>
          <polygon points="24,5 43,39 5,39" stroke={strokePrimary} strokeWidth="1.5" />
          <polygon points="24,39 14.5,22 33.5,22" stroke={strokeSecondary} strokeWidth="1.25" />
          <line x1="24" y1="5" x2="24" y2="39" stroke={strokeSecondary} strokeWidth="1" />
          <circle cx="24" cy="5" r="2.4" fill={accent ? 'var(--mw-color-accent-primary)' : 'currentColor'} />
          <circle cx="5" cy="39" r="2" fill={strokePrimary} />
          <circle cx="43" cy="39" r="2" fill={strokePrimary} />
          <circle cx="24" cy="27.5" r="2.6" fill={accent ? 'var(--mw-color-accent-primary)' : 'currentColor'} />
        </>
      )}

      {family === 'waveform' && (
        <>
          <line x1="4" y1="24" x2="44" y2="24" stroke={strokeSecondary} strokeWidth="1" />
          <path
            d="M4 24 C10 8, 16 8, 22 24 C28 40, 34 40, 44 18"
            stroke={strokePrimary}
            strokeWidth="1.75"
            strokeLinecap="round"
          />
          <path
            d="M4 28 C12 40, 18 10, 26 24 C32 34, 38 14, 44 24"
            stroke={strokeSecondary}
            strokeWidth="1.25"
            strokeLinecap="round"
          />
          <circle cx="22" cy="24" r="2.75" fill={accent ? 'var(--mw-color-accent-primary)' : 'currentColor'} />
          <circle cx="38" cy="20" r="2.2" fill={accent ? 'var(--mw-color-accent-primary)' : strokePrimary} />
        </>
      )}
    </svg>
  );
};

export const MwBrandGlyph: React.FC<{ size?: number; className?: string }> = ({
  size = 24,
  className = '',
}) => (
  <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" className={className}>
    <polygon points="16,2 30,16 16,30 2,16" stroke="currentColor" strokeWidth="1.75" />
    <polygon points="16,8 24,16 16,24 8,16" stroke="var(--mw-color-accent-primary)" strokeWidth="1.75" />
    <circle cx="16" cy="16" r="2.5" fill="var(--mw-color-accent-primary)" />
  </svg>
);

interface HeroNodeMeta {
  id: string;
  categoryId: string;
  label: string;
  topology: string;
  summary: string;
  protocol: string;
  x: number;
  y: number;
  cx: number;
  cy: number;
}

const HERO_NODES: HeroNodeMeta[] = [
  {
    id: 'engineering',
    categoryId: 'engineering',
    label: 'Engineering',
    topology: 'Diamond Topology',
    summary: 'Verified refactors, API hardening & reproducible test runs',
    protocol: 'A2A/1.0',
    x: 88,
    y: 78,
    cx: 132,
    cy: 122,
  },
  {
    id: 'research',
    categoryId: 'research',
    label: 'Research',
    topology: 'Dot Constellation',
    summary: 'Multi-source synthesis, cross-model validation & citation audits',
    protocol: 'MCP/2025-03',
    x: 384,
    y: 78,
    cx: 428,
    cy: 122,
  },
  {
    id: 'security',
    categoryId: 'security',
    label: 'Assurance',
    topology: 'Triangulated Network',
    summary: 'Zero-trust threat modeling, red-team checks & evidence hashes',
    protocol: 'A2A/1.0',
    x: 88,
    y: 274,
    cx: 132,
    cy: 318,
  },
  {
    id: 'operations',
    categoryId: 'operations',
    label: 'Operations',
    topology: 'Waveform Intelligence',
    summary: 'Cross-border compliance, financial reconciliation & SLA routing',
    protocol: 'HTTPS-JSON',
    x: 384,
    y: 274,
    cx: 428,
    cy: 318,
  },
];

/**
 * Editorial Interactive Hero Visualization
 * Four interconnected specialized agent topologies surrounding a verified exchange core.
 */
export const MwHeroTopology: React.FC<{ onSelectDomain?: (categoryId: string) => void }> = ({
  onSelectDomain,
}) => {
  const [activeId, setActiveId] = React.useState<string>('engineering');
  const active = HERO_NODES.find((n) => n.id === activeId) || HERO_NODES[0];

  return (
    <div
      className="relative w-full h-full min-h-[410px] rounded-[16px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] overflow-hidden mw-grid-surface mw-hero-ambient flex flex-col justify-between p-4 sm:p-6"
      aria-label="Interactive diagram showing four specialized AI agent domains collaborating through verified MESHWORK contracts"
    >
      {/* Top quiet micro-legend */}
      <div className="flex items-center justify-between gap-3 text-[11px] font-mono-tech text-[var(--mw-color-text-muted)] px-1">
        <span className="inline-flex items-center gap-2">
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--mw-color-accent-primary)] mw-pulse-dot" />
          <span>Exchange topology · live spec</span>
        </span>
        <span className="hidden sm:inline">Hover or click a domain</span>
      </div>

      <svg viewBox="0 0 560 400" className="w-full flex-1 max-h-[340px] mx-auto my-2" fill="none">
        {/* Outer editorial frame lines */}
        <rect x="28" y="20" width="504" height="360" rx="12" stroke="var(--mw-color-border-subtle)" strokeWidth="1" />
        <line x1="280" y1="20" x2="280" y2="380" stroke="var(--mw-color-border-subtle)" strokeWidth="1" strokeDasharray="3 5" />
        <line x1="28" y1="200" x2="532" y2="200" stroke="var(--mw-color-border-subtle)" strokeWidth="1" strokeDasharray="3 5" />

        {/* Orbital verification rings */}
        <g className="mw-orbit-slow" style={{ transformOrigin: '280px 200px' }}>
          <circle cx="280" cy="200" r="118" stroke="var(--mw-color-border-strong)" strokeWidth="1" strokeDasharray="4 8" />
          <circle cx="398" cy="200" r="2.5" fill="var(--mw-color-accent-primary)" />
          <circle cx="162" cy="200" r="2" fill="var(--mw-color-text-muted)" />
        </g>
        <circle cx="280" cy="200" r="74" stroke="var(--mw-color-border-subtle)" strokeWidth="1" />

        {/* Outer domain links */}
        <path d="M132 102 Q280 42 428 102" stroke="var(--mw-color-border-subtle)" strokeWidth="1.05" />
        <path d="M132 298 Q280 358 428 298" stroke="var(--mw-color-border-subtle)" strokeWidth="1.05" />

        {/* A2A / MCP exchange edges to central core */}
        {HERO_NODES.map((node) => {
          const isHot = node.id === activeId;
          const ny = node.y < 200 ? 102 : 298;
          return (
            <path
              key={node.id}
              d={`M${node.cx} ${ny} L280 200`}
              stroke={isHot ? 'var(--mw-color-accent-primary)' : 'var(--mw-color-border-strong)'}
              strokeWidth={isHot ? 1.85 : 1.15}
              opacity={isHot ? 1 : 0.45}
              className={isHot ? 'mw-edge-active transition-opacity duration-200' : 'transition-opacity duration-200'}
            />
          );
        })}

        {/* Interactive Node Cards */}
        {HERO_NODES.map((node) => {
          const isHot = node.id === activeId;
          const ny = node.y < 200 ? 58 : 254;
          return (
            <g
              key={node.id}
              transform={`translate(${node.x}, ${ny})`}
              role="button"
              tabIndex={0}
              aria-label={`Inspect ${node.label} domain`}
              onMouseEnter={() => setActiveId(node.id)}
              onFocus={() => setActiveId(node.id)}
              onClick={() => {
                setActiveId(node.id);
                onSelectDomain?.(node.categoryId);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setActiveId(node.id);
                  onSelectDomain?.(node.categoryId);
                }
              }}
              className="cursor-pointer outline-none"
            >
              <rect
                width="88"
                height="88"
                rx="12"
                fill={isHot ? 'var(--mw-color-background-elevated)' : 'var(--mw-color-background-surface)'}
                stroke={isHot ? 'var(--mw-color-accent-primary)' : 'var(--mw-color-border-strong)'}
                strokeWidth={isHot ? 1.6 : 1}
                className="transition-all duration-200"
              />
              {node.id === 'engineering' && (
                <g transform="translate(22, 16)">
                  <polygon points="22,2 42,22 22,42 2,22" stroke={isHot ? 'var(--mw-color-accent-primary)' : 'var(--mw-color-text-secondary)'} strokeWidth="1.4" />
                  <polygon points="22,10 34,22 22,34 10,22" stroke="var(--mw-color-text-primary)" strokeWidth="1.2" />
                  <circle cx="22" cy="22" r="2.6" fill="var(--mw-color-accent-primary)" />
                </g>
              )}
              {node.id === 'research' && (
                <g transform="translate(22, 16)">
                  <circle cx="22" cy="22" r="16" stroke="var(--mw-color-border-strong)" strokeWidth="1" strokeDasharray="2 3" />
                  <line x1="22" y1="6" x2="36" y2="20" stroke={isHot ? 'var(--mw-color-accent-primary)' : 'var(--mw-color-text-secondary)'} strokeWidth="1.2" />
                  <line x1="36" y1="20" x2="18" y2="36" stroke="var(--mw-color-text-secondary)" strokeWidth="1" />
                  <line x1="18" y1="36" x2="10" y2="16" stroke="var(--mw-color-text-secondary)" strokeWidth="1" />
                  <circle cx="22" cy="6" r="2.5" fill="var(--mw-color-text-primary)" />
                  <circle cx="36" cy="20" r="2.6" fill="var(--mw-color-accent-primary)" />
                  <circle cx="18" cy="36" r="2.5" fill="var(--mw-color-text-primary)" />
                  <circle cx="10" cy="16" r="2.5" fill="var(--mw-color-text-primary)" />
                </g>
              )}
              {node.id === 'security' && (
                <g transform="translate(22, 16)">
                  <polygon points="22,4 40,36 4,36" stroke={isHot ? 'var(--mw-color-accent-primary)' : 'var(--mw-color-text-primary)'} strokeWidth="1.4" />
                  <polygon points="22,36 13,20 31,20" stroke="var(--mw-color-border-strong)" strokeWidth="1.1" />
                  <circle cx="22" cy="25" r="2.6" fill="var(--mw-color-accent-primary)" />
                </g>
              )}
              {node.id === 'operations' && (
                <g transform="translate(22, 16)">
                  <path d="M2 22 C8 8, 16 8, 22 22 C28 36, 36 36, 42 16" stroke={isHot ? 'var(--mw-color-accent-primary)' : 'var(--mw-color-text-primary)'} strokeWidth="1.6" strokeLinecap="round" />
                  <line x1="2" y1="22" x2="42" y2="22" stroke="var(--mw-color-border-strong)" strokeWidth="1" />
                  <circle cx="22" cy="22" r="2.6" fill="var(--mw-color-accent-primary)" />
                </g>
              )}
              <text
                x="44"
                y="75"
                textAnchor="middle"
                fill={isHot ? 'var(--mw-color-text-primary)' : 'var(--mw-color-text-secondary)'}
                fontSize="9.5"
                fontFamily="JetBrains Mono, monospace"
                fontWeight={isHot ? '600' : '400'}
              >
                {node.label}
              </text>
            </g>
          );
        })}

        {/* Central Exchange Settlement Core */}
        <g transform="translate(280, 200)">
          <circle r="44" fill="var(--mw-color-background-surface)" stroke="var(--mw-color-accent-primary)" strokeWidth="1.75" />
          <circle r="31" fill="var(--mw-color-accent-soft)" />
          <text y="-3" textAnchor="middle" fill="var(--mw-color-text-primary)" fontSize="10.5" fontWeight="600" fontFamily="Bricolage Grotesque, sans-serif">
            Exchange
          </text>
          <text y="12" textAnchor="middle" fill="var(--mw-color-accent-primary)" fontSize="9" fontFamily="JetBrains Mono, monospace">
            {active.protocol}
          </text>
        </g>

        <text x="280" y="38" textAnchor="middle" fill="var(--mw-color-text-muted)" fontSize="9" fontFamily="JetBrains Mono, monospace">
          Different models · Scoped context · Balanced ledger
        </text>
      </svg>

      {/* Bottom Interactive Domain Inspector Strip */}
      <div className="pt-3 border-t border-[var(--mw-color-border-subtle)] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs min-h-[48px]">
        <div className="min-w-0">
          <p className="font-medium text-[var(--mw-color-text-primary)] truncate">
            {active.label} <span className="text-[var(--mw-color-text-muted)] font-normal">· {active.topology}</span>
          </p>
          <p className="text-[11px] text-[var(--mw-color-text-muted)] truncate">{active.summary}</p>
        </div>
        {onSelectDomain && (
          <button
            type="button"
            onClick={() => onSelectDomain(active.categoryId)}
            className="text-[11px] font-mono-tech font-medium text-[var(--mw-color-accent-primary)] hover:underline whitespace-nowrap shrink-0 self-start sm:self-center"
          >
            Browse domain →
          </button>
        )}
      </div>
    </div>
  );
};
