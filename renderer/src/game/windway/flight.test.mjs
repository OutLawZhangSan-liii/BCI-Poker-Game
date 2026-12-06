import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadSignalModule } from "../../../../tools/signal-module-harness.mjs";
import { drivingDirection, newFlight, setDrivingSpeed, stepFlight, targetHz, carCenterAt, laneChangeProgress, gateInterval, gateTime, roads, vehicleFootprint, newMarkers, observeCommand, markGaze, clearMarkerContext } from "./flight.ts";
import { FlightTriggerAlignment } from "./triggerAlignment.ts";
const { WindwayDecoder, chebyshevSections } = loadSignalModule(fileURLToPath(new URL("./decoder.ts", import.meta.url))).exports;
test("flight decoding starts at an in-packet TRIG and preserves packet timing", () => {
  const packet = (start, count) => ({firstSampleIndex: BigInt(start), sampleCountPerChannel: count});
  const decoder = new WindwayDecoder(250, "dynamic");
  const slices = [], votes = [];
  const alignment = new FlightTriggerAlignment(({chunk, receivedAt}, offset) => {
    const start = Number(chunk.firstSampleIndex) + offset;
    const length = chunk.sampleCountPerChannel - offset;
    slices.push([start, length, receivedAt]);
    const channels = Array.from({length: 4}, () =>
      Float32Array.from({length}, (_, i) => Math.sin(2 * Math.PI * 12 * (start + i) / 250)));
    decoder.push(channels, (vote, i) => votes.push([start + i, vote.dir, vote.window]));
  });
  alignment.push(packet(100, 100), 1200);
  alignment.push(packet(200, 100), 1600);
  assert.deepEqual(slices, []);
  alignment.align({alignmentSource: "7110-TRIG", markerSampleIndex: "223"});
  assert.deepEqual(slices, [[223, 77, 1600]]);
  for (let i = 300; i < 800; i += 100) alignment.push(packet(i, 100), 1600 + 4 * (i - 200));
  assert.deepEqual(votes[0], [597, 0, 2]);
  assert.deepEqual(votes[1], [660, -1, 1]);
});

test("flight rejects a missing trigger packet and can align a later packet on resume", () => {
  const packet = start => ({firstSampleIndex: BigInt(start), sampleCountPerChannel: 100});
  const received = [];
  const consume = ({chunk}, offset) => received.push(chunk.firstSampleIndex + BigInt(offset));
  const first = new FlightTriggerAlignment(consume);
  first.push(packet(300), 400);
  assert.throws(() => first.align({alignmentSource: "7110-TRIG", markerSampleIndex: "299"}), /TRIG/);
  assert.deepEqual(received, []);
  const resumed = new FlightTriggerAlignment(consume);
  assert.throws(() => resumed.align({alignmentSource: "estimated", markerSampleIndex: "521"}), /TRIG/);
  resumed.align({alignmentSource: "7110-TRIG", markerSampleIndex: "521"});
  resumed.push(packet(400), 800);
  resumed.push(packet(500), 1200);
  assert.deepEqual(received, [521n]);
});

function drive(f, seconds, direction = 0, limit = 0) {
  let done = false;
  for (let n = 0; n < Math.round(seconds * 120) && !done; n++) {
    done = stepFlight(f, 1/120, direction, limit);
  }
  return done;
}

test("car speed scales barrier arrivals and preserves lane-change and dwell timing", () => {
  for (const speed of [.5, .75, 1]) {
    const f = newFlight("easy", speed);
    drive(f, 1);
    assert.ok(Math.abs(f.centerSeconds - 1) < 1e-8);
    drive(f, .3, -1);
    assert.equal(f.x, f.road.laneCenter(0));
    while (f.roadTime + speed / 120 < gateTime(0) - 1e-8) stepFlight(f, 1/120, null, 2);
    assert.equal(f.attempts, 0);
    stepFlight(f, 1/120, null, 2);
    assert.equal(f.passed, 1);
    assert.ok(Math.abs(f.time - gateTime(0) / speed) <= 1/120);
    assert.equal(drive(f, 20, 0, 2), true);
    assert.equal(f.lastCollisionRow, 1);
    assert.ok(Math.abs(f.time - gateTime(1) / speed) < 1e-8);
  }
});

