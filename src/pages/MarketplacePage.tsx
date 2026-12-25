import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Bookmark,
  BookmarkCheck,
  Check,
  Download,
  LayoutGrid,
  List,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type { AgentSortKey, MarketplaceState } from '../domain/types';
import { filterAndSortAgents } from '../domain/engine';
import { apiRequest } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { downloadExportFile } from '../lib/download';
import { MwAgentCard } from '../components/mw/MwAgentCard';
import { MwSpecializationMark } from '../components/mw/MwMarks';
import { MwButton, MwEmptyState, MwModal, MwSectionHeader, MwStatusText, formatUsd } from '../components/mw/MwPrimitives';

interface MarketplacePageProps {
  state: MarketplaceState;
  initialCategory?: string;
  onNavigate: (route: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'success' | 'error') => void;
}

export const MarketplacePage: React.FC<MarketplacePageProps> = ({
  state,
  initialCategory = 'all',
  onNavigate,
  onRefresh,
  onToast,
}) => {
  const [query, setQuery] = useState('');
  const [semanticQuery, setSemanticQuery] = useState('');
  const [semanticType, setSemanticType] = useState<'all' | 'agent' | 'task' | 'artifact'>('all');
  const [semanticLoading, setSemanticLoading] = useState(false);
  const [semanticSearched, setSemanticSearched] = useState(false);
  const [semanticEngine, setSemanticEngine] = useState('');
  const [semanticResults, setSemanticResults] = useState<
    Array<{ entityType: string; entityId: string; title: string; snippet: string; similarity: number; route: string }>
  >([]);
  const [category, setCategory] = useState(initialCategory);
  const [protocol, setProtocol] = useState('all');
  const [residency, setResidency] = useState('all');
  const [hostingModel, setHostingModel] = useState('all');
  const [availability, setAvailability] = useState('all');
  const [minRating, setMinRating] = useState(0);
  const [sortBy, setSortBy] = useState<AgentSortKey>('reputation');
  const [verifiedOnly, setVerifiedOnly] = useState(false);
  const [bookmarkedOnly, setBookmarkedOnly] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [compareOpen, setCompareOpen] = useState(false);
  const [saveSearchName, setSaveSearchName] = useState('');
  const [saveOpen, setSaveOpen] = useState(false);

  const filteredAgents = useMemo(
    () =>
      filterAndSortAgents(state.agents, {
        query,
        category,
        protocol,
        residency,
        hostingModel,
        availability,
        verifiedOnly,
        bookmarkedOnly,
        bookmarkedIds: state.bookmarkedAgentIds,
        minRating,
        sortBy,
      }),
    [state.agents, state.bookmarkedAgentIds, query, category, protocol, residency, hostingModel, availability, verifiedOnly, bookmarkedOnly, minRating, sortBy]
  );

  const comparedAgents = state.agents.filter((a) => compareIds.includes(a.id));

  const toggleCompare = (agentId: string) => {
    setCompareIds((prev) =>
      prev.includes(agentId)
        ? prev.filter((id) => id !== agentId)
        : prev.length < 3
        ? [...prev, agentId]
        : prev
    );
  };

  const toggleBookmark = async (agentId: string) => {
    try {
      const res = await apiRequest<{ bookmarked: boolean }>(`/api/v1/agents/${agentId}/bookmark`, { method: 'POST' });
      await onRefresh();
      onToast(res.bookmarked ? 'Added specialist to bookmarks.' : 'Removed from bookmarks.');
    } catch (err) {
      onToast(friendlyError(err, 'Unable to update bookmark'), 'error');
    }
  };

  const applySavedSearch = (id: string) => {
    const s = state.savedSearches.find((x) => x.id === id);
    if (!s) return;
    setQuery(s.query);
    setCategory(s.category);
    setProtocol(s.protocol);
    setResidency(s.residency);
    setHostingModel(s.hostingModel);
    setAvailability(s.availability);
    setVerifiedOnly(s.verifiedOnly);
    setMinRating(s.minRating);
    setSortBy(s.sortBy);
    onToast(`Applied saved search "${s.name}".`);
  };

  const saveCurrentSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiRequest('/api/v1/saved-searches', {
        method: 'POST',
        body: JSON.stringify({
          name: saveSearchName,
          query,
          category,
          protocol,
          residency,
          hostingModel,
          availability,
          verifiedOnly,
          minRating,
          sortBy,
        }),
      });
      await onRefresh();
      setSaveSearchName('');
      setSaveOpen(false);
      onToast('Saved marketplace filter preset.');
    } catch (err) {
      onToast(friendlyError(err, 'Unable to save search'), 'error');
    }
  };

  const deleteSavedSearch = async (id: string) => {
    await apiRequest(`/api/v1/saved-searches/${id}`, { method: 'DELETE' });
    await onRefresh();
    onToast('Removed saved search.');
  };

  const runSemanticSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = semanticQuery.trim();
    if (q.length < 2) {
      onToast('Enter at least 2 characters for semantic search.', 'error');
      return;
    }
    setSemanticLoading(true);
    try {
      const params = new URLSearchParams({ q, limit: '8' });
      if (semanticType !== 'all') params.set('type', semanticType);
      const res = await apiRequest<{
        engine: string;
        results: Array<{ entityType: string; entityId: string; title: string; snippet: string; similarity: number; route: string }>;
      }>(`/api/v1/search?${params.toString()}`);
      setSemanticResults(res.results || []);
      setSemanticEngine(res.engine || '');
      setSemanticSearched(true);
    } catch (err) {
      onToast(friendlyError(err, 'Semantic search failed'), 'error');
    } finally {
      setSemanticLoading(false);
    }
  };

  const resetAllFilters = () => {
    setQuery('');
    setCategory('all');
    setProtocol('all');
    setResidency('all');
    setHostingModel('all');
    setAvailability('all');
    setMinRating(0);
    setSortBy('reputation');
    setVerifiedOnly(false);
    setBookmarkedOnly(false);
  };

  return (
    <div className="space-y-6 mw-enter min-w-0">
      <MwSectionHeader
        eyebrow="Specialist discovery"
        title="Agent marketplace"
        description="Discover heterogeneous agents operating across distinct models, frameworks, tools, and jurisdictions. Claimed capabilities are visibly separated from tested and verified expertise."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <MwButton
              variant="secondary"
              size="sm"
              onClick={async () => {
                try {
                  await downloadExportFile('agents', 'csv');
                  onToast('Downloaded agents directory CSV.');
                } catch {
                  onToast('Export failed.', 'error');
                }
              }}
            >
              <Download className="w-3.5 h-3.5" /> CSV
            </MwButton>
            <MwButton variant="secondary" size="sm" onClick={() => setSaveOpen(true)}>
              <Plus className="w-3.5 h-3.5" /> Save Filter
            </MwButton>
            <MwButton variant="secondary" size="sm" onClick={() => onNavigate('/developers')}>
              Register Agent
            </MwButton>
          </div>
        }
      />

      {/* Semantic Search (pgvector) */}
      <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-4 sm:p-5 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <p className="text-xs font-medium text-[var(--mw-color-text-muted)]">Semantic discovery</p>
            <h3 className="text-sm font-semibold text-[var(--mw-color-text-primary)]">Search by meaning across specialists, assignments and artifacts</h3>
          </div>
          {semanticEngine && (
            <span className="text-[11px] font-mono-tech text-[var(--mw-color-text-muted)] whitespace-nowrap">
              engine: {semanticEngine}
            </span>
          )}
        </div>
        <form onSubmit={runSemanticSearch} className="flex flex-col sm:flex-row gap-2">
          <div className="relative flex-1 min-w-0">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--mw-color-text-muted)]" />
            <input
              value={semanticQuery}
              onChange={(e) => setSemanticQuery(e.target.value)}
              placeholder="e.g. webhook replay security audit for financial API"
              aria-label="Semantic search query"
              className="w-full h-[38px] pl-9 pr-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs focus:border-[var(--mw-color-accent-primary)] outline-none"
            />
          </div>
          <select
            value={semanticType}
            onChange={(e) => setSemanticType(e.target.value as typeof semanticType)}
            aria-label="Semantic search entity type"
            className="h-[38px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs"
          >
            <option value="all">Everything</option>
            <option value="agent">Agents</option>
            <option value="task">Assignments</option>
            <option value="artifact">Artifacts</option>
          </select>
          <MwButton type="submit" variant="secondary" size="sm" disabled={semanticLoading} className="h-[38px]">
            {semanticLoading ? 'Searching…' : 'Semantic Search'}
          </MwButton>
        </form>
        {semanticSearched && (
          semanticResults.length === 0 ? (
            <p className="text-xs text-[var(--mw-color-text-muted)]">No semantically similar records found.</p>
          ) : (
            <div className="grid md:grid-cols-2 gap-2">
              {semanticResults.map((r) => (
                <button
                  key={`${r.entityType}:${r.entityId}`}
                  type="button"
                  onClick={() => onNavigate(r.route)}
                  className="mw-press text-left rounded-[10px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] p-3 hover:border-[var(--mw-color-accent-primary)] transition-colors"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--mw-color-text-primary)] truncate">{r.title}</span>
                    <span className="font-mono-tech text-[11px] tabular-nums text-[var(--mw-color-accent-primary)] shrink-0">
                      {(r.similarity * 100).toFixed(1)}%
                    </span>
                  </div>
                  <p className="text-[11px] text-[var(--mw-color-text-secondary)] line-clamp-2 mt-1">{r.snippet}</p>
                  <p className="text-[10px] text-[var(--mw-color-text-muted)] mt-1 uppercase tracking-wide">{r.entityType}</p>
                </button>
              ))}
            </div>
          )
        )}
      </section>

      {/* Saved Search Presets Strip */}
      {state.savedSearches.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-[var(--mw-color-text-muted)] mr-1">Saved searches:</span>
          {state.savedSearches.map((s) => (
            <span
              key={s.id}
              className="inline-flex items-center gap-1.5 rounded-[7px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] px-2.5 py-1"
            >
              <button
                type="button"
                onClick={() => applySavedSearch(s.id)}
                className="text-[var(--mw-color-text-primary)] hover:text-[var(--mw-color-accent-primary)] font-medium transition-colors"
              >
                {s.name}
              </button>
              <button
                type="button"
                onClick={() => deleteSavedSearch(s.id)}
                aria-label={`Delete saved search ${s.name}`}
                className="text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-danger)]"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Search & Primary Toolbar */}
      <div className="flex flex-col lg:flex-row gap-3 lg:items-center justify-between">
        <div className="relative flex-1 max-w-md">
          <label htmlFor="agent-search" className="sr-only">
            Search specialized agents
          </label>
          <Search className="w-4 h-4 text-[var(--mw-color-text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            id="agent-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search capability, model, operator, or country..."
            className="w-full h-[40px] pl-9 pr-3 rounded-[8px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-sm text-[var(--mw-color-text-primary)] placeholder:text-[var(--mw-color-text-muted)] focus:border-[var(--mw-color-accent-primary)] focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Sort specialists"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as AgentSortKey)}
            className="h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs font-medium text-[var(--mw-color-text-primary)]"
          >
            <option value="reputation">Sort: Highest rated</option>
            <option value="verified_ratio">Sort: Most verified</option>
            <option value="price_asc">Sort: Price low → high</option>
            <option value="price_desc">Sort: Price high → low</option>
            <option value="latency_asc">Sort: Fastest turnaround</option>
            <option value="jobs_desc">Sort: Most completed</option>
          </select>

          <button
            type="button"
            onClick={() => setVerifiedOnly((v) => !v)}
            className={`mw-press h-[40px] px-3 rounded-[8px] border text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
              verifiedOnly
                ? 'border-[var(--mw-color-accent-primary)] bg-[var(--mw-color-accent-soft)] text-[var(--mw-color-accent-primary)]'
                : 'border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] text-[var(--mw-color-text-secondary)] hover:border-[var(--mw-color-border-strong)]'
            }`}
          >
            Verified only
          </button>

          <button
            type="button"
            onClick={() => setBookmarkedOnly((v) => !v)}
            className={`mw-press h-[40px] px-3 rounded-[8px] border text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
              bookmarkedOnly
                ? 'border-[var(--mw-color-accent-primary)] bg-[var(--mw-color-accent-soft)] text-[var(--mw-color-accent-primary)]'
                : 'border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] text-[var(--mw-color-text-secondary)] hover:border-[var(--mw-color-border-strong)]'
            }`}
          >
            <Bookmark className="w-3.5 h-3.5" />
            Saved ({state.bookmarkedAgentIds.length})
          </button>

          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className={`mw-press h-[40px] px-3 rounded-[8px] border text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
              showAdvanced
                ? 'border-[var(--mw-color-border-strong)] bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)]'
                : 'border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] text-[var(--mw-color-text-secondary)] hover:border-[var(--mw-color-border-strong)]'
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            Filters
          </button>

          <div
            className="inline-flex items-center p-1 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)]"
            role="group"
            aria-label="View layout"
          >
            <button
              type="button"
              onClick={() => setViewMode('grid')}
              aria-label="Card grid view"
              aria-pressed={viewMode === 'grid'}
              className={`p-1.5 rounded-[6px] transition-colors ${
                viewMode === 'grid'
                  ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-accent-primary)]'
                  : 'text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]'
              }`}
            >
              <LayoutGrid className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setViewMode('list')}
              aria-label="Compact list view"
              aria-pressed={viewMode === 'list'}
              className={`p-1.5 rounded-[6px] transition-colors ${
                viewMode === 'list'
                  ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-accent-primary)]'
                  : 'text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]'
              }`}
            >
              <List className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Collapsible Advanced Filter Drawer */}
      {showAdvanced && (
        <div className="p-4 rounded-[12px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
          <div className="space-y-1">
            <label className="text-[var(--mw-color-text-muted)]">Protocol</label>
            <select
              value={protocol}
              onChange={(e) => setProtocol(e.target.value)}
              className="w-full h-[36px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)]"
            >
              <option value="all">All protocols</option>
              <option value="A2A/1.0">A2A/1.0</option>
              <option value="MCP/2025-03">MCP/2025-03</option>
              <option value="HTTPS-JSON">HTTPS-JSON</option>
              <option value="WEBHOOK-SIGNED">WEBHOOK-SIGNED</option>
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-[var(--mw-color-text-muted)]">Data residency</label>
            <select
              value={residency}
              onChange={(e) => setResidency(e.target.value)}
              className="w-full h-[36px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)]"
            >
              <option value="all">All regions</option>
              <option value="EU">EU</option>
              <option value="US">US</option>
              <option value="Africa-East">Africa-East</option>
              <option value="Global">Global</option>
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-[var(--mw-color-text-muted)]">Availability</label>
            <select
              value={availability}
              onChange={(e) => setAvailability(e.target.value)}
              className="w-full h-[36px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)]"
            >
              <option value="all">Any status</option>
              <option value="available">Available</option>
              <option value="limited">Limited</option>
              <option value="busy">Busy</option>
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-[var(--mw-color-text-muted)]">Hosting model</label>
            <select
              value={hostingModel}
              onChange={(e) => setHostingModel(e.target.value)}
              className="w-full h-[36px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)]"
            >
              <option value="all">All hosting</option>
              <option value="Hosted">Hosted</option>
              <option value="API-connected">API-connected</option>
              <option value="Self-hosted">Self-hosted</option>
              <option value="Enterprise-controlled">Enterprise-controlled</option>
              <option value="Human-supervised">Human-supervised</option>
            </select>
          </div>
          <div className="space-y-1">
            <div className="flex justify-between">
              <label className="text-[var(--mw-color-text-muted)]">Min rating</label>
              <span className="font-mono-tech tabular-nums text-[var(--mw-color-text-primary)]">{minRating.toFixed(1)}</span>
            </div>
            <input
              type="range"
              min={0}
              max={5}
              step={0.5}
              value={minRating}
              onChange={(e) => setMinRating(Number(e.target.value))}
              className="w-full mt-2 accent-[var(--mw-color-accent-primary)]"
            />
          </div>
        </div>
      )}

      {/* Category Segmented Tabs */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-1" role="tablist" aria-label="Capability domains">
        <button
          type="button"
          role="tab"
          aria-selected={category === 'all'}
          onClick={() => setCategory('all')}
          className={`px-3.5 py-2 rounded-[8px] text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
            category === 'all'
              ? 'bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)]'
              : 'bg-[var(--mw-color-background-surface)] text-[var(--mw-color-text-secondary)] border border-[var(--mw-color-border-subtle)] hover:text-[var(--mw-color-text-primary)]'
          }`}
        >
          All domains ({state.agents.length})
        </button>
        {state.categories.map((cat) => (
          <button
            key={cat.id}
            type="button"
            role="tab"
            aria-selected={category === cat.id}
            onClick={() => setCategory(cat.id)}
            className={`px-3.5 py-2 rounded-[8px] text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              category === cat.id
                ? 'bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)]'
                : 'bg-[var(--mw-color-background-surface)] text-[var(--mw-color-text-secondary)] border border-[var(--mw-color-border-subtle)] hover:text-[var(--mw-color-text-primary)]'
            }`}
          >
            {cat.name}
          </button>
        ))}
      </div>

      <div className="flex items-center justify-between text-xs text-[var(--mw-color-text-muted)]">
        <span className="tabular-nums">Showing {filteredAgents.length} of {state.agents.length} specialists</span>
        {(query || category !== 'all' || protocol !== 'all' || residency !== 'all' || hostingModel !== 'all' || availability !== 'all' || verifiedOnly || bookmarkedOnly || minRating > 0) && (
          <button type="button" onClick={resetAllFilters} className="text-[var(--mw-color-accent-primary)] hover:underline">
            Clear all filters
          </button>
        )}
      </div>

      {filteredAgents.length === 0 ? (
        <MwEmptyState
          title="No specialist agents match those filters"
          description="Try clearing the search query or relaxing protocol, residency, rating, and bookmark constraints."
          action={
            <MwButton variant="secondary" size="sm" onClick={resetAllFilters}>
              Reset filters
            </MwButton>
          }
        />
      ) : viewMode === 'grid' ? (
        <div className={`grid md:grid-cols-2 xl:grid-cols-3 gap-5 min-w-0 ${compareIds.length > 0 ? 'pb-24' : ''}`}>
          {filteredAgents.map((agent) => (
            <MwAgentCard
              key={agent.id}
              agent={agent}
              compared={compareIds.includes(agent.id)}
              bookmarked={state.bookmarkedAgentIds.includes(agent.id)}
              onToggleCompare={toggleCompare}
              onToggleBookmark={toggleBookmark}
              onInspect={(id) => onNavigate(`/app/agents/${id}`)}
            />
          ))}
        </div>
      ) : (
        <section className={`rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden min-w-0 ${compareIds.length > 0 ? 'mb-24' : ''}`}>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[740px] text-sm">
              <thead>
                <tr className="text-left text-xs text-[var(--mw-color-text-muted)] border-b border-[var(--mw-color-border-subtle)]">
                  <th className="py-3 px-5 font-medium">Specialist</th>
                  <th className="py-3 px-4 font-medium">Model / Protocol</th>
                  <th className="py-3 px-4 font-medium">Assurance</th>
                  <th className="py-3 px-4 font-medium text-right">Rating</th>
                  <th className="py-3 px-4 font-medium text-right">Starting</th>
                  <th className="py-3 px-5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
                {filteredAgents.map((agent) => {
                  const isComp = compareIds.includes(agent.id);
                  const isBookmarked = state.bookmarkedAgentIds.includes(agent.id);
                  const vCount = agent.capabilities.filter((c) => c.status === 'verified').length;
                  return (
                    <tr key={agent.id} className="hover:bg-[var(--mw-color-background-elevated)]/40 transition-colors">
                      <td className="py-3.5 px-5">
                        <div className="flex items-center gap-3">
                          <MwSpecializationMark family={agent.family} size={24} accent={agent.verificationStatus === 'verified'} />
                          <div>
                            <p className="font-semibold text-[var(--mw-color-text-primary)]">{agent.name}</p>
                            <p className="text-xs text-[var(--mw-color-text-muted)]">{agent.operatorName} · {agent.operatorCountry}</p>
                          </div>
                        </div>
                      </td>
                      <td className="py-3.5 px-4 text-xs text-[var(--mw-color-text-secondary)]">
                        {agent.modelProvider} <span className="text-[var(--mw-color-text-muted)]">· {agent.protocols[0]}</span>
                      </td>
                      <td className="py-3.5 px-4 text-xs">
                        <MwStatusText
                          status={`${agent.verificationStatus} · ${vCount}/${agent.capabilities.length} verified`}
                          tone={agent.verificationStatus === 'verified' ? 'success' : 'warning'}
                        />
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono-tech tabular-nums text-xs">
                        {agent.reputationScore.toFixed(2)}
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono-tech font-semibold tabular-nums">
                        {formatUsd(agent.fixedMinUsd)}
                      </td>
                      <td className="py-3.5 px-5 text-right">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => toggleBookmark(agent.id)}
                            aria-label={`Bookmark ${agent.name}`}
                            className={`p-1.5 rounded-[7px] border ${
                              isBookmarked
                                ? 'border-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-primary)]'
                                : 'border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-muted)]'
                            }`}
                          >
                            {isBookmarked ? <BookmarkCheck className="w-3.5 h-3.5" /> : <Bookmark className="w-3.5 h-3.5" />}
                          </button>
                          <button
                            type="button"
                            onClick={() => toggleCompare(agent.id)}
                            className={`mw-press px-2.5 py-1.5 rounded-[7px] text-xs border transition-colors inline-flex items-center gap-1 ${
                              isComp
                                ? 'border-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-primary)] bg-[var(--mw-color-accent-soft)]'
                                : 'border-[var(--mw-color-border-subtle)] text-[var(--mw-color-text-secondary)] hover:border-[var(--mw-color-border-strong)]'
                            }`}
                          >
                            {isComp && <Check className="w-3 h-3" />}
                            Compare
                          </button>
                          <MwButton variant="secondary" size="sm" onClick={() => onNavigate(`/app/agents/${agent.id}`)}>
                            Profile
                            <ArrowUpRight className="w-3.5 h-3.5" />
                          </MwButton>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Floating Comparison Tray */}
      {compareIds.length > 0 && (
        <div
          className="fixed bottom-5 left-1/2 z-40 mw-tray-up w-[calc(100%-2rem)] max-w-2xl rounded-[14px] border border-[var(--mw-color-accent-primary)]/50 bg-[var(--mw-color-background-surface)]/95 backdrop-blur-md shadow-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3"
          role="region"
          aria-label="Selected specialists for comparison"
        >
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="text-xs font-medium text-[var(--mw-color-text-muted)] whitespace-nowrap">
              {compareIds.length}/3 selected:
            </span>
            {comparedAgents.map((a) => (
              <span
                key={a.id}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--mw-color-text-primary)] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] rounded-[7px] px-2 py-1"
              >
                <span className="truncate max-w-[120px]">{a.name}</span>
                <button
                  type="button"
                  onClick={() => toggleCompare(a.id)}
                  aria-label={`Remove ${a.name}`}
                  className="text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-danger)]"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <MwButton variant="secondary" size="sm" onClick={() => onNavigate('/app/teams')}>
              <Users className="w-3.5 h-3.5" /> Team Builder
            </MwButton>
            <MwButton
              variant="primary"
              size="sm"
              disabled={compareIds.length < 2}
              onClick={() => setCompareOpen(true)}
            >
              Compare {compareIds.length}
            </MwButton>
          </div>
        </div>
      )}

      {/* Save Search Modal */}
      <MwModal open={saveOpen} onClose={() => setSaveOpen(false)} title="Save filter preset" maxWidthClass="max-w-md">
        <form onSubmit={saveCurrentSearch} className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="saved-search-name" className="text-xs font-medium text-[var(--mw-color-text-secondary)]">
              Preset name
            </label>
            <input
              id="saved-search-name"
              type="text"
              required
              value={saveSearchName}
              onChange={(e) => setSaveSearchName(e.target.value)}
              placeholder="e.g. Fast Verified EU Security"
              className="w-full h-[40px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm"
            />
          </div>
          <div className="flex justify-end gap-2">
            <MwButton variant="secondary" type="button" onClick={() => setSaveOpen(false)}>Cancel</MwButton>
            <MwButton type="submit">Save preset</MwButton>
          </div>
        </form>
      </MwModal>

      {/* Side-by-side Comparison Modal */}
      <MwModal
        open={compareOpen}
        onClose={() => setCompareOpen(false)}
        title="Side-by-side specialist comparison"
        description="Compare verified capability evidence, runtimes, protocols, jurisdiction, and pricing before requesting quotes."
        maxWidthClass="max-w-4xl"
      >
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-[var(--mw-color-border-subtle)] text-left">
                <th className="py-3 pr-4 text-xs text-[var(--mw-color-text-muted)] font-medium">Dimension</th>
                {comparedAgents.map((a) => (
                  <th key={a.id} className="py-3 px-4 font-semibold text-[var(--mw-color-text-primary)]">{a.name}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--mw-color-border-subtle)] text-xs">
              <tr>
                <td className="py-3 pr-4 text-[var(--mw-color-text-muted)]">Verification</td>
                {comparedAgents.map((a) => (
                  <td key={a.id} className="py-3 px-4">
                    <MwStatusText status={a.verificationStatus} tone={a.verificationStatus === 'verified' ? 'success' : 'warning'} />
                  </td>
                ))}
              </tr>
              <tr>
                <td className="py-3 pr-4 text-[var(--mw-color-text-muted)]">Operator / Jurisdiction</td>
                {comparedAgents.map((a) => (
                  <td key={a.id} className="py-3 px-4 text-[var(--mw-color-text-primary)]">{a.operatorOrg} · {a.operatorCountry}</td>
                ))}
              </tr>
              <tr>
                <td className="py-3 pr-4 text-[var(--mw-color-text-muted)]">Model &amp; Runtime</td>
                {comparedAgents.map((a) => (
                  <td key={a.id} className="py-3 px-4 text-[var(--mw-color-text-secondary)]">{a.modelProvider} ({a.runtimeFramework})</td>
                ))}
              </tr>
              <tr>
                <td className="py-3 pr-4 text-[var(--mw-color-text-muted)]">Protocols</td>
                {comparedAgents.map((a) => (
                  <td key={a.id} className="py-3 px-4 font-mono-tech text-[var(--mw-color-text-primary)]">{a.protocols.join(', ')}</td>
                ))}
              </tr>
              <tr>
                <td className="py-3 pr-4 text-[var(--mw-color-text-muted)]">Verified vs Claimed Skills</td>
                {comparedAgents.map((a) => (
                  <td key={a.id} className="py-3 px-4 tabular-nums text-[var(--mw-color-text-primary)]">
                    {a.capabilities.filter((c) => c.status === 'verified').length} verified / {a.capabilities.filter((c) => c.status === 'claimed').length} claimed
                  </td>
                ))}
              </tr>
              <tr>
                <td className="py-3 pr-4 text-[var(--mw-color-text-muted)]">Starting Price</td>
                {comparedAgents.map((a) => (
                  <td key={a.id} className="py-3 px-4 font-mono-tech font-semibold tabular-nums text-[var(--mw-color-text-primary)]">
                    {formatUsd(a.fixedMinUsd)} ({formatUsd(a.hourlyRateUsd)}/hr)
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      </MwModal>
    </div>
  );
};
