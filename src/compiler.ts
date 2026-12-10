/**
 * Rule-language compiler: spoken English -> condition tree (RL §1, §1.7).
 *
 * Design
 * ------
 * The desk's wording is free but its *meaning* is fixed, and §1.7 pins down the conventions.
 * So the parser works on a normalised token stream and, at every point, prefers the longest
 * phrase it recognises from a fixed lexicon:
 *
 *   1. Split the text into a condition part and an outcome part, using the decision word.
 *   2. Parse the outcome part with the fixed outcome vocabulary.
 *   3. Parse the condition part with a recursive-descent parser over *phrase tokens*.
 *      Multi-word operators ("or less", "no more than", "is one of") are recognised as
 *      single tokens, so "60 minutes ago or less" never gets split on its internal "or".
 *   4. Build a leaf by matching the phrase before the operator against the keyword table.
 *      A phrase that matches nothing becomes a leaf on an *undefined* fact, which is
 *      always missing (RL §1.6 item 5) — never a 422 (SPEC_NOTES.md A66).
 *
 * The parser is deterministic and pure: no network, no model.
 */

import type {
  CompiledRule,
  CompiledRuleset,
  Condition,
  Decision,
  FraudReason,
  Literal,
  Operator,
  RawRule,
  Ruleset,
} from './types';
import { collectFacts } from './evaluator';
import { resolveFeature } from './keywords';

/* ------------------------------------------------------------------ */
/* Normalisation                                                        */
/* ------------------------------------------------------------------ */

/** Lower-case, NFC, unify quotes, collapse whitespace. */
export function normalise(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ------------------------------------------------------------------ */
/* Outcome vocabulary                                                   */
/* ------------------------------------------------------------------ */

const DECISION_WORDS: Array<{ word: string; decision: Decision }> = [
  { word: 'approve', decision: 'APPROVE' },
  { word: 'hold', decision: 'HOLD' },
  { word: 'decline', decision: 'DECLINE' },
];

const REASON_PHRASES: Array<{ phrase: string; reason: FraudReason }> = [
  { phrase: 'social engineering scam', reason: 'SOCIAL_ENGINEERING_SCAM' },
  { phrase: 'dormant reactivation', reason: 'DORMANT_REACTIVATION' },
  { phrase: 'account takeover', reason: 'ACCOUNT_TAKEOVER' },
  { phrase: 'mule activity', reason: 'MULE_ACTIVITY' },
  { phrase: 'card testing', reason: 'CARD_TESTING' },
  { phrase: 'no fraud reason', reason: 'NONE' },
];

const FREEZE_PHRASE = 'freeze the account';
const STOP_PHRASE = "don't check any further rules";
const CONTINUE_PHRASE = 'keep checking the rest';

export class CompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompileError';
  }
}

/* ------------------------------------------------------------------ */
/* Lexicon                                                              */
/* ------------------------------------------------------------------ */

/**
 * Operator phrases, longest first. (RL §1.7 "Boundaries", "Not and missing", "Lists")
 */
interface OperatorLexeme {
  phrase: string;
  op: Operator;
  kind: 'value' | 'list';
}

const OPERATOR_LEXICON: OperatorLexeme[] = [
  { phrase: 'is missing or null', op: 'is_missing', kind: 'value' },
  { phrase: 'is not equal to', op: 'neq', kind: 'value' },
  { phrase: 'is something other than', op: 'neq', kind: 'value' },
  { phrase: 'is none of these', op: 'not_in', kind: 'list' },
  { phrase: 'contains any of these', op: 'contains_any', kind: 'list' },
  { phrase: 'is one of', op: 'in', kind: 'list' },
  { phrase: 'is none of', op: 'not_in', kind: 'list' },
  { phrase: 'no more than', op: 'lte', kind: 'value' },
  { phrase: 'at least', op: 'gte', kind: 'value' },
  { phrase: 'at most', op: 'lte', kind: 'value' },
  { phrase: 'or more', op: 'gte', kind: 'value' },
  { phrase: 'or less', op: 'lte', kind: 'value' },
  { phrase: 'more than', op: 'gt', kind: 'value' },
  { phrase: 'less than', op: 'lt', kind: 'value' },
  { phrase: 'is equal to', op: 'eq', kind: 'value' },
  { phrase: 'equals', op: 'eq', kind: 'value' },
  { phrase: 'under', op: 'lt', kind: 'value' },
];

/** Group openers. (RL §1.7 "Grouping") */
const GROUP_LEXICON: Array<{ phrase: string; kind: 'all' | 'any' }> = [
  { phrase: 'all of these', kind: 'all' },
  { phrase: 'any one of these', kind: 'any' },
  { phrase: 'both', kind: 'all' },
  { phrase: 'either', kind: 'any' },
];

/**
 * Filler phrases that carry no meaning and may appear before a real condition.
 * "on top of both of those either ..." -> the desk is referring back to what it just said.
 */
const FILLER_PHRASES = [
  'on top of both of those',
  'on top of those',
  'in addition to both of those',
  'along with both of those',
  'besides both of those',
];

/** Words that carry no meaning and are dropped when matching keyword aliases. */
/**
 * Filler words: they carry no meaning at all and are dropped when matching keyword
 * aliases. Words like "they" and "have" are kept, because they are part of the phrase
 * the desk actually says.
 */
const FILLER_WORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'that', 'this', 'these', 'those', 'it', 'its',
  'at', 'for', 'from', 'with', 'by', 'be', 'been', 'is', 'are', 'was', 'were',
  'has', 'have', 'had', 'do', 'does', 'did', 'as', 'and', 'or', 'not', 'any',
  'all', 'some', 'there', 'their', 'his', 'her', 'they', 'them', 'we',
]);

/* ------------------------------------------------------------------ */
/* Keyword aliases — the "meanings" the desk uses for each keyword.    */
/* ------------------------------------------------------------------ */

/**
 * Each entry maps a keyword to the phrases that may express it.
 *
 * Matching runs on the normalised token sequence with every word kept, so the aliases
 * are written in exactly the words the desk uses. The longest match wins.
 */
