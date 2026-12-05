import { arrowClips } from "./drivingArrow";
import { drivingCycle } from "./drivingWaveform";
import { targetHz } from "./flight";

const shape = document.getElementById("shape")!;
shape.style.clipPath = arrowClips[location.hash === "#right" ? 1 : 0];
shape.style.visibility = "visible";

const cycle = drivingCycle.map((level, i) => ({ offset: i / (drivingCycle.length - 1), opacity: level / 255 }));

// Each arrow has its own renderer. The timestamps passed between documents
// use a common epoch; the animation itself stays on the monotonic timeline.
Object.assign(window, {
  startTarget(index: 0 | 1, epoch: number) {
    const start = epoch - performance.timeOrigin;
    const animation = document.getElementById("light")!.animate(cycle, {
      duration: 1000 / targetHz[index], iterations: Infinity,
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
