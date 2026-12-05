import { DEFAULT_DISPLAY_LEAD } from "../bci/signal/leads";
import { useEffect, useRef, type ReactNode } from "react";
import { PlotZoomTools, ZoomablePlot, usePlotZoom } from "./PlotZoom";
import { plotFont, drawFrequencyTicks, drawPlotAxes, drawZoomTicks, plotBackground, principlePlotBounds, formatSpectrumTick, formatZoomTick, plotReferenceFrequencies, PLOT_REFERENCE_COLOR, type PlotDomain } from "./AnalysisPlotStyle";
import { EEG_PSD_UNIT } from "../bci/units";
import type { PowerSpectrum } from "../teaching/simulatedAnalysis";
const CHART_MARGIN = { left: 82, right: 18, top: 16, bottom: 48 };
const visibleTargetFrequencies = plotReferenceFrequencies;

export function SpectrumFrequencyLegend({ frequencies }: { frequencies: number[] }) {
  const visible = visibleTargetFrequencies(frequencies);
  if (!visible.length) return null;
  return <div className="spectrum-frequency-legend" aria-label="刺激频率参考">
    <span className="spectrum-frequency-legend__label">刺激频率</span>
    {visible.map(frequency => <span key={frequency} className="spectrum-frequency-legend__item"><i aria-hidden="true" style={{borderColor:PLOT_REFERENCE_COLOR}} />{frequency} Hz</span>)}
  </div>;
}

export function setupCanvas(canvas: HTMLCanvasElement) {
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const pixelWidth = Math.max(1, Math.floor(width * ratio)), pixelHeight = Math.max(1, Math.floor(height * ratio));
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  return { context, width, height };
}

export function drawGrid(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  yMin: number,
  yMax: number,
  yTicks: number[],
  xTicks: Array<{ value: number; label: string }>,
  xMax: number,
  zoomed = false,
) {
  context.font = plotFont(context, 12);
  const principle = Boolean(context.canvas.closest(".principle-demo-analysis"));
  const tickLabel = (value: number) => zoomed
    ? formatZoomTick(value, (yMax - yMin) / 4)
    : principle ? formatSpectrumTick(value) : value.toFixed(Math.abs(value) < 1 ? 2 : 1);
  const plot = principle ? principlePlotBounds(width,height) : { left:CHART_MARGIN.left, right:width-CHART_MARGIN.right, top:CHART_MARGIN.top, bottom:height-CHART_MARGIN.bottom };
  context.fillStyle = plotBackground(context);
  context.fillRect(0, 0, width, height);
  context.font = plotFont(context, 12);
  context.textBaseline = "middle";
  context.strokeStyle = "#e0e0e0";
  context.lineWidth = 1;
  context.fillStyle = "#353535";
  yTicks.forEach((value) => {
    const y = plot.bottom - ((value - yMin) / (yMax - yMin)) * (plot.bottom - plot.top);
    context.beginPath();
    context.moveTo(plot.left, y);
    context.lineTo(plot.right, y);
    context.stroke();
    context.textAlign = "right";
    context.fillText(tickLabel(value), plot.left - 7, y);
  });
  xTicks.forEach(({ value, label }) => {
    const x = plot.left + (xMax ? value / xMax : 0) * (plot.right - plot.left);
    context.beginPath();
    context.moveTo(x, plot.top);
    context.lineTo(x, plot.bottom);
    context.stroke();
    context.textAlign = "center";
    context.fillText(label, x, plot.bottom + 14);
  });
  return { ...plot, yTickWidth: Math.max(...yTicks.map(value => context.measureText(tickLabel(value)).width)) };
}

export function clipToPlot(context: CanvasRenderingContext2D, plot: ReturnType<typeof drawGrid>) {
  context.save();
  context.beginPath();
  context.rect(plot.left, plot.top, plot.right - plot.left, plot.bottom - plot.top);
  context.clip();
}

function drawSpectrumLine(context: CanvasRenderingContext2D, spectrum: PowerSpectrum, plot: ReturnType<typeof drawGrid>, domain: PlotDomain, color: string, dashed = false) {
  const minIndex = Math.max(0, Math.floor(domain.xMin / spectrum.frequencyBinHz));
  const maxIndex = Math.min(spectrum.frequenciesHz.length - 1, Math.ceil(domain.xMax / spectrum.frequencyBinHz));
  context.strokeStyle = color;
  context.lineWidth = dashed ? 1.2 : 1.6;
  context.setLineDash(dashed ? [5, 4] : []);
  context.beginPath();
  for (let index = minIndex; index <= maxIndex; index += 1) {
    const frequency = spectrum.frequenciesHz[index];
    const value = spectrum.powerDensity[index];
    const x = plot.left + ((frequency - domain.xMin) / (domain.xMax - domain.xMin)) * (plot.right - plot.left);
    const y = plot.bottom - ((value - domain.yMin) / (domain.yMax - domain.yMin)) * (plot.bottom - plot.top);
    if (index === minIndex) context.moveTo(x, y);
    else context.lineTo(x, y);
  }
  context.stroke();
  context.setLineDash([]);
}