const KEYWORD_ALIASES: Array<{ keyword: string; aliases: string[] }> = [
  /* --- built-in facts --- */
  {
    keyword: 'account.balance',
    aliases: [
      'available balance of the account',
      'available balance of account_id',
      'the available balance of the account',
      'account balance',
      'available balance',
      'balance of the account',
      'balance',
    ],
  },
  { keyword: 'txn.hour', aliases: ['hour of the event', 'hour of the day', 'hour'] },
  {
    keyword: 'txn.geo_is_home',
    aliases: [
      'event was made in the home district of the customer',
      'event was made at the home district of the customer',
      'geo is the home geo of the customer',
      'event happened in the home area of the customer',
      'customer was at home',
      'it happened at home',
    ],
  },
  {
    keyword: 'txn.amount_pct_of_monthly_avg',
    aliases: [
      'amount as a percentage of the average monthly outgoing amount of the customer',
      'percentage of the average monthly outgoing amount',
      'amount in percent of the average monthly outgoing amount',
    ],
  },
  {
    keyword: 'counterparty.is_new',
    aliases: [
      'transfer to a payee they have never paid before',
      'transfer to a payee this customer has never paid before',
      'payee is a payee the customer has never paid before',
      'payee is one the customer has never paid before',
      'customer has never paid this payee before',
      'customer has never paid the payee before',
      'payee is new',
      'payee is a new payee',
      'counterparty is new',
      'this is a new payee',
      'it is a new payee',
      'payee they have never paid before',
      'payee this customer has never paid before',
      'never paid this payee before',
      'never paid the payee before',
    ],
  },
  {
    keyword: 'counterparty.first_seen_days',
    aliases: [
      'number of days since the customer first paid the payee',
      'days since the customer first paid the payee',
      'number of days ago the customer first paid the payee',
    ],
  },  {
    keyword: 'counterparty.confirmed_fraud',
    aliases: [
      'payee is a confirmed fraudster',
      'payee has been confirmed as a fraudster',
      'counterparty is a confirmed fraudster',
      'payee is confirmed as a fraudster',
    ],
  },
  {
    keyword: 'counterparty.mins_since_beneficiary_add',
    aliases: [
      'minutes since the payee was added as a beneficiary',
      'number of minutes since the customer added the payee as a beneficiary',
      'minutes since the payee was added to the beneficiaries',
    ],
  },

  /* --- event fields --- */
  { keyword: 'event.amount', aliases: ['amount'] },
  { keyword: 'event.rail', aliases: ['transfer rail', 'rail'] },
  { keyword: 'event.memo', aliases: ['memo'] },
  { keyword: 'event.geo', aliases: ['event geo', 'geo'] },
  { keyword: 'event.device_id', aliases: ['device'] },
  { keyword: 'event.card_id', aliases: ['card'] },
  { keyword: 'event.agent_id', aliases: ['mfs agent', 'agent'] },
  { keyword: 'event.entry_mode', aliases: ['entry mode'] },
  { keyword: 'event.biller_category', aliases: ['biller category', 'kind of bill'] },
  { keyword: 'event.merchant.category', aliases: ['merchant category'] },
  { keyword: 'event.merchant.country', aliases: ['merchant country'] },
  { keyword: 'event.merchant.id', aliases: ['merchant'] },
  { keyword: 'event.customer.segment', aliases: ['customer segment', 'segment'] },
  { keyword: 'event.customer.age_band', aliases: ['customer age band', 'age band'] },
  {
    keyword: 'event.customer.home_geo',
    aliases: ['home district of the customer', 'home geo of the customer'],
  },
  {
    keyword: 'event.customer.account_age_days',
    aliases: ['age of the account in days', 'account age in days'],
  },
  {
    keyword: 'event.customer.last_active_days',
    aliases: ['days since the customer was last active', 'last active days'],
  },
  {
    keyword: 'event.customer.avg_monthly_out',
    aliases: [
      'average monthly outgoing amount of the customer',
      'average monthly outgoing amount',
    ],
  },

  /* --- features: minutes since --- */
  {
    keyword: 'f.mins_since_sim_swap',
    aliases: [
      "customer's latest sim swap was",
      'customer latest sim swap was',
      "customer's latest sim swap",
      'customer latest sim swap',
      'latest sim swap was',
      'latest sim swap',
      'sim swap was',
      'minutes since the latest sim swap',
      'minutes since the sim swap',
      'number of minutes since the sim swap',
      'minutes since the customer swapped the sim',
      "customer's sim was swapped",
      'customer sim was swapped',
      'their sim was swapped',
      'sim was swapped',
      "customer's sim",
      'their sim',
    ],
  },
  {
    keyword: 'f.mins_since_login',
    aliases: [
      'minutes since the latest successful login',
      'minutes since the last successful login',
      'number of minutes since the last successful login',
    ],
  },
  {
    keyword: 'f.mins_since_fail',
    aliases: [
      'minutes since the latest failed login',
      'minutes since the last failed login',
      'number of minutes since the last failed login',
    ],
  },
  {
    keyword: 'f.mins_since_out',
    aliases: [
      'minutes since the latest outgoing payment',
      'minutes since the last outgoing payment',
      'number of minutes since the last outgoing payment',
    ],
  },
  {
    keyword: 'f.mins_since_reset',
    aliases: [
      'minutes since the latest password reset',
      'minutes since the last password reset',
      'number of minutes since the last password reset',
    ],
  },
  {
    keyword: 'f.mins_since_device_change',
    aliases: [
      'minutes since the latest device change',
      'minutes since the last device change',
      'number of minutes since the last device change',
    ],
  },
  {
    keyword: 'f.last_memo',
    aliases: ['memo of the latest transfer', 'last memo', 'latest transfer memo'],
  },
  {
    keyword: 'f.last_out_memo',
    aliases: [
      'memo of the latest outgoing payment',
      'last outgoing memo',
      'latest outgoing memo',
    ],
  },
  {
    keyword: 'f.last_reset_method',
    aliases: [
      'method of the latest password reset',
      'last reset method',
      'latest reset method',
    ],
  },
  { keyword: 'f.new_device', aliases: ['new device'] },
];

/* ------------------------------------------------------------------ */
/* Tokenising                                                           */
/* ------------------------------------------------------------------ */

type TokenKind = 'word' | 'number' | 'quoted' | 'punct';

/** Exported for the test corpus and for debugging. */
export interface Token {
  kind: TokenKind;
  /** Normalised text (for words: lower-cased; for quoted: the verbatim value). */
  text: string;
  /** For numbers: the numeric value. */
  num?: number;
  /** The original source slice. */
  raw: string;
}

