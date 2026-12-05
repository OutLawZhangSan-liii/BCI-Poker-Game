import { app, BrowserWindow, ipcMain, Menu, shell } from "electron";
import { installDrivingStimuli } from "./drivingStimuli.js";
import { disableWindowTransitions } from "./windowTransitions.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GatewaySidecar } from "./sidecar.js";
import { IPC } from "./types.js";
import { validateWindowAppearance } from "./windowAppearance.js";
import { ChallengeStore } from "./challengeStore.js";
import { runChallengeSmoke } from "./challengeSmoke.js";

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(currentDirectory, "../..");
const packageSmoke = process.env.BRAIN_GAME_PACKAGE_SMOKE === "1";
const challengeSmoke = process.env.BRAIN_GAME_CHALLENGE_SMOKE === "1" && !app.isPackaged;
if (challengeSmoke && !process.env.BRAIN_GAME_SMOKE_USER_DATA) throw new Error("挑战模拟验收必须指定隔离数据目录");
let mainWindow: BrowserWindow | null = null;
let sidecar: GatewaySidecar | null = null;
let quitting = false;

// The capture/smoke environment may not provide a usable GPU process (for
// example, a missing driver DLL).  Opt into Chromium's software compositor
// before app readiness so the complete production page can still render and
// be captured.  Normal launches keep the platform default.
if (process.env.BRAIN_GAME_SCREENSHOT === "1" || process.env.BRAIN_GAME_RENDERER_SMOKE_TEST === "1" || challengeSmoke) {
  app.commandLine.appendSwitch("disable-gpu");
  app.commandLine.appendSwitch("disable-gpu-compositing");
  app.commandLine.appendSwitch("in-process-gpu");
  app.commandLine.appendSwitch("no-sandbox");
  app.disableHardwareAcceleration();
}

if (process.env.BRAIN_GAME_SMOKE_USER_DATA) {
  const smokeUserData = path.resolve(process.env.BRAIN_GAME_SMOKE_USER_DATA);
  app.setPath("userData", smokeUserData);
  app.setPath("cache", path.join(smokeUserData, "cache"));
}

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) app.quit();

function createDirectories() {
  const localRoot = path.join(app.getPath("userData"));
  const sessions = packageSmoke && process.env.BRAIN_GAME_SMOKE_USER_DATA
    ? path.join(localRoot, "test-sessions")
    : path.join(app.getPath("documents"), "BrainGame", "Sessions");
  const directories = {
    logs: path.join(localRoot, "logs"),
    syncQueue: path.join(localRoot, "sync-queue"),
    sessions,
  };
  for (const directory of Object.values(directories)) {
    fs.mkdirSync(directory, { recursive: true });
  }
  return directories;
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: "神工 · 神游",
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#FAFBFE", symbolColor: "#17356B", height: 64 },
    icon: app.isPackaged
      ? path.join(process.resourcesPath, "app-icon.ico")
      : path.join(projectRoot, "packaging", "icon.ico"),
    backgroundColor: "#FAFBFE",
    webPreferences: {
      preload: path.join(currentDirectory, "../preload/preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: !challengeSmoke,
      additionalArguments: challengeSmoke ? ["--challenge-smoke"] : [],
    },
  });
  const transitionsReady = disableWindowTransitions(window.getNativeWindowHandle()).catch(error => console.error(error));
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  if (process.env.BRAIN_GAME_RENDERER_SMOKE_TEST === "1") {
    window.webContents.on("console-message", (_event, level, message, line, sourceId) => {
      console.error(`RENDERER_CONSOLE level=${level} ${message} (${sourceId}:${line})`);
    });
    window.webContents.on("did-fail-load", (_event, code, description, url) => {
      console.error(`RENDERER_LOAD_FAILED code=${code} ${description} url=${url}`);
    });
  }
  window.webContents.on("will-navigate", (event, targetUrl) => {
    if (targetUrl !== window.webContents.getURL()) event.preventDefault();
  });
  window.on("ready-to-show", () => { void transitionsReady.then(() => { if (!window.isDestroyed() && !packageSmoke && !challengeSmoke) window.show(); }); });
  window.on("closed", () => {
    mainWindow = null;
  });
  const developmentUrl = app.isPackaged ? undefined : process.env.VITE_DEV_SERVER_URL;
  installDrivingStimuli(window, developmentUrl ? new URL("driving-target.html", developmentUrl).href :
    pathToFileURL(path.join(projectRoot, "dist-renderer", "driving-target.html")).href);
  if (developmentUrl) void window.loadURL(developmentUrl);
  else void window.loadFile(path.join(projectRoot, "dist-renderer", "index.html"));
  return window;
}

