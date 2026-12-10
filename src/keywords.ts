/**
 * The keyword table (RL §2) as code.
 *
 * Every fact/feature a rule may read is declared here, together with the
 * information the `features` module needs to compute it:
 *
 *  - `key`      the matching key (PS/RL §1.6 item 3)
 *  - `window`   minutes before this event, both ends included (RL §1.6 item 4)
 *  - `self`     "the current event also counts if it qualifies"
 *  - `types`    the event types that qualify
 *  - `agg`      how to aggregate the qualifying events
 *
 * Anything not declared here is an *undefined fact*: always missing, never computed.
 * (RL §1.6 item 5: "Never compute it yourself.")
 */

export type FeatureKey =
  | 'account_id'
  | 'customer.id'
  | 'card_id'
  | 'device_id'
  | 'counterparty.account_id';

export type Aggregation =
  | 'count'
  | 'distinct_count'
  | 'sum_amount'
  | 'max_amount'
  | 'min_amount'
  | 'last_memo'
  | 'last_out_memo'
  | 'last_reset_method'
  | 'new_device'
  | 'mins_since';

export interface FeatureSpec {
  keyword: string;
  key: FeatureKey;
  /** Window in minutes; undefined for "latest earlier event" features. */
  window?: number;
  /** The current event counts too. */
  self: boolean;
  /** Qualifying earlier event types. */
  types: string[];
  agg: Aggregation;
  /** Extra predicate on the qualifying event (amount thresholds etc). */
  filter?: 'amount_at_least_10000' | 'amount_at_most_100' | 'login_failed' | 'transfer_new_cp';
  /** For `mins_since`: the event types searched for the latest earlier event. */
  sinceTypes?: string[];
}

export interface BuiltinSpec {
  keyword: string;
  /** Which event types the built-in applies to. */
  appliesTo: 'money_out' | 'money_out_with_geo' | 'transfer';
}

const OUT_TYPES = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
const ALL_OUT_TYPES = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];

/**
 * Feature specs. `f.out_count_{N}m`, `f.out_sum_{N}m` and `f.failed_logins_{N}m`
 * are parameterised; their allowed N values come from the table.
 */