/** Exported for the test corpus and for debugging. */
export function tokenise(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Quoted literal — "Cash", "GROCERY". Keep verbatim, including Bangla.
    if (ch === '"' || ch === '“' || ch === '”') {
      const start = i;
      const close = ch === '"' ? '"' : '”';
      i++;
      let value = '';
      while (i < text.length && text[i] !== close) {
        value += text[i];
        i++;
      }
      if (i < text.length) i++;
      tokens.push({ kind: 'quoted', text: value, raw: text.slice(start, i) });
      continue;
    }

    // Number — digits with an optional leading '-'.
    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(text[i + 1] ?? ''))) {
      const start = i;
      if (ch === '-') i++;
      while (i < text.length && /[0-9]/.test(text[i])) i++;
      const raw = text.slice(start, i);
      tokens.push({ kind: 'number', text: raw, num: Number(raw), raw });
      continue;
    }

    // Punctuation.
    if (ch === ',' || ch === ':' || ch === ';' || ch === '(' || ch === ')') {
      tokens.push({ kind: 'punct', text: ch, raw: ch });
      i++;
      continue;
    }

    // Word.
    const start = i;
    while (
      i < text.length &&
      !/[\s,;:()"]/.test(text[i]) &&
      !/[“”]/.test(text[i]) &&
      text[i] !== '-'
    ) {
      i++;
    }
    if (i === start) {
      i++;
      continue;
    }
    const word = text.slice(start, i);
    tokens.push({ kind: 'word', text: normalise(word), raw: word });
  }

  return tokens;
}

/**
 * The normalised form of a token run: lower-cased, all words kept.
 *
 * Keyword aliases are written in exactly this form, so the desk's wording is matched
 * faithfully (RL §1.7 "Names": everything is named by its meaning).
 */
function bare(tokens: Token[]): string {
  return tokens
    .filter((t) => t.kind === 'word')
    .map((t) => t.text)
    .join(' ');
}

/** Every contiguous sub-run of `tokens`, longest first. */
function subRuns(tokens: Token[]): Token[][] {
  const runs: Token[][] = [];
  for (let start = 0; start < tokens.length; start++) {
    for (let end = tokens.length; end > start; end--) {
      runs.push(tokens.slice(start, end));
    }
  }
  return runs;
}

/* ------------------------------------------------------------------ */
/* Spoken enum values (RL §1.7 "Published enum values")                */
/* ------------------------------------------------------------------ */

const SPOKEN_ENUMS: Array<{ re: RegExp; value: string }> = [
  { re: /^NPSB$/, value: 'NPSB' },
  { re: /^BEFTN$/, value: 'BEFTN' },
  { re: /^RTGS$/, value: 'RTGS' },
  { re: /^INTERNAL$/, value: 'INTERNAL' },
  { re: /^students?$/, value: 'STUDENT' },
  { re: /^salaried( employees?)?$/, value: 'SALARIED' },
  { re: /^business( customers?)?$/, value: 'BUSINESS' },
  { re: /^elderly( customers?)?$/, value: 'ELDERLY' },
  { re: /^expat famil(y|ies)$/, value: 'EXPAT_FAMILY' },
  { re: /^general( customers?)?$/, value: 'GENERAL' },
  { re: /^aged 60 or more$/, value: '60+' },
  { re: /^aged 46 to 59$/, value: '46-59' },
  { re: /^aged 36 to 45$/, value: '36-45' },
  { re: /^aged 26 to 35$/, value: '26-35' },
  { re: /^aged 18 to 25$/, value: '18-25' },
  { re: /^online$/, value: 'ONLINE' },
  { re: /^pos$/, value: 'POS' },
  { re: /^fraud$/, value: 'FRAUD' },
  { re: /^legit$/, value: 'LEGIT' },
];

/** Words that may sit between a number and its unit; they carry no meaning. */
const UNIT_WORDS = new Set(['taka', 'minutes', 'minute', 'times', 'time', 'days', 'day']);

/* ------------------------------------------------------------------ */
/* Splitting the text into condition and outcome                       */
/* ------------------------------------------------------------------ */

/**
 * Split the text into the condition part and the outcome part.
 *
 * The outcome may come first ("Decline it as an account takeover when ...") or last
 * ("If ..., then decline it as an account takeover"). The outcome always contains a
 * decision word *and* at least one of: a reason phrase, the freeze phrase, a stop
 * phrase or a continue phrase.
 *
 * When the decision word comes first, the outcome is the leading sentence and the
 * condition is the rest; the outcome's own trailing stop/continue sentence stays with
 * the outcome.
 */
export function splitOutcome(text: string): { condition: string; outcome: string } {
  const lower = normalise(text);

  const outcomeMarkerAt = (from: number): boolean => {
    const tail = lower.slice(from);
    return (
      REASON_PHRASES.some((r) => tail.includes(r.phrase)) ||
      tail.includes(FREEZE_PHRASE) ||
      tail.includes(STOP_PHRASE) ||
      tail.includes(CONTINUE_PHRASE)
    );
  };

  // Every decision word position.
  const candidates: number[] = [];
  for (const { word } of DECISION_WORDS) {
    const re = new RegExp(`\\b${word}\\b`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(lower)) !== null) candidates.push(m.index);
  }
  candidates.sort((a, b) => a - b);

  if (candidates.length === 0) {
    throw new CompileError('no decision word found in rule text');
  }

  // Find the decision word that starts the outcome: the first one whose tail contains an
  // outcome marker.
  let cut = candidates.find((at) => outcomeMarkerAt(at));

  if (cut === undefined) {
    // No marker after a decision word. The last decision word is the outcome's.
    cut = candidates[candidates.length - 1];
    return {
      condition: text.slice(0, cut).trim(),
      outcome: text.slice(cut).trim(),
    };
  }

  if (cut === 0) {
    // Outcome-first: "Decline it as an account takeover and freeze the account when
    // three things come together: <condition>. Once that matches, don't check any
    // further rules."
    //
    // The condition starts at the cue word ("when", "if", "whenever") that introduces
    // it, and ends before the trailing stop/continue sentence.
    const after = lower.slice(cut);

    const stopAt = after.lastIndexOf(STOP_PHRASE);
    const keepAt = after.lastIndexOf(CONTINUE_PHRASE);
    const stopIndex = Math.max(stopAt, keepAt);

    // The cue word that introduces the condition.
    const cue = /(\bwhen\b|\bwhenever\b|\bif\b)/.exec(after);
    if (!cue) {
      throw new CompileError('outcome-first rule without a condition cue');
    }

    // The trailing sentence may introduce the stop/continue clause with its own words
    // ("Once that matches, don't check any further rules."). The condition ends at the
    // end of the sentence before that clause, which is the last full stop before it.
    let conditionEnd = stopIndex === -1 ? text.length : cut + stopIndex;
    if (stopIndex !== -1) {
      const beforeStop = text.slice(cut, conditionEnd);
      const lastFullStop = beforeStop.lastIndexOf('.');
      if (lastFullStop !== -1) conditionEnd = cut + lastFullStop;
    }

    // The condition runs from the cue to the stop/continue sentence.
    const condition = text.slice(cut + cue.index, conditionEnd).trim();

    // The outcome is the decision clause plus the trailing stop/continue sentence.
    const outcome =
      stopIndex === -1
        ? text.slice(cut).trim()
        : `${text.slice(cut, cut + cue.index).trim()} ${text.slice(cut + stopIndex).trim()}`.trim();

    return { condition, outcome };
  }

  return {
    // Drop the cue word that joins the condition to the outcome ("..., then ...").
    condition: stripTrailingThen(text.slice(0, cut).trim()),
    outcome: text.slice(cut).trim(),
  };
}

