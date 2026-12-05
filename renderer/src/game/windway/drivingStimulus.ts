import { targetHz } from "./flight";
import { drivingCycle } from "./drivingWaveform";

/** Only start, stop and geometry cross this boundary. Each target has a dedicated surface. */
export function startDrivingStimulus(targets: readonly HTMLElement[], onOnset: (ms: number) => void,
  onError: (reason: string) => void) {
  const api = window.brainGameDesktop;
  const id = crypto.randomUUID();
  let stopped = false;
  const bounds = () => targets.map(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  });
  const update = () => api.moveDrivingStimuli(id, bounds());
  const unsubscribe = api.onDrivingStimulusError((failed, reason) => {
    if (!stopped && failed === id) onError(reason);
  });
  void api.startDrivingStimuli(id, bounds(), [...targetHz], drivingCycle).then(({ firstFrame }) => {
    if (!stopped) onOnset(firstFrame - performance.timeOrigin);
  }).catch(() => { if (!stopped) onError("独立刺激视图启动失败"); });
  const observer = new ResizeObserver(update);
  targets.forEach(el => observer.observe(el));
  window.addEventListener("resize", update);
  return () => {
    stopped = true;
    observer.disconnect();
    window.removeEventListener("resize", update);
    unsubscribe();
    api.stopDrivingStimuli(id);
  };
}
