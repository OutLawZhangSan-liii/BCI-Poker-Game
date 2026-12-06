import { targetClips } from "./drivingArrow";
import { drivingCycle } from "./drivingWaveform";

const shape = document.getElementById("shape")!;
shape.style.clipPath = targetClips[location.hash === "#center" ? 2 : location.hash === "#right" ? 1 : 0];
shape.style.visibility = "visible";

const cycle = drivingCycle.map((level, i) => ({ offset: i / (drivingCycle.length - 1), opacity: level / 255 }));

// Each target has its own renderer. The timestamps passed between documents
// use a common epoch; the animation itself stays on the monotonic timeline.
Object.assign(window, {
  startTarget(frequencyHz: number, epoch: number) {
    const start = epoch - performance.timeOrigin;
    const animation = document.getElementById("light")!.animate(cycle, {
      duration: 1000 / frequencyHz, iterations: Infinity,
    });
    animation.startTime = start;
    return new Promise<number>(resolve => {
      const first = (ms: number) => {
        if (ms >= start) resolve(performance.timeOrigin + ms);
        else requestAnimationFrame(first);
      };
      requestAnimationFrame(first);
    });
  },
});