export function drawSpectrum(canvas: HTMLCanvasElement, observedSpectrum: PowerSpectrum | null, cleanSpectrum: PowerSpectrum | null, showIdeal: boolean, yLimit: number, targetFrequencies: number[] = [], powerUnit = "a.u.²/Hz", zoom: PlotDomain | null = null) {
  const setup = setupCanvas(canvas);
  if (!setup) return;
  const { context, width, height } = setup;
  const domain = zoom ?? { xMin: 0, xMax: 64, yMin: 0, yMax: yLimit };
  const { xMin, xMax, yMin, yMax } = domain;
  const yTicks = Array.from({ length: 5 }, (_, index) => yMin + index / 4 * (yMax - yMin));
  const plot = drawGrid(context, width, height, yMin, yMax, yTicks, [], xMax, Boolean(zoom));
  if (zoom) drawZoomTicks(context, plot, xMin, xMax, "x");
  else drawFrequencyTicks(context, plot, xMax, "x", undefined, context.canvas.closest(".principle-demo-analysis") && plot.right - plot.left < 280 ? 10 : 5);
  drawPlotAxes(context, plot, width, height, "频率 (Hz)", `功率谱密度 (${powerUnit})`, domain);
  clipToPlot(context, plot);
  if (observedSpectrum) drawSpectrumLine(context, observedSpectrum, plot, domain, "#0072bd");
  if (showIdeal && cleanSpectrum) drawSpectrumLine(context, cleanSpectrum, plot, domain, "#d95319", true);
  visibleTargetFrequencies(targetFrequencies).forEach(frequency => {
    if (frequency < xMin || frequency > xMax) return;
    const x = plot.left + (frequency - xMin) / (xMax - xMin) * (plot.right - plot.left);
    context.strokeStyle = context.canvas.closest(".principle-demo-analysis") ? PLOT_REFERENCE_COLOR : "#C83E2D"; context.lineWidth = 1; context.setLineDash([3, 3]);
    context.beginPath(); context.moveTo(x, plot.top); context.lineTo(x, plot.bottom); context.stroke();
    context.setLineDash([]);
  });

  context.restore();
}


/** Shared PSD renderer; its only input is a computed spectrum, never generated samples. */
export function SpectrumFigure({ spectrum, sourceKey, channelLabel = DEFAULT_DISPLAY_LEAD, headerActions, emptyMessage, targetFrequencies = [], title = "真实 EEG 功率谱密度（PSD）" }: {
  title?: string; spectrum: PowerSpectrum | null; sourceKey: string; channelLabel?: string;
  headerActions?: ReactNode; emptyMessage?: string; targetFrequencies?: number[];
}) {
  const zoom = usePlotZoom(`${sourceKey}/${Boolean(spectrum)}`);
  const canvas = useRef<HTMLCanvasElement>(null), latest = useRef({ spectrum, targetFrequencies, range: zoom.range });
  latest.current = { spectrum, targetFrequencies, range: zoom.range };
  const frequencyKey = targetFrequencies.join(",");
  useEffect(() => {
    let frame: number | null = null;
    const draw = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (!canvas.current || document.hidden) return;
        const { spectrum: data, targetFrequencies: frequencies, range } = latest.current;
        let peak = 0;
        if (data) for (let i = 0; i < data.powerDensity.length && data.frequenciesHz[i] <= 64; i++) peak = Math.max(peak, data.powerDensity[i]);
        drawSpectrum(canvas.current, data, null, false, peak > 0 ? peak * 1.15 : 1, frequencies, EEG_PSD_UNIT, range);
      });
    };
    const observer = new ResizeObserver(draw); if (canvas.current) observer.observe(canvas.current);
    canvas.current?.addEventListener("spectrum-change", draw); draw();
    return () => { observer.disconnect(); canvas.current?.removeEventListener("spectrum-change", draw); if (frame !== null) cancelAnimationFrame(frame); };
  }, []);
  useEffect(() => { canvas.current?.dispatchEvent(new Event("spectrum-change")); }, [spectrum, frequencyKey, zoom.range]);
  return <article className="sim-analysis-chart-card">
    <div className="principle-psd-heading"><h4>{title} · {channelLabel}</h4>
      <div className="principle-plot-actions">
        {headerActions}<PlotZoomTools range={zoom.range} onReset={() => zoom.setRange(null)} label={title} />
      </div>
    </div>
    <SpectrumFrequencyLegend frequencies={targetFrequencies} />
    <ZoomablePlot canvas={canvas} label={`真实 EEG ${channelLabel} 功率谱密度`} onZoom={zoom.setRange} />
    {!spectrum && emptyMessage && <small role="status">{emptyMessage}</small>}
  </article>;
}
