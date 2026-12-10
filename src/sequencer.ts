/**
 * Per-session ordering, buffering, deduplication and the response cache.
 *
 * Spec (PS §6, §6.2, §8.4):
 *  - "The events of a night may not reach you in the order they happened."
 *  - "The same event may reach you more than once (same seq, same payload). Answer a duplicate
 *     with exactly the response you gave that seq the first time, even if the rules have changed since."
 *  - Gap timeout (config.gap_timeout_ms, 1500 ms): how long to wait for a missing event.
 *  - "A late copy of a dropped event arrives at least 4 s after its slot was given up."
 *
 * State kept per session:
 *  - `nextSeq`      the seq we are waiting for
 *  - `buffer`       events that arrived early, keyed by seq
 *  - `responses`    seq -> the stored response (for duplicate replay)
 *  - `payloads`     seq -> canonical payload (for PAYLOAD_MISMATCH detection)
 *  - `skipped`      seqs that were given up after the gap timeout
 *  - `history`      processed events in seq order (for feature computation)
 */

import { CompiledRuleset, HttpReply, NightWatchEvent, ResponseBody } from './types';
import { HistoryEntry, parseTs } from './features';
import { Ledger, createLedger } from './ledger';
import { ackResponse, decideMoneyEvent, isMoneyIn, isMoneyOut } from './pipeline';
import { compileRulesetCached, CompileError } from './compiler';
import { validateEvent, validateAccounts, ValidationError } from './validate';
import { applyVerdict } from './verdicts';

/** Canonical JSON: key order does not matter, array order does. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
  return JSON.stringify(value) ?? 'null';
}

/**
 * The payload identity used for duplicate detection (SPEC_NOTES.md A12/A63).
 *
 * `received_at` is excluded: a re-stamped resend of the same event is still the same
 * event, and rejecting it as PAYLOAD_MISMATCH would be wrong.
 */
export function payloadFingerprint(event: NightWatchEvent): string {
  const copy: Record<string, unknown> = { ...event };
  delete copy.received_at;
  return canonicalJson(copy);
}

interface StoredResponse {
  status: number;
  body: ResponseBody | { error: string };
}

export interface SessionState {
  sessionId: string;
  /** The seq we are waiting for next. */
  nextSeq: number;
  /** Events that arrived before their turn. */
  buffer: Map<number, NightWatchEvent>;
  /** Fingerprints of buffered events, for PAYLOAD_MISMATCH detection. */
  bufferFingerprints: Map<number, string>;
  /**
   * Fingerprints of the seqs that are being applied right now.
   *
   * A copy that arrives while its original is being applied is a duplicate: it waits
   * for the original's answer instead of being applied a second time.
   */
  inFlight: Map<number, string>;
  /** seq -> stored response, for duplicate replay. */
  responses: Map<number, StoredResponse>;
  /** seq -> payload fingerprint. */
  fingerprints: Map<number, string>;
  /**
   * seq -> the 400 response for an invalid event.
   *
   * An invalid event "does not take its seq's turn" (PS §8.4), so it is NOT in `responses`
   * (a later valid event with the same seq must still be processed). We keep it here only
   * so the request that delivered it gets its 400 back.
   */
  invalidResponses: Map<number, StoredResponse>;
  /** seqs given up after the gap timeout. */
  skipped: Set<number>;
  /** Processed events, in seq order. */
  history: HistoryEntry[];
  ledger: Ledger;
  ruleset: CompiledRuleset | undefined;
  /** The default to use when the ruleset failed to compile (RL §1.8). */
  defaultFallback: { decision: 'APPROVE' | 'HOLD' | 'DECLINE'; reason: string } | undefined;
  holdCapacityPerHour: number;
  gapTimeoutMs: number;
  accountIds: Set<string>;
  /** Timer that gives up on a missing seq. */
  gapTimer: NodeJS.Timeout | undefined;
  /** Requests waiting for a buffered seq to be processed. */
  waiters: Map<number, Array<(reply: HttpReply) => void>>;
  /** Pending waiters for buffered events that are being processed. */
  ended: boolean;
}

const DEFAULT_GAP_TIMEOUT_MS = 1500;
const DEFAULT_HOLD_CAPACITY = 5;

