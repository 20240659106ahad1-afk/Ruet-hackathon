/**
 * Replay harness for Night 0 (and any other night file).
 *
 * Feeds the deliveries to a running service, simulating the arrival timing implied by
 * `received_at` (concurrent + out-of-order), and diffs every response against the
 * expected `status` and `body` with deep equality.
 *
 * This module exports the reusable functions; `scripts/replay.ts` is the CLI wrapper.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildServer } from '../src/app';
import { canonicalJson } from '../src/sequencer';

export interface Delivery {
  wave: string;
  event: Record<string, unknown>;
  status: number;
  body: unknown;
  block?: number;
}

export interface NightFile {
  night: string;
  path: string;
  waves: Array<{ kind: string; order: number[] }>;
  saved_reference: number;
  saved_if_answered: number;
  night_taka: number | null;
  deliveries: Delivery[];
}

export interface ReplayResult {
  total: number;
  passed: number;
  failed: Array<{ seq: number; type: string; reason: string }>;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * Work out the delivery schedule.
 *
 * The file lists the deliveries in the order the grader sends them. A delivery's `wave`
 * says how it arrives:
 *   - "seq"  : in order, one at a time.
 *   - "ooo"  : out of order — `night.waves` gives the order the seqs arrive in
 *              (e.g. { kind: "ooo", order: [4, 3] } means seq 4 is sent before seq 3).
 *
 * Deliveries inside one wave are sent concurrently, staggered by at most 100 ms.
 */
function wavesOf(night: NightFile): Delivery[][] {
  const groups: Delivery[][] = [];
  let current: Delivery[] = [];
  let currentKind: string | undefined;

  for (const delivery of night.deliveries) {
    if (delivery.wave !== currentKind) {
      if (current.length > 0) groups.push(current);
      current = [];
      currentKind = delivery.wave;
    }
    current.push(delivery);
  }
  if (current.length > 0) groups.push(current);

  // Within an "ooo" group, reorder by the wave's declared arrival order.
  const oooWave = (night.waves ?? []).find((w) => w.kind === 'ooo');
  return groups.map((group) => {
    if (group[0]?.wave !== 'ooo' || !oooWave) return group;
    const rank = new Map((oooWave.order ?? []).map((seq, index) => [seq, index]));
    return [...group].sort(
      (a, b) =>
        (rank.get((a.event as { seq: number }).seq) ?? 0) -
        (rank.get((b.event as { seq: number }).seq) ?? 0),
    );
  });
}

export async function replayNight(night: NightFile): Promise<ReplayResult> {
  const app = buildServer();
  await app.ready();

  const result: ReplayResult = { total: night.deliveries.length, passed: 0, failed: [] };

  for (const deliveries of wavesOf(night)) {
    // Inside an out-of-order wave the deliveries are staggered by at most 100 ms and
    // may arrive concurrently. Fire them together.
    const responses = await Promise.all(
      deliveries.map(async (delivery) => {
        const reply = await app.inject({
          method: 'POST',
          url: '/decide',
          payload: delivery.event,
        });
        return { delivery, status: reply.statusCode, body: reply.json() };
      }),
    );

    for (const { delivery, status, body } of responses) {
      const event = delivery.event as { seq: number; type: string };
      let ok = status === delivery.status;
      let reason = ok ? '' : `status ${status} != ${delivery.status}`;
      if (ok && !deepEqual(body, delivery.body)) {
        ok = false;
        reason =
          `body mismatch\n    expected: ${canonicalJson(delivery.body)}` +
          `\n    actual:   ${canonicalJson(body)}`;
      }
      if (ok) {
        result.passed += 1;
      } else {
        result.failed.push({ seq: event.seq, type: event.type, reason });
      }
    }
  }

  await app.close();
  return result;
}

export async function replayNightOverHttp(url: string, night: NightFile): Promise<ReplayResult> {
  const result: ReplayResult = { total: night.deliveries.length, passed: 0, failed: [] };

  for (const deliveries of wavesOf(night)) {
    const responses = await Promise.all(
      deliveries.map(async (delivery) => {
        const response = await fetch(`${url.replace(/\/$/, '')}/decide`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(delivery.event),
        });
        const text = await response.text();
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          body = { __unparseable: text };
        }
        return { delivery, status: response.status, body };
      }),
    );

    for (const { delivery, status, body } of responses) {
      const event = delivery.event as { seq: number; type: string };
      let ok = status === delivery.status;
      let reason = ok ? '' : `status ${status} != ${delivery.status}`;
      if (ok && !deepEqual(body, delivery.body)) {
        ok = false;
        reason =
          `body mismatch\n    expected: ${canonicalJson(delivery.body)}` +
          `\n    actual:   ${canonicalJson(body)}`;
      }
      if (ok) {
        result.passed += 1;
      } else {
        result.failed.push({ seq: event.seq, type: event.type, reason });
      }
    }
  }

  return result;
}

export function loadNight(file?: string): NightFile {
  const path = file ?? resolve(process.cwd(), 'problem_set', 'Night_Watch_Night_0.json');
  return JSON.parse(readFileSync(path, 'utf8')) as NightFile;
}

export function formatResult(night: NightFile, result: ReplayResult): string {
  const lines = [`Night ${night.night} — ${result.passed}/${result.total} deliveries matched`];
  if (result.failed.length > 0) {
    lines.push('');
    lines.push('Failures:');
    for (const failure of result.failed) {
      lines.push(`  seq ${failure.seq} (${failure.type}): ${failure.reason}`);
    }
  }
  return lines.join('\n');
}
