import type { Direction } from "./flight";

export const pilotProtocol = {
  id: "windway-online-pilot-v1",
  warmupMs: 2500,
  cueMs: 3500,
  accuracyMs: 2000,
  centerGraceMs: 1000,
  confirmationUpdates: 2,
} as const;

export interface PilotCue {
  direction: Direction;
  durationMs: number;
}
export interface PresentedCue extends PilotCue {
  atMs: number;
}
export interface ReceivedVote {
  atMs: number;
  sampleWindowEndEstimateMs: number;
  direction: Direction;
  windowSeconds: 1 | 2;
  accepted: boolean;
}
export type AppliedCommand = {
  atMs: number;
  direction: Direction;
} & ({ source: "decoder"; voteIndex: number } | { source: "expired" });
export interface PilotTrace {
  schedule: PilotCue[];
  cues: PresentedCue[];
  votes: ReceivedVote[];
  commands: AppliedCommand[];
}

export function createPilotSchedule(random = Math.random): PilotCue[] {
  const groups: Direction[][] = [[-1, 1, 0], [-1, 1, 0], [1, -1, 0], [1, -1, 0]];
  for (let index = groups.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [groups[index], groups[swap]] = [groups[swap], groups[index]];
  }
  return [
    { direction: 0, durationMs: pilotProtocol.warmupMs },
    ...groups.flat().map(direction => ({ direction, durationMs: pilotProtocol.cueMs })),
  ];
}

type TargetOutcome = "correct" | "wrong" | "neutral" | "missing" | "incomplete";
type SwitchOutcome = "confirmed" | "timeout" | "missing" | "incomplete";
type SwitchStart = "old_direction" | "new_direction" | "neutral";

