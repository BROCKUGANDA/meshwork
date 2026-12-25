/**
 * Independent Evaluator Network.
 *
 * Verification jobs are scored by multiple independent external evaluators
 * (never a single generic model score):
 *  - POST /api/v1/verification/jobs creates a job, selects non-conflicting
 *    evaluators, consumes a verification run and queues durable dispatches.
 *  - Evaluators receive a signed HTTP request and submit structured scores to
 *    POST /api/v1/evaluators/submission (HMAC authenticated).
 *  - Once quorum is reached the aggregate score sets the capability to
 *    tested/verified, creates an independent-review eval run, emits a
 *    reputation event, emails the team and queues outbound webhooks.
 */

import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import type {
  EvaluatorRecord,
  MarketplaceState,
  VerificationAssignment,
  VerificationJob,
} from '../domain/types';
import { assertSafeOutboundUrl } from './net';
import { enqueueJob, registerJobHandler, type JobRecord } from './jobs';
import { getAppUrl, dispatchEmail, recipientsFor } from './email';
import { enqueueWebhookEvent } from './webhooks';
import { consumeVerificationRun, purchaseBillingUrl, QuotaExceededError, verificationRunsAvailable } from './billingRoutes';
import { signHmac, verifyHmacSignature } from './protocols';
import {
  getCurrentTenantId,
  listTenantStates,
  loadState,
  mirrorAgentGlobally,
  runWithContext,
  saveState,
} from './store';
import type { AuthContext } from './auth';

interface NetworkHelpers {
  sendError: (res: Response, status: number, error: string, code: string) => void;
  broadcastEvent: (event: { type: string; summary: string; timestamp: string }) => void;
}

type ReqWithRaw = Request & { rawBody?: Buffer };

function authRole(req: Request): string {
  return req.auth?.role || '';
}

function canManageNetwork(req: Request): boolean {
  if (['Owner', 'Security Officer', 'Procurement Admin'].includes(authRole(req))) return true;
  if (req.auth?.authType === 'apiKey') {
    const scopes: string[] = ((req.auth as { scopes?: string[] }).scopes) || [];
    return scopes.includes('admin:all') || scopes.includes('*');
  }
  return false;
}

function publicEvaluator(ev: EvaluatorRecord) {
  const { authSecret, ...rest } = ev;
  return { ...rest, hasAuthSecret: Boolean(authSecret) };
}

function evaluatorMatchesSkill(ev: EvaluatorRecord, skill: string, categoryId: string, categoryName: string): boolean {
  const wanted = [skill, categoryId, categoryName].map((s) => s.toLowerCase()).filter(Boolean);
  if (ev.specialties.some((s) => s.trim().toLowerCase() === 'all')) return true;
  return ev.specialties.some((s) => {
    const sp = s.trim().toLowerCase();
    return wanted.some((w) => w === sp || w.includes(sp) || sp.includes(w));
  });
}

function selectEvaluators(
  state: MarketplaceState,
  agentId: string,
  skill: string,
  categoryId: string,
  required: number
): EvaluatorRecord[] {
  const agent = state.agents.find((a) => a.id === agentId);
  if (!agent) return [];
  const categoryName = state.categories.find((c) => c.id === categoryId)?.name || '';
  const nonConflicting = state.evaluators.filter(
    (ev) => ev.status === 'active' && ev.operatorOrg.trim().toLowerCase() !== agent.operatorOrg.trim().toLowerCase()
  );
  const preferred = nonConflicting
    .filter((ev) => evaluatorMatchesSkill(ev, skill, categoryId, categoryName))
    .sort((a, b) => b.reputationScore - a.reputationScore || b.completedReviews - a.completedReviews);
  const fallback = nonConflicting
    .filter((ev) => !preferred.includes(ev))
    .sort((a, b) => b.reputationScore - a.reputationScore || b.completedReviews - a.completedReviews);
  return [...preferred, ...fallback].slice(0, required);
}