/**
 * Remove a trailing "then" (with its comma) from a condition fragment. The desk says
 * "If <condition>, then <outcome>"; the cue word belongs to neither part.
 */
function stripTrailingThen(condition: string): string {
  return condition.replace(/,?\s*\bthen\s*$/i, '').trim();
}

/**
 * Remove the cue word that introduces a condition ("if", "when", "whenever"). The cue
 * belongs to the sentence, not to the condition it introduces.
 */
function stripLeadingCue(condition: string): string {
  return condition.replace(/^\s*(?:if|when|whenever)\b\s*/i, '').trim();
}

/* ------------------------------------------------------------------ */
/* Outcome parsing                                                      */
/* ------------------------------------------------------------------ */

interface ParsedOutcome {
  decision: Decision;
  reason: FraudReason;
  freeze: boolean;
  stop: boolean;
}

export function parseOutcome(outcomeText: string): ParsedOutcome {
  const lower = normalise(outcomeText);

  let decision: Decision | undefined;
  let decisionAt = Number.POSITIVE_INFINITY;
  for (const { word, decision: dec } of DECISION_WORDS) {
    const m = new RegExp(`\\b${word}\\b`).exec(lower);
    if (m && m.index < decisionAt) {
      decisionAt = m.index;
      decision = dec;
    }
  }
  if (!decision) throw new CompileError(`no decision word in outcome: ${outcomeText}`);

  let reason: FraudReason = 'NONE';
  let reasonAt = Number.POSITIVE_INFINITY;
  for (const { phrase, reason: r } of REASON_PHRASES) {
    const m = lower.indexOf(phrase);
    if (m !== -1 && m < reasonAt) {
      reasonAt = m;
      reason = r;
    }
  }
  if (reason === 'NONE' && !lower.includes('no fraud reason')) {
    throw new CompileError(`no reason phrase in outcome: ${outcomeText}`);
  }

  const freeze = lower.includes(FREEZE_PHRASE);
  const stop = lower.includes(STOP_PHRASE);

  return { decision, reason, freeze, stop };
}

/* ------------------------------------------------------------------ */
/* Condition parsing                                                    */
/* ------------------------------------------------------------------ */

/** Exported for the test corpus and for debugging. */
export type Phrase =
  | { kind: 'word'; text: string; raw: string }
  | { kind: 'number'; num: number; raw: string }
  | { kind: 'quoted'; text: string; raw: string }
  | { kind: 'punct'; text: string; raw: string }
  | { kind: 'op'; op: Operator; valueKind: 'value' | 'list'; raw: string }
  | { kind: 'group'; group: 'all' | 'any'; raw: string }
  | { kind: 'and'; raw: string }
  | { kind: 'or'; raw: string };

/**
 * Convert the token stream into a stream of phrases, where multi-word operators and
 * group openers become single tokens.
 *
 * Exported for the test corpus and for debugging.
 */
export function toPhrases(tokens: Token[]): Phrase[] {
  const phrases: Phrase[] = [];
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i];

    // Try to match a multi-word operator or group opener at position i.
    let matched = false;
    for (let end = tokens.length; end > i; end--) {
      const run = tokens.slice(i, end);
      if (!run.every((t) => t.kind === 'word')) continue;
      const text = run.map((t) => t.text).join(' ');

      // "both of those" / "either of those" refers back to what was just said; it is
      // not a group opener. Stop the search here so the shorter "both" does not match.
      if (text === 'both of those' || text === 'either of those') break;

      const op = OPERATOR_LEXICON.find((o) => o.phrase === text);
      if (op) {
        phrases.push({ kind: 'op', op: op.op, valueKind: op.kind, raw: text });
        i = end;
        matched = true;
        break;
      }

      const group = GROUP_LEXICON.find((g) => g.phrase === text);
      if (group) {
        phrases.push({ kind: 'group', group: group.kind, raw: text });
        i = end;
        matched = true;
        break;
      }
    }
    if (matched) continue;

    if (token.kind === 'word') {
      // "it is not the case that ..." -> a negation marker.
      if (
        token.text === 'it' &&
        tokens[i + 1]?.text === 'is' &&
        tokens[i + 2]?.text === 'not'
      ) {
        phrases.push({ kind: 'word', text: 'not', raw: 'not' });
        i += 3;
        continue;
      }
      if (token.text === 'and') {
        phrases.push({ kind: 'and', raw: 'and' });
        i++;
        continue;
      }
      if (token.text === 'or') {
        phrases.push({ kind: 'or', raw: 'or' });
        i++;
        continue;
      }
    }

    if (token.kind === 'number') {
      phrases.push({ kind: 'number', num: token.num as number, raw: token.raw });
    } else if (token.kind === 'quoted') {
      phrases.push({ kind: 'quoted', text: token.text, raw: token.raw });
    } else if (token.kind === 'punct') {
      phrases.push({ kind: 'punct', text: token.text, raw: token.raw });
    } else {
      phrases.push({ kind: 'word', text: token.text, raw: token.raw });
    }
    i++;
  }

  return phrases;
}

class Parser {
  private phrases: Phrase[];
  private pos = 0;

  constructor(phrases: Phrase[]) {
    this.phrases = phrases;
  }

  peek(offset = 0): Phrase | undefined {
    return this.phrases[this.pos + offset];
  }

  next(): Phrase | undefined {
    return this.phrases[this.pos++];
  }

  atEnd(): boolean {
    return this.pos >= this.phrases.length;
  }

  /** Parse a full condition. "and" binds tighter than "or". */
  parseCondition(): Condition {
    const alternatives: Condition[] = [this.parseConjunction()];

    while (!this.atEnd() && this.peek()?.kind === 'or') {
      this.next();
      alternatives.push(this.parseConjunction());
    }

    if (alternatives.length === 1) return alternatives[0];
    return { any: alternatives };
  }

