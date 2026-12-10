/**
 * The decision pipeline (PS §10.2).
 *
 * "Every valid, new money event goes through these steps in this order. The first step that
 * produces a response ends the pipeline, except that steps 5-7 always follow step 4."
 *
 *   1. Money coming in.    Credit; APPROVE / ["NONE"]. No rules.
 *   2. Frozen account.     DECLINE / ["ACCOUNT_FROZEN"].
 *   3. Funds.              DECLINE / ["INSUFFICIENT_FUNDS"].
 *   4. Rule engine.        Evaluate the live ruleset.
 *   5. Hold capacity.      HOLD + no capacity -> APPROVE / ["HOLD_CAPACITY_EXCEEDED"].
 *   6. Freeze.             DECLINE + a matched DECLINE rule with freeze -> FREEZE action.
 *   7. Apply and store.    Apply the money effect, set balance_after.
 */

import {
  CompiledRule,
  CompiledRuleset,
  NightWatchEvent,
  ReasonCode,
  ResponseBody,
} from './types';
import { evaluateCondition } from './evaluator';
import { computeFacts, FeatureContext, HistoryEntry, responseFacts } from './features';
import { MISSING } from './evaluator';
import {
  availableBalance,
  consumeHoldCapacity,
  credit,
  debit,
  freezeAccount,
  hasHoldCapacity,
  holdHourBucket,
  isFrozen,
  Ledger,
  reserve,
} from './ledger';

export interface PipelineContext {
  ledger: Ledger;
  /** The live ruleset (already compiled). */
  ruleset: CompiledRuleset | undefined;
  /** The night's history, in seq order, excluding the current event. */
  history: HistoryEntry[];
  /** `hold_capacity_per_hour` from the session config. */
  holdCapacityPerHour: number;
  /** The current event's ts in epoch ms. */
  nowMs: number;
}

export interface PipelineResult {
  body: ResponseBody;
  /** The money effect to apply to the ledger. */
  effect: MoneyEffect;
  /** Whether this event entered the night's history (all valid, processed events do). */
  entersHistory: true;
}

export type MoneyEffect =
  | { kind: 'none' }
  | { kind: 'credit'; accountId: string; amount: number }
  | { kind: 'debit'; accountId: string; amount: number }
  | { kind: 'hold'; accountId: string; amount: number; internalTarget?: string }
  | { kind: 'internal_credit'; accountId: string; amount: number }
  | { kind: 'internal_hold_credit'; accountId: string; amount: number };

const ACK: ResponseBody = {
  decision: 'ACK',
  reason_codes: ['NONE'],
  matched_rules: [],
  actions: [],
};

/** The response for every non-money event (PS §8.2). */
export function ackResponse(): ResponseBody {
  return { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] };
}

function isMoneyIn(event: NightWatchEvent): boolean {
  return event.type === 'SALARY_CREDIT' || event.type === 'REMITTANCE_IN';
}

function isMoneyOut(event: NightWatchEvent): boolean {
  return (
    event.type === 'TRANSFER' ||
    event.type === 'MFS_CASHOUT' ||
    event.type === 'CARD_TXN' ||
    event.type === 'BILL_PAY'
  );
}

/**
 * Decide a money event.
 *
 * `ctx.ledger` is mutated only by the caller applying `result.effect`, so the pipeline
 * stays a pure function of (event, state).
 */
