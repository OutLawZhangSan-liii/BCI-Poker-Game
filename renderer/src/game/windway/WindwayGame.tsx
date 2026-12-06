import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { SettingsFold, foldChoices } from "../../components/SettingsFold";
import { type EegChunk } from "../../bci/protocol";
import { analysisChannelIndices, missingAnalysisLeads } from "../../bci/signal/leads";
import { targetClips } from "./drivingArrow";
import { startDrivingStimulus } from "./drivingStimulus";
import { clearMarkerContext, drivingDirection, drivingSpeed, drivingTargets, gateInterval, markGaze, newFlight, newMarkers, observeCommand, roads, setDrivingSpeed, stepFlight, targetHz, type Difficulty, type Direction } from "./flight";
import { MAX_STIMULUS_BACKING_PIXELS, MAX_SHARP_BACKING_PIXELS } from "../../bci/stimulus/renderBudget";
import { paintFlight, paintPavement } from "./scene";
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
  targetFrequenciesHz: number[];
  flightStartedAt: string;
  speedMultiplier: number;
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
const sceneVersion = "road-center-hold-v12" as const;
const stimulusOpacity = 1;
const recognitionDotMs = 200;
const recognitionDotPeriodMs = 250;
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
  const dir = useRef<Direction | null>(null);
  const [stage, setStage] = useState<Stage>("setup"), live = useRef(false);
  const [feedbackDirection, setFeedbackDirection] = useState<Direction | null>(null);
  const [stimulusRunning, setStimulusRunning] = useState(false);
  const [triggerPending, setTriggerPending] = useState(false);
  const triggerOnsets = useRef<(FlightTriggerOnset & FlightTriggerReply)[]>([]);
  const resumed = useRef(false);
  const [difficulty, setDifficulty] = useState<Difficulty>("easy");
  const [speed, setSpeed] = useState<number>(drivingSpeed.max);
  const road = roads[difficulty];
  const rules = useRef<HTMLDialogElement>(null);
  const [position, setPosition] = useState({ row: 0, lane: road.middleLane });
  const [limit, setLimit] = useState(0), [notice, setNotice] = useState("");
  const [record, setRecord] = useState<FlightSummary | null>(null);
  const started = useRef(""), runSession = useRef<string | null>(null);
  const leadKey = leads?.join("|") ?? "";
  const indices = useMemo(() => {
    const names = leadKey.split("|"); return missingAnalysisLeads(names).length ? [] : analysisChannelIndices(names);
  }, [leadKey]);
  const hasTrigger = leads?.filter(lead => lead.trim().toUpperCase() === "TRIG").length === 1;
  const ready = Boolean(sessionId && rate && rate > 104 && indices.length === 4 && hasTrigger);
  const available = ready && !triggerPending;
  const active = stage === "flying" || stage === "paused";
  useLayoutEffect(() => { onBusy(active); return () => onBusy(false); }, [active, onBusy]);
  function selectDifficulty(next: Difficulty) {
    flight.current = newFlight(next, speed);
    setPosition({ row: 0, lane: flight.current.lane });
    setDifficulty(next);
  }
  function selectSpeed(value: number) {
    setDrivingSpeed(flight.current, value);
    setSpeed(flight.current.speedMultiplier);
  }
  function stopTargets() {
    setStimulusRunning(false);
    setFeedbackDirection(null);
    dir.current = 0;
    flight.current.lastDirection = 0;
    stopStimulus.current?.();
    stopStimulus.current = null;
  }
  function pause(reason = "") {
    if (!live.current) return;
    live.current = false; stopTargets(); clearMarkerContext(markers.current); setNotice(reason); setStage("paused");
  }
  function finish() {
    if (!live.current && stage !== "paused") return;
    live.current = false; stopTargets();
    const f = flight.current, m = markers.current;
    const data = { version: 4, sceneVersion, targetFrequenciesHz: targetHz, stimulusOpacity, decoder: LIVE_PROTOCOL, rightContextSeconds: .2, startedAt: started.current, endedAt: new Date().toISOString(), control: "eeg",
      difficulty: f.difficulty, laneCount: f.road.laneCount, barriersPerRow: f.road.barriersPerRow, windMultiplier: 0,
      sessionId: runSession.current, triggerOnsets: triggerOnsets.current, windowMode: "dynamic", analysisWindowSecondsList: [1, 2], gateLimit: limit || null, elapsedSeconds: f.time,
      speedChanges: f.speedChanges, gateIntervalSecondsAt1x: gateInterval,
      gateIntervalSeconds: f.speedChanges.length === 1 ? gateInterval / f.speedMultiplier : null,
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
      flight.current = newFlight(difficulty, speed);
      setPosition({ row: 0, lane: flight.current.lane });
      markers.current = newMarkers();
      started.current = new Date().toISOString(); runSession.current = sessionId;
    }
    stopTargets(); setNotice(""); live.current = true; setStage("flying");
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
    return () => observer.disconnect();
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
    let hideDotTimer: number | undefined, nextDotTimer: number | undefined;
    let lastDotDirection: Direction | null = null, lastDotAt = -Infinity;
    function pulseRecognitionDot(direction: Direction | null) {
      window.clearTimeout(nextDotTimer);
      if (direction === null) {
        window.clearTimeout(hideDotTimer);
        lastDotDirection = null;
        setFeedbackDirection(null);
        return;
      }
      const light = () => {
        if (disposed || !live.current) return;
        window.clearTimeout(hideDotTimer);
        lastDotAt = performance.now();
        lastDotDirection = direction;
        setFeedbackDirection(direction);
        hideDotTimer = window.setTimeout(() => setFeedbackDirection(null), recognitionDotMs);
      };
      // Device packets can deliver successive 250 ms windows less than 200 ms apart.
      const wait = lastDotAt + recognitionDotPeriodMs - performance.now();
      if (direction === lastDotDirection && wait > 0) nextDotTimer = window.setTimeout(light, wait);
      else light();
    }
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
        dir.current = null;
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
      void requestTrigger({ ...trigger, sessionId, flightMode: "free", sceneVersion, targetFrequenciesHz: targetHz, stimulusOpacity,
        difficulty, laneCount: road.laneCount, barriersPerRow: road.barriersPerRow, flightStartedAt: started.current, speedMultiplier: flight.current.speedMultiplier })
        .then(echo => {
          if (disposed || !live.current) return;
          if (echo.alignmentSource !== "7110-TRIG" || !/^\d+$/.test(echo.markerSampleIndex))
            throw new Error("网关未返回有效的 TRIG 采样序号");
          stopDecoding = watchLiveWindows(client, sessionId, trigger.trialId, decision => {
            if (disposed || !live.current || decision.ageMs > Math.max(700, timeout/2)) return;
            voteAt = performance.now() - decision.ageMs;
            dir.current = drivingDirection(decision.rejected ? null : decision.candidateIndex);
            pulseRecognitionDot(dir.current);
            observeCommand(markers.current, dir.current ?? 0, flight.current.time);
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
      window.clearTimeout(hideDotTimer);
      window.clearTimeout(nextDotTimer);
      window.clearInterval(signalTimer); stopDecoding?.(); packets.current = null; stopTargets();
      window.removeEventListener("keydown",key);
      document.removeEventListener("visibilitychange",hidden);
    };
  }, [stage, difficulty, road, indices, rate, sessionId, ready, packets, requestTrigger, client]);

  useEffect(() => {
    if (stage !== "flying" || !stimulusRunning) return;
    let previous: number | null = null, remainder = 0;
    let previewLane = flight.current.road.laneAt(flight.current.x), previewRow = flight.current.attempts;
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
      const lane = f.road.laneAt(f.x);
      if (lane !== previewLane || f.attempts !== previewRow) {
        previewLane = lane; previewRow = f.attempts;
        setPosition({ row: previewRow, lane });
      }
      frame = requestAnimationFrame(frameLoop);
    };
    let frame = requestAnimationFrame(frameLoop);
    return () => cancelAnimationFrame(frame);
  }, [stage, stimulusRunning, limit]);
  let status = notice;
  if (stage === "setup" && sessionId && !notice) {
    if (indices.length !== 4) status = "请检查 P3、P4、Oz、Pz 导联";
    else if (!hasTrigger) status = "设备须提供 TRIG 通道";
    else if (!ready) status = "采样率须高于 104 Hz";
    else status = "等待开始";
  } else if (stage === "flying") {
    status = !stimulusRunning || triggerPending ? "准备注视" : "";
  } else if (stage === "paused") {
    const reason = notice || (sessionId !== runSession.current ? "采集会话已中断，请结束本局" : "");
    status = reason ? `已暂停 · ${reason}` : "已暂停";
  }
  const blocked = road.blockedLanes(position.row);
  return <section className={active ? "windway windway--focus" : "windway"} aria-label="公路驾驶">
    <div className="windway-board">
      <canvas ref={pavement} aria-hidden="true"/>
      <canvas ref={canvas} aria-label={`${road.laneCount} 条车道、小车与路障`}/>
      {drivingTargets.map(({ hz, label, direction },i)=><div key={hz} className={"windway-target windway-target-"+i} role="img"
        aria-label={`${label} · ${hz} Hz`}>
        <div className="windway-target-surface" style={{ clipPath: targetClips[i] }} ref={el => { targetSurfaces.current[i] = el; }} aria-hidden="true"/>
        <span aria-hidden="true"/>
        {stage === "flying" && feedbackDirection === direction && <i className="windway-recognition-dot" aria-hidden="true"/>}
      </div>)}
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
    </div>
    <div className="windway-tools">
      {stage !== "result" && <div className="windway-settings">
        {stage === "setup" && <SettingsFold scope="公路驾驶" rows={[
          { key: "mode", label: "难度", choices: foldChoices<Difficulty>(["easy", "hard"], difficulty, v => v === "easy" ? "简单" : "困难", selectDifficulty) },
          { key: "length", label: "局长", choices: foldChoices([10, 0], limit, v => v ? "10 轮" : "不限轮数", setLimit) },
        ]} />}
        {active && status && <p className="windway-play-status" role="status">{status}</p>}
        {(stage === "setup" || stage === "paused") && <div className="windway-speed">
          <label htmlFor="windway-speed">车速</label>
          <input id="windway-speed" type="range" min={drivingSpeed.min} max={drivingSpeed.max} step={drivingSpeed.step}
            value={speed} aria-valuetext={`${speed} 倍`} onChange={event => selectSpeed(event.currentTarget.valueAsNumber)} />
          <span aria-hidden="true">{speed}×</span>
        </div>}
      </div>}
      {stage === "result" && status && <p className="windway-status game-setup-status" role="status">{status}</p>}
      {stage !== "result" && <div className="windway-lane-preview" role="img"
        aria-label={`前方第 ${position.row + 1} 排，第 ${blocked.map(lane => lane + 1).join("、")} 道有路障，车辆在第 ${position.lane + 1} 道`}>
        <span>前方路况</span>
        <div className="windway-lane-map" aria-hidden="true">
          {Array.from({ length: road.laneCount }, (_, lane) => <i key={lane}
            className={`${blocked.includes(lane) ? "has-barrier" : ""} ${lane === position.lane ? "has-car" : ""}`}/>)}
        </div>
      </div>}
      <div className="windway-buttons">
        {stage === "flying" && <button onClick={() => pause()}>暂停</button>}
        {stage === "paused" && <button disabled={!available || runSession.current !== sessionId} onClick={start}>继续驾驶</button>}
        {active && <button onClick={finish}>结束驾驶</button>}
        {stage === "result" && <button onClick={() => {
          flight.current = newFlight(difficulty, speed);
          setPosition({ row: 0, lane: flight.current.lane });
          if (canvas.current) paintFlight(canvas.current, flight.current, limit);
          setStage("setup"); setNotice("");
        }}>再来一局</button>}
        {stage !== "result" && <button type="button" aria-haspopup="dialog" onClick={() => {
          if (live.current) pause();
          rules.current?.showModal();
        }}><svg className="paper-action-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M12 5C9 3 5 3 2.5 4l.5 15c3-1 6-1 9 1 3-2 6-2 9-1l.5-15C19 3 15 3 12 5Zm0 0v15M5 8l4 .5M5 12l4 .5m6-4 4-.5m-4 4 4-.5"/></svg>规则</button>}
      </div>
    </div>
    {active && <p className="windway-footer">左右箭头换道 · 中央十字保持 · 第 {position.row + 1} 排路障</p>}
    <dialog ref={rules} className="windway-rules game-rules-modal" aria-labelledby="windway-rules-title">
      <div className="game-modal__header"><h2 id="windway-rules-title">驾驶规则</h2>
        <form method="dialog"><button className="secondary" autoFocus>关闭</button></form></div>
      <p>注视左箭头或右箭头，小车向该侧换一条车道。注视中央方块的十字（13 Hz），小车保持当前车道。中央确认后，再看同侧箭头可以再换一道。黄点标出本次识别到的目标。看上方路况图，选择没有路障的车道通过。撞到的路障会变红。</p>
    </dialog>
    {stage === "setup" && <div className="game-start-action windway-start-action">
      {status && <p id="windway-setup-note" className="game-setup-status" role="status">{status}</p>}
      <button className="game-console__primary" disabled={!available} onClick={start}
        aria-describedby={status ? "windway-setup-note" : undefined}>开始驾驶</button>
    </div>}
  </section>;
}