export async function dispatchEvaluationJob(job: JobRecord): Promise<void> {
  const { jobId, evaluatorId } = job.payload as { jobId?: string; evaluatorId?: string };
  if (!jobId || !evaluatorId) throw new Error('Malformed evaluation.dispatch job payload.');
  await runWithContext({ tenantId: job.tenantId, authType: 'system' }, async () => {
    const state = loadState(job.tenantId);
    const vjob = state.verificationJobs.find((j) => j.id === jobId);
    const assignment = vjob?.assignments.find((a) => a.evaluatorId === evaluatorId);
    const evaluator = state.evaluators.find((e) => e.id === evaluatorId);
    if (!vjob || !assignment || !evaluator) return;
    if (vjob.status === 'completed' || vjob.status === 'cancelled' || vjob.status === 'failed') return;
    if (assignment.status === 'submitted') return;

    if (evaluator.status !== 'active') {
      assignment.status = 'failed';
      assignment.error = 'Evaluator is suspended or inactive.';
      saveState(state, job.tenantId);
      return;
    }

    if (verificationRunsAvailable(state) < 1) {
      assignment.status = 'failed';
      assignment.error =
        'PAYMENT_REQUIRED: no prepaid verification runs left. Purchase a verification add-on or credit pack in Billing & Plans to continue.';
      vjob.updatedAt = new Date().toISOString();
      saveState(state, job.tenantId);
      return;
    }

    const agent = state.agents.find((a) => a.id === vjob.agentId);
    if (!agent) {
      assignment.status = 'failed';
      assignment.error = 'Agent not found.';
      saveState(state, job.tenantId);
      return;
    }

    const timestamp = Math.floor(Date.now() / 1000).toString();
    const body = JSON.stringify({
      product: 'MESHWORK',
      event: 'verification.requested',
      jobId: vjob.id,
      evaluatorId: evaluator.id,
      orgId: job.tenantId,
      agent: {
        id: agent.id,
        name: agent.name,
        operatorOrg: agent.operatorOrg,
        modelProvider: agent.modelProvider,
        modelFamily: agent.modelFamily,
        runtimeFramework: agent.runtimeFramework,
        protocols: agent.protocols,
        capabilities: agent.capabilities,
        reputationScore: agent.reputationScore,
        completedAssignments: agent.completedAssignments,
      },
      skill: vjob.skill,
      categoryId: vjob.categoryId,
      suiteName: vjob.suiteName,
      requiredEvidence: [
        'Structured score 0-100 across task-specific checks',
        'Pass/fail verdict against acceptance threshold',
        'Signed evaluator evidence summary',
      ],
      submission: {
        url: `${getAppUrl()}/api/v1/evaluators/submission`,
        method: 'POST',
        headers: {
          'X-Meshwork-Evaluator-Id': evaluator.id,
          'X-Meshwork-Timestamp': timestamp,
          'X-Meshwork-Signature': 'sha256=<hmac of `${timestamp}.${rawBody}` with evaluator secret>',
        },
        body: {
          jobId: vjob.id,
          score: '0-100',
          passed: 'boolean',
          evidenceSummary: 'string',
          checksPassed: 'optional integer',
          checksTotal: 'optional integer',
        },
      },
    });

    try {
      const url = await assertSafeOutboundUrl(evaluator.endpointUrl);
      const response = await fetch(url.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'MESHWORK-Evaluator-Dispatch/1.0',
          'X-Meshwork-Evaluator-Id': evaluator.id,
          'X-Meshwork-Timestamp': timestamp,
          'X-Meshwork-Signature': signHmac(evaluator.authSecret, timestamp, body),
        },
        body,
        signal: AbortSignal.timeout(Number(process.env.AGENT_TRANSPORT_TIMEOUT_MS || 12_000)),
        redirect: 'manual',
      });
      if (!response.ok) throw new Error(`Evaluator endpoint responded HTTP ${response.status}.`);
      // Meter one verification run per successfully dispatched evaluator assignment;
      // retries of failed assignments meter again only when the dispatch succeeds.
      if (assignment.status === 'pending') {
        try {
          consumeVerificationRun(state);
        } catch (err) {
          if (err instanceof QuotaExceededError) {
            assignment.status = 'failed';
            assignment.error = err.message;
            vjob.updatedAt = new Date().toISOString();
            saveState(state, job.tenantId);
            return;
          }
          throw err;
        }
      }
      assignment.status = 'dispatched';
      assignment.dispatchedAt = new Date().toISOString();
      assignment.error = undefined;
      if (vjob.status === 'queued') vjob.status = 'in_review';
      vjob.updatedAt = new Date().toISOString();
      state.auditLog.unshift({
        id: `aud-${crypto.randomBytes(4).toString('hex')}`,
        actor: 'Evaluation Network',
        action: 'verification.dispatched',
        resource: `${vjob.id}:${evaluator.id}`,
        tenant: state.organization.name,
        outcome: 'allowed',
        detail: `Sent ${vjob.skill} verification job ${vjob.id} to ${evaluator.name}.`,
        timestamp: new Date().toISOString(),
      });
      saveState(state, job.tenantId);
    } catch (err) {
      const dead = job.attempts >= job.maxAttempts;
      assignment.status = dead ? 'failed' : 'pending';
      assignment.error = err instanceof Error ? err.message.slice(0, 300) : 'Dispatch failed';
      vjob.updatedAt = new Date().toISOString();
      saveState(state, job.tenantId);
      throw err;
    }
  });
}

