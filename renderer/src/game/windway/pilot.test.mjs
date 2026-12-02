import test from "node:test";
import assert from "node:assert/strict";
import { createPilotSchedule, pilotProtocol, summarizePilot } from "./pilot.ts";

function pilotFixture() {
  const schedule = createPilotSchedule(() => .99);
  let nextAtMs = 21003;
  const cues = schedule.map(cue => {
    const atMs = nextAtMs;
    nextAtMs += cue.durationMs + 13;
    return { ...cue, atMs };
  });
  const votes = [], commands = [];
  function add(cueIndex, delayMs, direction, { expired = false, receiptOffsetMs = -9 } = {}) {
    const atMs = cues[cueIndex].atMs + delayMs;
    if (expired) commands.push({ atMs, source: "expired", direction });
    else {
      const voteIndex = votes.length;
      votes.push({ atMs: atMs + receiptOffsetMs, sampleWindowEndEstimateMs: atMs - 50, windowSeconds: 1,
        accepted: true, direction });
      commands.push({ atMs, direction, source: "decoder", voteIndex });
    }
  }
  return { schedule, cues, votes, commands, add };
}

test("each run has 2.5 seconds warmup and two repeats of each reversal group", () => {
  for (const random of [() => 0, () => .25, () => .99]) {
    const sequence = createPilotSchedule(random);
    assert.equal(sequence.length, 13);
    assert.deepEqual(sequence[0], { direction: 0, durationMs: 2500 });
    assert.ok(sequence.slice(1).every(cue => cue.durationMs === 3500));
    const groups = [1, 4, 7, 10].map(start => sequence.slice(start, start + 3).map(c => c.direction).join(","));
    assert.deepEqual(groups.sort(), ["-1,1,0", "-1,1,0", "1,-1,0", "1,-1,0"]);
  }
});

test("scoring uses command application time and keeps wrong and neutral in the denominator", () => {
  const trace = pilotFixture();
  trace.add(1, 100, 1);
  trace.add(1, 2001, -1); // Received before the checkpoint, applied after it.
  trace.add(2, 100, 1);
  trace.add(2, 2000, 0, { expired: true });
  trace.cues.splice(5);
  const result = summarizePilot(trace, trace.cues[4].atMs);
  assert.deepEqual(result.trials.slice(0, 2).map(trial => trial.outcome), ["wrong", "neutral"]);
  assert.equal(result.directions[0].wrong, 1);
  assert.equal(result.directions[1].neutral, 1);
  assert.equal(result.trials[2].monitored, false);
  assert.equal(result.center.missing, 1);
  assert.equal(result.trials[3].outcome, "incomplete");
});

test("confirmation requires two consecutive fresh application events and isolates early same-side", () => {
  const trace = pilotFixture();
  trace.add(1, 100, -1);
  trace.add(2, 2, 1);
  trace.add(2, 300, 1);
  trace.add(2, 540, 0, { expired: true });
  trace.add(2, 801, 1);
  trace.add(2, 1063, 1);
  trace.add(4, 2500, 1);
  trace.add(5, 150, 1);
  trace.add(5, 3499, 1);
  trace.add(7, 500, 1);
  trace.add(8, 600, -1);
  trace.add(8, 3501, -1); // Late in the frame gap before the actual next cue.
  trace.cues.splice(10);
  const result = summarizePilot(trace, trace.cues[9].atMs + pilotProtocol.cueMs);
  assert.deepEqual(result.trials[1].reversal, { from: -1, start: "old_direction", status: "confirmed", confirmationMs: 1063 });
  assert.equal(result.trials[4].reversal.start, "new_direction");
  assert.equal(result.trials[4].reversal.status, "confirmed");
  assert.equal(result.trials[7].reversal.status, "timeout");
  assert.deepEqual(result.reversals[1].fromOldLatency, { count: 1, medianMs: 1063, minMs: 1063, maxMs: 1063 });
  assert.equal(result.reversals[1].alreadyInNewDirection, 1);
  assert.equal(result.reversals[1].confirmed, 2);
  assert.equal(result.reversals[1].valid, 2);
});

test("center counts sustained, new and reversed pushes with a one-second grace period", () => {
  const trace = pilotFixture();
  trace.add(2, 2000, 1);
  trace.add(3, 950, 0);
  trace.add(3, 1100, -1);
  trace.add(3, 1350, -1);
  trace.add(3, 1600, 1);
  trace.add(3, 2100, 0);
  trace.add(5, 3000, -1);
  trace.add(6, 1000, 0); // A release at exactly 1 second does not overflow the grace period.
  trace.add(8, 3000, 1);
  trace.add(9, 2500, 1);
  trace.cues.splice(10);
  const result = summarizePilot(trace, trace.cues[9].atMs + pilotProtocol.cueMs);
  assert.deepEqual(result.trials.filter(trial => trial.kind === "center").map(
    ({ releaseMs, falsePushes, hadFalsePush }) => [releaseMs, falsePushes, hadFalsePush],
  ), [[950, 2, true], [1000, 0, false], [null, 0, true]]);
  assert.equal(result.center.newFalsePushes, 2);
  assert.equal(result.center.withFalsePush, 2);
  assert.equal(result.center.releaseTimeouts, 1);
});

test("interruptions preserve completed cues and exclude unfinished and never presented cues", () => {
  const trace = pilotFixture();
  trace.add(1, 210, -1);
  trace.add(2, 200, 1);
  trace.cues.splice(3);
  const result = summarizePilot(trace, trace.cues[2].atMs + 2800);
  assert.deepEqual(result.trials.map(trial => trial.outcome), ["correct", "incomplete"]);
  assert.equal(result.trials[1].reversal.status, "incomplete");
  assert.equal(result.reversals[1].valid, 0);
  assert.equal(summarizePilot({ ...trace, cues: [] }, 400).trials.length, 0);
});
