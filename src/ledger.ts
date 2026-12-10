/**
 * The bank ledger: balances, holds, freezes, analyst verdicts (PS §10.1, §10.3–10.5).
 *
 * Money rules:
 *  - available balance = balance − Σ(active holds)
 *  - APPROVE on a money-out debits the amount
 *  - HOLD reserves the amount (lowers the available balance)
 *  - DECLINE changes nothing
 *  - money in is always credited, even into a frozen account
 *  - an approved INTERNAL transfer credits the receiving account immediately
 */

import { AccountConfig, NightWatchEvent } from './types';
import { dhakaHour } from './features';

export interface Hold {
  seq: number;
  accountId: string;
  amount: number;
  /** The event that was held. */
  event: NightWatchEvent;
  /** For an INTERNAL transfer: the receiving account. */
  internalTarget?: string;
  /** Has the hold been resolved by an analyst verdict? */
  resolved: boolean;
}

export interface Ledger {
  /** Account balance after debits and credits (holds are tracked separately). */
  balances: Map<string, number>;
  /** Frozen accounts (PS §10.5 — a freeze lasts for the rest of the night). */
  frozen: Set<string>;
  /** Open holds by the seq of the held event. */
  holds: Map<number, Hold>;
  /** Holds per Dhaka hour, counting only *final* HOLDs. */
  holdCountByHour: Map<number, number>;
  /** Payee account ids the analysts confirmed as fraudsters. */
  confirmedFraudPayees: Set<string>;
  /** customer id -> account id, for convenience. */
  accountOfCustomer: Map<string, string>;
}

export function createLedger(accounts: AccountConfig[]): Ledger {
  const balances = new Map<string, number>();
  const accountOfCustomer = new Map<string, string>();
  for (const account of accounts) {
    balances.set(account.account_id, account.balance);
    accountOfCustomer.set(account.customer_id, account.account_id);
  }
  return {
    balances,
    frozen: new Set(),
    holds: new Map(),
    holdCountByHour: new Map(),
    confirmedFraudPayees: new Set(),
    accountOfCustomer,
  };
}

/** Total reserved by open holds on an account. */
export function reservedAmount(ledger: Ledger, accountId: string): number {
  let total = 0;
  for (const hold of ledger.holds.values()) {
    if (hold.accountId === accountId && !hold.resolved) total += hold.amount;
  }
  return total;
}

/** What the customer could still spend (PS §10.1). */
export function availableBalance(ledger: Ledger, accountId: string): number {
  const balance = ledger.balances.get(accountId) ?? 0;
  return balance - reservedAmount(ledger, accountId);
}

/** Debit an account (used by APPROVE and by a captured hold). */
export function debit(ledger: Ledger, accountId: string, amount: number): void {
  ledger.balances.set(accountId, (ledger.balances.get(accountId) ?? 0) - amount);
}

/** Credit an account. */
export function credit(ledger: Ledger, accountId: string, amount: number): void {
  ledger.balances.set(accountId, (ledger.balances.get(accountId) ?? 0) + amount);
}

/** Reserve an amount for a hold. */
export function reserve(ledger: Ledger, hold: Hold): void {
  ledger.holds.set(hold.seq, hold);
}

/** The Dhaka hour bucket of an event, for hold capacity. */
export function holdHourBucket(event: NightWatchEvent): number {
  return dhakaHour(Date.parse(event.ts));
}

/** Is there capacity left in this hour's analyst queue? */
export function hasHoldCapacity(
  ledger: Ledger,
  hourBucket: number,
  capacityPerHour: number,
): boolean {
  const used = ledger.holdCountByHour.get(hourBucket) ?? 0;
  return used < capacityPerHour;
}

/** Consume one unit of hold capacity for this hour. */
export function consumeHoldCapacity(ledger: Ledger, hourBucket: number): void {
  ledger.holdCountByHour.set(hourBucket, (ledger.holdCountByHour.get(hourBucket) ?? 0) + 1);
}

/** Freeze an account (PS §10.5). */
export function freezeAccount(ledger: Ledger, accountId: string): void {
  ledger.frozen.add(accountId);
}

export function isFrozen(ledger: Ledger, accountId: string): boolean {
  return ledger.frozen.has(accountId);
}
