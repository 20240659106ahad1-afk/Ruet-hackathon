/**
 * The compiler test corpus.
 *
 * Every case pairs a rule text with the exact condition tree it must compile to,
 * plus the outcome. Together they cover:
 *   - every phrasing convention in Rule Language §1.7
 *   - every operator in §1.4
 *   - every keyword family in §2
 *   - the tricky precedence cases
 *
 * The rule text is built from a condition phrase and the outcome helper, so the text
 * under test and the expected outcome can never drift apart.
 */

import type { Condition, Decision, FraudReason, Operator, RawRule } from '../src/types';

export interface CompilerCase {
  name: string;
  text: string;
  when: Condition;
  decision: Decision;
  reason: FraudReason;
  freeze?: boolean;
  stop?: boolean;
}

export const leaf = (fact: string, op: Operator, value?: unknown): Condition =>
  ({ fact, op, value } as Condition);

export const all = (...children: Condition[]): Condition => ({ all: children });
export const any = (...children: Condition[]): Condition => ({ any: children });
export const not = (child: Condition): Condition => ({ not: child });

/** The outcome tail that means "this rule does not stop the chain". */
const KEEP = ', and keep checking the rest.';
/** The outcome tail that means "this rule ends the chain". */
const STOP = ", and don't check any further rules.";

const DECLINE = 'decline it';
const HOLD = 'hold it for the analysts';
const APPROVE = 'approve it';

const ATO = 'as an account takeover';
const MULE = 'as mule activity';
const SE_SCAM = 'as a social engineering scam';
const CARD_TEST = 'as card testing';
const DORMANT = 'as a dormant reactivation';
const NO_REASON = 'with no fraud reason';

/**
 * Build the outcome tail of a rule. Per RL §1.7 the freeze is said explicitly when
 * it is on, and the stop / keep-checking tail is always said.
 */
const outcome = (
  decision: string,
  reason: string,
  freeze: boolean,
  stop: boolean,
): string =>
  decision + ' ' + reason + (freeze ? ', freeze the account' : '') + (stop ? STOP : KEEP);

/** Build a raw rule for the corpus. */
export const rawRule = (text: string, id = 'R-TEST', priority = 10): RawRule => ({
  id,
  priority,
  enabled: true,
  text,
});

interface CaseSpec {
  name: string;
  /** The condition, as the desk says it. */
  condition: string;
  when: Condition;
  decision: Decision;
  reason: FraudReason;
  freeze?: boolean;
  stop?: boolean;
  /** Say the outcome before the condition instead of after it. */
  outcomeFirst?: boolean;
}

