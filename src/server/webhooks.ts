/**
 * Outbound developer webhooks.
 *
 * Deliveries are signed with HMAC-SHA256 over `${timestamp}.${rawBody}` using
 * the endpoint's signing secret and delivered through the durable job queue
 * with exponential backoff and dead-letter status.
 */

import crypto from 'crypto';
import type { MarketplaceState, WebhookDeliveryLog, WebhookRecord } from '../domain/types';
import { assertSafeOutboundUrl } from './net';
import { enqueueJob, registerJobHandler, type JobRecord } from './jobs';
import { getCurrentTenantId, loadState, runWithContext, saveState } from './store';

export const WEBHOOK_EVENTS = [
  'proposal.received',
  'contract.awarded',
  'contract.settled',
  'approval.requested',
  'approval.resolved',
  'delegation.created',
  'artifact.submitted',
  'verification.completed',
  'billing.payment_confirmed',
  'billing.subscription.renewed',
  'billing.subscription.cancelled',
  'billing.subscription.payment_failed',
  'dispute.opened',
  'dispute.resolved',
] as const;

export function newWebhookSecret(): string {
  return `whsec_${crypto.randomBytes(24).toString('hex')}`;
}

export function sanitizeWebhookRecord(wh: WebhookRecord): Omit<WebhookRecord, 'signingSecret'> & { hasSigningSecret: boolean } {
  const { signingSecret, ...rest } = wh;
  return { ...rest, hasSigningSecret: Boolean(signingSecret) };
}

export function webhookSecretHint(secret: string): string {
  return `whsec_...${secret.slice(-4)}`;
}

export function signWebhookPayload(secret: string, timestamp: string, rawBody: string): string {
  const digest = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `sha256=${digest}`;
}

function webhookSubscribes(wh: WebhookRecord, eventType: string): boolean {
  if (wh.status !== 'active') return false;
  const top = eventType.split('.')[0];
  return wh.events.some((e) => e === '*' || e === eventType || e === `${top}.*`);
}

/**
 * Enqueue outbound delivery for every active webhook subscribed to eventType.
 * Returns the number of deliveries queued.
 */
