import points from "./driving-arrow.points.txt?raw";

// Normalized left-arrow outline, also embedded in the native Windows helper.
const outline = points.trim().split(/\s+/).map(pair => pair.split(",").map(Number));
const arrowClips = [false, true].map(right =>
  "polygon(" + outline.map(([x, y]) => (right ? 100 - x : x) + "% " + y + "%").join(", ") + ")"
);
export const targetClips = [...arrowClips, "none"];
