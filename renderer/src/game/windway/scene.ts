import { carCenterAt, corridorHalfWidth, gateTime, laneChangeProgress, vehicleHalfWidth, type Flight } from "./flight";
import { coupeSprite, drawBarrierSprite } from "./roadSprites";
import { drawLandscape } from "./roadLandscape";

const horizon = 235, contactY = 688, farTime = 22;
const scaleAt = (eta: number) => 1 / (1 + .5 * eta);
const groundY = (scale: number) => horizon + (contactY - horizon) * scale;
const roadX = (worldX: number, scale: number) => 800 + worldX * scale;
const front = (900 - horizon) / (contactY - horizon);
// Project a strip of ground. Upright sprites use this projection only at their feet.
function strip(ctx: CanvasRenderingContext2D, x: number, half: number, far: number, near: number) {
  ctx.moveTo(roadX(x - half, far), groundY(far));
  ctx.lineTo(roadX(x + half, far), groundY(far));
  ctx.lineTo(roadX(x + half, near), groundY(near));
  ctx.lineTo(roadX(x - half, near), groundY(near)); ctx.closePath();
}

export function paintPavement(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(canvas.width / 1600, 0, 0, canvas.height / 900, 0, 0);
  drawLandscape(ctx, horizon);
  const sx = Math.min(canvas.width / 1600, canvas.height / 900);
  ctx.setTransform(sx, 0, 0, canvas.height / 900, (canvas.width - 1600 * sx) / 2, 0);
  ctx.fillStyle = "#a9b8b5"; ctx.beginPath(); strip(ctx, 0, corridorHalfWidth + 17, 0, front); ctx.fill();
  ctx.fillStyle = "#8999a5"; ctx.beginPath(); strip(ctx, 0, corridorHalfWidth, 0, front); ctx.fill();
  ctx.fillStyle = "#f7f6e9"; ctx.beginPath();
  for (const side of [-1, 1]) strip(ctx, side * (corridorHalfWidth - 7), 4, 0, front);
  ctx.fill();
}

function drawLaneMarks(ctx: CanvasRenderingContext2D, f: Flight, time: number) {
  const spacing = 1.18, last = Math.floor((time - 1) / spacing);
  ctx.beginPath();
  for (let n = Math.ceil((time + farTime) / spacing); n >= last; n--) {
    const eta = n * spacing - time;
    const far = scaleAt(eta + .38), near = Math.min(front, scaleAt(Math.max(-1, eta)));
    if (far >= near) continue;
    for (let lane = 1; lane < f.road.laneCount; lane++) {
      strip(ctx, f.road.laneCenter(lane) - f.road.laneWidth / 2, 3, far, near);
    }
    if (n % 2 || eta < -.7) continue;
    const scale = scaleAt(eta), y = groundY(scale);
    for (const side of [-1, 1]) {
      const x = roadX(side * (corridorHalfWidth + 46), scale);
      ctx.fillStyle = "#f8f5e8"; ctx.fillRect(x - 4*scale, y - 52*scale, 8*scale, 52*scale);
      ctx.fillStyle = "#526b78"; ctx.fillRect(x - 4*scale, y - 44*scale, 8*scale, 12*scale);
    }
  }
  ctx.fillStyle = "#f1f0e8"; ctx.fill();
}

function drawRow(ctx: CanvasRenderingContext2D, f: Flight, index: number, time: number, aspect: number, pixelsPerUnit: number) {
  const eta = gateTime(index) - time;
  if (eta < -.95 || eta > farTime) return;
  const scale = scaleAt(eta), y = groundY(scale);
  const width = 2 * f.road.barrierHalfWidth * scale, height = 84 * scale * aspect;
  ctx.globalAlpha = Math.min(1, (farTime - eta) / 2, (eta + .95) / .25);
  for (const lane of f.road.blockedLanes(index)) {
    const hit = f.lastCollisionRow === index && f.lastHitLanes.includes(lane);
    const x = roadX(f.road.laneCenter(lane), scale);
    drawBarrierSprite(ctx, hit, x, y, width, height, pixelsPerUnit);
  }
  ctx.globalAlpha = 1;
}

export function paintFlight(canvas: HTMLCanvasElement, f: Flight, limit: number, time = f.time) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const sy = canvas.height / 900, sx = Math.min(canvas.width / 1600, sy), aspect = sx / sy;
  ctx.resetTransform();
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(sx, 0, 0, sy, (canvas.width - 1600 * sx) / 2, 0);
  const roadTime = f.roadTime + (time - f.time) * f.speedMultiplier;
  drawLaneMarks(ctx, f, roadTime);
  const last = limit ? Math.min(limit - 1, f.attempts + 3) : f.attempts + 3;
  for (let i = last; i >= f.attempts; i--) drawRow(ctx, f, i, roadTime, aspect, sx);
  const x = roadX(carCenterAt(f, laneChangeProgress(f, time)), 1);
  // The bumper is 200 artwork units wide. The extra transparent margin holds its shadow.
  const carScale = vehicleHalfWidth / 100;
  ctx.drawImage(coupeSprite, x - 112 * carScale, contactY - 126 * carScale * aspect,
    224 * carScale, 138 * carScale * aspect);
  if (f.attempts > 0) drawRow(ctx, f, f.attempts - 1, roadTime, aspect, sx);
}
