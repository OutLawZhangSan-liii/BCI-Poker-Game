/* Windows software-pixel regression. No device, visible flicker or changes to other processes. */
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { once } = require("node:events");
const { createInterface } = require("node:readline");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const root = path.resolve(__dirname, "..");

if (process.platform !== "win32") throw new Error("This check requires Windows GDI.");
if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(require("electron"), [__filename], { env, stdio: "inherit", windowsHide: true, timeout: 45000 });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

const { app, BrowserWindow } = require("electron");
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("force-device-scale-factor", "1");
app.commandLine.appendSwitch("disable-gpu");
app.commandLine.appendSwitch("disable-gpu-compositing");
app.setPath("userData", fs.mkdtempSync(path.join(require("node:os").tmpdir(), "driving-stimulus-")));
function measuredHz(samples, col) {
  const crossings = [];
  for (let i = 1; i < samples.length; i++)
    if (samples[i-1][col] < 131 && samples[i][col] >= 131) crossings.push(samples[i][0]);
  assert.ok(crossings.length >= 5, "Too few brightness cycles");
  const levels = samples.map(row => row[col]);
  assert.ok(Math.max(...levels) - Math.min(...levels) > 115, "Insufficient luminance variation");
  const gaps = crossings.slice(1).map((t, i) => t - crossings[i]);
  const longest = Math.max(...gaps);
  console.log("longest observed cycle", col === 1 ? "left" : "right", longest.toFixed(1) + " ms");
  return (crossings.length - 1) * 1000 / (crossings.at(-1) - crossings[0]);
}
app.whenReady().then(async () => {
  const window = new BrowserWindow({ width: 1366, height: 768, opacity: 0, show: false, focusable: false,
    skipTaskbar: true, useContentSize: true, webPreferences: { backgroundThrottling: false,
      sandbox: true, contextIsolation: true, preload: path.join(root, "dist-desktop/preload/preload.cjs") } });
  window.setIgnoreMouseEvents(true);
  window.showInactive();
  window.setContentSize(3840, 2160);
  assert.deepEqual(window.getContentSize(), [3840, 2160]);
  const wc = window.webContents;
  const { installDrivingStimuli } = await import(pathToFileURL(path.join(root, "dist-desktop/main/drivingStimuli.js")));
  installDrivingStimuli(window, pathToFileURL(path.join(root, "dist-renderer/driving-target.html")).href);
  await window.loadURL("data:text/html,<title>Stimulus regression</title>");
  wc.debugger.attach("1.3");
  await wc.debugger.sendCommand("Emulation.setCPUThrottlingRate", { rate: 6 });
  assert.ok(!app.getGPUFeatureStatus().gpu_compositing.startsWith("enabled"));
  assert.ok(!app.getGPUFeatureStatus().rasterization.startsWith("enabled"));
  const levels = Array.from({ length: 65 }, (_, i) => Math.round(131 + 80.1 * Math.sin(i * Math.PI / 32)));
  const bounds = [468, 2619].map(x => ({ x, y: 790, width: 753, height: 753 }));
  const id = require("node:crypto").randomUUID();
  let probe;
  try {
    await wc.executeJavaScript("window.brainGameDesktop.startDrivingStimuli(" +
      [id, bounds, [12, 15], levels].map(arg => JSON.stringify(arg)).join(",") + ")");
    probe = spawn("python", [path.join(__dirname, "driving_stimulus_probe.py"),
      String(window.getNativeWindowHandle().readBigUInt64LE()), String(wc.getOSProcessId()), String(bounds[0].width)], {
      windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    const result = once(probe, "close");
    const output = createInterface({ input: probe.stdout })[Symbol.asyncIterator]();
    const header = await output.next();
    assert.ok(!header.done, "GDI probe failed to locate both native windows");
    const { stimulusPid } = JSON.parse(header.value);
    await sleep(1600);
    const [start, end] = await wc.executeJavaScript("(() => { const start=Date.now(), t=performance.now();" +
      "while(performance.now()-t<2200) {} return [start, Date.now()]; })()");
    const line = await output.next();
    assert.ok(!line.done, "Missing GDI samples");
    const samples = JSON.parse(line.value);
    assert.equal((await result)[0], 0);
    for (const [label, segment, tolerance] of [
      ["full interval", samples, .35],
      ["blocked game", samples.filter(s => s[0] > start + 40 && s[0] < end - 40), .5],
    ]) {
      const measured = [1, 2].map(col => measuredHz(segment, col));
      console.log(label, measured.map(hz => hz.toFixed(2) + " Hz").join(", "));
      measured.forEach((f, i) => assert.ok(Math.abs(f - [12, 15][i]) < tolerance, label));
    }
    const resized = bounds.map(r => ({ ...r, x: r.x + 16, width: 312, height: 312 }));
    await wc.executeJavaScript("window.brainGameDesktop.moveDrivingStimuli(" + JSON.stringify(id) + "," + JSON.stringify(resized) + ")");
    await sleep(150);
    const resizedProbe = spawn("python", [path.join(__dirname, "driving_stimulus_probe.py"),
      String(window.getNativeWindowHandle().readBigUInt64LE()), String(wc.getOSProcessId()), "312", "--geometry-only"],
      { windowsHide: true, stdio: "inherit" });
    assert.equal((await once(resizedProbe, "close"))[0], 0, "Resized arrow contours");
    await wc.executeJavaScript("window.brainGameDesktop.stopDrivingStimuli(" + JSON.stringify(id) + ")");
    for (let i = 0; i < 40; i++) {
      try { process.kill(stimulusPid, 0); } catch { break; }
      await sleep(25);
    }
    assert.throws(() => process.kill(stimulusPid, 0), /ESRCH/);
  } finally { probe?.kill(); window.destroy(); }
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });

