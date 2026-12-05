export type Direction = -1 | 0 | 1;
export type Difficulty = "easy" | "hard";
export type WindowMode = "fixed" | "dynamic";
export const targetHz = [12, 15] as const;
// Road markings, barriers and collision checks use the same world coordinates.
export const corridorHalfWidth = 600;
export const vehicleHalfWidth = 100;
export const gateInterval = 8.5;
export const gateTime = (index: number) => 4.3 + index * gateInterval;
const changeSeconds = .28;
function makeRoad(laneCount: number, rows: readonly (readonly number[])[]) {
  const laneWidth = 2 * corridorHalfWidth / laneCount;
  const middleLane = (laneCount - 1) / 2;
  return {
    laneCount, laneWidth, middleLane, barrierHalfWidth: laneWidth * .43, barriersPerRow: rows[0].length,
    laneCenter: (lane: number) => (lane - middleLane) * laneWidth,
    laneAt: (x: number) => Math.floor((x + corridorHalfWidth) / laneWidth),
    blockedLanes: (row: number) => rows[row % rows.length],
  };
}
// From every opening, the next row has an opening at most one lane away, including at wraparound.
export const roads = {
  easy: makeRoad(3, [[1], [0], [2], [1], [2], [0]]),
  hard: makeRoad(5, [
    [0, 2, 4], [1, 3, 4], [0, 2, 3], [0, 1, 4], [0, 1, 3],
    [0, 1, 2], [1, 2, 4], [0, 3, 4], [2, 3, 4], [1, 2, 3],
  ]),
} as const;
export function newFlight(difficulty: Difficulty = "easy") {
  const road = roads[difficulty];
  return { difficulty, road, time: 0, lane: road.middleLane, lastDirection: 0 as Direction,
    x: 0, changeFrom: 0, changeStartedAt: -changeSeconds, bank: 0,
    passed: 0, attempts: 0, centerSeconds: 0, lastCollisionRow: -1, lastHitLanes: [] as number[],
    tail: new Float32Array(121), tailIndex: 0, maxFrameMs: 0 };
}
export type Flight = ReturnType<typeof newFlight>;
export function vehicleFootprint(f: Flight) {
  return { center: f.x, halfWidth: vehicleHalfWidth };
}
export function laneChangeProgress(f: Flight, time: number) {
  return Math.min(1, Math.max(0, (time - f.changeStartedAt) / changeSeconds));
}
export function carCenterAt(f: Flight, progress: number) {
  const ease = progress * progress * (3 - 2 * progress);
  return f.changeFrom + (f.road.laneCenter(f.lane) - f.changeFrom) * ease;
}
export function stepFlight(f: Flight, dt: number, direction: Direction, limit: number) {
  const { laneCount, laneCenter, laneWidth, blockedLanes, barrierHalfWidth } = f.road;
  const remaining = limit ? gateTime(limit - 1) - f.time : dt;
  const step = Math.min(dt, Math.max(0, remaining));
  if (direction !== 0 && direction !== f.lastDirection) {
    const next = Math.max(0, Math.min(laneCount - 1, f.lane + direction));
    if (next !== f.lane) {
      f.changeFrom = f.x;
      f.changeStartedAt = f.time;
      f.lane = next;
    }
  }
  f.lastDirection = direction;
  f.time += step;
  const progress = laneChangeProgress(f, f.time);
  const travel = laneCenter(f.lane) - f.changeFrom;
  f.x = carCenterAt(f, progress);
  f.bank = 16 * Math.sign(travel) * Math.sin(Math.PI * progress);
  const car = vehicleFootprint(f);
  if (Math.abs(car.center) < laneWidth / 2) f.centerSeconds += step;

  if ((!limit || f.attempts < limit) && f.time + 1e-8 >= gateTime(f.attempts)) {
    const hits = blockedLanes(f.attempts).filter(lane =>
      Math.abs(car.center - laneCenter(lane)) <= car.halfWidth + barrierHalfWidth);
    if (hits.length) {
      f.lastCollisionRow = f.attempts;
      f.lastHitLanes = hits;
    } else {
      f.passed++;
    }
    f.attempts++;
  }
  f.tailIndex = (f.tailIndex + 1) % f.tail.length;
  f.tail[f.tailIndex] = car.center;
  return limit > 0 && f.attempts >= limit;
}
export function newMarkers() {
  return { gaze: null as Direction | null, lastSide: 0 as Direction, pendingAt: null as number | null,
    centerMarks: 0, centerPushes: 0, switches: 0, matched: 0, latencySum: 0, lastCommand: 0 as Direction };
}
export type Markers = ReturnType<typeof newMarkers>;
export function markGaze(m: Markers, gaze: Direction, time: number) {
  if (gaze === m.gaze) return;
  m.gaze = gaze; m.pendingAt = null;
  if (gaze === 0) {
    m.centerMarks++;
    if (m.lastCommand) m.centerPushes++;
  } else {
    if (m.lastSide && gaze !== m.lastSide) { m.switches++; m.pendingAt = time; }
    m.lastSide = gaze;
    if (m.pendingAt !== null && m.lastCommand === gaze) { m.matched++; m.pendingAt = null; }
  }
}
export function observeCommand(m: Markers, command: Direction, time: number) {
  if (m.gaze === 0 && command && command !== m.lastCommand) m.centerPushes++;
  if (m.pendingAt !== null && command === m.gaze) {
    m.latencySum += Math.max(0, time - m.pendingAt); m.matched++; m.pendingAt = null;
  }
  m.lastCommand = command;
}
export function clearMarkerContext(m: Markers) {
  m.gaze = null; m.pendingAt = null; m.lastSide = 0; m.lastCommand = 0;
}
