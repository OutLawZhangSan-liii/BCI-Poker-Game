"""TRIG-aligned paired recognition. All windows are half-open in device samples."""
import json
import os
import threading
import time
import uuid
from collections import deque

import numpy as np
from scipy import signal
from .analysis_leads import ANALYSIS_LEADS, analysis_channel_indices
from .paired_filters import design
from .session_writer import atomic_write_json
from .ssvep_scores import cca_scores, train_trca, trca_scores

VERSION = "paired-trig-6-32-v1"
FREQUENCIES = {2: [12, 15], 4: [8, 10, 12, 15]}
OFFSETS = {"main": .2, "control": .14}


def sample(seconds, fs):
    return int(np.floor(seconds * fs + .5))


def filtered(raw, filters):
    notch, broad, harmonic = filters
    clean = signal.sosfilt(notch, raw - raw[0], axis=0)
    return [signal.sosfilt(band, clean, axis=0) for band in (broad, harmonic)]


def epochs(raw, fs, filters):
    # raw begins exactly 0.2 s before TRIG. Warm up before stimulation.
    trigger = sample(.2, fs)
    continuous = filtered(raw, filters)
    for name, offset in OFFSETS.items():
        start = trigger + sample(offset, fs)
        end = start + sample(2, fs)
        margin = sample(.2, fs)
        segment = raw[start-margin:end+margin]
        for method, banks in (("filter_first", [b[start:end] for b in continuous]),
                              ("cut_first", [b[margin:margin+end-start] for b in filtered(segment, filters)])):
            yield name + "_" + method, banks


def scores(banks, fs, count, model=None):
    if np.any(np.ptp(banks[0], axis=0) < 1e-6):
        raise ValueError("有效窗中存在平直导联")
    first, second = [np.array(cca_scores(b, fs, FREQUENCIES[count], harmonics=2)) for b in banks]
    output = {"FBCCA": (first + 2**-1.25 * second).tolist()}
    if model is not None:
        output["eTRCA"] = trca_scores(banks[0], model, ensemble=True)
    return output


def game_choice(values):
    positive = np.maximum(values, 0)
    first, second = np.sort(positive)[-2:][::-1]
    if not np.isfinite(positive).all() or first <= 0:
        return None
    if first / positive.sum() < .25 or (first - second) / first < .08:
        return None
    return int(np.argmax(positive))


