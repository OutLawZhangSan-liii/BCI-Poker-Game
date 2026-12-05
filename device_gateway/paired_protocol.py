"""TRIG-aligned paired recognition. All windows are half-open in device samples."""
import json
import os
import threading
import time
import uuid
from collections import deque

import numpy as np
from .analysis_leads import ANALYSIS_LEADS, analysis_channel_indices
from .paired_filters import zero_phase_cascades, zero_phase_window
from .ssvep_scores import cca_scores

VERSION = "card-trig-zero-phase-v2"
MULTI_VERSION = "card-trig-multiwindow-v3"
WINDOW_SECONDS = (1., 1.25, 1.5, 1.75, 2.)
MAIN_SCORE_KEY = "main_zero_phase"
FREQUENCIES = {2: [12, 15], 4: [8, 10, 12, 15]}


def sample(seconds, fs):
    return int(np.floor(seconds * fs + .5))


def scores(banks, fs, count):
    first, second = [np.array(cca_scores(b, fs, FREQUENCIES[count], harmonics=2)) for b in banks]
    return {"FBCCA": (first + 2**-1.25 * second).tolist()}


def game_choice(values):
    positive = np.maximum(values, 0)
    first, second = np.sort(positive)[-2:][::-1]
    if not np.isfinite(positive).all() or first <= 0:
        return None
    if first / positive.sum() < .25 or (first - second) / first < .08:
        return None
    return int(np.argmax(positive))


def early_target(values):
    """FBCCA scores are weighted squared correlations, not probabilities."""
    values = np.asarray(values)
    if not np.isfinite(values).all() or np.any(values < 0):
        return None
    first, second = np.sort(values)[-2:][::-1]
    share = .65 if len(values) == 2 else .42
    if first < .60 or first < share * values.sum() or first - second < .30 * first:
        return None
    return int(np.argmax(values))


def confirmed_target(previous, current, final):
    if final:
        return game_choice(current)
    if previous is None:
        return None
    choice = early_target(current)
    return choice if choice == early_target(previous) else None


class PairedSession:
    def __init__(self, writer, properties):
        self.writer = writer
        self.fs = properties.sample_rate_hz
        self.indices = analysis_channel_indices(properties.lead_names)
        self.filters = zero_phase_cascades(self.fs)
        self.parts = deque()
        self.condition = threading.Condition()
        self.pending = {}
        self.dir = writer.directory / "paired"
        self.dir.mkdir(exist_ok=True)

    def observe(self, chunk):
        start = chunk.first_sample_index
        raw = np.asarray([chunk.block.channels[i] for i in self.indices], dtype=float).T
        with self.condition:
            if chunk.transport_gap_suspected or (self.parts and self.parts[-1][0]+len(self.parts[-1][1]) != start):
                self.parts.clear()
            if np.isfinite(raw).all():
                self.parts.append((start, raw))
                while len(self.parts)>1 and self.parts[0][0]+len(self.parts[0][1]) < start-10*self.fs:
                    self.parts.popleft()
            else:
                self.parts.clear()
            self.condition.notify_all()

    def read_window(self, start, end):
        with self.condition:
            def available():
                return self.parts and self.parts[-1][0]+len(self.parts[-1][1]) >= end
            if not self.condition.wait_for(available, timeout=3.8) or self.parts[0][0] > start:
                raise ValueError("含左右留边的 EEG 片段不完整，请重做本轮")
            raw = np.concatenate([x[max(0,start-i):min(len(x),end-i)] for i,x in self.parts if i<end and i+len(x)>start])
        if len(raw) != end-start:
            raise ValueError("试次采样不连续")
        return raw

    def capture(self, trial, onset, count, cue, role, appearance, protocol=VERSION):
        margin = sample(.2, self.fs)
        start = onset - margin
        window_start = onset + margin
        looks = []
        previous = None
        for seconds in WINDOW_SECONDS if protocol == MULTI_VERSION else (2.,):
            window_end = window_start + sample(seconds, self.fs)
            end = window_end + margin
            raw = self.read_window(start, end)
            banks = zero_phase_window(raw, self.filters, window_start - start, window_end - window_start)
            online = scores(banks, self.fs, count)
            values = online["FBCCA"]
            if protocol == VERSION:
                choice = game_choice(values)
                break
            choice = confirmed_target(previous, values, final=seconds == WINDOW_SECONDS[-1])
            looks.append(dict(endSample=window_end, availableEnd=end, scores=values))
            if choice is not None:
                break
            previous = values
        record = dict(protocol=protocol, appearance=appearance, trialId=trial, trigger=onset,
                      rawStart=start, rawEnd=end, windows={"main": [window_start, window_end]},
                      sampleRate=self.fs, leads=ANALYSIS_LEADS, frequencies=FREQUENCIES[count],
                      phaseRad=np.pi/2, decisionMonotonicNs=time.monotonic_ns(), label=cue, role=role,
                      scores={MAIN_SCORE_KEY: online}, onlineScores=online,
                      gameChoices={"FBCCA": choice})
        if protocol == MULTI_VERSION:
            record.update(looks=looks, windowEndMs=(window_end-onset)*1000/self.fs)
        self.pending.clear()  # Discard a previously cancelled capture.
        self.pending[trial] = (record, {"raw": raw, MAIN_SCORE_KEY: banks[0]})
        return online

    def commit(self, trial):
        record, archive = self.pending[trial]
        path = self.dir / (trial + ".npz")
        if path.exists():
            raise ValueError("重复试次")
        with path.with_suffix(".tmp").open("wb") as f:
            np.savez_compressed(f,meta=json.dumps(record),**archive)
        os.replace(path.with_suffix(".tmp"),path)
        self.writer.write_decision(dict(record, committed=True))
        del self.pending[trial]


def handle(controller, command, message):
    writer = controller._session_writer
    if not writer or message.get("sessionId") != writer.session_id or controller._reader_stop.is_set():
        raise ValueError("请先开始 EEG 采集")
    if controller.card_trigger is None:
        raise ValueError("设备没有唯一的 TRIG 通道")
    if controller.paired is None:
        controller.paired = PairedSession(writer,controller.properties)
    session=controller.paired
    count=message.get("count")
    if count not in FREQUENCIES:
        raise ValueError("仅支持简单 2 目标和进阶 4 目标")
    appearance=message.get("appearance","card-face")
    if appearance not in ("card-face","card","solid"):
        raise ValueError("未知刺激形式")
    if message.get("modelId"):
        raise ValueError("当前牌桌仅支持 FBCCA")
    if command == "paired_prepare":
        protocol = message.get("pairedProtocol", VERSION)
        if protocol not in (MULTI_VERSION, VERSION):
            raise ValueError("不支持的牌桌协议")
        return {"protocol": protocol}
    trial=str(uuid.UUID(message["trialId"]))
    if command=="paired_commit":
        session.commit(trial)
        return {}
    if command!="paired_capture":
        raise ValueError("未知识别命令")
    cue=message["label"]
    role=message["role"]
    if role not in ("test", "game") or type(cue) is not int or not 0 <= cue < count:
        raise ValueError("无效试次标签")
    if not controller.paired_onset or controller.paired_onset[0]!=trial:
        raise ValueError("缺少本轮硬件 TRIG")
    _, onset, protocol = controller.paired_onset
    controller.paired_onset=None
    values = session.capture(trial, onset, count, cue, role, appearance, protocol)
    record, _ = session.pending[trial]
    return {"scores": values, "choices": record["gameChoices"],
            **({"windowEndMs": record["windowEndMs"]} if protocol == MULTI_VERSION else {})}