  /** Skip over separating punctuation (commas, colons) between conditions. */
  private skipSeparators(): void {
    while (!this.atEnd()) {
      const phrase = this.peek()!;
      if (phrase.kind === 'punct' && (phrase.text === ',' || phrase.text === ':')) {
        this.next();
        continue;
      }
      break;
    }
  }

  /** Skip filler phrases that carry no meaning. */
  private skipFiller(): void {
    for (;;) {
      this.skipSeparators();
      if (this.atEnd()) return;
      const start = this.pos;
      const words: string[] = [];
      let end = start;
      while (end < this.phrases.length) {
        const phrase = this.phrases[end];
        if (phrase.kind !== 'word') break;
        words.push(phrase.text);
        end++;
      }
      const text = words.join(' ');
      if (FILLER_PHRASES.includes(text)) {
        this.pos = end;
        continue;
      }
      return;
    }
  }

  private parseConjunction(): Condition {
    this.skipSeparators();
    const conjuncts: Condition[] = [this.parseUnit()];

    for (;;) {
      this.skipSeparators();
      if (!this.atEnd() && this.peek()?.kind === 'and') {
        this.next();
        conjuncts.push(this.parseUnit());
        continue;
      }
      break;
    }

    if (conjuncts.length === 1) return conjuncts[0];
    return { all: conjuncts };
  }

  private parseUnit(): Condition {
    this.skipFiller();
    const phrase = this.peek();
    if (!phrase) throw new CompileError('unexpected end of condition');

    // "it is not the case that <group>" -> not over that group. The negation is said
    // once over the whole group it covers (RL §1.7 "Not and missing").
    if (
      phrase.kind === 'word' &&
      phrase.text === 'it' &&
      this.looksLikeNotTheCase()
    ) {
      this.next(); // "it"
      this.next(); // "is"
      this.next(); // "not"
      this.next(); // "the"
      this.next(); // "case"
      const that = this.peek();
      if (that?.kind === 'word' && that.text === 'that') this.next();
      return { not: this.parseConjunction() };
    }

    // "not <unit>" -> not over that unit.
    if (phrase.kind === 'word' && phrase.text === 'not') {
      this.next();
      const that = this.peek();
      if (that?.kind === 'word' && that.text === 'that') this.next();
      return { not: this.parseConjunction() };
    }

    // "both X and Y" / "either X or Y"
    if (phrase.kind === 'group') {
      this.next();
      const kind = phrase.group;
      this.skipSeparators();
      // Each side of the group is a single unit, so that a nested group
      // ("either A or both B and C") keeps its own structure.
      const first = this.parseUnit();
      this.skipSeparators();
      const joiner = this.peek();
      if (joiner?.kind === 'and' || joiner?.kind === 'or') this.next();
      this.skipSeparators();
      const second = this.parseUnit();
      return kind === 'all' ? { all: [first, second] } : { any: [first, second] };
    }

    // An empty group: "all of an empty list of conditions are met, which is always
    // true". An empty "all" is true; an empty list of values is never true (RL §1.4).
    const emptyGroup = this.findEmptyGroup();
    if (emptyGroup) return emptyGroup;

    // A spoken list: "three things: A, B, C" / "three things come together: A, B, C"
    // The list opener may be preceded by a cue word ("when") and followed by
    // "come together".
    const listStart = this.findListOpener();
    if (listStart !== -1) {
      this.pos = listStart;
      this.next(); // the count word
      this.next(); // "things" / "conditions"
      // "come together" may follow.
      let after = this.peek();
      if (after?.kind === 'word' && after.text === 'come') {
        this.next();
        after = this.peek();
        if (after?.kind === 'word' && after.text === 'together') this.next();
      }
      const colon = this.peek();
      if (colon?.kind === 'punct' && colon.text === ':') this.next();
      const items = this.parseListItems();
      return items.length === 1 ? items[0] : { all: items };
    }

    return this.parseLeaf();
  }

  /**
   * Find the index of the count word that opens a spoken list, skipping any cue words
   * and "come together" that precede it. Returns -1 if there is no list.
   */
  private findListOpener(): number {
    for (let i = this.pos; i < this.phrases.length; i++) {
      const phrase = this.phrases[i];
      if (phrase.kind !== 'word') {
        if (i === this.pos) continue;
        return -1;
      }
      if (/^(one|two|three|four|five|six|seven|eight|nine|ten)$/.test(phrase.text)) {
        const next = this.phrases[i + 1];
        if (next?.kind === 'word' && (next.text === 'things' || next.text === 'conditions')) {
          return i;
        }
        return -1;
      }
      // Skip the cue words that may precede the list.
      if (phrase.text === 'when' || phrase.text === 'whenever' || phrase.text === 'if') continue;
      if (phrase.text === 'come' || phrase.text === 'together') continue;
      return -1;
    }
    return -1;
  }

  /** Parse a comma-separated list of conditions. */
  private parseListItems(): Condition[] {
    const items: Condition[] = [];
    for (;;) {
      // An item may be introduced by "and" ("A, B, and either C or D").
      while (!this.atEnd() && this.peek()?.kind === 'and') this.next();
      this.skipSeparators();
      if (this.atEnd()) break;

      items.push(this.parseUnit());
      const token = this.peek();
      if (!token) break;
      if (token.kind === 'punct' && (token.text === ',' || token.text === ':')) {
        this.next();
        continue;
      }
      break;
    }
    return items;
  }

  /**
   * Parse a leaf: collect phrases up to the next structural boundary, then build
   * the condition from them.
   */
  private parseLeaf(): Condition {
    this.skipFiller();
    const collected: Phrase[] = [];
    let parenDepth = 0;

    while (!this.atEnd()) {
      const phrase = this.peek()!;

      if (phrase.kind === 'punct') {
        if (phrase.text === '(') parenDepth++;
        else if (phrase.text === ')') parenDepth = Math.max(0, parenDepth - 1);
      }

      // Only a top-level "or"/"and" ends the leaf. An "or" inside a parenthetical
      // list ("transfers, MFS cash-outs, card payments or bill payments") is part of
      // the phrase.
      if (parenDepth === 0) {
        if (phrase.kind === 'and' || phrase.kind === 'or') break;
        // A comma ends the leaf only when it separates two conditions. The commas
        // inside a list of literals ("is one of "A", "B"") belong to the operator's
        // value, so they are only a boundary when the leaf holds no list operator.
        if (phrase.kind === 'punct' && (phrase.text === ',' || phrase.text === ':')) {
          if (!this.leafHoldsListOperator(collected)) break;
        }
        if (phrase.kind === 'group') break;
        if (phrase.kind === 'word' && phrase.text === 'not' && collected.length > 0) break;
      }

      collected.push(phrase);
      this.next();
    }

    if (collected.length === 0) {
      throw new CompileError('empty condition');
    }

    // A parameterised count feature whose phrase embeds the comparison. This must be
    // tried on the *whole* leaf, before the operator splits it — "1 or more outgoing
    // payments ... in the 10 minutes before this one" carries its own comparison.
    const countFeature = matchCountFeature(collected);
    if (countFeature) return countFeature;

    return buildLeaf(collected);
  }

