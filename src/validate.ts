/**
 * Input validation (PS §8.4).
 *
 * "Each invalid test event has exactly one problem." So the order of checks only matters
 * for our own robustness, but it does matter in one place: UNKNOWN_SESSION must be
 * detected before per-type validation, because an unknown session has no config.
 */

import { EVENT_TYPES, EventType, NightWatchEvent } from './types';

export type ValidationErrorCode =
  | 'MALFORMED_JSON'
  | 'MISSING_FIELD'
  | 'INVALID_FIELD'
  | 'UNKNOWN_TYPE'
  | 'UNKNOWN_SESSION'
  | 'UNKNOWN_ACCOUNT';

export class ValidationError extends Error {
  readonly code: ValidationErrorCode;

  constructor(code: ValidationErrorCode, message: string) {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
  }
}

const RAILS = new Set(['NPSB', 'BEFTN', 'RTGS', 'INTERNAL']);
const SEGMENTS = new Set(['STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL']);
const AGE_BANDS = new Set(['18-25', '26-35', '36-45', '46-59', '60+']);
const ENTRY_MODES = new Set(['ONLINE', 'POS']);
const VERDICTS = new Set(['FRAUD', 'LEGIT']);

const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[+-]\d{2}:\d{2}|Z)$/;

/** Fields required on each event type (PS §7.3). `memo` may be absent or null. */
const REQUIRED_BY_TYPE: Record<string, string[]> = {
  SESSION_START: ['config'],
  SESSION_END: [],
  RULES_UPDATE: ['rules'],
  ANALYST_VERDICT: ['ref_seq', 'verdict'],
  LOGIN: ['customer', 'device_id', 'geo', 'success'],
  SIM_SWAP: ['customer'],
  DEVICE_CHANGE: ['customer', 'old_device_id', 'new_device_id'],
  PASSWORD_RESET: ['customer', 'device_id', 'method'],
  BENEFICIARY_ADD: ['customer', 'beneficiary'],
  TRANSFER: [
    'customer',
    'account_id',
    'amount',
    'rail',
    'device_id',
    'geo',
    'counterparty',
  ],
  MFS_CASHOUT: ['customer', 'account_id', 'amount', 'agent_id', 'geo'],
  CARD_TXN: ['customer', 'account_id', 'amount', 'card_id', 'merchant', 'entry_mode'],
  BILL_PAY: ['customer', 'account_id', 'amount', 'biller_category'],
  SALARY_CREDIT: ['customer', 'account_id', 'amount', 'source'],
  REMITTANCE_IN: ['customer', 'account_id', 'amount', 'source_country'],
};

