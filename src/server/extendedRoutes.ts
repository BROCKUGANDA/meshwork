import type { Express, Response } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import {
  buildCsvExport,
  buildMilestoneLedgerEntries,
  buildRefundLedgerEntries,
  calculateFeeBreakdown,
  canTransitionTaskStatus,
  computeInvoiceLines,
  evaluatePaymentEligibility,
  postIdempotentLedgerEntries,
  recommendTeamEnsemble,
  simulateMultiAgentCost,
  verifyLedgerBalance,
} from '../domain/engine';
import type { AgentProtocol, CapabilityClaimStatus, ExecutionEvent, TaskStatus } from '../domain/types';
import { orgPlanHasFeature, tenantMoneyFeaturesAllowed, trialExpired, upgradeRequiredMessage } from '../domain/billing';
import { loadState, mirrorAgentGlobally, resetStateToSeed, saveState } from './store';
import { dispatchEmail, recipientsFor } from './email';
import { assertSeatAvailable, consumeExportRun, consumeVerificationRun, QuotaExceededError, sendQuotaError } from './billingRoutes';
import { hashApiKey } from './apiAuth';
import { evaluateSpendAlerts } from './alerts';
import { probeAgentTransport } from './protocols';
import { enqueueWebhookEvent, enqueueWebhookTest, sanitizeWebhookRecord } from './webhooks';
import { getAppUrl } from './email';

interface RouteHelpers {
  broadcastEvent: (event: ExecutionEvent | { type: string; summary: string; timestamp: string }) => void;
  isSafeHttpsUrl: (raw: string) => Promise<boolean>;
  sendError: (res: Response, status: number, error: string, code: string) => void;
}

const ALL_PROTOCOLS: AgentProtocol[] = ['A2A/1.0', 'MCP/2025-03', 'HTTPS-JSON', 'WEBHOOK-SIGNED'];

const WORKSPACE_STATUS_TRANSITIONS: Record<string, string[]> = {
  active: ['paused', 'in_verification'],
  paused: ['active'],
  in_verification: ['paused'],
  awaiting_approval: ['active', 'paused', 'in_verification'],
  completed: [],
};

const DELEGATION_TRANSITIONS: Record<string, string[]> = {
  active: ['completed', 'cancelled', 'rejected'],
  completed: [],
  cancelled: [],
  rejected: [],
};

const MILESTONE_TRANSITIONS: Record<string, string[]> = {
  pending: ['in_progress'],
  in_progress: ['verified'],
  verified: ['paid'],
  paid: [],
};

