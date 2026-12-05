import { carCenterAt, corridorHalfWidth, gateTime, laneChangeProgress, vehicleHalfWidth, type Flight } from "./flight";
import carArt from "./art/sketch-car.png";
import barrierArt from "./art/sketch-barrier.png";

const car = new Image(), barrier = new Image();
car.src = carArt;
barrier.src = barrierArt;
export const loadRoadArt = () => Promise.all([car.decode(), barrier.decode()]);

// World x at the contact line is shared by the car and barrier collision model.
const horizon = 196, contactY = 789, roadEnd = 886;
const horizontalScale = .82;
const farTime = 22;
const scaleAt = (eta: number) => 1 / (1 + .32 * eta);
const groundY = (scale: number) => horizon + (contactY - horizon) * scale;
const roadX = (worldX: number, scale: number) => 800 + worldX * horizontalScale * scale;
const front = (roadEnd - horizon) / (contactY - horizon);
const back = scaleAt(farTime);

function roadShape(left: number, right: number, far: number, near: number) {
  const path = new Path2D();
  path.moveTo(roadX(left, far), groundY(far));
  path.lineTo(roadX(right, far), groundY(far));
  path.lineTo(roadX(right, near), groundY(near));
  path.lineTo(roadX(left, near), groundY(near));
  path.closePath();
  return path;
}
const pavement = roadShape(-corridorHalfWidth, corridorHalfWidth, back, front);
// Keep the sky on the static layer. Its landmarks follow the viewport, while
// the sun and pencil strokes keep their proportions on wide and narrow screens.
function paintSky(ctx: CanvasRenderingContext2D) {
  const { width, height } = ctx.canvas;
  const scale = Math.min(width / 1600, height / 900);
  ctx.save();
  ctx.setTransform(scale, 0, 0, scale, width * .35, height * .15);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const sun = new Path2D("M-23 2 C-24 -11 -15 -23 -2 -24 C12 -26 24 -15 25 -2 C26 11 17 23 3 24 C-10 26 -22 16 -23 2 Z");
  ctx.fillStyle = "#f7e5b8";
  ctx.fill(sun);
  ctx.save();
  ctx.clip(sun);
  ctx.strokeStyle = "#fff2d9";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (let y = -28; y < 42; y += 4.6) {
    ctx.moveTo(-26, y + 7);
    ctx.lineTo(27, y - 11);
  }
  ctx.stroke();
  ctx.restore();
  ctx.strokeStyle = "#cfac75";
  ctx.lineWidth = 1.9;
  ctx.stroke(sun);
  ctx.stroke(new Path2D("M-1 -32 l-1 -8 M21 -25 l5 -6 M32 -5 l8 -2 M28 17 l6 4 M9 31 l2 7 M-15 29 l-3 6 M-31 11 l-7 2 M-27 -18 l-6 -4"));

  ctx.setTransform(scale, 0, 0, scale, width * .62, height * .14);
  ctx.strokeStyle = "#8399a6";
  ctx.lineWidth = 2.1;
  ctx.stroke(new Path2D("M-21 -4 Q-10 -8 0 4 Q5 -7 17 -10 M32 9 Q39 7 45 13 Q49 6 57 5"));
  ctx.restore();
}

// Build the fixed pencil texture once; it must stay still while the lane marks move.
let paper: CanvasPattern | null = null;
export function paintPavement(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  paintSky(ctx);
  ctx.setTransform(canvas.width / 1600, 0, 0, canvas.height / 900, 0, 0);
  if (!paper) {
    const tile = document.createElement("canvas");
    tile.width = tile.height = 144;
    const pen = tile.getContext("2d")!;
    pen.fillStyle = "#e5edf1"; pen.fillRect(0, 0, 144, 144);
    pen.strokeStyle = "#ffffff66"; pen.lineWidth = 1.4;
    pen.beginPath();
    for (let i = 0; i < 120; i++) {
      const x = (i * 61) % 153 - 8, y = (i * 47 + Math.floor(i / 3) * 17) % 150;
      pen.moveTo(x, y); pen.lineTo(x + 3 + i % 19, y - 2 - i % 5);
    }
    pen.stroke();
    paper = ctx.createPattern(tile, "repeat");
  }
  ctx.fillStyle = paper ?? "#e5edf1"; ctx.fill(pavement);
  ctx.strokeStyle = "#456580"; ctx.lineWidth = 3.2; ctx.lineCap = "round";
  ctx.beginPath();
  for (const side of [-1, 1]) {
    const x = side * corridorHalfWidth;
    ctx.moveTo(roadX(x, back), groundY(back));
    ctx.lineTo(roadX(x, front), roadEnd);
  }
  ctx.stroke();
}

