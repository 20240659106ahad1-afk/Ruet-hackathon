/**
 * Feature computation from the night's event history (RL §1.6, §2).
 *
 * Rules recap:
 *  1. History = every valid, non-duplicate event already processed this night, in seq order,
 *     whatever decision it got. (RL §1.6 item 1)
 *  2. A feature sees everything that already happened tonight, including events from before the
 *     RULES_UPDATE whose rule first reads it. (RL §1.6 item 2)
 *  3. A past event counts only if it has the same value as the current event at the feature's key.
 *     If the current event has no value there, the feature is missing. (RL §1.6 item 3)
 *  4. "In the W minutes before this event (both ends included)" = ts in [t - W, t]. Minutes
 *     "since" are whole minutes, rounded down. (RL §1.6 item 4)
 *  5. Undefined things read a missing fact. Never compute them yourself. (RL §1.6 item 5)
 *  6. Features are only computed for events that reach the rule engine. (RL §1.6 item 6)
 */

import {
  BUILTIN_FACTS,
  FeatureKey,
  FeatureSpec,
  isBuiltinFact,
  resolveFeature,
} from './keywords';
import { MISSING, FactValue } from './evaluator';
import type { NightWatchEvent } from './types';

export const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
export const MINUTE_MS = 60 * 1000;

/** Parse a `YYYY-MM-DDTHH:MM:SS+06:00` timestamp to epoch ms. */
export function parseTs(ts: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})([+-]\d{2}:\d{2}|Z)$/.exec(ts);
  if (!m) throw new Error(`bad timestamp: ${ts}`);
  const [, y, mo, d, h, mi, s, off] = m;
  const base = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  let offsetMs = 0;
  if (off === 'Z') {
    offsetMs = 0;
  } else {
    const sign = off.startsWith('-') ? -1 : 1;
    const [oh, om] = off.slice(1).split(':').map(Number);
    offsetMs = sign * (oh * 60 + om) * MINUTE_MS;
  }
  return base - offsetMs;
}

/** The Dhaka-local hour (0-23) of an instant. */
export function dhakaHour(epochMs: number): number {
  const shifted = new Date(epochMs + DHAKA_OFFSET_MS);
  return shifted.getUTCHours();
}

/** The Dhaka-local calendar date (YYYY-MM-DD) of an instant. */
export function dhakaDate(epochMs: number): string {
  const shifted = new Date(epochMs + DHAKA_OFFSET_MS);
  return shifted.toISOString().slice(0, 10);
}

/** Whole minutes between two instants, rounded down. */
export function minutesSince(laterMs: number, earlierMs: number): number {
  return Math.floor((laterMs - earlierMs) / MINUTE_MS);
}

/** Days between two Dhaka calendar dates. */
export function calendarDaysBetween(fromDate: string, toDate: string): number {
  const a = Date.UTC(
    Number(fromDate.slice(0, 4)),
    Number(fromDate.slice(5, 7)) - 1,
    Number(fromDate.slice(8, 10)),
  );
  const b = Date.UTC(
    Number(toDate.slice(0, 4)),
    Number(toDate.slice(5, 7)) - 1,
    Number(toDate.slice(8, 10)),
  );
  return Math.round((b - a) / (24 * 60 * 60 * 1000));
}

/* ------------------------------------------------------------------ */
/* Event field access                                                  */
/* ------------------------------------------------------------------ */

export function readPath(event: unknown, path: string): FactValue {
  let current: unknown = event;
  for (const part of path.split('.')) {
    if (current === null || current === undefined) return MISSING;
    if (typeof current !== 'object') return MISSING;
    if (!Object.prototype.hasOwnProperty.call(current, part)) return MISSING;
    current = (current as Record<string, unknown>)[part];
  }
  if (current === null || current === undefined) return MISSING;
  return current;
}

/* ------------------------------------------------------------------ */
/* History                                                             */
/* ------------------------------------------------------------------ */

/** One processed event, with its parsed ts. */
export interface HistoryEntry {
  seq: number;
  event: NightWatchEvent;
  tsMs: number;
}

/* ------------------------------------------------------------------ */
/* Key extraction                                                      */
/* ------------------------------------------------------------------ */

function keyValue(event: NightWatchEvent, key: FeatureKey): FactValue {
  switch (key) {
    case 'account_id':
      return event.account_id === undefined ? MISSING : event.account_id;
    case 'customer.id':
      return event.customer?.id === undefined ? MISSING : event.customer.id;
    case 'card_id':
      return event.card_id === undefined ? MISSING : event.card_id;
    case 'device_id':
      return event.device_id === undefined ? MISSING : event.device_id;
    case 'counterparty.account_id':
      return event.counterparty?.account_id === undefined
        ? MISSING
        : event.counterparty.account_id;
    default:
      return MISSING;
  }
}

/* ------------------------------------------------------------------ */
/* Feature computation                                                  */
/* ------------------------------------------------------------------ */

