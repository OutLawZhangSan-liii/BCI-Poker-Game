import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { SettingsFold, foldChoices } from "../../components/SettingsFold";
import { extractChannel, type EegChunk } from "../../bci/protocol";
import { analysisChannelIndices, missingAnalysisLeads } from "../../bci/signal/leads";
import { stimulusLuminanceAt } from "../../bci/stimulus/phase";
import { modulationLevel } from "../../bci/stimulus/modulation";
import { clearMarkerContext, markGaze, newFlight, newMarkers, observeCommand, stepFlight, targetHz, windStrength, type Difficulty, type Direction, type WindowMode } from "./flight";
import { paintFlight, planeReady } from "./scene";
import type { Vote } from "./decoder";
import { FlightTriggerAlignment, type FlightTriggerReply } from "./triggerAlignment";
import { version as appVersion } from "../../../../package.json";
import { createPilotSchedule, pilotProtocol, summarizePilot, type AppliedCommand, type PilotSummary, type PilotTrace } from "./pilot";
import { PilotResult } from "./PilotResult";
import "./windway.css";

type Stage = "setup" | "flying" | "paused" | "result";
type FlightMode = "free" | "pilot";
type PilotEnd = "completed" | "stopped" | "interrupted";
interface PilotRun extends PilotTrace {
  timeOriginMs: number;
  sampleRateHz: number;
  acquisitionKey: string;
  leads: string[];
  display: { widthCssPx: number; heightCssPx: number; devicePixelRatio: number } | null;
}
interface PilotReport extends PilotRun {
  protocol: typeof pilotProtocol;
  appVersion: string;
  targetHz: typeof targetHz;
  outcome: PilotEnd;
  reason: string | null;
  endedAtMs: number;
  summary: PilotSummary;
}
type Tap = ((chunk: EegChunk | null) => void) | null;
interface FlightTriggerOnset {
  trialId: string;
  rendererPerformanceMs: number;
  resumed: boolean;
}
export type FlightTriggerMarker = FlightTriggerOnset & {
  sessionId: string;
  flightMode: FlightMode;
  flightStartedAt: string;
};
interface Props {
  packets: RefObject<Tap>; leads?: string[]; rate?: number; sessionId: string | null;
  onBusy: (busy: boolean) => void;
  requestTrigger: (marker: FlightTriggerMarker) => Promise<FlightTriggerReply>;
}
const windowMode: WindowMode = "dynamic";
const recordPrefix = "windway.run.v1.";
interface FlightSummary {
  gatesPassed: number;
  gatesEncountered: number;
  pilot?: PilotReport;
}
export function WindwayGame({packets, leads, rate, sessionId, onBusy, requestTrigger}: Props) {
  const canvas = useRef<HTMLCanvasElement>(null), targets = useRef<(HTMLDivElement | null)[]>([]);
  const flight = useRef(newFlight()), markers = useRef(newMarkers());
  const dir = useRef<Direction>(0);
  const pilotRun = useRef<PilotRun | null>(null);
  const cueLabel = useRef<HTMLParagraphElement>(null);
  const lastRecordJson = useRef<string | null>(null);
  const [mode, setMode] = useState<FlightMode>("free");
  const pilot = mode === "pilot";
  const [stage, setStage] = useState<Stage>("setup"), live = useRef(false);
  const [triggerPending, setTriggerPending] = useState(false);
  const triggerOnsets = useRef<(FlightTriggerOnset & FlightTriggerReply)[]>([]);
  const resumed = useRef(false);
  const rules = useRef<HTMLDialogElement>(null);
  const [gateNumber, setGateNumber] = useState(1);
  const [difficulty, setDifficulty] = useState<Difficulty>("easy");
  const [limit, setLimit] = useState(0), [notice, setNotice] = useState(""), [painted, setPainted] = useState(false);
  const [record, setRecord] = useState<FlightSummary | null>(null);
  const started = useRef(""), runSession = useRef<string | null>(null);
  const leadKey = leads?.join("|") ?? "";
  const indices = useMemo(() => {
    const names = leadKey.split("|"); return missingAnalysisLeads(names).length ? [] : analysisChannelIndices(names);
  }, [leadKey]);
  const hasTrigger = leads?.filter(lead => lead.trim().toUpperCase() === "TRIG").length === 1;
  const ready = Boolean(sessionId && rate && rate > 90 && indices.length === 4 && hasTrigger);
  const available = painted && ready && !triggerPending;
  const sceneLimit = pilot ? 10 : limit;
  const active = stage === "flying" || stage === "paused";
  useLayoutEffect(() => { onBusy(active); return () => onBusy(false); }, [active, onBusy]);
  function neutral() {
    dir.current = 0;
    targets.current.forEach(el => el?.style.removeProperty("background-color"));
  }
  function pause(reason = "") {
    if (!live.current) return;
    if (pilotRun.current) { finish(reason ? "interrupted" : "stopped", reason || "测试已提前结束"); return; }
    live.current = false; neutral(); clearMarkerContext(markers.current); setNotice(reason); setStage("paused");
  }
  function openRules() {
    if (live.current) pause();
    rules.current?.showModal();
  }
  function finish(outcome: PilotEnd = "stopped", reason = "", endedAtMs = performance.now()) {
    if (!live.current && stage !== "paused") return;
    live.current = false; neutral();
    const f = flight.current, m = markers.current, run = pilotRun.current;
    const report: PilotReport | undefined = run ? {
      ...run, protocol: pilotProtocol, appVersion, targetHz, outcome, reason: reason || null, endedAtMs,
      summary: summarizePilot(run, endedAtMs),
    } : undefined;
    const data = { version: 1, startedAt: started.current, endedAt: new Date().toISOString(), control: "eeg",
      difficulty: f.difficulty, windMultiplier: windStrength[f.difficulty],
      sessionId: runSession.current, triggerOnsets: triggerOnsets.current, windowMode, gateLimit: sceneLimit || null, elapsedSeconds: f.time,
      gatesPassed: f.passed, gatesEncountered: f.attempts, secondsInCenter: f.centerSeconds,
      centerFraction: f.time ? f.centerSeconds / f.time : null, maxFrameIntervalMs: f.maxFrameMs,
      markedSwitches: m.switches, matchedSwitches: m.matched, meanMarkedSwitchMs: m.matched ? 1000*m.latencySum/m.matched : null,
      markedCenterPeriods: m.centerMarks, pushesDuringMarkedCenter: m.centerMarks ? m.centerPushes : null, pilot: report };
    const json = JSON.stringify(data);
    lastRecordJson.current = json;
    setRecord(data); setNotice(reason);
    try {
      localStorage.setItem(recordPrefix + started.current, json);
    } catch {
      setNotice(reason ? `${reason} · 本机保存失败，可手动导出。` : "本机保存失败，可手动导出。");
    }
    setStage("result");
  }
  function downloadRecord() {
    if (!lastRecordJson.current) return;
    const url = URL.createObjectURL(new Blob([lastRecordJson.current], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `windway-online-${started.current.replace(/[:.]/g, "-")}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function start() {
    if (!available) return;
    if (stage === "paused" && sessionId !== runSession.current) return;
    resumed.current = stage === "paused";
    if (!resumed.current) {
      triggerOnsets.current = [];
      flight.current = newFlight(pilot ? "easy" : difficulty);
      markers.current = newMarkers(); setGateNumber(1);
      started.current = new Date().toISOString(); runSession.current = sessionId;
      pilotRun.current = pilot && rate ? {
        timeOriginMs: performance.timeOrigin, sampleRateHz: rate, acquisitionKey: leadKey,
        leads: indices.map(index => leads![index]), display: null,
        schedule: createPilotSchedule(), cues: [], votes: [], commands: [],
      } : null;
    }
    neutral(); setNotice(""); live.current = true; setStage("flying");
  }
  useLayoutEffect(() => {
    const el = canvas.current!;
    const draw = () => {
      const box = el.getBoundingClientRect(), scale = Math.min(window.devicePixelRatio || 1, 1.5);
      el.width = Math.max(1, Math.round(box.width * scale)); el.height = Math.max(1, Math.round(box.height * scale));
      const board = el.parentElement!;
      const bounds = board.getBoundingClientRect();
      if (active) board.style.removeProperty("--flight-center");
      else if (bounds.height) board.style.setProperty("--flight-center", `${100 * (window.innerHeight / 2 - bounds.top) / bounds.height}%`);
      paintFlight(el, flight.current, sceneLimit);
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(el);
    observer.observe(el.closest(".windway-space")!);
    let mounted = true;
    void planeReady().then(() => { if (mounted) { draw(); setPainted(true); } }, () => { if(mounted) setNotice("纸飞机图像载入失败"); });
    return () => { mounted = false; observer.disconnect(); };
  }, [sceneLimit, active]);
  useEffect(() => {
    if (stage !== "flying") return;
    let frame = 0, onset: number | null = null, previous: number | null = null, remainder = 0;
    let disposed = false;
    let nextIndex: bigint | null = null, lastPacket = performance.now();
    let timeout = 2000, voteAt = -Infinity;
    let pendingCommand: Omit<Extract<AppliedCommand, { source: "decoder" }>, "atMs"> | { source: "expired"; direction: 0 } | null = null;
    const run = pilotRun.current;
    if (!ready || !sessionId || !rate || sessionId !== runSession.current || (run && (run.sampleRateHz !== rate || run.acquisitionKey !== leadKey))) {
      pause("采集会话或导联配置已改变"); return;
    }
    const worker = new Worker(new URL("./decoder.worker.ts", import.meta.url), {type:"module"});
    worker.onerror = () => pause(run ? "识别服务异常，测试已结束" : "识别服务异常，飞行已暂停");
    worker.onmessage = ({data}: MessageEvent<Vote & {at: number; error?: string}>) => {
      if (disposed || !live.current) return;
      if (data.error) { pause(run ? "脑电数据异常，测试已结束" : data.error); return; }
      const receivedAtMs = performance.now();
      const accepted = Number.isFinite(data.at) && receivedAtMs - data.at <= Math.max(700, timeout/2);
      if (run && Number.isFinite(data.at)) run.votes.push({
        atMs: receivedAtMs, sampleWindowEndEstimateMs: data.at, direction: data.dir,
        windowSeconds: data.window, accepted,
      });
      if (!accepted) return;
      voteAt = data.at; dir.current = data.dir;
      if (run) pendingCommand = { direction: data.dir, source: "decoder", voteIndex: run.votes.length - 1 };
      else observeCommand(markers.current, data.dir, flight.current.time);
    };
    const alignment = new FlightTriggerAlignment(({ chunk, receivedAt }, offset) => {
      const channels = indices.map(index => extractChannel(chunk, index).subarray(offset));
      worker.postMessage({ channels, fs: rate, mode: windowMode, receivedAt }, channels.map(row => row.buffer));
    });
    const triggerFailure = (cause: unknown) => {
      pause(`EEG 未对齐：${cause instanceof Error ? cause.message : String(cause)}`);
    };
    packets.current = chunk => {
      if (disposed || !live.current || onset === null) return;
      if (!chunk || chunk.sessionId !== sessionId || chunk.transportGapSuspected || chunk.sampleRateHz !== rate ||
          indices.some(i => i >= chunk.channelCount) || (nextIndex !== null && chunk.firstSampleIndex !== nextIndex)) {
        pause(run ? "EEG 数据不连续，测试已结束" : "EEG 数据不连续，飞行已暂停"); return;
      }
      nextIndex = chunk.firstSampleIndex + BigInt(chunk.sampleCountPerChannel);
      lastPacket = performance.now(); timeout = Math.max(1800, 4 * chunk.sampleCountPerChannel * 1000 / chunk.sampleRateHz);
      try {
        alignment.push(chunk, lastPacket);
      } catch (cause) {
        triggerFailure(cause);
      }
    };
    const frameLoop = (now: number) => {
      if (!live.current) return;
      if (document.hidden) { pause("窗口已隐藏"); return; }
      const firstFrame = onset === null;
      if (firstFrame) {
        onset = now;
        if (run) {
          const bounds = canvas.current!.getBoundingClientRect();
          run.display = { widthCssPx: bounds.width, heightCssPx: bounds.height, devicePixelRatio: window.devicePixelRatio };
        }
      }
      if (now - lastPacket > timeout) { pause(run ? "等待 EEG 数据超时，测试已结束" : "等待 EEG 数据超时，飞行已暂停"); return; }
      if (dir.current && now - voteAt > Math.max(700, timeout/2)) {
        dir.current = 0;
        if (run) pendingCommand = { source: "expired", direction: 0 };
        else observeCommand(markers.current, 0, flight.current.time);
      }
      const dt = previous === null ? 0 : (now - previous) / 1000; previous = now;
      flight.current.maxFrameMs = Math.max(flight.current.maxFrameMs, dt * 1000);
      if (dt > .5) { pause(run ? "画面中断，测试已结束" : "画面中断，飞行已暂停"); return; }
      remainder += dt;
      const f = flight.current;
      const previousAttempts = f.attempts;
      let done = false;
      if (run && pendingCommand && remainder >= 1/120) {
        run.commands.push({ ...pendingCommand, atMs: performance.now() });
        pendingCommand = null;
      }
      while (remainder >= 1/120 && !done) {
        done = stepFlight(f, 1/120, dir.current, run ? 0 : limit); remainder -= 1/120;
      }
      if (canvas.current) paintFlight(canvas.current, f, sceneLimit);
      if (done) { finish(); return; }
      if (!run && f.attempts !== previousAttempts) setGateNumber(f.attempts + 1);
      targetHz.forEach((hz, i) => {
        const level = modulationLevel(stimulusLuminanceAt(now, onset!, hz, 0, .5, .45));
        targets.current[i]?.style.setProperty("background-color", "rgb("+level+" "+level+" "+level+")");
      });
      if (firstFrame) {
        const trigger = { trialId: crypto.randomUUID(), rendererPerformanceMs: now, resumed: resumed.current };
        setTriggerPending(true);
        void requestTrigger({ ...trigger, sessionId, flightMode: mode, flightStartedAt: started.current })
          .then(echo => {
            if (disposed || !live.current) return;
            alignment.align(echo);
            const { alignmentSource, markerSampleIndex } = echo;
            triggerOnsets.current.push({ ...trigger, alignmentSource, markerSampleIndex });
          })
          .catch(cause => {
            if (!disposed && live.current) triggerFailure(cause);
          })
          .finally(() => setTriggerPending(false));
      }
      if (run) {
        const lastCue = run.cues.at(-1);
        const frameAtMs = performance.now();
        if (!lastCue || frameAtMs >= lastCue.atMs + lastCue.durationMs) {
          const next = run.schedule[run.cues.length];
          if (!next) { finish("completed", "", frameAtMs); return; }
          const number = run.cues.length;
          const prompt = next.direction === -1 ? "注视左侧" : next.direction === 1 ? "注视右侧" : "回看中央";
          cueLabel.current!.textContent = number === 0 ? "准备 · 看中央十字" : `${prompt} · ${number}/${run.schedule.length - 1}`;
          // The DOM update is issued in the frame callback, on the same clock as physics and decoder delivery.
          run.cues.push({ ...next, atMs: performance.now() });
        }
      }
      frame = requestAnimationFrame(frameLoop);
    };
    const key = (e: KeyboardEvent) => {
      if (!live.current || e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.code === "Escape") { e.preventDefault(); pause(); return; }
      // Automated cues supply the reference labels for a pilot run.
      if (run) return;
      // Observer annotations never write to the flight command.
      if (e.target instanceof Element && e.target.closest("button,input,select,textarea")) return;
      const gaze = e.code === "ArrowLeft" ? -1 : e.code === "ArrowRight" ? 1 : e.code === "Space" ? 0 : null;
      if (gaze !== null) { e.preventDefault(); markGaze(markers.current, gaze, flight.current.time); }
    };
    const blur = () => pause(run ? "窗口失去焦点" : "");
    const hidden = () => { if (document.hidden) blur(); };
    const resize = () => { if (onset !== null) pause("测试期间窗口尺寸已改变"); };
    const pageHidden = () => { if (live.current) finish("interrupted", "窗口已关闭"); };
    window.addEventListener("keydown",key);
    window.addEventListener("blur",blur); document.addEventListener("visibilitychange",hidden);
    if (run) {
      window.addEventListener("resize", resize);
      window.addEventListener("pagehide", pageHidden);
    }
    frame = requestAnimationFrame(frameLoop);
    return () => {
      disposed = true;
      cancelAnimationFrame(frame); worker.terminate(); packets.current = null; neutral();
      window.removeEventListener("keydown",key);
      window.removeEventListener("blur",blur); document.removeEventListener("visibilitychange",hidden);
      window.removeEventListener("resize", resize); window.removeEventListener("pagehide", pageHidden);
    };
  }, [stage, limit, sceneLimit, leadKey, indices, rate, sessionId, ready, packets, mode, requestTrigger]);
  let status = notice;
  if (!status) {
    if (stage === "setup") {
      if (!sessionId) status = "等待开始 · 请先连接设备并开始采集";
      else if (indices.length !== 4) status = "等待开始 · 请检查 P3、P4、Oz、Pz 导联";
      else if (!hasTrigger) status = "等待开始 · 设备须提供 TRIG 通道";
      else if (!ready) status = "等待开始 · 采样率须高于 90 Hz";
      else status = painted ? pilot ? "无风 · 12 条提示 · 约 45 秒" : "等待开始" : "正在载入飞机";
    } else if (stage === "flying") {
      status = triggerPending ? "等待 TRIG 回标 · 请注视左右十字" : `第 ${gateNumber} 道风门 · 注视左右十字转向`;
    } else if (stage === "paused") {
      status = sessionId === runSession.current ? "飞行已暂停" : "采集会话已中断，请结束本局";
    } else {
      status = record?.pilot ? "在线测试完成" : "飞行结束";
    }
  }
  const showPilotCue = pilot && stage === "flying";
  return <section className={active ? "windway windway--focus" : "windway"} aria-label="纸飞机">
    <div className="windway-tools">
      {stage === "setup" && <SettingsFold scope="纸飞机" rows={[
        { key: "flight-type", label: "模式", choices: foldChoices<FlightMode>(["free", "pilot"], mode, v => v === "free" ? "自由飞行" : "在线测试", setMode) },
        ...(pilot ? [] : [
          { key: "mode", label: "难度", choices: foldChoices<Difficulty>(["easy", "hard"], difficulty, v => v === "easy" ? "简单 · 无风" : "困难 · 有风", setDifficulty) },
          { key: "length", label: "局长", choices: foldChoices([10, 0], limit, v => v ? "10 轮" : "不限轮数", setLimit) },
        ]),
      ]} />}
      {!showPilotCue && <p className="windway-status" role="status">{status}</p>}
      <div className="windway-buttons">
      {stage === "flying" && !pilot && <button onClick={()=>pause()}>暂停</button>}
      {stage === "paused" && <button disabled={!available || runSession.current !== sessionId} onClick={start}>继续飞行</button>}
      {active && <button onClick={() => finish("stopped", pilot ? "测试已手动结束" : "")}>{pilot ? "结束测试" : "结束飞行"}</button>}
      {stage === "result" && <button onClick={() => {
        flight.current = newFlight(pilot ? "easy" : difficulty);
        if (canvas.current) paintFlight(canvas.current, flight.current, sceneLimit);
        setStage("setup"); setNotice("");
      }}>{pilot ? "再测一局" : "再飞一局"}</button>}
      {!(pilot && active) && <button type="button" className="secondary windway-rules-trigger" aria-haspopup="dialog" onClick={openRules}>
        <svg className="paper-action-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M12 5C9 3 5 3 2.5 4l.5 15c3-1 6-1 9 1 3-2 6-2 9-1l.5-15C19 3 15 3 12 5Zm0 0v15M5 8l4 .5M5 12l4 .5m6-4 4-.5m-4 4 4-.5" /></svg>规则
      </button>}
      </div>
    </div>
    <dialog ref={rules} className="windway-rules game-rules-modal" aria-labelledby="windway-rules-title">
      <div className="game-modal__header">
        <h2 id="windway-rules-title">纸飞机飞行规则</h2>
        <form method="dialog"><button type="submit" className="secondary" autoFocus>关闭</button></form>
      </div>
      <h3>穿过风门</h3>
      <p>注视左下方十字向左飞，注视右下方十字向右飞。让飞机对准前方拱门，从门内穿过。两翼都从门内通过，才记为穿过一道。擦到门框时，这道门会变红。</p>
      <h3>难度与局长</h3>
      <p>简单模式无风，困难模式有交替侧风。每遇到一道风门算一轮。选 10 轮会自动结束，选不限轮数可随时结束飞行。</p>
      <h3>在线测试</h3>
      <p>按提示看左侧、右侧或中央十字。每局无风，约 45 秒。结束后可查看并导出本局结果，按 Esc 或结束测试可提前结束本次测量。</p>
      <p className="windway-rules-note">按 Esc 暂停。自由飞行中打开规则也会暂停，关闭后点「继续飞行」起飞。</p>
    </dialog>
    <div className="windway-space"><div className="windway-board">
      <canvas ref={canvas} aria-label="纸飞机与风门"/>
      {targetHz.map((hz,i)=><div key={hz} className={"windway-target windway-target-"+i} role="img"
        aria-label={i===0?"左刺激块":"右刺激块"} ref={el=>{targets.current[i]=el;}}><span aria-hidden="true"/></div>)}
      {pilot && active && <div className="windway-center-fixation" aria-hidden="true">+</div>}
      {stage === "result" && record?.pilot && <PilotResult summary={record.pilot.summary} download={downloadRecord} />}
      {stage === "result" && record && !record.pilot && <section className="windway-summary" aria-labelledby="windway-summary-title">
        <h2 id="windway-summary-title">本局飞行</h2>
        <dl>
          <div>
            <dt>穿过风门</dt>
            <dd>{record.gatesPassed} 道</dd>
            <dd className="windway-summary-note">{record.gatesEncountered ? `共遇到 ${record.gatesEncountered} 道` : "尚未到达第一道风门"}</dd>
          </div>
          <div>
            <dt>风门通过率</dt>
            <dd>{record.gatesEncountered > 0 ? `${Math.round(100 * record.gatesPassed / record.gatesEncountered)}%` : "—"}</dd>
          </div>
        </dl>
      </section>}
    </div></div>
    {showPilotCue && <p ref={cueLabel} className="windway-pilot-cue" role="status" />}
    {stage === "setup" && <div className="game-start-action">
      <button className="game-console__primary" disabled={!available} onClick={start}>{pilot ? "开始在线测试" : "开始飞行"}</button>
    </div>}
  </section>;
}
