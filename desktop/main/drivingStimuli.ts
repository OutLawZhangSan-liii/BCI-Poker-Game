import { ipcMain, WebContentsView, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";

import { openWindowsDrivingTargets } from "./windowsDrivingTargets.js";

type Bounds = Electron.Rectangle;
const startChannel = "driving-stimuli:start", stopChannel = "driving-stimuli:stop";
const moveChannel = "driving-stimuli:bounds", errorChannel = "driving-stimuli:error";

function checkedBounds(value: unknown): value is [Bounds, Bounds, Bounds] {
  return Array.isArray(value) && value.length === 3 && value.every(r => r &&
    [r.x, r.y, r.width, r.height].every(n => Number.isFinite(n) && Math.abs(n) <= 32768) &&
    r.x >= 0 && r.y >= 0 && r.width > 0 && r.height > 0 && Math.abs(r.width - r.height) < 2);
}

/** The game renderer never paints these independent stimulus surfaces. */
export function installDrivingStimuli(owner: BrowserWindow, page: string) {
  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent) => !owner.isDestroyed() &&
    event.sender === owner.webContents && event.senderFrame === owner.webContents.mainFrame;
  type Run = { id: string; bounds: [Bounds, Bounds, Bounds]; views: WebContentsView[]; native?: ReturnType<typeof openWindowsDrivingTargets> };
  let run: Run | null = null;

  function release(reason?: string) {
    if (!run) return;
    const { id, views, native } = run;
    run = null;
    native?.stop();
    for (const view of views) {
      if (!owner.isDestroyed()) owner.contentView.removeChildView(view);
      if (!view.webContents.isDestroyed()) view.webContents.close();
    }
    if (reason !== undefined && !owner.isDestroyed() && !owner.webContents.isDestroyed())
      owner.webContents.send(errorChannel, id, reason);
  }
  function place(views: WebContentsView[], bounds: Bounds[]) {
    const zoom = owner.webContents.getZoomFactor();
    views.forEach((view, i) => {
      const r = bounds[i];
      view.webContents.setZoomFactor(zoom);
      view.setBounds({ x: Math.round(r.x * zoom), y: Math.round(r.y * zoom),
        width: Math.round(r.width * zoom), height: Math.round(r.height * zoom) });
    });
  }

  ipcMain.handle(startChannel, async (event, id: string, bounds: unknown, frequencies: unknown, levels: unknown) => {
    if (!trusted(event) || typeof id !== "string" || id.length !== 36)
      throw new Error("无效的刺激启动请求");
    if (!checkedBounds(bounds))
      throw new Error("三个刺激区的位置或尺寸无效");
    if (!Array.isArray(frequencies) || frequencies.length !== bounds.length || !frequencies.every(f => Number.isFinite(f) && f > 0 && f < 100))
      throw new Error("三个刺激区的频率参数无效");
    if (!Array.isArray(levels) || levels.length !== 65 || !levels.every(n => Number.isInteger(n) && n >= 0 && n <= 255))
      throw new Error("刺激亮度序列无效");
    release();
    const current: Run = { id, bounds, views: [] };
    run = current;
    const deadline = setTimeout(() => { if (run === current) release("刺激启动超时"); }, 6000);
    try {
      if (process.platform === "win32") {
        current.native = openWindowsDrivingTargets(owner, frequencies, levels, detail => {
          if (run === current) release(detail ? "刺激进程已中断 · " + detail : "刺激进程已中断");
        });
        current.native.move(current.bounds);
        const firstFrame = await current.native.firstFrame;
        if (run !== current) throw new Error("刺激已停止");
        return { epoch: firstFrame, firstFrame };
      }
      for (let i = 0; i < bounds.length; i++) {
        const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true,
          nodeIntegration: false, backgroundThrottling: false, offscreen: owner.webContents.isOffscreen() } });
        current.views.push(view);
        view.setBackgroundColor("#00000000");
        view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        view.webContents.on("will-navigate", e => e.preventDefault());
        view.webContents.on("render-process-gone", () => {
          if (run === current) release("刺激视图已中断");
        });
        view.webContents.on("before-input-event", (_e, input) => {
          if (input.type === "keyDown" && input.key === "Escape" && run === current) release("");
        });
        owner.contentView.addChildView(view);
      }
      place(current.views, current.bounds);
      await Promise.all(current.views.map((view, i) => view.webContents.loadURL(page + ["#left", "#right", "#center"][i])));
      if (run !== current) throw new Error("刺激已停止");
      // Use the first target's display clock for the common phase origin. All
      // documents arm ahead of time; no per-frame IPC goes through the car.
      const epoch: number = await current.views[0].webContents.executeJavaScript(
        "new Promise(resolve => requestAnimationFrame(t => resolve(performance.timeOrigin + t + 100)))");
      if (run !== current) throw new Error("刺激已停止");
      const arrivals: number[] = await Promise.all(current.views.map((view, i) =>
        view.webContents.executeJavaScript(`window.startTarget(${frequencies[i]},${epoch})`)));
      if (run !== current) throw new Error("刺激已停止");
      return { epoch, firstFrame: Math.min(...arrivals) };
    } catch (e) {
      if (run === current) release();
      throw e;
    } finally { clearTimeout(deadline); }
  });
  const move = (e: IpcMainEvent, id: string, bounds: unknown) => {
    if (!trusted(e) || !run || run.id !== id || !checkedBounds(bounds)) return;
    run.bounds = bounds;
    if (run.native) run.native.move(bounds);
    else place(run.views, bounds);
  };
  const stop = (e: IpcMainEvent, id: string) => { if (trusted(e) && run?.id === id) release(); };
  ipcMain.on(moveChannel, move);
  ipcMain.on(stopChannel, stop);
  owner.on("blur", () => release("窗口已失焦"));
  owner.on("minimize", () => release("窗口已最小化"));
  owner.on("hide", () => release("窗口已隐藏"));
  owner.webContents.on("did-start-navigation", (_e, _url, inPlace, isMainFrame) => {
    if (isMainFrame && !inPlace) release();
  });
  owner.webContents.on("render-process-gone", () => release());
  owner.once("closed", () => {
    release();
    ipcMain.removeHandler(startChannel);
    ipcMain.removeListener(moveChannel, move);
    ipcMain.removeListener(stopChannel, stop);
  });
}