export const FEATURES: Record<string, FeatureSpec> = {
  'f.agents_90m': {
    keyword: 'f.agents_90m',
    key: 'account_id',
    window: 90,
    self: true,
    types: ['MFS_CASHOUT'],
    agg: 'distinct_count',
  },
  'f.bills_20m': {
    keyword: 'f.bills_20m',
    key: 'account_id',
    window: 20,
    self: false,
    types: ['BILL_PAY'],
    agg: 'count',
  },
  'f.card_30m': {
    keyword: 'f.card_30m',
    key: 'card_id',
    window: 30,
    self: false,
    types: ['CARD_TXN'],
    agg: 'count',
  },
  'f.card_cnt_5m': {
    keyword: 'f.card_cnt_5m',
    key: 'card_id',
    window: 5,
    self: false,
    types: ['CARD_TXN'],
    agg: 'count',
  },
  'f.card_count_10m': {
    keyword: 'f.card_count_10m',
    key: 'card_id',
    window: 10,
    self: false,
    types: ['CARD_TXN'],
    agg: 'count',
  },
  'f.card_max_120m': {
    keyword: 'f.card_max_120m',
    key: 'card_id',
    window: 120,
    self: true,
    types: ['CARD_TXN'],
    agg: 'max_amount',
  },
  'f.card_max_30m': {
    keyword: 'f.card_max_30m',
    key: 'card_id',
    window: 30,
    self: false,
    types: ['CARD_TXN'],
    agg: 'max_amount',
  },
  'f.card_txn_15m': {
    keyword: 'f.card_txn_15m',
    key: 'card_id',
    window: 15,
    self: false,
    types: ['CARD_TXN'],
    agg: 'count',
  },
  'f.cash_count_60m': {
    keyword: 'f.cash_count_60m',
    key: 'customer.id',
    window: 60,
    self: false,
    types: ['MFS_CASHOUT'],
    agg: 'count',
  },
  'f.cash_max_45m': {
    keyword: 'f.cash_max_45m',
    key: 'account_id',
    window: 45,
    self: false,
    types: ['MFS_CASHOUT'],
    agg: 'max_amount',
  },
  'f.cashouts_10m': {
    keyword: 'f.cashouts_10m',
    key: 'account_id',
    window: 10,
    self: false,
    types: ['MFS_CASHOUT'],
    agg: 'count',
  },
  'f.cp_senders_30m': {
    keyword: 'f.cp_senders_30m',
    key: 'counterparty.account_id',
    window: 30,
    self: true,
    types: ['TRANSFER'],
    agg: 'distinct_count',
  },
  'f.cust_amt_60m': {
    keyword: 'f.cust_amt_60m',
    key: 'customer.id',
    window: 60,
    self: false,
    types: ['TRANSFER', 'LOGIN'],
    agg: 'sum_amount',
  },
  'f.dev_big_60m': {
    keyword: 'f.dev_big_60m',
    key: 'device_id',
    window: 60,
    self: false,
    types: ['TRANSFER', 'MFS_CASHOUT'],
    agg: 'count',
    filter: 'amount_at_least_10000',
  },
  'f.dev_fail_30m': {
    keyword: 'f.dev_fail_30m',
    key: 'device_id',
    window: 30,
    self: false,
    types: ['LOGIN'],
    agg: 'count',
    filter: 'login_failed',
  },
  'f.dev_people_60m': {
    keyword: 'f.dev_people_60m',
    key: 'device_id',
    window: 60,
    self: false,
    types: ['LOGIN', 'TRANSFER'],
    agg: 'distinct_count',
  },
  'f.devices_60m': {
    keyword: 'f.devices_60m',
    key: 'customer.id',
    window: 60,
    self: false,
    types: ['LOGIN'],
    agg: 'distinct_count',
  },
  'f.failed_25m': {
    keyword: 'f.failed_25m',
    key: 'customer.id',
    window: 25,
    self: false,
    types: ['LOGIN'],
    agg: 'count',
    filter: 'login_failed',
  },
  'f.last_memo': {
    keyword: 'f.last_memo',
    key: 'account_id',
    self: false,
    types: ['TRANSFER'],
    agg: 'last_memo',
    sinceTypes: ['TRANSFER'],
  },
  'f.last_out_memo': {
    keyword: 'f.last_out_memo',
    key: 'account_id',
    self: false,
    types: ['TRANSFER', 'MFS_CASHOUT'],
    agg: 'last_out_memo',
    sinceTypes: ['TRANSFER', 'MFS_CASHOUT'],
  },
  'f.last_reset_method': {
    keyword: 'f.last_reset_method',
    key: 'customer.id',
    self: false,
    types: ['PASSWORD_RESET'],
    agg: 'last_reset_method',
    sinceTypes: ['PASSWORD_RESET'],
  },
  'f.mins_since_device_change': {
    keyword: 'f.mins_since_device_change',
    key: 'customer.id',
    self: false,
    types: ['DEVICE_CHANGE'],
    agg: 'mins_since',
    sinceTypes: ['DEVICE_CHANGE'],
  },
  'f.mins_since_fail': {
    keyword: 'f.mins_since_fail',
    key: 'customer.id',
    self: false,
    types: ['LOGIN'],
    agg: 'mins_since',
    sinceTypes: ['LOGIN'],
    filter: 'login_failed',
  },
  'f.mins_since_login': {
    keyword: 'f.mins_since_login',
    key: 'customer.id',
    self: false,
    types: ['LOGIN'],
    agg: 'mins_since',
    sinceTypes: ['LOGIN'],
  },
  'f.mins_since_out': {
    keyword: 'f.mins_since_out',
    key: 'account_id',
    self: false,
    types: OUT_TYPES,
    agg: 'mins_since',
    sinceTypes: ALL_OUT_TYPES,
  },
  'f.mins_since_reset': {
    keyword: 'f.mins_since_reset',
    key: 'customer.id',
    self: false,
    types: ['PASSWORD_RESET'],
    agg: 'mins_since',
    sinceTypes: ['PASSWORD_RESET'],
  },
  'f.mins_since_sim_swap': {
    keyword: 'f.mins_since_sim_swap',
    key: 'customer.id',
    self: false,
    types: ['SIM_SWAP'],
    agg: 'mins_since',
    sinceTypes: ['SIM_SWAP'],
  },
  'f.new_device': {
    keyword: 'f.new_device',
    key: 'customer.id',
    self: false,
    types: ['DEVICE_CHANGE'],
    agg: 'new_device',
    sinceTypes: ['DEVICE_CHANGE'],
  },
  'f.out_cnt_60m': {
    keyword: 'f.out_cnt_60m',
    key: 'account_id',
    window: 60,
    self: false,
    types: OUT_TYPES,
    agg: 'count',
  },
  'f.out_new_sum_90m': {
    keyword: 'f.out_new_sum_90m',
    key: 'account_id',
    window: 90,
    self: false,
    types: ['TRANSFER'],
    agg: 'sum_amount',
    filter: 'transfer_new_cp',
  },
  'f.out_sum_30m_inc': {
    keyword: 'f.out_sum_30m_inc',
    key: 'account_id',
    window: 30,
    self: true,
    types: OUT_TYPES,
    agg: 'sum_amount',
  },
  'f.payers_60m': {
    keyword: 'f.payers_60m',
    key: 'counterparty.account_id',
    window: 60,
    self: false,
    types: ['TRANSFER'],
    agg: 'distinct_count',
  },
  'f.senders_15m': {
    keyword: 'f.senders_15m',
    key: 'counterparty.account_id',
    window: 15,
    self: true,
    types: ['TRANSFER'],
    agg: 'distinct_count',
  },
  'f.senders_to_cp_60m': {
    keyword: 'f.senders_to_cp_60m',
    key: 'counterparty.account_id',
    window: 60,
    self: true,
    types: ['TRANSFER'],
    agg: 'distinct_count',
  },
  'f.small_card_10m': {
    keyword: 'f.small_card_10m',
    key: 'card_id',
    window: 10,
    self: false,
    types: ['CARD_TXN'],
    agg: 'count',
    filter: 'amount_at_most_100',
  },
  'f.tr_max_60m': {
    keyword: 'f.tr_max_60m',
    key: 'account_id',
    window: 60,
    self: false,
    types: ['TRANSFER'],
    agg: 'max_amount',
  },
};

