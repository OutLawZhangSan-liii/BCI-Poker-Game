"""Re-extract windows from a saved acquisition. Run: python -m device_gateway.replay_paired SESSION"""
import argparse
import json
from bisect import bisect_right
from pathlib import Path

import numpy as np
from scipy import signal
from .analysis_leads import analysis_channel_indices
from .frame_parser import LegacyFrameParser
from .paired_filters import design, zero_phase_cascades, zero_phase_window
from .paired_protocol import (VERSION, MULTI_VERSION, WINDOW_SECONDS, MAIN_SCORE_KEY,
                              FREQUENCIES, confirmed_target, game_choice, sample, scores)
from .session_writer import read_eeg_records


LEGACY_VERSION = "paired-trig-6-32-v1"
LEGACY_OFFSETS = {"main": .2, "control": .14}


def legacy_filtered(raw, filters):
    notch, broad, harmonic = filters
    clean = signal.sosfilt(notch, raw - raw[0], axis=0)
    return [signal.sosfilt(band, clean, axis=0) for band in (broad, harmonic)]


def legacy_epochs(raw, fs, filters):
    # raw begins exactly 0.2 s before TRIG. Warm up before stimulation.
    trigger = sample(.2, fs)
    continuous = legacy_filtered(raw, filters)
    for name, offset in LEGACY_OFFSETS.items():
        start = trigger + sample(offset, fs)
        end = start + sample(2, fs)
        margin = sample(.2, fs)
        segment = raw[start-margin:end+margin]
        for method, banks in (("filter_first", [b[start:end] for b in continuous]),
                              ("cut_first", [b[margin:margin+end-start] for b in legacy_filtered(segment, filters)])):
            yield name + "_" + method, banks


def records(directory, filename):
    with (directory / filename).open(encoding="utf8") as source:
        return [json.loads(line) for line in source if line.strip()]


def load_windows(directory):
    metadata = json.loads((directory/"session.json").read_text("utf8"))
    if metadata["status"] != "completed":
        raise ValueError("请在结束采集后回放完整会话")
    props = metadata["deviceProperties"]
    fs = props["sample_rate_hz"]
    leads = analysis_channel_indices(props["lead_names"])
    trig = [i for i,name in enumerate(props["lead_names"]) if name.strip().upper()=="TRIG"]
    if len(trig)!=1:
        raise ValueError("缺少唯一的 TRIG 通道")
    rows = [r for r in records(directory,"decisions.jsonl") if r.get("protocol") in (MULTI_VERSION, VERSION, LEGACY_VERSION) and r.get("committed")]
    if not rows:
        raise ValueError("此会话没有新协议已确认的试次")
    protocols = {row["trialId"]: row["protocol"] for row in rows}
    markers = {r["trialId"]: int(r["markerSampleIndex"]) for r in records(directory, "markers.jsonl")
               if r.get("trialId") in protocols and r.get("pairedProtocol") == protocols[r["trialId"]]
               and r.get("alignmentSource") == "7110-TRIG"}
    if markers.keys() != protocols.keys():
        raise ValueError("缺少与试次协议一致的硬件 TRIG 标记")
    rows.sort(key=lambda r:markers[r["trialId"]])
    pre = sample(.2,fs)
    starts = [markers[r["trialId"]]-pre for r in rows]
    length = 3*pre + sample(2,fs)
    raw = []
    for row, start in zip(rows, starts):
        n = length
        if row["protocol"] == MULTI_VERSION:
            n = row["rawEnd"] - start
            if n not in {3*pre + sample(sec,fs) for sec in WINDOW_SECONDS[1:]}:
                raise ValueError("多窗试次的停止位置无效")
        raw.append(np.full((n,5),np.nan))
    continuous = [np.full((2,length,4),np.nan) if row["protocol"] == LEGACY_VERSION else None for row in rows]
    cascades = []
    if any(bank is not None for bank in continuous):
        notch, *bands = design(fs)
        cascades = [np.vstack((notch, band)) for band in bands]
    previous_end = previous_time = previous_sequence = states = None
    parser = LegacyFrameParser(16*1024*1024)
    for packet in read_eeg_records(directory/"eeg.bin"):
        frames = parser.feed(packet.raw_frame)
        if len(frames)!=1 or frames[0].attribute_id != 5:
            raise ValueError("EEG 原始帧异常")
        samples=np.frombuffer(frames[0].payload,"<f4").reshape(-1,props["channel_count"])
        start=packet.first_sample_index
        end=start+len(samples)
        selected = samples[:,leads].astype(float)
        duration_ns = len(samples)*1e9/fs
        broken = previous_end is not None and (
            previous_end != start or packet.gateway_sequence != previous_sequence + 1
            or packet.received_monotonic_ns - previous_time > duration_ns * 2.5)
        previous_end, previous_sequence, previous_time = end, packet.gateway_sequence, packet.received_monotonic_ns
        if not np.isfinite(selected).all():
            states = None
            continue
        if states is None or broken:
            origin = selected[0].copy()
            states = [np.zeros((len(sos),2,len(leads))) for sos in cascades]
            segment_start = start
        bank = []
        for i,sos in enumerate(cascades):
            output, states[i] = signal.sosfilt(sos,selected-origin,axis=0,zi=states[i])
            bank.append(output)
        for idx in range(bisect_right(starts,start-length),bisect_right(starts,end-1)):
            left=max(start,starts[idx]); right=min(end,starts[idx]+len(raw[idx]))
            if left >= right:
                continue
            dest=raw[idx][left-starts[idx]:right-starts[idx]]
            if np.isfinite(dest).any():
                raise ValueError("EEG 样本索引重叠")
            dest[:]=samples[left-start:right-start,leads+trig]
            if starts[idx] < segment_start:
                raise ValueError("试次与采集断点重叠")
            if continuous[idx] is not None:
                continuous[idx][:,left-starts[idx]:right-starts[idx]] = [v[left-start:right-start] for v in bank]
    return fs, rows, markers, raw, continuous