  /**
   * True when the phrases collected so far already contain a list operator
   * ("is one of", "is none of", "contains any of these"). Such an operator's value
   * is a comma-separated list, so the commas after it are part of the value.
   */
  private leafHoldsListOperator(collected: Phrase[]): boolean {
    return collected.some((p) => p.kind === 'op' && p.valueKind === 'list');
  }

  /**
   * True when the parser sits on the phrase "it is not the case that". The words are
   * checked as they appear, so "it is not the count of X" is not mistaken for it.
   */
  private looksLikeNotTheCase(): boolean {
    const words = ['is', 'not', 'the', 'case', 'that'];
    for (let i = 0; i < words.length; i++) {
      const p = this.peek(i);
      if (!p || p.kind !== 'word' || p.text !== words[i]) return false;
    }
    return true;
  }

  /**
   * Detect "all of an empty list of conditions are met, which is always true". An
   * empty "all" is true and an empty "any" is false (RL §1.3).
   */
  private findEmptyGroup(): Condition | undefined {
    const words = this.wordsAhead(8);
    if (!words) return undefined;

    const isAll = words[0] === 'all';
    const isAny = words[0] === 'any';
    if (!isAll && !isAny) return undefined;

    // "all of an empty list of conditions are met" / "any of an empty list ..."
    if (words[1] !== 'of' || words[2] !== 'an' || words[3] !== 'empty' || words[4] !== 'list') {
      return undefined;
    }

    // Consume the phrase up to and including "list".
    for (let i = 0; i < 5; i++) this.next();
    return isAll ? { all: [] } : { any: [] };
  }

  /** The next few words, or undefined when a non-word comes first. */
  private wordsAhead(count: number): string[] | undefined {
    const words: string[] = [];
    for (let i = 0; i < count; i++) {
      const p = this.peek(i);
      if (!p || p.kind !== 'word') return undefined;
      words.push(p.text);
    }
    return words;
  }
}

/* ------------------------------------------------------------------ */
/* Leaf construction                                                    */
/* ------------------------------------------------------------------ */

/** Does this phrase run describe a parameterised count feature? */
function matchCountFeature(phrases: Phrase[]): Condition | undefined {
  const text = phrases.map((p) => p.raw).join(' ').toLowerCase();

  /**
   * Build a count-feature leaf. A window the keyword table does not allow is an
   * undefined fact, never a real one, so such a match is rejected here (RL §1.6 item 5).
   */
  const countLeaf = (keyword: string, value: number): Condition | undefined =>
    resolveFeature(keyword) ? { fact: keyword, op: 'gte', value } : undefined;

  // "the customer has failed to log in 2 or more times in the 45 minutes before this event"
  let m =
    /customer has failed to log in (\d+) or more times in the (\d+) minutes before (this|the) (event|one)/.exec(
      text,
    );
  if (m) return countLeaf(`f.failed_logins_${m[2]}m`, Number(m[1]));

  // "the customer has failed to log in 2 times in the 45 minutes before this event"
  m = /customer has failed to log in (\d+) times in the (\d+) minutes before (this|the) (event|one)/.exec(
    text,
  );
  if (m) return countLeaf(`f.failed_logins_${m[2]}m`, Number(m[1]));

  // "the account has already sent 1 or more outgoing payments (...) in the 10 minutes
  //  before this one"
  m =
    /account has already sent (\d+) or more outgoing payments.*?in the (\d+) minutes before (this|the) one/.exec(
      text,
    );
  if (m) return countLeaf(`f.out_count_${m[2]}m`, Number(m[1]));

  // "the account has already sent 1 outgoing payment in the 10 minutes before this one"
  m =
    /account has already sent (\d+) outgoing payment.*?in the (\d+) minutes before (this|the) one/.exec(
      text,
    );
  if (m) return countLeaf(`f.out_count_${m[2]}m`, Number(m[1]));

  // "this account already made at least 1 outgoing payment (...) in the 10 minutes
  //  before this one"
  m =
    /account already made (?:at least )?(\d+) outgoing payment.*?in the (\d+) minutes before (this|the) one/.exec(
      text,
    );
  if (m) return countLeaf(`f.out_count_${m[2]}m`, Number(m[1]));

  // "the account has already made 1 outgoing payment in the 10 minutes before this one"
  m =
    /account has already made (\d+) outgoing payment.*?in the (\d+) minutes before (this|the) one/.exec(
      text,
    );
  if (m) return countLeaf(`f.out_count_${m[2]}m`, Number(m[1]));

  // "the account has already made at least 1 outgoing payment in the 10 minutes
  //  before this one"
  m =
    /account has already made at least (\d+) outgoing payment.*?in the (\d+) minutes before (this|the) one/.exec(
      text,
    );
  if (m) return countLeaf(`f.out_count_${m[2]}m`, Number(m[1]));

  // "the number of outgoing payments in the 10 minutes before this one is 2 or more"
  m =
    /number of outgoing payments.*?in the (\d+) minutes before (this|the) (one|event) is (\d+) or more/.exec(
      text,
    );
  if (m) return countLeaf(`f.out_count_${m[1]}m`, Number(m[4]));

  // "the number of outgoing payments in the 10 minutes before this one is 2"
  m =
    /number of outgoing payments.*?in the (\d+) minutes before (this|the) (one|event) is (\d+)(?! or more)/.exec(
      text,
    );
  if (m) return countLeaf(`f.out_count_${m[1]}m`, Number(m[4]));

  // "the number of outgoing payments (...) in the 10 minutes before this one"
  m = /number of outgoing payments.*?in the (\d+) minutes before (this|the) (one|event)/.exec(text);
  if (m) return countLeaf(`f.out_count_${m[1]}m`, 1);

  // "the number of outgoing payments in the 10 minutes before this one"
  m = /number of outgoing payments in the (\d+) minutes before (this|the) (one|event)/.exec(text);
  if (m) return countLeaf(`f.out_count_${m[1]}m`, 1);

  // "the number of failed logins of the customer in the 45 minutes before this event"
  m = /number of failed logins of the customer in the (\d+) minutes before (this|the) (event|one)/.exec(
    text,
  );
  if (m) return countLeaf(`f.failed_logins_${m[1]}m`, 1);

  return undefined;
}