function registerIpc(sessionsDirectory: string): void {
  const challengeDirectory = process.env.BRAIN_GAME_SMOKE_USER_DATA
    ? path.join(app.getPath("userData"), "test-challenges")
    : path.join(app.getPath("documents"), "BrainGame", "Challenges");
  const challenges = new ChallengeStore(challengeDirectory);
  const requireMainWindow = (event: Electron.IpcMainInvokeEvent) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame)
      throw new Error("无法访问挑战记录");
  };
  ipcMain.handle(IPC.challengeCreate, (event, record: unknown) => { requireMainWindow(event); return challenges.create(record); });
  ipcMain.handle(IPC.challengeGet, (event, id: string) => { requireMainWindow(event); return challenges.get(id); });
  ipcMain.handle(IPC.challengeList, (event) => { requireMainWindow(event); return challenges.list(); });
  ipcMain.handle(IPC.challengeSave, (event, record: unknown) => { requireMainWindow(event); return challenges.save(record); });
  ipcMain.handle(IPC.windowAppearance, (event, value: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame)
      throw new Error("无法更新窗口外观");
    const appearance = validateWindowAppearance(value);
    if (process.platform === "win32" || process.platform === "linux") mainWindow.setTitleBarOverlay(appearance);
  });
  ipcMain.handle(IPC.getStatus, () => sidecar?.getStatus() ?? "stopped");
  ipcMain.handle(IPC.getConnection, () => sidecar?.getConnection() ?? null);
  ipcMain.handle(IPC.restart, async () => sidecar?.restart());
  ipcMain.handle(IPC.openSessionFolder, async (_event, sessionId?: string) => {
    const target = sessionId ? path.join(sessionsDirectory, sessionId) : sessionsDirectory;
    const resolved = path.resolve(target);
    if (resolved !== path.resolve(sessionsDirectory) && !resolved.startsWith(path.resolve(sessionsDirectory) + path.sep)) {
      throw new Error("invalid session path");
    }
    const error = await shell.openPath(resolved);
    if (error) throw new Error(error);
  });
}

async function runScreenshotCheck(window: BrowserWindow): Promise<void> {
  if (window.webContents.isLoadingMainFrame()) {
    await new Promise<void>((resolve) => window.webContents.once("did-finish-load", () => resolve()));
  }
  const screenshotDirectory = process.env.BRAIN_GAME_SCREENSHOT_DIR || app.getPath("userData");
  fs.mkdirSync(screenshotDirectory, { recursive: true });
  const capture = async (name: string) => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    fs.writeFileSync(path.join(screenshotDirectory, `${name}.png`), (await window.webContents.capturePage()).toPNG());
  };
  const clickButton = async (label: string) => {
    const clicked = await window.webContents.executeJavaScript(`(() => {
      const button = [...document.querySelectorAll('button')].find(item => item.textContent?.includes(${JSON.stringify(label)}));
      if (!button || button.disabled) return false;
      button.click(); return true;
    })()`);
    if (!clicked) throw new Error(`Screenshot check could not click ${label}`);
  };
  await new Promise((resolve) => setTimeout(resolve, 700));
  await capture("game");
  await clickButton("设备与实验");
  await capture("lab");
  await clickButton("教学模式");
  await capture("teaching");
  await clickButton("游戏牌桌");
  await clickButton("开始本局");
  await clickButton("开始发牌");
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const stimulusState = await window.webContents.executeJavaScript(`({
    stage: document.querySelector('.game-console__status')?.textContent,
    canvasCount: document.querySelectorAll('.stimulus-canvas').length,
    alert: document.querySelector('[role="alert"]')?.textContent ?? null,
  })`);
  await capture("stimulus");
  console.log(`SCREENSHOT_CHECK_RESULT=${JSON.stringify(stimulusState)}`);
}