class PairedSession:
    def __init__(self, writer, properties):
        self.writer = writer
        self.fs = properties.sample_rate_hz
        self.indices = analysis_channel_indices(properties.lead_names)
        self.filters = design(self.fs)
        self.parts = deque()
        self.condition = threading.Condition()
        self.pending = {}
        self.models = {}
        self.training = {}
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
                raise ValueError("TRIG 前预热或识别窗样本不完整，请重做本轮")
            raw = np.concatenate([x[max(0,start-i):min(len(x),end-i)] for i,x in self.parts if i<end and i+len(x)>start])
        if len(raw) != end-start:
            raise ValueError("试次采样不连续")
        return raw

    def capture(self, trial, onset, count, cue, role, training_id, model_id, appearance):
        margin = sample(.2, self.fs)
        start = onset - margin
        stop = onset + margin + sample(2, self.fs)
        raw = self.read_window(start, stop)
        models = self.load_model(model_id, count, appearance) if model_id else {}
        banks = [b[2*margin:] for b in filtered(raw, self.filters)]
        online = scores(banks, self.fs, count, models.get("main_filter_first"))
        self.pending.clear()  # A cancelled, uncommitted capture is never training evidence.
        self.pending[trial] = (onset, count, cue, role, training_id, model_id, appearance, online, time.monotonic_ns())
        return online

    def commit(self, trial):
        onset,count,cue,role,training_id,model_id,appearance,online,decided_ns = self.pending[trial]
        margin = sample(.2,self.fs)
        start = onset-margin
        end = onset+2*margin+sample(2,self.fs)
        raw = self.read_window(start,end)
        path = self.dir / (trial + ".npz")
        if path.exists():
            raise ValueError("重复试次")
        models = self.load_model(model_id, count, appearance) if model_id else {}
        if role == "training" and model_id:
            raise ValueError("训练试次不能同时作测试")
        results, archive = {}, {"raw":raw}
        for key, banks in epochs(raw,self.fs,self.filters):
            results[key] = scores(banks,self.fs,count,models.get(key))
            archive[key] = banks[0]
        record = dict(protocol=VERSION, appearance=appearance, trialId=trial, trigger=onset, rawStart=start, rawEnd=end,
                      sampleRate=self.fs, leads=ANALYSIS_LEADS, frequencies=FREQUENCIES[count],
                      phaseRad=np.pi/2, decisionMonotonicNs=decided_ns, onlineScores=online, label=cue, role=role, trainingId=training_id, modelId=model_id,
                      windows={k:[onset+sample(v,self.fs),onset+sample(v,self.fs)+sample(2,self.fs)] for k,v in OFFSETS.items()},
                      scores=results, gameChoices={name:game_choice(values) for name,values in online.items()})
        with path.with_suffix(".tmp").open("wb") as f:
            np.savez_compressed(f,meta=json.dumps(record),**archive)
        os.replace(path.with_suffix(".tmp"),path)
        self.writer.write_decision(dict(record, committed=True))
        if role == "training":
            self.training.setdefault(training_id,[]).append(trial)
        del self.pending[trial]

    def fit(self, training_id, count, appearance):
        ids = self.training.get(training_id, [])
        data, labels = {}, []
        for trial in ids:
            with np.load(self.dir/(trial+".npz"),allow_pickle=False) as f:
                meta=json.loads(str(f["meta"]))
                if meta["frequencies"] != FREQUENCIES[count] or meta["appearance"] != appearance:
                    raise ValueError("训练目标配置不一致")
                labels.append(meta["label"])
                for key in meta["scores"]:
                    data.setdefault(key,[]).append(f[key])
        if any(labels.count(i) != 60//count for i in range(count)):
            raise ValueError("训练需完成 60 个均衡试次")
        models={k:train_trca(x,labels,count) for k,x in data.items()}
        payload=dict(protocol=VERSION, appearance=appearance, fs=self.fs, frequencies=FREQUENCIES[count], leads=ANALYSIS_LEADS,
                     trials=ids, models={k:dict(filters=m["filters"].tolist(),templates=np.asarray(m["templates"]).tolist()) for k,m in models.items()})
        atomic_write_json(self.dir/(training_id+".model.json"),payload)
        model_id = self.writer.session_id+"/"+training_id
        self.models[(model_id,count,appearance)] = models
        return model_id

    def load_model(self, model_id, count, appearance):
        key=(model_id,count,appearance)
        if key not in self.models:
            session_id, training_id = [str(uuid.UUID(p)) for p in model_id.split("/")]
            path=self.writer.directory.parent/session_id/"paired"/(training_id+".model.json")
            data=json.loads(path.read_text("utf8"))
            if data["appearance"] != appearance or (data["protocol"],data["fs"],data["frequencies"],tuple(data["leads"])) != (VERSION,self.fs,FREQUENCIES[count],ANALYSIS_LEADS):
                raise ValueError("模型的刺激形式、采样率、导联或目标数量不匹配")
            self.models[key]={k:dict(filters=np.asarray(m["filters"]),templates=np.asarray(m["templates"])) for k,m in data["models"].items()}
        return self.models[key]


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
    model=message.get("modelId") or None
    if command=="paired_prepare":
        if model:
            session.load_model(model,count,appearance)
        return {"protocol":VERSION}
    if command=="paired_fit":
        return {"modelId":session.fit(str(uuid.UUID(message["trainingId"])),count,appearance)}
    trial=str(uuid.UUID(message["trialId"]))
    if command=="paired_commit":
        session.commit(trial)
        return {}
    if command!="paired_capture":
        raise ValueError("未知识别命令")
    cue=message["label"]
    role=message["role"]
    if role not in ("training","test","game") or type(cue) is not int or not 0 <= cue < count:
        raise ValueError("无效试次标签")
    training_id=str(uuid.UUID(message["trainingId"])) if role=="training" else None
    if not controller.paired_onset or controller.paired_onset[0]!=trial:
        raise ValueError("缺少本轮硬件 TRIG")
    onset=controller.paired_onset[1]
    controller.paired_onset=None
    values = session.capture(trial,onset,count,cue,role,training_id,model,appearance)
    return {"scores": values, "choices": {name:game_choice(vector) for name,vector in values.items()}}