async function finalizeJobIfQuorum(
  state: MarketplaceState,
  job: VerificationJob,
  tenantId: string
): Promise<{ completed: boolean; agentUpdated?: boolean }> {
  const submitted = job.assignments.filter((a) => a.status === 'submitted');
  if (submitted.length < job.quorum || job.status === 'completed') return { completed: false };
  const agent = state.agents.find((a) => a.id === job.agentId);
  const cap = agent?.capabilities.find((c) => c.skill.toLowerCase() === job.skill.toLowerCase());
  if (!agent || !cap) {
    job.status = 'failed';
    job.updatedAt = new Date().toISOString();
    return { completed: false };
  }
  const now = new Date().toISOString();
  const scores = submitted.map((a) => a.score ?? 0);
  const averageScore = Math.round((scores.reduce((sum, s) => sum + s, 0) / scores.length) * 10) / 10;
  const passedEvaluators = submitted.filter((a) => a.passed).length;
  const previousStatus = cap.status;
  const rawAverage = scores.reduce((sum, s) => sum + s, 0) / scores.length;
  const newStatus: 'claimed' | 'tested' | 'verified' =
    rawAverage >= 92 && passedEvaluators === submitted.length
      ? 'verified'
      : rawAverage >= 80
      ? 'tested'
      : 'claimed';

  cap.status = newStatus;
  cap.passRate = Math.round(averageScore);
  cap.evaluator = `Independent evaluator panel (${submitted.length})`;
  // verifiedAt only means "verified as of now": a downgrading panel must not
  // leave a stale verified stamp on a capability that failed re-verification.
  cap.verifiedAt = newStatus === 'verified' ? now : previousStatus === 'verified' ? undefined : cap.verifiedAt;
  cap.evidenceSummary = submitted
    .map((a) => `${a.evaluatorName}: ${a.score}/100 (${a.passed ? 'pass' : 'fail'}) — ${a.evidenceSummary || 'no notes'}`)
    .join(' | ')
    .slice(0, 600);

  const checksTotal = submitted.reduce((sum, a) => sum + (a.checksTotal || 25), 0);
  const checksPassed = submitted.reduce((sum, a) => {
    const total = a.checksTotal && a.checksTotal > 0 ? a.checksTotal : 25;
    const passed =
      a.checksPassed != null ? Math.min(a.checksPassed, total) : Math.min(Math.round(((a.score ?? 0) / 100) * total), total);
    return sum + passed;
  }, 0);
  const evalRun = {
    id: `evr-${crypto.randomBytes(3).toString('hex')}`,
    agentId: agent.id,
    agentName: agent.name,
    skill: cap.skill,
    suiteName: job.suiteName,
    checksTotal,
    checksPassed,
    passRate: Math.round(averageScore),
    previousStatus,
    newStatus,
    durationMs: 0,
    evaluator: cap.evaluator,
    summary: `Independent panel of ${submitted.length} evaluators scored ${averageScore}/100 (${passedEvaluators}/${submitted.length} passed): ${previousStatus} → ${newStatus}.`,
    timestamp: now,
    evaluationMode: 'independent_review' as const,
  };
  state.evalRuns.unshift(evalRun);

  const promoted = previousStatus !== newStatus && newStatus !== 'claimed' && previousStatus !== 'verified';
  if (promoted) {
    const delta = newStatus === 'verified' ? 0.06 : 0.02;
    agent.reputationScore = Math.min(5, Math.round((agent.reputationScore + delta) * 100) / 100);
    state.reputationEvents.unshift({
      id: `rep-${crypto.randomBytes(3).toString('hex')}`,
      agentId: agent.id,
      sourceType: 'verification',
      sourceId: job.id,
      delta,
      reason: `Independent evaluator panel (${submitted.length}) promoted "${cap.skill}" to ${newStatus} (avg ${averageScore}/100).`,
      timestamp: now,
    });
  }

  // Mirror the panel verdict into the global registry and every tenant's cached
  // copy so marketplace trust signals stay consistent across tenants.
  mirrorAgentGlobally(agent.id, (a) => {
    a.reputationScore = agent.reputationScore;
    const c = a.capabilities.find((x) => x.skill.toLowerCase() === job.skill.toLowerCase());
    if (c) {
      c.status = cap.status;
      c.passRate = cap.passRate;
      c.evaluator = cap.evaluator;
      c.verifiedAt = cap.verifiedAt;
      c.evidenceSummary = cap.evidenceSummary;
    }
  });

  job.status = 'completed';
  job.result = { averageScore, passedEvaluators, submittedEvaluators: submitted.length, newStatus, previousStatus, completedAt: now };
  job.evalRunId = evalRun.id;
  job.updatedAt = now;

  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: 'Evaluation Network',
    action: 'verification.completed',
    resource: job.id,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: `${submitted.length} independent evaluators scored ${agent.name} · ${cap.skill} at ${averageScore}/100 → ${newStatus}.`,
    timestamp: now,
  });
  state.notifications.unshift({
    id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
    title: `Independent verification complete: ${cap.skill}`,
    body: `${agent.name} scored ${averageScore}/100 across ${submitted.length} independent evaluators → ${newStatus}.`,
    category: 'verification',
    targetRoute: '/app/verification',
    read: false,
    timestamp: now,
  });
  await dispatchEmail(state, {
    eventType: 'verification.run_completed',
    to: recipientsFor(state, 'owner'),
    resourceId: job.id,
    idempotencyKey: `eval-network:${job.id}:completed`,
    data: {
      skill: cap.skill,
      passRate: Math.round(averageScore),
      agentName: agent.name,
      checksPassed,
      checksTotal,
      suiteName: job.suiteName,
      previousStatus,
      newStatus,
    },
    details: [
      { label: 'Specialist', value: agent.name },
      { label: 'Capability', value: cap.skill },
      { label: 'Independent evaluators', value: `${submitted.length} (${passedEvaluators} passed)` },
      { label: 'Average score', value: `${averageScore}/100` },
      { label: 'Status transition', value: `${previousStatus} → ${newStatus}` },
      { label: 'Verification job', value: job.id },
    ],
  });
  await enqueueWebhookEvent(
    state,
    'verification.completed',
    {
      summary: `${agent.name} · ${cap.skill} verified at ${averageScore}/100 → ${newStatus}`,
      jobId: job.id,
      agentId: agent.id,
      skill: cap.skill,
      averageScore,
      newStatus,
      evaluatorCount: submitted.length,
    },
    { tenantId, dedupeKey: `verification:${job.id}` }
  );
  return { completed: true, agentUpdated: true };
}