export function summarizePilot(trace: PilotTrace, endedAtMs: number) {
  const trials = trace.cues.slice(1).map((cue, index) => {
    const endMs = cue.atMs + cue.durationMs;
    const observedUntilMs = Math.min(trace.cues[index + 2]?.atMs ?? endedAtMs, endedAtMs);
    const complete = observedUntilMs >= endMs;
    const previous = trace.cues[index].direction;
    const initialDirection = trace.commands.filter(command => command.atMs < cue.atMs).at(-1)?.direction ?? 0;
    const commands = trace.commands.filter(command => command.atMs >= cue.atMs && command.atMs < endMs);
    const hasDecoderOutput = commands.some(command => command.source === "decoder");
    const common = { cueNumber: index + 1, ...cue, observedUntilMs: Math.min(endMs, observedUntilMs), complete, initialDirection };
    if (cue.direction === 0) {
      const monitored = complete && hasDecoderOutput;
      let direction = initialDirection;
      let releaseMs: number | null = monitored && direction === 0 ? 0 : null;
      let falsePushes = 0;
      let hadFalsePush = false;
      const graceEnds = cue.atMs + pilotProtocol.centerGraceMs;
      for (const command of commands) {
        if (command.atMs >= graceEnds) {
          if (command.direction || (command.atMs > graceEnds && direction)) hadFalsePush = true;
          if (command.direction && command.direction !== direction) falsePushes++;
        }
        direction = command.direction;
        if (!direction && releaseMs === null) releaseMs = command.atMs - cue.atMs;
      }
      // A command might stay active throughout the grace period and the remainder of the cue.
      hadFalsePush ||= direction !== 0;
      return { ...common, kind: "center" as const, monitored, releaseMs: monitored ? releaseMs : null,
        falsePushes: monitored ? falsePushes : null, hadFalsePush: monitored ? hadFalsePush : null };
    }

    const atCheckpoint = commands.filter(command => command.atMs <= cue.atMs + pilotProtocol.accuracyMs);
    const checkpointDirection = atCheckpoint.at(-1)?.direction ?? initialDirection;
    const hasCheckpointUpdate = atCheckpoint.some(command => command.source === "decoder");
    const outcome: TargetOutcome = !complete ? "incomplete" : !hasCheckpointUpdate ? "missing"
      : checkpointDirection === cue.direction ? "correct" : checkpointDirection === 0 ? "neutral" : "wrong";
    const target = { ...common, kind: "target" as const, direction: cue.direction, outcome,
      checkpointDirection: hasCheckpointUpdate && complete ? checkpointDirection : null };
    if (!previous || previous === cue.direction) return { ...target, reversal: null };

    const start: SwitchStart = !initialDirection ? "neutral" : initialDirection === cue.direction ? "new_direction" : "old_direction";
    let consecutive = 0;
    let confirmationMs: number | null = null;
    if (complete) {
      for (const command of commands) {
        const fresh = command.source === "decoder" && trace.votes[command.voteIndex].atMs >= cue.atMs;
        consecutive = fresh && command.direction === cue.direction ? consecutive + 1 : 0;
        if (consecutive === pilotProtocol.confirmationUpdates) {
          confirmationMs = command.atMs - cue.atMs;
          break;
        }
      }
    }
    const status: SwitchOutcome = !complete ? "incomplete" : !hasDecoderOutput ? "missing"
      : confirmationMs === null ? "timeout" : "confirmed";
    return { ...target, reversal: { from: previous, start, status, confirmationMs } };
  });

  const targets = trials.filter(trial => trial.kind === "target");
  const centers = trials.filter(trial => trial.kind === "center");
  const directions = ([-1, 1] as const).map(direction => {
    const matches = targets.filter(trial => trial.direction === direction);
    return { direction, correct: matches.filter(trial => trial.outcome === "correct").length,
      wrong: matches.filter(trial => trial.outcome === "wrong").length,
      neutral: matches.filter(trial => trial.outcome === "neutral").length,
      missing: matches.filter(trial => trial.outcome === "missing").length,
      incomplete: matches.filter(trial => trial.outcome === "incomplete").length };
  });
  const reversals = ([-1, 1] as const).map(to => {
    const matches = targets.flatMap(trial => trial.direction === to && trial.reversal ? [trial.reversal] : []);
    const valid = matches.filter(result => result.status === "confirmed" || result.status === "timeout");
    const confirmed = valid.filter(result => result.status === "confirmed");
    const times = confirmed.flatMap(result => result.start !== "new_direction" && result.confirmationMs !== null ? [result.confirmationMs] : []);
    const fromOld = valid.filter(result => result.start === "old_direction");
    return { to, from: -to as -1 | 1, valid: valid.length, confirmed: confirmed.length,
      fromOld: fromOld.length, confirmedFromOld: fromOld.filter(result => result.status === "confirmed").length,
      alreadyInNewDirection: valid.filter(result => result.start === "new_direction").length,
      missing: matches.filter(result => result.status === "missing").length,
      incomplete: matches.filter(result => result.status === "incomplete").length,
      latency: describeLatency(times),
      fromOldLatency: describeLatency(fromOld.flatMap(result => result.confirmationMs === null ? [] : [result.confirmationMs])) };
  });
  const monitored = centers.filter(trial => trial.monitored);
  return { trials, directions, reversals, center: {
    monitored: monitored.length, withFalsePush: monitored.filter(trial => trial.hadFalsePush).length,
    newFalsePushes: monitored.reduce((sum, trial) => sum + (trial.falsePushes ?? 0), 0),
    releaseTimeouts: monitored.filter(trial => trial.releaseMs === null).length,
    releaseLatency: describeLatency(monitored.flatMap(trial => trial.releaseMs === null ? [] : [trial.releaseMs])),
    missing: centers.filter(trial => trial.complete && !trial.monitored).length,
    incomplete: centers.filter(trial => !trial.complete).length,
  } };
}

function describeLatency(values: number[]) {
  values.sort((a, b) => a - b);
  if (!values.length) return null;
  const middle = Math.floor(values.length / 2);
  return { count: values.length, medianMs: (values[Math.floor((values.length - 1) / 2)] + values[middle]) / 2,
    minMs: values[0], maxMs: values[values.length - 1] };
}

export type PilotSummary = ReturnType<typeof summarizePilot>;
