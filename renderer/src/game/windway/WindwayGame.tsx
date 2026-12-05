import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { SettingsFold, foldChoices } from "../../components/SettingsFold";
import { type EegChunk } from "../../bci/protocol";
import { analysisChannelIndices, missingAnalysisLeads } from "../../bci/signal/leads";
import { startDrivingStimulus } from "./drivingStimulus";
import { clearMarkerContext, gateInterval, markGaze, newFlight, newMarkers, observeCommand, roads, stepFlight, targetHz, type Difficulty, type Direction } from "./flight";
import { MAX_STIMULUS_BACKING_PIXELS, MAX_SHARP_BACKING_PIXELS } from "../../bci/stimulus/renderBudget";
import { loadRoadArt, paintFlight, paintPavement } from "./scene";
import { watchLiveWindows, LIVE_PROTOCOL } from "../../bci/signal/liveTrial";
import type { GatewayClient } from "../../bci/gatewayClient";
import type { FlightTriggerReply } from "./triggerAlignment";
import "./windway.css";

type Stage = "setup" | "flying" | "paused" | "result";
type Tap = ((chunk: EegChunk | null) => void) | null;
interface FlightTriggerOnset {
  trialId: string;
  rendererPerformanceMs: number;
  resumed: boolean;
}
export type FlightTriggerMarker = FlightTriggerOnset & {
  sessionId: string;
  flightMode: "free";
  flightStartedAt: string;
  difficulty: Difficulty;
  laneCount: number;
  barriersPerRow: number;
  sceneVersion: typeof sceneVersion;
  stimulusOpacity: number;
};
interface Props {
  client: GatewayClient; packets: RefObject<Tap>; leads?: string[]; rate?: number; sessionId: string | null;
  onBusy: (busy: boolean) => void;
  requestTrigger: (marker: FlightTriggerMarker) => Promise<FlightTriggerReply>;
}
const sceneVersion = "road-independent-stimulus-v6" as const;
const stimulusOpacity = 1;
const recordPrefix = "windway.run.v1.";
interface FlightSummary {
  gatesPassed: number;
  gatesEncountered: number;
}
export function WindwayGame({client, packets, leads, rate, sessionId, onBusy, requestTrigger}: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const pavement = useRef<HTMLCanvasElement>(null);
  const targetSurfaces = useRef<(HTMLDivElement | null)[]>([]);
  const stopStimulus = useRef<(() => void) | null>(null);
  const flight = useRef(newFlight()), markers = useRef(newMarkers());
  const dir = useRef<Direction>(0);
  const [stage, setStage] = useState<Stage>("setup"), live = useRef(false);
  const [stimulusRunning, setStimulusRunning] = useState(false);
  const [triggerPending, setTriggerPending] = useState(false);
  const triggerOnsets = useRef<(FlightTriggerOnset & FlightTriggerReply)[]>([]);
  const resumed = useRef(false);
  const [difficulty, setDifficulty] = useState<Difficulty>("easy");
  const road = roads[difficulty];
  const [limit, setLimit] = useState(0), [notice, setNotice] = useState("");
  const [record, setRecord] = useState<FlightSummary | null>(null);
  const started = useRef(""), runSession = useRef<string | null>(null);
  const leadKey = leads?.join("|") ?? "";
  const indices = useMemo(() => {
    const names = leadKey.split("|"); return missingAnalysisLeads(names).length ? [] : analysisChannelIndices(names);
  }, [leadKey]);
  const hasTrigger = leads?.filter(lead => lead.trim().toUpperCase() === "TRIG").length === 1;
  const ready = Boolean(sessionId && rate && rate > 104 && indices.length === 4 && hasTrigger);
  const [artReady, setArtReady] = useState(false);
  const available = artReady && ready && !triggerPending;
  const active = stage === "flying" || stage === "paused";
  useLayoutEffect(() => { onBusy(active); return () => onBusy(false); }, [active, onBusy]);
  function selectDifficulty(next: Difficulty) {
    flight.current = newFlight(next);
    setDifficulty(next);
  }
  function neutral() {
    setStimulusRunning(false);
    dir.current = 0;
    flight.current.lastDirection = 0;
    stopStimulus.current?.();
    stopStimulus.current = null;
  }
  function pause(reason = "") {
    if (!live.current) return;
    live.current = false; neutral(); clearMarkerContext(markers.current); setNotice(reason); setStage("paused");
  }
  function finish() {
    if (!live.current && stage !== "paused") return;
    live.current = false; neutral();
    const f = flight.current, m = markers.current;
    const data = { version: 4, sceneVersion, stimulusOpacity, decoder: LIVE_PROTOCOL, rightContextSeconds: .2, startedAt: started.current, endedAt: new Date().toISOString(), control: "eeg",
      difficulty: f.difficulty, laneCount: f.road.laneCount, barriersPerRow: f.road.barriersPerRow, windMultiplier: 0,
      sessionId: runSession.current, triggerOnsets: triggerOnsets.current, windowMode: "dynamic", analysisWindowSecondsList: [1, 2], gateLimit: limit || null, gateIntervalSeconds: gateInterval, elapsedSeconds: f.time,
      gatesPassed: f.passed, gatesEncountered: f.attempts, collisionRows: f.attempts - f.passed, secondsInCenter: f.centerSeconds,
      centerFraction: f.time ? f.centerSeconds / f.time : null, maxFrameIntervalMs: f.maxFrameMs,
      markedSwitches: m.switches, matchedSwitches: m.matched, meanMarkedSwitchMs: m.matched ? 1000*m.latencySum/m.matched : null,
      markedCenterPeriods: m.centerMarks, pushesDuringMarkedCenter: m.centerMarks ? m.centerPushes : null };
    setRecord(data);
    setNotice("");
    try {
      localStorage.setItem(recordPrefix + started.current, JSON.stringify(data));
    } catch {
      setNotice("本机保存失败");
    }
    setStage("result");
  }
  function start() {
    if (!available) return;
    if (stage === "paused" && sessionId !== runSession.current) return;
    resumed.current = stage === "paused";
    if (!resumed.current) {
      triggerOnsets.current = [];
      flight.current = newFlight(difficulty);
      markers.current = newMarkers();
      started.current = new Date().toISOString(); runSession.current = sessionId;
    }
    neutral(); setNotice(""); live.current = true; setStage("flying");
  }
  useLayoutEffect(() => {
    const foreground = canvas.current!, background = pavement.current!;
    const draw = () => {
      const box = foreground.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const area = box.width * box.height;
      const dpr = window.devicePixelRatio || 1;
      const resize = (layer: HTMLCanvasElement, scale: number) => {
        const w = Math.max(1, Math.round(box.width * scale));
        const h = Math.max(1, Math.round(box.height * scale));
        if (layer.width === w && layer.height === h) return false;
        layer.width = w; layer.height = h;
        return true;
      };
      if (resize(background, Math.min(dpr, 1.5, Math.sqrt(MAX_SHARP_BACKING_PIXELS / area)))) {
        paintPavement(background);
      }
      resize(foreground, Math.min(dpr, 1, Math.sqrt(MAX_STIMULUS_BACKING_PIXELS / area)));
      paintFlight(foreground, flight.current, limit);
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(foreground, { box: "device-pixel-content-box" });
    let mounted = true;
    void loadRoadArt().then(() => {
      if (mounted) { draw(); setArtReady(true); }
    }, () => { if (mounted) setNotice("道路素材载入失败"); });
    return () => { mounted = false; observer.disconnect(); };
  }, [limit, difficulty]);
  useEffect(() => {
    if (stage !== "flying") return;
    let onset: number | null = null;
    let disposed = false;
    let nextIndex: bigint | null = null;
    let silentMs = 0, checkedAt = performance.now();
    let timeout = 2000, voteAt = -Infinity;
    if (!ready || !sessionId || !rate || sessionId !== runSession.current) {
      pause("采集会话或导联配置已改变"); return;
    }
    let stopDecoding: (() => void) | undefined;
    const triggerFailure = (cause: unknown) => {
      pause(`EEG 未对齐：${cause instanceof Error ? cause.message : String(cause)}`);
    };
    packets.current = chunk => {
      if (disposed || !live.current || onset === null) return;
      if (!chunk || chunk.sessionId !== sessionId || chunk.transportGapSuspected || chunk.sampleRateHz !== rate ||
          indices.some(i => i >= chunk.channelCount) || (nextIndex !== null && chunk.firstSampleIndex !== nextIndex)) {
        pause("脑电数据不连续"); return;
      }
      nextIndex = chunk.firstSampleIndex + BigInt(chunk.sampleCountPerChannel);
      silentMs = 0; checkedAt = performance.now(); timeout = Math.max(1800, 4 * chunk.sampleCountPerChannel * 1000 / chunk.sampleRateHz);
    };
    const checkSignal = () => {
      if (!live.current || onset === null) return;
      const now = performance.now();
      // The event loop cannot deliver packets during a UI stall. Give queued packets
      // time to arrive; explicit transport gaps and sample-index jumps still pause immediately.
      silentMs += Math.min(now - checkedAt, 200);
      checkedAt = now;
      if (silentMs > timeout) { pause("等待脑电数据超时"); return; }
      if (dir.current && now - voteAt > Math.max(700, timeout/2)) {
        dir.current = 0;
        observeCommand(markers.current, 0, flight.current.time);
      }
    };
    const targets = targetSurfaces.current.filter((el): el is HTMLDivElement => el !== null);
    if (targets.length !== targetHz.length || document.hidden) { pause("刺激区不可见"); return; }
    const signalTimer = window.setInterval(checkSignal, 100);
    stopStimulus.current = startDrivingStimulus(targets, now => {
      onset = now;
      setStimulusRunning(true);
      silentMs = 0; checkedAt = performance.now();
      const trigger = { trialId: crypto.randomUUID(), rendererPerformanceMs: now, resumed: resumed.current };
      setTriggerPending(true);
      void requestTrigger({ ...trigger, sessionId, flightMode: "free", sceneVersion, stimulusOpacity,
        difficulty, laneCount: road.laneCount, barriersPerRow: road.barriersPerRow, flightStartedAt: started.current })
        .then(echo => {
          if (disposed || !live.current) return;
          if (echo.alignmentSource !== "7110-TRIG" || !/^\d+$/.test(echo.markerSampleIndex))
            throw new Error("网关未返回有效的 TRIG 采样序号");
          stopDecoding = watchLiveWindows(client, sessionId, trigger.trialId, decision => {
            if (disposed || !live.current || decision.ageMs > Math.max(700, timeout/2)) return;
            voteAt = performance.now() - decision.ageMs;
            dir.current = decision.candidateIndex === null ? 0 : decision.candidateIndex === 0 ? -1 : 1;
            observeCommand(markers.current, dir.current, flight.current.time);
          }, reason => { if (!disposed && live.current) pause(reason); });
          const { alignmentSource, markerSampleIndex } = echo;
          triggerOnsets.current.push({ ...trigger, alignmentSource, markerSampleIndex });
        })
        .catch(cause => {
          if (!disposed && live.current) triggerFailure(cause);
        })
        .finally(() => setTriggerPending(false));
    }, pause);
    const key = (e: KeyboardEvent) => {
      if (!live.current || e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.code === "Escape") { e.preventDefault(); pause(); return; }
      // Observer annotations never write to the flight command.
      if (e.target instanceof Element && e.target.closest("button,input,select,textarea")) return;
      const gaze = e.code === "ArrowLeft" ? -1 : e.code === "ArrowRight" ? 1 : e.code === "Space" ? 0 : null;
      if (gaze !== null) { e.preventDefault(); markGaze(markers.current, gaze, flight.current.time); }
    };
    const hidden = () => { if (document.hidden) pause(); };
    window.addEventListener("keydown",key);
    document.addEventListener("visibilitychange",hidden);
    return () => {
      disposed = true;
      window.clearInterval(signalTimer); stopDecoding?.(); packets.current = null; neutral();
      window.removeEventListener("keydown",key);
      document.removeEventListener("visibilitychange",hidden);
    };
  }, [stage, difficulty, road, indices, rate, sessionId, ready, packets, requestTrigger, client]);

  useEffect(() => {
    if (stage !== "flying" || !stimulusRunning) return;
    let previous: number | null = null, remainder = 0;
    const frameLoop = (now: number) => {
      if (!live.current) return;
      const dt = previous === null ? 0 : (now - previous) / 1000; previous = now;
      flight.current.maxFrameMs = Math.max(flight.current.maxFrameMs, dt * 1000);
      // A late road frame must never stop the stimulus or fast-forward several obstacles.
      remainder += Math.min(dt, .1);
      const f = flight.current;
      let done = false;
      while (remainder >= 1/120 && !done) {
        done = stepFlight(f, 1/120, dir.current, limit); remainder -= 1/120;
      }
      // Draw the fractional step, including on displays faster than the 120 Hz simulation.
      if (canvas.current) paintFlight(canvas.current, f, limit, done ? f.time : f.time + remainder);
      if (done) { finish(); return; }
      frame = requestAnimationFrame(frameLoop);
    };
    let frame = requestAnimationFrame(frameLoop);
    return () => cancelAnimationFrame(frame);
  }, [stage, stimulusRunning, limit]);
  let status = notice;
  if (stage === "setup" && !notice) {
    if (!sessionId) status = "请先连接设备并开始采集";
    else if (indices.length !== 4) status = "请检查 P3、P4、Oz、Pz 导联";
    else if (!hasTrigger) status = "设备须提供 TRIG 通道";
    else if (!ready) status = "采样率须高于 104 Hz";
    else if (!artReady) status = "正在载入道路画面";
  } else if (stage === "flying") {
    status = !stimulusRunning || triggerPending ? "准备注视" : "";
  } else if (stage === "paused") {
    const reason = notice || (sessionId !== runSession.current ? "采集会话已中断，请结束本局" : "");
    status = reason ? `已暂停 · ${reason}` : "已暂停";
  }
  return <section className={active ? "windway windway--focus" : "windway"} aria-label="公路驾驶">
    <div className="windway-space"><div className="windway-board">
      <canvas ref={pavement} aria-hidden="true"/>
      <canvas ref={canvas} aria-label={`${road.laneCount} 条车道、小车与路障`}/>
      <div className="windway-tools">
        {stage === "setup" && <SettingsFold scope="公路驾驶" rows={[
          { key: "mode", label: "难度", choices: foldChoices<Difficulty>(["easy", "hard"], difficulty, v => v === "easy" ? "简单" : "困难", selectDifficulty) },
          { key: "length", label: "局长", choices: foldChoices([10, 0], limit, v => v ? "10 轮" : "不限轮数", setLimit) },
        ]} />}
        {stage === "result" && status && <p className="windway-status game-setup-status" role="status">{status}</p>}
        {active && status && <p className="windway-play-status" role="status">{status}</p>}
        {stage !== "setup" && <div className="windway-buttons">
          {stage === "flying" && <button onClick={() => pause()}>暂停</button>}
          {stage === "paused" && <button disabled={!available || runSession.current !== sessionId} onClick={start}>继续驾驶</button>}
          {stage === "paused" && <button onClick={finish}>结束驾驶</button>}
          {stage === "result" && <button onClick={() => {
            flight.current = newFlight(difficulty);
            if (canvas.current) paintFlight(canvas.current, flight.current, limit);
            setStage("setup"); setNotice("");
          }}>再来一局</button>}
        </div>}
      </div>
      {targetHz.map((hz,i)=><div key={hz} className={"windway-target windway-target-"+i} role="img"
        aria-label={i===0?"左刺激块":"右刺激块"}>
        <div className="windway-target-surface" ref={el => { targetSurfaces.current[i] = el; }} aria-hidden="true"/>
        <span aria-hidden="true"/>
        {stage !== "result" && <em className="windway-target-label" aria-hidden="true">{i === 0 ? "← 注视左移" : "注视右移 →"}</em>}
      </div>)}
      {stage !== "result" && <div className="windway-lane-numbers" aria-hidden="true">
        {Array.from({ length: road.laneCount }, (_, lane) => <span key={lane}>{lane + 1}</span>)}
      </div>}
      {stage !== "result" && <span className="windway-fixation" role="img" aria-label="中央注视十字"/>}
      {stage === "result" && record && <section className="windway-summary" aria-labelledby="windway-summary-title">
        <h2 id="windway-summary-title">本局结束</h2>
        <dl>
          <div>
            <dt>通过排数</dt>
            <dd>{record.gatesPassed} 排</dd>
            <dd className="windway-summary-note">{record.gatesEncountered ? `共 ${record.gatesEncountered} 排，碰撞 ${record.gatesEncountered - record.gatesPassed} 排` : "尚未到达首排路障"}</dd>
          </div>
          <div>
            <dt>通过率</dt>
            <dd>{record.gatesEncountered > 0 ? `${Math.round(100 * record.gatesPassed / record.gatesEncountered)}%` : "—"}</dd>
          </div>
        </dl>
      </section>}
    </div></div>
    {stage === "setup" && <div className="game-start-action windway-start-action">
      <p id="windway-setup-note" className="game-setup-status" role="status">{status || "等待开始"}</p>
      <button className="game-console__primary" disabled={!available} onClick={start}
        aria-describedby="windway-setup-note">开始驾驶</button>
    </div>}
  </section>;
}
