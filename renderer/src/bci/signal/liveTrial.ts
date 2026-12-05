import type { GatewayClient } from "../gatewayClient";
import { computePowerSpectrumWithConfig } from "../../teaching/simulatedAnalysis";
import type { BciDecision, RealTrialAnalysis } from "./types";

export const LIVE_PROTOCOL = "live-fbcca-zero-phase-v1";

export type LiveWindow = Pick<BciDecision, "candidateIndex" | "rejected" | "confidence" | "margin" |
  "scores" | "reason" | "windowStartSample" | "windowEndSample"> & {
    matches: NonNullable<BciDecision["matches"]>; sampleRateHz: number;
    availableEndSample: number; more: boolean; ageMs: number; broad?: number[][];
  };

/** Read only newly completed windows. Ignore replies after pause, restart or unmount. */
export function watchLiveWindows(client: GatewayClient, sessionId: string, trialId: string,
  onWindow: (result: LiveWindow) => void, onError: (message: string) => void,
  hasInitialWindow: () => boolean = () => true) {
  let closed = false;
  let timer: number;
  async function poll() {
    if (!hasInitialWindow()) {
      timer = window.setTimeout(poll, 90);
      return;
    }
    const sent = performance.now();
    try {
      const { data } = await client.command<LiveWindow | { windowEndSample?: undefined; more?: false } | null>("live_window", { sessionId, trialId });
      if (closed) return;
      if (data && typeof data.windowEndSample === "number") {
        onWindow({ ...data, ageMs: data.ageMs + performance.now() - sent });
      }
      if (!closed) timer = window.setTimeout(poll, data?.more ? 0 : 90);
    } catch (cause) {
      if (!closed) onError((cause as Error).message);
    }
  }
  void poll();
  return () => { closed = true; window.clearTimeout(timer); };
}

export function principleAnalysis(w: LiveWindow, sessionId: string, trialId: string): RealTrialAnalysis {
  const count = w.windowEndSample - w.windowStartSample;
  const fft = 2 ** Math.ceil(Math.log2(count));
  const spectra = w.broad!.map(channel => computePowerSpectrumWithConfig(channel, w.sampleRateHz, fft)!);
  const mean = { ...spectra[0], mean: spectra.reduce((v, s) => v + s.mean, 0) / spectra.length,
    powerDensity: spectra[0].powerDensity.map((_, i) => spectra.reduce((v, s) => v + s.powerDensity[i], 0) / spectra.length) };
  const channelSpectra = { P3: spectra[0], P4: spectra[1], Oz: spectra[2], Pz: spectra[3], mean };
  return { sessionId, trialId, windowStartSample: w.windowStartSample, windowEndSample: w.windowEndSample,
    sampleRateHz: w.sampleRateHz, matches: w.matches, candidateIndex: w.candidateIndex, rejected: w.rejected,
    reason: w.reason, psdBandpass: { lowHz: 6, highHz: 32 }, spectrum: channelSpectra.Oz, channelSpectra };
}
