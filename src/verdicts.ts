/**
 * Analyst verdicts (PS §10.4).
 *
 * "An ANALYST_VERDICT names an earlier event by ref_seq.
 *
 *  - If your stored decision for that event was HOLD and the hold is still open:
 *      FRAUD returns the reserved amount to the sender (released);
 *      LEGIT turns the reservation into a final debit (captured), and on an INTERNAL
 *      transfer credits the receiving account.
 *  - In every other case the verdict has no money effect: the event was not a HOLD, was already
 *    resolved, was never processed, was given up, is still in the future, or is not a money event.
 *  - A FRAUD verdict on a TRANSFER also tells you that its payee (counterparty.account_id) is a
 *    fraudster, whatever you decided about that transfer. From then on,
 *    counterparty.confirmed_fraud is true for every transfer to that payee.
 *    A repeated verdict changes nothing more."
 */

import { NightWatchEvent } from './types';
import { credit, debit } from './ledger';

interface VerdictTarget {
  accountId: string;
  amount: number;
  internalTarget?: string;
  event: NightWatchEvent;
}

/**
 * Apply a verdict to the session.
 *
 * `state` is the SessionState; this module only needs its ledger and history.
 */
export function applyVerdict(
  state: {
    ledger: import('./ledger').Ledger;
    history: import('./features').HistoryEntry[];
  },
  event: NightWatchEvent,
): void {
  const refSeq = event.ref_seq as number;
  const verdict = event.verdict as 'FRAUD' | 'LEGIT';

  // Find the referenced event in the night's history.
  const target = state.history.find((entry) => entry.seq === refSeq);
  if (!target) {
    // "was never processed, was given up, is still in the future" -> no money effect.
    return;
  }

  const referenced = target.event;

  // A FRAUD verdict on a TRANSFER marks the payee as a fraudster "whatever you decided
  // about that transfer".
  if (verdict === 'FRAUD' && referenced.type === 'TRANSFER' && referenced.counterparty) {
    state.ledger.confirmedFraudPayees.add(referenced.counterparty.account_id);
  }

  // The money effect applies only to an open HOLD.
  const hold = state.ledger.holds.get(refSeq);
  if (!hold || hold.resolved) {
    return;
  }

  hold.resolved = true;

  if (verdict === 'FRAUD') {
    // Release the reservation: the amount returns to the sender's available balance.
    // The ledger balance was never debited for a hold, so nothing to undo.
    return;
  }

  // LEGIT: the reservation becomes a final debit (captured).
  debit(state.ledger, hold.accountId, hold.amount);
  if (hold.internalTarget) {
    credit(state.ledger, hold.internalTarget, hold.amount);
  }
}

export type { VerdictTarget };
