import crypto from 'crypto';
import type { MarketplaceState } from '../domain/types';
import { billingEmail, dispatchEmail, recipientsFor } from './email';

/**
 * Evaluate configured spend alert thresholds whenever committed spend increases.
 * Fires once per threshold crossing (from below threshold to at/above threshold).
 */
export async function evaluateSpendAlerts(
  state: MarketplaceState,
  previousSpentUsd: number,
  newSpentUsd: number
): Promise<number> {
  const budget = state.organization.monthlyBudgetUsd;
  if (!Number.isFinite(budget) || budget <= 0) return 0;
  const prevPct = (previousSpentUsd / budget) * 100;
  const nextPct = (newSpentUsd / budget) * 100;
  let fired = 0;

  for (const alert of state.spendAlerts) {
    if (!alert.enabled) continue;
    if (!(prevPct < alert.thresholdPercent && nextPct >= alert.thresholdPercent)) continue;
    const now = new Date().toISOString();
    alert.lastTriggeredAt = now;
    fired += 1;

    state.notifications.unshift({
      id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
      title: `Budget alert: ${alert.label}`,
      body: `Monthly spend reached ${nextPct.toFixed(1)}% of budget ($${newSpentUsd.toLocaleString()} / $${budget.toLocaleString()}).`,
      category: 'payment',
      targetRoute: '/organization',
      read: false,
      timestamp: now,
    });
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: 'Budget Monitor',
      action: 'spend_alert.triggered',
      resource: alert.id,
      tenant: state.organization.name,
      outcome: 'flagged',
      detail: `${alert.label} crossed ${alert.thresholdPercent}% (spend $${newSpentUsd.toLocaleString()} of $${budget.toLocaleString()}).`,
      timestamp: now,
    });
    if (alert.channel === 'email') {
      await dispatchEmail(state, {
        eventType: 'spend_alert.triggered',
        to: Array.from(new Set([billingEmail(state), ...recipientsFor(state, 'billing')])),
        resourceId: alert.id,
        idempotencyKey: `spend-alert:${alert.id}:${now.slice(0, 10)}:${alert.thresholdPercent}`,
        data: {
          label: alert.label,
          thresholdPercent: alert.thresholdPercent,
          utilizationPercent: nextPct.toFixed(1),
          monthlyBudgetUsd: budget.toLocaleString(),
          spentThisMonthUsd: newSpentUsd.toLocaleString(),
        },
      });
    }
  }
  return fired;
}