const SPECS: CaseSpec[] = [
  /* ---------------------------------------------------------------- */
  /* Operators: every one in RL §1.4                                    */
  /* ---------------------------------------------------------------- */
  {
    name: 'gte via "or more"',
    condition: 'the amount is 50000 Taka or more',
    when: leaf('event.amount', 'gte', 50000),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: true,
  },
  {
    name: 'gte via "at least"',
    condition: 'the amount is at least 50000 Taka',
    when: leaf('event.amount', 'gte', 50000),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'lte via "or less"',
    condition: 'the minutes since the latest SIM swap is 60 or less',
    when: leaf('f.mins_since_sim_swap', 'lte', 60),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: true,
  },
  {
    name: 'lte via "no more than"',
    condition: 'the amount is no more than 50000 Taka',
    when: leaf('event.amount', 'lte', 50000),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'lte via "at most"',
    condition: 'the amount is at most 50000 Taka',
    when: leaf('event.amount', 'lte', 50000),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'gt via "more than"',
    condition: 'the amount is more than 50000 Taka',
    when: leaf('event.amount', 'gt', 50000),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'lt via "less than"',
    condition: 'the amount is less than 50000 Taka',
    when: leaf('event.amount', 'lt', 50000),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'eq via "is equal to"',
    condition: 'the rail is equal to "RTGS"',
    when: leaf('event.rail', 'eq', 'RTGS'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'eq via "equals"',
    condition: 'the rail equals "RTGS"',
    when: leaf('event.rail', 'eq', 'RTGS'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'eq via a bare "is"',
    condition: 'the rail is "RTGS"',
    when: leaf('event.rail', 'eq', 'RTGS'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'neq via "is not equal to"',
    condition: 'the rail is not equal to "RTGS"',
    when: leaf('event.rail', 'neq', 'RTGS'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'neq via "is something other than"',
    condition: 'the rail is something other than "RTGS"',
    when: leaf('event.rail', 'neq', 'RTGS'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'in via "is one of"',
    condition: 'the rail is one of "NPSB", "BEFTN"',
    when: leaf('event.rail', 'in', ['NPSB', 'BEFTN']),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'not_in via "is none of"',
    condition: 'the rail is none of "NPSB", "BEFTN"',
    when: leaf('event.rail', 'not_in', ['NPSB', 'BEFTN']),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'not_in via "is none of these"',
    condition: 'the rail is none of these: "NPSB", "BEFTN"',
    when: leaf('event.rail', 'not_in', ['NPSB', 'BEFTN']),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'contains_any via "contains any of these"',
    condition: 'the memo contains any of these, ignoring case: "Cash", "Bonus"',
    when: leaf('event.memo', 'contains_any', ['Cash', 'Bonus']),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'is_missing via "is missing or null"',
    condition: 'the available balance is missing or null',
    when: leaf('account.balance', 'is_missing'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },

  /* ---------------------------------------------------------------- */
  /* Grouping and precedence (RL §1.7 "Grouping")                      */
  /* ---------------------------------------------------------------- */
  {
    name: '"both X and Y" -> all',
    condition:
      'both the amount is 50000 Taka or more and the rail is "RTGS"',
    when: all(leaf('event.amount', 'gte', 50000), leaf('event.rail', 'eq', 'RTGS')),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: '"either X or Y" -> any',
    condition:
      'either the amount is 50000 Taka or more or the rail is "RTGS"',
    when: any(leaf('event.amount', 'gte', 50000), leaf('event.rail', 'eq', 'RTGS')),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: '"A and B and C" -> flat all',
    condition:
      'the amount is 50000 Taka or more and the rail is "RTGS" and the geo is "Dhaka"',
    when: all(
      leaf('event.amount', 'gte', 50000),
      leaf('event.rail', 'eq', 'RTGS'),
      leaf('event.geo', 'eq', 'Dhaka'),
    ),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: '"either A or both B and C" -> any[all[B,C]]',
    condition:
      'either the amount is 50000 Taka or more or both the rail is "RTGS" and the geo is "Dhaka"',
    when: any(
      leaf('event.amount', 'gte', 50000),
      all(leaf('event.rail', 'eq', 'RTGS'), leaf('event.geo', 'eq', 'Dhaka')),
    ),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: '"A and either B or C" -> all[A, any[B,C]]',
    condition:
      'the amount is 50000 Taka or more and either the rail is "RTGS" or the geo is "Dhaka"',
    when: all(
      leaf('event.amount', 'gte', 50000),
      any(leaf('event.rail', 'eq', 'RTGS'), leaf('event.geo', 'eq', 'Dhaka')),
    ),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'negation over a group -> not',
    condition: 'it is not the case that the amount is 50000 Taka or more',
    when: not(leaf('event.amount', 'gte', 50000)),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'negation over a conjunction -> not[all]',
    condition:
      'it is not the case that the amount is 50000 Taka or more and the rail is "RTGS"',
    when: not(all(leaf('event.amount', 'gte', 50000), leaf('event.rail', 'eq', 'RTGS'))),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: '"all of these: A, B" -> all',
    condition: 'all of these: the amount is 50000 Taka or more, the rail is "RTGS"',
    when: all(leaf('event.amount', 'gte', 50000), leaf('event.rail', 'eq', 'RTGS')),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: '"any one of these: A, B" -> any',
    condition: 'any one of these: the amount is 50000 Taka or more, the rail is "RTGS"',
    when: any(leaf('event.amount', 'gte', 50000), leaf('event.rail', 'eq', 'RTGS')),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'spoken list "two things: A, B" -> all',
    condition: 'two things: the amount is 50000 Taka or more, the rail is "RTGS"',
    when: all(leaf('event.amount', 'gte', 50000), leaf('event.rail', 'eq', 'RTGS')),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'empty list "is one of an empty list of values" -> in []',
    condition: 'the rail is one of an empty list of values, which is never true',
    when: leaf('event.rail', 'in', []),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'empty all is always true',
    condition: 'all of an empty list of conditions are met, which is always true',
    when: { all: [] },
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },

  /* ---------------------------------------------------------------- */
  /* Outcome shape: decision-first and decision-last (RL §1.7)          */
  /* ---------------------------------------------------------------- */
  {
    name: 'outcome-first, condition after "when"',
    condition:
      "three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one.",
    when: all(
      leaf('f.mins_since_sim_swap', 'lte', 60),
      leaf('counterparty.is_new', 'eq', true),
      any(
        leaf('event.amount', 'gte', 50000),
        leaf('f.out_count_10m', 'gte', 1),
      ),
    ),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: true,
    outcomeFirst: true,
  },
  {
    name: 'outcome-first with a "when" cue and a hold',
    condition: 'the amount is 50000 Taka or more',
    when: leaf('event.amount', 'gte', 50000),
    decision: 'HOLD',
    reason: 'ACCOUNT_TAKEOVER',
    stop: false,
    outcomeFirst: true,
  },
  {
    name: 'approve with no fraud reason',
    condition: 'the amount is 50000 Taka or more',
    when: leaf('event.amount', 'gte', 50000),
    decision: 'APPROVE',
    reason: 'NONE',
    stop: false,
  },
  {
    name: 'decline without freeze (freeze not said => false)',
    condition: 'the amount is 50000 Taka or more',
    when: leaf('event.amount', 'gte', 50000),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: false,
    stop: false,
  },
  {
    name: 'mule activity reason',
    condition: 'the amount is 50000 Taka or more',
    when: leaf('event.amount', 'gte', 50000),
    decision: 'DECLINE',
    reason: 'MULE_ACTIVITY',
    freeze: false,
    stop: false,
  },
  {
    name: 'social engineering scam reason',
    condition: 'the amount is 50000 Taka or more',
    when: leaf('event.amount', 'gte', 50000),
    decision: 'DECLINE',
    reason: 'SOCIAL_ENGINEERING_SCAM',
    freeze: false,
    stop: false,
  },
  {
    name: 'card testing reason',
    condition: 'the amount is 50000 Taka or more',
    when: leaf('event.amount', 'gte', 50000),
    decision: 'DECLINE',
    reason: 'CARD_TESTING',
    freeze: false,
    stop: false,
  },
  {
    name: 'dormant reactivation reason',
    condition: 'the amount is 50000 Taka or more',
    when: leaf('event.amount', 'gte', 50000),
    decision: 'DECLINE',
    reason: 'DORMANT_REACTIVATION',
    freeze: false,
    stop: false,
  },

  /* ---------------------------------------------------------------- */
  /* Parameterised features (RL §2 "Features")                          */
  /* ---------------------------------------------------------------- */
  {
    name: 'failed logins 45m with an inline "or more"',
    condition:
      'the customer has failed to log in 2 or more times in the 45 minutes before this event',
    when: leaf('f.failed_logins_45m', 'gte', 2),
    decision: 'HOLD',
    reason: 'ACCOUNT_TAKEOVER',
    stop: false,
  },
  {
    name: 'failed logins 45m with a plain count',
    condition:
      'the customer has failed to log in 2 times in the 45 minutes before this event',
    when: leaf('f.failed_logins_45m', 'gte', 2),
    decision: 'HOLD',
    reason: 'ACCOUNT_TAKEOVER',
    stop: false,
  },
  {
    name: 'outgoing payments count 10m, "has already sent"',
    condition:
      'the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one',
    when: leaf('f.out_count_10m', 'gte', 1),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: true,
  },
  {
    name: 'outgoing payments count 10m, "already made at least"',
    condition:
      'this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one',
    when: leaf('f.out_count_10m', 'gte', 1),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: true,
  },
  {
    name: 'outgoing payments count 30m, "number of outgoing payments"',
    condition: 'the number of outgoing payments in the 30 minutes before this one is 2 or more',
    when: leaf('f.out_count_30m', 'gte', 2),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'a disallowed N is an undefined fact (never matches)',
    condition: 'the number of outgoing payments in the 12 minutes before this one is 2 or more',
    when: leaf('undefined.number_of_outgoing_payments_in', 'is_missing'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },

  /* ---------------------------------------------------------------- */
  /* Keywords (RL §2)                                                    */
  /* ---------------------------------------------------------------- */
  {
    name: 'f.mins_since_sim_swap',
    condition: "the customer's latest SIM swap was 60 minutes ago or less",
    when: leaf('f.mins_since_sim_swap', 'lte', 60),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: true,
  },
  {
    name: 'f.mins_since_sim_swap via "their SIM was swapped"',
    condition: 'their SIM was swapped 60 minutes ago or less',
    when: leaf('f.mins_since_sim_swap', 'lte', 60),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: true,
  },
  {
    name: 'f.mins_since_login',
    condition: 'the minutes since the last successful login is 5 or less',
    when: leaf('f.mins_since_login', 'lte', 5),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'f.mins_since_fail',
    condition: 'the minutes since the last failed login is 5 or less',
    when: leaf('f.mins_since_fail', 'lte', 5),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'f.mins_since_out',
    condition: 'the minutes since the last outgoing payment is 2 or less',
    when: leaf('f.mins_since_out', 'lte', 2),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'f.mins_since_reset',
    condition: 'the minutes since the last password reset is 2 or less',
    when: leaf('f.mins_since_reset', 'lte', 2),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'f.mins_since_device_change',
    condition: 'the minutes since the last device change is 2 or less',
    when: leaf('f.mins_since_device_change', 'lte', 2),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'f.last_memo',
    condition: 'the memo of the latest transfer is "Cash"',
    when: leaf('f.last_memo', 'eq', 'Cash'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'f.last_out_memo',
    condition: 'the memo of the latest outgoing payment is "Cash"',
    when: leaf('f.last_out_memo', 'eq', 'Cash'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'f.last_reset_method',
    condition: 'the method of the latest password reset is "SMS_OTP"',
    when: leaf('f.last_reset_method', 'eq', 'SMS_OTP'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'f.new_device',
    condition: 'the new device is "D-99"',
    when: leaf('f.new_device', 'eq', 'D-99'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'counterparty.is_new as a bare assertion',
    condition: "it's a transfer to a payee they have never paid before",
    when: leaf('counterparty.is_new', 'eq', true),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'counterparty.confirmed_fraud',
    condition: 'the payee is a confirmed fraudster',
    when: leaf('counterparty.confirmed_fraud', 'eq', true),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'counterparty.first_seen_days',
    condition: 'the number of days since the customer first paid the payee is 3 or less',
    when: leaf('counterparty.first_seen_days', 'lte', 3),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'counterparty.mins_since_beneficiary_add',
    condition: 'the minutes since the payee was added as a beneficiary is 5 or less',
    when: leaf('counterparty.mins_since_beneficiary_add', 'lte', 5),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'account.balance',
    condition: 'the available balance is 1000 Taka or less',
    when: leaf('account.balance', 'lte', 1000),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'txn.hour',
    condition: 'the hour of the event is 3 or less',
    when: leaf('txn.hour', 'lte', 3),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'txn.geo_is_home',
    condition: 'it happened at home',
    when: leaf('txn.geo_is_home', 'eq', true),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'txn.amount_pct_of_monthly_avg',
    condition:
      'the amount as a percentage of the average monthly outgoing amount of the customer is 200 or more',
    when: leaf('txn.amount_pct_of_monthly_avg', 'gte', 200),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'event.customer.segment',
    condition: 'the customer segment is "ELDERLY"',
    when: leaf('event.customer.segment', 'eq', 'ELDERLY'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'event.customer.age_band with a spoken enum',
    condition: 'the customer age band is "aged 60 or more"',
    when: leaf('event.customer.age_band', 'eq', '60+'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'event.customer.last_active_days',
    condition: 'the days since the customer was last active is 30 or more',
    when: leaf('event.customer.last_active_days', 'gte', 30),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'event.customer.account_age_days',
    condition: 'the age of the account in days is 10 or less',
    when: leaf('event.customer.account_age_days', 'lte', 10),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'event.merchant.category',
    condition: 'the merchant category is "GROCERY"',
    when: leaf('event.merchant.category', 'eq', 'GROCERY'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'event.entry_mode',
    condition: 'the entry mode is "ONLINE"',
    when: leaf('event.entry_mode', 'eq', 'ONLINE'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'event.biller_category',
    condition: 'the biller category is "ELECTRICITY"',
    when: leaf('event.biller_category', 'eq', 'ELECTRICITY'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'event.agent_id',
    condition: 'the agent is "AG-1"',
    when: leaf('event.agent_id', 'eq', 'AG-1'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'event.card_id',
    condition: 'the card is "CARD-1"',
    when: leaf('event.card_id', 'eq', 'CARD-1'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'event.device_id',
    condition: 'the device is "D-1"',
    when: leaf('event.device_id', 'eq', 'D-1'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },

  /* ---------------------------------------------------------------- */
  /* Quoted literals and types (RL §1.7)                               */
  /* ---------------------------------------------------------------- */
  {
    name: 'a quoted literal keeps its case and spacing',
    condition: 'the memo is "Cash  Withdrawal "',
    when: leaf('event.memo', 'eq', 'Cash  Withdrawal '),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },
  {
    name: 'an unknown phrase compiles to an undefined fact',
    condition: 'the wobble factor is 3 or more',
    when: leaf('undefined.wobble_factor', 'is_missing'),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: false,
  },

  /* ---------------------------------------------------------------- */
  /* The full Night 0 rules                                             */
  /* ---------------------------------------------------------------- */
  {
    name: 'Night 0 R-1 rule',
    condition:
      "the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one",
    when: all(
      leaf('f.mins_since_sim_swap', 'lte', 60),
      leaf('counterparty.is_new', 'eq', true),
      any(
        leaf('event.amount', 'gte', 50000),
        leaf('f.out_count_10m', 'gte', 1),
      ),
    ),
    decision: 'DECLINE',
    reason: 'ACCOUNT_TAKEOVER',
    freeze: true,
    stop: true,
  },
  {
    name: 'Night 0 R-2 rule R-ATO-03',
    condition:
      'the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less',
    when: all(
      leaf('f.failed_logins_45m', 'gte', 2),
      leaf('f.mins_since_sim_swap', 'lte', 60),
    ),
    decision: 'HOLD',
    reason: 'ACCOUNT_TAKEOVER',
    stop: false,
  },
];

/**
 * Turn a spec into the rule text the desk would say. Outcome-last is the default;
 * outcome-first puts the decision before the condition and joins them with "when".
 */
function buildText(spec: CaseSpec): string {
  const decisionWord =
    spec.decision === 'DECLINE'
      ? DECLINE
      : spec.decision === 'HOLD'
        ? HOLD
        : APPROVE;
  const reasonWord =
    spec.reason === 'NONE'
      ? NO_REASON
      : spec.reason === 'ACCOUNT_TAKEOVER'
        ? ATO
        : spec.reason === 'MULE_ACTIVITY'
          ? MULE
          : spec.reason === 'SOCIAL_ENGINEERING_SCAM'
            ? SE_SCAM
            : spec.reason === 'CARD_TESTING'
              ? CARD_TEST
              : DORMANT;

  const tail = outcome(decisionWord, reasonWord, spec.freeze ?? false, spec.stop ?? false);

  if (spec.outcomeFirst) {
    // The outcome comes first; the condition follows "when".
    const freezePart = spec.freeze ? ' and freeze the account' : '';
    const decisionOnly = decisionWord + (spec.reason === 'NONE' ? ' ' + NO_REASON : ' ' + reasonWord);
    const stopPart = spec.stop
      ? " Once that matches, don't check any further rules."
      : ' and keep checking the rest.';
    return decisionOnly + freezePart + ' when ' + spec.condition + '.' + stopPart;
  }

  return 'If ' + spec.condition + ', then ' + tail;
}

export const COMPILER_CASES: CompilerCase[] = SPECS.map((spec) => ({
  name: spec.name,
  text: buildText(spec),
  when: spec.when,
  decision: spec.decision,
  reason: spec.reason,
  freeze: spec.freeze ?? false,
  stop: spec.stop ?? false,
}));
