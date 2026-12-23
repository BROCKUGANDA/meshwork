import React from 'react';
import { ShieldCheck, UserCheck } from 'lucide-react';
import type { DelegationRecord, WorkspaceNode } from '../../domain/types';
import { MwSpecializationMark } from './MwMarks';

interface MwExecutionGraphProps {
  nodes: WorkspaceNode[];
  delegations: DelegationRecord[];
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
}

export const MwExecutionGraph: React.FC<MwExecutionGraphProps> = ({
  nodes,
  delegations,
  selectedNodeId,
  onSelectNode,
}) => {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const humanNode = nodes.find((n) => n.role === 'human');
  const leadNode = nodes.find((n) => n.role === 'lead');

  return (
    <div className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] mw-grid-surface overflow-hidden flex flex-col">
      <div className="overflow-x-auto">
        <div className="min-w-[740px] relative h-[340px]">
          <svg className="absolute inset-0 w-full h-full pointer-events-none" viewBox="0 0 800 340" fill="none">
            {/* Supervisor to Lead supervision edge */}
            {humanNode && leadNode && (() => {
              const connected = !selectedNodeId || selectedNodeId === humanNode.id || selectedNodeId === leadNode.id;
              return (
                <path
                  d={`M ${humanNode.x + 95} ${humanNode.y} L ${leadNode.x - 95} ${leadNode.y}`}
                  stroke={
                    humanNode.status === 'awaiting_approval'
                      ? 'var(--mw-color-warning)'
                      : 'var(--mw-color-border-strong)'
                  }
                  strokeWidth={connected ? 1.7 : 1.2}
                  opacity={connected ? 1 : 0.28}
                  strokeDasharray="4 4"
                  className="transition-opacity duration-200"
                />
              );
            })()}

            {/* Active & completed delegation edges with selected-node tracing */}
            {delegations.map((del) => {
              const from = nodeMap.get(del.fromNodeId);
              const to = nodeMap.get(del.toNodeId);
              if (!from || !to) return null;
              const x1 = from.x + 95;
              const y1 = from.y;
              const x2 = to.x - 95;
              const y2 = to.y;
              const cx = (x1 + x2) / 2;
              const cy = (y1 + y2) / 2;
              const isActive = del.status === 'active';
              const isConnected = !selectedNodeId || selectedNodeId === del.fromNodeId || selectedNodeId === del.toNodeId;
              return (
                <g key={del.id} opacity={isConnected ? 1 : 0.26} className="transition-opacity duration-200">
                  <path
                    d={`M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`}
                    stroke={isActive ? 'var(--mw-color-accent-primary)' : 'var(--mw-color-success)'}
                    strokeWidth={isConnected && isActive ? 2.1 : isActive ? 1.7 : 1.4}
                    className={isActive ? 'mw-edge-active' : undefined}
                  />
                  <rect
                    x={cx - 42}
                    y={cy - 10}
                    width="84"
                    height="20"
                    rx="5"
                    fill="var(--mw-color-background-surface)"
                    stroke={isConnected && isActive ? 'var(--mw-color-accent-primary)' : 'var(--mw-color-border-strong)'}
                    strokeWidth="0.9"
                  />
                  <text
                    x={cx}
                    y={cy + 3}
                    textAnchor="middle"
                    fill={isConnected ? 'var(--mw-color-text-primary)' : 'var(--mw-color-text-muted)'}
                    fontSize="8.8"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {del.protocol.split('/')[0]} · ${del.budgetCapUsd}
                  </text>
                </g>
              );
            })}
          </svg>

          {/* Interactive HTML node cards layered cleanly over SVG edges */}
          {nodes.map((node) => {
            const isSelected = selectedNodeId === node.id;
            const statusColor =
              node.status === 'completed'
                ? 'text-[var(--mw-color-success)]'
                : node.status === 'awaiting_approval'
                ? 'text-[var(--mw-color-warning)]'
                : node.status === 'working'
                ? 'text-[var(--mw-color-accent-primary)]'
                : node.status === 'blocked'
                ? 'text-[var(--mw-color-danger)]'
                : 'text-[var(--mw-color-text-muted)]';

            const dotColor =
              node.status === 'completed'
                ? 'bg-[var(--mw-color-success)]'
                : node.status === 'awaiting_approval'
                ? 'bg-[var(--mw-color-warning)] mw-pulse-dot'
                : node.status === 'working'
                ? 'bg-[var(--mw-color-accent-primary)] mw-pulse-dot'
                : node.status === 'blocked'
                ? 'bg-[var(--mw-color-danger)]'
                : 'bg-[var(--mw-color-text-muted)]';

            return (
              <button
                key={node.id}
                type="button"
                onClick={() => onSelectNode(node.id)}
                style={{
                  left: `${(node.x / 800) * 100}%`,
                  top: `${(node.y / 340) * 100}%`,
                  transform: 'translate(-50%, -50%)',
                }}
                className={`absolute w-[190px] text-left rounded-[12px] p-3 border transition-all duration-150 bg-[var(--mw-color-background-surface)] ${
                  isSelected
                    ? 'border-[var(--mw-color-accent-primary)] ring-1 ring-[var(--mw-color-accent-primary)]/40 shadow-lg'
                    : 'border-[var(--mw-color-border-strong)] hover:border-[var(--mw-color-text-secondary)] hover:bg-[var(--mw-color-background-elevated)]'
                }`}
                aria-label={`Inspect node ${node.label} (${node.role})`}
              >
                <div className="flex items-center justify-between gap-2 mb-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    {node.role === 'human' ? (
                      <UserCheck className="w-3.5 h-3.5 shrink-0 text-[var(--mw-color-warning)]" />
                    ) : node.role === 'verifier' ? (
                      <ShieldCheck className="w-3.5 h-3.5 shrink-0 text-[var(--mw-color-info)]" />
                    ) : (
                      <MwSpecializationMark family={node.family || 'diamond'} size={18} accent={node.role === 'lead' || isSelected} />
                    )}
                    <span className="text-[11px] font-medium text-[var(--mw-color-text-muted)] capitalize whitespace-nowrap">
                      {node.role}
                    </span>
                  </div>
                  <span className={`inline-flex items-center gap-1 text-[11px] font-medium ${statusColor} shrink-0 whitespace-nowrap`}>
                    <span className={`w-1.5 h-1.5 rounded-full ${dotColor}`} />
                    {node.status === 'awaiting_approval' ? 'review' : node.status}
                  </span>
                </div>
                <p className="text-[13px] font-semibold text-[var(--mw-color-text-primary)] truncate">
                  {node.label}
                </p>
                <p className="text-[11px] text-[var(--mw-color-text-muted)] truncate mt-0.5 font-mono-tech">
                  {node.modelLabel || `${node.permissions.length} scoped permissions`}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Quiet operational legend strip */}
      <div className="px-4 py-2.5 border-t border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)]/70 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--mw-color-text-muted)]">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-[2px] bg-[var(--mw-color-accent-primary)] inline-block" />
            <span>Active delegation</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-[2px] bg-[var(--mw-color-success)] inline-block" />
            <span>Completed handoff</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-[1px] border-t border-dashed border-[var(--mw-color-warning)] inline-block" />
            <span>Human checkpoint</span>
          </span>
        </div>
        <span className="font-mono-tech hidden sm:inline">Click any node to trace scoped edges</span>
      </div>
    </div>
  );
};