export class SessionManager {
  private sessions = new Map<string, SessionState>();
  /** Per-session serialisation chain. */
  private chains = new Map<string, Promise<unknown>>();

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  get(sessionId: string): SessionState | undefined {
    return this.sessions.get(sessionId);
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  /**
   * Handle one delivery.
   *
   * Returns the HTTP status and body for this request. Duplicate deliveries replay the
   * stored response exactly; buffered deliveries resolve when their turn comes.
   */
  async submit(raw: unknown): Promise<HttpReply> {
    let event: NightWatchEvent;
    try {
      event = validateEvent(raw, (id) => this.sessions.has(id));
    } catch (error) {
      if (error instanceof ValidationError) {
        // "An invalid event (400) changes no state, is not stored, and does not take its seq's turn."
        return { status: 400, body: { error: error.code } };
      }
      throw error;
    }

    return this.processEvent(event);
  }

  /**
   * Serialise the *application* of events to a session's state; different sessions run
   * in parallel.
   *
   * Only the application is serialised. Buffering and the duplicate/stale checks happen
   * outside this chain — otherwise a buffered event waiting for its turn would block the
   * very event that would unblock it, and the night would deadlock.
   */
  private enqueue<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(sessionId) ?? Promise.resolve();
    const next = previous.then(work, work);
    // Keep the chain alive but do not let a rejection poison it.
    this.chains.set(
      sessionId,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  private async processEvent(event: NightWatchEvent): Promise<HttpReply> {
    const sessionId = event.session_id;

    /* --- SESSION_START opens the night --- */
    if (event.type === 'SESSION_START') {
      const existing = this.sessions.get(sessionId);
      if (existing) {
        // A duplicate SESSION_START: same payload -> replay; different payload -> mismatch.
        const fingerprint = payloadFingerprint(event);
        if (existing.fingerprints.get(event.seq) === fingerprint) {
          return existing.responses.get(event.seq) as HttpReply;
        }
        if (existing.fingerprints.has(event.seq)) {
          return { status: 409, body: { error: 'PAYLOAD_MISMATCH' } };
        }
      }
      const config = event.config!;
      const state: SessionState = {
        sessionId,
        nextSeq: event.seq + 1,
        buffer: new Map(),
        bufferFingerprints: new Map(),
        inFlight: new Map(),
        responses: new Map(),
        fingerprints: new Map(),
        invalidResponses: new Map(),
        skipped: new Set(),
        history: [],
        ledger: createLedger(config.accounts),
        ruleset: undefined,
        defaultFallback: undefined,
        holdCapacityPerHour:
          typeof config.hold_capacity_per_hour === 'number'
            ? config.hold_capacity_per_hour
            : DEFAULT_HOLD_CAPACITY,
        gapTimeoutMs:
          typeof config.gap_timeout_ms === 'number' ? config.gap_timeout_ms : DEFAULT_GAP_TIMEOUT_MS,
        accountIds: new Set(config.accounts.map((a) => a.account_id)),
        gapTimer: undefined,
        waiters: new Map(),
        ended: false,
      };
      this.sessions.set(sessionId, state);

      // Compile the opening ruleset (RL §1.8).
      const compileOutcome = this.compileInto(state, config.rules);
      const reply: HttpReply =
        compileOutcome.ok
          ? { status: 200, body: ackResponse() }
          : { status: 422, body: { error: 'COMPILATION_FAILED' } };

      this.store(state, event, reply);
      state.nextSeq = event.seq + 1;
      await this.drain(state);
      return reply;
    }

    const state = this.sessions.get(sessionId);
    if (!state) {
      // validateEvent already catches UNKNOWN_SESSION, but a SESSION_START for another
      // session may have been created in the meantime — re-check.
      return { status: 400, body: { error: 'UNKNOWN_SESSION' } };
    }

    const fingerprint = payloadFingerprint(event);

    /* --- duplicate replay --- */
    const stored = state.responses.get(event.seq);
    if (stored) {
      if (state.fingerprints.get(event.seq) === fingerprint) {
        return { status: stored.status, body: stored.body };
      }
      return { status: 409, body: { error: 'PAYLOAD_MISMATCH' } };
    }

    /* --- a buffered duplicate --- */
    if (state.buffer.has(event.seq)) {
      if (state.bufferFingerprints.get(event.seq) === fingerprint) {
        // Wait for it to be processed, then replay the stored response.
        return this.waitForProcessed(state, event.seq);
      }
      return { status: 409, body: { error: 'PAYLOAD_MISMATCH' } };
    }

    /* --- a duplicate of an event that is being applied right now --- */
    const inFlight = state.inFlight.get(event.seq);
    if (inFlight !== undefined) {
      if (inFlight === fingerprint) {
        // Wait for the original to be applied, then replay its answer.
        return this.waitForProcessed(state, event.seq);
      }
      return { status: 409, body: { error: 'PAYLOAD_MISMATCH' } };
    }

    /* --- a seq that was given up --- */
    if (state.skipped.has(event.seq)) {
      // The night moved past this seq without it. (PS §8.4 STALE_SEQ)
      return { status: 409, body: { error: 'STALE_SEQ' } };
    }

    /* --- a seq we already passed --- */
    if (event.seq < state.nextSeq) {
      // An invalid event already occupied this seq's turn without taking it: a later
      // valid event with the same seq is still accepted. (PS §8.4)
      if (state.invalidResponses.has(event.seq) && !state.responses.has(event.seq)) {
        // fall through and process it
      } else {
        return { status: 409, body: { error: 'STALE_SEQ' } };
      }
    }

    /* --- out of order: buffer it --- */
    state.buffer.set(event.seq, event);
    state.bufferFingerprints.set(event.seq, fingerprint);
    this.ensureGapTimer(state);

    // If this event is exactly the next seq, process straight away.
    if (event.seq === state.nextSeq) {
      await this.drain(state);
      return this.waitForProcessed(state, event.seq);
    }

    // A seq below the cursor whose turn was never taken (an invalid event): reprocess it.
    if (event.seq < state.nextSeq && state.invalidResponses.has(event.seq)) {
      state.invalidResponses.delete(event.seq);
      const reply = this.applyEventSafely(state, event);
      state.responses.set(event.seq, reply);
      state.fingerprints.set(event.seq, fingerprint);
      return reply;
    }

    // Otherwise wait: either the gap closes (the missing seq arrives) or the gap
    // timeout gives up and we process it then.
    return this.waitForProcessed(state, event.seq);
  }

  /** Apply an event, converting an invalid-event signal into a 400 reply. */
  private applyEventSafely(state: SessionState, event: NightWatchEvent): HttpReply {
    try {
      return this.applyEvent(state, event);
    } catch (error) {
      if (error instanceof StaleTurnSignal) {
        return { status: 400, body: { error: error.code } };
      }
      throw error;
    }
  }

  /**
   * Wait until `seq` has a stored response.
   *
   * Resolves with the stored response, or with 409 STALE_SEQ if the seq was given up
   * before it could be processed.
   */
  private waitForProcessed(
    state: SessionState,
    seq: number,
  ): Promise<HttpReply> {
    const immediate = this.lookupResponse(state, seq);
    if (immediate) return Promise.resolve(immediate);

    return new Promise((resolve) => {
      const waiters = state.waiters.get(seq) ?? [];
      waiters.push(resolve);
      state.waiters.set(seq, waiters);
    });
  }

  /** The stored response for a seq, if there is one. */
  private lookupResponse(state: SessionState, seq: number): HttpReply | undefined {
    const stored = state.responses.get(seq);
    if (stored) return { status: stored.status, body: stored.body };
    const invalid = state.invalidResponses.get(seq);
    if (invalid) return { status: invalid.status, body: invalid.body };
    if (state.skipped.has(seq)) return { status: 409, body: { error: 'STALE_SEQ' } };
    return undefined;
  }

  /** Wake every request waiting on this seq. */
  private notifyWaiters(state: SessionState, seq: number): void {
    const waiters = state.waiters.get(seq);
    if (!waiters || waiters.length === 0) return;
    state.waiters.delete(seq);
    const reply = this.lookupResponse(state, seq);
    if (!reply) return;
    for (const resolve of waiters) resolve(reply);
  }

  /** Arm the gap timer: after gap_timeout_ms, give up on the missing seq. */
  private ensureGapTimer(state: SessionState): void {
    if (state.gapTimer) return;
    state.gapTimer = setTimeout(() => {
      state.gapTimer = undefined;
      void this.skipGap(state);
    }, state.gapTimeoutMs);
  }

  private clearGapTimer(state: SessionState): void {
    if (state.gapTimer) {
      clearTimeout(state.gapTimer);
      state.gapTimer = undefined;
    }
  }

  /** Give up on the missing seq and continue with what we have. */
  private async skipGap(state: SessionState): Promise<void> {
    if (state.nextSeq !== undefined && !state.responses.has(state.nextSeq)) {
      const givenUp = state.nextSeq;
      state.skipped.add(givenUp);
      // Anyone waiting on the dropped seq gets STALE_SEQ.
      this.notifyWaiters(state, givenUp);
      state.nextSeq += 1;
    }
    await this.drain(state);
  }

  /**
   * Process everything that can be processed, in seq order.
   *
   * Each event's application goes through the per-session chain, so concurrent
   * deliveries for the same account are serialised. But `drain` itself is called
   * outside the chain, so a buffered event never blocks the chain while it waits.
   */
  private async drain(state: SessionState): Promise<void> {
    for (;;) {
      if (state.skipped.has(state.nextSeq)) {
        state.nextSeq += 1;
        continue;
      }
      const next = state.buffer.get(state.nextSeq);
      if (!next) break;

      state.buffer.delete(state.nextSeq);
      state.bufferFingerprints.delete(state.nextSeq);

      const seq = state.nextSeq;
      // The seq is being applied. A copy that arrives now waits for the answer.
      state.inFlight.set(seq, payloadFingerprint(next));

      let reply: HttpReply;
      try {
        reply = await this.enqueue(state.sessionId, async () =>
          this.applyEvent(state, next),
        );
      } catch (error) {
        if (error instanceof StaleTurnSignal) {
          // "An invalid event (400) changes no state, is not stored, and does not take its
          // seq's turn: the grader later sends a valid event with that seq, or never does."
          //
          // So the seq stays open. We record the error so the request that delivered it
          // gets its 400 back, and move on — but the seq is NOT recorded in `responses`,
          // so a later valid event with the same seq is still accepted and processed.
          state.invalidResponses.set(seq, {
            status: 400,
            body: { error: error.code },
          });
          state.nextSeq += 1;
          state.inFlight.delete(seq);
          this.clearGapTimer(state);
          this.notifyWaiters(state, seq);
          continue;
        }
        throw error;
      }
      this.store(state, next, reply);
      state.nextSeq += 1;
      state.inFlight.delete(seq);
      this.notifyWaiters(state, seq);

      if (state.responses.size >= 1) {
        this.clearGapTimer(state);
      }
    }
  }

  /** Apply one event to the session state and produce its response. */
  private applyEvent(state: SessionState, event: NightWatchEvent): HttpReply {
    const nowMs = parseTs(event.ts);

    /* --- RULES_UPDATE --- */
    if (event.type === 'RULES_UPDATE') {
      const outcome = this.compileInto(state, event.rules);
      const reply: HttpReply = outcome.ok
        ? { status: 200, body: ackResponse() }
        : { status: 422, body: { error: 'COMPILATION_FAILED' } };
      // A 422 takes its seq's turn; so does a 200. Both are stored.
      state.history.push({ seq: event.seq, event, tsMs: nowMs });
      return reply;
    }

    /* --- ANALYST_VERDICT --- */
    if (event.type === 'ANALYST_VERDICT') {
      applyVerdict(state, event);
      state.history.push({ seq: event.seq, event, tsMs: nowMs });
      return { status: 200, body: ackResponse() };
    }

    /* --- money events --- */
    if (isMoneyIn(event) || isMoneyOut(event)) {
      try {
        validateAccounts(event, state.accountIds);
      } catch (error) {
        if (error instanceof ValidationError) {
          // An invalid event changes no state and does not take its seq's turn.
          // We must not advance nextSeq — the caller does that, so we signal by
          // throwing a marker the caller handles.
          throw new StaleTurnSignal(error.code);
        }
        throw error;
      }

      const result = decideMoneyEvent(event, {
        ledger: state.ledger,
        ruleset: state.ruleset,
        history: state.history,
        holdCapacityPerHour: state.holdCapacityPerHour,
        nowMs,
      });
      state.history.push({ seq: event.seq, event, tsMs: nowMs });
      return { status: 200, body: result.body };
    }

    /* --- every other event: ACK --- */
    state.history.push({ seq: event.seq, event, tsMs: nowMs });
    return { status: 200, body: ackResponse() };
  }

  /** Compile a ruleset into the session. */
  private compileInto(
    state: SessionState,
    ruleset: { version: string; default: { decision: string; reason: string }; rules: unknown[] } | undefined,
  ): { ok: boolean } {
    if (!ruleset) {
      state.ruleset = undefined;
      return { ok: false };
    }
    try {
      const compiled = compileRulesetCached(ruleset as never);
      state.ruleset = compiled;
      state.defaultFallback = undefined;
      return { ok: true };
    } catch (error) {
      if (error instanceof CompileError) {
        // RL §1.8: after a failed SESSION_START the night exists with no rules;
        // after a failed RULES_UPDATE the previous ruleset stays in force.
        if (state.ruleset === undefined) {
          state.defaultFallback = {
            decision: (ruleset.default?.decision as 'APPROVE') ?? 'APPROVE',
            reason: ruleset.default?.reason ?? 'NONE',
          };
        }
        return { ok: false };
      }
      throw error;
    }
  }

  private store(state: SessionState, event: NightWatchEvent, reply: HttpReply): void {
    state.responses.set(event.seq, { status: reply.status, body: reply.body });
    state.fingerprints.set(event.seq, payloadFingerprint(event));
  }
}

/** Thrown when an event is invalid at the account-check stage: it must not take its turn. */
export class StaleTurnSignal extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'StaleTurnSignal';
  }
}

function extractSessionId(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const value = (raw as Record<string, unknown>).session_id;
  return typeof value === 'string' ? value : undefined;
}
