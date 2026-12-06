// Artwork is rasterized once, before driving. The moving layer only blits images.
function stamp(width: number, height: number, draw: (ctx: CanvasRenderingContext2D) => void) {
  const image = document.createElement("canvas");
  image.width = width * 2;
  image.height = height * 2;
  const ctx = image.getContext("2d")!;
  ctx.scale(2, 2);
  draw(ctx);
  return image;
}

function coupe(ctx: CanvasRenderingContext2D) {
  ctx.translate(112, 126);
  ctx.lineJoin = "round";
  ctx.fillStyle = "#39495461";
  ctx.beginPath(); ctx.ellipse(0, -1, 110, 11, 0, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "#293947";
  ctx.fillRect(-90, -35, 21, 35); ctx.fillRect(69, -35, 21, 35);
  const body = new Path2D("M-98 -20 Q-102 -37 -94 -57 L-80 -68 L-64 -107 Q-60 -117 -45 -120 Q0 -125 45 -120 Q60 -117 64 -107 L80 -68 L94 -57 Q102 -37 98 -20 L88 -13 H-88 Z");
  ctx.fillStyle = "#7aa5b6"; ctx.fill(body);
  ctx.strokeStyle = "#293f50"; ctx.lineWidth = 3; ctx.stroke(body);
  const glass = new Path2D("M-69 -72 L-54 -103 Q-51 -109 -41 -110 Q0 -114 41 -110 Q51 -109 54 -103 L69 -72 Q0 -66 -69 -72 Z");
  ctx.fillStyle = "#355167"; ctx.fill(glass);
  ctx.save(); ctx.clip(glass);
  ctx.fillStyle = "#718e9e"; ctx.fill(new Path2D("M-65 -111 H-47 V-65 H-65 Z M-39 -111 H-34 V-65 H-39 Z"));
  ctx.strokeStyle = "#adc3ca55"; ctx.lineWidth = 1;
  ctx.stroke(new Path2D("M-70 -83 Q0 -79 70 -83 M-70 -90 Q0 -86 70 -90"));
  ctx.restore();
  ctx.strokeStyle = "#e6e7d9"; ctx.lineWidth = 3; ctx.stroke(glass);
  ctx.fillStyle = "#517d93"; ctx.fill(new Path2D("M-94 -56 Q-66 -70 -53 -67 Q0 -62 53 -67 Q66 -70 94 -56 L96 -34 Q0 -27 -96 -34 Z"));
  ctx.fillStyle = "#dfb86e"; ctx.fillRect(-5, -65, 10, 30);
  ctx.fillStyle = "#293f51"; ctx.fillRect(-96, -29, 192, 14);
  ctx.fillStyle = "#dbe1db"; ctx.fillRect(-92, -26, 184, 4);
  for (const x of [-72, 72]) {
    ctx.fillStyle = "#293d4c"; ctx.fillRect(x - 16, -51, 32, 13);
    ctx.fillStyle = "#c66053"; ctx.fillRect(x - 13, -49, 26, 8);
    ctx.fillStyle = "#f5bb9d"; ctx.fillRect(x - 11, -48, 20, 2);
    ctx.fillStyle = "#f2d6a9"; ctx.fillRect(x + 8, -48, 3, 6);
  }
  ctx.fillStyle = "#eee6ca"; ctx.fillRect(-16, -38, 32, 10);
  ctx.fillStyle = "#6b7776"; ctx.fillRect(-7, -34, 14, 2);
}

function barrier(ctx: CanvasRenderingContext2D, hit: boolean) {
  for (const foot of [15, 185]) {
    ctx.fillStyle = "#354956"; ctx.fillRect(foot - 3, 28, 6, 52); ctx.fillRect(foot - 15, 79, 30, 5);
    ctx.fillStyle = "#80919a"; ctx.fillRect(foot - 2, 43, 2, 36);
  }
  ctx.fillStyle = hit ? "#852f3c" : "#715338"; ctx.fillRect(0, 0, 200, 47);
  ctx.fillStyle = hit ? "#c84249" : "#e99e3c"; ctx.fillRect(3, 3, 194, 41);
  ctx.save();
  ctx.beginPath(); ctx.rect(3, 3, 194, 41); ctx.clip();
  ctx.fillStyle = hit ? "#f6cdba" : "#fff3d8";
  for (let x = -17; x < 200; x += 44) {
    ctx.beginPath(); ctx.moveTo(x, 44); ctx.lineTo(x+15, 44);
    ctx.lineTo(x+36, 3); ctx.lineTo(x+21, 3); ctx.closePath(); ctx.fill();
  }
  ctx.restore();
  ctx.fillStyle = "#ffffff65"; ctx.fillRect(4, 3, 192, 2);
  ctx.fillStyle = "#654c40"; ctx.fillRect(7, 21, 3, 3); ctx.fillRect(190, 21, 3, 3);
}

export const coupeSprite = stamp(224, 138, coupe);
const signWidth = 200, signHeight = 84, padding = 4;

function cacheBarrier(hit: boolean) {
  const full = stamp(signWidth + 2 * padding, signHeight + 2 * padding, ctx => {
    ctx.translate(padding, padding);
    barrier(ctx, hit);
  });
  const levels = [full];
  let source = full;
  while (source.width > 16) {
    const next = document.createElement("canvas");
    next.width = Math.ceil(source.width / 2);
    next.height = Math.ceil(source.height / 2);
    next.getContext("2d")!.drawImage(source, 0, 0, next.width, next.height);
    levels.push(next);
    source = next;
  }
  return levels;
}

const normalBarriers = cacheBarrier(false);
const hitBarriers = cacheBarrier(true);

export function drawBarrierSprite(ctx: CanvasRenderingContext2D, hit: boolean, x: number, ground: number,
  width: number, height: number, pixelsPerUnit: number) {
  const padX = width * padding / signWidth, padY = height * padding / signHeight;
  const paddedWidth = width + 2 * padX;
  const pixelWidth = paddedWidth * pixelsPerUnit;
  const levels = hit ? hitBarriers : normalBarriers;
  // Sample the smallest cached image that still covers the projected width.
  let level = 0;
  while (level + 1 < levels.length && levels[level + 1].width >= pixelWidth) level++;
  // Keep both feet at the projected contact point. The transparent margin lets
  // the sampler blend the outer edge even for a fraction-of-a-pixel movement.
  ctx.drawImage(levels[level], x - paddedWidth / 2, ground - height - padY, paddedWidth, height + 2 * padY);
}

