/**
 * Adversarial scenario tests for money, holds and analyst verdicts (PS §10.1–10.5).
 *
 * The expectations follow the implemented semantics:
 *  - `balance_after` is the *available* balance, so a HOLD reserves the amount.
 *  - A LOGIN or SIM_SWAP event is not a money event: it answers ACK and only feeds
 *    the history that later money events read.
 *  - A count feature keyed on `customer.id` counts failed LOGINs; the current event
 *    never counts unless the table marks it (RL §2).
 */

import { describe, expect, it } from 'vitest';
import { SessionManager } from '../src/sequencer';
import type { HttpReply, Ruleset } from '../src/types';
import {
  ACCOUNT,
  OTHER_ACCOUNT,
  atMinute,
  declineTransfersRuleset,
  login,
  sessionStart,
  simSwap,
  transfer,
  verdict,
} from './fixtures';

async function openNight(options: Parameters<typeof sessionStart>[0] = {}) {
  const manager = new SessionManager();
  const start = sessionStart(options);
  const reply = await manager.submit(start);
  expect(reply.status).toBe(200);
  return { manager, sessionId: start.session_id };
}

const body = (reply: HttpReply) => reply.body as Record<string, unknown>;
const decisionOf = (reply: HttpReply) => body(reply).decision as string;
const balanceOf = (reply: HttpReply) => body(reply).balance_after as number;
const codesOf = (reply: HttpReply) => body(reply).reason_codes as string[];
const factsOf = (reply: HttpReply) => body(reply).facts as Record<string, unknown>;

/** A ruleset with one rule that holds every transfer above a threshold. */
function amountRuleset(threshold: number, id = 'R-AMOUNT'): Ruleset {
  return {
    version: 'R-AMOUNT',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: [
      {
        id,
        priority: 10,
        enabled: true,
        text: `If the amount is ${threshold} or more, then hold it for the analysts as an account takeover, and keep checking the rest.`,
      },
    ],
  };
}

/** A ruleset with one rule that holds on a failed-login count. */
function failedLoginRuleset(count: number, windowMinutes: number, id = 'R-LOGINS'): Ruleset {
  return {
    version: 'R-LOGINS',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: [
      {
        id,
        priority: 10,
        enabled: true,
        text: `If the customer has failed to log in ${count} or more times in the ${windowMinutes} minutes before this event, then hold it for the analysts as an account takeover, and keep checking the rest.`,
      },
    ],
  };
}

/** A ruleset with one rule that declines when the payee is a confirmed fraudster. */
const FRAUD_PAYEE_RULESET: Ruleset = {
  version: 'R-FRAUD',
  default: { decision: 'APPROVE', reason: 'NONE' },
  rules: [
    {
      id: 'R-FRAUD',
      priority: 10,
      enabled: true,
      text: 'If the payee is a confirmed fraudster, then decline it as an account takeover, and keep checking the rest.',
    },
  ],
};