export interface FeatureContext {
  /** The current event. */
  current: NightWatchEvent;
  /** Current event's ts in epoch ms. */
  nowMs: number;
  /** Every valid, non-duplicate event already processed this night, in seq order. */
  history: HistoryEntry[];
  /** Available balance of the current event's account, just before this event. */
  availableBalance: number;
  /** Payee account ids the analysts have confirmed as fraudsters this night. */
  confirmedFraudPayees: Set<string>;
}

function isMoneyOut(event: NightWatchEvent): boolean {
  return (
    event.type === 'TRANSFER' ||
    event.type === 'MFS_CASHOUT' ||
    event.type === 'CARD_TXN' ||
    event.type === 'BILL_PAY'
  );
}

function passesFilter(spec: FeatureSpec, entry: HistoryEntry): boolean {
  const ev = entry.event;
  switch (spec.filter) {
    case 'amount_at_least_10000':
      return typeof ev.amount === 'number' && ev.amount >= 10000;
    case 'amount_at_most_100':
      return typeof ev.amount === 'number' && ev.amount <= 100;
    case 'login_failed':
      return ev.success === false;
    case 'transfer_new_cp':
      return ev.counterparty === undefined || ev.counterparty.first_seen == null;
    default:
      return true;
  }
}

/** Does this history entry qualify for the spec (type, key, window, filter)? */
function qualifies(
  spec: FeatureSpec,
  entry: HistoryEntry,
  ctx: FeatureContext,
  keyVal: FactValue,
): boolean {
  if (!spec.types.includes(entry.event.type)) return false;
  if (!passesFilter(spec, entry)) return false;

  // "A past event counts only if it has the same value as the current event at the
  // feature's key." A past event with no value there never counts.
  const entryKey = keyValue(entry.event, spec.key);
  if (entryKey === MISSING) return false;
  if (keyVal === MISSING) return false;
  if (entryKey !== keyVal) return false;

  if (spec.window !== undefined) {
    // "[t - W, t]" — both ends included.
    const lower = ctx.nowMs - spec.window * MINUTE_MS;
    if (entry.tsMs < lower || entry.tsMs > ctx.nowMs) return false;
  }
  return true;
}

function distinctValues(entries: HistoryEntry[], pick: (e: NightWatchEvent) => unknown): number {
  const seen = new Set<unknown>();
  for (const entry of entries) {
    const value = pick(entry.event);
    if (value === undefined || value === null) continue;
    seen.add(value);
  }
  return seen.size;
}

function computeFeature(spec: FeatureSpec, ctx: FeatureContext): FactValue {
  const keyVal = keyValue(ctx.current, spec.key);

  // "If the current event has no value there, the feature is missing."
  if (keyVal === MISSING) return MISSING;

  // "latest earlier event" features have no window.
  if (spec.agg === 'mins_since' || spec.agg === 'last_memo' || spec.agg === 'last_out_memo' ||
      spec.agg === 'last_reset_method' || spec.agg === 'new_device') {
    const sinceTypes = spec.sinceTypes ?? spec.types;
    let latest: HistoryEntry | undefined;
    for (const entry of ctx.history) {
      if (!sinceTypes.includes(entry.event.type)) continue;
      if (!passesFilter(spec, entry)) continue;
      const entryKey = keyValue(entry.event, spec.key);
      if (entryKey === MISSING || entryKey !== keyVal) continue;
      // History is in seq order and ts is strictly increasing with seq, so the last
      // match is the latest one.
      latest = entry;
    }
    if (!latest) return MISSING;

    switch (spec.agg) {
      case 'mins_since':
        return minutesSince(ctx.nowMs, latest.tsMs);
      case 'last_memo': {
        const memo = latest.event.memo;
        return memo === undefined || memo === null ? MISSING : memo;
      }
      case 'last_out_memo': {
        const memo = latest.event.memo;
        return memo === undefined || memo === null ? MISSING : memo;
      }
      case 'last_reset_method': {
        const method = latest.event.method;
        return method === undefined || method === null ? MISSING : method;
      }
      case 'new_device': {
        const device = latest.event.new_device_id;
        return device === undefined || device === null ? MISSING : device;
      }
      default:
        return MISSING;
    }
  }

  // Windowed features.
  const qualifying: HistoryEntry[] = [];
  for (const entry of ctx.history) {
    if (qualifies(spec, entry, ctx, keyVal)) qualifying.push(entry);
  }
  // "The current event also counts if it qualifies" — only the six features the table
  // marks that way. The current event's ts is exactly t, so it is inside every window.
  if (spec.self && qualifies(spec, { seq: -1, event: ctx.current, tsMs: ctx.nowMs }, ctx, keyVal)) {
    qualifying.push({ seq: -1, event: ctx.current, tsMs: ctx.nowMs });
  }

  switch (spec.agg) {
    case 'count':
      return qualifying.length;
    case 'distinct_count':
      return distinctValues(qualifying, (ev) => {
        switch (spec.keyword) {
          case 'f.agents_90m':
            return ev.agent_id;
          case 'f.dev_people_60m':
            return ev.customer?.id;
          case 'f.devices_60m':
            return ev.device_id;
          default:
            return ev.account_id;
        }
      });
    case 'sum_amount': {
      let total = 0;
      for (const entry of qualifying) {
        // "events without event.amount are skipped"
        if (typeof entry.event.amount === 'number') total += entry.event.amount;
      }
      return total;
    }
    case 'max_amount': {
      let best: number | undefined;
      for (const entry of qualifying) {
        if (typeof entry.event.amount !== 'number') continue;
        if (best === undefined || entry.event.amount > best) best = entry.event.amount;
      }
      // "Missing if none."
      return best === undefined ? MISSING : best;
    }
    default:
      return MISSING;
  }
}