export async function enqueueWebhookEvent(
  state: MarketplaceState,
  eventType: string,
  payload: Record<string, unknown>,
  options?: { tenantId?: string; dedupeKey?: string }
): Promise<number> {
  const tenantId = options?.tenantId || getCurrentTenantId();
  const eventId = `evt_${crypto.randomBytes(6).toString('hex')}`;
  let queued = 0;
  for (const wh of state.webhooks) {
    if (!webhookSubscribes(wh, eventType)) continue;
    const deliveryId = `whd-${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const summary =
      typeof payload.summary === 'string'
        ? payload.summary
        : `${eventType} · ${Object.keys(payload).slice(0, 4).join(', ') || 'event payload'}`;
    const log: WebhookDeliveryLog = {
      id: deliveryId,
      webhookId: wh.id,
      url: wh.url,
      eventType,
      statusCode: 0,
      latencyMs: 0,
      payloadSummary: summary.slice(0, 180),
      deliveredAt: now,
      eventId,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: now,
    };
    state.webhookDeliveries.unshift(log);
    if (state.webhookDeliveries.length > 100) state.webhookDeliveries = state.webhookDeliveries.slice(0, 100);
    try {
      const enqueued = await enqueueJob({
        tenantId,
        type: 'webhook.deliver',
        payload: { webhookId: wh.id, deliveryId, eventId, eventType, data: payload },
        dedupeKey: options?.dedupeKey ? `${options.dedupeKey}:${wh.id}` : undefined,
        maxAttempts: 5,
      });
      if (enqueued.duplicate) {
        // Dedupe hit: no new job was inserted, so this log must not sit pending
        // forever waiting for a delivery that will never run.
        log.status = 'duplicate';
        log.error = 'Duplicate delivery already queued for this event.';
        log.deliveredAt = new Date().toISOString();
      } else {
        queued += 1;
      }
    } catch (err) {
      log.status = 'failed';
      log.error = `Unable to queue delivery: ${err instanceof Error ? err.message : 'unknown error'}`;
    }
  }
  return queued;
}

/** Queue a real signed test delivery for a specific webhook endpoint. */
export async function enqueueWebhookTest(
  state: MarketplaceState,
  wh: WebhookRecord,
  eventType: string,
  tenantId?: string
): Promise<WebhookDeliveryLog> {
  const now = new Date().toISOString();
  const eventId = `evt_${crypto.randomBytes(6).toString('hex')}`;
  const deliveryId = `whd-${crypto.randomBytes(4).toString('hex')}`;
  const log: WebhookDeliveryLog = {
    id: deliveryId,
    webhookId: wh.id,
    url: wh.url,
    eventType,
    statusCode: 0,
    latencyMs: 0,
    payloadSummary: `Signed test delivery "${eventType}" queued`,
    deliveredAt: now,
    eventId,
    status: 'pending',
    attempts: 0,
    nextAttemptAt: now,
  };
  state.webhookDeliveries.unshift(log);
  if (state.webhookDeliveries.length > 100) state.webhookDeliveries = state.webhookDeliveries.slice(0, 100);
  await enqueueJob({
    tenantId: tenantId || getCurrentTenantId(),
    type: 'webhook.deliver',
    payload: {
      webhookId: wh.id,
      deliveryId,
      eventId,
      eventType,
      data: { test: true, message: 'MESHWORK signed webhook test delivery', webhookId: wh.id, requestedAt: now },
    },
    maxAttempts: 3,
  });
  return log;
}

export async function deliverWebhookJob(job: JobRecord): Promise<void> {
  const { webhookId, deliveryId, eventId, eventType, data } = job.payload as {
    webhookId?: string;
    deliveryId?: string;
    eventId?: string;
    eventType?: string;
    data?: Record<string, unknown>;
  };
  if (!webhookId || !deliveryId || !eventType) throw new Error('Malformed webhook delivery job payload.');

  await runWithContext({ tenantId: job.tenantId, authType: 'system' }, async () => {
    const state = loadState(job.tenantId);
    const wh = state.webhooks.find((w) => w.id === webhookId);
    const log = state.webhookDeliveries.find((d) => d.id === deliveryId);
    if (!wh || wh.status !== 'active') {
      if (log) {
        log.status = 'dead';
        log.error = 'Webhook endpoint was paused or removed before delivery.';
        log.deliveredAt = new Date().toISOString();
      }
      saveState(state, job.tenantId);
      return;
    }
    if (!wh.signingSecret) throw new Error('Webhook endpoint has no signing secret configured.');

    const timestamp = Math.floor(Date.now() / 1000).toString();
    const body = JSON.stringify({
      id: eventId || deliveryId,
      event: eventType,
      createdAt: new Date().toISOString(),
      data: data || {},
    });
    const signature = signWebhookPayload(wh.signingSecret, timestamp, body);
    const startedAt = Date.now();
    try {
      const url = await assertSafeOutboundUrl(wh.url);
      const response = await fetch(url.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'MESHWORK-Webhooks/1.0',
          'X-Meshwork-Event': eventType,
          'X-Meshwork-Delivery': deliveryId,
          'X-Meshwork-Timestamp': timestamp,
          'X-Meshwork-Signature': signature,
        },
        body,
        signal: AbortSignal.timeout(Number(process.env.WEBHOOK_TIMEOUT_MS || 10_000)),
        redirect: 'manual',
      });
      const latencyMs = Date.now() - startedAt;
      const responseText = (await response.text().catch(() => '')).slice(0, 300);
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`Endpoint responded with HTTP ${response.status}.`);
      }
      wh.lastDeliveryStatus = response.status;
      if (log) {
        log.status = 'delivered';
        log.statusCode = response.status;
        log.latencyMs = latencyMs;
        log.attempts = job.attempts;
        log.deliveredAt = new Date().toISOString();
        log.error = undefined;
        log.nextAttemptAt = undefined;
        log.responseBody = responseText;
      }
      state.auditLog.unshift({
        id: `aud-${crypto.randomBytes(4).toString('hex')}`,
        actor: 'Webhook Worker',
        action: 'webhook.delivered',
        resource: deliveryId,
        tenant: state.organization.name,
        outcome: 'allowed',
        detail: `${eventType} delivered to ${wh.url} (HTTP ${response.status}, ${latencyMs}ms, attempt ${job.attempts}).`,
        timestamp: new Date().toISOString(),
      });
      saveState(state, job.tenantId);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Delivery failed';
      const dead = job.attempts >= job.maxAttempts;
      if (log) {
        log.status = dead ? 'dead' : 'failed';
        log.attempts = job.attempts;
        log.latencyMs = Date.now() - startedAt;
        log.error = message;
        log.nextAttemptAt = dead ? undefined : new Date(Date.now() + 1000).toISOString();
        log.deliveredAt = new Date().toISOString();
      }
      wh.lastDeliveryStatus = 0;
      state.auditLog.unshift({
        id: `aud-${crypto.randomBytes(4).toString('hex')}`,
        actor: 'Webhook Worker',
        action: dead ? 'webhook.dead_lettered' : 'webhook.delivery_failed',
        resource: deliveryId,
        tenant: state.organization.name,
        outcome: 'flagged',
        detail: `${eventType} to ${wh.url} failed on attempt ${job.attempts}/${job.maxAttempts}: ${message}`,
        timestamp: new Date().toISOString(),
      });
      saveState(state, job.tenantId);
      throw err;
    }
  });
}

export function registerWebhookHandlers(): void {
  registerJobHandler('webhook.deliver', deliverWebhookJob);
}
