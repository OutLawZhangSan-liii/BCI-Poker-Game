import { modulationLevel } from "../../bci/stimulus/modulation";
import { stimulusLuminanceAt } from "../../bci/stimulus/phase";

export const drivingCycle = Array.from({ length: 65 }, (_, i) => {
  const offset = i / 64;
  return modulationLevel(stimulusLuminanceAt(offset * 1000, 0, 1, 0, .5, .45));
});