def full_epochs(bank, fs):
    for name,offset in LEGACY_OFFSETS.items():
        left = sample(.2,fs) + sample(offset,fs)
        yield name+"_session_filter_first", bank[:,left:left+sample(2,fs)]


def verify_looks(block, row, onset, fs, filters):
    margin = sample(.2, fs)
    count = len(row["frequencies"])
    previous = None
    for index, seconds in enumerate(WINDOW_SECONDS):
        n = sample(seconds, fs)
        end = 3*margin + n
        if end > len(block):
            raise ValueError("多窗试次在足够证据前停止")
        banks = zero_phase_window(block[:end,:4], filters, 2*margin, n)
        values = scores(banks, fs, count)["FBCCA"]
        look = row["looks"][index]
        end_sample = onset + margin + n
        if (look["endSample"],look["availableEnd"]) != (end_sample,end_sample+margin):
            raise ValueError("多窗回放的取窗边界不一致")
        np.testing.assert_allclose(look["scores"], values, rtol=1e-9, atol=1e-9)
        choice = confirmed_target(previous, values, final=seconds == WINDOW_SECONDS[-1])
        if choice is not None or seconds == WINDOW_SECONDS[-1]:
            if (index+1 != len(row["looks"]) or len(block) != end or row["gameChoices"]["FBCCA"] != choice
                    or row["windowEndMs"] != (end_sample-onset)*1000/fs):
                raise ValueError("首次可靠判决或计分时间不一致")
            return choice
        previous = values


def replay(directory):
    fs,rows,markers,raw,continuous = load_windows(directory)
    pre = sample(.2,fs)
    legacy_filters = design(fs) if any(row["protocol"] == LEGACY_VERSION for row in rows) else None
    current_filters = zero_phase_cascades(fs) if any(row["protocol"] != LEGACY_VERSION for row in rows) else None
    report={}
    for row,block,full_bank in zip(rows,raw,continuous):
        trial=row["trialId"]
        onset=markers[trial]
        assert_close = np.testing.assert_allclose
        if not np.isfinite(block).all() or not (block[pre-1,4]==0 and block[pre,4]==1):
            raise ValueError(f"{trial} 的 EEG 缺失或 TRIG 上升沿不匹配")
        if (row["trigger"],row["rawStart"],row["rawEnd"]) != (onset,onset-pre,onset-pre+len(block)):
            raise ValueError(f"{trial} 保存的窗边界不一致")
        count=len(row["frequencies"])
        if row["frequencies"]!=FREQUENCIES[count] or row["phaseRad"]!=np.pi/2:
            raise ValueError("刺激配置不一致")
        legacy = row["protocol"] == LEGACY_VERSION
        multi = row["protocol"] == MULTI_VERSION
        effective_samples = len(block) - 3*pre
        if multi:
            first_choice = verify_looks(block, row, onset, fs, current_filters)
        offsets = LEGACY_OFFSETS if legacy else {"main": .2}
        if set(row["windows"]) != set(offsets):
            raise ValueError("试次的有效窗与协议不一致")
        for key,offset in offsets.items():
            left=onset+sample(offset,fs)
            if row["windows"][key]!=[left,left+effective_samples]:
                raise ValueError("有效窗的采样点不一致")
        with np.load(directory/"paired"/(trial+".npz"),allow_pickle=False) as saved:
            assert_close(block[:,:4],saved["raw"],atol=0,rtol=0)
            if legacy:
                windows = [*legacy_epochs(block[:,:4], fs, legacy_filters), *full_epochs(full_bank, fs)]
                online_key = "main_filter_first"
            else:
                windows = [(MAIN_SCORE_KEY, zero_phase_window(block[:,:4], current_filters, 2*pre, effective_samples))]
                online_key = MAIN_SCORE_KEY
            for key,banks in windows:
                stored = not key.endswith("_session_filter_first")
                if stored:
                    assert_close(banks[0],saved[key],rtol=1e-10,atol=1e-10)
                values = scores(banks, fs, count)
                for algorithm,vec in values.items():
                    if stored:
                        assert_close(vec,row["scores"][key][algorithm],atol=1e-9,rtol=1e-9)
                    if key == online_key:
                        assert_close(vec,row["onlineScores"][algorithm],atol=1e-9,rtol=1e-9)
                        if (first_choice if multi else game_choice(vec)) != row["gameChoices"][algorithm]:
                            raise ValueError("线上选牌与回放不一致")
                    if row["role"]=="training":
                        continue
                    group_key = "first_reliable" if multi else key
                    group=f"{row['role']}/{count}/{row['appearance']}/{group_key}/{algorithm}"
                    matrix=report.setdefault(group,[[0]*(count+1) for _ in range(count)])
                    order=np.argsort(vec)
                    winner=int(order[-1]) if vec[order[-1]]>0 and vec[order[-1]]-vec[order[-2]]>1e-9 else count
                    if multi or row["role"] == "game":
                        selected = first_choice if multi else game_choice(vec)
                        winner = count if selected is None else selected
                    matrix[row["label"]][winner]+=1
    return {"verifiedTrials":len(rows),"frequencies":FREQUENCIES,"confusionRows":"target, columns in frequency order, last column rejected","confusion":report}


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session",type=Path)
    args=parser.parse_args()
    print(json.dumps(replay(args.session),ensure_ascii=False,indent=2))
