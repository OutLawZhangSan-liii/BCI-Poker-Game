import { app, screen, type BrowserWindow } from "electron";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

export function openWindowsDrivingTargets(owner: BrowserWindow, frequencies: number[], levels: number[], failed: (detail?: string) => void) {
  const handle = owner.getNativeWindowHandle();
  const hwnd = (handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE()).toString();
  const exe = app.isPackaged ? path.join(process.resourcesPath, "driving-targets.exe") :
    fileURLToPath(new URL("../../build/driving-targets.exe", import.meta.url));
  const child = spawn(exe, [hwnd, ...frequencies.map(String), levels.join(",")], {
    windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout });
  let stopped = false, frameReported = false;
  let rejectStart: (error: Error) => void;
  const firstFrame = new Promise<number>((resolve, reject) => {
    rejectStart = reject;
    lines.once("line", line => {
      const ms = Number(line);
      if (Number.isFinite(ms) && ms > 0) {
        frameReported = true;
        resolve(ms);
      } else reject(new Error("无效的刺激起始时刻"));
    });
  });
  let diagnostic = "";
  const fail = (detail: string) => {
    if (stopped) return;
    if (frameReported) failed(diagnostic || undefined);
    else rejectStart(new Error("原生刺激启动失败 · " + detail));
  };
  child.once("error", (error: NodeJS.ErrnoException) => fail(error.code ?? error.message));
  child.once("close", (code, signal) => fail(diagnostic || String(signal ?? ("退出码 " + code))));
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") fail(error.code ?? error.message);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", message => {
    diagnostic = (diagnostic + String(message)).trim().slice(-240);
    if (!stopped) console.error("Driving targets:", diagnostic);
  });
  let currentBounds: Electron.Rectangle[] = [];
  let lastCommand = "";
  const position = () => {
    if (stopped || !currentBounds.length || owner.isDestroyed()) return;
    const display = screen.getDisplayMatching(owner.getBounds());
    const scale = display.scaleFactor * owner.webContents.getZoomFactor();
    const pixels = currentBounds.flatMap(r => [r.x, r.y, r.width, r.height].map(n => Math.round(n * scale)));
    const cross = Math.round(Math.min(18, Math.max(12, currentBounds[0].width * .1)) * scale);
    const stroke = Math.max(1, Math.round(1.5 * scale));
    const command = ["bounds", ...pixels, cross, stroke, Math.round(display.displayFrequency || 60)].join(" ");
    if (command !== lastCommand) { child.stdin.write(command + "\n"); lastCommand = command; }
  };
  // Target rectangles are client-relative; the native popups need fresh screen
  // coordinates even if the renderer layout did not change when the game moved.
  const ownerMoved = () => { lastCommand = ""; position(); };
  owner.on("move", ownerMoved);
  screen.on("display-metrics-changed", position);
  return {
    firstFrame,
    move(bounds: Electron.Rectangle[]) { currentBounds = bounds; position(); },
    stop() {
      stopped = true;
      owner.removeListener("move", ownerMoved);
      screen.removeListener("display-metrics-changed", position);
      rejectStart(new Error("刺激已停止"));
      lines.close();
      child.kill();
    },
  };
}
