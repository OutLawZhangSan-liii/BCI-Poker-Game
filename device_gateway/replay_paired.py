"""Re-extract windows from a saved acquisition. Run: python -m device_gateway.replay_paired SESSION"""
import argparse
import json
from bisect import bisect_right
from pathlib import Path
import uuid

import numpy as np
from scipy.signal import sosfilt
from .analysis_leads import analysis_channel_indices
from .frame_parser import LegacyFrameParser
from .paired_protocol import VERSION, OFFSETS, FREQUENCIES, design, epochs, game_choice, sample, scores
from .session_writer import read_eeg_records
from .ssvep_scores import train_trca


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
    rows = [r for r in records(directory,"decisions.jsonl") if r.get("protocol")==VERSION and r.get("committed")]
    if not rows:
        raise ValueError("此会话没有新协议已确认的试次")
    markers = {r["trialId"]:int(r["markerSampleIndex"]) for r in records(directory,"markers.jsonl")
               if r.get("pairedProtocol")==VERSION and r.get("alignmentSource")=="7110-TRIG"}
    rows.sort(key=lambda r:markers[r["trialId"]])
    pre = sample(.2,fs)
    starts = [markers[r["trialId"]]-pre for r in rows]
    length = 3*pre + sample(2,fs)
    raw = [np.full((length,5),np.nan) for _ in rows]
    continuous = [np.full((2,length,4),np.nan) for _ in rows]
    filters = design(fs)
    cascades = [np.vstack((filters[0],band)) for band in filters[1:]]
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
            output, states[i] = sosfilt(sos,selected-origin,axis=0,zi=states[i])
            bank.append(output)
        for idx in range(bisect_right(starts,start-length),bisect_right(starts,end-1)):
            left=max(start,starts[idx]); right=min(end,starts[idx]+length)
            dest=raw[idx][left-starts[idx]:right-starts[idx]]
            if np.isfinite(dest).any():
                raise ValueError("EEG 样本索引重叠")
            dest[:]=samples[left-start:right-start,leads+trig]
            if starts[idx] < segment_start:
                raise ValueError("试次与采集断点重叠")
            continuous[idx][:,left-starts[idx]:right-starts[idx]] = [v[left-start:right-start] for v in bank]
    return fs, rows, markers, raw, continuous


def full_epochs(bank, fs):
    for name,offset in OFFSETS.items():
        left = sample(.2,fs) + sample(offset,fs)
        yield name+"_session_filter_first", bank[:,left:left+sample(2,fs)]


def replay(directory):
    fs,rows,markers,raw,continuous = load_windows(directory)
    pre = sample(.2,fs)
    length = 3*pre + sample(2,fs)
    filters = design(fs)
    report={}
    model_cache={}
    for row,block,full_bank in zip(rows,raw,continuous):
        trial=row["trialId"]
        onset=markers[trial]
        assert_close = np.testing.assert_allclose
        if not np.isfinite(block).all() or not (block[pre-1,4]==0 and block[pre,4]==1):
            raise ValueError(f"{trial} 的 EEG 缺失或 TRIG 上升沿不匹配")
        if (row["trigger"],row["rawStart"],row["rawEnd"]) != (onset,onset-pre,onset-pre+length):
            raise ValueError(f"{trial} 保存的窗边界不一致")
        count=len(row["frequencies"])
        if row["frequencies"]!=FREQUENCIES[count] or row["phaseRad"]!=np.pi/2:
            raise ValueError("刺激配置不一致")
        for key,offset in OFFSETS.items():
            left=onset+sample(offset,fs)
            if row["windows"][key]!=[left,left+sample(2,fs)]:
                raise ValueError("有效窗的采样点不一致")
        model_id=row["modelId"]
        if model_id and model_id not in model_cache:
            sid,mid=[str(uuid.UUID(v)) for v in model_id.split("/")]
            model=json.loads((directory.parent/sid/"paired"/(mid+".model.json")).read_text("utf8"))
            model_cache[model_id]={k:{n:np.array(x) for n,x in m.items()} for k,m in model["models"].items()}
            if sid == directory.name:
                training_rows, training_banks = rows,continuous
            else:
                train_fs,training_rows,_,_,training_banks = load_windows(directory.parent/sid)
                if train_fs != fs:
                    raise ValueError("训练与测试采样率不一致")
            train_windows = {}
            labels = []
            training_ids = set(model["trials"])
            for train_row,train_bank in zip(training_rows,training_banks):
                if train_row["role"] != "training" or train_row["trialId"] not in training_ids:
                    continue
                labels.append(train_row["label"])
                for key,banks in full_epochs(train_bank,fs):
                    train_windows.setdefault(key,[]).append(banks[0])
            if len(labels) != len(training_ids):
                raise ValueError("全程滤波对照缺少模型的原始训练试次")
            model_cache[model_id].update({key:train_trca(banks,labels,count) for key,banks in train_windows.items()})
        with np.load(directory/"paired"/(trial+".npz"),allow_pickle=False) as saved:
            assert_close(block[:,:4],saved["raw"],atol=0,rtol=0)
            for key,banks in [*epochs(block[:,:4],fs,filters), *full_epochs(full_bank,fs)]:
                stored = not key.endswith("_session_filter_first")
                if stored:
                    assert_close(banks[0],saved[key],rtol=1e-10,atol=1e-10)
                values=scores(banks,fs,count,model_cache.get(model_id,{}).get(key))
                for algorithm,vec in values.items():
                    if stored:
                        assert_close(vec,row["scores"][key][algorithm],atol=1e-9,rtol=1e-9)
                    if key=="main_filter_first":
                        assert_close(vec,row["onlineScores"][algorithm],atol=1e-9,rtol=1e-9)
                        if game_choice(vec) != row["gameChoices"][algorithm]:
                            raise ValueError("线上选牌与回放不一致")
                    if row["role"]=="training":
                        continue
                    group=f"{row['role']}/{count}/{row['appearance']}/{key}/{algorithm}"
                    matrix=report.setdefault(group,[[0]*(count+1) for _ in range(count)])
                    order=np.argsort(vec)
                    winner=int(order[-1]) if vec[order[-1]]>0 and vec[order[-1]]-vec[order[-2]]>1e-9 else count
                    if row["role"] == "game":
                        selected = game_choice(vec)
                        winner = count if selected is None else selected
                    matrix[row["label"]][winner]+=1
    return {"verifiedTrials":len(rows),"frequencies":FREQUENCIES,"confusionRows":"target, columns in frequency order, last column rejected","confusion":report}


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session",type=Path)
    args=parser.parse_args()
    print(json.dumps(replay(args.session),ensure_ascii=False,indent=2))