test("speed changes preserve road position and use only the new speed for the remaining distance", () => {
  const f = newFlight();
  drive(f, 2);
  setDrivingSpeed(f, .75);
  setDrivingSpeed(f, .5);
  assert.equal(f.speedChanges.length, 2);
  assert.ok(Math.abs(f.roadTime - 2) < 1e-8);
  assert.equal(drive(f, 4.5, 0, 1), false);
  setDrivingSpeed(f, 1);
  assert.equal(drive(f, .1, 0, 1), true);
  assert.ok(Math.abs(f.time - 6.55) < 1e-8);
  assert.ok(Math.abs(f.centerSeconds - f.time) < 1e-8);
  assert.ok(Math.abs(f.roadTime - gateTime(0)) < 1e-8);
});

test("substep display positions advance between physics ticks without changing collision state", () => {
  const f = newFlight("hard");
  const tick = 1 / 120;
  stepFlight(f, tick, 1, 0);
  const center = vehicleFootprint(f).center;
  const midway = carCenterAt(f, laneChangeProgress(f, f.time + tick / 2));
  const next = carCenterAt(f, laneChangeProgress(f, f.time + tick));
  assert.ok(center < midway && midway < next);
  assert.equal(vehicleFootprint(f).center, center);
  stepFlight(f, tick, 1, 0);
  assert.equal(vehicleFootprint(f).center, next);
});

test("a confirmed 13 Hz hold rearms same-side steering, a rejected window does not", () => {
  const f = newFlight("hard");
  const vote = (hz) => drive(f, 1, drivingDirection(hz === null ? null : targetHz.indexOf(hz)));
  vote(12);
  assert.equal(f.lane, 1);
  vote(null);
  vote(12);
  assert.equal(f.lane, 1);
  vote(13);
  assert.equal(f.lane, 1);
  vote(12);
  assert.equal(f.lane, 0);
  vote(15);
  assert.equal(f.lane, 1);
});

test("each new direction changes one lane, neutral rearms, and the two edges stop the car", () => {
  for (const difficulty of ["easy", "hard"]) for (const side of [-1, 1]) {
    const f = newFlight(difficulty), road = f.road;
    assert.equal(f.lane, road.middleLane);
    drive(f, 3, side);
    assert.equal(f.lane, road.middleLane + side);
    for (let n = 1; n <= road.middleLane; n++) {
      drive(f, .1);
      drive(f, 1, side);
      const expected = road.middleLane + side * Math.min(n+1, road.middleLane);
      assert.equal(f.lane, expected);
      assert.equal(f.x, road.laneCenter(expected));
      assert.equal(road.laneAt(f.x), expected);
    }
    const edge = f.lane;
    drive(f, 1, -side);
    assert.equal(f.lane, edge - side);
  }
});

test("each difficulty has its own lanes, barrier count and reachable openings across repeats", () => {
  for (const [difficulty, count, barriers, period, distinct] of [["easy",3,1,6,3],["hard",5,3,10,10]]) {
    const road = roads[difficulty];
    assert.equal(road.laneCount, count);
    assert.equal(road.barriersPerRow, barriers);
    const lanes = Array.from({length: count}, (_, i) => i);
    const openings = row => lanes.filter(lane => !road.blockedLanes(row).includes(lane));
    const patterns = new Set();
    assert.ok(openings(0).every(lane => Math.abs(lane-road.middleLane) === 1));
    for (let row = 0; row < period; row++) {
      const blocked = road.blockedLanes(row);
      assert.equal(blocked.length, barriers);
      assert.equal(new Set(blocked).size, barriers);
      assert.equal(openings(row).length, 2);
      for (const lane of openings(row)) assert.ok(openings(row+1).some(next => Math.abs(next-lane) <= 1));
      patterns.add(openings(row).join(","));
      assert.deepEqual(blocked, road.blockedLanes(row+period));
    }
    assert.equal(patterns.size, distinct);
  }
});

test("each lane scores against the visible barriers exactly once per row in both difficulties", () => {
  for (const difficulty of ["easy","hard"]) for (let row = 0; row <= 10; row++) {
    const road = roads[difficulty];
    for (let lane = 0; lane < road.laneCount; lane++) {
      const f = newFlight(difficulty);
      f.lane = lane; f.x = road.laneCenter(lane); f.attempts = row; f.roadTime = f.time = gateTime(row) - 1/120;
      drive(f, .1);
      const hit = road.blockedLanes(row).includes(lane);
      assert.equal(f.attempts, row+1);
      assert.equal(f.passed, hit ? 0 : 1);
      assert.deepEqual(f.lastHitLanes, hit ? [lane] : []);
      assert.equal(f.lastCollisionRow, hit ? row : -1);
    }
  }
});

