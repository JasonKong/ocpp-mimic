/**
 * Fuzzing the OCPP-J parser and the RPC layer with random input (T145). CI
 * runs a fixed number of cases with a fixed seed; FUZZ_RUNS and FUZZ_SEED
 * change both (the fuzz workflow runs many more with a random seed).
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ManualClock } from './clock.js';
import { sequentialIds } from './ids.js';
import { OCPP16_MESSAGE_SET, OCPP201_MESSAGE_SET, OCPP21_MESSAGE_SET } from './message-set.js';
import { jsonDepth, MAX_FRAME_DEPTH, parseFrame, serializeFrame } from './ocppj.js';
import { createRpc } from './rpc.js';

/** Longer runs (FUZZ_RUNS) get the time they need. */
const timeout = process.env.FUZZ_RUNS === undefined ? 60_000 : 3_600_000;

fc.configureGlobal({
  numRuns: Number(process.env.FUZZ_RUNS ?? 300),
  seed: process.env.FUZZ_SEED === undefined ? 20261129 : Number(process.env.FUZZ_SEED),
});

/** Text that looks like an OCPP-J frame often enough to get past JSON.parse. */
const frameText = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 200 }),
  fc.jsonValue({ maxDepth: 6 }).map((value) => JSON.stringify(value)),
  fc
    .tuple(
      fc.constantFrom(2, 3, 4, 5, 6, 7, '2', null),
      fc.oneof(fc.string({ maxLength: 40 }), fc.integer(), fc.constant(null)),
      fc.oneof(
        fc.constantFrom('Heartbeat', 'BootNotification', 'Reset', 'TriggerMessage', ''),
        fc.string({ maxLength: 20 }),
        fc.jsonValue({ maxDepth: 3 }),
      ),
      fc.jsonValue({ maxDepth: 5 }),
      fc.jsonValue({ maxDepth: 3 }),
    )
    .chain(([type, id, third, fourth, fifth]) =>
      fc
        .integer({ min: 1, max: 6 })
        .map((length) => JSON.stringify([type, id, third, fourth, fifth, null].slice(0, length))),
    ),
);

/** Recursive depth, to check jsonDepth against on small values. */
function recursiveDepth(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0;
  const children = Array.isArray(value) ? value : Object.values(value);
  return 1 + Math.max(0, ...children.map(recursiveDepth));
}

describe('parseFrame under random input', { timeout }, () => {
  it('never throws, and gives back what it parsed when serialized again', () => {
    fc.assert(
      fc.property(frameText, fc.boolean(), (text, ocppj21) => {
        const parsed = parseFrame(text, { ocppj21 });
        if (parsed.ok) {
          expect(parseFrame(serializeFrame(parsed.frame), { ocppj21 })).toEqual(parsed);
        } else {
          expect(typeof parsed.error.message).toBe('string');
          // Only a CALL is ever answered, and only with a uniqueId to answer.
          if (parsed.error.replyWith !== undefined) expect(parsed.error.id).toBeDefined();
        }
      }),
    );
  });

  it('measures depth as a recursive walk would, without recursing', () => {
    fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 8 }), (value) => {
        expect(jsonDepth(value)).toBe(recursiveDepth(value));
        expect(jsonDepth(value, 2) > 2).toBe(recursiveDepth(value) > 2);
      }),
    );
  });

  it('refuses any frame deeper than the limit, whatever its shape', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: MAX_FRAME_DEPTH, max: MAX_FRAME_DEPTH + 500 }),
        fc.boolean(),
        (levels, arrays) => {
          const open = arrays ? '['.repeat(levels) : '{"a":'.repeat(levels);
          const close = arrays ? ']'.repeat(levels) : '}'.repeat(levels);
          const value = arrays ? `${open}${close}` : `${open}1${close}`;
          expect(parseFrame(`[2,"x","DataTransfer",{"data":${value}}]`).ok).toBe(false);
        },
      ),
    );
  });
});

describe('the RPC layer under random input', { timeout }, () => {
  for (const messages of [OCPP16_MESSAGE_SET, OCPP201_MESSAGE_SET, OCPP21_MESSAGE_SET]) {
    it(`never throws on ${messages.version} and sends only valid frames back`, () => {
      fc.assert(
        fc.property(fc.array(frameText, { maxLength: 8 }), (texts) => {
          const sent: string[] = [];
          const rpc = createRpc({
            clock: new ManualClock(),
            ids: sequentialIds('cp-'),
            messages,
            send: (text) => sent.push(text),
            // A handler for every action the CSMS may send, answering with nothing:
            // answers that fail validation must still come back as frames.
            handlers: Object.fromEntries(
              messages.csmsActions.map((action) => [action, () => ({})]),
            ),
          });
          for (const text of texts) rpc.receive(text);
          for (const text of sent) {
            expect(parseFrame(text, { ocppj21: messages.ocppj21 }).ok).toBe(true);
          }
        }),
      );
    });
  }
});
