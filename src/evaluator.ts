/**
 * Condition-tree evaluation (RL §1.3, §1.4).
 *
 * The load-bearing rule (RL §1.4, boxed note):
 *
 *   "For every operator except `is_missing`, the leaf is false if the fact is missing, null,
 *    or of a type the operator or value does not accept. This includes neq and not_in.
 *    A surrounding not then turns that false into true, and that is intended."
 *
 * So the leaf is a three-way answer in practice: `true`, `false`, or "missing" — but a
 * missing fact always yields `false` at the leaf, and `not` flips that `false` to `true`.
 */

import type { Condition, Literal } from './types';

/** A fact value that is absent from the fact map. */
export const MISSING = Symbol('missing');

export type FactValue = unknown | typeof MISSING;

export function isMissing(value: FactValue): boolean {
  return value === MISSING || value === null || value === undefined;
}

function typeOfValue(value: unknown): 'string' | 'number' | 'boolean' | 'object' {
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'object';
}

/** NFC-normalise + lower-case (RL §1.4 `contains_any`). */
export function normaliseForContains(text: string): string {
  return text.normalize('NFC').toLowerCase();
}

function compareValues(op: string, fact: unknown, value: Literal): boolean {
  switch (op) {
    case 'eq':
      // "Strings are compared exactly: case-sensitive, no trimming."
      // Booleans are not numbers (RL §1.4).
      if (typeof fact === 'number' && typeof value === 'number') return fact === value;
      if (typeof fact === 'boolean' && typeof value === 'boolean') return fact === value;
      if (typeof fact === 'string' && typeof value === 'string') return fact === value;
      return false;
    case 'neq':
      if (typeof fact === 'number' && typeof value === 'number') return fact !== value;
      if (typeof fact === 'boolean' && typeof value === 'boolean') return fact !== value;
      if (typeof fact === 'string' && typeof value === 'string') return fact !== value;
      return false;
    case 'gt':
      return typeof fact === 'number' && typeof value === 'number' && fact > value;
    case 'gte':
      return typeof fact === 'number' && typeof value === 'number' && fact >= value;
    case 'lt':
      return typeof fact === 'number' && typeof value === 'number' && fact < value;
    case 'lte':
      return typeof fact === 'number' && typeof value === 'number' && fact <= value;
    case 'in':
      if (!Array.isArray(value)) return false;
      // "In in and not_in, an element of a different type never equals the fact."
      return value.some((element) => {
        if (typeof fact === 'number' && typeof element === 'number') return fact === element;
        if (typeof fact === 'boolean' && typeof element === 'boolean') return fact === element;
        if (typeof fact === 'string' && typeof element === 'string') return fact === element;
        return false;
      });
    case 'not_in':
      if (!Array.isArray(value)) return false;
      return !value.some((element) => {
        if (typeof fact === 'number' && typeof element === 'number') return fact === element;
        if (typeof fact === 'boolean' && typeof element === 'boolean') return fact === element;
        if (typeof fact === 'string' && typeof element === 'string') return fact === element;
        return false;
      });
    case 'contains_any':
      if (!Array.isArray(value) || typeof fact !== 'string') return false;
      const haystack = normaliseForContains(fact);
      return value.some((element) => {
        if (typeof element !== 'string') return false;
        // "an empty-string element matches any present string"
        return haystack.includes(normaliseForContains(element));
      });
    default:
      return false;
  }
}

/**
 * Evaluate a leaf.
 *
 * `is_missing` is the one operator that reads a missing fact as true.
 * Every other operator is false when the fact is missing/null.
 */
export function evaluateLeaf(
  factName: string,
  op: string,
  value: Literal | undefined,
  facts: Record<string, FactValue>,
): boolean {
  const raw = Object.prototype.hasOwnProperty.call(facts, factName)
    ? facts[factName]
    : MISSING;

  if (op === 'is_missing') {
    return isMissing(raw);
  }

  if (isMissing(raw)) return false;

  if (op === 'eq' || op === 'neq') {
    // Strict typing: a fact and a value of different types never compare equal,
    // and neq against a mismatched type is ALSO false (not true) — the leaf is
    // false because the comparison "does not accept" the type.
    if (typeOfValue(raw) !== typeOfValue(value)) {
      // `neq` with a type mismatch is false, per RL §1.4's type-strictness note:
      // "a rule that says 'whether the payee is new equals the number 1' never matches".
      return false;
    }
  }

  return compareValues(op, raw, value as Literal);
}

export function evaluateCondition(
  condition: Condition,
  facts: Record<string, FactValue>,
): boolean {
  if ('all' in condition) {
    // "An empty all is true."
    return condition.all.every((child) => evaluateCondition(child, facts));
  }
  if ('any' in condition) {
    // "An empty any is false."
    return condition.any.some((child) => evaluateCondition(child, facts));
  }
  if ('not' in condition) {
    return !evaluateCondition(condition.not, facts);
  }
  return evaluateLeaf(condition.fact, condition.op, condition.value, facts);
}

/** Collect every fact keyword referenced by a condition tree. */
export function collectFacts(condition: Condition, into: Set<string> = new Set()): Set<string> {
  if ('all' in condition) {
    for (const child of condition.all) collectFacts(child, into);
  } else if ('any' in condition) {
    for (const child of condition.any) collectFacts(child, into);
  } else if ('not' in condition) {
    collectFacts(condition.not, into);
  } else {
    into.add(condition.fact);
  }
  return into;
}
