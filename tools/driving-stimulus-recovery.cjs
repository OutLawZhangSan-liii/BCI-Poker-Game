// Verify native startup errors, relaunch, cancellation and interruption through the real IPC.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { pathToFileURL } = require("node:url");
const { BrowserWindow } = require("electron");

module.exports = async function checkStartupRecovery(root, profile) {
  const dir = path.join(profile, "compiled", "main");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(profile, "package.json"), '{"type":"module"}');
  for (const name of ["drivingStimuli.js", "windowsDrivingTargets.js"]) {
    fs.copyFileSync(path.join(root, "dist-desktop", "main", name), path.join(dir, name));
  }
  const { installDrivingStimuli } = await import(pathToFileURL(path.join(dir, "drivingStimuli.js")));
  const owner = new BrowserWindow({ show: false, opacity: 0, focusable: false, skipTaskbar: true,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false,
      preload: path.join(root, "dist-desktop/preload/preload.cjs") } });
  try {
    owner.showInactive();
    installDrivingStimuli(owner, pathToFileURL(path.join(root, "dist-renderer/driving-target.html")).href);
    await owner.loadURL("data:text/html,<title>Driving startup recovery</title>");
    const wc = owner.webContents;
    await wc.executeJavaScript("window.errors = []; window.brainGameDesktop.onDrivingStimulusError((id, why) => window.errors.push([id, why])); true");
    const levels = Array.from({ length: 65 }, (_, i) => Math.round(131 + 80.1 * Math.sin(i * Math.PI / 32)));
    const bounds = [20, 160, 90].map(x => ({ x, y: 20, width: 40, height: 40 }));
    const call = (method, ...args) => wc.executeJavaScript("window.brainGameDesktop." + method +
      "(" + args.map(v => JSON.stringify(v)).join(",") + ")");
    const hasWebTargets = () => owner.contentView.children.some(v => v.webContents?.getURL().includes("driving-target.html"));
    const start = id => call("startDrivingStimuli", id, bounds, [12, 15, 13], levels);
    await assert.rejects(start(randomUUID()), /ENOENT/);
    assert.equal(hasWebTargets(), false);
    assert.deepEqual(await wc.executeJavaScript("window.errors"), []);

    const binary = path.join(profile, "build", "driving-targets.exe");
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.copyFileSync(path.join(root, "build", "driving-targets.exe"), binary);
    const hwnd = String(owner.getNativeWindowHandle().readBigUInt64LE());
    const probe = path.join(root, "tools", "driving_stimulus_probe.py");
    for (const interrupt of [false, true]) {
      const id = randomUUID();
      const result = await start(id);
      assert.ok(result.firstFrame > 0 && result.epoch === result.firstFrame);
      assert.equal(hasWebTargets(), false);
      const pid = Number(execFileSync("python", [probe, hwnd, String(wc.getOSProcessId()), "40", "--pid-only"],
        { windowsHide: true, encoding: "utf8" }).trim());
      assert.ok(Number.isInteger(pid) && pid > 0 && pid !== process.pid);
      if (interrupt) process.kill(pid);
      else await call("stopDrivingStimuli", id);
      let stillRunning = true;
      for (let n = 0; n < 100; n++) {
        try { process.kill(pid, 0); } catch (error) {
          if (error.code !== "ESRCH") throw error;
          stillRunning = false;
        }
        if (!stillRunning && (!interrupt || await wc.executeJavaScript("window.errors.length"))) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(stillRunning, false);
      assert.equal(hasWebTargets(), false);
      assert.deepEqual(await wc.executeJavaScript("window.errors"), interrupt ? [[id, "刺激进程已中断"]] : []);
    }
  } finally { owner.destroy(); }
};
