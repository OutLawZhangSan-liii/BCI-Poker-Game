import { app, screen, type BrowserWindow } from "electron";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

export function openWindowsDrivingTargets(owner: BrowserWindow, frequencies: number[], levels: number[], failed: () => void) {
  const handle = owner.getNativeWindowHandle();
  const hwnd = (handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE()).toString();
  const exe = app.isPackaged ? path.join(process.resourcesPath, "driving-targets.exe") :
    fileURLToPath(new URL("../../build/driving-targets.exe", import.meta.url));
  const child = spawn(exe, [hwnd, ...frequencies.map(String), levels.join(",")], {
    windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout });
  let stopped = false;
  let rejectStart: (error: Error) => void;
  const firstFrame = new Promise<number>((resolve, reject) => {
    rejectStart = reject;
    lines.once("line", line => {
      const ms = Number(line);
      if (Number.isFinite(ms) && ms > 0) resolve(ms);
      else reject(new Error("无效的刺激起始时刻"));
    });
  });
  const fail = () => {
    rejectStart(new Error("刺激进程已退出"));
    if (!stopped) failed();
  };
  child.once("error", fail);
  child.once("exit", fail);
  child.stdin.on("error", fail);
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", message => { if (!stopped) console.error("Driving targets:", String(message).trim()); });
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
  owner.on("move", position);
  screen.on("display-metrics-changed", position);
  return {
    firstFrame,
    move(bounds: Electron.Rectangle[]) { currentBounds = bounds; position(); },
    stop() {
      stopped = true;
      owner.removeListener("move", position);
      screen.removeListener("display-metrics-changed", position);
      rejectStart(new Error("刺激已停止"));
      lines.close();
      child.kill();
    },
  };
}
