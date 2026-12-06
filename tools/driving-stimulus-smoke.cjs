/* Default: transparent 4K CPU stress. --desktop: sample three small visible targets after desktop composition. */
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
  const result = spawnSync(process.execPath, [path.join(__dirname, "launch-electron.cjs"), __filename, ...process.argv.slice(2)], { env, stdio: "inherit", windowsHide: true, timeout: 45000 });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

const { app, BrowserWindow, screen } = require("electron");
const desktop = process.argv.includes("--desktop");
const vsync = process.argv.includes("--vsync");
if (vsync && desktop) throw new Error("Run VBlank phase and desktop composition checks separately.");
const software = !desktop || process.argv.includes("--software");
if (software) app.disableHardwareAcceleration();
app.commandLine.appendSwitch("force-device-scale-factor", "1");
if (software) {
  app.commandLine.appendSwitch("disable-gpu");
  app.commandLine.appendSwitch("disable-gpu-compositing");
}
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
  console.log("longest observed cycle", ["left", "right", "center"][col - 1], longest.toFixed(1) + " ms");
  return (crossings.length - 1) * 1000 / (crossings.at(-1) - crossings[0]);
}
app.whenReady().then(async () => {
  if (process.argv.includes("--startup-failure")) {
    await require("./driving-stimulus-recovery.cjs")(root, app.getPath("userData"));
    console.log("PASS native startup failure, restart, stop and interruption after onset");
    app.exit(0);
    return;
  }
  const window = new BrowserWindow({ width: desktop ? 350 : 1366, height: desktop ? 170 : 768, opacity: desktop ? 1 : 0, show: false, focusable: false, frame: desktop,
    skipTaskbar: true, useContentSize: true, webPreferences: { backgroundThrottling: false,
      sandbox: true, contextIsolation: true, preload: path.join(root, "dist-desktop/preload/preload.cjs") } });
  window.setIgnoreMouseEvents(true);
  window.showInactive();
  if (desktop) window.moveTop(); // Same ordinary window band as the real driving game.
  if (!desktop) {
    // Exercise the actual opaque layer parameters without showing large flashing
    // targets on the operator's screen. Keep the window outside all display bounds.
    const edge = Math.min(...screen.getAllDisplays().map(display => display.bounds.x));
    window.setPosition(edge - 4800, 0);
    window.setContentSize(3840, 2160);
    const bounds = window.getBounds();
    assert.ok(bounds.x + bounds.width + 100 < edge, "Large stimulus fixture must be off screen");
    window.setOpacity(1);
    assert.deepEqual(window.getContentSize(), [3840, 2160]);
  }
  const wc = window.webContents;
  const { installDrivingStimuli } = await import(pathToFileURL(path.join(root, "dist-desktop/main/drivingStimuli.js")));
  installDrivingStimuli(window, pathToFileURL(path.join(root, "dist-renderer/driving-target.html")).href);
  await window.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(
    "<title>Stimulus regression</title><style>body{background:#838383}</style><canvas></canvas>" +
    "<script>const c=document.querySelector('canvas').getContext('2d');" +
    "function draw(t){c.fillStyle=t%32>16?'#ddd':'#ccc';c.fillRect(120,90,20,8);requestAnimationFrame(draw)}requestAnimationFrame(draw)</script>"));
  wc.debugger.attach("1.3");
  await wc.debugger.sendCommand("Emulation.setCPUThrottlingRate", { rate: 6 });
  if (software) {
    assert.ok(!app.getGPUFeatureStatus().gpu_compositing.startsWith("enabled"));
    assert.ok(!app.getGPUFeatureStatus().rasterization.startsWith("enabled"));
  }
  const levels = Array.from({ length: 65 }, (_, i) => Math.round(131 + 80.1 * Math.sin(i * Math.PI / 32)));
  const frequencies = [12, 15, 13];
  const bounds = desktop || vsync ? [56, 208, 132].map(x => ({ x, y: 48, width: 40, height: 40 })) : [468, 2619, 1544].map(x => ({ x, y: 790, width: 753, height: 753 }));
  const id = require("node:crypto").randomUUID();
  let probe;
  try {
    await wc.executeJavaScript("window.brainGameDesktop.startDrivingStimuli(" +
      [id, bounds, frequencies, levels].map(arg => JSON.stringify(arg)).join(",") + ")");
    probe = spawn("python", [path.join(__dirname, "driving_stimulus_probe.py"),
      String(window.getNativeWindowHandle().readBigUInt64LE()), String(wc.getOSProcessId()), String(bounds[0].width), ...(desktop ? ["--desktop"] : []), ...(vsync ? ["--vsync"] : [])], {
      windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    const result = once(probe, "close");
    const output = createInterface({ input: probe.stdout })[Symbol.asyncIterator]();
    const header = await output.next();
    assert.ok(!header.done, "GDI probe failed to locate the three native targets");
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
      const measured = frequencies.map((_, i) => measuredHz(segment, i + 1));
      console.log(label, measured.map(hz => hz.toFixed(2) + " Hz").join(", "));
      measured.forEach((f, i) => assert.ok(Math.abs(f - frequencies[i]) < tolerance, label));
    }
    const size = desktop ? 50 : 312;
    const resized = bounds.map(r => ({ ...r, x: r.x + 16, width: size, height: size }));
    const [x, y] = window.getPosition();
    window.setPosition(x + 20, y + 10);
    await wc.executeJavaScript("window.brainGameDesktop.moveDrivingStimuli(" + JSON.stringify(id) + "," + JSON.stringify(resized) + ")");
    await sleep(150);
    const resizedProbe = spawn("python", [path.join(__dirname, "driving_stimulus_probe.py"),
      String(window.getNativeWindowHandle().readBigUInt64LE()), String(wc.getOSProcessId()), String(size), "--geometry-only", String(resized[0].x), String(resized[0].y)],
      { windowsHide: true, stdio: "inherit" });
    assert.equal((await once(resizedProbe, "close"))[0], 0, "Resized arrows and central square");
    await wc.executeJavaScript("window.brainGameDesktop.stopDrivingStimuli(" + JSON.stringify(id) + ")");
    for (let i = 0; i < 40; i++) {
      try { process.kill(stimulusPid, 0); } catch { break; }
      await sleep(25);
    }
    assert.throws(() => process.kill(stimulusPid, 0), /ESRCH/);
  } finally { probe?.kill(); window.destroy(); }
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });

