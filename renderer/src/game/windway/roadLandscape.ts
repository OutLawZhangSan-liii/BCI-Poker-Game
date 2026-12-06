// Static landscape in the pavement canvas' 1600 × 900 reference space.
const distantRidge = new Path2D(
  "M-4 225 Q30 215 53 211 L81 204 Q101 202 123 188 L148 177 Q154 173 161 175 " +
  "L178 181 L202 178 Q216 175 232 163 L258 151 Q266 146 273 149 L294 163 " +
  "L309 169 L327 167 Q348 169 365 181 L408 197 Q442 189 462 188 " +
  "Q485 180 501 183 L539 198 Q559 203 582 201 Q606 198 629 206 " +
  "L665 213 Q708 210 741 219 Q775 222 808 218 L844 211 Q874 203 898 207 " +
  "L916 209 Q940 203 958 190 L988 174 Q997 170 1006 173 L1030 180 L1057 172 " +
  "Q1074 166 1094 148 L1117 137 Q1123 133 1130 137 L1152 151 L1173 157 " +
  "L1190 154 Q1201 152 1215 158 L1247 177 L1273 186 Q1304 181 1325 188 " +
  "L1362 201 Q1384 198 1405 190 L1429 179 Q1438 176 1448 180 " +
  "L1488 197 L1517 202 Q1550 197 1570 201 L1604 211");
const nearRidge = new Path2D(
  "M-4 232 Q28 226 52 220 L82 210 Q99 208 113 211 L139 213 " +
  "Q157 212 178 203 L214 191 Q223 188 236 190 L266 198 Q283 205 302 204 " +
  "Q331 198 351 186 L382 174 Q392 170 404 174 L429 185 L450 187 " +
  "Q467 186 492 195 L530 207 Q561 216 592 210 L623 205 Q639 204 652 209 " +
  "Q683 224 711 222 L746 219 Q775 219 804 229 Q843 228 877 221 L915 214 " +
  "Q939 210 958 212 Q985 216 1014 205 L1048 194 Q1064 190 1081 195 " +
  "L1118 206 Q1145 210 1166 198 L1201 181 Q1213 176 1226 180 L1249 188 " +
  "L1266 187 Q1287 187 1306 198 L1342 211 Q1378 216 1410 207 " +
  "L1442 198 Q1460 194 1478 200 L1519 213 Q1559 218 1604 209");
const mountainPencil = new Path2D(
  "M249 158 l-18 14 -12 5 m31 -14 -12 9 M273 155 l13 18 14 11 " +
  "M365 185 l-19 11 -12 3 M393 178 q-10 5 -15 15 l-13 9 m10 -3 -8 7 " +
  "M411 184 l18 12 9 1 M211 196 l-16 6 -9 6 M497 191 l16 11 " +
  "M987 180 l-16 12 -12 5 M1118 141 l-14 18 -14 10 m16 -6 -8 10 " +
  "M1131 143 l12 17 18 10 M1194 159 l12 9 8 10 M1205 186 l-13 13 -15 8 " +
  "M1222 185 l15 12 12 4 M1430 186 l-17 10 M1456 202 l-15 7 -8 6");
const shrub = new Path2D(
  "M-22 0 Q-27 -6 -22 -11 Q-19 -15 -14 -14 Q-16 -23 -8 -25 " +
  "Q-2 -28 2 -21 Q7 -30 14 -26 Q21 -24 18 -17 Q26 -17 27 -10 Q31 -3 23 0 " +
  "Q13 4 5 1 Q-6 5 -13 2 Q-18 4 -22 0 Z");
const twigs = new Path2D("M-8 1 l1 -10 -5 -5 M-7 -9 l5 -6 M4 1 l5 -14 5 -4 M8 -10 l-3 -5");
const grass = new Path2D("M-7 0 q0 -5 -5 -10 M-3 1 q-1 -8 1 -16 M1 0 q2 -7 7 -10 M10 0 l3 -5");
const stones = new Path2D(
  "M-18 0 q1 -8 7 -10 q6 -3 11 1 l5 7 q-10 4 -23 2 Z " +
  "M7 1 q2 -6 6 -7 q5 0 8 6 q-6 3 -14 1 Z");

function drawRidge(ctx: CanvasRenderingContext2D, outline: Path2D, wash: string, pencil: string) {
  const slope = new Path2D(outline);
  slope.lineTo(1604, 240);
  slope.lineTo(-4, 240);
  slope.closePath();
  ctx.fillStyle = wash;
  ctx.fill(slope);
  ctx.strokeStyle = pencil;
  ctx.lineWidth = 1.4;
  ctx.stroke(outline);
  ctx.save();
  ctx.clip(slope);
  // Short, broken diagonal strokes leave the paper visible between pencil marks.
  ctx.globalAlpha = .23;
  ctx.lineWidth = .85;
  ctx.beginPath();
  for (let row = 0; row < 13; row++) {
    for (let x = -20 + (row * 31) % 43; x < 1600; x += 43) {
      const offset = Math.sin(x * 1.7 + row) * 6;
      const y = 142 + row * 8 + offset;
      ctx.moveTo(x + offset, y + 2);
      ctx.lineTo(x + 16, y - 4 - offset / 3);
    }
  }
  ctx.stroke();
  ctx.restore();
}

function drawDetail(ctx: CanvasRenderingContext2D, x: number, y: number, size: number,
  shape: Path2D, fill?: string, veins?: Path2D) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size, size);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill(shape);
  }
  ctx.stroke(shape);
  if (veins) ctx.stroke(veins);
  ctx.restore();
}

export function drawLandscape(ctx: CanvasRenderingContext2D, horizon: number) {
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  drawRidge(ctx, distantRidge, "#dbe5e4", "#a3b9b9");
  drawRidge(ctx, nearRidge, "#cad9d0", "#97afa1");
  ctx.strokeStyle = "#a6bbb0";
  ctx.lineWidth = 1.2;
  ctx.stroke(mountainPencil);
  ctx.fillStyle = "#e4e9e3";
  ctx.fillRect(0, horizon, 1600, 900 - horizon);

  ctx.strokeStyle = "#869b8d";
  ctx.lineWidth = 1.6;
  drawDetail(ctx, 150, 359, .75, shrub, "#b7cbb6", twigs);
  drawDetail(ctx, 180, 362, .53, grass);
  drawDetail(ctx, 474, 282, .42, grass);
  drawDetail(ctx, 87, 619, .92, stones, "#c2cbc2");
  drawDetail(ctx, 62, 622, .8, grass);
  drawDetail(ctx, 1192, 277, .38, shrub, "#b7cbb6", twigs);
  drawDetail(ctx, 1472, 392, .66, stones, "#c2cbc2");
  drawDetail(ctx, 1494, 391, .51, grass);
  drawDetail(ctx, 1511, 577, .96, grass);
  ctx.restore();
}