test("a mid-change collision uses the visible car position in both difficulties", () => {
  for (const difficulty of ["easy","hard"]) for (const timeLeft of [.10,.24]) {
    const f = newFlight(difficulty);
    f.roadTime = f.time = gateTime(0) - timeLeft;
    drive(f, timeLeft, -1);
    assert.equal(f.lane, f.road.middleLane-1);
    const car = vehicleFootprint(f);
    const overlaps = Math.abs(car.center) <= car.halfWidth + f.road.barrierHalfWidth;
    assert.equal(overlaps, timeLeft < .2);
    assert.equal(f.passed, overlaps ? 0 : 1);
  }
});

test("center time follows the actual car during a lane change in each layout", () => {
  for (const difficulty of ["easy","hard"]) {
    const f = newFlight(difficulty);
    drive(f, 1); assert.equal(f.lane,f.road.middleLane); assert.ok(Math.abs(f.centerSeconds-1)<1e-8);
    drive(f, 1, 1); assert.ok(f.centerSeconds > 1 && f.centerSeconds < 1.3);
    const before = f.centerSeconds;
    drive(f, 1); assert.equal(f.centerSeconds,before);
  }
});

test("10-row and unlimited runs retain their timing and include collisions in the denominator", () => {
  assert.equal(gateTime(0),4.3); assert.equal(gateInterval,8.5); assert.equal(gateTime(9),80.8);
  for (const difficulty of ["easy","hard"]) for (const limit of [0,10]) {
    const f = newFlight(difficulty);
    assert.equal(drive(f,210,0,limit), Boolean(limit));
    assert.equal(f.attempts, limit || 25);
    if(limit) assert.ok(Math.abs(f.time-gateTime(9))<1e-7);
    const expected = Array.from({length:f.attempts},(_,row)=>!f.road.blockedLanes(row).includes(f.road.middleLane));
    assert.equal(f.passed,expected.filter(Boolean).length);
    assert.equal(f.tail.length,121);
  }
});

test("reference-marked metrics count episodes and suspend measurement during pauses", () => {
  const m=newMarkers();
  markGaze(m,-1,0); observeCommand(m,-1,1); markGaze(m,1,2); observeCommand(m,0,2.25); observeCommand(m,1,2.75);
  markGaze(m,0,3); observeCommand(m,1,3.1); observeCommand(m,0,4); observeCommand(m,-1,4.3);
  assert.deepEqual([m.switches,m.matched,m.latencySum,m.centerMarks,m.centerPushes],[1,1,.75,1,2]);
  clearMarkerContext(m); observeCommand(m,1,5); assert.equal(m.centerPushes,2);
});
test("Chebyshev front end matches a SciPy sosfilt impulse", () => {
  const sos=[...chebyshevSections(250,6,true),...chebyshevSections(250,45,false)];
  const states=sos.map(()=>[0,0]); const expected=[0,.016032841382364386,.08479214882788483,.17989755776070948,.16868481123860238,-.01872203837913193,-.24765206727811329,-.3210440092528876];
  expected.forEach((val,i)=>{
    let x=Number(i===1); sos.forEach(([b0,b1,b2,a1,a2],k)=>{
      const z=states[k], y=b0*x+z[0]; z[0]=b1*x-a1*y+z[1]; z[1]=b2*x-a2*y; x=y;
    }); assert.ok(Math.abs(x-val)<1e-10);
  });
});
test("both windows follow sustained 12 → 15 Hz and emit neutral on flat input", () => {
  for (const mode of ["fixed","dynamic"]) {
    const run=(chunkSize,flat=false)=>{
      const decoder=new WindwayDecoder(250,mode), out=[];
      for(let n=0;n<2500;n+=chunkSize){
        const rows=Array.from({length:4},(_,ch)=>Float32Array.from({length:Math.min(chunkSize,2500-n)},(_,j)=>{
          const t=(n+j)/250, hz=t<5?12:15;
          return flat ? 3000 : 3000+20*Math.sin(2*Math.PI*hz*t+.4*ch)+4*Math.sin(4*Math.PI*hz*t+.1*ch);
        }));
        decoder.push(rows,(vote,i)=>out.push([n+i+1,vote.dir]));
      } return out;
    };
    const out=run(50); assert.deepEqual(out,run(103));
    assert.ok(out.some(([n,d])=>n<=700 && d===-1)); assert.equal(out.at(-1)[1],1);
    assert.ok(run(100,true).every(v=>v[1]===0));
  }
});
