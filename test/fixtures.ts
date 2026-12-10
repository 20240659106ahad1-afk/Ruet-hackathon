/**
 * Fixtures for the adversarial scenario suite.
 *
 * The helpers here build the events a test needs, so each test reads as the story it
 * tells rather than as a wall of JSON.
 */

import type { NightWatchEvent, Ruleset } from '../src/types';

export const ACCOUNT = 'ACC-1';
export const OTHER_ACCOUNT = 'ACC-2';
export const CUSTOMER = 'CUST-1';

export const BASE_TS = '2026-12-10T23:00:00+06:00';

export const CUSTOMER_BLOCK = {
  id: CUSTOMER,
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 400,
  last_active_days: 1,
  avg_monthly_out: 50000,
  home_geo: 'Dhaka',
};

export function customer(overrides: Partial<typeof CUSTOMER_BLOCK> = {}) {
  return { ...CUSTOMER_BLOCK, ...overrides };
}

/** The opening ruleset: nothing matches, everything is approved. */
export const EMPTY_RULESET: Ruleset = {
  version: 'R-EMPTY',
  default: { decision: 'APPROVE', reason: 'NONE' },
  rules: [],
};

/** A ruleset with one rule that holds every transfer. */
export function holdTransfersRuleset(id = 'R-HOLD'): Ruleset {
  return {
    version: 'R-HOLD',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: [
      {
        id,
        priority: 10,
        enabled: true,
        text: 'If the amount is 1 Taka or more, then hold it for the analysts as an account takeover, and keep checking the rest.',
      },
    ],
  };
}

/** A ruleset with one rule that declines and freezes every transfer. */
export function declineTransfersRuleset(id = 'R-DECLINE'): Ruleset {
  return {
    version: 'R-DECLINE',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: [
      {
        id,
        priority: 10,
        enabled: true,
        text: "If the amount is 1 Taka or more, then decline it as an account takeover, freeze the account, and don't check any further rules.",
      },
    ],
  };
}

export interface SessionOptions {
  sessionId?: string;
  rules?: Ruleset;
  gapTimeoutMs?: number;
  holdCapacityPerHour?: number;
  accounts?: Array<{ account_id: string; customer_id: string; balance: number }>;
}

/** A SESSION_START event that opens a night. */
export function sessionStart(options: SessionOptions = {}): NightWatchEvent {
  const sessionId = options.sessionId ?? 'S-TEST';
  return {
    session_id: sessionId,
    seq: 1,
    type: 'SESSION_START',
    ts: BASE_TS,
    received_at: BASE_TS,
    config: {
      night_start: BASE_TS,
      night_end: '2026-12-11T06:00:00+06:00',
      hold_capacity_per_hour: options.holdCapacityPerHour ?? 5,
      gap_timeout_ms: options.gapTimeoutMs ?? 1500,
      accounts: options.accounts ?? [
        { account_id: ACCOUNT, customer_id: CUSTOMER, balance: 100000 },
        { account_id: OTHER_ACCOUNT, customer_id: 'CUST-2', balance: 100000 },
      ],
      rules: options.rules ?? EMPTY_RULESET,
    },
  } as NightWatchEvent;
}

/** A TRANSFER event. */
export function transfer(options: {
  seq: number;
  sessionId?: string;
  ts?: string;
  amount?: number;
  rail?: string;
  accountId?: string;
  counterpartyAccountId?: string;
  firstSeen?: string | null;
  memo?: string;
  receivedAt?: string;
} ): NightWatchEvent {
  const ts = options.ts ?? BASE_TS;
  return {
    session_id: options.sessionId ?? 'S-TEST',
    seq: options.seq,
    type: 'TRANSFER',
    ts,
    received_at: options.receivedAt ?? ts,
    customer: customer(),
    account_id: options.accountId ?? ACCOUNT,
    amount: options.amount ?? 1000,
    rail: options.rail ?? 'NPSB',
    device_id: 'DEV-1',
    geo: 'Dhaka',
    memo: options.memo ?? null,
    counterparty: {
      account_id: options.counterpartyAccountId ?? 'CP-1',
      bank: 'BANK-1',
      name: 'Payee',
      first_seen: options.firstSeen === undefined ? null : options.firstSeen,
    },
  } as NightWatchEvent;
}

/** A LOGIN event. `success: false` is a failed login. */
export function login(options: {
  seq: number;
  sessionId?: string;
  ts?: string;
  success?: boolean;
  deviceId?: string;
  receivedAt?: string;
}): NightWatchEvent {
  const ts = options.ts ?? BASE_TS;
  return {
    session_id: options.sessionId ?? 'S-TEST',
    seq: options.seq,
    type: 'LOGIN',
    ts,
    received_at: options.receivedAt ?? ts,
    customer: customer(),
    device_id: options.deviceId ?? 'DEV-1',
    geo: 'Dhaka',
    success: options.success ?? true,
  } as NightWatchEvent;
}

/** A SIM_SWAP event. */
export function simSwap(options: {
  seq: number;
  sessionId?: string;
  ts?: string;
  receivedAt?: string;
}): NightWatchEvent {
  const ts = options.ts ?? BASE_TS;
  return {
    session_id: options.sessionId ?? 'S-TEST',
    seq: options.seq,
    type: 'SIM_SWAP',
    ts,
    received_at: options.receivedAt ?? ts,
    customer: customer(),
  } as NightWatchEvent;
}

/** An ANALYST_VERDICT event. */
export function verdict(options: {
  seq: number;
  sessionId?: string;
  ts?: string;
  refSeq: number;
  verdict: 'FRAUD' | 'LEGIT';
  receivedAt?: string;
}): NightWatchEvent {
  const ts = options.ts ?? BASE_TS;
  return {
    session_id: options.sessionId ?? 'S-TEST',
    seq: options.seq,
    type: 'ANALYST_VERDICT',
    ts,
    received_at: options.receivedAt ?? ts,
    ref_seq: options.refSeq,
    verdict: options.verdict,
  } as NightWatchEvent;
}

/** A RULES_UPDATE event. */
export function rulesUpdate(options: {
  seq: number;
  sessionId?: string;
  ts?: string;
  rules: Ruleset;
  receivedAt?: string;
}): NightWatchEvent {
  const ts = options.ts ?? BASE_TS;
  return {
    session_id: options.sessionId ?? 'S-TEST',
    seq: options.seq,
    type: 'RULES_UPDATE',
    ts,
    received_at: options.receivedAt ?? ts,
    rules: options.rules,
  } as NightWatchEvent;
}

/**
 * Minutes after the base timestamp, as an ISO string with the Dhaka offset.
 *
 * The timestamp keeps the format the spec uses: no milliseconds, an explicit offset.
 */
export function atMinute(minutes: number): string {
  const base = Date.parse(BASE_TS);
  const shifted = new Date(base + minutes * 60_000);
  const iso = shifted.toISOString();
  return `${iso.slice(0, 19)}+06:00`;
}