/** Match a phrase run against the keyword alias table (longest match wins). */
function matchKeyword(phrases: Phrase[]): string | undefined {
  const asTokens = phrases.map((p) => ({
    kind: p.kind === 'word' ? ('word' as const) : p.kind === 'number' ? ('number' as const) : p.kind === 'quoted' ? ('quoted' as const) : ('punct' as const),
    text: p.kind === 'word' ? p.text : p.kind === 'quoted' ? p.text : '',
    raw: p.raw,
  }));

  let best: { keyword: string; length: number } | undefined;

  for (const run of subRuns(asTokens)) {
    const phrase = bare(run);
    if (!phrase) continue;
    for (const entry of KEYWORD_ALIASES) {
      for (const alias of entry.aliases) {
        const a = normalise(alias);
        if (phrase === a || phrase.includes(a)) {
          if (!best || a.length > best.length) {
            best = { keyword: entry.keyword, length: a.length };
          }
        }
      }
    }
  }

  return best?.keyword;
}

/** Read the literal(s) that follow an operator. */
function readLiteral(
  phrases: Phrase[],
  from: number,
  kind: 'value' | 'list',
): { value: Literal | undefined; consumed: number } {
  if (kind === 'list') {
    const items: Array<string | number | boolean> = [];
    let i = from;
    // "contains any of these, ignoring case: "A", "B"" — the modifier between the
    // operator phrase and the first literal is not itself a list element.
    while (
      i < phrases.length &&
      !(phrases[i].kind === 'quoted' || phrases[i].kind === 'number')
    ) {
      i++;
    }
    for (; i < phrases.length; i++) {
      const phrase = phrases[i];
      if (phrase.kind === 'punct') continue;
      if (phrase.kind === 'and' || phrase.kind === 'or') break;
      const literal = literalFromPhrase(phrase);
      if (literal === undefined || literal === null) break;
      if (Array.isArray(literal)) break;
      items.push(literal);
    }
    return { value: items, consumed: i };
  }

  let i = from;
  while (i < phrases.length && phrases[i].kind === 'word' && UNIT_WORDS.has((phrases[i] as { text: string }).text)) {
    i++;
  }
  if (i >= phrases.length) return { value: undefined, consumed: from };

  // A spoken enum value can be several words ("aged 60 or more"). Try the longest
  // run of words that matches one, and fall back to the single word.
  if (phrases[i].kind === 'word') {
    const words: string[] = [];
    let j = i;
    while (j < phrases.length && phrases[j].kind === 'word') {
      words.push((phrases[j] as { text: string }).text);
      j++;
    }
    for (let take = words.length; take >= 1; take--) {
      const joined = words.slice(0, take).join(' ');
      const match = SPOKEN_ENUMS.find((c) => c.re.test(joined));
      if (match) return { value: match.value, consumed: i + take };
    }
  }

  const literal = literalFromPhrase(phrases[i]);
  return { value: literal, consumed: i + 1 };
}

/** Convert a phrase to a literal value, or undefined if it is not a literal. */
function literalFromPhrase(phrase: Phrase): Literal | undefined {
  if (phrase.kind === 'quoted') return spokenEnumValue(phrase.text) ?? phrase.text;
  if (phrase.kind === 'number') return phrase.num;
  if (phrase.kind === 'word') {
    if (phrase.text === 'true') return true;
    if (phrase.text === 'false') return false;
    if (phrase.text === 'null') return null;
    return spokenEnumValue(phrase.text) ?? phrase.raw;
  }
  return undefined;
}

/**
 * The canonical value of a spoken enum phrase, or undefined when the phrase is not an
 * enum. A published enum value may be said in plain words, and those words may also
 * appear inside quotes (RL §1.7 "Published enum values").
 */
function spokenEnumValue(text: string): string | undefined {
  for (const candidate of SPOKEN_ENUMS) {
    if (candidate.re.test(text)) return candidate.value;
  }
  return undefined;
}

function slug(text: string): string {
  return normalise(text)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
}

/** Build a condition leaf from a run of phrases. */
function buildLeaf(phrases: Phrase[]): Condition {
  // 1. A parameterised count feature whose phrase embeds the comparison.
  const countFeature = matchCountFeature(phrases);
  if (countFeature) return countFeature;

  // 2. A keyword phrase that carries its own comparison, e.g.
  //    "the customer's latest SIM swap was 60 minutes ago or less".
  //    This must be tried before the operator path, because the operator phrase
  //    ("or less") sits at the end of such a phrase.
  const embedded = matchEmbeddedComparison(phrases);
  if (embedded) return embedded;

  // 3. Find the operator.
  const opIndex = phrases.findIndex((p) => p.kind === 'op');
  if (opIndex !== -1) {
    const op = phrases[opIndex] as Extract<Phrase, { kind: 'op' }>;
    const before = phrases.slice(0, opIndex);
    const fact = matchKeyword(before) ?? matchKeyword(phrases.slice(0, opIndex + 1));
    const factName = fact ?? `undefined.${slug(undefinedFactName(before))}`;

    if (op.op === 'is_missing') {
      return { fact: factName, op: 'is_missing' };
    }

    const literal = readLiteral(phrases, opIndex + 1, op.valueKind);
    if (literal.value === undefined) {
      return { fact: factName, op: 'is_missing' };
    }
    return { fact: factName, op: op.op, value: literal.value };
  }

  // 3b. A standalone "is" before a literal means equality: "the rail is "RTGS"".
  //     "is" is only the equality operator when a literal follows it; otherwise it
  //     is the verb of an embedded comparison ("the amount is 50000 or more").
  const bareIsIndex = phrases.findIndex((p) => p.kind === 'word' && p.text === 'is');
  if (bareIsIndex !== -1) {
    const after = phrases.slice(bareIsIndex + 1);
    const literalPhrase = after.find((p) => literalFromPhrase(p) !== undefined);
    if (literalPhrase) {
      const before = phrases.slice(0, bareIsIndex);
      const fact = matchKeyword(before) ?? matchKeyword(phrases.slice(0, bareIsIndex + 1));
      // A plain word after "is" is only a literal when the phrase before it names a
      // known keyword; otherwise the whole phrase is a bare assertion
      // ("the payee is a confirmed fraudster").
      const isPlainWord = literalPhrase.kind === 'word';
      if (fact || !isPlainWord) {
        const factName = fact ?? `undefined.${slug(undefinedFactName(before))}`;
        const literal = literalFromPhrase(literalPhrase);
        if (literal !== undefined) {
          return { fact: factName, op: 'eq', value: literal };
        }
      }
    }
  }

  // 4. A bare boolean phrase. The desk asserts the fact is true, e.g.
  //    "it's a transfer to a payee they have never paid before" -> counterparty.is_new is true.
  const bareFact = matchKeyword(phrases);
  if (bareFact) {
    return { fact: bareFact, op: 'eq', value: true };
  }

  // 5. Unknown phrase -> an undefined fact, which is always missing. (RL §1.6 item 5)
  return {
    fact: `undefined.${slug(undefinedFactName(phrases))}`,
    op: 'eq',
    value: true,
  };
}