function drawLaneMarks(ctx: CanvasRenderingContext2D, f: Flight, time: number) {
  const spacing = .56;
  ctx.beginPath();
  const first = Math.floor((time - 1) / spacing);
  ctx.fillStyle = "#56738b";
  for (let n = Math.ceil((time + farTime) / spacing); n >= first; n--) {
    const eta = n * spacing - time;
    const far = Math.max(back, scaleAt(eta + .20)), near = Math.min(front, scaleAt(eta));
    if (far >= near) continue;
    for (let lane = 1; lane < f.road.laneCount; lane++) {
      const x = f.road.laneCenter(lane) - f.road.laneWidth / 2;
      ctx.moveTo(roadX(x - 2.1, far), groundY(far));
      ctx.lineTo(roadX(x + 2.1, far), groundY(far));
      ctx.lineTo(roadX(x + 2.1, near), groundY(near));
      ctx.lineTo(roadX(x - 2.1, near), groundY(near));
      ctx.closePath();
    }
  }
  ctx.fill();
}

const arrow = new Path2D("M-8 0 L-7 -23 L-17 -15 L-23 -22 L-1 -44 L5 -44 L24 -22 L17 -14 L7 -24 L7 0 Z");
function drawRow(ctx: CanvasRenderingContext2D, index: number, eta: number, f: Flight, spriteAspect: number) {
  if (eta < -.7 || eta > farTime) return;
  const scale = scaleAt(eta);
  const blocked = f.road.blockedLanes(index);
  ctx.save();
  ctx.translate(800, groundY(scale)); ctx.scale(horizontalScale * scale, horizontalScale * scale * spriteAspect);
  ctx.globalAlpha = Math.min(1, (farTime - eta) / 1.5, (eta + .7) / .2);
  for (let lane = 0; lane < f.road.laneCount; lane++) {
    ctx.save(); ctx.translate(f.road.laneCenter(lane), 0);
    if (blocked.includes(lane)) {
      const half = f.road.barrierHalfWidth, height = half * 2 * 49 / 89;
      if (barrier.complete && barrier.naturalWidth) ctx.drawImage(barrier, -half, -height, half * 2, height);
      if (index === f.lastCollisionRow && f.lastHitLanes.includes(lane)) {
        ctx.fillStyle = "#c94143e6";
        ctx.beginPath(); ctx.moveTo(-half * .96, -height * .30); ctx.lineTo(-half * .83, -height * .9);
        ctx.lineTo(half * .81, -height * .92); ctx.lineTo(half * .97, -height * .31);
        ctx.closePath(); ctx.fill();
      }
    } else {
      ctx.scale(1.6, 1.6); ctx.fillStyle = "#96b983"; ctx.fill(arrow);
    }
    ctx.restore();
  }
  ctx.restore();
}

export function paintFlight(canvas: HTMLCanvasElement, f: Flight, limit: number, time = f.time) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const sx = canvas.width / 1600, sy = canvas.height / 900;
  // The ground follows the viewport. Sprites use the same on-screen scale on both axes.
  const spriteAspect = sx / sy;
  ctx.setTransform(sx, 0, 0, sy, 0, 0);
  ctx.clearRect(0, 0, 1600, 900);
  drawLaneMarks(ctx, f, time);
  ctx.save(); ctx.clip(pavement);
  const last = limit ? Math.min(limit - 1, f.attempts + 3) : f.attempts + 3;
  for (let i = last; i >= f.attempts; i--) drawRow(ctx, i, gateTime(i) - time, f, spriteAspect);
  const center = carCenterAt(f, laneChangeProgress(f, time));
  const width = vehicleHalfWidth * horizontalScale * 2, height = width * 128 / 151 * spriteAspect;
  if (car.complete && car.naturalWidth) ctx.drawImage(car, roadX(center, 1) - width / 2, contactY - height, width, height);
  if (f.attempts > 0) drawRow(ctx, f.attempts - 1, gateTime(f.attempts - 1) - time, f, spriteAspect);
  ctx.restore();
}
