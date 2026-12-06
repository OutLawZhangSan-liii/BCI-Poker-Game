import test from "node:test";
import assert from "node:assert/strict";
import { modalBackdrop, titleBarAppearance, presentationPalette } from "./presentation.ts";
import { nativeTitleBarAppearance, validateWindowAppearance } from "../../../desktop/main/windowAppearance.ts";

test("native caption and DOM backdrop use identical compositing for every supported theme", () => {
  for (const theme of ["crayon-paper-v1", "warm-paper-v1", "legacy-green-v1"]) {
    const palette = presentationPalette(theme), { rgb, alpha, css } = modalBackdrop(theme);
    const dimmed = titleBarAppearance(theme, true);
    assert.equal(css, `rgba(${rgb.join(",")},${alpha})`);
    [1, 3, 5].forEach((offset, i) => assert.equal(parseInt(dimmed.color.slice(offset, offset + 2), 16),
      Math.round(parseInt(palette.background.slice(offset, offset + 2), 16) * (1 - alpha) + rgb[i] * alpha)));
    assert.deepEqual(titleBarAppearance(theme, false), { color: palette.background, symbolColor: palette.ink });
  }
  assert.equal(titleBarAppearance("crayon-paper-v1", true).color, "#D6DBE6");
});
test("Windows caption stays transparent from startup through page and modal changes", () => {
  for (const theme of ["crayon-paper-v1", "warm-paper-v1", "legacy-green-v1"]) {
    for (const dimmed of [false, true]) {
      for (const road of [false, true]) {
        const request = validateWindowAppearance(titleBarAppearance(theme, dimmed, road));
        assert.deepEqual(nativeTitleBarAppearance(request, "win32"), { color: "#00000000", symbolColor: presentationPalette(theme).ink });
        assert.deepEqual(nativeTitleBarAppearance(request, "linux"), request);
      }
    }
  }
});

test("native caption accepts theme colors or a transparent background and strips other window options", () => {
  for (const dimmed of [false, true]) {
    const overlay = titleBarAppearance("crayon-paper-v1", dimmed, true);
    assert.deepEqual(validateWindowAppearance(overlay), { color: "#00000000", symbolColor: "#17356B" });
  }
  for (const value of [null, true, {}, { color: "#FAFBFE88", symbolColor: "#17356B" }, { color: "red", symbolColor: "#17356B" }, { color: "#FAFBFE", symbolColor: "transparent" }, { color: 123, symbolColor: "#17356B" }])
    assert.throws(() => validateWindowAppearance(value));
  assert.deepEqual(validateWindowAppearance({ color: "#FAFBFE", symbolColor: "#17356B", height: 999 }), { color: "#FAFBFE", symbolColor: "#17356B" });
});
