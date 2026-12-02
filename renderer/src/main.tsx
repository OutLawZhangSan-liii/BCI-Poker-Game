import { PairedTraining, PAIRED_PROTOCOL, modelKey, type Decoder, type Level } from "./bci/PairedTraining";
import { WindwayGame, type FlightTriggerMarker } from "./game/windway/WindwayGame";
import type { FlightTriggerReply } from "./game/windway/triggerAlignment";
import { gameClassifierPolicy, type GameClassifierProfile } from "./bci/signal/gameClassifier";
import { applyPresentation, titleBarAppearance, PRESENTATION_VERSION, CARD_SET_VERSION, GAME_SIZE_PROFILE, challengeTargetSize, challengeAppearance, challengePresentation, challengeRasterQuality, challengeCardSet, canResumePresentation } from "./theme/presentation";
import { CURRENT_RASTER_QUALITY } from "./bci/stimulus/renderBudget";
import { ANALYSIS_LEADS, missingAnalysisLeads } from "./bci/signal/leads";
import { StrictMode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import { GatewayClient, type CommandResult } from "./bci/gatewayClient";
import { type EegChunk } from "./bci/protocol";
import { StimulusTable } from "./components/StimulusTable";
import { GameTableHud } from "./components/GameTableHud";
import { ChallengeEntry, ChallengeHub, ChallengeResults, type GamePage } from "./components/ChallengeHub";
import { ChallengeSession } from "./game/challengeSession";
import { CHALLENGE_RULE_VERSION, CHALLENGE_MODES, createChallenge, finishAttempt, recoverChallenge, challengeMetrics, isRoundComplete, groupKey,
  type ChallengeRecord, type ChallengeConfiguration } from "../../desktop/main/challengeModel";
import { IntroFlipAnimation, shouldPlayIntro } from "./components/IntroFlipAnimation";
import { TrainingControlBar } from "./components/TrainingLayout";
import { OperationRoundResults } from "./components/OperationRoundResults";
import { OperationTrainingStatus } from "./components/OperationTrainingStatus";
import { OperationRound, EMPTY_ROUND, OPERATION_TRIALS, TRAINING_TIMING, type OperationTrial, type TrialOutcome, type RoundState } from "./teaching/operationRound";
import { AppHeader } from "./components/AppHeader";
import { DeviceControls, type DeviceAction } from "./components/DeviceControls";
import { GameSettingsFold } from "./components/GameSettingsFold";
import { TeachingCourseNav } from "./components/TeachingCourseNav";
import { TeachingLesson } from "./components/TeachingLesson";
import { useWorkspaceEntrance } from "./components/useWorkspaceEntrance";
import { TeachingWorkspaceNav, type TeachingWorkspace } from "./components/TeachingWorkspaceNav";
import { RealPrincipleAnalysis } from "./components/RealPrincipleAnalysis";
import { RealEegAnalysisPanel } from "./components/RealEegAnalysisPanel";
import { courseById, teachingCourses, type TeachingCourse } from "./teaching/courses";
import type { RealEegTap } from "./teaching/realEegAnalysis";
import { isCurrentTeachingDecision } from "./teaching/decisionGuard";
import { SIMPLE_STIMULUS_FREQUENCY, SIMPLE_STIMULUS_GEOMETRY, SIMPLE_TARGETS, type StimulusFrameStats, type StimulusTarget } from "./bci/stimulus/types";
import { measureDisplayRefreshRate } from "./bci/stimulus/refreshRate";
import type { ResponsiveStimulusGeometrySnapshot } from "./bci/stimulus/geometry";
import { assertGameEngine, cardLabel, generateGameRound, scoreChoice, type GameMode, type GameRound } from "./game/engine";
import { GAME_STIMULUS_MS, GAME_ANALYSIS_GRACE_MS, gameDecisionChoice, gameEegReadiness, type GameEegTrial } from "./game/eegSelection";
import { gameStimulusTemplateForMode } from "./game/stimulusTemplate";
import { GAME_PRESENTATION, GAME_COUNTDOWN_SECONDS, GAME_FEEDBACK_MS } from "./game/presentation";
import { STIMULUS_TIMING_VERSION } from "./bci/stimulus/phase";
import type { WorkerInput, WorkerOutput, BciDecision, RealTrialAnalysis } from "./bci/signal/types";
import { fbccaDecisionPolicy, FBCCA_POLICY_VERSION } from "./bci/signal/decisionPolicy";
import { FBCCA_FILTER_WARMUP_SAMPLES } from "./bci/signal/fbcca";
import { CARD_FACE_BRIGHTNESS_VERSION } from "./bci/stimulus/modulation";
import "./styles.css";
import "./components/GameTable.css";
import "./theme/CrayonTheme.css";
import "./theme/WorkspacePanels.css";

interface DeviceProperties { acquisition_status: number; sample_rate_hz: number; samples_per_packet: number; channel_count: number; lead_names: string[]; }
interface LinkStats { chunks: number; samplesPerChannel: number; sequenceDiscontinuities: number; reportedGaps: number; chunksPerSecond: number; }
const emptyStats: LinkStats = { chunks: 0, samplesPerChannel: 0, sequenceDiscontinuities: 0, reportedGaps: 0, chunksPerSecond: 0 };
type TrialStage = "ready" | "dealing" | "fixation" | "preview" | "countdown" | "stimulus" | "analyzing" | "feedback" | "rest";
type AppView = "game" | "windway" | "lab" | "teaching";
type TeachingMode = "principle" | "operation";
const gameStageLabels: Record<TrialStage, string> = {
  ready: "等待开始",
  dealing: "发牌中",
  fixation: "请注视目标",
  preview: "请准备选择",
  countdown: "准备注视",
  stimulus: "刺激中 · 请注视所选牌",
  analyzing: "正在识别",
  feedback: "本轮完成",
  rest: "轮间休息",
};
const wait = (milliseconds: number) => new Promise<void>((resolve) => window.setTimeout(resolve, milliseconds));
const ONLINE_WINDOW_SECONDS = 2.5;
// Only the unpackaged, explicitly isolated Electron acceptance runner can enable this.
const challengeSimulation = window.brainGameDesktop.challengeSmokeEnabled === true;

const pageTitles: Record<AppView, string> = {
  game: "脑控牌桌",
  windway: "纸飞机穿风廊",
  lab: "设备与诊断",
  teaching: "教学中心",
};

const TEACHING_REFERENCE_Y = 0.5;
const teachingPositionsByCount: Record<number, readonly { x: number; y: number }[]> = {
  2: [{ x: 0.32, y: 0.5 }, { x: 0.68, y: 0.5 }],
  3: [{ x: 0.22, y: 0.5 }, { x: 0.5, y: 0.5 }, { x: 0.78, y: 0.5 }],
  4: [{ x: 0.13, y: 0.5 }, { x: 0.376, y: 0.5 }, { x: 0.624, y: 0.5 }, { x: 0.87, y: 0.5 }],
};
const teachingLabels = ["A♠", "K♥", "Q♣", "J♦"];
const buildTeachingTargets = (frequencies: number[], count: number, fillLayout = false): StimulusTarget[] => {
  const targetCount = Math.max(2, Math.min(4, count));
  const positions = fillLayout ? Array.from({ length: targetCount }, (_, index) =>
    ({ x: (index + .5) / targetCount, y: .5 })) : teachingPositionsByCount[targetCount];
  return positions.map((position, index) => ({
    id: `teaching_target_${index}`,
    frequencyHz: frequencies[index],
    phaseRad: index * Math.PI / 2,
    label: teachingLabels[index],
    ...position,
  }));
};

applyPresentation(PRESENTATION_VERSION);

function App() {
  const [trainingOpen,setTrainingOpen]=useState(false);
  const [decoder,setDecoder]=useState<Decoder>("FBCCA");
  const [modelRevision,setModelRevision]=useState(0);
  const windwayPackets = useRef<((chunk: EegChunk | null) => void) | null>(null);
  const requestFlightTrigger = useCallback(async (marker: FlightTriggerMarker) => {
    const { data } = await clientRef.current.command<FlightTriggerReply>("stimulus_trigger_onset", {
      ...marker, markerType: "paper_plane_stimulus_start", source: "paper-plane",
    });
    return data;
  }, []);
  const [windwayBusy, setWindwayBusy] = useState(false);
  const clientRef = useRef(new GatewayClient());
  const lastSequence = useRef<bigint | null>(null);
  const rateWindow = useRef<number[]>([]);
  const workerRef = useRef<Worker | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const dealCompleteResolverRef = useRef<(() => void) | null>(null);
  const stimulusEndReasonRef = useRef("not_started");
  const gameChoiceResolverRef = useRef<((choice: number | null) => void) | null>(null);
  const gameEegTrialRef = useRef<GameEegTrial | null>(null);
  const gameMarkerTrialRef = useRef<GameEegTrial | null>(null);
  const gameStimulusTimerRef = useRef<number | null>(null);
  const gameLastDataAtRef = useRef(0);
  const gameTimingPendingRef = useRef(false);
  const gameTimingRevisionRef = useRef(0);
  const gameAbortRef = useRef<(message: string) => void>(() => {});
  const gameRunningRef = useRef(false);
  const gameNextTrialRef = useRef<() => void>(() => {});
  const [gameCountdown, setGameCountdown] = useState(0);
  const [gameOnsetMs, setGameOnsetMs] = useState<number | undefined>();
  const [gameSelectedIndex, setGameSelectedIndex] = useState<number | null>(null);
  // Invalidate an in-flight game trial before a responsive stimulus
  // geometry change can leave its promises or resolvers behind.
  const formalTrialGenerationRef = useRef(0);
  const modalRef = useRef<HTMLElement | null>(null);
  const modalReturnFocusRef = useRef<HTMLElement | null>(null);
  const focusReturnTimerRef = useRef<number | null>(null);
  const teachingTrialIdRef = useRef<string | null>(null);
  const teachingActiveRef = useRef(false);
  const teachingEndReasonRef = useRef("teaching_complete");
  const teachingChoiceResolverRef = useRef<((choice: number) => void) | null>(null);
  const teachingModeRef = useRef<TeachingMode>("principle");
  const teachingTargetsRef = useRef<StimulusTarget[]>([]);
  const teachingGeometryRef = useRef<ResponsiveStimulusGeometrySnapshot | null>(null);
  const gameGeometryRef = useRef<ResponsiveStimulusGeometrySnapshot | null>(null);
  const teachingCueIndexRef = useRef<number | null>(null);
  const teachingTimingRevisionRef = useRef(0);
  const teachingTimingPendingRef = useRef(false);
  const teachingTimerRef = useRef<number | null>(null);
  const realEegTapRef = useRef<RealEegTap | null>(null);
  const teachingLastDataAtRef = useRef(0);
  const teachingDataTimeoutRef = useRef(1500);
  const acquisitionGenerationRef = useRef(0);
  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatus>("starting");
  const [deviceAction, setDeviceAction] = useState<DeviceAction | null>(null);
  const deviceActionPending = useRef(false);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [appView, setAppView] = useState<AppView>("game");
  const [connected, setConnected] = useState(false);
  const [acquiring, setAcquiring] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [properties, setProperties] = useState<DeviceProperties | null>(null);
  const [stats, setStats] = useState<LinkStats>(emptyStats);
  const linkStatsRef = useRef<LinkStats>(emptyStats);
  const [error, setError] = useState<string | null>(null);
  const [trialStage, setTrialStage] = useState<TrialStage>("ready");
  const [trialResult, setTrialResult] = useState("等待开始");
  const [displayRefreshRateHz, setDisplayRefreshRateHz] = useState<number | null>(null);
  const [modelSaving, setModelSaving] = useState(false);
  const [gameVisualTargets, setGameVisualTargets] = useState(() => gameStimulusTemplateForMode("simple").targets);
  const [referenceLabel, setReferenceLabel] = useState("9♠");
  const [gameMode, setGameMode] = useState<GameMode>("simple");
  const [gameRound, setGameRound] = useState<GameRound | null>(null);
  const [gameLength, setGameLength] = useState(10);
  const [selectedGameLength, setSelectedGameLength] = useState(10);
  const [gameRoundNumber, setGameRoundNumber] = useState(0);
  const [gameScore, setGameScore] = useState(0);
  const [gameStreak, setGameStreak] = useState(0);
  const [gameMaxStreak, setGameMaxStreak] = useState(0);
  const [gameRunning, setGameRunning] = useState(false);
  gameRunningRef.current = gameRunning;
  const [gameFinished, setGameFinished] = useState(false);
  const [gameCorrect, setGameCorrect] = useState(0);
  const [gameIncorrect, setGameIncorrect] = useState(0);
  const [gameUncertain, setGameUncertain] = useState(0);
  const [gameDecisionTimeTotal, setGameDecisionTimeTotal] = useState(0);
  const [gameDecisionCount, setGameDecisionCount] = useState(0);
  const [restSeconds, setRestSeconds] = useState(0);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [gamePage, setGamePage] = useState<GamePage>("free");
  const [challengeEntryOpen, setChallengeEntryOpen] = useState(false);
  const [challengeRecord, setChallengeRecord] = useState<ChallengeRecord | null>(null);
  const [challengeRecords, setChallengeRecords] = useState<ChallengeRecord[]>([]);
  const [challengeWarnings, setChallengeWarnings] = useState<string[]>([]);
  const [challengeBusy, setChallengeBusy] = useState(false);
  const [challengeSaveError, setChallengeSaveError] = useState<string | null>(null);
  const challengeActionRef = useRef(false);
  const challengeAttemptRef = useRef<string | null>(null);
  const gameFirstFrameRef = useRef<number | null>(null);
  const gameFrameStartRef = useRef<((timestamp: number) => void) | null>(null);
  const challengeSessionRef = useRef<ChallengeSession | null>(null);
  if (!challengeSessionRef.current) challengeSessionRef.current = new ChallengeSession(
    record => window.brainGameDesktop.saveChallenge(record),
    record => { setChallengeRecord(record); setChallengeRecords(previous => [record, ...previous.filter(r => r.id !== record.id)]); },
    setChallengeSaveError, record => recoverChallenge(record, "保存中断，重新准备当前轮"));
  const selectedModel = (count: Level) => localStorage.getItem(modelKey(count))?.trim() || "";
  const pairedFingerprint = JSON.stringify({protocol:PAIRED_PROTOCOL,decoder,fs:properties?.sample_rate_hz ?? 250, simulation:challengeSimulation,
    ...(decoder==="eTRCA" ? {models: [selectedModel(2),selectedModel(4)]} : {})});
  const challengeConfiguration = useMemo<ChallengeConfiguration>(() => ({
    ruleVersion: CHALLENGE_RULE_VERSION,
    classifier: pairedFingerprint,
    stimulus: JSON.stringify({ gameSizeProfile: GAME_SIZE_PROFILE, presentationVersion: PRESENTATION_VERSION, cardSetVersion: CARD_SET_VERSION, rasterQuality: CURRENT_RASTER_QUALITY, timing: STIMULUS_TIMING_VERSION, brightness: CARD_FACE_BRIGHTNESS_VERSION,
      geometry: SIMPLE_STIMULUS_GEOMETRY, templates: CHALLENGE_MODES.map(gameStimulusTemplateForMode),
      baseline: .5, amplitude: .45, depth: 1, appearance: "card-face", observations: CHALLENGE_MODES.map(mode => GAME_PRESENTATION[mode].observationMs),
      countdownSeconds: GAME_COUNTDOWN_SECONDS, roundsPerMode: 10 }),
  }), [pairedFingerprint,modelRevision]);
  const canResumeGameChallenge = (record: ChallengeRecord) => {
    return canResumePresentation(record.configuration, challengeConfiguration);
  };
  const reloadChallenges = async () => {
    const result = await window.brainGameDesktop.listChallenges();
    setChallengeRecords(result.records); setChallengeWarnings(result.warnings);
  };
  useEffect(() => { void reloadChallenges().catch(cause => setChallengeWarnings([`挑战记录读取失败：${(cause as Error).message}`])); }, []);
  const [teachingMode, setTeachingMode] = useState<TeachingMode>("principle");
  const [teachingPreparing, setTeachingPreparing] = useState(false);
  const teachingPreparingRef = useRef(false);
  const teachingPreparationGenerationRef = useRef(0);
  const [teachingLeftHz, setTeachingLeftHz] = useState(12);
  const [teachingRightHz, setTeachingRightHz] = useState(15);
  const [teachingExtraHz, setTeachingExtraHz] = useState([10, 20]);
  const [teachingTargetCount, setTeachingTargetCount] = useState(2);
  const [teachingActiveTargetIndex, setTeachingActiveTargetIndex] = useState<number | null>(null);
  const [teachingActive, setTeachingActive] = useState(false);
  const stimulusUiBusyRef = useRef(false);
  stimulusUiBusyRef.current = teachingActive || trialStage === "stimulus";
  const [teachingTrialNumber, setTeachingTrialNumber] = useState(0);
  const [operationFrequencies, setOperationFrequencies] = useState([12, 15, 10, 20]);
  const [operationTargetCount, setOperationTargetCount] = useState(2);
  const [trainingCountdown, setTrainingCountdown] = useState(0);
  const [trainingStats, setTrainingStats] = useState({ correct: 0, incorrect: 0, rejected: 0 });
  const [roundState, setRoundState] = useState<RoundState>({ ...EMPTY_ROUND });
  const [singleStimulusMode, setSingleStimulusMode] = useState<"TARGET_ONLY" | "LEFT_ONLY" | "RIGHT_ONLY" | "BOTH">("TARGET_ONLY");
  const [singleTarget, setSingleTarget] = useState(0);
  const [operationStimulusIndex, setOperationStimulusIndex] = useState<number | null>(0);
  const operationStimulusIndexRef = useRef<number | null>(0);
  const operationStimulusModeRef = useRef("NONE");
  const roundTrialResolveRef = useRef<((outcome: TrialOutcome) => void) | null>(null);
  const roundRunTrialRef = useRef<(trial: OperationTrial, index: number) => Promise<TrialOutcome>>(async () => "interrupted");
  const roundInterruptRef = useRef<() => void>(() => {});
  const roundDecisionRef = useRef<BciDecision | null>(null);
  const roundRef = useRef<OperationRound | null>(null);
  if (!roundRef.current) roundRef.current = new OperationRound({
    runTrial: (trial, index) => roundRunTrialRef.current(trial, index),
    interruptTrial: () => roundInterruptRef.current(), change: setRoundState,
    error: cause => setError((cause as Error).message),
  });
  const [teachingCueIndex, setTeachingCueIndex] = useState<number | null>(null);
  const [teachingResult, setTeachingResult] = useState("刺激 → 频域特征 → CCA 匹配 → 分类结果");
  const [teachingAnalysis, setTeachingAnalysis] = useState<RealTrialAnalysis | null>(null);
  const [teachingDecision, setTeachingDecision] = useState<BciDecision | null>(null);
  const [teachingDecisionMeta, setTeachingDecisionMeta] = useState<{ sessionId: string; trialId: string } | null>(null);
  const [teachingCourseId, setTeachingCourseId] = useState<TeachingCourse["id"]>("system");
  const [completedTeachingCourses, setCompletedTeachingCourses] = useState<Set<TeachingCourse["id"]>>(new Set());
  const [teachingPreviewFrequency, setTeachingPreviewFrequency] = useState(12);
  const [teachingHarmonicFrequency, setTeachingHarmonicFrequency] = useState(12);
  const [teachingFeedbackCase, setTeachingFeedbackCase] = useState<"candidate" | "rejected" | "empty" | "mouse">("empty");
  const [analysisActionsTarget, setAnalysisActionsTarget] = useState<HTMLDivElement | null>(null);
  const [teachingReferenceOpen,setTeachingReferenceOpen] = useState(false);
  const [teachingWorkspace, setTeachingWorkspace] = useState<TeachingWorkspace>("course");
  const teachingFrequencyValues = useMemo(() => [teachingLeftHz, teachingRightHz, ...teachingExtraHz],
    [teachingLeftHz, teachingRightHz, teachingExtraHz]);
  const teachingTargets = useMemo(() => buildTeachingTargets(teachingMode === "operation" && teachingWorkspace === "run" ? operationFrequencies : teachingFrequencyValues, teachingMode === "operation" && teachingWorkspace === "run" ? operationTargetCount : teachingTargetCount, teachingMode === "principle"),
    [teachingMode, teachingWorkspace, operationFrequencies, operationTargetCount, teachingFrequencyValues, teachingTargetCount]);
  const changeTeachingMode = (mode: TeachingMode) => {
    if (teachingActive || teachingPreparing || roundRef.current?.state.active) return;
    roundRef.current?.reset();
    setTeachingMode(mode); teachingModeRef.current = mode;
    setTeachingCueIndex(null); teachingCueIndexRef.current = null;
    teachingTrialIdRef.current = null; teachingChoiceResolverRef.current = null;
    setTeachingDecision(null); setTeachingDecisionMeta(null); setTeachingAnalysis(null);
    setTeachingResult(mode === "principle" ? "刺激 → 频域特征 → CCA 匹配 → 分类结果" : "准备 → 目标 → 刺激 → 判断 → 反馈");
  };
  const updateTeachingFrequency = (index: number, value: number) => {
    if (teachingWorkspace === "run" && teachingMode === "operation") { setOperationFrequencies(previous => previous.map((frequency, offset) => offset === index ? value : frequency)); return; }
    if (index === 0) setTeachingLeftHz(value);
    else if (index === 1) setTeachingRightHz(value);
    else setTeachingExtraHz((previous) => previous.map((current, offset) => offset === index - 2 ? value : current));
  };

  const selectGameMode = (mode: GameMode) => {
    if (gameRunning || trialStage !== "ready") return;
    if (mode !== "simple" && mode !== "difficult1") return;
    const template = gameStimulusTemplateForMode(mode);
    setGameMode(mode);
    // Keep the idle preview and the formal round on the same authoritative
    // layout. React batches these updates, so no stale mode is painted.
    setGameVisualTargets(template.targets);
    setReferenceLabel("9♠");
  };

  useEffect(() => { assertGameEngine(); void measureDisplayRefreshRate().then(setDisplayRefreshRateHz).catch(() => { /* Optional startup probe; formal trials perform their own visible-window check. */ }); }, []);

  useEffect(() => { teachingTargetsRef.current = teachingTargets; teachingModeRef.current = teachingMode; }, [teachingTargets, teachingMode]);
  useEffect(() => { teachingPreparationGenerationRef.current += 1; }, [appView, teachingWorkspace, teachingMode, teachingTargets, activeSessionId]);
  useEffect(() => {
    if (teachingActiveTargetIndex !== null && teachingActiveTargetIndex >= teachingTargetCount) setTeachingActiveTargetIndex(null);
  }, [teachingActiveTargetIndex, teachingTargetCount]);
  useEffect(() => {
    if (restSeconds <= 0) return;
    const timer = window.setInterval(() => setRestSeconds((seconds) => Math.max(0, seconds - 1)), 1_000);
    return () => window.clearInterval(timer);
  }, [restSeconds > 0]);
  useEffect(() => {
    if (!rulesOpen) return;
    if (focusReturnTimerRef.current !== null) {
      window.clearTimeout(focusReturnTimerRef.current);
      focusReturnTimerRef.current = null;
    }
    const previous = modalReturnFocusRef.current;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setRulesOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = modalRef.current;
      if (!dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>("button, [href], input, select, textarea, summary, [tabindex]:not([tabindex=\"-1\"])"))
        .filter((element) => !element.hasAttribute("disabled") && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden");
      if (!focusable.length) return;
      const first = focusable[0]; const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    const handleFocusIn = (event: FocusEvent) => {
      const dialog = modalRef.current;
      const target = event.target;
      if (!dialog || !(target instanceof Node) || dialog.contains(target)) return;
      const first = dialog.querySelector<HTMLElement>("button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary");
      event.preventDefault();
      first?.focus();
    };
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("focusin", handleFocusIn);
    const focusTimer = window.setTimeout(() => modalRef.current?.querySelector<HTMLElement>("button")?.focus(), 0);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("focusin", handleFocusIn);
      window.clearTimeout(focusTimer);
      const returnTarget = previous;
      focusReturnTimerRef.current = window.setTimeout(() => {
        focusReturnTimerRef.current = null;
        if (returnTarget && returnTarget.isConnected && !returnTarget.hasAttribute("disabled")) returnTarget.focus();
      }, 0);
    };
  }, [rulesOpen]);
  useEffect(() => {
    const client = clientRef.current;
    const worker = new Worker(new URL("./bci/signal/signal.worker.ts", import.meta.url), { type: "module" });
    workerRef.current = worker;
    let publishedLinkStats = linkStatsRef.current;
    const publishStatsTimer = window.setInterval(() => {
      if (teachingActiveRef.current && teachingLastDataAtRef.current > 0 && performance.now() - teachingLastDataAtRef.current > teachingDataTimeoutRef.current) {
        if (teachingModeRef.current === "operation") setTrainingStats(previous => ({ ...previous, rejected: previous.rejected + 1 }));
        teachingActiveRef.current = false; setTeachingActive(false); teachingChoiceResolverRef.current = null;
        setTeachingAnalysis(null); setTeachingResult("本轮未能确定选择：EEG 数据中断，请重新开始"); roundTrialResolveRef.current?.("interrupted"); roundTrialResolveRef.current = null;
        if (teachingTimerRef.current !== null) { window.clearTimeout(teachingTimerRef.current); teachingTimerRef.current = null; }
        worker.postMessage({ type: "stop_trial" } satisfies WorkerInput);
      }
      if (gameEegTrialRef.current && gameLastDataAtRef.current > 0 && performance.now() - gameLastDataAtRef.current > teachingDataTimeoutRef.current) gameAbortRef.current("EEG 数据中断，本轮已取消");
      // Stimulation has priority over visual counters. Accumulate
      // all data now and publish the latest counters after the trial ends.
      if (stimulusUiBusyRef.current) return;
      if (publishedLinkStats !== linkStatsRef.current) {
        publishedLinkStats = linkStatsRef.current; setStats(publishedLinkStats);
      }
    }, 250);
    worker.onmessage = (event: MessageEvent<WorkerOutput>) => {
      if (event.data.type === "stimulus_window_invalidated") {
        if (event.data.sessionId === sessionIdRef.current && event.data.trialId === teachingTrialIdRef.current && event.data.revision === teachingTimingRevisionRef.current) teachingTimingPendingRef.current = false;
        if (event.data.sessionId === gameEegTrialRef.current?.sessionId && event.data.trialId === gameEegTrialRef.current?.trialId && event.data.revision === gameTimingRevisionRef.current) gameTimingPendingRef.current = false;
        return;
      }
      if (teachingTimingPendingRef.current && (event.data.type === "analysis" || event.data.type === "analysis_progress" || event.data.type === "decision")) return;
      if (event.data.type === "analysis" && teachingActiveRef.current && event.data.analysis.sessionId === sessionIdRef.current && event.data.analysis.trialId === teachingTrialIdRef.current) setTeachingAnalysis(event.data.analysis);

      else if (event.data.type === "decision") {
        const decision = event.data.decision;
        const publishDecision = (teachingActiveRef.current && teachingModeRef.current === "principle") || !stimulusUiBusyRef.current || !decision.rejected;
        const isTeachingResult = teachingActiveRef.current && isCurrentTeachingDecision(decision, sessionIdRef.current, teachingTrialIdRef.current);
        if (isTeachingResult && roundRef.current?.state.active && !teachingTimingPendingRef.current) roundDecisionRef.current = decision;
        if (isTeachingResult && publishDecision) {
          setTeachingDecision(decision);
          setTeachingDecisionMeta({ sessionId: decision.sessionId, trialId: decision.trialId });
        }
        const { matches: _displayMatches, ...wireDecision } = decision;
        void client.command("bci_decision", wireDecision).catch((cause) => setError((cause as Error).message));
        if (!decision.rejected && decision.candidateIndex !== null) {
          const gameTrial = gameEegTrialRef.current;
          if (gameTrial && !gameTimingPendingRef.current) {
            const choice = gameDecisionChoice(decision, gameTrial, performance.now());
            if (choice !== null) gameChoiceResolverRef.current?.(choice);
          }
          if (isTeachingResult) teachingChoiceResolverRef.current?.(decision.candidateIndex);
        }
      }
      else if (event.data.type === "etraca_model") {
        const sessionId = sessionIdRef.current;
        if (!sessionId) { setError("训练完成，但当前没有活动采集会话，模型未保存"); }
        else {
          setModelSaving(true);
          void client.command("calibration_model", { sessionId, ...event.data.model })
            .catch((cause) => setError((cause as Error).message))
            .finally(() => setModelSaving(false));
        }
      }
      else if (event.data.type === "error") {
        setError(event.data.message);
        if (gameEegTrialRef.current) gameAbortRef.current("EEG 分析异常，本轮已取消");
        if (teachingActiveRef.current) {
          teachingActiveRef.current = false; setTeachingActive(false); setTeachingAnalysis(null);
          setTeachingResult("当前数据质量不足，无法分析"); roundTrialResolveRef.current?.("interrupted"); roundTrialResolveRef.current = null; teachingChoiceResolverRef.current = null;
          if (teachingTimerRef.current !== null) { window.clearTimeout(teachingTimerRef.current); teachingTimerRef.current = null; }
          worker.postMessage({ type: "stop_trial" } satisfies WorkerInput);
        }
      }
    };
    const onEeg = (event: Event) => {
      const chunk = (event as CustomEvent<EegChunk>).detail;
      const now = performance.now(); rateWindow.current.push(now);
      if (chunk.sessionId === gameEegTrialRef.current?.sessionId) gameLastDataAtRef.current = now;
      if (chunk.sessionId === sessionIdRef.current && teachingActiveRef.current) teachingLastDataAtRef.current = now;
      rateWindow.current = rateWindow.current.filter((value) => now - value <= 1_000);
      const discontinuity = lastSequence.current !== null && chunk.gatewaySequence !== lastSequence.current + 1n;
      lastSequence.current = chunk.gatewaySequence;
      const previous = linkStatsRef.current;
      linkStatsRef.current = { chunks: previous.chunks + 1, samplesPerChannel: previous.samplesPerChannel + chunk.sampleCountPerChannel,
        sequenceDiscontinuities: previous.sequenceDiscontinuities + (discontinuity ? 1 : 0),
        reportedGaps: previous.reportedGaps + (chunk.transportGapSuspected ? 1 : 0), chunksPerSecond: rateWindow.current.length };
      // Publish visual counters at 4 Hz; every packet still reaches both EEG
      // processing paths immediately. High packet rates must not redraw the
      // entire React interface at the acquisition frequency.
      windwayPackets.current?.(chunk);
      realEegTapRef.current?.acceptChunk(chunk);
    };
    const onDisconnected = () => { windwayPackets.current?.(null); if (gameRunningRef.current) gameAbortRef.current("EEG 已断开，请重新连接设备"); acquisitionGenerationRef.current += 1; teachingPreparationGenerationRef.current += 1; if (teachingActiveRef.current || teachingTrialIdRef.current) setTeachingResult("会话中断，请重新开始"); teachingActiveRef.current = false; setTeachingActive(false); worker.postMessage({ type: "stop_trial" } satisfies WorkerInput); if (teachingTimerRef.current !== null) { window.clearTimeout(teachingTimerRef.current); teachingTimerRef.current = null; } realEegTapRef.current?.invalidate(); sessionIdRef.current = null; setConnected(false); setAcquiring(false); setActiveSessionId(null); setTeachingDecision(null); setTeachingDecisionMeta(null); setTeachingAnalysis(null); teachingTrialIdRef.current = null; teachingChoiceResolverRef.current = null; };
    const onProtocolError = (event: Event) => {
      windwayPackets.current?.(null);
      if (gameRunningRef.current) gameAbortRef.current("EEG 数据无效，本轮已取消");
      realEegTapRef.current?.invalidate(); setTeachingAnalysis(null);
      setTeachingDecision(null); setTeachingDecisionMeta(null);
      worker.postMessage({ type: "stop_trial" } satisfies WorkerInput);
      teachingActiveRef.current = false; setTeachingActive(false); teachingChoiceResolverRef.current = null;
      if (teachingTimerRef.current !== null) { window.clearTimeout(teachingTimerRef.current); teachingTimerRef.current = null; }
      setTeachingResult("当前数据质量不足，无法分析"); roundTrialResolveRef.current?.("interrupted"); roundTrialResolveRef.current = null; setError((event as CustomEvent<Error>).detail.message);
    };
    const onEegBinary = (event: Event) => {
      const binary = (event as CustomEvent<ArrayBuffer>).detail;
      worker.postMessage({ type: "eeg", buffer: binary } satisfies WorkerInput, [binary]);
    };
    client.addEventListener("eeg", onEeg); client.addEventListener("eeg-binary", onEegBinary);
    client.addEventListener("disconnected", onDisconnected); client.addEventListener("protocol-error", onProtocolError);
    return () => { client.removeEventListener("eeg", onEeg); client.removeEventListener("disconnected", onDisconnected);
      client.removeEventListener("eeg-binary", onEegBinary); client.removeEventListener("protocol-error", onProtocolError);
      window.clearInterval(publishStatsTimer); client.disconnect(); worker.terminate(); workerRef.current = null; };
  }, []);

  useEffect(() => {
    void window.brainGameDesktop.getGatewayStatus().then(setGatewayStatus);
    return window.brainGameDesktop.onGatewayStatusChanged((status) => { setGatewayStatus(status); if (status !== "ready") clientRef.current.disconnect(); });
  }, []);
  useEffect(() => {
    if (!challengeSimulation) return;
    sessionIdRef.current = "isolated-challenge-simulation";
    setProperties({ acquisition_status: 1, sample_rate_hz: 250, samples_per_packet: 100, channel_count: 5, lead_names: [...ANALYSIS_LEADS, "TRIG"] });
    setConnected(true); setAcquiring(true); setActiveSessionId(sessionIdRef.current);
  }, []);

  const run = async (operation: () => Promise<void>) => { setError(null); try { await operation(); } catch (cause) { setError((cause as Error).message); } };
  const waitForDealComplete = () => new Promise<void>((resolve) => { dealCompleteResolverRef.current = resolve; });
  const resolveDealComplete = () => { const resolve = dealCompleteResolverRef.current; dealCompleteResolverRef.current = null; resolve?.(); };
  const configureSignalWorker = (device: DeviceProperties, targetFrequenciesHz = SIMPLE_TARGETS.map((target) => target.frequencyHz), publishAnalysis = false, publishMatches = false, maxTrialSeconds?: number, classifierProfile?: GameClassifierProfile) => {
    teachingDataTimeoutRef.current = Math.max(1500, device.samples_per_packet / device.sample_rate_hz * 2000);
    workerRef.current?.postMessage({ type: "configure", config: { sampleRateHz: device.sample_rate_hz,
      channelCount: device.channel_count, leadNames: device.lead_names, targetFrequenciesHz,
      windowSeconds: ONLINE_WINDOW_SECONDS, hopSeconds: 0.25, harmonics: 3, ...(classifierProfile ? gameClassifierPolicy(classifierProfile,targetFrequenciesHz.length) : fbccaDecisionPolicy(targetFrequenciesHz.length)), classifierProfile, publishAnalysis, publishMatches, maxTrialSeconds } } satisfies WorkerInput);
  };
  const runDeviceAction = async (action: DeviceAction, operation: () => Promise<void>) => {
    if (deviceActionPending.current) return;
    deviceActionPending.current = true;
    setDeviceAction(action);
    setDeviceError(null);
    setError(null);
    try {
      await operation();
    } catch (cause) {
      setDeviceError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      deviceActionPending.current = false;
      setDeviceAction(null);
    }
  };
  const startGateway = () => runDeviceAction("gateway", () => window.brainGameDesktop.restartGateway());
  const connect = () => runDeviceAction("connect", async () => {
    const requestGeneration = acquisitionGenerationRef.current;
    const connection = await window.brainGameDesktop.getGatewayConnection(); if (!connection) throw new Error("设备网关尚未就绪");
    if (requestGeneration !== acquisitionGenerationRef.current) return;
    const client = clientRef.current;
    if (!client.connected) await client.connect(connection);
    const result = await client.command<DeviceProperties>("get_device_properties");
    if (requestGeneration !== acquisitionGenerationRef.current || !client.connected) return;
    setProperties(result.data);
    configureSignalWorker(result.data);
    setConnected(true);
  });
  const start = () => runDeviceAction("start", async () => {
    const requestGeneration = ++acquisitionGenerationRef.current;
    // Invalidate the previous observation synchronously, before any delayed
    // device-property response can return.
    realEegTapRef.current?.invalidate(); setActiveSessionId(null);
    // Acquisition software settings may change while the gateway connection is
    // open. Refresh the dimensions before starting so the Worker never keeps a
    // stale sample-rate configuration from an earlier connection.
    const device = await clientRef.current.command<DeviceProperties>("get_device_properties");
    if (requestGeneration !== acquisitionGenerationRef.current) return;
    setProperties(device.data); configureSignalWorker(device.data);
    linkStatsRef.current = emptyStats; setStats(emptyStats); lastSequence.current = null; rateWindow.current = [];
    const sessionId = crypto.randomUUID();
    setTeachingDecision(null); setTeachingDecisionMeta(null); setTeachingAnalysis(null);
    if (requestGeneration !== acquisitionGenerationRef.current) return;
    await clientRef.current.command("start_acquisition", { sessionId });
    if (requestGeneration !== acquisitionGenerationRef.current) return;
    sessionIdRef.current = sessionId; setActiveSessionId(sessionId); setAcquiring(true);
  });
  const stop = () => runDeviceAction("stop", async () => {
    if (gameRunningRef.current) gameAbortRef.current("EEG 采集已停止，本轮已取消");
    acquisitionGenerationRef.current += 1;
    formalTrialGenerationRef.current += 1;
    teachingActiveRef.current = false; setTeachingActive(false);
    if (teachingTimerRef.current !== null) { window.clearTimeout(teachingTimerRef.current); teachingTimerRef.current = null; }
    resolveDealComplete();
    realEegTapRef.current?.invalidate(); setActiveSessionId(null);
    const result: CommandResult = await clientRef.current.command("stop_acquisition"); setAcquiring(false);
    workerRef.current?.postMessage({ type: "stop_trial" } satisfies WorkerInput);
    sessionIdRef.current = null;
    teachingTrialIdRef.current = null; teachingChoiceResolverRef.current = null; setTeachingDecision(null); setTeachingDecisionMeta(null); setTeachingAnalysis(null);
    setTrialStage("ready");
    if (result.confirmation !== "device_status") setDeviceError("停止命令已发送，但设备未明确确认");
  });

  const onTeachingFirstFrame = (performanceMs: number) => {
    const sessionId = sessionIdRef.current, trialId = teachingTrialIdRef.current;
    const targets = teachingTargetsRef.current;
    if (!teachingActiveRef.current || !sessionId || !trialId || !targets.length) return;
    teachingLastDataAtRef.current = performance.now();
    const operation = teachingModeRef.current === "operation";
    workerRef.current?.postMessage({ type: "start_trial", sessionId, trialId } satisfies WorkerInput);
    void clientRef.current.command<{ markerSampleIndex: string }>("stimulus_marker", {
      markerType: "stimulus_start", presentationVersion: PRESENTATION_VERSION, cardSetVersion: CARD_SET_VERSION, rasterQuality: CURRENT_RASTER_QUALITY, sessionId, trialId, rendererPerformanceMs: performanceMs,
      plannedRefreshRateHz: displayRefreshRateHz, luminanceBaseline: 0.5, modulationAmplitude: 0.45,
      trialKind: "teaching", teachingMode: teachingModeRef.current,
      cuedTargetIndex: teachingCueIndexRef.current,
      stimulusMode: operation ? operationStimulusModeRef.current : undefined,
      activeTargetIds: operation ? operationStimulusIndexRef.current === null ? targets.map(({ id }) => id) : [targets[operationStimulusIndexRef.current]?.id]
        : teachingActiveTargetIndex === null ? targets.map(({ id }) => id) : [targets[teachingActiveTargetIndex]?.id],
      targets: targets.map(({ id, frequencyHz, phaseRad, x, y }) => ({ id, frequencyHz, phaseRad, x, y })),
      stimulusGeometry: { ...SIMPLE_STIMULUS_GEOMETRY, version: operation ? "teaching-geometry-v3" : "teaching-geometry-v5", referenceY: TEACHING_REFERENCE_Y, referenceVisible: false,
        layout: "horizontal-single-row", targetSize: operation ? "standard" : "teaching-fill" },
      responsiveStimulusGeometry: teachingGeometryRef.current,
      stimulusFrequencyVersion: "teaching-custom-v2",
      stimulusTimingVersion: STIMULUS_TIMING_VERSION,
      analysisWindowSeconds: ONLINE_WINDOW_SECONDS,
      classifierVersion: "0.3.0", filterMode: "continuous-fir", filterWarmupSamples: FBCCA_FILTER_WARMUP_SAMPLES,
      decisionPolicyVersion: FBCCA_POLICY_VERSION, decisionPolicy: fbccaDecisionPolicy(targets.length),
      attentionConfirmed: false, attentionInstruction: teachingCueIndexRef.current,
    }).then((result) => {
      if (!teachingActiveRef.current || sessionIdRef.current !== sessionId || teachingTrialIdRef.current !== trialId) return;
      workerRef.current?.postMessage({ type: "set_trial_marker", sessionId, trialId, firstSampleIndex: result.data.markerSampleIndex } satisfies WorkerInput);
    }).catch((cause) => {
      if (teachingActiveRef.current && sessionIdRef.current === sessionId && teachingTrialIdRef.current === trialId) setError((cause as Error).message);
    });
  };

  const onTeachingTimingDisruption = (warning: boolean, invalidate: boolean) => {
    const sessionId = sessionIdRef.current, trialId = teachingTrialIdRef.current;
    if (!teachingActiveRef.current || !sessionId || !trialId) return;
    if (invalidate) {
      teachingTimingPendingRef.current = true;
      roundDecisionRef.current = null;
      setTeachingAnalysis(null); setTeachingDecision(null); setTeachingDecisionMeta(null);
      workerRef.current?.postMessage({ type: "invalidate_stimulus_window", sessionId, trialId, revision: ++teachingTimingRevisionRef.current } satisfies WorkerInput);
    }
    setTeachingResult(warning ? "显示不稳定：刺激继续，等待完整稳定 EEG 窗口" : invalidate ? "明显卡顿：刺激继续，重新积累稳定 EEG 窗口" : teachingModeRef.current === "operation" ? "请注视目标" : "刺激中");
  };

  const onTeachingFrameStats = (frameStats: StimulusFrameStats) => {
    const sessionId = sessionIdRef.current, trialId = teachingTrialIdRef.current;
    if (!sessionId || !trialId) return;
    void clientRef.current.command("stimulus_marker", {
      markerType: "stimulus_end", sessionId, trialId, trialKind: "teaching",
      teachingMode: teachingModeRef.current, rendererPerformanceMs: frameStats.lastFramePerformanceMs,
      durationMs: frameStats.lastFramePerformanceMs - frameStats.firstFramePerformanceMs,
      endReason: teachingEndReasonRef.current, ...frameStats,
    }).catch((cause) => setError((cause as Error).message));
    teachingTrialIdRef.current = null;
  };

  const finishTeaching = (message: string, endReason = "teaching_complete") => {
    const round = roundRef.current;
    const cue = teachingCueIndexRef.current;
    const outcome = message.startsWith("选择正确") ? "correct" : message.startsWith("选择了") ? "incorrect" : message.includes("未能确定") ? "rejected" : null;
    if (round?.state.active && cue !== null && outcome && endReason === "teaching_complete") {
      const decision = roundDecisionRef.current;
      const predicted = outcome === "rejected" || decision?.rejected ? null : decision?.candidateIndex;
      const target = teachingTargetsRef.current[cue];
      const prediction = predicted == null ? null : teachingTargetsRef.current[predicted];
      round.recordResult({ index: round.state.index, stimulusMode: OPERATION_TRIALS[round.state.index].stimulusMode,
        targetLabel: target.label, targetFrequencyHz: target.frequencyHz, predictedLabel: prediction?.label ?? null, predictedFrequencyHz: prediction?.frequencyHz ?? null,
        outcome, matches: decision?.matches ?? [], reason: decision?.reason });
    }
    if (teachingActiveRef.current && teachingModeRef.current === "operation") {
      const outcome = message.startsWith("选择正确") ? "correct" : message.startsWith("选择了") ? "incorrect" : message.includes("未能确定") ? "rejected" : null;
      if (outcome) setTrainingStats(previous => ({ ...previous, [outcome]: previous[outcome] + 1 }));
    }
    teachingActiveRef.current = false;
    operationStimulusModeRef.current = "NONE";
    teachingEndReasonRef.current = endReason;
    if (teachingTimerRef.current !== null) { window.clearTimeout(teachingTimerRef.current); teachingTimerRef.current = null; }
    setTeachingActive(false); setTeachingResult(message);
    teachingCueIndexRef.current = null;
    teachingChoiceResolverRef.current = null;
    workerRef.current?.postMessage({ type: "stop_trial" } satisfies WorkerInput);
    const resolve = roundTrialResolveRef.current; roundTrialResolveRef.current = null;
    resolve?.(endReason === "round_pause" ? "paused" : message.startsWith("选择正确") ? "correct" : message.startsWith("选择了") ? "incorrect" : message.includes("未能确定") && endReason === "teaching_complete" ? "rejected" : "interrupted");
  };

  const applyTeachingTargetPreset = (count: 2 | 3 | 4) => {
    if (teachingActive) return;
    const presets: Record<2 | 3 | 4, number[]> = { 2: [12, 15], 3: [12, 15, 10], 4: [12, 15, 10, 20] };
    const frequencies = presets[count];
    setTeachingTargetCount(count);
    setTeachingLeftHz(frequencies[0]); setTeachingRightHz(frequencies[1]);
    setTeachingExtraHz([frequencies[2] ?? 10, frequencies[3] ?? 20]);
  };
  const focusTeachingWorkspace = (workspace: TeachingWorkspace) => {
    window.setTimeout(() => document.getElementById(`teaching-${workspace}-workspace`)?.focus(), 0);
  };
  const selectTeachingWorkspace = (workspace: TeachingWorkspace) => {
    if (teachingActive || teachingPreparing || roundRef.current?.state.active) return;
    setTeachingWorkspace(workspace);
    focusTeachingWorkspace(workspace);
  };
  const goToPrincipleDemo = () => { changeTeachingMode("principle"); setTeachingWorkspace("run"); focusTeachingWorkspace("run"); };

  const handleTeachingChoice = (choice: number) => {
    if (!teachingActiveRef.current || teachingModeRef.current !== "operation") return;
    const cue = teachingCueIndexRef.current;
    finishTeaching(cue === choice ? `选择正确：${teachingTargets[choice]?.label ?? "目标"}` : `选择了 ${teachingTargets[choice]?.label ?? "目标"}，正确目标是 ${teachingTargets[cue ?? 0]?.label ?? "目标"}`);
  };

  const performTeachingStimulus = async (operationTrial?: OperationTrial, roundIndex?: number) => {
    if (teachingActiveRef.current || teachingPreparingRef.current) return;
    if (deviceActionPending.current) throw new Error("请等待设备操作完成");
    if (!connected || !properties || !acquiring || !sessionIdRef.current) throw new Error("请先连接 EEG 设备并开始采集");
    if (missingAnalysisLeads(properties.lead_names).length) throw new Error(`当前数据质量不足：分类需要 ${ANALYSIS_LEADS.join("、")} 真实导联`);
    setTeachingWorkspace("run");
    if (teachingMode === "operation" && teachingTargets.length < 2) throw new Error("操作训练至少需要两个目标");
    const frequencies = teachingTargets.map((target) => target.frequencyHz);
    if (frequencies.some((frequency) => !Number.isFinite(frequency) || frequency < 6 || frequency > 30)) {
      throw new Error("教学频率必须在每秒 6–30 Hz 范围内");
    }
    if (new Set(frequencies.map((frequency) => frequency.toFixed(3))).size !== frequencies.length) {
      throw new Error("教学目标频率不能重复");
    }
    if (document.hidden) throw new Error("窗口不可见，无法开始刺激试次");
    // Recheck the current screen after navigation or moving between monitors.
    // A refresh rate retained from application startup can mislabel normal
    // callbacks on a slower screen as dropped frames.
    teachingPreparingRef.current = true; setTeachingPreparing(true);
    const preparationGeneration = teachingPreparationGenerationRef.current;
    try {
      const refreshRate = await measureDisplayRefreshRate(60);
      if (preparationGeneration !== teachingPreparationGenerationRef.current) return;
      if (document.hidden) throw new Error("窗口不可见，无法开始刺激试次");
      setDisplayRefreshRateHz(refreshRate);
    } finally {
      teachingPreparingRef.current = false; setTeachingPreparing(false);
    }
    if (preparationGeneration !== teachingPreparationGenerationRef.current) return;
    if (!connected || !acquiring || !sessionIdRef.current) throw new Error("EEG 采集会话已停止，请重新开始采集");
    configureSignalWorker(properties!, frequencies, teachingMode === "principle", Boolean(operationTrial), teachingMode === "operation" ? TRAINING_TIMING.stimulusMs / 1000 : undefined);
    roundDecisionRef.current = null;
    teachingModeRef.current = teachingMode;
    const cue = teachingMode === "operation" ? operationTrial?.target ?? (singleStimulusMode === "LEFT_ONLY" ? 0 : singleStimulusMode === "RIGHT_ONLY" ? 1 : singleStimulusMode === "BOTH" ? Math.min(singleTarget, teachingTargets.length - 1) : Math.floor(Math.random() * teachingTargets.length)) : teachingActiveTargetIndex;
    const stimulusMode = operationTrial?.stimulusMode ?? (singleStimulusMode === "TARGET_ONLY" && teachingTargets.length === 2 ? cue === 0 ? "LEFT_ONLY" : "RIGHT_ONLY" : singleStimulusMode);
    const flickerIndex = stimulusMode === "BOTH" ? null : stimulusMode === "LEFT_ONLY" ? 0 : stimulusMode === "RIGHT_ONLY" ? 1 : cue;
    operationStimulusIndexRef.current = flickerIndex; setOperationStimulusIndex(flickerIndex);
    operationStimulusModeRef.current = stimulusMode;
    teachingTimingPendingRef.current = false;
    teachingTrialIdRef.current = crypto.randomUUID();
    teachingLastDataAtRef.current = performance.now();
    teachingActiveRef.current = true;
    teachingEndReasonRef.current = "teaching_complete";
    teachingChoiceResolverRef.current = teachingMode === "operation" ? handleTeachingChoice : null;
    teachingCueIndexRef.current = cue;
    setTeachingDecision(null); setTeachingDecisionMeta(null); setTeachingAnalysis(null); setTeachingCueIndex(cue);
    if (teachingMode === "operation") {
      teachingActiveRef.current = false;
      teachingPreparingRef.current = true; setTeachingPreparing(true);
      try {
        for (let seconds = TRAINING_TIMING.cueSeconds; seconds > 0; seconds--) {
          setTrainingCountdown(seconds); setTeachingResult(`目标：${teachingTargets[cue ?? 0].label} · ${seconds} 秒后开始`);
          await (operationTrial ? roundRef.current!.delay(1000) : new Promise(resolve => window.setTimeout(resolve, 1000)));
          if (operationTrial) await roundRef.current!.gate();
          if (preparationGeneration !== teachingPreparationGenerationRef.current || document.hidden || !sessionIdRef.current) { teachingTrialIdRef.current = null; teachingChoiceResolverRef.current = null; setTeachingCueIndex(null); setTeachingResult("准备已取消"); return; }
        }
      } finally { setTrainingCountdown(0); teachingPreparingRef.current = false; setTeachingPreparing(false); }
      teachingLastDataAtRef.current = performance.now();
      teachingActiveRef.current = true;
      setTeachingTrialNumber(number => roundIndex === undefined ? number + 1 : roundIndex + 1);
      if (operationTrial) roundRef.current!.setPhase("STIMULATING");
    }
    setTeachingActive(true);
    setTeachingResult(teachingMode === "operation" ? `请注视 ${teachingTargets[cue ?? 0].label}` : "刺激中");
    if (teachingMode === "operation") teachingTimerRef.current = window.setTimeout(() => finishTeaching("本轮未能确定选择"), TRAINING_TIMING.stimulusMs);
  };
  const startTeachingStimulus = () => run(async () => { roundRef.current?.reset(); await performTeachingStimulus(); });
  roundRunTrialRef.current = (trial, index) => new Promise<TrialOutcome>((resolve, reject) => {
    roundTrialResolveRef.current = resolve;
    void performTeachingStimulus(trial, index).then(() => {
      if (!teachingActiveRef.current && !teachingPreparingRef.current) { roundTrialResolveRef.current = null; resolve("interrupted"); }
    }).catch(cause => { roundTrialResolveRef.current = null; reject(cause); });
  });
  roundInterruptRef.current = () => {
    teachingPreparationGenerationRef.current++;
    if (teachingTimerRef.current !== null) { window.clearTimeout(teachingTimerRef.current); teachingTimerRef.current = null; }
    workerRef.current?.postMessage({ type: "stop_trial" } satisfies WorkerInput);
    const paused = Boolean(roundRef.current?.state.paused);
    if (teachingActiveRef.current || teachingPreparingRef.current || roundTrialResolveRef.current) finishTeaching(paused ? "训练已暂停" : "训练已结束", paused ? "round_pause" : "round_stop");
    teachingPreparingRef.current = false; setTeachingPreparing(false); setTrainingCountdown(0);
  };
  const startOperationRound = () => run(async () => {
    if (operationTargetCount !== 2) throw new Error("完整轮次使用两张牌，请将目标数量设为 2 个");
    if (teachingActive || teachingPreparing) return;
    await roundRef.current!.start();
  });
  useEffect(() => {
    if (roundRef.current?.state.active && (!connected || !acquiring || !activeSessionId || appView !== "teaching" || teachingWorkspace !== "run" || teachingMode !== "operation")) roundRef.current.stop();
  }, [connected, acquiring, activeSessionId, appView, teachingWorkspace, teachingMode]);
  useEffect(() => () => roundRef.current?.stop(), []);

  const startEegGame = (rounds: number, challenge?: ChallengeRecord) => {
    if (deviceActionPending.current) { setError("请等待设备操作完成"); return false; }
    const readiness = gameEegReadiness(connected, acquiring && Boolean(sessionIdRef.current), properties?.lead_names ?? []);
    if (readiness) { setError(readiness); return false; }
    if (trialStage !== "ready") return false;
    setGameSelectedIndex(null);
    if (challenge ? Date.now() < challenge.restUntil : restSeconds > 0) { setError(`请完成休息后再开始下一局`); return false; }
    const completed = challenge ? challengeMetrics(challenge).completed : 0;
    const mode = challenge ? CHALLENGE_MODES[Math.floor(completed / 10)] : gameMode;
    if (!mode) return false;
    if (challenge) selectGameMode(mode);
    const restored = challenge ? challengeMetrics(challenge, mode) : null;
    setError(null); setGameLength(rounds); setGameRoundNumber(restored?.completed ?? 0); setGameScore(restored?.score ?? 0); setGameStreak(restored?.streak ?? 0); setGameMaxStreak(restored?.longestStreak ?? 0);
    setGameCorrect(restored?.correct ?? 0); setGameIncorrect(restored?.incorrect ?? 0); setGameUncertain(restored?.rejected ?? 0); setGameDecisionTimeTotal(0); setGameDecisionCount(0);
    setGameFinished(false); setGameRound(null); setGameOnsetMs(undefined); setGameCountdown(0);
    setGameRunning(true); setRulesOpen(false); setTrialResult("准备发牌");
    return true;
  };
  const gamePresentation = challengeRecord ? challengePresentation(challengeRecord.configuration.stimulus) : PRESENTATION_VERSION;
  const activeGameClassifier = PAIRED_PROTOCOL;
  const gameAppearance = challengeRecord ? challengeAppearance(challengeRecord.configuration.stimulus) : "card-face";
  const gameTargetSize = challengeRecord ? challengeTargetSize(challengeRecord.configuration.stimulus) : GAME_SIZE_PROFILE;
  const gameCardSet = challengeRecord ? challengeCardSet(challengeRecord.configuration.stimulus) : CARD_SET_VERSION;
  const activePresentation = appView === "game" ? gamePresentation : PRESENTATION_VERSION;
  const gameFloatingModalOpen = appView === "game" && (rulesOpen || (!gameRunning && !gameFinished && (
    (challengeEntryOpen && gamePage === "free") ||
    (gamePage === "rankings" || gamePage === "resume")
  )));
  const floatingModalOpen = gameFloatingModalOpen || (appView === "teaching" && teachingReferenceOpen);
  useLayoutEffect(() => {
    applyPresentation(activePresentation);
    // Native caption buttons sit above the DOM and do not receive its backdrop.
    void window.brainGameDesktop.setWindowAppearance(titleBarAppearance(activePresentation, floatingModalOpen))
      .catch(cause => console.error("窗口按钮颜色同步失败", cause));
  }, [activePresentation, floatingModalOpen]);
  const gameRasterQuality = challengeRecord ? challengeRasterQuality(challengeRecord.configuration.stimulus) : CURRENT_RASTER_QUALITY;
  const sendGameMarker = (payload: Record<string, unknown>, command: "stimulus_marker" | "card_stimulus_onset" = "stimulus_marker") => challengeSimulation
    ? Promise.resolve({ data: { markerSampleIndex: "0", alignmentSource: "simulation" } })
    : clientRef.current.command<{ markerSampleIndex: string; alignmentSource?: string }>(command, { presentationVersion: gamePresentation, cardSetVersion: gameCardSet, gameSizeProfile: gameTargetSize, rasterQuality: gameRasterQuality, classifierProfile: activeGameClassifier, classifierName: decoder, targetAppearance: gameAppearance, stimulusFootprint: gameAppearance === "card-face" ? "card" : "seat", brightnessMethod: gameAppearance === "card-face" ? CARD_FACE_BRIGHTNESS_VERSION : "42+178*luminance-v1", ...payload });
  const challengeAction = async (action: () => Promise<void>) => {
    if (challengeActionRef.current) return;
    challengeActionRef.current = true; setChallengeBusy(true); setError(null);
    try { await action(); } catch (cause) { setError((cause as Error).message); }
    finally { challengeActionRef.current = false; setChallengeBusy(false); }
  };
  const continueChallenge = () => void challengeAction(async () => {
    const record = challengeSessionRef.current!.record;
    if (!record || record.status === "completed") return;
    const readiness = gameEegReadiness(connected, acquiring && Boolean(sessionIdRef.current), properties?.lead_names ?? []);
    if (readiness) throw new Error(readiness);
    if (!canResumeGameChallenge(record)) throw new Error("挑战配置与当前版本不一致，不能续玩");
    if (Date.now() < record.restUntil) { setRestSeconds(Math.ceil((record.restUntil - Date.now()) / 1000)); return; }
    const ready = await challengeSessionRef.current!.mutate(r => ({ ...recoverChallenge(r, "恢复挑战，未完成尝试作废"), status: "running" }));
    if (startEegGame(10, ready)) setChallengeEntryOpen(false);
  });
  const createNewChallenge = (studentId: string, name: string) => void challengeAction(async () => {
    if (deviceActionPending.current) throw new Error("请等待设备操作完成");
    const readiness = gameEegReadiness(connected, acquiring && Boolean(sessionIdRef.current), properties?.lead_names ?? []);
    if (readiness) throw new Error(readiness);
    if (restSeconds > 0) throw new Error(`请休息 ${restSeconds} 秒后开始`);
    const record = await window.brainGameDesktop.createChallenge(createChallenge(crypto.randomUUID(), studentId, name, challengeConfiguration));
    challengeSessionRef.current!.load(record);
    const ready = await challengeSessionRef.current!.mutate(r => ({ ...r, status: "running" }));
    if (startEegGame(10, ready)) setChallengeEntryOpen(false);
  });
  const resumeChallenge = (id: string) => void challengeAction(async () => {
    const record = await window.brainGameDesktop.getChallenge(id);
    if (!canResumeGameChallenge(record)) throw new Error("历史挑战配置与当前版本不同");
    if (record.status === "completed") return;
    challengeSessionRef.current!.load(record); setGamePage("free"); setChallengeEntryOpen(false);
    const remaining = Math.max(0, Math.ceil((record.restUntil - Date.now()) / 1000));
    setRestSeconds(remaining);
    const recovered = await challengeSessionRef.current!.mutate(r => recoverChallenge(r));
    const readiness = gameEegReadiness(connected, acquiring && Boolean(sessionIdRef.current), properties?.lead_names ?? []);
    if (readiness) throw new Error(readiness);
    if (remaining > 0) throw new Error(`请休息 ${remaining} 秒后点击继续挑战`);
    const ready = await challengeSessionRef.current!.mutate(r => ({ ...r, status: "running" }));
    startEegGame(10, ready ?? recovered);
  });
  const playEegRound = () => run(async () => {
    try {
    const executionGeneration = ++formalTrialGenerationRef.current;
    const stillCurrent = () => executionGeneration === formalTrialGenerationRef.current;
    if (!gameRunning || gameRoundNumber >= gameLength) throw new Error("当前游戏已经结束");
    const readiness = gameEegReadiness(connected, acquiring && Boolean(sessionIdRef.current), properties?.lead_names ?? []);
    if (readiness) throw new Error(readiness);
    if (document.hidden) throw new Error("窗口不可见，无法开始刺激");
    setGameOnsetMs(undefined); setTrialStage("preview"); setTrialResult("正在检查显示");
    const refreshRate = challengeSimulation ? 60 : await measureDisplayRefreshRate(60);
    if (!stillCurrent() || !sessionIdRef.current) return;
    setDisplayRefreshRateHz(refreshRate);
    const challenge = challengeSessionRef.current!.record;
    const savedRound = challenge?.rounds.find(r => r.mode === gameMode && r.index === gameRoundNumber && !isRoundComplete(r));
    const round: GameRound = savedRound ? { reference: savedRound.reference, candidates: savedRound.candidates, correctIndex: savedRound.correctIndex } : generateGameRound(gameMode);
    if (challenge && !savedRound) {
      await challengeSessionRef.current!.mutate(r => ({ ...r, rounds: [...r.rounds, { ...round, mode: gameMode, index: gameRoundNumber, attempts: [] }] }));
      if (!stillCurrent()) return;
    }
    setGameRound(round); setReferenceLabel(cardLabel(round.reference));
    const template = gameStimulusTemplateForMode(gameMode);
    setGameVisualTargets(template.targets.map((target, index) => ({ ...target, label: cardLabel(round.candidates[index]) })));
    setTrialResult(GAME_PRESENTATION[gameMode].rule);
    setTrialStage("dealing"); await (challengeSimulation ? wait(1) : waitForDealComplete()); if (!stillCurrent()) return;
    const sessionId = sessionIdRef.current;
    if (!sessionId || document.hidden) { cancelGameTrialForDisplay("EEG 或显示尚未就绪"); return; }
    const trialId = crypto.randomUUID();
    const count:Level = gameMode==="simple" ? 2 : 4;
    const modelId = selectedModel(count);
    if (!challengeSimulation) {
      if (decoder==="eTRCA" && !modelId) throw new Error("请先训练或载入本人当前难度的 eTRCA 模型");
      await clientRef.current.command("paired_prepare",{sessionId,count,modelId});
      if (!stillCurrent()) return;
    }
    setTrialStage("preview"); await wait(challengeSimulation ? 1 : GAME_PRESENTATION[gameMode].observationMs); if (!stillCurrent()) return;
    setTrialStage("countdown");
    for (let seconds = challengeSimulation ? 0 : GAME_COUNTDOWN_SECONDS; seconds > 0; seconds--) {
      setGameCountdown(seconds);
      await wait(1000); if (!stillCurrent()) return;
    }
    setGameCountdown(0);
    if (sessionIdRef.current !== sessionId || document.hidden) { cancelGameTrialForDisplay("EEG 或显示尚未就绪"); return; }
    const targets = template.targets.map((target, index) => ({ ...target, label: cardLabel(round.candidates[index]) }));
    setGameSelectedIndex(null);
    if (challenge) {
      const attemptId = crypto.randomUUID(); challengeAttemptRef.current = attemptId;
      await challengeSessionRef.current!.mutate(r => {
        r.rounds.at(-1)!.attempts.push({ id: attemptId, trialId, sessionId, preparedAt: new Date().toISOString(), outcome: "pending",
          selectedIndex: null, logicalStartMs: null, firstFrameMs: null, endedMs: null, elapsedMs: null, reason: null });
        return r;
      });
      if (!stillCurrent()) return;
    }
    const onsetMs = performance.now();
    gameFirstFrameRef.current = challengeSimulation ? onsetMs : null;
    const trial: GameEegTrial = { classifierName: decoder, sessionId, trialId, frequencies: targets.map(target => target.frequencyHz), onsetMs, logicalStartMs: onsetMs, sampleRateHz: properties!.sample_rate_hz };
    gameEegTrialRef.current = trial; gameMarkerTrialRef.current = trial; gameTimingPendingRef.current = false;
    gameLastDataAtRef.current = onsetMs;
    stimulusEndReasonRef.current = "game_stimulus_deadline";
    const choice = new Promise<number | null>(resolve => { gameChoiceResolverRef.current = resolve; });
    let triggerSampleIndex: string | null = null;
    const startMarker = { markerType: "stimulus_start", presentationVersion: gamePresentation, sessionId, trialId: trial.trialId,
      logicalStimulusStartMs: onsetMs, plannedRefreshRateHz: refreshRate, luminanceBaseline: .5, modulationAmplitude: .45,
      trialKind: "online", cuedTargetIndex: null, activeTargetIds: targets.map(target => target.id),
      stimulusGeometry: { ...SIMPLE_STIMULUS_GEOMETRY, layout: template.layout, referenceX: template.referenceX, referenceY: template.referenceY },
      responsiveStimulusGeometry: gameGeometryRef.current,
      modulatedRegionGeometry: gameGeometryRef.current?.targets.map(t => gameAppearance === "card-face" ? t.card : t.ring),
      stimulusFrequencyVersion: PAIRED_PROTOCOL, pairedProtocol: PAIRED_PROTOCOL,
      stimulusTimingVersion: STIMULUS_TIMING_VERSION, analysisWindowSeconds: 2,
      classifierVersion: PAIRED_PROTOCOL, filterMode:"causal-butterworth-6-32-notch-48-52",
      filterWarmupSamples:Math.round(.2*properties!.sample_rate_hz), analysisOnsetSeconds:.2,
      controlOnsetSeconds:.14, filterWarmupReference:"before-TRIG", modelId,
      gameMode, roundNumber: gameRoundNumber + 1, retry: false, challengeId: challenge?.id, challengeRuleVersion: challenge?.configuration.ruleVersion,
      referenceCard: round.reference, candidateCards: round.candidates, correctIndex: round.correctIndex,
      targets: targets.map(({ id, label, frequencyHz, phaseRad, x, y }) => ({ id, label, frequencyHz, phaseRad, x, y })) };
    if (!challengeSimulation) {
      gameStimulusTimerRef.current = window.setTimeout(() => {
        if (gameEegTrialRef.current === trial) gameAbortRef.current("未绘制刺激首帧，本轮已取消");
      }, 1500);
      gameFrameStartRef.current = firstFrameMs => {
        if (gameEegTrialRef.current !== trial) return;
        gameFrameStartRef.current = null;
        gameFirstFrameRef.current = firstFrameMs;
        trial.onsetMs = firstFrameMs;
        void sendGameMarker({ ...startMarker, rendererPerformanceMs: firstFrameMs }, "card_stimulus_onset")
          .then(async ({ data }) => {
            if (gameEegTrialRef.current !== trial) return;
            if (data.alignmentSource !== "7110-TRIG" || !/^\d+$/.test(data.markerSampleIndex)) {
              throw new Error("网关未返回有效的 TRIG 采样序号");
            }
            triggerSampleIndex = data.markerSampleIndex;
            const result=await clientRef.current.command<{choices:Partial<Record<Decoder,number|null>>}>("paired_capture",
              {sessionId,trialId,count,modelId,role:"game",label:round.correctIndex});
            if (gameEegTrialRef.current!==trial) return;
            const choice=result.data.choices[decoder] ?? null;
            await clientRef.current.command("paired_commit",{sessionId,trialId,count});
            if (gameEegTrialRef.current===trial) gameChoiceResolverRef.current?.(choice);
          })
          .catch(cause => {
            if (gameEegTrialRef.current === trial) gameAbortRef.current(`EEG 未对齐，本轮已取消：${(cause as Error).message}`);
          });
        setGameOnsetMs(firstFrameMs);
        window.clearTimeout(gameStimulusTimerRef.current!);
        gameStimulusTimerRef.current = window.setTimeout(() => {
          if (gameEegTrialRef.current !== trial) return;
          setTrialStage("analyzing"); setTrialResult("分析中");
          gameStimulusTimerRef.current = window.setTimeout(() => {
            if (gameEegTrialRef.current !== trial) return;
            if (triggerSampleIndex === null) gameAbortRef.current("未收到 TRIG 回标，本轮已取消");
            else gameChoiceResolverRef.current?.(null);
          }, Math.max(0, firstFrameMs + GAME_STIMULUS_MS + GAME_ANALYSIS_GRACE_MS - performance.now()));
        }, Math.max(0, firstFrameMs + GAME_STIMULUS_MS - performance.now()));
      };
    }
    setTrialStage("stimulus"); setTrialResult("采集中 · 请注视所选牌");
    const simulationOrdinal = challenge ? challengeMetrics(challenge).completed : gameRoundNumber;
    const selected = challengeSimulation
      ? await wait(12).then(() => simulationOrdinal % 7 === 0 ? null : simulationOrdinal % 5 === 0 ? (round.correctIndex + 1) % round.candidates.length : round.correctIndex)
      : await choice;
    gameChoiceResolverRef.current = null;
    if (!stillCurrent()) return;
    if (gameStimulusTimerRef.current !== null) window.clearTimeout(gameStimulusTimerRef.current);
    gameStimulusTimerRef.current = null;
    stimulusEndReasonRef.current = selected === null ? "game_rejected" : "game_classified";
    const decisionEndedMs = performance.now();
    const decisionTime = decisionEndedMs - (gameFirstFrameRef.current ?? onsetMs);
    const recordGameResult = (outcome: "correct" | "incorrect" | "rejected", totalScore: number) => {
      return sendGameMarker({ markerType: "game_result", sessionId, trialId: trial.trialId,
        gameMode, roundNumber: gameRoundNumber + 1, selectedIndex: selected, correctIndex: round.correctIndex,
        outcome, triggerSampleIndex, decisionTimeMs: decisionTime, totalScore, challengeId: challenge?.id, challengeAttemptId: challengeAttemptRef.current,
        referenceCard: round.reference, candidateCards: round.candidates,
        source: decoder, pairedProtocol: PAIRED_PROTOCOL, attentionConfirmed: false });
    };
    gameEegTrialRef.current = null; gameLastDataAtRef.current = 0;
    workerRef.current?.postMessage({ type: "stop_trial" } satisfies WorkerInput);
    setGameSelectedIndex(selected);
    setTrialStage("feedback");
    const scored = scoreChoice(gameMode, gameScore, gameStreak, selected, round.correctIndex, decisionTime);
    const outcome = selected === null ? "rejected" : scored.correct ? "correct" : "incorrect";
    if (challenge) {
      await recordGameResult(outcome, scored.total);
      if (!stillCurrent()) return;
      if (gameFirstFrameRef.current === null) throw new Error("未记录到刺激首帧，本轮无效");
      const attemptId = challengeAttemptRef.current;
      if (!attemptId) throw new Error("挑战尝试记录缺失");
      await challengeSessionRef.current!.mutate(r => {
        const finished = finishAttempt(r, attemptId, { outcome, selectedIndex: selected,
          logicalStartMs: onsetMs, firstFrameMs: gameFirstFrameRef.current, endedMs: decisionEndedMs, reason: null });
        if (challengeSimulation) finished.restUntil = 0;
        return finished;
      });
      challengeAttemptRef.current = null;
      if (!stillCurrent()) return;
    } else void recordGameResult(outcome, scored.total).catch(cause => setError(`游戏结果保存失败：${(cause as Error).message}`));
    setGameScore(scored.total); setGameStreak(scored.streak);
    const nextCorrect = gameCorrect + (scored.correct ? 1 : 0);
    const nextIncorrect = gameIncorrect + (selected !== null && !scored.correct ? 1 : 0);
    const nextUncertain = gameUncertain + (selected === null ? 1 : 0);
    const nextDecisionTimeTotal = gameDecisionTimeTotal + (selected !== null ? decisionTime : 0);
    const nextDecisionCount = gameDecisionCount + (selected !== null ? 1 : 0);
    setGameCorrect(nextCorrect); setGameIncorrect(nextIncorrect); setGameUncertain(nextUncertain);
    setGameDecisionTimeTotal(nextDecisionTimeTotal); setGameDecisionCount(nextDecisionCount);
    const maximumStreak = Math.max(gameMaxStreak, scored.streak); setGameMaxStreak(maximumStreak);
    setTrialResult(selected === null ? "本轮未确定 / 拒识，进入下一轮" : `EEG 选择：${cardLabel(round.candidates[selected])} · ${scored.correct ? `正确，+${scored.gained}` : `选择错误，正确答案是 ${cardLabel(round.candidates[round.correctIndex])}`}`);
    setTrialStage("feedback"); await wait(challengeSimulation ? 12 : GAME_FEEDBACK_MS); if (!stillCurrent()) return;
    const nextRound = gameRoundNumber + 1; setGameRoundNumber(nextRound); setTrialStage("ready");
    if (nextRound >= gameLength) {
      modalReturnFocusRef.current = null;
      setGameRunning(false); setGameFinished(true);
      setRestSeconds(challenge ? Math.max(0, Math.ceil((challengeSessionRef.current!.record!.restUntil - Date.now()) / 1000)) : gameLength === 10 ? 30 : 60);
      setTrialResult(`本局完成：${scored.total} 分，最高连胜 ${maximumStreak}`);
    }
    } catch (cause) { gameAbortRef.current(`游戏已暂停：${(cause as Error).message}`); throw cause; }
  });

  gameNextTrialRef.current = playEegRound;
  useEffect(() => {
    if (!gameRunning || trialStage !== "ready") return;
    // Begin after React commits the expanded desk and current round counters.
    // Cleanup prevents an exit from launching a pending automatic round.
    const timer = window.setTimeout(() => gameNextTrialRef.current(), 100);
    return () => window.clearTimeout(timer);
  }, [gameRunning, trialStage]);

  const cancelGameTrialForDisplay = (message = "显示环境已变化，请重新开始") => {
    if (!gameRunningRef.current) return;
    formalTrialGenerationRef.current += 1;
    resolveDealComplete();
    gameFrameStartRef.current = null;
    gameChoiceResolverRef.current?.(null);
    gameChoiceResolverRef.current = null;
    gameEegTrialRef.current = null; gameLastDataAtRef.current = 0;
    stimulusEndReasonRef.current = "game_canceled";
    if (gameStimulusTimerRef.current !== null) window.clearTimeout(gameStimulusTimerRef.current);
    gameStimulusTimerRef.current = null;
    workerRef.current?.postMessage({ type: "stop_trial" } satisfies WorkerInput);
    setGameRunning(false);
    gameRunningRef.current = false;
    challengeAttemptRef.current = null;
    const session = challengeSessionRef.current!;
    if (session.record && session.record.status !== "completed") {
      setChallengeBusy(true);
      void session.mutate(r => recoverChallenge(r, message)).catch(cause => setError((cause as Error).message)).finally(() => setChallengeBusy(false));
    }
    if (session.record) setGamePage("free");
    setGameCountdown(0); setGameOnsetMs(undefined);
    setGameRound(null);
    setTrialStage("ready");
    setTrialResult(message);
    if (message !== "已退出本局，EEG 采集继续运行") setError(message);
  };

  gameAbortRef.current = cancelGameTrialForDisplay;
  const onGameFrameStats = (frameStats: StimulusFrameStats) => {
    if (challengeSimulation) return;
    const trial = gameMarkerTrialRef.current; if (!trial) return;
    gameMarkerTrialRef.current = null;
    void clientRef.current.command("stimulus_marker", { markerType: "stimulus_end", presentationVersion: gamePresentation, cardSetVersion: gameCardSet, gameSizeProfile: gameTargetSize, rasterQuality: gameRasterQuality, sessionId: trial.sessionId, trialId: trial.trialId,
      rendererPerformanceMs: Math.min(performance.now(), trial.onsetMs + GAME_STIMULUS_MS),
      durationMs: Math.min(GAME_STIMULUS_MS, performance.now() - trial.onsetMs), endReason: stimulusEndReasonRef.current,
      ...frameStats, logicalStimulusStartMs: trial.logicalStartMs }).catch(cause => setError((cause as Error).message));
  };
  const onGameTimingDisruption = (warning: boolean, invalidate: boolean) => {
    const trial = gameEegTrialRef.current; if (!trial) return;
    if (invalidate) {
      cancelGameTrialForDisplay("本轮固定取窗内显示时序异常，请重做");
      return;
    }
    if (warning) setTrialResult("请注视所选牌 · 显示不稳定");
  };

  useEffect(() => {
    const onVisibilityChange = () => {
      if (!document.hidden) return;
      if (teachingActive) finishTeaching("窗口已隐藏，本次教学试次已停止", "display_hidden");
      if (trialStage === "ready") return;
      if (gameRunning) cancelGameTrialForDisplay("窗口已隐藏，本轮已取消");
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [trialStage, gameRunning, teachingActive]);

  const openGameRules = () => {
    modalReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setRulesOpen(true);
  };
  const exitEegGame = () => {
    cancelGameTrialForDisplay("已退出本局，EEG 采集继续运行");
    setGameFinished(false); setRulesOpen(false); setGameCountdown(0); setError(null);
  };
  const changeGamePage = (page: GamePage, preserveEntry = false) => {
    if (challengeBusy || challengeSaveError) return;
    setGamePage(page === "challenge" ? "free" : page); setGameFinished(false); setRulesOpen(false);
    setChallengeEntryOpen(page === "challenge" || (preserveEntry && challengeEntryOpen)); setError(null);
    if (page === "rankings" || page === "resume") void reloadChallenges().catch(cause => setError((cause as Error).message));
  };
  const startFreeGame = () => {
    if (challengeBusy || challengeSaveError) return;
    challengeSessionRef.current!.clear(); setChallengeRecord(null);
    startEegGame(selectedGameLength);
  };
  const retryChallengeSave = () => void challengeAction(async () => {
    const record = await challengeSessionRef.current!.retry();
    if (!record) return;
    const completed = challengeMetrics(record).completed;
    setRestSeconds(Math.max(0, Math.ceil((record.restUntil - Date.now()) / 1000)));
    if (completed > 0 && completed % 10 === 0) {
      const mode = CHALLENGE_MODES[Math.floor((completed - 1) / 10)], metrics = challengeMetrics(record, mode);
      setGameMode(mode); setGameRoundNumber(10); setGameScore(metrics.score); setGameStreak(metrics.streak); setGameMaxStreak(metrics.longestStreak);
      setGameCorrect(metrics.correct); setGameIncorrect(metrics.incorrect); setGameUncertain(metrics.rejected); setGameFinished(true);
    }
  });
  const recommendNextGame = () => {
    setGameFinished(false);
    const nextMode = GAME_PRESENTATION[gameMode].next;
    if (nextMode) { selectGameMode(nextMode); openGameRules(); }
  };

  const devicePanelId = "header-device-controls";
  const deviceControlsLocked = windwayBusy || gameRunning || gameFinished || teachingActive || teachingPreparing ||
    roundState.active || trialStage !== "ready" || floatingModalOpen;
  const teachingHasActiveEegSession = Boolean(activeSessionId && acquiring);
  const teachingRunIsPrinciple = teachingWorkspace === "run" && teachingMode === "principle";
  const teachingRunIsOperation = teachingWorkspace === "run" && teachingMode === "operation";
  const teachingRealAnalysisVisible = teachingWorkspace === "observe";
  const currentTeachingCourse = courseById(teachingCourseId);
  const completeTeachingCourse = () => setCompletedTeachingCourses((previous) => new Set(previous).add(teachingCourseId));
  const selectTeachingCourse = (id: TeachingCourse["id"]) => { setTeachingCourseId(id); setTeachingDecision(null); setTeachingDecisionMeta(null); setTeachingAnalysis(null); };
  const gameConsoleStatus = restSeconds > 0
    ? `轮间休息 ${restSeconds} 秒`
    : gameFinished
      ? "游戏结束"
      : gameRunning
        ? trialStage === "preview"
          ? trialResult === "正在检查显示" ? trialResult : "观察参考牌 · 找到目标"
          : gameStageLabels[trialStage]
        : (trialResult || "等待开始");
  const workspaceRoot = useRef<HTMLElement>(null);
  const entranceSelector = appView === "game" ? ".game-workspace" : appView === "teaching" && teachingWorkspace === "course" ? ".teaching-lesson" : appView === "teaching" ? ".teaching-panel" : ".dashboard > :not(.app-header):not(.error)";
  useWorkspaceEntrance(workspaceRoot, `${appView}/${teachingWorkspace}/${teachingMode}/${teachingCourseId}`, entranceSelector,
    !gameRunning && !teachingActive && !teachingPreparing && !roundState.active && trialStage === "ready");
  return <main ref={workspaceRoot} className={`shell shell--${appView === "windway" ? "game" : appView} ${appView === "lab" ? "shell--lab-device" : appView === "teaching" ? `shell--teaching-${teachingWorkspace}` : ""}`}><section className="dashboard">
    {!windwayBusy && <AppHeader title={pageTitles[appView]}
      navigation={<nav className="view-nav view-nav--segmented" aria-label="主界面" onKeyDown={event => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (index < 0 || !buttons.length) return;
        event.preventDefault();
        buttons[(index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length].focus();
      }}>
        <button className="app-header__action" aria-current={appView === "game" ? "page" : undefined} onClick={() => setAppView("game")} disabled={windwayBusy || trialStage !== "ready" || teachingActive}><span>游戏牌桌</span></button>
        <button className="app-header__action" aria-current={appView === "windway" ? "page" : undefined} onClick={() => setAppView("windway")} disabled={deviceControlsLocked || challengeBusy || Boolean(challengeSaveError) || restSeconds > 0}><span>纸飞机</span></button>
        <button className="app-header__action" aria-controls="teaching-workspace" aria-current={appView === "teaching" ? "page" : undefined} onClick={() => setAppView("teaching")} disabled={windwayBusy || gameRunning || trialStage !== "ready" || teachingActive}><span>教学模式</span></button>
      </nav>}
      status={<DeviceControls id={devicePanelId} workspace={appView} gatewayStatus={gatewayStatus}
        connected={connected} acquiring={acquiring} locked={deviceControlsLocked} modelSaving={modelSaving}
        pending={deviceAction} error={deviceError} onStartGateway={startGateway} onConnect={connect}
        onStart={start} onStop={stop} onDiagnostics={() => setAppView("lab")} />} />}
    {error && !windwayBusy && <div className="error" role="alert">{error}</div>}
    {appView === "lab" && <section className="lab-device-workspace" aria-labelledby="device-diagnostics-title">
    <div className="actions lab-device-toolbar"><div className="lab-device-toolbar__status"><h2 id="device-diagnostics-title">设备与诊断</h2><strong>{connected ? `设备已连接 · ${acquiring ? "采集中" : "未采集"}` : "设备未连接"}</strong></div><div className="lab-device-toolbar__actions"><button type="button" className="paper-primary" popoverTarget={devicePanelId} disabled={deviceControlsLocked}>连接与采集</button>
      <button className="secondary" onClick={() => window.brainGameDesktop.openSessionFolder()}>会话目录</button></div></div>
    <div className="grid lab-device-main"><article className="card"><h2>设备属性</h2><dl>
      <div><dt>连接</dt><dd>{connected ? "已连接" : "未连接"}</dd></div><div><dt>采样率</dt><dd>{properties ? `${properties.sample_rate_hz} Hz` : "—"}</dd></div>
      <div><dt>通道</dt><dd>{properties?.channel_count ?? "—"}</dd></div><div><dt>每包样本</dt><dd>{properties?.samples_per_packet ?? "—"}</dd></div>
    </dl></article><article className="card"><h2>实时链路</h2><dl>
      <div><dt>数据块</dt><dd>{stats.chunks}</dd></div><div><dt>块/秒</dt><dd>{stats.chunksPerSecond}</dd></div>
      <div><dt>每通道样本</dt><dd>{stats.samplesPerChannel}</dd></div><div><dt>序号不连续</dt><dd>{stats.sequenceDiscontinuities}</dd></div>
      <div><dt>网关间隔告警</dt><dd>{stats.reportedGaps}</dd></div>
    </dl></article></div>
    <details className="card lab-log-summary"><summary>日志与会话信息</summary><p>最近错误：{error ?? "—"}</p><p>链路告警：序号不连续 {stats.sequenceDiscontinuities} · 网关间隔告警 {stats.reportedGaps}</p><button className="secondary" onClick={() => window.brainGameDesktop.openSessionFolder()}>会话目录</button></details>
    </section>}
    {appView === "teaching" && <article id="teaching-workspace" className={`teaching-panel teaching-panel--${teachingWorkspace} ${teachingActive ? "teaching-live" : ""}`}>
      <TeachingWorkspaceNav current={teachingWorkspace} disabled={teachingActive || teachingPreparing || roundState.active} onSelect={selectTeachingWorkspace} />

      <section id="teaching-course-workspace" className="teaching-workspace-panel teaching-course-workspace" role="tabpanel" tabIndex={-1} aria-label="课程学习工作区" hidden={teachingWorkspace !== "course"}>
        <TeachingCourseNav courses={teachingCourses} currentId={teachingCourseId} completed={completedTeachingCourses} disabled={teachingActive}
          onSelect={selectTeachingCourse} />
        <TeachingLesson onReferenceOpenChange={setTeachingReferenceOpen} course={currentTeachingCourse} onComplete={completeTeachingCourse} onSelectCourse={selectTeachingCourse}
          frequencyPreview={teachingPreviewFrequency} onFrequencyPreview={setTeachingPreviewFrequency}
          harmonicFrequency={teachingHarmonicFrequency} onHarmonicFrequencyChange={setTeachingHarmonicFrequency}
          targetCount={teachingTargetCount} onTargetPreset={applyTeachingTargetPreset}
          feedbackCase={teachingFeedbackCase} onFeedbackCaseChange={setTeachingFeedbackCase}
          onGoToDemo={goToPrincipleDemo} locked={teachingActive} />
      </section>

      <div className={`training-top ${teachingMode === "principle" ? "training-top--principle" : ""}`} hidden={teachingWorkspace !== "run"}>
        <div className="teaching-switch"><div className="teaching-segmented teaching-segmented--modes" style={{ "--segment-count": 2 } as CSSProperties}>
          <span className="teaching-segmented__indicator" aria-hidden="true" style={{ transform: `translateX(${teachingMode === "principle" ? 0 : 100}%)` }} />
          <button aria-current={teachingMode === "principle" ? "page" : undefined} onClick={() => changeTeachingMode("principle")} disabled={teachingActive || teachingPreparing || roundState.active}>原理演示</button>
          <button aria-current={teachingMode === "operation" ? "page" : undefined} onClick={() => changeTeachingMode("operation")} disabled={teachingActive || teachingPreparing || roundState.active}>操作训练</button></div></div>
        <details key={`settings-${teachingMode}`} className="teaching-settings-details" open={teachingMode === "principle" ? true : undefined}>
          <summary aria-disabled={teachingActive || teachingPreparing || roundState.active} onClick={(event) => { if (teachingActive || teachingPreparing || roundState.active) event.preventDefault(); }} title={teachingActive ? "训练期间保持布局稳定，停止后可展开参数。" : undefined}>{teachingMode === "principle" ? "演示控制" : "刺激参数"}</summary>
        <div className="teaching-settings">
          {teachingTargets.map((target, index) => <label key={target.id}>{target.label} 频率
            <input type="number" min="6" max="30" step="0.5" value={target.frequencyHz}
              onChange={(event) => updateTeachingFrequency(index, Number(event.target.value))} disabled={teachingActive || teachingPreparing || roundState.active} /> Hz</label>)}
          <label>目标数量 <select value={teachingMode === "operation" ? operationTargetCount : teachingTargetCount} onChange={(event) => { const count = Number(event.target.value); if (teachingMode === "operation") { setOperationTargetCount(count); if (count !== 2 && (singleStimulusMode === "LEFT_ONLY" || singleStimulusMode === "RIGHT_ONLY")) setSingleStimulusMode("TARGET_ONLY"); } else setTeachingTargetCount(count); }} disabled={teachingActive || teachingPreparing || roundState.active}><option value={2}>2 个</option><option value={3}>3 个</option><option value={4}>4 个</option></select></label>
          {teachingMode === "operation" && <>
            <label>单试次刺激 <select aria-label="单试次刺激条件" value={singleStimulusMode} disabled={teachingActive || teachingPreparing || roundState.active} onChange={event => setSingleStimulusMode(event.target.value as typeof singleStimulusMode)}><option value="TARGET_ONLY">目标单闪</option>{operationTargetCount === 2 && <><option value="LEFT_ONLY">左牌单闪</option><option value="RIGHT_ONLY">右牌单闪</option></>}<option value="BOTH">同时闪烁</option></select></label>
            {singleStimulusMode === "BOTH" && <label>注视目标 <select aria-label="单试次注视目标" value={Math.min(singleTarget, operationTargetCount - 1)} disabled={teachingActive || teachingPreparing || roundState.active} onChange={event => setSingleTarget(Number(event.target.value))}>{teachingTargets.map((target, index) => <option key={target.id} value={index}>{target.label}</option>)}</select></label>}
          </>}
          {teachingMode === "principle" && <label>观察目标 <select value={teachingActiveTargetIndex ?? "all"} onChange={(event) => setTeachingActiveTargetIndex(event.target.value === "all" ? null : Number(event.target.value))} disabled={teachingActive}><option value="all">全部目标</option>{teachingTargets.map((target, index) => <option key={target.id} value={index}>{target.label} · {target.frequencyHz} Hz</option>)}</select></label>}
         </div>
        </details>
        <TrainingControlBar key={`control-${teachingMode}`} mode={teachingMode} countdown={trainingCountdown} trial={teachingTrialNumber} running={teachingActive} preparing={teachingPreparing} result={teachingResult} error={error}>
          {teachingMode === "operation" && roundState.active ? <>
            <button onClick={() => roundState.paused ? roundRef.current?.resume() : roundRef.current?.pause()}>{roundState.paused ? "恢复训练" : "暂停训练"}</button>
            <button className="secondary" onClick={() => { roundRef.current?.stop(); setTeachingResult("训练已结束"); }}>结束本轮</button>
          </> : <>
          <button className={teachingActive ? "paper-stop" : "paper-primary"} disabled={teachingPreparing} onClick={teachingActive ? () => finishTeaching(teachingMode === "principle" ? "演示已暂停" : "训练已暂停") : startTeachingStimulus}>{teachingPreparing ? trainingCountdown ? `${trainingCountdown} 秒后开始` : "正在检查显示…" : teachingActive ? teachingMode === "principle" ? "停止演示" : "停止训练" : teachingMode === "principle" ? "开始原理演示" : roundState.phase === "ROUND_COMPLETE" ? "开始单试次" : teachingTrialNumber ? "下一试次" : "开始操作训练"}</button>
            {teachingMode === "operation" && <button className="secondary" onClick={startOperationRound} disabled={teachingActive || teachingPreparing || operationTargetCount !== 2} title={operationTargetCount !== 2 ? "完整轮次使用两张牌，请将目标数量设为 2 个" : "左单闪、右单闪、同时闪看左、同时闪看右"}>{roundState.phase === "ROUND_COMPLETE" ? "再来一轮" : "开始完整轮次"}</button>}
          </>}

        </TrainingControlBar>
      </div>
      <div className={`teaching-run-layout ${teachingRunIsPrinciple ? "principle-demo-layout" : teachingRunIsOperation ? "operation-focus-layout" : ""}`}>
      <section id="teaching-run-workspace" className="teaching-workspace-panel teaching-run-workspace" role="tabpanel" aria-label="演示与训练工作区" tabIndex={-1} hidden={teachingWorkspace !== "run"}>
        <div className={`stimulus-stage ${teachingRunIsOperation && roundState.phase === "ROUND_COMPLETE" ? "stimulus-stage--results" : ""}`} aria-label="训练刺激主区域">
        <StimulusTable active={teachingActive} targets={teachingTargets} activeTargetIndex={teachingMode === "operation" ? operationStimulusIndex : teachingActiveTargetIndex}
          targetSize={teachingRunIsPrinciple ? "teaching-fill" : "standard"}
          onGeometryChange={snapshot => { teachingGeometryRef.current = snapshot; }}
          referenceLabel="9♠" referenceY={TEACHING_REFERENCE_Y} showReference={false} compactCards={false} showFrequencyLabels refreshRateHz={displayRefreshRateHz ?? 60} onFirstFrame={onTeachingFirstFrame} onFrameStats={onTeachingFrameStats}
          onResizeWhileActive={() => { if (teachingActive) finishTeaching("显示环境已变化，请重新开始", "display_environment_changed"); }}
          onTimingDisruption={onTeachingTimingDisruption}
          onTimingFault={() => { if (teachingActive && teachingHasActiveEegSession) finishTeaching("刺激严重或持续丢帧，本次试次已停止", "dropped_frame"); }}
          onTargetClick={undefined} />
        {teachingRunIsOperation && roundState.phase !== "ROUND_COMPLETE" && <OperationTrainingStatus trial={teachingTrialNumber} preparing={teachingPreparing} countdown={trainingCountdown} running={teachingActive}
          target={teachingCueIndex === null ? null : teachingTargets[teachingCueIndex]?.label ?? null}
          recognizedTarget={teachingDecision?.candidateIndex == null || teachingDecision.rejected ? null : teachingTargets[teachingDecision.candidateIndex]?.label ?? null}
          result={teachingResult} error={error} round={roundState} />}
        {teachingRunIsOperation && roundState.phase === "ROUND_COMPLETE" && <OperationRoundResults round={roundState} onRestart={startOperationRound} onClose={() => { roundRef.current?.reset(); setTeachingResult("准备就绪"); }} />}
        </div>

      </section>

      <aside className={`teaching-run-side ${teachingRunIsPrinciple ? "principle-demo-side" : "teaching-run-side--observe"}`} aria-label="分析区域" hidden={!teachingRunIsPrinciple && teachingWorkspace !== "observe"}>
        {teachingRunIsPrinciple && <RealPrincipleAnalysis analysis={teachingAnalysis} labels={teachingTargets.map(target => target.label)} targetFrequencies={teachingTargets.filter((_, index) => teachingActiveTargetIndex === null || teachingActiveTargetIndex === index).map(target => target.frequencyHz)} connected={connected} acquiring={acquiring && Boolean(activeSessionId)} notice={teachingResult} />}
        <section id="teaching-observe-workspace" className="teaching-workspace-panel teaching-observe-workspace" role="tabpanel" aria-label="信号观察工作区" tabIndex={-1} hidden={teachingWorkspace !== "observe"}>
          <div className="teaching-analysis-toolbar">
            <h2 className="real-eeg-source-title">脑电信号观察</h2>
            <div className="teaching-analysis-toolbar__actions" ref={setAnalysisActionsTarget} />
          </div>
          <RealEegAnalysisPanel actionsTarget={teachingWorkspace === "observe" ? analysisActionsTarget : null} active={teachingRealAnalysisVisible && teachingHasActiveEegSession} visible={teachingRealAnalysisVisible} activeSessionId={activeSessionId} acquiring={acquiring} properties={properties} chunkTapRef={realEegTapRef} devicePanelId={devicePanelId} deviceControlsLocked={deviceControlsLocked} />
        </section>
      </aside>
      </div>
    </article>}
    {appView === "windway" && <WindwayGame onBusy={setWindwayBusy} packets={windwayPackets} requestTrigger={requestFlightTrigger} sessionId={connected && acquiring ? activeSessionId : null} leads={properties?.lead_names} rate={properties?.sample_rate_hz} />}
    {appView === "game" && trainingOpen && <PairedTraining client={clientRef.current} sessionId={activeSessionId} initialCount={gameMode==="simple"?2:4} onClose={()=>{setTrainingOpen(false);setModelRevision(v=>v+1);}}/>}
    {appView === "game" && !trainingOpen && <section className={`game-workspace ${gameRunning || gameFinished ? "game-focus" : ""} ${gameRunning ? "game-live" : ""}`} aria-label="游戏工作区">
      {!gameRunning && !gameFinished && <div className="game-console game-console--setup" aria-label="游戏控制台">
        <GameSettingsFold mode={gameMode} length={selectedGameLength} lengthDisabled={restSeconds > 0} onMode={selectGameMode} onLength={setSelectedGameLength} />
        <div className="game-setup-status"><span>{gameConsoleStatus}</span> · <label>识别 <select value={decoder} onChange={e=>setDecoder(e.target.value as Decoder)}><option>FBCCA</option><option>eTRCA</option></select></label> <button onClick={()=>setTrainingOpen(true)}>训练与验证</button></div>
        <div className="game-console__actions game-console__actions--challenge">
          <button className="secondary game-console__challenge" onClick={() => changeGamePage("challenge")} disabled={challengeBusy || Boolean(challengeSaveError) || restSeconds > 0}><svg className="paper-action-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="m7 4 10 .4-.6 6.8c-.4 5-8.3 5.2-8.8-.1L7 4Zm.4 2H3.5c-.6 4 1.2 6 4.2 6M17 6h3.5c.5 3.8-1 5.7-4 6M12 15v5m-4 1 8-.3" /></svg>两关挑战</button>
          <button className="secondary game-console__rules" onClick={openGameRules} disabled={challengeBusy || Boolean(challengeSaveError)}><svg className="paper-action-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M12 5C9 3 5 3 2.5 4l.5 15c3-1 6-1 9 1 3-2 6-2 9-1l.5-15C19 3 15 3 12 5Zm0 0v15M5 8l4 .5M5 12l4 .5m6-4 4-.5m-4 4 4-.5" /></svg>规则</button>
          {restSeconds > 0 && <small role="status">休息 {restSeconds} 秒</small>}
        </div>
      </div>}
      <article className="experiment-card table-only game-table-card">
        <div className="game-table-frame" data-game-size={gameTargetSize} data-classifier={activeGameClassifier} data-presentation={gamePresentation}>
          <StimulusTable targetAppearance={gameAppearance} stimulusFootprint={gameAppearance === "card-face" ? "card" : "seat"} targetSize={gameTargetSize} presentationVersion={gamePresentation} cardSetVersion={gameCardSet} rasterQuality={gameRasterQuality} surface="game" active={!challengeSimulation && trialStage === "stimulus"} dealing={!challengeSimulation && trialStage === "dealing"} targets={gameVisualTargets} activeTargetIndex={null}
            stimulusStartTimestamp={gameOnsetMs} stimulusEndTimestamp={gameOnsetMs === undefined ? undefined : gameOnsetMs + GAME_STIMULUS_MS} selectedTargetIndex={trialStage === "feedback" ? gameSelectedIndex : null} selectedTargetCorrect={gameSelectedIndex !== null && gameRound?.correctIndex === gameSelectedIndex} showReference referenceLabel={referenceLabel}
            referenceX={gameStimulusTemplateForMode(gameMode).referenceX} referenceY={gameStimulusTemplateForMode(gameMode).referenceY} referenceTag="参考牌" refreshRateHz={displayRefreshRateHz ?? 60}
            modulationDepth={1}
            onFrameStats={onGameFrameStats} onDealComplete={resolveDealComplete}
            onGeometryChange={snapshot => { gameGeometryRef.current = snapshot; }}
            onFirstFrame={timestamp => gameFrameStartRef.current?.(timestamp)}
            onTimingDisruption={onGameTimingDisruption} onTimingFault={() => cancelGameTrialForDisplay("刺激严重或持续丢帧，本轮已取消")}
            onResizeWhileActive={() => cancelGameTrialForDisplay()}
            onTargetClick={undefined} />
          {(gameRunning || gameFinished) && <GameTableHud bottomPrompt={gameTargetSize === "game-open-v3" || gameTargetSize === "game-open-v4"} mode={gameMode} round={gameRoundNumber} length={gameLength} score={gameScore} streak={gameStreak}
            participant={challengeRecord?.name}
            challengeResults={challengeRecord && gameFinished ? <ChallengeResults record={challengeRecord} mode={gameMode} records={challengeRecords} restSeconds={restSeconds}
              onContinue={continueChallenge} onRankings={() => changeGamePage("rankings")} onAgain={() => changeGamePage("challenge")} onHome={() => changeGamePage("free")} /> : undefined}
            status={gameConsoleStatus} countdown={gameCountdown} finished={gameFinished} correct={gameCorrect} incorrect={gameIncorrect} rejected={gameUncertain} restSeconds={restSeconds}
            feedback={trialStage === "feedback" ? trialResult : null} selectedLabel={gameSelectedIndex !== null && gameRound ? cardLabel(gameRound.candidates[gameSelectedIndex]) : null}
            onExit={exitEegGame} onReplay={openGameRules} onNextMode={recommendNextGame} />}
        </div>
      </article>
      {!gameRunning && !gameFinished && <div className="game-start-action"><button className="game-console__primary" onClick={openGameRules} disabled={restSeconds > 0 || challengeBusy || Boolean(challengeSaveError)}>开始游戏</button></div>}
      {!gameRunning && !gameFinished && challengeEntryOpen && <ChallengeEntry busy={challengeBusy} error={error} active={gamePage === "free"}
        canResume={challengeRecords.some(r => r.status !== "completed")} onRankings={() => changeGamePage("rankings", true)} onResume={() => changeGamePage("resume", true)}
        onCreate={createNewChallenge} onClose={() => setChallengeEntryOpen(false)} />}
      {!gameRunning && !gameFinished && (gamePage === "rankings" || gamePage === "resume") && <ChallengeHub canResumeRecord={canResumeGameChallenge} page={gamePage} onPage={page => changeGamePage(page, challengeEntryOpen)} records={challengeRecords} configuration={challengeConfiguration}
        current={challengeRecord} highlightId={challengeRecord?.id} busy={challengeBusy} warnings={challengeWarnings}
        onResume={resumeChallenge} onReload={() => void challengeAction(reloadChallenges)} />}
      {challengeSaveError && <div className="challenge-save-error" role="alert"><p>{challengeSaveError}。刺激已停止，未保存的结果仍保留在当前窗口。</p><button onClick={retryChallengeSave} disabled={challengeBusy}>重试保存</button></div>}
      {rulesOpen && <div className="game-modal-backdrop" role="presentation"><section className="game-modal game-rules-modal" role="dialog" aria-modal="true" aria-labelledby="game-rules-title" aria-describedby="game-rules-description" tabIndex={-1} ref={(element) => { modalRef.current = element; }}>
        <div className="game-modal__header"><h2 id="game-rules-title">{GAME_PRESENTATION[gameMode].name}</h2></div>
        <div className="game-modal__body">
          <h3>玩法</h3><p id="game-rules-description">{GAME_PRESENTATION[gameMode].rule}</p>
          <h3>识别失败</h3><p>未确定 / 拒识时，本轮计为未成功并进入下一轮，连胜归零。</p>
          <details><summary>注意事项</summary><p>如出现头痛、眩晕、恶心或视觉不适，请退出本局并休息。</p></details>
          {restSeconds > 0 && <small>休息 {restSeconds} 秒后可开始</small>}
          <div className="game-modal__actions"><button className="secondary" onClick={() => { setRulesOpen(false); setGameFinished(false); }}>返回调整</button>
            <button className="paper-primary" onClick={startFreeGame} disabled={restSeconds > 0 || challengeBusy || Boolean(challengeSaveError)}>开始本局</button></div>
        </div>
      </section></div>}
    </section>}
  </section></main>;
}

function Startup() {
  const [entered, setEntered] = useState(() => challengeSimulation || !shouldPlayIntro());
  const [mainReady, setMainReady] = useState(entered);
  return <>
    {mainReady && <div className="startup-main" inert={!entered} aria-hidden={!entered}><App /></div>}
    {!entered && <IntroFlipAnimation onReveal={() => setMainReady(true)} onComplete={() => setEntered(true)} />}
  </>;
}

createRoot(document.getElementById("root")!).render(<StrictMode><Startup /></StrictMode>);