describe('money and the ledger', () => {
  it('debits an approved money-out event', async () => {
    const { manager } = await openNight();
    const reply = await manager.submit(transfer({ seq: 2, amount: 25000 }));

    expect(decisionOf(reply)).toBe('APPROVE');
    expect(balanceOf(reply)).toBe(75000);
  });

  it('changes nothing on a declined money-out event', async () => {
    const { manager } = await openNight({ rules: declineTransfersRuleset() });
    const reply = await manager.submit(transfer({ seq: 2, amount: 25000 }));

    expect(decisionOf(reply)).toBe('DECLINE');
    expect(balanceOf(reply)).toBe(100000);
  });

  it('reserves the amount on a hold without debiting it', async () => {
    const { manager } = await openNight({ rules: amountRuleset(10000) });
    const reply = await manager.submit(transfer({ seq: 2, amount: 25000 }));

    expect(decisionOf(reply)).toBe('HOLD');
    // The balance is untouched, but the amount is reserved.
    expect(balanceOf(reply)).toBe(75000);
  });

  it('credits a money-in event', async () => {
    const { manager } = await openNight();
    const reply = await manager.submit({
      session_id: 'S-TEST',
      seq: 2,
      type: 'SALARY_CREDIT',
      ts: atMinute(1),
      received_at: atMinute(1),
      customer: {
        id: 'CUST-1',
        segment: 'SALARIED',
        age_band: '26-35',
        account_age_days: 400,
        last_active_days: 1,
        avg_monthly_out: 50000,
        home_geo: 'Dhaka',
      },
      account_id: ACCOUNT,
      amount: 5000,
      source: 'EMPLOYER',
    });

    expect(decisionOf(reply)).toBe('APPROVE');
    expect(balanceOf(reply)).toBe(105000);
  });

  it('credits money into a frozen account', async () => {
    const { manager } = await openNight({ rules: declineTransfersRuleset() });

    // The transfer freezes the account.
    const declined = await manager.submit(transfer({ seq: 2, amount: 1000 }));
    expect(decisionOf(declined)).toBe('DECLINE');
    expect(body(declined).actions).toEqual([{ type: 'FREEZE', account_id: ACCOUNT }]);

    const credited = await manager.submit({
      session_id: 'S-TEST',
      seq: 3,
      type: 'REMITTANCE_IN',
      ts: atMinute(1),
      received_at: atMinute(1),
      customer: {
        id: 'CUST-1',
        segment: 'SALARIED',
        age_band: '26-35',
        account_age_days: 400,
        last_active_days: 1,
        avg_monthly_out: 50000,
        home_geo: 'Dhaka',
      },
      account_id: ACCOUNT,
      amount: 7000,
      source_country: 'SAU',
    });

    expect(decisionOf(credited)).toBe('APPROVE');
    expect(balanceOf(credited)).toBe(107000);
  });

  it('declines money-out from a frozen account', async () => {
    const { manager } = await openNight({ rules: declineTransfersRuleset() });
    await manager.submit(transfer({ seq: 2, amount: 1000 }));

    const second = await manager.submit(transfer({ seq: 3, amount: 500 }));
    expect(decisionOf(second)).toBe('DECLINE');
    expect(codesOf(second)).toContain('ACCOUNT_FROZEN');
  });

  it('declines when the funds are insufficient, counting open holds', async () => {
    const { manager } = await openNight({
      rules: amountRuleset(10000),
      accounts: [{ account_id: ACCOUNT, customer_id: 'CUST-1', balance: 30000 }],
    });

    // 25000 is held, so 5000 is still spendable.
    const held = await manager.submit(transfer({ seq: 2, amount: 25000 }));
    expect(decisionOf(held)).toBe('HOLD');
    expect(balanceOf(held)).toBe(5000);

    // Only 5000 is left, so 10000 cannot be spent.
    const second = await manager.submit(transfer({ seq: 3, amount: 10000 }));
    expect(decisionOf(second)).toBe('DECLINE');
    expect(codesOf(second)).toContain('INSUFFICIENT_FUNDS');
  });

  it('credits an approved INTERNAL transfer to the receiving account', async () => {
    const { manager } = await openNight();
    const reply = await manager.submit(
      transfer({ seq: 2, amount: 3000, rail: 'INTERNAL', counterpartyAccountId: OTHER_ACCOUNT }),
    );

    expect(decisionOf(reply)).toBe('APPROVE');
    expect(balanceOf(reply)).toBe(97000);

    // The receiving account was credited immediately.
    const next = await manager.submit(
      transfer({ seq: 3, amount: 100, accountId: OTHER_ACCOUNT, counterpartyAccountId: ACCOUNT }),
    );
    expect(balanceOf(next)).toBe(102900);
  });

  it('rejects an INTERNAL transfer to an account outside the night', async () => {
    const { manager } = await openNight();
    const reply = await manager.submit(
      transfer({ seq: 2, amount: 3000, rail: 'INTERNAL', counterpartyAccountId: 'ACC-STRANGER' }),
    );

    expect(reply.status).toBe(400);
    expect(body(reply).error).toBe('UNKNOWN_ACCOUNT');
  });
});

