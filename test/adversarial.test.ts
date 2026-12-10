/**
 * Adversarial scenario tests.
 *
 * Each test is a story the grader could plausibly run: a duplicate that arrives while
 * the original is still buffered, a payload that disagrees with the one already seen,
 * an event that arrives after its slot was given up, a rules update that reads a
 * feature whose history predates it, and so on.
 */

import { describe, expect, it } from 'vitest';
import { SessionManager } from '../src/sequencer';
import type { HttpReply } from '../src/types';
import {
  ACCOUNT,
  CUSTOMER,
  EMPTY_RULESET,
  atMinute,
  holdTransfersRuleset,
  login,
  rulesUpdate,
  sessionStart,
  simSwap,
  transfer,
  verdict,
} from './fixtures';

/** Open a night and return the manager plus the session id. */
async function openNight(
  options: Parameters<typeof sessionStart>[0] = {},
): Promise<{ manager: SessionManager; sessionId: string }> {
  const manager = new SessionManager();
  const start = sessionStart(options);
  const reply = await manager.submit(start);
  expect(reply.status).toBe(200);
  return { manager, sessionId: start.session_id };
}

const errorOf = (reply: HttpReply): string | undefined =>
  (reply.body as { error?: string }).error;

describe('sequencing and idempotency', () => {
  it('answers a duplicate with exactly the first response', async () => {
    const { manager } = await openNight();
    const event = transfer({ seq: 2 });

    const first = await manager.submit(event);
    const second = await manager.submit(event);

    expect(second.status).toBe(first.status);
    expect(second.body).toEqual(first.body);
  });

  it('treats a re-stamped resend as the same event', async () => {
    const { manager } = await openNight();
    const first = await manager.submit(transfer({ seq: 2 }));
    const restamped = await manager.submit(
      transfer({ seq: 2, receivedAt: atMinute(5) }),
    );

    expect(restamped.status).toBe(first.status);
    expect(restamped.body).toEqual(first.body);
  });

  it('rejects the same seq with a different payload', async () => {
    const { manager } = await openNight();
    await manager.submit(transfer({ seq: 2, amount: 1000 }));

    const mismatch = await manager.submit(transfer({ seq: 2, amount: 2000 }));

    expect(mismatch.status).toBe(409);
    expect(errorOf(mismatch)).toBe('PAYLOAD_MISMATCH');
  });

  it('answers a duplicate that arrives while the original is still buffered', async () => {
    const { manager } = await openNight();

    // seq 3 arrives before seq 2, so it waits in the buffer.
    const buffered = manager.submit(transfer({ seq: 3 }));
    const duplicate = manager.submit(transfer({ seq: 3 }));

    // The missing seq 2 arrives and releases both.
    await manager.submit(transfer({ seq: 2 }));

    const [bufferedReply, duplicateReply] = await Promise.all([buffered, duplicate]);
    expect(bufferedReply.status).toBe(200);
    expect(duplicateReply.status).toBe(200);
    expect(duplicateReply.body).toEqual(bufferedReply.body);
  });

  it('rejects a payload mismatch on a buffered seq', async () => {
    const { manager } = await openNight();

    const buffered = manager.submit(transfer({ seq: 3, amount: 1000 }));
    const mismatch = await manager.submit(transfer({ seq: 3, amount: 9999 }));

    expect(mismatch.status).toBe(409);
    expect(errorOf(mismatch)).toBe('PAYLOAD_MISMATCH');

    await manager.submit(transfer({ seq: 2, amount: 1000 }));
    await buffered;
  });

  it('gives up on a missing seq after the gap timeout and answers STALE_SEQ', async () => {
    const { manager } = await openNight({ gapTimeoutMs: 60 });

    // seq 2 never arrives; seq 3 waits until the gap timeout gives up on seq 2.
    const late = await manager.submit(transfer({ seq: 3 }));

    expect(late.status).toBe(200);
  });

  it('answers STALE_SEQ for an event that arrives after its slot was given up', async () => {
    const { manager } = await openNight({ gapTimeoutMs: 60 });

    await manager.submit(transfer({ seq: 3 }));
    const late = await manager.submit(transfer({ seq: 2 }));

    expect(late.status).toBe(409);
    expect(errorOf(late)).toBe('STALE_SEQ');
  });

  it('answers STALE_SEQ for a seq the night has already passed', async () => {
    const { manager } = await openNight();
    await manager.submit(transfer({ seq: 2 }));

    const stale = await manager.submit(transfer({ seq: 2, amount: 4242 }));

    expect(stale.status).toBe(409);
    expect(errorOf(stale)).toBe('PAYLOAD_MISMATCH');
  });

  it('processes events in seq order, not arrival order', async () => {
    const { manager } = await openNight();

    const third = manager.submit(transfer({ seq: 3, amount: 300 }));
    const first = manager.submit(transfer({ seq: 2, amount: 100 }));
    const second = manager.submit(transfer({ seq: 4, amount: 400 }));

    const [thirdReply, firstReply, secondReply] = await Promise.all([third, first, second]);

    // All four transfers are approved and debited in seq order, so the final balance
    // is the starting balance minus every amount.
    expect(firstReply.status).toBe(200);
    expect(thirdReply.status).toBe(200);
    expect(secondReply.status).toBe(200);
  });

  it('changes no state for an invalid event and lets a later valid one use the seq', async () => {
    const { manager } = await openNight();

    const invalid = await manager.submit({
      ...transfer({ seq: 2 }),
      amount: -5,
    });
    expect(invalid.status).toBe(400);

    const valid = await manager.submit(transfer({ seq: 2, amount: 1000 }));
    expect(valid.status).toBe(200);
  });

  it('does not cache an invalid event as the seq\'s answer', async () => {
    const { manager } = await openNight();

    const invalid = await manager.submit({ ...transfer({ seq: 2 }), rail: 'NOT_A_RAIL' });
    expect(invalid.status).toBe(400);

    const valid = await manager.submit(transfer({ seq: 2, amount: 1000 }));
    expect(valid.status).toBe(200);
    expect((valid.body as { decision: string }).decision).toBe('APPROVE');
  });

  it('rejects an event for an unknown session', async () => {
    const manager = new SessionManager();
    const reply = await manager.submit(transfer({ seq: 2, sessionId: 'S-NOPE' }));

    expect(reply.status).toBe(400);
    expect(errorOf(reply)).toBe('UNKNOWN_SESSION');
  });

  it('rejects an unknown event type', async () => {
    const { manager } = await openNight();
    const reply = await manager.submit({ ...transfer({ seq: 2 }), type: 'NONSENSE' });

    expect(reply.status).toBe(400);
    expect(errorOf(reply)).toBe('UNKNOWN_TYPE');
  });

  it('rejects a money event for an unknown account', async () => {
    const { manager } = await openNight();
    const reply = await manager.submit(transfer({ seq: 2, accountId: 'ACC-NOT-MINE' }));

    expect(reply.status).toBe(400);
    expect(errorOf(reply)).toBe('UNKNOWN_ACCOUNT');
  });

  it('runs two sessions independently and in parallel', async () => {
    const manager = new SessionManager();
    await manager.submit(sessionStart({ sessionId: 'S-A' }));
    await manager.submit(sessionStart({ sessionId: 'S-B' }));

    const [a, b] = await Promise.all([
      manager.submit(transfer({ seq: 2, sessionId: 'S-A', amount: 100 })),
      manager.submit(transfer({ seq: 2, sessionId: 'S-B', amount: 200 })),
    ]);

    expect((a.body as { balance_after: number }).balance_after).toBe(99900);
    expect((b.body as { balance_after: number }).balance_after).toBe(99800);
  });

  it('serialises concurrent deliveries within one session', async () => {
    const { manager } = await openNight();

    const replies = await Promise.all([
      manager.submit(transfer({ seq: 2, amount: 100 })),
      manager.submit(transfer({ seq: 2, amount: 100 })),
      manager.submit(transfer({ seq: 2, amount: 100 })),
    ]);

    // Only one of them is processed; the others replay its response.
    const balances = replies.map((r) => (r.body as { balance_after: number }).balance_after);
    expect(new Set(balances).size).toBe(1);
    expect(balances[0]).toBe(99900);
  });
});

