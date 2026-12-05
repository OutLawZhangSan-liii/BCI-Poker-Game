import { useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import type { PlotBounds, PlotDomain } from "./AnalysisPlotStyle";

interface Point { x: number; y: number }
interface Drag {
  pointer: number;
  start: Point;
  bounds: PlotBounds;
  domain: PlotDomain;
}

export function usePlotZoom(source: string) {
  const [selection, setSelection] = useState<{ source: string; range: PlotDomain } | null>(null);
  useEffect(() => { setSelection(null); }, [source]);
  const range = selection?.source === source ? selection.range : null;
  const setRange = (range: PlotDomain | null) => setSelection(range && { source, range });
  return { range, setRange };
}

export function PlotZoomTools({ range, onReset, label }: { range: PlotDomain | null; onReset: () => void; label: string }) {
  return range
    ? <button type="button" className="plot-zoom-reset" onClick={onReset} aria-label={`重置${label}缩放`}>重置</button>
    : <span className="plot-zoom-hint">拖拽放大</span>;
}

function canvasPoint(event: PointerEvent<HTMLCanvasElement>) {
  const canvas = event.currentTarget, rect = canvas.getBoundingClientRect();
  return { x: (event.clientX - rect.left) * canvas.clientWidth / rect.width,
    y: (event.clientY - rect.top) * canvas.clientHeight / rect.height };
}

function selectionBox(start: Point, point: Point, bounds: PlotBounds) {
  const x = Math.max(bounds.left, Math.min(bounds.right, point.x));
  const y = Math.max(bounds.top, Math.min(bounds.bottom, point.y));
  return { left: Math.min(start.x, x), top: Math.min(start.y, y),
    width: Math.abs(start.x - x), height: Math.abs(start.y - y) };
}

export function ZoomablePlot({ canvas, label, onZoom }: {
  canvas: RefObject<HTMLCanvasElement | null>;
  label: string;
  onZoom: (range: PlotDomain) => void;
}) {
  const drag = useRef<Drag | null>(null);
  const [box, setBox] = useState<ReturnType<typeof selectionBox> | null>(null);
  const clear = () => { drag.current = null; setBox(null); };
  return <div className="zoomable-plot">
    <canvas ref={canvas} className="sim-analysis-chart" aria-label={label}
      onPointerDown={event => {
        const node = event.currentTarget;
        if (!event.isPrimary || event.button !== 0 || !node.dataset.plotBounds || !node.dataset.plotDomain) return;
        const bounds: PlotBounds = JSON.parse(node.dataset.plotBounds);
        const domain: PlotDomain = JSON.parse(node.dataset.plotDomain);
        const start = canvasPoint(event);
        if (domain.xMax <= domain.xMin || domain.yMax <= domain.yMin ||
          start.x < bounds.left || start.x > bounds.right || start.y < bounds.top || start.y > bounds.bottom) return;
        node.setPointerCapture(event.pointerId);
        drag.current = { pointer: event.pointerId, start, bounds, domain };
        setBox(selectionBox(start, start, bounds));
      }}
      onPointerMove={event => {
        const current = drag.current;
        if (current?.pointer === event.pointerId) setBox(selectionBox(current.start, canvasPoint(event), current.bounds));
      }}
      onPointerUp={event => {
        const current = drag.current;
        if (current?.pointer !== event.pointerId) return;
        clear();
        const { bounds, domain } = current;
        const box = selectionBox(current.start, canvasPoint(event), bounds);
        if (box.width < 8 || box.height < 8) return;
        const xPerPixel = (domain.xMax - domain.xMin) / (bounds.right - bounds.left);
        const yPerPixel = (domain.yMax - domain.yMin) / (bounds.bottom - bounds.top);
        const xMin = domain.xMin + (box.left - bounds.left) * xPerPixel;
        const xMax = domain.xMin + (box.left + box.width - bounds.left) * xPerPixel;
        const yMin = domain.yMin + (bounds.bottom - box.top - box.height) * yPerPixel;
        const yMax = domain.yMin + (bounds.bottom - box.top) * yPerPixel;
        if (xMin < xMax && yMin < yMax) onZoom({ xMin, xMax, yMin, yMax });
      }}
      onPointerCancel={clear} onLostPointerCapture={clear} />
    {box && <div className="zoomable-plot__selection" style={box} aria-hidden="true" />}
  </div>;
}