describe('hold capacity', () => {
  it('converts a HOLD to APPROVE when the hour\'s capacity is exhausted', async () => {
    const { manager } = await openNight({
      rules: amountRuleset(100),
      holdCapacityPerHour: 1,
    });

    const first = await manager.submit(transfer({ seq: 2, amount: 1000 }));
    expect(decisionOf(first)).toBe('HOLD');

    const second = await manager.submit(transfer({ seq: 3, amount: 2000 }));
    expect(decisionOf(second)).toBe('APPROVE');
    expect(codesOf(second)).toEqual(['HOLD_CAPACITY_EXCEEDED']);
  });

  it('keeps the matched rules when a HOLD becomes an APPROVE', async () => {
    const { manager } = await openNight({
      rules: amountRuleset(100),
      holdCapacityPerHour: 1,
    });

    await manager.submit(transfer({ seq: 2, amount: 1000 }));
    const second = await manager.submit(transfer({ seq: 3, amount: 2000 }));

    expect(body(second).matched_rules).toEqual(['R-AMOUNT']);
  });

  it('debits the amount when a HOLD is converted to an APPROVE', async () => {
    const { manager } = await openNight({
      rules: amountRuleset(100),
      holdCapacityPerHour: 1,
    });

    await manager.submit(transfer({ seq: 2, amount: 1000 }));
    const second = await manager.submit(transfer({ seq: 3, amount: 2000 }));

    // The converted hold becomes a real debit.
    expect(balanceOf(second)).toBe(97000);
  });

  it('gives a fresh hour its own capacity', async () => {
    const { manager } = await openNight({
      rules: amountRuleset(100),
      holdCapacityPerHour: 1,
    });

    // 23:00 Dhaka.
    const first = await manager.submit(transfer({ seq: 2, amount: 1000, ts: atMinute(0) }));
    expect(decisionOf(first)).toBe('HOLD');

    // 00:30 Dhaka is the next hour.
    const later = await manager.submit(transfer({ seq: 3, amount: 1000, ts: atMinute(90) }));
    expect(decisionOf(later)).toBe('HOLD');
    expect(codesOf(later)).not.toContain('HOLD_CAPACITY_EXCEEDED');
  });

  it('uses the same capacity inside one Dhaka hour', async () => {
    const { manager } = await openNight({
      rules: amountRuleset(100),
      holdCapacityPerHour: 1,
    });

    // 23:10 and 23:50 are the same hour bucket.
    await manager.submit(transfer({ seq: 2, amount: 1000, ts: atMinute(10) }));
    const later = await manager.submit(transfer({ seq: 3, amount: 1000, ts: atMinute(50) }));

    expect(decisionOf(later)).toBe('APPROVE');
    expect(codesOf(later)).toEqual(['HOLD_CAPACITY_EXCEEDED']);
  });
});