/* ------------------------------------------------------------------ */
/* Parameterised features (RL §2 "Features")                           */
/* ------------------------------------------------------------------ */

/** `f.out_count_{N}m` — N is 10, 15, 20, 25 or 30. */
export const OUT_COUNT_N = [10, 15, 20, 25, 30] as const;

/** `f.out_sum_{N}m` — N is 15, 30, 60 or 90. */
export const OUT_SUM_N = [15, 30, 60, 90] as const;

/** `f.failed_logins_{N}m` — N is 20, 30, 45 or 60. */
export const FAILED_LOGINS_N = [20, 30, 45, 60] as const;

function paramSpec(
  keyword: string,
  kind: 'out_count' | 'out_sum' | 'failed_logins',
  n: number,
): FeatureSpec {
  if (kind === 'out_count') {
    return {
      keyword,
      key: 'account_id',
      window: n,
      self: false,
      types: OUT_TYPES,
      agg: 'count',
    };
  }
  if (kind === 'out_sum') {
    return {
      keyword,
      key: 'account_id',
      window: n,
      self: false,
      types: OUT_TYPES,
      agg: 'sum_amount',
    };
  }
  return {
    keyword,
    key: 'customer.id',
    window: n,
    self: false,
    types: ['LOGIN'],
    agg: 'count',
    filter: 'login_failed',
  };
}

/**
 * Resolve a feature keyword to its spec, expanding parameterised keywords.
 * Returns undefined for an unknown or disallowed keyword — an undefined fact.
 */
export function resolveFeature(keyword: string): FeatureSpec | undefined {
  const direct = FEATURES[keyword];
  if (direct) return direct;

  const m = /^f\.(out_count|out_sum|failed_logins)_(\d+)m$/.exec(keyword);
  if (!m) return undefined;
  const kind = m[1] as 'out_count' | 'out_sum' | 'failed_logins';
  const n = Number(m[2]);
  const allowed =
    kind === 'out_count' ? OUT_COUNT_N : kind === 'out_sum' ? OUT_SUM_N : FAILED_LOGINS_N;
  if (!(allowed as readonly number[]).includes(n)) return undefined;
  return paramSpec(keyword, kind, n);
}

/* ------------------------------------------------------------------ */
/* Built-in facts (RL §1.5)                                            */
/* ------------------------------------------------------------------ */

export const BUILTIN_FACTS: Record<string, BuiltinSpec> = {
  'account.balance': { keyword: 'account.balance', appliesTo: 'money_out' },
  'txn.hour': { keyword: 'txn.hour', appliesTo: 'money_out' },
  'txn.geo_is_home': { keyword: 'txn.geo_is_home', appliesTo: 'money_out_with_geo' },
  'txn.amount_pct_of_monthly_avg': {
    keyword: 'txn.amount_pct_of_monthly_avg',
    appliesTo: 'money_out',
  },
  'counterparty.is_new': { keyword: 'counterparty.is_new', appliesTo: 'transfer' },
  'counterparty.first_seen_days': {
    keyword: 'counterparty.first_seen_days',
    appliesTo: 'transfer',
  },
  'counterparty.confirmed_fraud': {
    keyword: 'counterparty.confirmed_fraud',
    appliesTo: 'transfer',
  },
  'counterparty.mins_since_beneficiary_add': {
    keyword: 'counterparty.mins_since_beneficiary_add',
    appliesTo: 'transfer',
  },
};

export function isBuiltinFact(keyword: string): boolean {
  return Object.prototype.hasOwnProperty.call(BUILTIN_FACTS, keyword);
}

/** Is this keyword something the engine can compute at all? */
export function isKnownFact(keyword: string): boolean {
  if (isBuiltinFact(keyword)) return true;
  if (resolveFeature(keyword)) return true;
  return keyword.startsWith('event.');
}

/**
 * The six features the table marks "The current event also counts if it qualifies."
 * Verified against RL §2 "Features" — see SPEC_NOTES.md §3.4.
 */
export const SELF_COUNTING_FEATURES = [
  'f.agents_90m',
  'f.card_max_120m',
  'f.cp_senders_30m',
  'f.out_sum_30m_inc',
  'f.senders_15m',
  'f.senders_to_cp_60m',
];
