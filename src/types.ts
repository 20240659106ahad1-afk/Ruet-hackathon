/**
 * Shared types for the Night Watch rule engine.
 *
 * Spec references are to `tools/ps.txt` (Problem Statement) and `tools/rl.txt`
 * (Rule Language). See SPEC_NOTES.md for the full digest and the ambiguity log.
 */

export type Decision = 'APPROVE' | 'HOLD' | 'DECLINE' | 'ACK';

export type FraudReason =
  | 'ACCOUNT_TAKEOVER'
  | 'MULE_ACTIVITY'
  | 'SOCIAL_ENGINEERING_SCAM'
  | 'CARD_TESTING'
  | 'DORMANT_REACTIVATION'
  | 'NONE';

export type SystemReason =
  | 'ACCOUNT_FROZEN'
  | 'INSUFFICIENT_FUNDS'
  | 'HOLD_CAPACITY_EXCEEDED';

export type ReasonCode = FraudReason | SystemReason;

export type Action = { type: 'FREEZE'; account_id: string };

export interface RuleFacts {
  [factName: string]: unknown;
}

export interface ResponseBody {
  decision: Decision;
  reason_codes: ReasonCode[];
  matched_rules: string[];
  actions: Action[];
  balance_after?: number | null;
  facts?: RuleFacts;
  explanation?: string;
}

export interface ErrorBody {
  error: string;
}

/** HTTP status + body, as returned by the /decide handler. */
export interface HttpReply {
  status: number;
  body: ResponseBody | ErrorBody;
}

/* ------------------------------------------------------------------ */
/* Event types                                                         */
/* ------------------------------------------------------------------ */

export type EventType =
  | 'SESSION_START'
  | 'SESSION_END'
  | 'RULES_UPDATE'
  | 'ANALYST_VERDICT'
  | 'LOGIN'
  | 'SIM_SWAP'
  | 'DEVICE_CHANGE'
  | 'PASSWORD_RESET'
  | 'BENEFICIARY_ADD'
  | 'TRANSFER'
  | 'MFS_CASHOUT'
  | 'CARD_TXN'
  | 'BILL_PAY'
  | 'SALARY_CREDIT'
  | 'REMITTANCE_IN';

export const EVENT_TYPES: readonly EventType[] = [
  'SESSION_START',
  'SESSION_END',
  'RULES_UPDATE',
  'ANALYST_VERDICT',
  'LOGIN',
  'SIM_SWAP',
  'DEVICE_CHANGE',
  'PASSWORD_RESET',
  'BENEFICIARY_ADD',
  'TRANSFER',
  'MFS_CASHOUT',
  'CARD_TXN',
  'BILL_PAY',
  'SALARY_CREDIT',
  'REMITTANCE_IN',
];

/** PS §10.1 — only these two bring money in. */
export const MONEY_IN_TYPES: readonly EventType[] = ['SALARY_CREDIT', 'REMITTANCE_IN'];

/** PS §10.1 — every other amount-carrying type takes money out. */
export const MONEY_OUT_TYPES: readonly EventType[] = [
  'TRANSFER',
  'MFS_CASHOUT',
  'CARD_TXN',
  'BILL_PAY',
];

export interface CustomerBlock {
  id: string;
  segment: string;
  age_band: string;
  account_age_days: number;
  last_active_days: number;
  avg_monthly_out: number;
  home_geo: string;
}

export interface CounterpartyBlock {
  account_id: string;
  bank: string;
  name: string;
  first_seen: string | null;
}

export interface MerchantBlock {
  id: string;
  category: string;
  country: string;
}

export interface BeneficiaryBlock {
  account_id: string;
  bank: string;
  name: string;
}

export interface AccountConfig {
  account_id: string;
  customer_id: string;
  balance: number;
}

export interface SessionConfig {
  night_start: string;
  night_end: string;
  hold_capacity_per_hour: number;
  gap_timeout_ms: number;
  accounts: AccountConfig[];
  rules: Ruleset;
}

/** RL §1.2 — what you receive. */
export interface RawRule {
  id: string;
  priority: number;
  enabled: boolean;
  text: string;
}

export interface Ruleset {
  version: string;
  default: { decision: Decision; reason: FraudReason };
  rules: RawRule[];
}

/* ------------------------------------------------------------------ */
/* The event as received (fields are loosely typed until validated)   */
/* ------------------------------------------------------------------ */

export interface NightWatchEvent {
  session_id: string;
  seq: number;
  type: EventType;
  ts: string;
  received_at: string;
  customer?: CustomerBlock;
  account_id?: string;
  amount?: number;
  rail?: string;
  device_id?: string;
  geo?: string;
  counterparty?: CounterpartyBlock;
  merchant?: MerchantBlock;
  beneficiary?: BeneficiaryBlock;
  agent_id?: string;
  card_id?: string;
  entry_mode?: string;
  biller_category?: string;
  source?: string;
  source_country?: string;
  success?: boolean;
  old_device_id?: string;
  new_device_id?: string;
  method?: string;
  ref_seq?: number;
  verdict?: string;
  config?: SessionConfig;
  rules?: Ruleset;
  [extra: string]: unknown;
}

/* ------------------------------------------------------------------ */
/* Compiled rule representation (RL §1.1)                              */
/* ------------------------------------------------------------------ */

export type Operator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in'
  | 'contains_any'
  | 'is_missing';

export type Literal = string | number | boolean | null | Array<string | number | boolean>;

export interface LeafCondition {
  fact: string;
  op: Operator;
  value?: Literal;
}

export interface AllCondition {
  all: Condition[];
}

export interface AnyCondition {
  any: Condition[];
}

export interface NotCondition {
  not: Condition;
}

export type Condition = LeafCondition | AllCondition | AnyCondition | NotCondition;

export interface CompiledRule {
  id: string;
  when: Condition;
  then: {
    decision: Decision;
    reason: FraudReason;
    freeze: boolean;
  };
  stop: boolean;
  /** Every fact keyword this rule reads (for building the `facts` object). */
  reads: string[];
  priority: number;
}

/** A ruleset that compiled successfully, plus the default to fall back on. */
export interface CompiledRuleset {
  version: string;
  default: { decision: Decision; reason: FraudReason };
  rules: CompiledRule[];
  /** Union of fact keywords read by enabled rules — drives the `facts` object. */
  reads: string[];
  /** Rule id -> enabled flag. A disabled rule is skipped completely (RL §1.2). */
  enabledById: Record<string, boolean>;
}