describe('analyst verdicts', () => {
  it('captures a hold on a LEGIT verdict', async () => {
    const { manager } = await openNight({ rules: amountRuleset(10000) });
    await manager.submit(transfer({ seq: 2, amount: 25000 }));

    const reply = await manager.submit(
      verdict({ seq: 3, ts: atMinute(5), refSeq: 2, verdict: 'LEGIT' }),
    );
    expect(reply.status).toBe(200);

    // The hold became a final debit.
    const after = await manager.submit(transfer({ seq: 4, amount: 100, ts: atMinute(6) }));
    expect(balanceOf(after)).toBe(74900);
  });

  it('releases a hold on a FRAUD verdict', async () => {
    const { manager } = await openNight({ rules: amountRuleset(10000) });
    await manager.submit(transfer({ seq: 2, amount: 25000 }));

    await manager.submit(verdict({ seq: 3, ts: atMinute(5), refSeq: 2, verdict: 'FRAUD' }));

    // The hold was released, so the full balance is spendable again.
    const after = await manager.submit(transfer({ seq: 4, amount: 100, ts: atMinute(6) }));
    expect(balanceOf(after)).toBe(99900);
  });

  it('credits the receiving account of a held INTERNAL transfer on a LEGIT verdict', async () => {
    const { manager } = await openNight({ rules: amountRuleset(100) });
    await manager.submit(
      transfer({ seq: 2, amount: 3000, rail: 'INTERNAL', counterpartyAccountId: OTHER_ACCOUNT }),
    );

    await manager.submit(verdict({ seq: 3, ts: atMinute(5), refSeq: 2, verdict: 'LEGIT' }));

    const next = await manager.submit(
      transfer({ seq: 4, amount: 100, accountId: OTHER_ACCOUNT, counterpartyAccountId: ACCOUNT }),
    );
    expect(balanceOf(next)).toBe(102900);
  });

  it('does not credit the receiving account of a held INTERNAL transfer on a FRAUD verdict', async () => {
    const { manager } = await openNight({ rules: amountRuleset(100) });
    await manager.submit(
      transfer({ seq: 2, amount: 3000, rail: 'INTERNAL', counterpartyAccountId: OTHER_ACCOUNT }),
    );

    await manager.submit(verdict({ seq: 3, ts: atMinute(5), refSeq: 2, verdict: 'FRAUD' }));

    const next = await manager.submit(
      transfer({ seq: 4, amount: 100, accountId: OTHER_ACCOUNT, counterpartyAccountId: ACCOUNT }),
    );
    expect(balanceOf(next)).toBe(99900);
  });

  it('marks the payee as a fraudster after a FRAUD verdict', async () => {
    const { manager } = await openNight({ rules: FRAUD_PAYEE_RULESET });

    await manager.submit(transfer({ seq: 2, amount: 1000, counterpartyAccountId: 'CP-BAD' }));
    await manager.submit(verdict({ seq: 3, ts: atMinute(5), refSeq: 2, verdict: 'FRAUD' }));

    // Every later transfer to that payee is declined.
    const later = await manager.submit(
      transfer({ seq: 4, amount: 1000, ts: atMinute(6), counterpartyAccountId: 'CP-BAD' }),
    );
    expect(decisionOf(later)).toBe('DECLINE');
    expect(body(later).matched_rules).toEqual(['R-FRAUD']);
    expect(factsOf(later)['counterparty.confirmed_fraud']).toBe(true);
  });

  it('leaves other payees alone after a FRAUD verdict', async () => {
    const { manager } = await openNight({ rules: FRAUD_PAYEE_RULESET });

    await manager.submit(transfer({ seq: 2, amount: 1000, counterpartyAccountId: 'CP-BAD' }));
    await manager.submit(verdict({ seq: 3, ts: atMinute(5), refSeq: 2, verdict: 'FRAUD' }));

    const later = await manager.submit(
      transfer({ seq: 4, amount: 1000, ts: atMinute(6), counterpartyAccountId: 'CP-GOOD' }),
    );
    expect(decisionOf(later)).toBe('APPROVE');
  });

  it('has no money effect on a verdict for an event that was not held', async () => {
    const { manager } = await openNight();
    await manager.submit(transfer({ seq: 2, amount: 25000 }));

    const reply = await manager.submit(
      verdict({ seq: 3, ts: atMinute(5), refSeq: 2, verdict: 'FRAUD' }),
    );
    expect(reply.status).toBe(200);

    // The transfer was approved, so the verdict changes nothing.
    const after = await manager.submit(transfer({ seq: 4, amount: 100, ts: atMinute(6) }));
    expect(balanceOf(after)).toBe(74900);
  });

  it('has no money effect on a verdict for an unknown event', async () => {
    const { manager } = await openNight();
    const reply = await manager.submit(
      verdict({ seq: 2, ts: atMinute(5), refSeq: 99, verdict: 'FRAUD' }),
    );
    expect(reply.status).toBe(200);

    const after = await manager.submit(transfer({ seq: 3, amount: 100, ts: atMinute(6) }));
    expect(balanceOf(after)).toBe(99900);
  });

  it('ignores a second verdict on the same hold', async () => {
    const { manager } = await openNight({ rules: amountRuleset(10000) });
    await manager.submit(transfer({ seq: 2, amount: 25000 }));

    await manager.submit(verdict({ seq: 3, ts: atMinute(5), refSeq: 2, verdict: 'LEGIT' }));
    await manager.submit(verdict({ seq: 4, ts: atMinute(6), refSeq: 2, verdict: 'FRAUD' }));

    // The hold was captured once; the second verdict does not release it.
    const after = await manager.submit(transfer({ seq: 5, amount: 100, ts: atMinute(7) }));
    expect(balanceOf(after)).toBe(74900);
  });
});

