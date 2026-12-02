import { useEffect, useMemo, useRef, useState } from "react";
import type { GatewayClient } from "./gatewayClient";
import { StimulusTable } from "../components/StimulusTable";
import { gameStimulusTemplateForMode } from "../game/stimulusTemplate";
import { measureDisplayRefreshRate } from "./stimulus/refreshRate";

export const PAIRED_PROTOCOL = "paired-trig-6-32-v1";
export type Level = 2 | 4;
export type Decoder = "FBCCA" | "eTRCA";
export const pairedFrequencies = (count: Level) => count === 2 ? [12,15] : [8,10,12,15];
export function pairedTargets(count: Level) {
  const frequencies = pairedFrequencies(count);
  return gameStimulusTemplateForMode(count === 2 ? "simple" : "difficult1").targets.map((target,i) =>
    ({...target, frequencyHz: frequencies[i], phaseRad: Math.PI/2}));
}
export function pairedChoice(scores: number[] | undefined) {
  if (!scores?.length || !scores.every(Number.isFinite)) return null;
  const sorted = [...scores].sort((a,b)=>b-a);
  return sorted[0] > 0 && sorted[0]-sorted[1] > 1e-9 ? scores.indexOf(sorted[0]) : null;
}
type Appearance = "card-face" | "solid" | "card";
export function modelKey(count: Level, appearance: Appearance="card-face") { return PAIRED_PROTOCOL + "-model-" + count + "-" + appearance; }
const sleep = (ms:number) => new Promise<void>(resolve=>setTimeout(resolve,ms));