/**
 * The name of an undefined fact. It names the thing the desk asked about, so the
 * leading "if" and the trailing comparison are dropped: "the wobble factor is 3 or
 * more" becomes "wobble_factor".
 */
function undefinedFactName(phrases: Phrase[]): string {
  const words = phrases
    .filter((p) => p.kind === 'word')
    .map((p) => (p as { text: string }).text);

  // The comparison runs from the first number onwards; the noun phrase is before it.
  const firstNumber = phrases.findIndex((p) => p.kind === 'number');
  let nounWords =
    firstNumber === -1
      ? words
      : phrases
          .slice(0, firstNumber)
          .filter((p) => p.kind === 'word')
          .map((p) => (p as { text: string }).text);

  const cleaned = nounWords.filter((w) => !['if', 'is', 'was', 'were', 'are', 'the', 'a', 'an'].includes(w));
  // A trailing verb belongs to the comparison, not to the thing being asked about.
  while (
    cleaned.length > 0 &&
    ['is', 'was', 'were', 'are'].includes(cleaned[cleaned.length - 1])
  ) {
    cleaned.pop();
  }
  const name = cleaned.join(' ');
  return name || phrases.map((p) => p.raw).join(' ');
}

/**
 * Handle phrases like "the customer's latest SIM swap was 60 minutes ago or less",
 * where the comparison follows the keyword phrase.
 *
 * The keyword phrase is the run before the verb ("was"/"is"/"were"/"are"); the number and
 * the bound are found in the run after it.
 */
function matchEmbeddedComparison(phrases: Phrase[]): Condition | undefined {
  // An explicit operator lexeme in the phrase decides the bound. Without this, a
  // phrase such as "the amount is under 50000 Taka" would fall through to the
  // default bound instead of the one the desk said.
  const explicitOp = phrases.find(
    (p): p is Extract<Phrase, { kind: 'op' }> => p.kind === 'op' && p.valueKind === 'value',
  );

  // Find the verb that introduces the comparison. The keyword phrase may itself end
  // with a verb ("the customer's latest sim swap was"), so try every verb position
  // and take the first that yields a keyword.
  for (let verbIndex = 1; verbIndex < phrases.length; verbIndex++) {
    const verb = phrases[verbIndex];
    if (verb.kind !== 'word') continue;
    if (!['was', 'is', 'were', 'are'].includes(verb.text)) continue;

    const keywordPhrases = phrases.slice(0, verbIndex);
    if (keywordPhrases.length === 0) continue;

    const fact = matchKeyword(keywordPhrases);
    if (!fact) continue;

    // The tail: a number, optional unit, optional "ago", optional bound.
    const tail = phrases.slice(verbIndex + 1);
    const numberPhrase = tail.find((p) => p.kind === 'number');
    if (!numberPhrase) continue;

    const tailText = tail.map((p) => p.raw).join(' ').toLowerCase();
    let op: Operator = 'lte';
    if (explicitOp) {
      op = explicitOp.op;
    } else if (tailText.includes('or more') || tailText.includes('at least')) op = 'gte';
    else if (tailText.includes('no more than') || tailText.includes('at most')) op = 'lte';
    else if (tailText.includes('more than')) op = 'gt';
    else if (tailText.includes('less than')) op = 'lt';
    else if (tailText.includes('or less')) op = 'lte';

    return { fact, op, value: numberPhrase.num };
  }

  return undefined;
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

export function compileRule(raw: RawRule): CompiledRule {
  const { condition: conditionText, outcome } = splitOutcome(raw.text);
  const condition = stripLeadingCue(conditionText);
  const parsed = parseOutcome(outcome);

  const phrases = toPhrases(tokenise(condition));
  const parser = new Parser(phrases);
  const when = parser.parseCondition();

  return {
    id: raw.id,
    when,
    then: {
      decision: parsed.decision,
      reason: parsed.reason,
      freeze: parsed.freeze,
    },
    stop: parsed.stop,
    reads: [...collectFacts(when)],
    priority: raw.priority,
  };
}

/** Compile a whole ruleset. Throws CompileError if any rule cannot be compiled. */
export function compileRuleset(ruleset: Ruleset): CompiledRuleset {
  const compiled: CompiledRule[] = [];
  const reads = new Set<string>();
  const enabledById: Record<string, boolean> = {};

  for (const raw of ruleset.rules) {
    const rule = compileRule(raw);
    compiled.push(rule);
    enabledById[raw.id] = raw.enabled !== false;
    if (raw.enabled !== false) {
      for (const fact of rule.reads) reads.add(fact);
    }
  }

  // Evaluation order: lower priority first, ties broken by id ascending code-point. (RL §1.2)
  compiled.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return {
    version: ruleset.version,
    default: ruleset.default,
    rules: compiled,
    reads: [...reads],
    enabledById,
  };
}

/** Cache compiled rulesets by rule-text hash (RL §1.8: compile once, reuse). */
const compileCache = new Map<string, CompiledRuleset>();

export function compileRulesetCached(ruleset: Ruleset): CompiledRuleset {
  const key = rulesetFingerprint(ruleset);
  const cached = compileCache.get(key);
  if (cached) return cached;
  const compiled = compileRuleset(ruleset);
  compileCache.set(key, compiled);
  return compiled;
}

function rulesetFingerprint(ruleset: Ruleset): string {
  const parts = [
    ruleset.version,
    ruleset.default?.decision ?? '',
    ruleset.default?.reason ?? '',
    ...ruleset.rules.map((r) => `${r.id}|${r.priority}|${r.enabled}|${r.text}`),
  ];
  return parts.join('\n');
}