export function decideMoneyEvent(event: NightWatchEvent, ctx: PipelineContext): PipelineResult {
  const { ledger } = ctx;
  const accountId = event.account_id as string;
  const amount = event.amount as number;

  /* --- Step 1: money coming in --- */
  if (isMoneyIn(event)) {
    credit(ledger, accountId, amount);
    return {
      body: {
        decision: 'APPROVE',
        reason_codes: ['NONE'],
        matched_rules: [],
        actions: [],
        balance_after: availableBalance(ledger, accountId),
        facts: {},
        explanation: `Money in of ${amount} Taka credited to ${accountId}; no rules are applied to money coming in.`,
      },
      effect: { kind: 'credit', accountId, amount },
      entersHistory: true,
    };
  }

  /* --- Step 2: frozen account --- */
  if (isFrozen(ledger, accountId)) {
    return {
      body: {
        decision: 'DECLINE',
        reason_codes: ['ACCOUNT_FROZEN'],
        matched_rules: [],
        actions: [],
        balance_after: availableBalance(ledger, accountId),
        facts: {},
        explanation: `Account ${accountId} is frozen, so the ${amount} Taka payment is declined.`,
      },
      effect: { kind: 'none' },
      entersHistory: true,
    };
  }

  /* --- Step 3: funds --- */
  const before = availableBalance(ledger, accountId);
  if (before < amount) {
    return {
      body: {
        decision: 'DECLINE',
        reason_codes: ['INSUFFICIENT_FUNDS'],
        matched_rules: [],
        actions: [],
        balance_after: before,
        facts: {},
        explanation: `Available balance ${before} Taka is lower than the ${amount} Taka requested.`,
      },
      effect: { kind: 'none' },
      entersHistory: true,
    };
  }

  /* --- Step 4: rule engine --- */
  const featureCtx: FeatureContext = {
    current: event,
    nowMs: ctx.nowMs,
    history: ctx.history,
    availableBalance: before,
    confirmedFraudPayees: ledger.confirmedFraudPayees,
  };

  const ruleset = ctx.ruleset;
  // The rules are evaluated against every fact they read, including the event fields.
  // The response echoes only the features and built-ins (PS §8.2).
  const evaluationFacts = ruleset ? computeFacts(ruleset.reads, featureCtx) : {};
  const facts = responseFacts(evaluationFacts);

  const matched: CompiledRule[] = [];
  let winner: CompiledRule | undefined;

  if (ruleset) {
    for (const rule of ruleset.rules) {
      if (ruleset.enabledById[rule.id] === false) continue;
      const ok = evaluateCondition(rule.when, evaluationFacts);
      if (!ok) continue;
      matched.push(rule);
      if (!winner) winner = rule;
      if (rule.stop) break;
    }
  }

  let decision: 'APPROVE' | 'HOLD' | 'DECLINE';
  let reason: ReasonCode;
  if (winner) {
    decision = winner.then.decision as 'APPROVE' | 'HOLD' | 'DECLINE';
    reason = winner.then.reason;
  } else if (ruleset) {
    const fallback = ruleset.default.decision;
    decision = fallback === 'ACK' ? 'APPROVE' : (fallback as 'APPROVE' | 'HOLD' | 'DECLINE');
    reason = ruleset.default.reason;
  } else {
    decision = 'APPROVE';
    reason = 'NONE';
  }

  const matchedRules = matched.map((r) => r.id);

  /* --- Step 5: hold capacity --- */
  let reasonCodes: ReasonCode[] = [reason];
  let effectiveDecision = decision;
  if (decision === 'HOLD') {
    const hourBucket = holdHourBucket(event);
    if (!hasHoldCapacity(ledger, hourBucket, ctx.holdCapacityPerHour)) {
      effectiveDecision = 'APPROVE';
      reasonCodes = ['HOLD_CAPACITY_EXCEEDED'];
      // matched_rules does not change.
    }
  }

  /* --- Step 6: freeze --- */
  const actions: ResponseBody['actions'] = [];
  const shouldFreeze =
    effectiveDecision === 'DECLINE' && matched.some((r) => r.then.freeze && r.then.decision === 'DECLINE');
  if (shouldFreeze) {
    actions.push({ type: 'FREEZE', account_id: accountId });
    freezeAccount(ledger, accountId);
  }

  /* --- Step 7: apply and store --- */
  let effect: MoneyEffect = { kind: 'none' };
  if (effectiveDecision === 'APPROVE') {
    debit(ledger, accountId, amount);
    effect = { kind: 'debit', accountId, amount };
    if (event.type === 'TRANSFER' && event.rail === 'INTERNAL' && event.counterparty) {
      const target = event.counterparty.account_id;
      credit(ledger, target, amount);
      effect = { kind: 'internal_credit', accountId: target, amount };
    }
  } else if (effectiveDecision === 'HOLD') {
    const internalTarget =
      event.type === 'TRANSFER' && event.rail === 'INTERNAL' && event.counterparty
        ? event.counterparty.account_id
        : undefined;
    reserve(ledger, {
      seq: event.seq,
      accountId,
      amount,
      event,
      internalTarget,
      resolved: false,
    });
    consumeHoldCapacity(ledger, holdHourBucket(event));
    effect = internalTarget
      ? { kind: 'internal_hold_credit', accountId: internalTarget, amount }
      : { kind: 'hold', accountId, amount };
  }

  const balanceAfter = availableBalance(ledger, accountId);

  return {
    body: {
      decision: effectiveDecision,
      reason_codes: reasonCodes,
      matched_rules: matchedRules,
      actions,
      balance_after: balanceAfter,
      facts,
      explanation: buildExplanation(effectiveDecision, reasonCodes, matchedRules, facts),
    },
    effect,
    entersHistory: true,
  };
}

/**
 * Build the explanation.
 *
 * The spec says the explanation is "not scored" (PS §8.2), but Night 0 shows the exact
 * shape the desk uses, so we mirror it:
 *   "HOLD by R-ATO-03 (ACCOUNT_TAKEOVER); facts: f.mins_since_sim_swap=15, ..."
 */
function buildExplanation(
  decision: string,
  reasonCodes: ReasonCode[],
  matchedRules: string[],
  facts: Record<string, unknown>,
): string {
  const factText = Object.entries(facts)
    .map(([name, value]) => `${name}=${value === null ? 'null' : JSON.stringify(value)}`)
    .join(', ');
  const reasonText = reasonCodes.join(', ');

  if (matchedRules.length === 0) {
    return `${decision} with no rule matched (${reasonText}); facts: ${factText}.`;
  }

  return `${decision} by ${matchedRules[0]} (${reasonText}); facts: ${factText}.`;
}

export { ACK, isMoneyIn, isMoneyOut };
export { MISSING };