/* ------------------------------------------------------------------ */
/* Built-in facts                                                      */
/* ------------------------------------------------------------------ */

function computeBuiltin(keyword: string, ctx: FeatureContext): FactValue {
  const spec = BUILTIN_FACTS[keyword];
  if (!spec) return MISSING;
  const ev = ctx.current;

  switch (keyword) {
    case 'account.balance':
      return spec.appliesTo === 'money_out' && isMoneyOut(ev) ? ctx.availableBalance : MISSING;
    case 'txn.hour':
      return spec.appliesTo === 'money_out' && isMoneyOut(ev) ? dhakaHour(ctx.nowMs) : MISSING;
    case 'txn.geo_is_home': {
      if (!isMoneyOut(ev)) return MISSING;
      if (ev.geo === undefined || ev.geo === null) return MISSING;
      const home = ev.customer?.home_geo;
      if (home === undefined || home === null) return MISSING;
      return ev.geo === home;
    }
    case 'txn.amount_pct_of_monthly_avg': {
      if (!isMoneyOut(ev)) return MISSING;
      if (typeof ev.amount !== 'number') return MISSING;
      const avg = ev.customer?.avg_monthly_out;
      const denom = Math.max(1, typeof avg === 'number' ? avg : 0);
      return Math.floor((ev.amount * 100) / denom);
    }
    case 'counterparty.is_new': {
      if (ev.type !== 'TRANSFER') return MISSING;
      const cp = ev.counterparty;
      if (!cp) return MISSING;
      return cp.first_seen === null || cp.first_seen === undefined;
    }
    case 'counterparty.first_seen_days': {
      if (ev.type !== 'TRANSFER') return MISSING;
      const cp = ev.counterparty;
      if (!cp || cp.first_seen === null || cp.first_seen === undefined) return MISSING;
      return calendarDaysBetween(cp.first_seen, dhakaDate(ctx.nowMs));
    }
    case 'counterparty.confirmed_fraud': {
      if (ev.type !== 'TRANSFER') return MISSING;
      const cp = ev.counterparty;
      if (!cp) return MISSING;
      return ctx.confirmedFraudPayees.has(cp.account_id);
    }
    case 'counterparty.mins_since_beneficiary_add': {
      if (ev.type !== 'TRANSFER') return MISSING;
      const cp = ev.counterparty;
      if (!cp) return MISSING;
      let latest: HistoryEntry | undefined;
      for (const entry of ctx.history) {
        if (entry.event.type !== 'BENEFICIARY_ADD') continue;
        const ben = entry.event.beneficiary;
        if (!ben || ben.account_id !== cp.account_id) continue;
        // Same customer.
        const entryCustomer = entry.event.customer?.id;
        const currentCustomer = ev.customer?.id;
        if (entryCustomer === undefined || currentCustomer === undefined) continue;
        if (entryCustomer !== currentCustomer) continue;
        latest = entry;
      }
      if (!latest) return MISSING;
      return minutesSince(ctx.nowMs, latest.tsMs);
    }
    default:
      return MISSING;
  }
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/** Compute the value of one keyword for the current event. */
export function computeFact(keyword: string, ctx: FeatureContext): FactValue {
  if (keyword.startsWith('event.')) {
    return readPath(ctx.current, keyword.slice('event.'.length));
  }
  if (isBuiltinFact(keyword)) {
    return computeBuiltin(keyword, ctx);
  }
  const spec = resolveFeature(keyword);
  if (!spec) return MISSING; // undefined fact — never computed (RL §1.6 item 5)
  return computeFeature(spec, ctx);
}

/**
 * Compute every keyword the live ruleset reads.
 *
 * These are the facts the rules are evaluated against. They include the `event.*`
 * fields a rule reads; those are dropped only from the response (PS §8.2 says "do not
 * echo event.* fields"), never from the evaluation.
 */
export function computeFacts(
  keywords: Iterable<string>,
  ctx: FeatureContext,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const keyword of keywords) {
    const value = computeFact(keyword, ctx);
    out[keyword] = value === MISSING ? null : value;
  }
  return out;
}

/**
 * The facts that go into the response: the ones the live rules read, without the
 * `event.*` fields. (PS §8.2)
 */
export function responseFacts(facts: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(facts)) {
    if (name.startsWith('event.')) continue;
    out[name] = value;
  }
  return out;
}