interface Props {
  client: GatewayClient; sessionId: string | null; initialCount?: Level;
  allowAppearance?: boolean; onBusy?: (busy: boolean)=>void; onClose?: ()=>void;
}
export function PairedTraining({client,sessionId,initialCount=2,allowAppearance=false,onBusy,onClose}:Props) {
  const [count,setCount]=useState<Level>(initialCount);
  const [appearance,setAppearance]=useState<Appearance>("card-face");
  const [model,setModel]=useState(()=>localStorage.getItem(modelKey(initialCount)) ?? "");
  const [status,setStatus]=useState("准备就绪"), [busy,setBusy]=useState(false);
  const [flash,setFlash]=useState(false), [cue,setCue]=useState<number|null>(null);
  const [refresh,setRefresh]=useState(60);
  const active=useRef(0), running=useRef(false), mounted=useRef(true);
  const frame=useRef<((time:number)=>void)|null>(null);
  const abortReason=useRef("已停止");
  const targets=useMemo(()=>pairedTargets(count),[count]);
  function cancel(reason:string) {
    if (!running.current) return;
    abortReason.current=reason;
    active.current++;
    frame.current=null;
    if (mounted.current) { setFlash(false); setStatus(reason); }
  }
  useEffect(()=>{
    mounted.current=true;
    const hidden=()=>{if(document.hidden)cancel("窗口不可见，本轮已停止");};
    const escape=(event:KeyboardEvent)=>{if(event.key==="Escape")cancel("已停止");};
    const lost=()=>cancel("设备连接中断");
    client.addEventListener("disconnected",lost);
    document.addEventListener("visibilitychange",hidden); window.addEventListener("keydown",escape);
    return ()=>{mounted.current=false; cancel("已离开训练"); client.removeEventListener("disconnected",lost);
      document.removeEventListener("visibilitychange",hidden);window.removeEventListener("keydown",escape);};
  },[client,sessionId]);
  async function start(training:boolean) {
    if (!sessionId || running.current) return;
    running.current=true; onBusy?.(true); setBusy(true);
    const generation=++active.current, trainingId=crypto.randomUUID();
    const check=()=>{if(generation!==active.current || !mounted.current)throw new Error(abortReason.current);};
    const base={sessionId,count,appearance,modelId:training ? "" : model.trim()};
    try {
      setStatus("正在检查设备和刷新率");
      await client.command("paired_prepare",base); check();
      setRefresh(await measureDisplayRefreshRate(60)); check();
      const total=training ? 60 : count*2;
      const labels=Array.from({length:total},(_,i)=>i%count);
      for(let i=total-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[labels[i],labels[j]]=[labels[j],labels[i]];}
      const correct:Record<string,number>={};
      for(const [i,label] of labels.entries()){
        const startTime=performance.now(), trialId=crypto.randomUUID();
        const position=(count===2?["左侧","右侧"]:["左上","右上","左下","右下"])[label];
        setCue(label);setStatus(`${i+1} / ${total} · 注视${position} ${targets[label].frequencyHz} Hz`);
        await sleep(1250);check();
        let timeout=0;
        const first=new Promise<number>((resolve,reject)=>{
          frame.current=resolve;timeout=window.setTimeout(()=>reject(new Error("未绘制首帧")),1200);
        });
        setFlash(true);
        let firstFrame:number;
        try {firstFrame=await first;} finally {clearTimeout(timeout);frame.current=null;}
        check();
        const trig=await client.command<{alignmentSource:string}>("card_stimulus_onset",{sessionId,trialId,markerType:"stimulus_start",
          rendererPerformanceMs:firstFrame,pairedProtocol:PAIRED_PROTOCOL,targetAppearance:appearance,
          frequenciesHz:pairedFrequencies(count),phasesRad:targets.map(t=>t.phaseRad),cue:label});
        check();if(trig.data.alignmentSource!=="7110-TRIG")throw new Error("未获得硬件 TRIG");
        const {data}=await client.command<{scores:Partial<Record<Decoder,number[]>>}>("paired_capture",
          {...base,trialId,trainingId,label,role:training?"training":"test"});
        check();await client.command("paired_commit",{sessionId,count,trialId});check();setFlash(false);
        for(const [name,scores] of Object.entries(data.scores))correct[name]=(correct[name]??0)+Number(pairedChoice(scores)===label);
        setCue(null);setStatus(training ? "休息" : Object.entries(correct).map(([k,v])=>k+" "+v+"/"+(i+1)).join(" · "));
        await sleep(Math.max(100,5000-(performance.now()-startTime)));check();
      }
      if(training){
        const result=await client.command<{modelId:string}>("paired_fit",{sessionId,count,appearance,trainingId});check();
        setModel(result.data.modelId);localStorage.setItem(modelKey(count,appearance),result.data.modelId);
        setStatus("训练完成，已保存个人模型");
      }else setStatus("独立测试 · "+Object.entries(correct).map(([k,v])=>k+" "+v+"/"+total).join(" · "));
    } catch(error){if(mounted.current)setStatus(generation===active.current?String(error):abortReason.current);}
    finally{running.current=false;frame.current=null;onBusy?.(false);
      if(mounted.current){setFlash(false);setBusy(false);setCue(null);}}
  }
  return <section aria-label="识别训练与验证" style={{padding:"1rem",background:"var(--color-paper,#fafbfd)",color:"#203761"}}>
    <div style={{display:"flex",gap:"1rem",alignItems:"center",flexWrap:"wrap"}}>
      <h2>识别训练与验证</h2>
      <select aria-label="难度" value={count} disabled={busy} onChange={e=>{const n=Number(e.target.value) as Level;setCount(n);setModel(localStorage.getItem(modelKey(n,appearance))??"");setStatus("准备就绪");}}>
        <option value={2}>简单 · 2 目标</option><option value={4}>进阶 · 4 目标</option></select>
      {allowAppearance && <select aria-label="刺激形式" value={appearance} disabled={busy} onChange={e=>{const a=e.target.value as Appearance;setAppearance(a);setModel(localStorage.getItem(modelKey(count,a))??"");}}>
        <option value="card-face">整牌闪烁</option><option value="solid">纯色刺激块</option><option value="card">外围闪烁</option></select>}
      <button disabled={busy||!sessionId} onClick={()=>void start(true)}>训练 eTRCA · 约 5 分钟</button>
      <button disabled={busy||!sessionId} onClick={()=>void start(false)}>独立测试</button>
      {busy && <button onClick={()=>cancel("已停止")}>停止</button>}
      {onClose && <button disabled={busy} onClick={onClose}>返回牌桌</button>}
    </div>
    <label>个人模型 <input aria-label="个人模型编号" style={{width:"min(39rem,75%)"}} disabled={busy} value={model}
      placeholder="填入本人模型编号，留空仅测试 FBCCA" onChange={e=>{setModel(e.target.value);localStorage.setItem(modelKey(count,appearance),e.target.value.trim());}}/></label>
    <p role="status">{sessionId ? status : "连接设备并开始采集后可训练或测试"}</p>
    <div style={{position:"relative",height:"clamp(240px,48vh,650px)"}}>
      <StimulusTable active={flash} targets={targets} selectedTargetIndex={flash?null:cue} showReference={false}
        targetAppearance={appearance} stimulusFootprint={appearance==="card"?"seat":"card"} showSolidFixationPoint showFrequencyLabels compactCards={count===4} refreshRateHz={refresh}
        onFirstFrame={time=>frame.current?.(time)} onTimingFault={()=>cancel("刺激时序异常，请重做")}
        onTimingDisruption={(_,invalid)=>{if(invalid)cancel("刺激时序异常，请重做");}} onResizeWhileActive={()=>cancel("刺激区域尺寸发生变化")}/>
    </div>
  </section>;
}