async function runRendererSmokeTest(window: BrowserWindow): Promise<void> {
  if (window.webContents.isLoadingMainFrame()) {
    await new Promise<void>((resolve) => window.webContents.once("did-finish-load", () => resolve()));
  }
  const result = await window.webContents.executeJavaScript(`(async () => {
    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    for (let i = 0; i < 100 && !document.querySelector('.game-setup-status'); i++) {
      document.querySelector('.intro-flip')?.click();
      await sleep(100);
    }
    const status = document.querySelector('.game-setup-status');
    if (status?.textContent.trim() !== '等待开始' || status.querySelector('select')) {
      throw new Error('牌桌待机提示应为「等待开始」');
    }
    if (status.querySelector('button') || document.querySelector('[aria-label="识别验证"]')) {
      throw new Error('牌桌仍有独立验证入口');
    }
    const promptStyle = node => {
      const style = getComputedStyle(node);
      return [style.fontFamily, style.fontSize, style.color, style.textAlign].join('|');
    };
    const tablePromptStyle = promptStyle(status);
    const start = document.querySelector('.game-start-action button');
    if (!start || start.disabled) throw new Error('正式游戏入口不可用');
    start.click();
    await sleep(100);
    const rules = document.querySelector('.game-rules-modal');
    if (!rules) throw new Error('无法打开游戏规则');
    rules.querySelector('.game-modal__actions .secondary').click();
    await sleep(100);
    [...document.querySelectorAll('.view-nav button')].find(button => button.textContent.trim() === '公路驾驶')?.click();
    await sleep(100);
    const flightStatus = document.querySelector('.windway-tools .game-setup-status');
    if (flightStatus?.textContent.trim() !== '等待开始' || promptStyle(flightStatus) !== tablePromptStyle) {
      throw new Error('公路驾驶待机提示的文字和样式应与牌桌一致');
    }
    const flightStart = document.querySelector('.windway-start-action button');
    if (flightStart?.textContent.trim() !== '开始驾驶' || !flightStart.disabled ||
        !document.getElementById(flightStart.getAttribute('aria-describedby'))?.textContent.includes('开始采集')) {
      throw new Error('公路驾驶应直接提供开始驾驶入口，并在按钮旁提示采集要求');
    }
    const settings = [...document.querySelectorAll('.windway .game-control-label')].map(element => element.textContent);
    if (settings.join('/') !== '难度/局长' || document.querySelector('.windway-rules')?.textContent.includes('在线测试')) {
      throw new Error('公路驾驶仍有在线测试设置或说明');
    }
    return { gameRulesOpened: true, sharedSetupPrompt: true, freeFlightOnly: true };
  })()`);
  console.log(`RENDERER_SMOKE_RESULT=${JSON.stringify(result)}`);
}