describe('feature windows', () => {
  it('counts a failed login exactly at the window boundary', async () => {
    const { manager } = await openNight({ rules: failedLoginRuleset(1, 45) });

    // Exactly 45 minutes earlier: inside the window [t - 45, t].
    await manager.submit(login({ seq: 2, ts: atMinute(0), success: false }));
    const inside = await manager.submit(transfer({ seq: 3, amount: 100, ts: atMinute(45) }));

    expect(decisionOf(inside)).toBe('HOLD');
    expect(factsOf(inside)['f.failed_logins_45m']).toBe(1);
  });

  it('excludes a failed login just outside the window', async () => {
    const { manager } = await openNight({ rules: failedLoginRuleset(1, 45) });

    // 46 minutes earlier: outside the window.
    await manager.submit(login({ seq: 2, ts: atMinute(0), success: false }));
    const outside = await manager.submit(transfer({ seq: 3, amount: 100, ts: atMinute(46) }));

    expect(decisionOf(outside)).toBe('APPROVE');
    expect(factsOf(outside)['f.failed_logins_45m']).toBe(0);
  });

  it('does not count a successful login', async () => {
    const { manager } = await openNight({ rules: failedLoginRuleset(1, 45) });

    await manager.submit(login({ seq: 2, ts: atMinute(0), success: true }));
    const reply = await manager.submit(transfer({ seq: 3, amount: 100, ts: atMinute(10) }));

    expect(factsOf(reply)['f.failed_logins_45m']).toBe(0);
  });

  it('reports a missing feature as null, not as zero', async () => {
    const { manager } = await openNight({
      rules: {
        version: 'R-SIM',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-SIM',
            priority: 10,
            enabled: true,
            text: "If the customer's latest sim swap was 60 minutes ago or less, then decline it as an account takeover, and keep checking the rest.",
          },
        ],
      },
    });

    const reply = await manager.submit(transfer({ seq: 2, amount: 1000 }));
    const facts = factsOf(reply);

    expect('f.mins_since_sim_swap' in facts).toBe(true);
    expect(facts['f.mins_since_sim_swap']).toBeNull();
  });

  it('computes minutes since the last SIM swap, rounded down', async () => {
    const { manager } = await openNight({
      rules: {
        version: 'R-SIM',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-SIM',
            priority: 10,
            enabled: true,
            text: "If the customer's latest sim swap was 60 minutes ago or less, then decline it as an account takeover, and keep checking the rest.",
          },
        ],
      },
    });

    await manager.submit(simSwap({ seq: 2, ts: atMinute(0) }));
    const reply = await manager.submit(transfer({ seq: 3, amount: 1000, ts: atMinute(15) }));

    expect(factsOf(reply)['f.mins_since_sim_swap']).toBe(15);
  });

  it('excludes the current event from an outgoing-payment count', async () => {
    const { manager } = await openNight({
      rules: {
        version: 'R-OUT',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-OUT',
            priority: 10,
            enabled: true,
            text: 'If the number of outgoing payments in the 10 minutes before this one is 1 or more, then hold it for the analysts as an account takeover, and keep checking the rest.',
          },
        ],
      },
    });

    // No earlier payment, so the count is zero even though this one is a payment.
    const reply = await manager.submit(transfer({ seq: 2, amount: 1000, ts: atMinute(5) }));

    expect(factsOf(reply)['f.out_count_10m']).toBe(0);
    expect(decisionOf(reply)).toBe('APPROVE');
  });

  it('counts an earlier outgoing payment inside the window', async () => {
    const { manager } = await openNight({
      rules: {
        version: 'R-OUT',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-OUT',
            priority: 10,
            enabled: true,
            text: 'If the number of outgoing payments in the 10 minutes before this one is 1 or more, then hold it for the analysts as an account takeover, and keep checking the rest.',
          },
        ],
      },
    });

    await manager.submit(transfer({ seq: 2, amount: 1000, ts: atMinute(5) }));
    const reply = await manager.submit(transfer({ seq: 3, amount: 1000, ts: atMinute(10) }));

    expect(factsOf(reply)['f.out_count_10m']).toBe(1);
    expect(decisionOf(reply)).toBe('HOLD');
  });

  it('computes the percentage of the average monthly outgoing amount', async () => {
    const { manager } = await openNight({
      rules: {
        version: 'R-SUM',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-SUM',
            priority: 10,
            enabled: true,
            text: 'If the amount as a percentage of the average monthly outgoing amount of the customer is 10 or more, then hold it for the analysts as an account takeover, and keep checking the rest.',
          },
        ],
      },
    });

    // 25000 against an average of 50000 is 50 percent.
    const reply = await manager.submit(transfer({ seq: 2, amount: 25000, ts: atMinute(5) }));

    expect(factsOf(reply)['txn.amount_pct_of_monthly_avg']).toBe(50);
    expect(decisionOf(reply)).toBe('HOLD');
  });
});
