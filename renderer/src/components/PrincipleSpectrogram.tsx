import { useEffect, useRef } from "react";
import { SpectrumFrequencyLegend } from "./SpectrumFigure";
import { PlotZoomTools, ZoomablePlot, usePlotZoom } from "./PlotZoom";
import { RealSpectrogram } from "./RealSpectrogram";
import { trialSpectrogramFrame } from "../teaching/trialSpectrogram";
import type { RealTrialAnalysis, PsdDisplayChannel } from "../bci/signal/types";

/** Bounded PSD-window history; no new EEG tap, FFT or classifier work. */
export function PrincipleSpectrogram({ analysis, channel, targetFrequencies = [] }: { analysis: RealTrialAnalysis | null; channel: PsdDisplayChannel; targetFrequencies?: number[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const history = useRef<RealSpectrogram | null>(null);
  const input = trialSpectrogramFrame(analysis, channel);
  const zoom = usePlotZoom(`${input.key}/${Boolean(input.spectrum)}`);
  const latest = useRef({ input, channel, targetFrequencies, range: zoom.range });
  latest.current = { input, channel, targetFrequencies, range: zoom.range };
  useEffect(() => {
    history.current = new RealSpectrogram();
    let pending: number | null = null;
    const draw = () => {
      if (pending !== null) return;
      pending = requestAnimationFrame(() => {
        pending = null;
        if (!canvas.current || document.hidden || !canvas.current.clientWidth) return;
        const { input, targetFrequencies, range } = latest.current;
        history.current!.update(input.snapshot, input.spectrum, input.key);
        history.current!.draw(canvas.current, "", targetFrequencies, range);
        canvas.current.dataset.windowStart = String(input.snapshot.windowStartSample ?? "");
        canvas.current.dataset.windowEnd = String(input.snapshot.windowEndSampleExclusive ?? "");
        canvas.current.dataset.channel = latest.current.channel;
      });
    };
    const node = canvas.current;
    const observer = new ResizeObserver(draw); if (node) observer.observe(node);
    node?.addEventListener("spectrum-change", draw); draw();
    return () => { observer.disconnect(); node?.removeEventListener("spectrum-change", draw); if (pending !== null) cancelAnimationFrame(pending); history.current = null; };
  }, []);
  useEffect(() => { canvas.current?.dispatchEvent(new Event("spectrum-change")); }, [analysis, channel, targetFrequencies.join(","), zoom.range]);
  const label = channel === "mean" ? "四通道平均" : channel;
  return <article className="sim-analysis-chart-card principle-spectrogram">
    <div className="principle-psd-heading"><h4>时频图 · {label}</h4>
      <div className="principle-plot-actions">
        <small title="由上方同一通道的PSD窗口组成；横轴为窗口中心时刻，颜色为10log10(PSD / 1 μV²/Hz)。">dB re 1 μV²/Hz</small>
        <PlotZoomTools range={zoom.range} onReset={() => zoom.setRange(null)} label="时频图" />
      </div>
    </div>
    <SpectrumFrequencyLegend frequencies={targetFrequencies} />
    <ZoomablePlot canvas={canvas} label={`真实 EEG ${label} 时频图`} onZoom={zoom.setRange} />
  </article>;
}