app.on("second-instance", () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  if (process.platform === "win32") app.setAppUserModelId("cn.shengong.shenyou.bcipoker");
  const directories = createDirectories();
  sidecar = new GatewaySidecar({
    projectRoot,
    logsDirectory: directories.logs,
    sessionsDirectory: directories.sessions,
    packagedExecutable: app.isPackaged
      ? path.join(process.resourcesPath, "device_gateway", "device_gateway.exe")
      : undefined,
  });
  registerIpc(directories.sessions);
  mainWindow = createWindow();
  sidecar.on("status", (status) => mainWindow?.webContents.send(IPC.statusChanged, status));
  sidecar.on("stderr", (message) => console.error(`[device-gateway] ${message}`));
  if (challengeSmoke) {
    try { await runChallengeSmoke(mainWindow, app.getPath("userData")); }
    catch (error) { console.error("CHALLENGE_SMOKE_FAILED", error); process.exitCode = 1; }
    finally { app.quit(); }
    return;
  }
  if (process.env.BRAIN_GAME_SCREENSHOT === "1") {
    try {
      await runScreenshotCheck(mainWindow);
    } catch (error) {
      console.error("SCREENSHOT_CHECK_FAILED", error);
      app.exit(1);
      return;
    }
    app.quit();
    return;
  }
  try {
    await sidecar.start();
  } catch (error) {
    console.error("Failed to start device gateway", error);
    if (packageSmoke) {
      fs.writeFileSync(path.join(app.getPath("userData"), "package-smoke.json"), JSON.stringify({ success: false, error: String(error) }));
      app.exit(1);
    }
    return;
  }
  if (packageSmoke && mainWindow) {
    try {
      if (mainWindow.webContents.isLoadingMainFrame()) {
        await new Promise<void>((resolve, reject) => {
          mainWindow!.webContents.once("did-finish-load", () => resolve());
          mainWindow!.webContents.once("did-fail-load", (_event, code, description) => reject(new Error(`${code}: ${description}`)));
        });
      }
      if (process.env.BRAIN_GAME_BRAND_PREVIEW === "1") {
        await mainWindow.webContents.executeJavaScript(`(async () => {
          await document.fonts.ready;
          for (let i = 0; i < 80 && !document.querySelector('.intro-flip--running'); i++)
            await new Promise(resolve => setTimeout(resolve, 25));
          if (!document.querySelector('.intro-flip--running')) throw new Error('Intro did not start');
        })()`);
        for (const [name, time] of [["intro-before", 2700], ["intro-drawing", 3150], ["intro-complete", 3750]] as const) {
          const preview = await mainWindow.webContents.executeJavaScript(`(() => {
            const intro = document.querySelector('.intro-flip');
            for (const animation of intro.getAnimations({ subtree: true })) {
              animation.pause(); animation.currentTime = ${time};
            }
            const logo = intro.querySelector('.intro-flip__neuron');
            const trace = intro.querySelector('.intro-flip__neuron-trace');
            return { wordmarkPresent: Boolean(intro.querySelector('.brand-wordmark')),
              logoPresent: Boolean(logo), dashOffset: getComputedStyle(trace).strokeDashoffset };
          })()`);
          await new Promise(resolve => setTimeout(resolve, 80));
          fs.writeFileSync(path.join(app.getPath("userData"), `${name}.png`), (await mainWindow.webContents.capturePage()).toPNG());
          console.log(`BRAND_PREVIEW=${JSON.stringify({ name, ...preview })}`);
        }
        await mainWindow.webContents.executeJavaScript(`document.querySelector('.intro-flip').click()`);
      }
      const ui = await mainWindow.webContents.executeJavaScript(`(async () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
        await sleep(6000);
        const sections = [];
        for (const label of ['教学模式', '公路驾驶', '游戏牌桌']) {
          const button = [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === label);
          if (!button) throw new Error('Missing navigation: ' + label);
          button.click(); await sleep(400); sections.push(label);
        }
        const trigger = document.querySelector('.device-controls__trigger');
        trigger.click(); await sleep(120);
        const devicePanel = document.querySelector('.device-controls__panel:popover-open');
        if (!devicePanel) throw new Error('Device controls did not open');
        devicePanel.querySelector('.device-controls__close').click();
        return { sections, gatewayStatus: await window.brainGameDesktop.getGatewayStatus(),
          preloadAvailable: !!window.brainGameDesktop,
          brokenImages: [...document.images].filter(image => !image.complete || !image.naturalWidth).length,
          textLength: document.body.innerText.length };
      })()`);
      if (ui.gatewayStatus !== "ready" || ui.brokenImages > 0 || ui.textLength < 50) {
        throw new Error(`Packaged application verification failed: ${JSON.stringify(ui)}`);
      }
      const headerChecks = [];
      for (const [width, height] of [[1920, 1080], [1280, 800], [960, 640]]) {
        mainWindow.setContentSize(width, height);
        const checks = await mainWindow.webContents.executeJavaScript(`(async () => {
          const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
          const checks = [];
          for (const label of ['游戏牌桌', '教学模式', '公路驾驶']) {
            [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === label).click();
            await sleep(160);
            const header = document.querySelector('.app-header');
            const identity = header.querySelector('.app-header__identity');
            const nav = header.querySelector('.view-nav');
            const status = header.querySelector('.app-header__status');
            const icon = header.querySelector('.app-header__icon');
            const iconImage = new Image();
            iconImage.src = icon.querySelector('image').href.baseVal;
            await iconImage.decode();
            const wordmark = header.querySelector('.brand-wordmark');
            const rect = element => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
            const h = rect(header), i = rect(identity), n = rect(nav), s = rect(status);
            const safeRight = innerWidth - parseFloat(getComputedStyle(header).paddingRight);
            const noOverlap = i.right <= n.left + 1 && n.right <= s.left + 1 && s.right <= safeRight + 1;
            const wordmarkBounds = rect(wordmark);
            const wordmarkVisible = getComputedStyle(wordmark).maskImage.includes('mashanzheng-wordmark.svg') &&
              wordmarkBounds.top >= h.top && wordmarkBounds.bottom <= h.bottom && wordmarkBounds.right <= n.left;
            const valid = noOverlap && wordmarkVisible && Math.abs(h.top) <= 1 && iconImage.naturalWidth > 0 && rect(icon).right > rect(icon).left &&
              getComputedStyle(header).webkitAppRegion === 'drag' && getComputedStyle(nav).webkitAppRegion === 'no-drag' &&
              document.documentElement.scrollWidth <= innerWidth + 1;
            checks.push({ page: label, valid, noOverlap, header: h, identity: i, nav: n, status: s, safeRight,
              title: header.querySelector('h1').textContent, wordmarkVisible, wordmarkBounds, iconWidth: iconImage.naturalWidth,
              viewport: [innerWidth, innerHeight] });
          }
          return checks;
        })()`);
        headerChecks.push(...checks);
        if (checks.some((check: { valid: boolean }) => !check.valid)) {
          throw new Error(`Window header validation failed: ${JSON.stringify(checks)}`);
        }
        await mainWindow.webContents.executeJavaScript(`document.querySelectorAll('.view-nav button')[0].click()`);
        await new Promise(resolve => setTimeout(resolve, 180));
        fs.writeFileSync(path.join(app.getPath("userData"), `window-${width}.png`), (await mainWindow.webContents.capturePage()).toPNG());
      }
      const windowControls = { menuRemoved: Menu.getApplicationMenu() === null,
        minimizable: mainWindow.isMinimizable(), maximizable: mainWindow.isMaximizable(),
        closable: mainWindow.isClosable(), resizable: mainWindow.isResizable() };
      if (Object.values(windowControls).some(value => !value)) throw new Error("Native window controls are unavailable");
      fs.writeFileSync(path.join(app.getPath("userData"), "package-smoke.json"), JSON.stringify({
        success: true, version: app.getVersion(), packaged: app.isPackaged,
        bundledGateway: fs.existsSync(path.join(process.resourcesPath, "device_gateway", "device_gateway.exe")),
        ui, headerChecks, windowControls,
        customIcon: fs.existsSync(path.join(process.resourcesPath, "app-icon.ico")),
        metrics: app.getAppMetrics().map(({ type, cpu, memory }) => ({ type, cpu, memory })),
      }, null, 2));
    } catch (error) {
      fs.writeFileSync(path.join(app.getPath("userData"), "package-smoke.json"), JSON.stringify({ success: false, error: String(error) }));
      process.exitCode = 1;
    } finally {
      app.quit();
    }
  } else if (process.env.BRAIN_GAME_RENDERER_SMOKE_TEST === "1" && mainWindow) {
    try {
      await runRendererSmokeTest(mainWindow);
    } catch (error) {
      console.error("RENDERER_SMOKE_FAILED", error);
      process.exitCode = 1;
    } finally {
      app.quit();
    }
  } else if (process.env.BRAIN_GAME_SMOKE_TEST === "1") {
    setTimeout(() => app.quit(), 1_500);
  }
});

app.on("before-quit", (event) => {
  if (quitting || !sidecar) return;
  event.preventDefault();
  quitting = true;
  void sidecar.stop().finally(() => app.quit());
});

app.on("window-all-closed", () => app.quit());