const MONEY_TYPES = new Set([
  'TRANSFER',
  'MFS_CASHOUT',
  'CARD_TXN',
  'BILL_PAY',
  'SALARY_CREDIT',
  'REMITTANCE_IN',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string';
}

/**
 * Validate the envelope and the type-specific fields.
 * Throws ValidationError; returns a normalised event otherwise.
 */
export function validateEvent(raw: unknown, sessionKnown: (id: string) => boolean): NightWatchEvent {
  if (!isPlainObject(raw)) {
    throw new ValidationError('MALFORMED_JSON', 'body is not a JSON object');
  }

  // --- envelope ---
  for (const field of ['session_id', 'seq', 'type', 'ts', 'received_at']) {
    const value = raw[field];
    if (value === undefined || value === null) {
      throw new ValidationError('MISSING_FIELD', `missing envelope field ${field}`);
    }
  }

  if (!isNonEmptyString(raw.session_id)) {
    throw new ValidationError('INVALID_FIELD', 'session_id must be a string');
  }
  if (!isInteger(raw.seq) || raw.seq < 1) {
    throw new ValidationError('INVALID_FIELD', 'seq must be a positive integer');
  }
  if (!isNonEmptyString(raw.type) || !EVENT_TYPES.includes(raw.type as EventType)) {
    throw new ValidationError('UNKNOWN_TYPE', `unknown type ${String(raw.type)}`);
  }
  const type = raw.type as EventType;

  if (!isNonEmptyString(raw.ts) || !TS_RE.test(raw.ts)) {
    throw new ValidationError('INVALID_FIELD', 'ts is not a valid timestamp');
  }
  if (!isNonEmptyString(raw.received_at) || !TS_RE.test(raw.received_at)) {
    throw new ValidationError('INVALID_FIELD', 'received_at is not a valid timestamp');
  }
  if (Number.isNaN(Date.parse(raw.ts))) {
    throw new ValidationError('INVALID_FIELD', 'ts is not a valid instant');
  }
  if (Number.isNaN(Date.parse(raw.received_at))) {
    throw new ValidationError('INVALID_FIELD', 'received_at is not a valid instant');
  }

  // --- session ---
  // SESSION_START is the only event that may arrive without a known session.
  if (type !== 'SESSION_START' && !sessionKnown(raw.session_id)) {
    throw new ValidationError('UNKNOWN_SESSION', `unknown session ${raw.session_id}`);
  }

  // --- type-specific required fields ---
  const required = REQUIRED_BY_TYPE[type] ?? [];
  for (const field of required) {
    const value = raw[field];
    if (value === undefined || value === null) {
      throw new ValidationError('MISSING_FIELD', `missing field ${field} on ${type}`);
    }
  }

  // --- type-specific validation ---
  validateCustomer(raw.customer, type);
  validateBlocks(raw, type);
  validateAmount(raw, type);

  if (type === 'ANALYST_VERDICT') {
    if (!isInteger(raw.ref_seq)) {
      throw new ValidationError('INVALID_FIELD', 'ref_seq must be an integer');
    }
    if (!isNonEmptyString(raw.verdict) || !VERDICTS.has(raw.verdict)) {
      throw new ValidationError('INVALID_FIELD', 'unknown verdict');
    }
  }

  if (type === 'LOGIN' && typeof raw.success !== 'boolean') {
    throw new ValidationError('INVALID_FIELD', 'success must be a boolean');
  }

  if (type === 'TRANSFER' && !RAILS.has(raw.rail as string)) {
    throw new ValidationError('INVALID_FIELD', 'unknown rail');
  }

  if (type === 'CARD_TXN') {
    if (!isNonEmptyString(raw.entry_mode) || !ENTRY_MODES.has(raw.entry_mode)) {
      throw new ValidationError('INVALID_FIELD', 'unknown entry_mode');
    }
  }

  if (type === 'SESSION_START') {
    validateConfig(raw.config);
  }

  if (type === 'RULES_UPDATE') {
    validateRuleset(raw.rules);
  }

  return raw as unknown as NightWatchEvent;
}

function validateCustomer(customer: unknown, type: EventType): void {
  if (customer === undefined || customer === null) return;
  if (!isPlainObject(customer)) {
    throw new ValidationError('INVALID_FIELD', 'customer must be an object');
  }
  for (const field of [
    'id',
    'segment',
    'age_band',
    'account_age_days',
    'last_active_days',
    'avg_monthly_out',
    'home_geo',
  ]) {
    if (customer[field] === undefined || customer[field] === null) {
      throw new ValidationError('MISSING_FIELD', `missing customer.${field} on ${type}`);
    }
  }
  if (!isNonEmptyString(customer.id)) {
    throw new ValidationError('INVALID_FIELD', 'customer.id must be a string');
  }
  if (!isNonEmptyString(customer.segment) || !SEGMENTS.has(customer.segment)) {
    throw new ValidationError('INVALID_FIELD', 'unknown customer.segment');
  }
  if (!isNonEmptyString(customer.age_band) || !AGE_BANDS.has(customer.age_band)) {
    throw new ValidationError('INVALID_FIELD', 'unknown customer.age_band');
  }
  if (!isInteger(customer.account_age_days)) {
    throw new ValidationError('INVALID_FIELD', 'customer.account_age_days must be an integer');
  }
  if (!isInteger(customer.last_active_days)) {
    throw new ValidationError('INVALID_FIELD', 'customer.last_active_days must be an integer');
  }
  if (!isInteger(customer.avg_monthly_out) || customer.avg_monthly_out < 0) {
    throw new ValidationError('INVALID_FIELD', 'customer.avg_monthly_out must be a non-negative integer');
  }
  if (!isNonEmptyString(customer.home_geo)) {
    throw new ValidationError('INVALID_FIELD', 'customer.home_geo must be a string');
  }
}

function validateBlocks(raw: Record<string, unknown>, type: EventType): void {
  if (type === 'TRANSFER') {
    const cp = raw.counterparty;
    if (!isPlainObject(cp)) {
      throw new ValidationError('INVALID_FIELD', 'counterparty must be an object');
    }
    // "The key itself is required." — but its value may be null. (PS §7.6)
    for (const field of ['account_id', 'bank', 'name']) {
      if (cp[field] === undefined || cp[field] === null) {
        throw new ValidationError('MISSING_FIELD', `missing counterparty.${field}`);
      }
    }
    if (!Object.prototype.hasOwnProperty.call(cp, 'first_seen')) {
      throw new ValidationError('MISSING_FIELD', 'missing counterparty.first_seen');
    }
    if (cp.first_seen !== null && typeof cp.first_seen !== 'string') {
      throw new ValidationError('INVALID_FIELD', 'counterparty.first_seen must be a date or null');
    }
    if (typeof cp.first_seen === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(cp.first_seen)) {
      throw new ValidationError('INVALID_FIELD', 'counterparty.first_seen must be YYYY-MM-DD');
    }
  }

  if (type === 'CARD_TXN') {
    const merchant = raw.merchant;
    if (!isPlainObject(merchant)) {
      throw new ValidationError('INVALID_FIELD', 'merchant must be an object');
    }
    for (const field of ['id', 'category', 'country']) {
      if (merchant[field] === undefined || merchant[field] === null) {
        throw new ValidationError('MISSING_FIELD', `missing merchant.${field}`);
      }
    }
  }

  if (type === 'BENEFICIARY_ADD') {
    const beneficiary = raw.beneficiary;
    if (!isPlainObject(beneficiary)) {
      throw new ValidationError('INVALID_FIELD', 'beneficiary must be an object');
    }
    for (const field of ['account_id', 'bank', 'name']) {
      if (beneficiary[field] === undefined || beneficiary[field] === null) {
        throw new ValidationError('MISSING_FIELD', `missing beneficiary.${field}`);
      }
    }
  }
}

function validateAmount(raw: Record<string, unknown>, type: EventType): void {
  if (!MONEY_TYPES.has(type)) return;
  if (!isInteger(raw.amount) || raw.amount <= 0) {
    throw new ValidationError('INVALID_FIELD', 'amount must be a positive integer');
  }
}

function validateConfig(config: unknown): void {
  if (!isPlainObject(config)) {
    throw new ValidationError('INVALID_FIELD', 'config must be an object');
  }
  for (const field of [
    'night_start',
    'night_end',
    'hold_capacity_per_hour',
    'gap_timeout_ms',
    'accounts',
    'rules',
  ]) {
    if (config[field] === undefined || config[field] === null) {
      throw new ValidationError('MISSING_FIELD', `missing config.${field}`);
    }
  }
  if (!Array.isArray(config.accounts)) {
    throw new ValidationError('INVALID_FIELD', 'config.accounts must be an array');
  }
  for (const account of config.accounts) {
    if (!isPlainObject(account)) {
      throw new ValidationError('INVALID_FIELD', 'config.accounts entries must be objects');
    }
    for (const field of ['account_id', 'customer_id', 'balance']) {
      if (account[field] === undefined || account[field] === null) {
        throw new ValidationError('MISSING_FIELD', `missing config.accounts[].${field}`);
      }
    }
    if (!isInteger(account.balance)) {
      throw new ValidationError('INVALID_FIELD', 'account balance must be an integer');
    }
  }
  validateRuleset(config.rules);
}

function validateRuleset(ruleset: unknown): void {
  if (!isPlainObject(ruleset)) {
    throw new ValidationError('INVALID_FIELD', 'rules must be an object');
  }
  if (ruleset.version === undefined || ruleset.version === null) {
    throw new ValidationError('MISSING_FIELD', 'missing rules.version');
  }
  if (!isPlainObject(ruleset.default)) {
    throw new ValidationError('INVALID_FIELD', 'rules.default must be an object');
  }
  if (!Array.isArray(ruleset.rules)) {
    throw new ValidationError('INVALID_FIELD', 'rules.rules must be an array');
  }
  for (const rule of ruleset.rules) {
    if (!isPlainObject(rule)) {
      throw new ValidationError('INVALID_FIELD', 'rules.rules entries must be objects');
    }
    for (const field of ['id', 'priority', 'enabled', 'text']) {
      if (rule[field] === undefined || rule[field] === null) {
        throw new ValidationError('MISSING_FIELD', `missing rules.rules[].${field}`);
      }
    }
    if (!isInteger(rule.priority)) {
      throw new ValidationError('INVALID_FIELD', 'rule priority must be an integer');
    }
    if (typeof rule.enabled !== 'boolean') {
      throw new ValidationError('INVALID_FIELD', 'rule enabled must be a boolean');
    }
    if (!isNonEmptyString(rule.text)) {
      throw new ValidationError('INVALID_FIELD', 'rule text must be a string');
    }
  }
}

/**
 * UNKNOWN_ACCOUNT (PS §8.4): "A money event's account_id, or the counterparty.account_id
 * of an INTERNAL transfer, is not in config.accounts."
 */
export function validateAccounts(event: NightWatchEvent, known: Set<string>): void {
  const moneyOut = MONEY_OUT.has(event.type);
  const moneyIn = event.type === 'SALARY_CREDIT' || event.type === 'REMITTANCE_IN';
  if (!moneyOut && !moneyIn) return;

  if (event.account_id === undefined || !known.has(event.account_id)) {
    throw new ValidationError('UNKNOWN_ACCOUNT', `unknown account ${String(event.account_id)}`);
  }

  if (event.type === 'TRANSFER' && event.rail === 'INTERNAL') {
    const cp = event.counterparty?.account_id;
    if (cp === undefined || !known.has(cp)) {
      throw new ValidationError('UNKNOWN_ACCOUNT', `unknown internal counterparty ${String(cp)}`);
    }
  }
}

const MONEY_OUT = new Set(['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY']);