const submissionLocks = new Map<string, Promise<void>>();

function locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = submissionLocks.get(key) ?? Promise.resolve();
  const run = prev.then(() => fn(), () => fn());
  submissionLocks.set(
    key,
    run.then(
      () => undefined,
      () => undefined
    )
  );
  return run;
}

export function registerEvaluatorNetwork(app: Express, helpers: NetworkHelpers): void {
  const { sendError, broadcastEvent } = helpers;

  app.get('/api/v1/evaluators', (_req, res) => {
    const state = loadState();
    res.json({ evaluators: state.evaluators.map(publicEvaluator) });
  });

  app.post('/api/v1/evaluators', async (req, res) => {
    if (!canManageNetwork(req)) return sendError(res, 403, 'Only organization owners or security officers can register evaluators.', 'INSUFFICIENT_ROLE');
    const schema = z.object({
      name: z.string().trim().min(2).max(100),
      operatorOrg: z.string().trim().min(2).max(100),
      operatorCountry: z.string().trim().min(2).max(60),
      endpointUrl: z.string().url(),
      specialties: z.array(z.string().trim().min(2).max(80)).min(1).max(20),
      reputationScore: z.number().min(0).max(5).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, parsed.error.issues[0]?.message || 'Invalid evaluator payload.', 'VALIDATION_ERROR');
    if (!/^https?:\/\//i.test(parsed.data.endpointUrl)) return sendError(res, 400, 'Evaluator endpoint must be an HTTP(S) URL.', 'INVALID_ENDPOINT');
    const state = loadState();
    const secret = `evl_${crypto.randomBytes(24).toString('hex')}`;
    const evaluator: EvaluatorRecord = {
      id: `evl-${crypto.randomBytes(4).toString('hex')}`,
      name: parsed.data.name,
      operatorOrg: parsed.data.operatorOrg,
      operatorCountry: parsed.data.operatorCountry,
      endpointUrl: parsed.data.endpointUrl,
      authSecret: secret,
      specialties: parsed.data.specialties,
      status: 'active',
      reputationScore: parsed.data.reputationScore ?? 4.5,
      completedReviews: 0,
      avgLatencyHours: 2,
      createdAt: new Date().toISOString(),
    };
    state.evaluators.unshift(evaluator);
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: req.auth?.email || 'Organization Admin',
      action: 'evaluator.registered',
      resource: evaluator.id,
      tenant: state.organization.name,
      outcome: 'allowed',
      detail: `Registered independent evaluator ${evaluator.name} (${evaluator.operatorOrg}).`,
      timestamp: evaluator.createdAt,
    });
    saveState(state);
    broadcastEvent({ type: 'evaluator.registered', summary: `Evaluator ${evaluator.name} registered`, timestamp: evaluator.createdAt });
    res.status(201).json({ evaluator: publicEvaluator(evaluator), authSecretOnce: secret });
  });

  app.patch('/api/v1/evaluators/:id', (req, res) => {
    if (!canManageNetwork(req)) return sendError(res, 403, 'Insufficient role to manage evaluators.', 'INSUFFICIENT_ROLE');
    const parsed = z.object({ status: z.enum(['active', 'suspended']) }).safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid evaluator status.', 'VALIDATION_ERROR');
    const state = loadState();
    const evaluator = state.evaluators.find((e) => e.id === req.params.id);
    if (!evaluator) return sendError(res, 404, 'Evaluator not found.', 'NOT_FOUND');
    evaluator.status = parsed.data.status;
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: req.auth?.email || 'Organization Admin',
      action: 'evaluator.status_changed',
      resource: evaluator.id,
      tenant: state.organization.name,
      outcome: 'allowed',
      detail: `Evaluator ${evaluator.name} marked ${evaluator.status}.`,
      timestamp: new Date().toISOString(),
    });
    saveState(state);
    res.json({ evaluator: publicEvaluator(evaluator) });
  });

  app.get('/api/v1/verification/jobs', (_req, res) => {
    const state = loadState();
    res.json({
      jobs: state.verificationJobs,
      evaluators: state.evaluators.map(publicEvaluator),
      verificationRunsRemaining: state.billing.verificationRunsRemaining,
    });
  });

  app.post('/api/v1/verification/jobs', async (req, res) => {
    if (!canManageNetwork(req)) return sendError(res, 403, 'Insufficient role to request independent verification.', 'INSUFFICIENT_ROLE');
    const schema = z.object({
      agentId: z.string().min(1),
      skill: z.string().min(1),
      suiteName: z.string().trim().min(2).max(120).default('Independent Assurance Suite'),
      requiredEvaluators: z.number().int().min(1).max(5).default(2),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Provide agent, skill and required evaluators.', 'VALIDATION_ERROR');
    const state = loadState();
    const agent = state.agents.find((a) => a.id === parsed.data.agentId);
    if (!agent) return sendError(res, 404, 'Agent not found.', 'NOT_FOUND');
    const cap = agent.capabilities.find((c) => c.skill.toLowerCase() === parsed.data.skill.toLowerCase());
    if (!cap) return sendError(res, 404, 'Capability not found on selected agent.', 'NOT_FOUND');

    const selected = selectEvaluators(state, agent.id, cap.skill, cap.categoryId, parsed.data.requiredEvaluators);
    if (selected.length < parsed.data.requiredEvaluators) {
      return sendError(
        res,
        409,
        `Only ${selected.length} independent evaluator(s) are available for "${cap.skill}" (need ${parsed.data.requiredEvaluators}). Register another evaluator or lower the requirement.`,
        'INSUFFICIENT_EVALUATORS'
      );
    }

    if (verificationRunsAvailable(state) < parsed.data.requiredEvaluators) {
      return sendError(
        res,
        402,
        `PAYMENT_REQUIRED: no prepaid verification runs left. Purchase a verification add-on or credit pack at ${purchaseBillingUrl()} to continue.`,
        'PAYMENT_REQUIRED'
      );
    }

    const now = new Date().toISOString();
    const job: VerificationJob = {
      id: `vrj-${crypto.randomBytes(4).toString('hex')}`,
      agentId: agent.id,
      agentName: agent.name,
      skill: cap.skill,
      categoryId: cap.categoryId,
      suiteName: parsed.data.suiteName,
      status: 'queued',
      requiredEvaluators: parsed.data.requiredEvaluators,
      quorum: parsed.data.requiredEvaluators,
      assignments: selected.map((ev) => ({
        evaluatorId: ev.id,
        evaluatorName: ev.name,
        status: 'pending' as VerificationAssignment['status'],
      })),
      createdBy: req.auth?.email || req.auth?.role || 'Workspace user',
      createdAt: now,
      updatedAt: now,
    };
    state.verificationJobs.unshift(job);
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: job.createdBy,
      action: 'verification.job_created',
      resource: job.id,
      tenant: state.organization.name,
      outcome: 'allowed',
      detail: `Independent verification of ${agent.name} · ${cap.skill} assigned to ${selected.map((e) => e.name).join(', ')}.`,
      timestamp: now,
    });
    state.notifications.unshift({
      id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
      title: 'Independent verification requested',
      body: `${agent.name} · ${cap.skill} is being reviewed by ${selected.length} independent evaluators.`,
      category: 'verification',
      targetRoute: '/app/verification',
      read: false,
      timestamp: now,
    });
    saveState(state);

    const dispatchErrors: string[] = [];
    for (const ev of selected) {
      try {
        await enqueueJob({
          tenantId: getCurrentTenantId(),
          type: 'evaluation.dispatch',
          payload: { jobId: job.id, evaluatorId: ev.id },
          dedupeKey: `eval:${job.id}:${ev.id}`,
          maxAttempts: 3,
        });
      } catch (err) {
        // A failed fan-out must not strand a persisted job with quota consumed
        // and only a prefix of dispatches: record it and let the retry route
        // re-dispatch failed assignments.
        dispatchErrors.push(`${ev.id}: ${err instanceof Error ? err.message : String(err)}`);
        const assignment = job.assignments.find((a) => a.evaluatorId === ev.id);
        if (assignment) assignment.status = 'failed';
      }
    }
    if (dispatchErrors.length) {
      job.status = 'queued';
      job.updatedAt = new Date().toISOString();
      state.auditLog.unshift({
        id: `aud-${crypto.randomBytes(4).toString('hex')}`,
        actor: job.createdBy,
        action: 'verification.dispatch_partial',
        resource: job.id,
        tenant: state.organization.name,
        outcome: 'flagged',
        detail: `Dispatch failures: ${dispatchErrors.join('; ').slice(0, 400)}`,
        timestamp: new Date().toISOString(),
      });
      saveState(state);
    }
    broadcastEvent({ type: 'verification.job_created', summary: `Verification job ${job.id} queued`, timestamp: now });
    res.status(201).json({
      job,
      verificationRunsRemaining: state.billing.verificationRunsRemaining,
      evaluators: selected.map(publicEvaluator),
    });
  });

  app.post('/api/v1/verification/jobs/:id/retry', async (req, res) => {
    if (!canManageNetwork(req)) return sendError(res, 403, 'Insufficient role.', 'INSUFFICIENT_ROLE');
    const state = loadState();
    const job = state.verificationJobs.find((j) => j.id === req.params.id);
    if (!job) return sendError(res, 404, 'Verification job not found.', 'NOT_FOUND');
    if (job.status === 'completed' || job.status === 'cancelled') {
      return sendError(res, 409, 'Completed or cancelled verification jobs cannot be retried.', 'CONFLICT');
    }
    const now = new Date().toISOString();
    const retryIds: string[] = [];
    const dispatchedStaleAfterMs = Number(process.env.EVAL_DISPATCHED_RETRY_AFTER_MS || 15 * 60_000);
    const staleCutoff = Date.now() - (Number.isFinite(dispatchedStaleAfterMs) && dispatchedStaleAfterMs > 0 ? dispatchedStaleAfterMs : 15 * 60_000);
    for (const assignment of job.assignments) {
      if (assignment.status === 'failed' || assignment.status === 'pending') {
        assignment.status = 'pending';
        assignment.error = undefined;
        retryIds.push(assignment.evaluatorId);
        continue;
      }
      if (
        assignment.status === 'dispatched' &&
        assignment.dispatchedAt &&
        new Date(assignment.dispatchedAt).getTime() <= staleCutoff
      ) {
        // Stuck dispatched evaluator (accepted then died before submit): retry it
        // so the quorum is not stuck waiting forever.
        assignment.status = 'pending';
        assignment.error = undefined;
        retryIds.push(assignment.evaluatorId);
      }
    }
    if (retryIds.length === 0) return sendError(res, 409, 'No failed, pending or stuck dispatched assignments to retry.', 'NOTHING_TO_RETRY');
    job.status = 'queued';
    job.updatedAt = now;
    saveState(state);
    for (const evaluatorId of retryIds) {
      await enqueueJob({
        tenantId: getCurrentTenantId(),
        type: 'evaluation.dispatch',
        payload: { jobId: job.id, evaluatorId },
        dedupeKey: `eval:${job.id}:${evaluatorId}:retry:${now}`,
        maxAttempts: 3,
      });
    }
    res.json({ job, retried: retryIds.length });
  });

  // Signed evaluator submission callback (public route; authenticated via HMAC)
  app.post('/api/v1/evaluators/submission', async (req: ReqWithRaw, res) => {
    const evaluatorId = req.header('x-meshwork-evaluator-id') || '';
    const timestamp = req.header('x-meshwork-timestamp') || '';
    const signature = req.header('x-meshwork-signature') || '';
    const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
    const schema = z.object({
      jobId: z.string().min(3),
      score: z.number().min(0).max(100),
      passed: z.boolean(),
      evidenceSummary: z.string().trim().min(5).max(1000),
      checksPassed: z.number().int().min(0).max(1000).optional(),
      checksTotal: z.number().int().min(1).max(1000).optional(),
    })
      .superRefine((data, ctx) => {
        if (
          data.checksPassed != null &&
          data.checksTotal != null &&
          data.checksPassed > data.checksTotal
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['checksPassed'],
            message: 'checksPassed cannot exceed checksTotal.',
          });
        }
      });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Invalid evaluation submission.', 'VALIDATION_ERROR');

    // Locate the tenant owning the job and verify the evaluator's signature.
    let tenantId: string | null = null;
    let job: VerificationJob | null = null;
    let evaluator: EvaluatorRecord | null = null;
    for (const entry of listTenantStates()) {
      const foundJob = entry.state.verificationJobs.find((j) => j.id === parsed.data.jobId);
      if (foundJob) {
        tenantId = entry.tenantId;
        job = foundJob;
        evaluator = entry.state.evaluators.find((e) => e.id === evaluatorId) || null;
        break;
      }
    }
    if (!tenantId || !job || !evaluator) return sendError(res, 404, 'Verification job or evaluator not found.', 'NOT_FOUND');
    if (!verifyHmacSignature({ secret: evaluator.authSecret, timestamp, rawBody, signature })) {
      return sendError(res, 401, 'Invalid evaluator signature or timestamp.', 'INVALID_EVALUATOR_SIGNATURE');
    }
    const assignment = job.assignments.find((a) => a.evaluatorId === evaluatorId);
    if (!assignment) return sendError(res, 403, 'Evaluator is not assigned to this verification job.', 'NOT_ASSIGNED');

    await locked(`submission:${tenantId}:${parsed.data.jobId}`, async () => {
      await runWithContext({ tenantId, authType: 'system' }, async () => {
      const state = loadState(tenantId!);
      const liveJob = state.verificationJobs.find((j) => j.id === parsed.data.jobId)!;
      const liveEvaluator = state.evaluators.find((e) => e.id === evaluatorId)!;
      const liveAssignment = liveJob.assignments.find((a) => a.evaluatorId === evaluatorId)!;
      if (liveEvaluator.status !== 'active') {
        res.status(403).json({ error: 'Evaluator is suspended or inactive.', code: 'SUSPENDED_EVALUATOR' });
        return;
      }
      if (liveAssignment.status === 'submitted') {
        res.json({ received: true, duplicate: true, job: liveJob });
        return;
      }
      if (liveJob.status === 'completed' || liveJob.status === 'cancelled' || liveJob.status === 'failed') {
        res.status(409).json({ error: 'Verification job is already closed; late submissions are rejected.', code: 'JOB_TERMINAL' });
        return;
      }
      const now = new Date().toISOString();
      liveAssignment.status = 'submitted';
      liveAssignment.submittedAt = now;
      liveAssignment.score = parsed.data.score;
      liveAssignment.passed = parsed.data.passed;
      liveAssignment.evidenceSummary = parsed.data.evidenceSummary;
      liveAssignment.checksPassed = parsed.data.checksPassed;
      liveAssignment.checksTotal = parsed.data.checksTotal;
      liveEvaluator.completedReviews += 1;
      liveJob.updatedAt = now;
      let result: { completed: boolean; agentUpdated?: boolean } | undefined;
      try {
        result = await finalizeJobIfQuorum(state, liveJob, tenantId!);
      } catch (err) {
        saveState(state, tenantId!);
        throw err;
      }
      saveState(state, tenantId!);
      broadcastEvent({
        type: result?.completed ? 'verification.completed' : 'verification.submission_received',
        summary: result?.completed ? `Verification ${liveJob.id} completed` : `Submission received for ${liveJob.id}`,
        timestamp: now,
      });
      res.json({ received: true, duplicate: false, completed: Boolean(result?.completed), job: liveJob });
      });
    });
  });
}

export function registerEvaluatorHandlers(): void {
  registerJobHandler('evaluation.dispatch', dispatchEvaluationJob);
}