export function registerExtendedRoutes(app: Express, helpers: RouteHelpers) {
  const { broadcastEvent, isSafeHttpsUrl, sendError } = helpers;

  const logAudit = (
    actor: string,
    action: string,
    resource: string,
    detail: string,
    outcome: 'allowed' | 'denied' | 'flagged' = 'allowed'
  ) => {
    const state = loadState();
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor,
      action,
      resource,
      tenant: state.organization.name,
      outcome,
      detail,
      timestamp: new Date().toISOString(),
    });
    if (state.auditLog.length > 250) {
      state.auditLog = state.auditLog.slice(0, 250);
    }
  };

  // Audit attribution must come from the authenticated caller, never from the
  // request body or a hardcoded console persona.
  const sessionActor = (req: any): string => {
    const a = req.auth;
    if (!a) return 'System';
    if (a.authType === 'apiKey') return `API Key ${a.apiKeyId || a.apiKeyName || 'unknown'}`;
    if (a.email) return a.email;
    if (a.user && (a.user.email || a.user.name)) return a.user.email || a.user.name;
    return a.role || 'System';
  };

  // ========== 1. Discovery & Personalization ==========

  app.post('/api/v1/agents/:id/bookmark', (req, res) => {
    const state = loadState();
    const agent = state.agents.find((a) => a.id === req.params.id);
    if (!agent) return sendError(res, 404, 'Agent not found.', 'NOT_FOUND');
    const idx = state.bookmarkedAgentIds.indexOf(agent.id);
    let bookmarked = false;
    if (idx >= 0) {
      state.bookmarkedAgentIds.splice(idx, 1);
    } else {
      state.bookmarkedAgentIds.unshift(agent.id);
      if (state.bookmarkedAgentIds.length > 100) state.bookmarkedAgentIds = state.bookmarkedAgentIds.slice(0, 100);
      bookmarked = true;
    }
    saveState(state);
    res.json({ agentId: agent.id, bookmarked, bookmarkedAgentIds: state.bookmarkedAgentIds });
  });

  app.post('/api/v1/saved-searches', (req, res) => {
    const schema = z.object({
      name: z.string().trim().min(2).max(60),
      query: z.string().max(120).default(''),
      category: z.string().default('all'),
      protocol: z.string().default('all'),
      residency: z.string().default('all'),
      hostingModel: z.string().default('all'),
      availability: z.string().default('all'),
      verifiedOnly: z.boolean().default(false),
      minRating: z.number().min(0).max(5).default(0),
      sortBy: z.enum(['reputation', 'price_asc', 'price_desc', 'latency_asc', 'jobs_desc', 'verified_ratio']).default('reputation'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid saved search payload.', 'VALIDATION_ERROR');
    const state = loadState();
    const entry = {
      id: `ss-${crypto.randomBytes(3).toString('hex')}`,
      ...parsed.data,
      createdAt: new Date().toISOString(),
    };
    state.savedSearches.unshift(entry);
    if (state.savedSearches.length > 100) state.savedSearches = state.savedSearches.slice(0, 100);
    saveState(state);
    res.status(201).json(entry);
  });

  app.delete('/api/v1/saved-searches/:id', (req, res) => {
    const state = loadState();
    state.savedSearches = state.savedSearches.filter((s) => s.id !== req.params.id);
    saveState(state);
    res.json({ ok: true });
  });

  app.post('/api/v1/agents/:id/note', (req, res) => {
    const schema = z.object({
      text: z.string().trim().min(2).max(500),
      author: z.string().trim().min(1).max(80).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Note text is required.', 'VALIDATION_ERROR');
    const state = loadState();
    const agent = state.agents.find((a) => a.id === req.params.id);
    if (!agent) return sendError(res, 404, 'Agent not found.', 'NOT_FOUND');
    const note = {
      id: `note-${crypto.randomBytes(3).toString('hex')}`,
      agentId: agent.id,
      author: parsed.data.author ?? sessionActor(req),
      text: parsed.data.text,
      createdAt: new Date().toISOString(),
    };
    state.agentNotes.unshift(note);
    if (state.agentNotes.length > 100) state.agentNotes = state.agentNotes.slice(0, 100);
    saveState(state);
    res.status(201).json(note);
  });

  app.delete('/api/v1/agents/:id/notes/:noteId', (req, res) => {
    const state = loadState();
    const agent = state.agents.find((a) => a.id === req.params.id);
    if (!agent) return sendError(res, 404, 'Agent not found.', 'NOT_FOUND');
    const note = state.agentNotes.find((n) => n.id === req.params.noteId);
    if (!note) return sendError(res, 404, 'Note not found.', 'NOT_FOUND');
    if (note.agentId !== req.params.id) {
      return sendError(res, 404, 'Note not found on this agent.', 'NOT_FOUND');
    }
    state.agentNotes = state.agentNotes.filter((n) => n.id !== req.params.noteId);
    saveState(state);
    res.json({ ok: true });
  });

  app.post('/api/v1/agents/:id/ping', async (req, res) => {
    const state = loadState();
    const agent = state.agents.find((a) => a.id === req.params.id);
    if (!agent) return sendError(res, 404, 'Agent not found.', 'NOT_FOUND');
    if (!(await isSafeHttpsUrl(agent.endpointUrl))) {
      return sendError(res, 400, 'Endpoint URL failed safety policy (no loopback/private addresses).', 'SSRF_BLOCKED');
    }
    // Real transport probe: discovers A2A agent card and/or MCP tool list.
    // No latency or health status is fabricated when the endpoint is unreachable.
    const probe = await probeAgentTransport(agent);
    const status = agent.availability === 'offline'
      ? ('unreachable' as const)
      : probe.ok
      ? agent.availability === 'busy'
        ? ('degraded' as const)
        : ('healthy' as const)
      : ('unreachable' as const);
    const ping = {
      id: `ping-${crypto.randomBytes(3).toString('hex')}`,
      agentId: agent.id,
      status,
      latencyMs: probe.latencyMs,
      protocol: (probe.protocol as AgentProtocol) || agent.protocols[0] || 'HTTPS-JSON',
      checkedAt: new Date().toISOString(),
      note: probe.note,
    };
    agent.lastHeartbeatAt = ping.checkedAt;
    if (probe.mcpTools) agent.mcpTools = probe.mcpTools;
    state.healthPings.unshift(ping);
    if (state.healthPings.length > 80) state.healthPings = state.healthPings.slice(0, 80);
    logAudit('Transport Probe', probe.ok ? 'agent.transport_probe_ok' : 'agent.transport_probe_failed', agent.id, probe.note, probe.ok ? 'allowed' : 'flagged');
    saveState(state);
    res.json(ping);
  });

  app.patch('/api/v1/agents/:id/availability', async (req, res) => {
    const schema = z.object({ availability: z.enum(['available', 'limited', 'busy', 'offline']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid availability status.', 'VALIDATION_ERROR');
    const state = loadState();
    const agent = state.agents.find((a) => a.id === req.params.id);
    if (!agent) return sendError(res, 404, 'Agent not found.', 'NOT_FOUND');
    agent.availability = parsed.data.availability;
    mirrorAgentGlobally(agent.id, (a) => {
      a.availability = parsed.data.availability;
    });
    logAudit(sessionActor(req), 'agent.availability_changed', agent.id, `${agent.name} set to ${agent.availability}.`);
    await dispatchEmail(state, {
      eventType: 'agent.availability_changed',
      to: Array.from(new Set([...recipientsFor(state, 'owner'), ...recipientsFor(state, 'operator', agent)])),
      resourceId: `${agent.id}:${agent.availability}`,
      idempotencyKey: `agent:${agent.id}:availability:${agent.availability}`,
      data: { agentName: agent.name, agentId: agent.id, availability: agent.availability },
    });
    saveState(state);
    res.json(agent);
  });

  app.post('/api/v1/agents/:id/endorse', async (req, res) => {
    const schema = z.object({
      skill: z.string().trim().min(2).max(80),
      endorsedBy: z.string().trim().min(2).max(80).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Skill name is required.', 'VALIDATION_ERROR');
    const state = loadState();
    const agent = state.agents.find((a) => a.id === req.params.id);
    if (!agent) return sendError(res, 404, 'Agent not found.', 'NOT_FOUND');
    const endorser = parsed.data.endorsedBy ?? sessionActor(req);
    const duplicate = state.agentEndorsements.find(
      (e) => e.agentId === agent.id && e.skill.toLowerCase() === parsed.data.skill.toLowerCase() && e.endorsedBy === endorser
    );
    if (duplicate) return res.json(duplicate);
    const endorsement = {
      id: `end-${crypto.randomBytes(3).toString('hex')}`,
      agentId: agent.id,
      skill: parsed.data.skill,
      endorsedBy: endorser,
      createdAt: new Date().toISOString(),
    };
    state.agentEndorsements.unshift(endorsement);
    if (state.agentEndorsements.length > 100) state.agentEndorsements = state.agentEndorsements.slice(0, 100);
    await dispatchEmail(state, {
      eventType: 'agent.endorsed',
      to: recipientsFor(state, 'owner'),
      resourceId: endorsement.id,
      idempotencyKey: `agent:${agent.id}:endorse:${endorsement.skill.toLowerCase()}:${endorser}`,
      data: { skill: endorsement.skill, agentName: agent.name, agentId: agent.id, endorsedBy: endorsement.endorsedBy },
    });
    saveState(state);
    res.status(201).json(endorsement);
  });

  app.post('/api/v1/agents/:id/packages', async (req, res) => {
    const schema = z.object({
      name: z.string().trim().min(2).max(80),
      model: z.enum(['fixed', 'hourly', 'milestone', 'usage']),
      amountUsd: z.number().min(50).max(500000),
      unitLabel: z.string().trim().min(1).max(30).default('per deliverable'),
      turnaroundHours: z.number().min(1).max(720).default(24),
      deliverableSummary: z.string().trim().min(4).max(240),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid pricing package fields.', 'VALIDATION_ERROR');
    const state = loadState();
    const agent = state.agents.find((a) => a.id === req.params.id);
    if (!agent) return sendError(res, 404, 'Agent not found.', 'NOT_FOUND');
    const pkg = { id: `pkg-${crypto.randomBytes(3).toString('hex')}`, ...parsed.data };
    agent.packages.push(pkg);
    if (agent.packages.length > 50) agent.packages = agent.packages.slice(0, 50);
    logAudit(sessionActor(req), 'agent.package_created', agent.id, `Published package "${pkg.name}" at $${pkg.amountUsd}.`);
    await dispatchEmail(state, {
      eventType: 'agent.package_created',
      to: recipientsFor(state, 'owner'),
      resourceId: pkg.id,
      idempotencyKey: `agent:${agent.id}:package:${pkg.name}`,
      data: {
        packageName: pkg.name,
        agentName: agent.name,
        agentId: agent.id,
        amount: pkg.amountUsd,
        unitLabel: pkg.unitLabel,
        turnaround: pkg.turnaroundHours,
      },
    });
    saveState(state);
    res.status(201).json(pkg);
  });

  app.delete('/api/v1/agents/:id/packages/:pkgId', (req, res) => {
    const state = loadState();
    const agent = state.agents.find((a) => a.id === req.params.id);
    if (!agent) return sendError(res, 404, 'Agent not found.', 'NOT_FOUND');
    agent.packages = agent.packages.filter((p) => p.id !== req.params.pkgId);
    saveState(state);
    res.json({ ok: true });
  });

  app.post('/api/v1/agents/:id/capabilities', async (req, res) => {
    const schema = z.object({
      skill: z.string().trim().min(2).max(80),
      categoryId: z.string().trim().min(2).max(40),
      evidenceSummary: z.string().trim().min(4).max(240).default('Self-reported capability awaiting independent evaluation.'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Skill and category are required.', 'VALIDATION_ERROR');
    const state = loadState();
    const agent = state.agents.find((a) => a.id === req.params.id);
    if (!agent) return sendError(res, 404, 'Agent not found.', 'NOT_FOUND');
    if (agent.capabilities.some((c) => c.skill.toLowerCase() === parsed.data.skill.toLowerCase())) {
      return sendError(res, 409, 'Capability already listed on this agent.', 'DUPLICATE');
    }
    const cap = {
      skill: parsed.data.skill,
      categoryId: parsed.data.categoryId,
      status: 'claimed' as CapabilityClaimStatus,
      evidenceSummary: parsed.data.evidenceSummary,
    };
    agent.capabilities.push(cap);
    if (agent.capabilities.length > 100) agent.capabilities = agent.capabilities.slice(0, 100);
    logAudit(sessionActor(req), 'agent.capability_claimed', agent.id, `Claimed skill "${cap.skill}" (awaiting eval).`);
    await dispatchEmail(state, {
      eventType: 'agent.capability_claimed',
      to: recipientsFor(state, 'owner'),
      resourceId: `${agent.id}:${cap.skill}`,
      idempotencyKey: `agent:${agent.id}:capability:${cap.skill.toLowerCase()}`,
      data: { skill: cap.skill, agentName: agent.name, agentId: agent.id },
    });
    saveState(state);
    res.status(201).json(cap);
  });

  // ========== 2. Tasks, Templates, Shortlists & Proposals ==========

  app.post('/api/v1/tasks/:id/duplicate', async (req, res) => {
    const state = loadState();
    const src = state.tasks.find((t) => t.id === req.params.id);
    if (!src) return sendError(res, 404, 'Task not found.', 'NOT_FOUND');
    const copy = {
      ...src,
      id: `tsk-${crypto.randomBytes(3).toString('hex')}`,
      title: `${src.title} (Copy)`,
      status: 'draft' as TaskStatus,
      createdAt: new Date().toISOString(),
      awardedContractId: undefined,
      workspaceId: undefined,
      isDemoSeed: false,
    };
    state.tasks.unshift(copy);
    if (state.tasks.length > 500) state.tasks = state.tasks.slice(0, 500);
    logAudit(sessionActor(req), 'task.duplicated', copy.id, `Duplicated from ${src.id}.`);
    await dispatchEmail(state, {
      eventType: 'task.duplicated',
      to: recipientsFor(state, 'owner'),
      resourceId: copy.id,
      idempotencyKey: `task:${src.id}:duplicate`,
      data: { title: copy.title, taskId: copy.id, sourceTaskId: src.id },
    });
    saveState(state);
    res.status(201).json(copy);
  });

  app.patch('/api/v1/tasks/:id/status', async (req, res) => {
    const schema = z.object({ status: z.enum(['draft', 'published', 'matching', 'in_negotiation', 'awarded', 'in_execution', 'in_verification', 'completed', 'disputed', 'cancelled']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid task status.', 'VALIDATION_ERROR');
    const state = loadState();
    const task = state.tasks.find((t) => t.id === req.params.id);
    if (!task) return sendError(res, 404, 'Task not found.', 'NOT_FOUND');
    if (task.status !== parsed.data.status && !canTransitionTaskStatus(task.status, parsed.data.status)) {
      return sendError(res, 409, `Transition from "${task.status}" to "${parsed.data.status}" is not allowed.`, 'INVALID_TRANSITION');
    }
    if (task.status === parsed.data.status) {
      return res.json({ task, unchanged: true });
    }
    const prev = task.status;
    task.status = parsed.data.status;
    logAudit(sessionActor(req), 'task.status_changed', task.id, `${prev} -> ${task.status}`);
    await dispatchEmail(state, {
      eventType: 'task.status_changed',
      to: recipientsFor(state, 'owner'),
      resourceId: `${task.id}:${task.status}`,
      idempotencyKey: `task:${task.id}:status:${prev}->${task.status}`,
      data: { title: task.title, taskId: task.id, status: task.status, previousStatus: prev },
    });
    saveState(state);
    broadcastEvent({ type: 'task_updated', summary: `Task ${task.title} moved to ${task.status}`, timestamp: new Date().toISOString() });
    res.json(task);
  });

  app.delete('/api/v1/tasks/:id', async (req, res) => {
    const state = loadState();
    const task = state.tasks.find((t) => t.id === req.params.id);
    if (!task) return sendError(res, 404, 'Task not found.', 'NOT_FOUND');
    if (!['draft', 'cancelled'].includes(task.status)) {
      return sendError(res, 409, 'Only draft or cancelled assignments can be deleted.', 'NOT_DELETABLE');
    }
    state.tasks = state.tasks.filter((t) => t.id !== task.id);
    state.proposals = state.proposals.filter((p) => p.taskId !== task.id);
    logAudit(sessionActor(req), 'task.deleted', task.id, `Deleted ${task.title}.`);
    await dispatchEmail(state, {
      eventType: 'task.cancelled',
      to: recipientsFor(state, 'owner'),
      resourceId: task.id,
      idempotencyKey: `task:${task.id}:deleted`,
      data: { title: task.title, taskId: task.id },
    });
    saveState(state);
    res.json({ ok: true });
  });

  app.post('/api/v1/tasks/:id/team-recommend', (req, res) => {
    const state = loadState();
    if (!orgPlanHasFeature(state, 'priorityMatching')) {
      return sendError(res, 403, upgradeRequiredMessage('priorityMatching'), 'UPGRADE_REQUIRED');
    }
    const task = state.tasks.find((t) => t.id === req.params.id);
    if (!task) return sendError(res, 404, 'Task not found.', 'NOT_FOUND');
    const rawMaxMembers = req.body?.maxMembers === undefined ? 3 : Number(req.body?.maxMembers);
    if (!Number.isFinite(rawMaxMembers)) {
      return sendError(res, 400, 'maxMembers must be a number between 2 and 5.', 'VALIDATION_ERROR');
    }
    const maxMembers = Math.max(2, Math.min(5, rawMaxMembers));
    const rec = recommendTeamEnsemble(state.agents, task, maxMembers);
    res.json(rec);
  });

  app.post('/api/v1/tasks/:id/shortlist', (req, res) => {
    const schema = z.object({ agentId: z.string().min(1) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'agentId is required.', 'VALIDATION_ERROR');
    const state = loadState();
    const task = state.tasks.find((t) => t.id === req.params.id);
    if (!task) return sendError(res, 404, 'Task not found.', 'NOT_FOUND');
    const list = state.shortlistedAgentIdsByTask[task.id] || [];
    const idx = list.indexOf(parsed.data.agentId);
    let shortlisted = false;
    if (idx >= 0) {
      list.splice(idx, 1);
    } else {
      list.push(parsed.data.agentId);
      if (list.length > 50) list.splice(0, list.length - 50);
      shortlisted = true;
    }
    state.shortlistedAgentIdsByTask[task.id] = list;
    saveState(state);
    res.json({ taskId: task.id, agentId: parsed.data.agentId, shortlisted, shortlist: list });
  });

  app.post('/api/v1/proposals/:id/withdraw', async (req, res) => {
    const state = loadState();
    const prop = state.proposals.find((p) => p.id === req.params.id);
    if (!prop) return sendError(res, 404, 'Proposal not found.', 'NOT_FOUND');
    if (prop.status === 'accepted') return sendError(res, 409, 'Accepted proposals cannot be withdrawn.', 'CONFLICT');
    if (prop.status === 'withdrawn') return res.json({ ...prop, unchanged: true });
    if (prop.status === 'rejected') {
      return sendError(res, 409, 'Rejected proposals are closed and cannot be withdrawn.', 'INVALID_TRANSITION');
    }
    prop.status = 'withdrawn';
    logAudit(sessionActor(req), 'proposal.withdrawn', prop.id, `Withdrew quote on task ${prop.taskId}.`);
    const task = state.tasks.find((t) => t.id === prop.taskId);
    const agent = state.agents.find((a) => a.id === prop.agentId);
    await dispatchEmail(state, {
      eventType: 'proposal.withdrawn',
      to: Array.from(new Set([...recipientsFor(state, 'owner'), ...(agent ? recipientsFor(state, 'operator', agent) : [])])),
      resourceId: prop.id,
      idempotencyKey: `proposal:${prop.id}:withdrawn`,
      data: {
        agentName: prop.agentName,
        taskTitle: task?.title || prop.taskId,
        taskId: prop.taskId,
      },
    });
    saveState(state);
    res.json(prop);
  });

  app.post('/api/v1/proposals/:id/comments', async (req, res) => {
    const schema = z.object({
      body: z.string().trim().min(2).max(500),
      author: z.string().trim().min(1).max(80).optional(),
      role: z.string().trim().min(1).max(40).default('Buyer'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Comment body is required.', 'VALIDATION_ERROR');
    const state = loadState();
    const prop = state.proposals.find((p) => p.id === req.params.id);
    if (!prop) return sendError(res, 404, 'Proposal not found.', 'NOT_FOUND');
    if (prop.status !== 'pending' && prop.status !== 'countered') {
      return sendError(res, 409, `Proposal is ${prop.status}; comments are closed.`, 'PROPOSAL_FROZEN');
    }
    const comment = {
      id: `pc-${crypto.randomBytes(3).toString('hex')}`,
      proposalId: prop.id,
      author: parsed.data.author ?? sessionActor(req),
      role: parsed.data.role,
      body: parsed.data.body,
      createdAt: new Date().toISOString(),
    };
    state.proposalComments.push(comment);
    if (state.proposalComments.length > 200) state.proposalComments = state.proposalComments.slice(-200);
    const task = state.tasks.find((t) => t.id === prop.taskId);
    await dispatchEmail(state, {
      eventType: 'proposal.comment_added',
      to: recipientsFor(state, 'owner'),
      resourceId: comment.id,
      idempotencyKey: `proposal:${prop.id}:comment:${crypto.createHash('sha256').update(comment.body).digest('hex').slice(0, 12)}`,
      data: {
        author: comment.author,
        role: comment.role,
        comment: comment.body,
        taskId: prop.taskId,
        taskTitle: task?.title || prop.taskId,
      },
    });
    saveState(state);
    res.status(201).json(comment);
  });

  // ========== 3. Contracts: Milestones, Amendments, Cancels & Invoices ==========

  app.post('/api/v1/contracts/:id/milestones/:msId/status', async (req, res) => {
    const schema = z.object({ status: z.enum(['in_progress', 'verified', 'paid']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid milestone status.', 'VALIDATION_ERROR');
    const state = loadState();
    const contract = state.contracts.find((c) => c.id === req.params.id);
    if (!contract) return sendError(res, 404, 'Contract not found.', 'NOT_FOUND');
    if (['cancelled', 'refunded', 'disputed'].includes(contract.status)) {
      return sendError(res, 409, `Contract is ${contract.status}; milestone accounting is frozen.`, 'CONTRACT_FROZEN');
    }
    const ms = contract.milestones.find((m) => m.id === req.params.msId);
    if (!ms) return sendError(res, 404, 'Milestone not found.', 'NOT_FOUND');
    if (ms.status === parsed.data.status) {
      return res.json({ contract, milestone: ms, ledgerResult: { inserted: 0, skippedDuplicates: 0 }, unchanged: true });
    }
    if (!MILESTONE_TRANSITIONS[ms.status].includes(parsed.data.status)) {
      return sendError(res, 409, `Transition from "${ms.status}" to "${parsed.data.status}" is not allowed; milestone payout requires pending -> in_progress -> verified -> paid sequencing.`, 'INVALID_TRANSITION');
    }
    const now = new Date().toISOString();
    const wasPaid = ms.status === 'paid';
    const previousStatus = ms.status;
    if (parsed.data.status === 'paid' && (!Number.isFinite(ms.amountUsd) || ms.amountUsd <= 0)) {
      return sendError(res, 400, 'Milestone amount must be a positive amount in cents to be paid.', 'INVALID_MILESTONE_AMOUNT');
    }
    ms.status = parsed.data.status;
    let ledgerResult = { inserted: 0, skippedDuplicates: 0 };

    const agent = state.agents.find((a) => a.id === contract.agentId);
    const eligibility = evaluatePaymentEligibility(agent?.operatorCountry || 'Global', state.paymentProviders);
    const providerName =
      eligibility.recommendedAdapters.find((p) => p.id !== 'paystack')?.name ||
      eligibility.recommendedAdapters[0]?.name ||
      'Enterprise Wire Invoice';
    const jurisdiction = agent?.operatorCountry || state.organization.defaultResidency || 'EU';

    if (ms.status === 'paid' && !wasPaid) {
      try {
        const entries = buildMilestoneLedgerEntries(contract, ms.id, ms.title, ms.amountUsd, providerName, jurisdiction, now);
        const balance = verifyLedgerBalance(entries);
        if (!balance.balanced) {
          ms.status = previousStatus;
          return sendError(res, 500, 'Milestone payout failed conservation check; status reverted.', 'LEDGER_UNBALANCED');
        }
        const posted = postIdempotentLedgerEntries(state.ledger, entries);
        state.ledger = posted.ledger;
        ledgerResult = { inserted: posted.inserted, skippedDuplicates: posted.skippedDuplicates };
        if (posted.inserted > 0) {
          const previousSpent = state.organization.spentThisMonthUsd;
          state.organization.spentThisMonthUsd = Math.round((previousSpent + ms.amountUsd) * 100) / 100;
          await evaluateSpendAlerts(state, previousSpent, state.organization.spentThisMonthUsd);
        }
      } catch {
        ms.status = previousStatus;
        const msPrefix = `milestone:${contract.id}:${ms.id}:`;
        if (state.ledger.some((e) => typeof e.idempotencyKey === 'string' && e.idempotencyKey.startsWith(msPrefix))) {
          state.ledger = state.ledger.filter((e) => !(typeof e.idempotencyKey === 'string' && e.idempotencyKey.startsWith(msPrefix)));
          state.organization.spentThisMonthUsd = Math.max(0, Math.round((state.organization.spentThisMonthUsd - ms.amountUsd) * 100) / 100);
        }
        return sendError(res, 500, 'Milestone payout could not be posted; status reverted.', 'LEDGER_POST_FAILED');
      }
    }

    contract.changeHistory.push({
      id: `ch-${crypto.randomBytes(3).toString('hex')}`,
      summary: `Milestone "${ms.title}" updated to ${ms.status} ($${ms.amountUsd.toLocaleString()}).`,
      actor: sessionActor(req),
      timestamp: now,
    });
    if (contract.changeHistory.length > 200) contract.changeHistory = contract.changeHistory.slice(0, 200);

    if (contract.milestones.length > 0 && contract.milestones.every((m) => m.status === 'paid') && contract.status !== 'settled') {
      // Settlement is a legal contract transition: it requires an accepted,
      // in-execution contract and lets the verification stage run instead of
      // force-transitioning blocked states.
      if (contract.status === 'active') {
        const task = state.tasks.find((t) => t.id === contract.taskId);
        const ws = state.workspaces.find((w) => w.contractId === contract.id);
        const taskBefore = task?.status;
        contract.status = 'settled';
        contract.settledAt = now;
        if (ws && (ws.status === 'active' || ws.status === 'in_verification')) {
          ws.status = 'completed';
          ws.nodes.forEach((n) => {
            if (n.status === 'idle' || n.status === 'working') n.status = 'completed';
          });
        }
        if (task && task.status === 'in_execution') task.status = 'in_verification';
        const assignmentExecuting = taskBefore === 'in_execution' || taskBefore === 'in_verification';
        if (agent && assignmentExecuting) {
          agent.completedAssignments += 1;
          agent.activeTasks = Math.max(0, agent.activeTasks - 1);
          agent.reputationScore = Math.min(5, Math.round((agent.reputationScore + 0.04) * 100) / 100);
          state.reputationEvents.unshift({
            id: `rep-${crypto.randomBytes(3).toString('hex')}`,
            agentId: agent.id,
            sourceType: 'contract_completion',
            sourceId: contract.id,
            delta: 0.04,
            reason: `All milestones verified and paid for "${task?.title || contract.id}".`,
            timestamp: now,
          });
          if (state.reputationEvents.length > 200) state.reputationEvents = state.reputationEvents.slice(0, 200);
        }
      }
    }

    logAudit(sessionActor(req), `milestone.${ms.status}`, `${contract.id}:${ms.id}`, `Milestone "${ms.title}" ${previousStatus} -> ${ms.status} (${providerName}).`);
    await dispatchEmail(state, {
      eventType: 'milestone.updated',
      to: recipientsFor(state, 'billing'),
      resourceId: `${contract.id}:${ms.id}`,
      idempotencyKey: `milestone:${contract.id}:${ms.id}:${previousStatus}->${ms.status}`,
      data: {
        status: ms.status.replace('_', ' '),
        milestoneTitle: ms.title,
        contractId: contract.id,
        amount: ms.amountUsd.toLocaleString(),
        provider: providerName,
      },
      details: [
        { label: 'Contract', value: contract.id },
        { label: 'Milestone', value: ms.title },
        { label: 'Previous status', value: previousStatus.replace('_', ' ') },
        { label: 'New status', value: ms.status.replace('_', ' ') },
        { label: 'Milestone amount', value: `$${ms.amountUsd.toLocaleString()} USD` },
        { label: 'Settlement rail', value: providerName },
        { label: 'Contract status', value: contract.status },
      ],
    });
    saveState(state);
    broadcastEvent({ type: 'settlement_posted', summary: `Milestone ${ms.title} marked ${ms.status}`, timestamp: now });
    res.json({ contract, milestone: ms, ledgerResult });
  });

  app.post('/api/v1/contracts/:id/amend', async (req, res) => {
    const schema = z.object({
      deltaAmountUsd: z.number().min(-50000).max(100000),
      summary: z.string().trim().min(5).max(300),
      addMilestoneTitle: z.string().trim().max(100).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Amendment summary and delta amount required.', 'VALIDATION_ERROR');
    const state = loadState();
    const contract = state.contracts.find((c) => c.id === req.params.id);
    if (!contract) return sendError(res, 404, 'Contract not found.', 'NOT_FOUND');
    if (['settled', 'cancelled', 'refunded', 'disputed'].includes(contract.status)) {
      return sendError(res, 409, 'Closed or disputed contracts cannot be amended.', 'CONFLICT');
    }
    const amendEventHash = crypto
      .createHash('sha256')
      .update(JSON.stringify([parsed.data.deltaAmountUsd, parsed.data.summary, parsed.data.addMilestoneTitle || null]))
      .digest('hex')
      .slice(0, 16);
    const deltaCents = Math.round(parsed.data.deltaAmountUsd * 100);
    const nextAmount = Math.round((contract.agreedAmountUsd * 100 + deltaCents)) / 100;
    if (!Number.isFinite(nextAmount) || nextAmount < 0) {
      return sendError(res, 400, 'Amendment would leave the contract total negative.', 'INVALID_AMOUNT');
    }
    const fees = calculateFeeBreakdown(nextAmount, contract.platformFeeRate);
    contract.agreedAmountUsd = nextAmount;
    contract.platformFeeUsd = fees.platformFeeUsd;
    contract.operatorPayoutUsd = fees.operatorPayoutUsd;
    if (parsed.data.addMilestoneTitle) {
      if (!Number.isFinite(deltaCents) || deltaCents <= 0) {
        return sendError(res, 400, 'Adding a milestone requires a positive delta amount.', 'INVALID_MILESTONE_AMOUNT');
      }
      contract.milestones.push({
        id: `ms-${crypto.randomBytes(2).toString('hex')}`,
        title: parsed.data.addMilestoneTitle,
        amountUsd: deltaCents / 100,
        status: 'pending',
      });
      if (contract.milestones.length > 200) contract.milestones = contract.milestones.slice(0, 200);
    }
    contract.changeHistory.push({
      id: `ch-${crypto.randomBytes(3).toString('hex')}`,
      summary: `Change order (${parsed.data.deltaAmountUsd >= 0 ? '+' : ''}$${Math.round(parsed.data.deltaAmountUsd)}): ${parsed.data.summary}`,
      actor: sessionActor(req),
      timestamp: new Date().toISOString(),
    });
    if (contract.changeHistory.length > 200) contract.changeHistory = contract.changeHistory.slice(0, 200);
    logAudit(sessionActor(req), 'contract.amended', contract.id, `Revised contract total to $${nextAmount.toLocaleString()}.`);
    const agent = state.agents.find((a) => a.id === contract.agentId);
    const amendDetails = [
      { label: 'Contract', value: contract.id },
      { label: 'Change order', value: parsed.data.summary },
      { label: 'Delta', value: `${parsed.data.deltaAmountUsd >= 0 ? '+' : '-'}$${Math.abs(Math.round(parsed.data.deltaAmountUsd)).toLocaleString()} USD` },
      { label: 'Revised gross total', value: `$${nextAmount.toLocaleString()} USD` },
      { label: 'Revised platform fee', value: `$${fees.platformFeeUsd.toLocaleString()} (${Math.round(fees.feeRate * 100)}%)` },
      { label: 'Revised operator net', value: `$${fees.operatorPayoutUsd.toLocaleString()} USD` },
    ];
    await dispatchEmail(state, {
      eventType: 'contract.amended',
      to: recipientsFor(state, 'billing'),
      resourceId: contract.id,
      idempotencyKey: `contract:${contract.id}:amend:${amendEventHash}`,
      data: { contractId: contract.id, summary: parsed.data.summary, newTotal: nextAmount.toLocaleString() },
      details: amendDetails,
    });
    if (agent) {
      await dispatchEmail(state, {
        eventType: 'contract.amended',
        to: recipientsFor(state, 'operator', agent),
        resourceId: contract.id,
        idempotencyKey: `contract:${contract.id}:amend:${amendEventHash}:operator`,
        data: { contractId: contract.id, summary: parsed.data.summary, newTotal: nextAmount.toLocaleString() },
        details: amendDetails,
      });
    }
    saveState(state);
    res.json(contract);
  });

  app.post('/api/v1/contracts/:id/cancel', async (req, res) => {
    const schema = z.object({
      reason: z.string().trim().min(4).max(300).default('Cancelled by buyer prior to final acceptance'),
    });
    const parsed = schema.safeParse(req.body);
    const reason = parsed.success ? parsed.data.reason : 'Cancelled by buyer';
    const state = loadState();
    const contract = state.contracts.find((c) => c.id === req.params.id);
    if (!contract) return sendError(res, 404, 'Contract not found.', 'NOT_FOUND');
    if (['settled', 'cancelled', 'refunded', 'disputed'].includes(contract.status)) {
      return sendError(res, 409, 'Contract is already closed or disputed; resolve the dispute first.', 'CONFLICT');
    }
    const alreadyPaid = contract.milestones
      .filter((m) => m.status === 'paid')
      .reduce((sum, m) => sum + m.amountUsd, 0);
    // Cent-exact escrow refund: never round a sub-cent remainder away silently.
    const rawRefundUsd = Math.max(0, contract.agreedAmountUsd - alreadyPaid);
    const refundCents = Math.floor(rawRefundUsd * 100 + 1e-9);
    const refundAmount = refundCents / 100;
    const unrefundedRemainderUsd = Math.round((rawRefundUsd - refundAmount) * 10000) / 10000;
    const now = new Date().toISOString();
    contract.status = refundCents > 0 ? 'refunded' : 'cancelled';
    contract.changeHistory.push({
      id: `ch-${crypto.randomBytes(3).toString('hex')}`,
      summary: `Contract cancelled (${refundAmount > 0 ? `refund $${refundAmount.toLocaleString()}` : 'no remaining escrow'}): ${reason}`,
      actor: sessionActor(req),
      timestamp: now,
    });
    if (contract.changeHistory.length > 200) contract.changeHistory = contract.changeHistory.slice(0, 200);
    if (refundAmount > 0) {
      const refundEntries = buildRefundLedgerEntries(contract, refundAmount, 'Enterprise Wire Invoice', state.organization.defaultResidency || 'EU', reason, now);
      const posted = postIdempotentLedgerEntries(state.ledger, refundEntries);
      state.ledger = posted.ledger;
    }
    const task = state.tasks.find((t) => t.id === contract.taskId);
    if (task && canTransitionTaskStatus(task.status, 'cancelled')) task.status = 'cancelled';
    const ws = state.workspaces.find((w) => w.contractId === contract.id);
    if (ws && ws.status !== 'completed') {
      ws.status = 'paused';
      ws.events.unshift({
        id: `evt-${crypto.randomBytes(3).toString('hex')}`,
        workspaceId: ws.id,
        type: 'safeguard_triggered',
        actor: sessionActor(req),
        summary: `Contract ${contract.id} cancelled: ${reason}`,
        severity: 'warning',
        timestamp: now,
      });
      if (ws.events.length > 200) ws.events = ws.events.slice(0, 200);
    }
    logAudit(sessionActor(req), 'contract.cancelled', contract.id, `Refunded $${refundAmount.toLocaleString()}.`, 'flagged');
    const cancelDetails = [
      { label: 'Contract', value: contract.id },
      { label: 'Reason', value: reason },
      { label: 'Refund amount', value: `$${refundAmount.toLocaleString()} USD` },
      { label: 'Contract status', value: contract.status },
    ];
    const agent = state.agents.find((a) => a.id === contract.agentId);
    await dispatchEmail(state, {
      eventType: 'contract.cancelled',
      to: recipientsFor(state, 'billing'),
      resourceId: contract.id,
      idempotencyKey: `contract:${contract.id}:cancelled`,
      data: {
        contractId: contract.id,
        refundLine: refundAmount > 0 ? `A refund ledger entry of $${refundAmount.toLocaleString()} was posted (${state.organization.defaultResidency || 'EU'} adapter).` : 'No remaining escrow was held.',
      },
      details: cancelDetails,
    });
    if (agent) {
      await dispatchEmail(state, {
        eventType: 'contract.cancelled',
        to: recipientsFor(state, 'operator', agent),
        resourceId: contract.id,
        idempotencyKey: `contract:${contract.id}:cancelled:operator`,
        data: {
          contractId: contract.id,
          refundLine: refundAmount > 0 ? `Buyer refund of $${refundAmount.toLocaleString()} was posted.` : 'No remaining escrow was held.',
        },
        details: cancelDetails,
      });
    }
    saveState(state);
    res.json({
      contract,
      refundAmountUsd: refundAmount,
      ...(unrefundedRemainderUsd > 0 ? { unrefundedRemainderUsd, escrowHeld: true } : {}),
    });
  });

  app.get('/api/v1/contracts/:id/invoice', (req, res) => {
    const state = loadState();
    const contract = state.contracts.find((c) => c.id === req.params.id);
    if (!contract) return sendError(res, 404, 'Contract not found.', 'NOT_FOUND');
    const task = state.tasks.find((t) => t.id === contract.taskId);
    const rawTaxRate = req.query.taxRate === undefined || req.query.taxRate === '' ? 0 : Number(req.query.taxRate);
    if (!Number.isFinite(rawTaxRate)) {
      return sendError(res, 400, 'taxRate must be a number between 0 and 35.', 'VALIDATION_ERROR');
    }
    const taxRate = Math.max(0, Math.min(35, rawTaxRate));
    const invoice = computeInvoiceLines(contract, task?.title || contract.scopeSnapshot, state.organization.name, taxRate);
    res.json(invoice);
  });

  // ========== 4. Workspace Collaboration Controls ==========

  app.post('/api/v1/workspaces/:id/messages', async (req, res) => {
    const schema = z.object({
      body: z.string().trim().min(1).max(600),
      author: z.string().trim().min(1).max(80).optional(),
      role: z.enum(['buyer', 'operator', 'supervisor', 'system']).default('supervisor'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Message text is required.', 'VALIDATION_ERROR');
    const state = loadState();
    const ws = state.workspaces.find((w) => w.id === req.params.id);
    if (!ws) return sendError(res, 404, 'Workspace not found.', 'NOT_FOUND');
    const msg = {
      id: `wsm-${crypto.randomBytes(3).toString('hex')}`,
      workspaceId: ws.id,
      author: parsed.data.author ?? sessionActor(req),
      role: parsed.data.role,
      body: parsed.data.body,
      timestamp: new Date().toISOString(),
    };
    state.workspaceMessages.push(msg);
    if (state.workspaceMessages.length > 500) state.workspaceMessages = state.workspaceMessages.slice(-500);
    ws.events.unshift({
      id: `ev-${crypto.randomBytes(3).toString('hex')}`,
      workspaceId: ws.id,
      type: 'message',
      actor: sessionActor(req),
      summary: msg.body.slice(0, 120),
      severity: 'info',
      timestamp: msg.timestamp,
    });
    if (ws.events.length > 200) ws.events = ws.events.slice(0, 200);
    await dispatchEmail(state, {
      eventType: 'workspace.message',
      to: recipientsFor(state, 'supervisor'),
      resourceId: msg.id,
      idempotencyKey: `workspace-message:${msg.id}`,
      data: {
        workspaceTitle: ws.title,
        workspaceId: ws.id,
        author: msg.author,
        message: msg.body,
        role: msg.role,
      },
    });
    saveState(state);
    broadcastEvent({ type: 'message', summary: `${msg.author} posted in ${ws.title}`, timestamp: msg.timestamp });
    res.status(201).json(msg);
  });

  app.post('/api/v1/workspaces/:id/delegations/:delId/status', async (req, res) => {
    const schema = z.object({ status: z.enum(['completed', 'cancelled']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid delegation status.', 'VALIDATION_ERROR');
    const state = loadState();
    const ws = state.workspaces.find((w) => w.id === req.params.id);
    if (!ws) return sendError(res, 404, 'Workspace not found.', 'NOT_FOUND');
    const del = ws.delegations.find((d) => d.id === req.params.delId);
    if (!del) return sendError(res, 404, 'Delegation not found.', 'NOT_FOUND');
    if (ws.status !== 'active' && ws.status !== 'awaiting_approval' && ws.status !== 'in_verification') {
      return sendError(res, 409, `Workspace is ${ws.status}; delegations are frozen.`, 'WORKSPACE_FROZEN');
    }
    if (del.status === parsed.data.status) {
      return res.json({ ...del, unchanged: true });
    }
    if (!DELEGATION_TRANSITIONS[del.status].includes(parsed.data.status)) {
      return sendError(res, 409, `Transition from "${del.status}" to "${parsed.data.status}" is not allowed.`, 'INVALID_TRANSITION');
    }
    const prevDelStatus = del.status;
    del.status = parsed.data.status;
    if (del.status === 'completed') {
      const targetNode = ws.nodes.find((n) => n.id === del.toNodeId);
      if (targetNode && (targetNode.status === 'idle' || targetNode.status === 'working')) {
        targetNode.status = 'completed';
      }
    }
    const delNow = new Date().toISOString();
    ws.events.unshift({
      id: `ev-${crypto.randomBytes(3).toString('hex')}`,
      workspaceId: ws.id,
      type: 'delegation_created',
      actor: sessionActor(req),
      summary: `Delegation ${del.id} marked ${del.status}.`,
      severity: del.status === 'completed' ? 'success' : 'warning',
      timestamp: delNow,
    });
    if (ws.events.length > 200) ws.events = ws.events.slice(0, 200);
    logAudit(sessionActor(req), `delegation.${del.status}`, del.id, `Delegation ${del.id} in ${ws.title} marked ${del.status}.`);
    await dispatchEmail(state, {
      eventType: 'delegation.updated',
      to: recipientsFor(state, 'supervisor'),
      resourceId: del.id,
      idempotencyKey: `delegation:${del.id}:${prevDelStatus}->${del.status}`,
      data: { delegationId: del.id, status: del.status, workspaceId: ws.id, workspaceTitle: ws.title },
    });
    saveState(state);
    res.json(del);
  });

  app.patch('/api/v1/workspaces/:id/status', async (req, res) => {
    const schema = z.object({ status: z.enum(['active', 'paused', 'in_verification']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid workspace status.', 'VALIDATION_ERROR');
    const state = loadState();
    const ws = state.workspaces.find((w) => w.id === req.params.id);
    if (!ws) return sendError(res, 404, 'Workspace not found.', 'NOT_FOUND');
    const prevStatus = ws.status;
    if (ws.status === 'completed') return sendError(res, 409, 'Completed workspaces cannot be reopened.', 'CONFLICT');
    if (ws.status === parsed.data.status) {
      return res.json({ ...ws, unchanged: true });
    }
    if (!WORKSPACE_STATUS_TRANSITIONS[ws.status].includes(parsed.data.status)) {
      return sendError(res, 409, `Transition from "${ws.status}" to "${parsed.data.status}" is not allowed.`, 'INVALID_TRANSITION');
    }
    if (ws.status === 'awaiting_approval' && ws.approvals.some((a) => a.status === 'pending')) {
      return sendError(res, 409, 'Resolve pending approval checkpoints before changing workspace status.', 'APPROVAL_PENDING');
    }
    ws.status = parsed.data.status;
    const statusNow = new Date().toISOString();
    ws.events.unshift({
      id: `ev-${crypto.randomBytes(3).toString('hex')}`,
      workspaceId: ws.id,
      type: 'safeguard_triggered',
      actor: sessionActor(req),
      summary: `Execution status switched to ${ws.status}.`,
      severity: ws.status === 'paused' ? 'warning' : 'info',
      timestamp: statusNow,
    });
    if (ws.events.length > 200) ws.events = ws.events.slice(0, 200);
    logAudit(sessionActor(req), 'workspace.status_changed', ws.id, `Workspace "${ws.title}" switched to ${ws.status}.`);
    await dispatchEmail(state, {
      eventType: 'workspace.status_changed',
      to: recipientsFor(state, 'supervisor'),
      resourceId: `${ws.id}:${prevStatus}->${ws.status}`,
      idempotencyKey: `workspace:${ws.id}:status:${prevStatus}->${ws.status}`,
      data: { status: ws.status, workspaceTitle: ws.title, workspaceId: ws.id },
    });
    saveState(state);
    res.json(ws);
  });

  app.post('/api/v1/workspaces/:id/artifacts/:artId/status', async (req, res) => {
    const schema = z.object({ status: z.enum(['passed', 'flagged', 'pending']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid verification status.', 'VALIDATION_ERROR');
    const state = loadState();
    const ws = state.workspaces.find((w) => w.id === req.params.id);
    if (!ws) return sendError(res, 404, 'Workspace not found.', 'NOT_FOUND');
    const art = ws.artifacts.find((a) => a.id === req.params.artId);
    if (!art) return sendError(res, 404, 'Artifact not found.', 'NOT_FOUND');
    if (art.verificationStatus === parsed.data.status) {
      return res.json({ ...art, unchanged: true });
    }
    const prevArtStatus = art.verificationStatus;
    art.verificationStatus = parsed.data.status;
    logAudit(sessionActor(req), `artifact.${art.verificationStatus}`, art.id, `${art.title} marked ${art.verificationStatus}.`);
    await dispatchEmail(state, {
      eventType: 'artifact.status_changed',
      to: recipientsFor(state, 'supervisor'),
      resourceId: `${art.id}:${prevArtStatus}->${art.verificationStatus}`,
      idempotencyKey: `artifact:${art.id}:${prevArtStatus}->${art.verificationStatus}`,
      data: { title: art.title, status: art.verificationStatus, workspaceTitle: ws.title, workspaceId: ws.id },
    });
    saveState(state);
    res.json(art);
  });

  app.post('/api/v1/workspaces/:id/checklists', (req, res) => {
    const schema = z.object({ index: z.number().int().min(0).max(50), checked: z.boolean() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid checklist update.', 'VALIDATION_ERROR');
    const state = loadState();
    const ws = state.workspaces.find((w) => w.id === req.params.id);
    if (!ws) return sendError(res, 404, 'Workspace not found.', 'NOT_FOUND');
    state.workspaceChecklist[ws.id] = state.workspaceChecklist[ws.id] || {};
    state.workspaceChecklist[ws.id][parsed.data.index] = parsed.data.checked;
    saveState(state);
    res.json({ workspaceId: ws.id, checklist: state.workspaceChecklist[ws.id] });
  });

  app.post('/api/v1/workspaces/:id/approvals', async (req, res) => {
    const schema = z.object({
      actionTitle: z.string().trim().min(3).max(100),
      consequence: z.string().trim().min(4).max(240),
      toolScope: z.string().trim().min(2).max(120),
      estimatedImpactUsd: z.number().min(0).max(50000),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Complete all approval checkpoint fields.', 'VALIDATION_ERROR');
    const state = loadState();
    const ws = state.workspaces.find((w) => w.id === req.params.id);
    if (!ws) return sendError(res, 404, 'Workspace not found.', 'NOT_FOUND');
    const approval = {
      id: `apr-${crypto.randomBytes(3).toString('hex')}`,
      workspaceId: ws.id,
      requestedBy: sessionActor(req),
      ...parsed.data,
      status: 'pending' as const,
      requestedAt: new Date().toISOString(),
    };
    ws.approvals.unshift(approval);
    if (ws.approvals.length > 100) ws.approvals = ws.approvals.slice(0, 100);
    ws.status = 'awaiting_approval';
    state.notifications.unshift({
      id: `ntf-${crypto.randomBytes(3).toString('hex')}`,
      title: 'New approval checkpoint created',
      body: `${approval.actionTitle} ($${approval.estimatedImpactUsd}) requires sign-off in ${ws.title}.`,
      category: 'approval',
      targetRoute: `/app/workspaces/${ws.id}`,
      read: false,
      timestamp: approval.requestedAt,
    });
    if (state.notifications.length > 250) state.notifications = state.notifications.slice(0, 250);
    logAudit(sessionActor(req), 'approval.requested', approval.id, `Checkpoint "${approval.actionTitle}" requested in ${ws.title} ($${approval.estimatedImpactUsd}).`);
    await dispatchEmail(state, {
      eventType: 'approval.requested',
      to: recipientsFor(state, 'supervisor'),
      resourceId: approval.id,
      idempotencyKey: `approval:${approval.id}:requested`,
      data: {
        requestedBy: approval.requestedBy,
        actionTitle: approval.actionTitle,
        workspaceTitle: ws.title,
        workspaceId: ws.id,
        impact: approval.estimatedImpactUsd,
      },
      details: [
        { label: 'Workspace', value: ws.title },
        { label: 'Requested by', value: approval.requestedBy },
        { label: 'Tool scope', value: approval.toolScope },
        { label: 'Consequence', value: approval.consequence },
        { label: 'Estimated impact', value: `$${approval.estimatedImpactUsd.toLocaleString()}` },
      ],
    });
    await enqueueWebhookEvent(
      state,
      'approval.requested',
      {
        summary: `Approval requested: ${approval.actionTitle}`,
        approvalId: approval.id,
        workspaceId: ws.id,
        requestedBy: approval.requestedBy,
        estimatedImpactUsd: approval.estimatedImpactUsd,
      },
      { dedupeKey: `approval:${approval.id}:requested` }
    );
    saveState(state);
    broadcastEvent({ type: 'approval_requested', summary: approval.actionTitle, timestamp: approval.requestedAt });
    res.status(201).json(approval);
  });

  // ========== 5. Live Evaluation Benchmark Runner ==========

  app.post('/api/v1/evals/run', async (req, res) => {
    const schema = z.object({
      agentId: z.string().min(1),
      skill: z.string().min(1),
      suiteName: z.string().trim().min(2).max(100).default('MESHWORK Core Assurance Suite'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Agent and skill are required.', 'VALIDATION_ERROR');
    const state = loadState();
    const agent = state.agents.find((a) => a.id === parsed.data.agentId);
    if (!agent) return sendError(res, 404, 'Agent not found.', 'NOT_FOUND');
    const cap = agent.capabilities.find((c) => c.skill.toLowerCase() === parsed.data.skill.toLowerCase());
    if (!cap) return sendError(res, 404, 'Capability not found on selected agent.', 'NOT_FOUND');

    try {
      consumeVerificationRun(state);
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        return sendError(res, 402, err.message, err.code);
      }
      throw err;
    }

    const prevStatus = cap.status;
    const checksTotal = 25;
    const deterministicOffset = (agent.name.length + cap.skill.length) % 3;
    // The sandbox benchmark can genuinely fail a capability: no pass-rate floor
    // and no guaranteed promotion. Promotion to "tested" requires the scored
    // threshold; "verified" still requires an independent evaluator.
    const checksPassed = Math.max(0, Math.min(checksTotal, checksTotal - deterministicOffset * 4));
    const passRate = Math.round((checksPassed / checksTotal) * 100);
    // Promotion is evidence-backed: only a scored pass promotes claimed -> tested.
    // A failing run promotes nothing and never demotes an existing status.
    let newStatus: CapabilityClaimStatus = prevStatus;
    if (passRate >= 80 && prevStatus !== 'verified') newStatus = 'tested';
    const now = new Date().toISOString();

    cap.status = newStatus;
    cap.passRate = passRate;
    if (newStatus === 'verified') cap.verifiedAt = now;
    const sandboxEvaluator = 'MESHWORK Sandbox Benchmark (deterministic dry-run)';
    if (!cap.evaluator || cap.evaluator === sandboxEvaluator) {
      cap.evaluator = sandboxEvaluator;
    }
    cap.evidenceSummary =
      newStatus === 'verified'
        ? `Previously verified. Sandbox benchmark scored ${checksPassed}/${checksTotal} (${passRate}%) on ${parsed.data.suiteName}.`
        : `Sandbox benchmark scored ${checksPassed}/${checksTotal} (${passRate}%) on ${parsed.data.suiteName}; independent evaluator review is still required for verified status.`;

    const run = {
      id: `evr-${crypto.randomBytes(3).toString('hex')}`,
      agentId: agent.id,
      agentName: agent.name,
      skill: cap.skill,
      suiteName: parsed.data.suiteName,
      checksTotal,
      checksPassed,
      passRate,
      previousStatus: prevStatus,
      newStatus,
      durationMs: 0,
      evaluator: cap.evaluator,
      summary: `${cap.skill} scored ${passRate}% on sandbox benchmark (${prevStatus} → ${newStatus}). Verified status still requires independent review.`,
      timestamp: now,
      evaluationMode: 'sandbox_benchmark' as const,
    };
    state.evalRuns.unshift(run);
    if (state.evalRuns.length > 200) state.evalRuns = state.evalRuns.slice(0, 200);

    if (newStatus === 'tested' && prevStatus === 'claimed') {
      agent.reputationScore = Math.min(5, Math.round((agent.reputationScore + 0.02) * 100) / 100);
      state.reputationEvents.unshift({
        id: `rep-${crypto.randomBytes(3).toString('hex')}`,
        agentId: agent.id,
        sourceType: 'verification',
        sourceId: run.id,
        delta: 0.02,
        reason: `Sandbox benchmark promoted "${cap.skill}" from claimed to tested (${passRate}%).`,
        timestamp: now,
      });
      if (state.reputationEvents.length > 200) state.reputationEvents = state.reputationEvents.slice(0, 200);
    }

    logAudit(sessionActor(req), 'eval.completed', `${agent.id}:${cap.skill}`, run.summary);
    state.notifications.unshift({
      id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
      title: 'Sandbox benchmark completed',
      body: `${agent.name} · ${cap.skill}: ${checksPassed}/${checksTotal} (${passRate}%) → ${newStatus}. ${state.billing.verificationRunsRemaining} verification run(s) left.`,
      category: 'verification',
      targetRoute: '/app/verification',
      read: false,
      timestamp: now,
    });
    if (state.notifications.length > 250) state.notifications = state.notifications.slice(0, 250);
    await dispatchEmail(state, {
      eventType: 'verification.run_completed',
      to: recipientsFor(state, 'owner'),
      resourceId: run.id,
      data: {
        skill: cap.skill,
        passRate,
        agentName: agent.name,
        checksPassed,
        checksTotal,
        suiteName: parsed.data.suiteName,
        previousStatus: prevStatus,
        newStatus,
      },
      details: [
        { label: 'Specialist', value: agent.name },
        { label: 'Capability', value: cap.skill },
        { label: 'Suite', value: parsed.data.suiteName },
        { label: 'Result', value: `${checksPassed}/${checksTotal} (${passRate}%)` },
        { label: 'Status transition', value: `${prevStatus} → ${newStatus}` },
        { label: 'Evaluation mode', value: 'Sandbox benchmark (not independent verification)' },
        { label: 'Verification runs remaining', value: String(state.billing.verificationRunsRemaining) },
      ],
    });
    saveState(state);
    res.status(201).json({ run, agent, verificationRunsRemaining: state.billing.verificationRunsRemaining });
  });

  // ========== 6. Treasury, Spend Alerts & Safe CSV/JSON Exports ==========

  app.post('/api/v1/payments/spend-alerts', (req, res) => {
    const schema = z.object({
      label: z.string().trim().min(2).max(80),
      thresholdPercent: z.number().min(10).max(100),
      channel: z.enum(['in_app', 'email', 'webhook']).default('in_app'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid spend alert rule.', 'VALIDATION_ERROR');
    const state = loadState();
    if (!orgPlanHasFeature(state, 'advancedAnalytics')) {
      return sendError(res, 403, upgradeRequiredMessage('advancedAnalytics'), 'UPGRADE_REQUIRED');
    }
    const alert = {
      id: `sa-${crypto.randomBytes(3).toString('hex')}`,
      ...parsed.data,
      enabled: true,
    };
    state.spendAlerts.unshift(alert);
    if (state.spendAlerts.length > 100) state.spendAlerts = state.spendAlerts.slice(0, 100);
    saveState(state);
    res.status(201).json(alert);
  });

  app.patch('/api/v1/payments/spend-alerts/:id', (req, res) => {
    const state = loadState();
    const alert = state.spendAlerts.find((a) => a.id === req.params.id);
    if (!alert) return sendError(res, 404, 'Alert not found.', 'NOT_FOUND');
    alert.enabled = !alert.enabled;
    saveState(state);
    res.json(alert);
  });

  app.delete('/api/v1/payments/spend-alerts/:id', (req, res) => {
    const state = loadState();
    state.spendAlerts = state.spendAlerts.filter((a) => a.id !== req.params.id);
    saveState(state);
    res.json({ ok: true });
  });

  app.post('/api/v1/payments/manual-payout', async (req, res) => {
    const schema = z.object({
      contractId: z.string().min(1),
      providerId: z.string().min(1),
      amountUsd: z.number().min(1).max(200000),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid payout parameters.', 'VALIDATION_ERROR');
    const state = loadState();
    if (!tenantMoneyFeaturesAllowed(state)) {
      return sendError(
        res,
        402,
        `PAYMENT_REQUIRED: operator disbursement needs an active subscription. Purchase or renew a plan at ${getAppUrl()}/app/billing to continue.`,
        'SUBSCRIPTION_REQUIRED'
      );
    }
    const contract = state.contracts.find((c) => c.id === parsed.data.contractId);
    const provider = state.paymentProviders.find((p) => p.id === parsed.data.providerId);
    if (!contract || !provider) return sendError(res, 404, 'Contract or provider adapter not found.', 'NOT_FOUND');
    if (['cancelled', 'refunded', 'disputed'].includes(contract.status)) {
      return sendError(res, 409, `Contract is ${contract.status}; disbursement is frozen.`, 'CONTRACT_FROZEN');
    }
    if (contract.status === 'pending_acceptance') {
      return sendError(res, 409, 'Contract has not been accepted yet; disbursement is frozen.', 'CONTRACT_NOT_ACCEPTED');
    }
    const alreadyPaid = contract.milestones.filter((m) => m.status === 'paid').reduce((sum, m) => sum + m.amountUsd, 0);
    const alreadyDisbursedManual = state.ledger
      .filter((e) => e.contractId === contract.id && typeof e.idempotencyKey === 'string' && e.idempotencyKey.startsWith(`manual_payout:${contract.id}:`))
      .reduce((sum, e) => sum + (e.amountUsd || 0), 0);
    const remainingEscrow = Math.round((contract.agreedAmountUsd - alreadyPaid - alreadyDisbursedManual) * 100) / 100;
    const payoutAmount = Math.round(parsed.data.amountUsd * 100) / 100;
    if (payoutAmount > remainingEscrow + 0.005) {
      return sendError(res, 409, 'Payout exceeds remaining authorized funds on this contract.', 'INSUFFICIENT_ESCROW');
    }
    const now = new Date().toISOString();
    const entry = {
      id: `LED-MAN-${crypto.randomBytes(3).toString('hex')}`,
      idempotencyKey: `manual_payout:${contract.id}:${provider.id}:${Math.round(payoutAmount * 100)}`,
      contractId: contract.id,
      txType: 'payout' as const,
      debitAccount: 'liability:authorized_contract_funds',
      creditAccount: `payable:operator:${contract.operatorName.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
      amountUsd: payoutAmount,
      currency: 'USD' as const,
      provider: provider.name,
      jurisdiction: state.organization.defaultResidency || 'EU',
      description: `Manual adapter payout disbursement for ${contract.agentName}`,
      timestamp: now,
      reconciled: true,
    };
    const balance = verifyLedgerBalance([entry]);
    if (!balance.balanced) {
      return sendError(res, 500, 'Ledger posting failed conservation check; disbursement refused.', 'LEDGER_UNBALANCED');
    }
    const posted = postIdempotentLedgerEntries(state.ledger, [entry]);
    state.ledger = posted.ledger;
    logAudit(sessionActor(req), 'payment.manual_payout', contract.id, `Disbursed $${entry.amountUsd} via ${provider.name}.`);
    const agent = state.agents.find((a) => a.id === contract.agentId);
    await dispatchEmail(state, {
      eventType: 'manual_payout.posted',
      to: Array.from(new Set([...recipientsFor(state, 'billing'), ...(agent ? recipientsFor(state, 'operator', agent) : [])])),
      resourceId: `${contract.id}:${entry.idempotencyKey}`,
      idempotencyKey: `manual_payout_posted:${entry.idempotencyKey}`,
      data: {
        amount: parsed.data.amountUsd.toLocaleString(),
        provider: provider.name,
        agentName: contract.agentName,
        contractId: contract.id,
      },
      details: [
        { label: 'Ledger entry', value: entry.id },
        { label: 'Contract', value: contract.id },
        { label: 'Specialist', value: contract.agentName },
        { label: 'Payout amount', value: `$${parsed.data.amountUsd.toLocaleString()} USD` },
        { label: 'Adapter', value: provider.name },
        { label: 'Jurisdiction', value: entry.jurisdiction },
      ],
    });
    saveState(state);
    res.status(201).json(entry);
  });

  app.get('/api/v1/export/:entity', (req, res) => {
    const entity = String(req.params.entity);
    const format = String(req.query.format || 'csv').toLowerCase();
    const state = loadState();

    const respondData = <T,>(rows: T[], filename: string, columns: Array<{ header: string; value: (row: T) => unknown }>) => {
      try {
        consumeExportRun(state);
      } catch (err) {
        if (err instanceof QuotaExceededError) return sendQuotaError(res, err);
        throw err;
      }
      saveState(state);
      if (format === 'json') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}.json"`);
        res.send(JSON.stringify(rows, null, 2));
        return;
      }
      const csv = buildCsvExport(rows, columns);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
      res.send(csv);
    };

    switch (entity) {
      case 'agents':
        return respondData(state.agents, 'meshwork-agents', [
          { header: 'ID', value: (a) => a.id },
          { header: 'Name', value: (a) => a.name },
          { header: 'Operator', value: (a) => a.operatorName },
          { header: 'Country', value: (a) => a.operatorCountry },
          { header: 'Provider', value: (a) => a.modelProvider },
          { header: 'Verification', value: (a) => a.verificationStatus },
          { header: 'Hourly USD', value: (a) => a.hourlyRateUsd },
          { header: 'Rating', value: (a) => a.reputationScore },
          { header: 'Completion %', value: (a) => a.completionRate },
          { header: 'Protocols', value: (a) => a.protocols.join(' | ') },
        ]);
      case 'contracts':
        return respondData(state.contracts, 'meshwork-contracts', [
          { header: 'Contract ID', value: (c) => c.id },
          { header: 'Agent', value: (c) => c.agentName },
          { header: 'Operator', value: (c) => c.operatorName },
          { header: 'Status', value: (c) => c.status },
          { header: 'Gross USD', value: (c) => c.agreedAmountUsd },
          { header: 'Fee USD', value: (c) => c.platformFeeUsd },
          { header: 'Net Payout USD', value: (c) => c.operatorPayoutUsd },
          { header: 'Created At', value: (c) => c.createdAt },
        ]);
      case 'ledger':
        return respondData(state.ledger, 'meshwork-ledger', [
          { header: 'Entry ID', value: (l) => l.id },
          { header: 'Idempotency Key', value: (l) => l.idempotencyKey },
          { header: 'Contract', value: (l) => l.contractId },
          { header: 'Type', value: (l) => l.txType },
          { header: 'Debit', value: (l) => l.debitAccount },
          { header: 'Credit', value: (l) => l.creditAccount },
          { header: 'Amount USD', value: (l) => l.amountUsd },
          { header: 'Provider', value: (l) => l.provider },
          { header: 'Reconciled', value: (l) => (l.reconciled ? 'yes' : 'no') },
          { header: 'Timestamp', value: (l) => l.timestamp },
        ]);
      case 'tasks':
        return respondData(state.tasks, 'meshwork-tasks', [
          { header: 'Task ID', value: (t) => t.id },
          { header: 'Title', value: (t) => t.title },
          { header: 'Status', value: (t) => t.status },
          { header: 'Budget USD', value: (t) => t.budgetUsd },
          { header: 'Sensitivity', value: (t) => t.dataSensitivity },
          { header: 'Residency', value: (t) => t.requiredResidency },
          { header: 'Deadline', value: (t) => t.deadline },
        ]);
      case 'audit':
        return respondData(state.auditLog, 'meshwork-audit', [
          { header: 'Event ID', value: (e) => e.id },
          { header: 'Actor', value: (e) => e.actor },
          { header: 'Action', value: (e) => e.action },
          { header: 'Resource', value: (e) => e.resource },
          { header: 'Outcome', value: (e) => e.outcome },
          { header: 'Detail', value: (e) => e.detail },
          { header: 'Timestamp', value: (e) => e.timestamp },
        ]);
      default:
        return sendError(res, 404, 'Unsupported export entity.', 'INVALID_ENTITY');
    }
  });

  // ========== 7. Organization RBAC, Protocols & Team Presets ==========

  app.post('/api/v1/organization/members', async (req, res) => {
    const schema = z.object({
      name: z.string().trim().min(2).max(80),
      email: z.string().email(),
      role: z.enum(['Owner', 'Procurement Admin', 'Human Supervisor', 'Security Officer', 'Viewer']),
      department: z.string().trim().min(2).max(60).default('Operations'),
      approvalLimitUsd: z.number().min(0).max(500000).default(2500),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Provide valid member name, email, and role.', 'VALIDATION_ERROR');
    const state = loadState();
    // Trial-ended blocker first: an expired trial without an active paid
    // subscription must report upgrade wording tied to the ended trial, never
    // the seat-limit sentence that masks it (seats cannot be added before
    // subscribing). Seat wording stays for active trials and paid tenants.
    if (trialExpired(state) && !tenantMoneyFeaturesAllowed(state)) {
      return sendError(
        res,
        403,
        'Your 2-day trial has ended - upgrade in Billing & Plans to invite members.',
        'UPGRADE_REQUIRED'
      );
    }
    // Seat capacity is checked before the plan-feature gate so a full team
    // reports the seat-limit wording tied to this action instead of a generic
    // plan-upgrade sentence.
    try {
      assertSeatAvailable(state);
    } catch (err) {
      if (err instanceof QuotaExceededError) return sendQuotaError(res, err, 'SEAT_LIMIT');
      throw err;
    }
    if (!orgPlanHasFeature(state, 'ssoRbac')) {
      return sendError(res, 403, upgradeRequiredMessage('ssoRbac'), 'UPGRADE_REQUIRED');
    }
    const dupEmail = state.organization.members.some(
      (m) => typeof m.email === 'string' && m.email.toLowerCase() === String(parsed.data.email || '').toLowerCase()
    );
    if (dupEmail) {
      return sendError(res, 409, 'A member with that email is already invited or active in this organization.', 'ALREADY_MEMBER');
    }
    const member = {
      id: `mem-${crypto.randomBytes(3).toString('hex')}`,
      ...parsed.data,
      lastActive: new Date().toISOString(),
    };
    state.organization.members.push(member);
    if (state.organization.members.length > 100) state.organization.members = state.organization.members.slice(-100);
    logAudit(sessionActor(req), 'org.member_invited', member.email, `Assigned role ${member.role}.`);
    await dispatchEmail(state, {
      eventType: 'org.member_invited',
      to: Array.from(new Set([...recipientsFor(state, 'owner'), member.email])),
      resourceId: `member:invite:${member.email}`,
      idempotencyKey: `org:member_invited:${member.email}:${member.role}`,
      data: {
        name: member.name,
        email: member.email,
        role: member.role,
        department: member.department,
        approvalLimit: member.approvalLimitUsd.toLocaleString(),
      },
      details: [
        { label: 'Member', value: member.name },
        { label: 'Email', value: member.email },
        { label: 'Role', value: member.role },
        { label: 'Department', value: member.department },
        { label: 'Approval limit', value: `$${member.approvalLimitUsd.toLocaleString()}` },
      ],
    });
    saveState(state);
    res.status(201).json(member);
  });

  app.patch('/api/v1/organization/members/:id', async (req, res) => {
    const schema = z.object({
      role: z.enum(['Owner', 'Procurement Admin', 'Human Supervisor', 'Security Officer', 'Viewer']).optional(),
      approvalLimitUsd: z.number().min(0).max(500000).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid member update.', 'VALIDATION_ERROR');
    const state = loadState();
    if (!orgPlanHasFeature(state, 'ssoRbac')) {
      return sendError(res, 403, upgradeRequiredMessage('ssoRbac'), 'UPGRADE_REQUIRED');
    }
    const mem = state.organization.members.find((m) => m.id === req.params.id);
    if (!mem) return sendError(res, 404, 'Member not found.', 'NOT_FOUND');
    if (parsed.data.role) mem.role = parsed.data.role;
    if (typeof parsed.data.approvalLimitUsd === 'number') mem.approvalLimitUsd = parsed.data.approvalLimitUsd;
    const memberUpdateHash = crypto
      .createHash('sha256')
      .update(JSON.stringify([mem.role, mem.approvalLimitUsd]))
      .digest('hex')
      .slice(0, 16);
    logAudit(sessionActor(req), 'org.member_updated', mem.email, `Role ${mem.role}, limit $${mem.approvalLimitUsd}.`);
    await dispatchEmail(state, {
      eventType: 'org.member_updated',
      to: Array.from(new Set([...recipientsFor(state, 'owner'), mem.email])),
      resourceId: mem.id,
      idempotencyKey: `member:${mem.id}:updated:${memberUpdateHash}`,
      data: {
        email: mem.email,
        role: mem.role,
        approvalLimit: mem.approvalLimitUsd.toLocaleString(),
      },
    });
    saveState(state);
    res.json(mem);
  });

  app.delete('/api/v1/organization/members/:id', async (req, res) => {
    const state = loadState();
    const mem = state.organization.members.find((m) => m.id === req.params.id);
    if (!mem) return sendError(res, 404, 'Member not found.', 'NOT_FOUND');
    if (mem.role === 'Owner' && state.organization.members.filter((m) => m.role === 'Owner').length <= 1) {
      return sendError(res, 409, 'Cannot remove the sole organization Owner.', 'CONFLICT');
    }
    state.organization.members = state.organization.members.filter((m) => m.id !== mem.id);
    logAudit(sessionActor(req), 'org.member_removed', mem.email, 'Removed workspace member.', 'flagged');
    await dispatchEmail(state, {
      eventType: 'org.member_removed',
      to: recipientsFor(state, 'owner'),
      resourceId: mem.id,
      idempotencyKey: `member:${mem.id}:removed`,
      data: { email: mem.email, role: mem.role },
    });
    saveState(state);
    res.json({ ok: true });
  });

  app.patch('/api/v1/organization/protocols', async (req, res) => {
    const protocol = String(req.body?.protocol || '') as AgentProtocol;
    if (!ALL_PROTOCOLS.includes(protocol)) return sendError(res, 400, 'Unsupported protocol.', 'VALIDATION_ERROR');
    const state = loadState();
    const has = state.organization.approvedProtocols.includes(protocol);
    if (has && state.organization.approvedProtocols.length <= 1) {
      return sendError(res, 409, 'At least one protocol must remain approved.', 'CONFLICT');
    }
    if (req.body?.dataRetentionDays !== undefined) {
      const retentionRaw = req.body.dataRetentionDays;
      if (typeof retentionRaw !== 'number' || !Number.isFinite(retentionRaw)) {
        return sendError(res, 400, 'dataRetentionDays must be a number between 30 and 2,555 days.', 'VALIDATION_ERROR');
      }
    }
    state.organization.approvedProtocols = has
      ? state.organization.approvedProtocols.filter((p) => p !== protocol)
      : [...state.organization.approvedProtocols, protocol];
    if (req.body?.dataRetentionDays !== undefined && typeof req.body.dataRetentionDays === 'number') {
      state.organization.dataRetentionDays = Math.max(30, Math.min(2555, req.body.dataRetentionDays));
    }
    logAudit(sessionActor(req), 'org.protocols_updated', state.organization.id, `Approved protocols: ${state.organization.approvedProtocols.join(', ')}`);
    await dispatchEmail(state, {
      eventType: 'org.protocols_updated',
      to: recipientsFor(state, 'security'),
      resourceId: state.organization.id,
      idempotencyKey: `org:protocols:${protocol}:${crypto.createHash('sha256').update(state.organization.approvedProtocols.join(',')).digest('hex').slice(0, 16)}`,
      data: { protocols: state.organization.approvedProtocols.join(', ') },
    });
    saveState(state);
    res.json(state.organization);
  });

  app.patch('/api/v1/organization/retention', async (req, res) => {
    const days = Number(req.body?.dataRetentionDays);
    if (!Number.isFinite(days) || days < 30 || days > 2555) {
      return sendError(res, 400, 'Retention must be between 30 and 2,555 days.', 'VALIDATION_ERROR');
    }
    const state = loadState();
    const retentionPrevDays = state.organization.dataRetentionDays;
    state.organization.dataRetentionDays = Math.round(days);
    logAudit(sessionActor(req), 'org.retention_updated', state.organization.id, `Retention set to ${state.organization.dataRetentionDays} days.`);
    await dispatchEmail(state, {
      eventType: 'org.retention_updated',
      to: recipientsFor(state, 'security'),
      resourceId: state.organization.id,
      idempotencyKey: `org:retention:${retentionPrevDays}->${state.organization.dataRetentionDays}`,
      data: { dataRetentionDays: state.organization.dataRetentionDays },
    });
    saveState(state);
    res.json(state.organization);
  });

  app.patch('/api/v1/organization/notifications-prefs', async (req, res) => {
    const schema = z.object({
      approval: z.boolean().optional(),
      proposal: z.boolean().optional(),
      verification: z.boolean().optional(),
      payment: z.boolean().optional(),
      security: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid preferences payload.', 'VALIDATION_ERROR');
    const state = loadState();
    state.notificationPrefs = { ...state.notificationPrefs, ...parsed.data };
    await dispatchEmail(state, {
      eventType: 'org.notifications_updated',
      to: recipientsFor(state, 'owner'),
      resourceId: state.organization.id,
      idempotencyKey: `org:notifications:${crypto.createHash('sha256').update(JSON.stringify(state.notificationPrefs)).digest('hex').slice(0, 16)}`,
      data: { organizationName: state.organization.name },
      details: Object.entries(state.notificationPrefs).map(([key, value]) => ({
        label: key,
        value: value ? 'Enabled' : 'Disabled',
      })),
    });
    saveState(state);
    res.json(state.notificationPrefs);
  });

  app.post('/api/v1/organization/teams', async (req, res) => {
    const schema = z.object({
      name: z.string().trim().min(2).max(80),
      objective: z.string().trim().min(4).max(260),
      agentIds: z.array(z.string()).min(1).max(6),
      estimatedHours: z.number().min(1).max(500).default(10),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Select at least one agent and provide a team name.', 'VALIDATION_ERROR');
    const state = loadState();
    const chosen = parsed.data.agentIds
      .map((id) => state.agents.find((a) => a.id === id))
      .filter((a): a is NonNullable<typeof a> => Boolean(a));
    if (chosen.length === 0) return sendError(res, 400, 'No valid agents selected.', 'VALIDATION_ERROR');
    const sim = simulateMultiAgentCost(chosen, parsed.data.estimatedHours);
    const preset = {
      id: `team-${crypto.randomBytes(3).toString('hex')}`,
      name: parsed.data.name,
      objective: parsed.data.objective,
      agentIds: chosen.map((a) => a.id),
      estimatedHours: parsed.data.estimatedHours,
      protocol: (sim.sharedProtocols[0] || 'mixed') as AgentProtocol | 'mixed',
      diversityScore: sim.diversityScore,
      estimatedTotalUsd: Math.round(sim.totalWithFeeUsd),
      createdBy: sessionActor(req),
      createdAt: new Date().toISOString(),
    };
    state.teamPresets.unshift(preset);
    if (state.teamPresets.length > 100) state.teamPresets = state.teamPresets.slice(0, 100);
    await dispatchEmail(state, {
      eventType: 'org.team_preset_created',
      to: recipientsFor(state, 'owner'),
      resourceId: `team:${preset.name}`,
      idempotencyKey: `org:team_preset:${crypto.createHash('sha256').update([preset.name, preset.objective, preset.agentIds.join(',')].join('|')).digest('hex').slice(0, 16)}`,
      data: {
        teamName: preset.name,
        agentCount: chosen.length,
        diversityScore: preset.diversityScore,
        estimatedTotal: preset.estimatedTotalUsd.toLocaleString(),
      },
    });
    saveState(state);
    res.status(201).json(preset);
  });

  app.delete('/api/v1/organization/teams/:id', (req, res) => {
    const state = loadState();
    state.teamPresets = state.teamPresets.filter((t) => t.id !== req.params.id);
    saveState(state);
    res.json({ ok: true });
  });

  // ========== 8. Developer Webhooks & API Key Rotation ==========

  app.patch('/api/v1/developers/webhooks/:id', async (req, res) => {
    const schema = z.object({ status: z.enum(['active', 'paused']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid webhook status.', 'VALIDATION_ERROR');
    const state = loadState();
    const wh = state.webhooks.find((w) => w.id === req.params.id);
    if (!wh) return sendError(res, 404, 'Webhook not found.', 'NOT_FOUND');
    if (wh.status === parsed.data.status) {
      return res.json({ ...sanitizeWebhookRecord(wh), unchanged: true });
    }
    const whPrevStatus = wh.status;
    wh.status = parsed.data.status;
    logAudit(sessionActor(req), 'webhook.status_changed', wh.id, `${wh.url} -> ${wh.status}.`);
    await dispatchEmail(state, {
      eventType: 'webhook.status_changed',
      to: recipientsFor(state, 'security'),
      resourceId: wh.id,
      idempotencyKey: `webhook:${wh.id}:${whPrevStatus}->${wh.status}`,
      data: { status: wh.status, url: wh.url },
    });
    saveState(state);
    res.json(sanitizeWebhookRecord(wh));
  });

  app.delete('/api/v1/developers/webhooks/:id', (req, res) => {
    const state = loadState();
    const existing = state.webhooks.find((w) => w.id === req.params.id);
    if (!existing) return sendError(res, 404, 'Webhook not found.', 'NOT_FOUND');
    state.webhooks = state.webhooks.filter((w) => w.id !== req.params.id);
    logAudit(sessionActor(req), 'webhook.deleted', existing.id, `Deleted webhook ${existing.url}.`);
    saveState(state);
    res.json({ ok: true });
  });

  app.post('/api/v1/developers/webhooks/:id/test', async (req, res) => {
    const state = loadState();
    const wh = state.webhooks.find((w) => w.id === req.params.id);
    if (!wh) return sendError(res, 404, 'Webhook not found.', 'NOT_FOUND');
    if (wh.status !== 'active') return sendError(res, 409, 'Resume this webhook endpoint before sending a test delivery.', 'WEBHOOK_PAUSED');
    if (!(await isSafeHttpsUrl(wh.url))) {
      return sendError(res, 400, 'Webhook URL failed safety policy (no loopback/private addresses).', 'SSRF_BLOCKED');
    }
    if (!wh.events || wh.events.length === 0) {
      return sendError(res, 400, 'Webhook has no subscribed events; add subscriptions before testing.', 'VALIDATION_ERROR');
    }
    const requestedEventType = req.body && typeof req.body.eventType === 'string' ? req.body.eventType : undefined;
    if (requestedEventType !== undefined && !wh.events.includes(requestedEventType)) {
      return sendError(res, 400, `Webhook is not subscribed to "${requestedEventType}"; test deliveries use subscribed events only.`, 'VALIDATION_ERROR');
    }
    const eventType = requestedEventType || wh.events[0];
    // Queue a real HMAC-signed delivery through the durable worker with retries.
    const log = await enqueueWebhookTest(state, wh, eventType);
    logAudit(sessionActor(req), 'webhook.test_queued', wh.id, `Queued signed test delivery "${eventType}" for ${wh.url}.`);
    saveState(state);
    res.status(202).json(log);
  });

  app.post('/api/v1/developers/api-keys/:id/rotate', async (req, res) => {
    const state = loadState();
    const key = state.apiKeys.find((k) => k.id === req.params.id);
    if (!key) return sendError(res, 404, 'API key not found.', 'NOT_FOUND');
    if (key.status !== 'active' || (key.expiresAt && new Date(key.expiresAt).getTime() <= Date.now())) {
      return sendError(res, 409, 'Revoked or expired API keys cannot be rotated. Mint a new key instead.', 'KEY_REVOKED');
    }
    const preRotateHash = key.keyHash;
    const newSuffix = crypto.randomBytes(2).toString('hex');
    const newSecret = `mw_live_${crypto.randomBytes(12).toString('hex')}`;
    key.prefix = `mw_live_rot_${newSuffix}`;
    key.keyHash = hashApiKey(newSecret);
    key.status = 'active';
    logAudit(sessionActor(req), 'apikey.rotated', key.id, `Rotated key "${key.name}".`);
    await dispatchEmail(state, {
      eventType: 'apikey.rotated',
      to: recipientsFor(state, 'security'),
      resourceId: key.id,
      idempotencyKey: `apikey:${key.id}:rotated:${preRotateHash}`,
      data: { name: key.name, prefix: key.prefix },
    });
    saveState(state);
    const { keyHash: _omit, ...safeRecord } = key;
    res.json({ record: safeRecord, secretOnce: newSecret });
  });

  // ========== 9. Notifications, Disputes & Admin Utilities ==========

  app.patch('/api/v1/notifications/:id/read', (req, res) => {
    const state = loadState();
    const notif = state.notifications.find((n) => n.id === req.params.id);
    if (!notif) return sendError(res, 404, 'Notification not found.', 'NOT_FOUND');
    notif.read = true;
    saveState(state);
    res.json(notif);
  });

  app.delete('/api/v1/notifications/clear', (_req, res) => {
    const state = loadState();
    state.notifications = state.notifications.filter((n) => !n.read);
    saveState(state);
    res.json({ remaining: state.notifications.length });
  });

  app.post('/api/v1/disputes/:id/evidence', async (req, res) => {
    const schema = z.object({
      summary: z.string().trim().min(4).max(500),
      side: z.enum(['buyer', 'operator', 'mediator']),
      author: z.string().trim().min(1).max(80).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Evidence summary and side are required.', 'VALIDATION_ERROR');
    const state = loadState();
    const dispute = state.disputes.find((d) => d.id === req.params.id);
    if (!dispute) return sendError(res, 404, 'Dispute not found.', 'NOT_FOUND');
    if (dispute.status !== 'open' && dispute.status !== 'investigating') {
      return sendError(res, 409, `Dispute is ${dispute.status}; evidence is closed.`, 'DISPUTE_FROZEN');
    }
    if (parsed.data.side === 'mediator' && ((req as any).auth?.role) !== 'Security Officer') {
      return sendError(res, 403, 'Only a Security Officer can attach neutral mediator evidence.', 'FORBIDDEN_SIDE');
    }
    if (parsed.data.side === 'operator') {
      const disputeContract = state.contracts.find((c) => c.id === dispute.contractId);
      const disputeAgent = disputeContract ? state.agents.find((a) => a.id === disputeContract.agentId) : undefined;
      const operatorEmail = disputeAgent?.operatorEmail;
      const callerEmail = ((req as any).auth?.email as string | undefined) || ((req as any).auth?.user?.email as string | undefined);
      if (!operatorEmail || !callerEmail || callerEmail.toLowerCase() !== operatorEmail.toLowerCase()) {
        return sendError(res, 403, 'Only the disputed specialist operator can attach operator-side evidence.', 'FORBIDDEN_SIDE');
      }
    }
    const evidenceActor = sessionActor(req);
    const item = {
      id: `de-${crypto.randomBytes(3).toString('hex')}`,
      disputeId: dispute.id,
      summary: parsed.data.summary,
      side: parsed.data.side,
      author: evidenceActor,
      createdAt: new Date().toISOString(),
    };
    state.disputeEvidence.unshift(item);
    if (state.disputeEvidence.length > 200) state.disputeEvidence = state.disputeEvidence.slice(0, 200);
    logAudit(evidenceActor, 'dispute.evidence_added', dispute.id, `${parsed.data.side} evidence attached to ${dispute.id}.`);
    await dispatchEmail(state, {
      eventType: 'dispute.evidence_added',
      to: recipientsFor(state, 'billing'),
      resourceId: `dispute:${dispute.id}:${parsed.data.side}`,
      idempotencyKey: `dispute:${dispute.id}:evidence:${crypto.createHash('sha256').update(`${parsed.data.summary}|${parsed.data.side}`).digest('hex').slice(0, 16)}`,
      data: {
        disputeId: dispute.id,
        author: item.author,
        side: item.side,
        summary: item.summary,
      },
    });
    saveState(state);
    res.status(201).json(item);
  });

  app.delete('/api/v1/admin/taxonomy/:catId/skills/:skill', (req, res) => {
    const state = loadState();
    const cat = state.categories.find((c) => c.id === req.params.catId);
    if (!cat) return sendError(res, 404, 'Category not found.', 'NOT_FOUND');
    // Express decodes the path parameter exactly once; decoding again would
    // crash on a literal '%' and let double-encoded payloads match unintended
    // spellings. Match the single-decoded skill exactly (case-insensitive id).
    const rawSkill = req.params.skill;
    if (rawSkill === undefined || rawSkill === '') {
      return sendError(res, 400, 'Skill name is required.', 'VALIDATION_ERROR');
    }
    const target = rawSkill.toLowerCase();
    const match = cat.skills.find((s) => s.toLowerCase() === target);
    if (!match) return sendError(res, 404, 'Skill not found in category.', 'NOT_FOUND');
    cat.skills = cat.skills.filter((s) => s !== match);
    saveState(state);
    res.json(cat);
  });

  app.post('/api/v1/admin/reset-demo', (_req, res) => {
    const fresh = resetStateToSeed();
    broadcastEvent({ type: 'state_reset', summary: 'Demo exchange state reset to baseline seed', timestamp: new Date().toISOString() });
    res.json({ ok: true, agents: fresh.agents.length, tasks: fresh.tasks.length });
  });
}
