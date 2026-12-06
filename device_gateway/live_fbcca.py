"""TRIG-aligned rolling FBCCA for flight, principle demonstrations and training."""
import math
import threading
import time
from collections import deque

import numpy as np

from .analysis_leads import analysis_channel_indices
from .paired_filters import zero_phase_cascades, zero_phase_window
from .paired_protocol import game_choice, sample
from .ssvep_scores import cca_scores

VERSION = "live-fbcca-zero-phase-v1"
WINDOW_SECONDS = {"flight": (1, 2), "principle": (2,), "operation": (4,)}


class LiveFbcca:
    def __init__(self, properties):
        self.indices = analysis_channel_indices(properties.lead_names)
        self.fs = properties.sample_rate_hz
        self.filters = zero_phase_cascades(self.fs)
        self.margin = sample(.2, self.fs)
        self.parts = deque()
        self.lock = threading.Lock()
        self.end = 0
        self.generation = 0
        self.arrival = 0
        self.trial = None

    def observe(self, chunk):
        first = chunk.first_sample_index
        values = np.asarray([chunk.block.channels[i] for i in self.indices], dtype=float).T
        finite = np.isfinite(values).all()
        with self.lock:
            if chunk.transport_gap_suspected or first != self.end or not finite:
                self.parts.clear()
                self.generation += 1
            self.end = first + len(values)
            self.arrival = chunk.received_monotonic_ns
            if finite:
                self.parts.append((first, values))
                while self.parts and self.parts[0][0] + len(self.parts[0][1]) <= self.end - 12*self.fs:
                    self.parts.popleft()

    def start(self, trial, onset, mode, frequencies):
        if mode not in WINDOW_SECONDS:
            raise ValueError("未知实时识别模式")
        if not 2 <= len(frequencies) <= 4 or len(set(frequencies)) != len(frequencies) or not all(
                np.isfinite(f) and 6 <= f <= 30 for f in frequencies):
            raise ValueError("目标频率无效")
        if mode == "flight" and list(frequencies) not in ([12, 15], [12, 15, 13]):
            raise ValueError("驾驶目标须为左 12 Hz、右 15 Hz，可追加中央 13 Hz")
        self.trial, self.onset, self.mode = trial, onset, mode
        self.frequencies = list(frequencies)
        self.index = 0
        self.window_lengths = WINDOW_SECONDS[mode]
        self.previous_choices = {}
        with self.lock:
            self.trial_generation = self.generation
        self.finished = False

    def invalidate(self, trial):
        if trial != self.trial or self.mode != "principle":
            raise ValueError("试次已经结束")
        # Start a fresh raw segment after any in-flight packet at display disruption.
        with self.lock:
            first_clean = self.end + sample(.5, self.fs)
        self.index = max(self.index, math.ceil((first_clean - self.onset + self.margin) * 4 / self.fs))

    def classify(self, parts, available, seconds):
        n = seconds * self.fs
        start = available - self.onset - self.margin - n
        left = self.onset + start - 2*self.margin
        if not parts or left < parts[0][0]:
            raise ValueError("试次缺少真实的前置 EEG 数据，请重新开始")
        raw = np.concatenate([v[max(0,left-i):min(len(v),available-i)]
                              for i,v in parts if i<available and i+len(v)>left])
        if len(raw) != available-left:
            raise ValueError("识别窗不完整")
        banks = zero_phase_window(raw, self.filters, 2*self.margin, n)
        base, upper = [np.array(cca_scores(b, self.fs, self.frequencies, harmonics=2)) for b in banks]
        scores = base + 2**-1.25 * upper
        ranked = np.sort(scores)[::-1]
        confidence = float(ranked[0] / scores.sum()) if scores.sum() else 0.
        margin = float((ranked[0]-ranked[1])/ranked[0]) if ranked[0] else 0.
        choice = game_choice(scores)
        if self.mode == "flight":
            threshold = .70 if seconds == 1 else .55
            if confidence < threshold:
                choice = None
            previous = self.previous_choices.get(seconds)
            self.previous_choices[seconds] = choice
            if choice != previous:
                choice = None
        result = dict(windowStartSample=start, windowEndSample=start+n, sampleRateHz=self.fs,
                      availableEndSample=start+n+self.margin, candidateIndex=choice, rejected=choice is None,
                      confidence=confidence, margin=margin, scores=scores.tolist(),
                      matches=[dict(frequencyHz=f, score=float(s), correlation=float(np.sqrt(max(0, r))))
                               for f, s, r in zip(self.frequencies, scores, base)])
        if self.mode == "flight":
            result["windowSeconds"] = seconds
        if choice is None:
            result["reason"] = "insufficient_evidence"
        return result, banks[0]

    def poll(self, trial):
        if trial != self.trial:
            raise ValueError("试次已变更，请重新开始")
        if self.finished:
            return {}
        with self.lock:
            if self.generation != self.trial_generation:
                raise ValueError("试次脑电数据中断，请重新开始")
            end, arrival, parts = self.end, self.arrival, list(self.parts)
        first_end = self.onset + 2*self.margin + self.window_lengths[0]*self.fs
        if end < first_end:
            return {}
        # Each hop is rounded from the absolute sample clock (no accumulated rounding drift).
        last = (4*(end-first_end)+2)//self.fs
        while first_end + sample(last/4, self.fs) > end:
            last -= 1
        if self.mode == "operation":
            last = 0
        if last < self.index:
            return {}
        if self.mode == "flight":
            # At most the newest two votes are needed for consecutive confirmation.
            if self.index < last-1:
                self.previous_choices.clear()
            self.index = max(self.index, last-1)
        # Return every principle window in order, even when a device packet spans multiple hops.
        newest = last
        if self.mode == "principle":
            last = self.index
        while self.index <= last:
            available = first_end + sample(self.index/4, self.fs)
            # Evaluate every available length so each keeps independent confirmation history.
            candidates = [self.classify(parts, available, seconds) for seconds in self.window_lengths
                          if available >= self.onset + 2*self.margin + seconds*self.fs]
            result, broad = next((entry for entry in candidates if not entry[0]["rejected"]), candidates[-1])
            self.index += 1
        result["ageMs"] = max(0., (time.monotonic_ns()-arrival)/1e6) + (end-available)*1000/self.fs
        result["more"] = self.mode == "principle" and self.index <= newest
        if self.mode == "principle":
            result["broad"] = broad.T.tolist()
        self.finished = self.mode == "operation"
        return result