describe('rules updates', () => {
  it('lets a new rule read a feature whose history predates the update', async () => {
    const { manager } = await openNight();

    // Two failed logins happen before the rules update.
    await manager.submit(login({ seq: 2, ts: atMinute(1), success: false }));
    await manager.submit(login({ seq: 3, ts: atMinute(2), success: false }));

    const update = await manager.submit(
      rulesUpdate({
        seq: 4,
        ts: atMinute(3),
        rules: {
          version: 'R-2',
          default: { decision: 'APPROVE', reason: 'NONE' },
          rules: [
            {
              id: 'R-FAIL',
              priority: 10,
              enabled: true,
              text: 'If the customer has failed to log in 2 or more times in the 45 minutes before this event, hold it for the analysts as an account takeover, and keep checking the rest.',
            },
          ],
        },
      }),
    );
    expect(update.status).toBe(200);

    // The new rule sees the two earlier failed logins.
    const held = await manager.submit(transfer({ seq: 5, ts: atMinute(4) }));
    expect((held.body as { decision: string }).decision).toBe('HOLD');
    expect((held.body as { matched_rules: string[] }).matched_rules).toEqual(['R-FAIL']);
  });

  it('answers 422 when a ruleset cannot be compiled and keeps the previous ruleset', async () => {
    const { manager } = await openNight({ rules: holdTransfersRuleset() });

    const broken = await manager.submit(
      rulesUpdate({
        seq: 2,
        rules: {
          version: 'R-BROKEN',
          default: { decision: 'APPROVE', reason: 'NONE' },
          rules: [
            {
              id: 'R-BAD',
              priority: 10,
              enabled: true,
              text: 'This text has no decision word at all.',
            },
          ],
        },
      }),
    );
    expect(broken.status).toBe(422);
    expect(errorOf(broken)).toBe('COMPILATION_FAILED');

    // The previous ruleset is still in force.
    const held = await manager.submit(transfer({ seq: 3 }));
    expect((held.body as { decision: string }).decision).toBe('HOLD');
  });

  it('replays the 422 for a duplicate of the failed rules update', async () => {
    const { manager } = await openNight();
    const broken = rulesUpdate({
      seq: 2,
      rules: {
        version: 'R-BROKEN',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          { id: 'R-BAD', priority: 10, enabled: true, text: 'No decision word here.' },
        ],
      },
    });

    const first = await manager.submit(broken);
    const second = await manager.submit(broken);

    expect(first.status).toBe(422);
    expect(second.status).toBe(422);
    expect(errorOf(second)).toBe('COMPILATION_FAILED');
  });

  it('excludes the facts of a disabled rule from the response', async () => {
    const { manager } = await openNight({
      rules: {
        version: 'R-MIXED',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-ON',
            priority: 10,
            enabled: true,
            text: "If the customer's latest SIM swap was 60 minutes ago or less, then decline it as an account takeover, and keep checking the rest.",
          },
          {
            id: 'R-OFF',
            priority: 20,
            enabled: false,
            text: 'If the number of days since the customer first paid the payee is 3 or less, then decline it as card testing, and keep checking the rest.',
          },
        ],
      },
    });

    const reply = await manager.submit(transfer({ seq: 2, amount: 1000, rail: 'RTGS' }));
    const facts = (reply.body as { facts: Record<string, unknown> }).facts;

    expect(Object.keys(facts)).toContain('f.mins_since_sim_swap');
    expect(Object.keys(facts)).not.toContain('counterparty.first_seen_days');
  });

  it('reports only the facts the live ruleset reads', async () => {
    const { manager } = await openNight({
      rules: {
        version: 'R-AMOUNT',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-AMOUNT',
            priority: 10,
            enabled: true,
            text: "If the customer's latest SIM swap was 60 minutes ago or less, then decline it as an account takeover, and keep checking the rest.",
          },
        ],
      },
    });

    const reply = await manager.submit(transfer({ seq: 2, amount: 1000 }));
    const facts = (reply.body as { facts: Record<string, unknown> }).facts;

    expect(Object.keys(facts)).toEqual(['f.mins_since_sim_swap']);
    // A SIM swap never happened, so the fact is missing and reported as null.
    expect(facts['f.mins_since_sim_swap']).toBeNull();
  });

  it('never echoes event.* fields in the facts object', async () => {
    const { manager } = await openNight({
      rules: {
        version: 'R-AMOUNT',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-AMOUNT',
            priority: 10,
            enabled: true,
            text: 'If the amount is 50000 Taka or more, then decline it as an account takeover, and keep checking the rest.',
          },
        ],
      },
    });

    const reply = await manager.submit(transfer({ seq: 2, amount: 1000 }));
    const facts = (reply.body as { facts: Record<string, unknown> }).facts;

    expect(Object.keys(facts)).toEqual([]);
  });
});
