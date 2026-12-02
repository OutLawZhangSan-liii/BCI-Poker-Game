import type { PilotSummary } from "./pilot";

function counted(count: number, total: number) {
  return total ? `${count}/${total}（${Math.round(100 * count / total)}%）` : "—";
}
function latency(value: PilotSummary["reversals"][number]["latency"]) {
  if (!value) return "—";
  const seconds = (ms: number) => (ms / 1000).toFixed(2);
  return `${seconds(value.medianMs)} 秒（${seconds(value.minMs)}–${seconds(value.maxMs)} 秒，${value.count} 次）`;
}

export function PilotResult({ summary, download }: { summary: PilotSummary; download: () => void }) {
  const { directions, reversals, center } = summary;
  return <section className="windway-summary windway-pilot-summary" aria-labelledby="windway-summary-title">
    <div className="windway-pilot-summary__header">
      <h2 id="windway-summary-title">在线测试结果</h2>
      <button className="secondary" onClick={download}>导出记录</button>
    </div>
    <table>
      <caption>提示后 2 秒的方向识别</caption>
      <thead><tr><th scope="col">方向</th><th scope="col">正确率</th><th scope="col">误选率</th><th scope="col">无指令</th></tr></thead>
      <tbody>{directions.map(row => {
        const total = row.correct + row.wrong + row.neutral;
        return <tr key={row.direction}><th scope="row">{row.direction === -1 ? "左" : "右"}</th>
          <td>{counted(row.correct, total)}</td><td>{counted(row.wrong, total)}</td><td>{counted(row.neutral, total)}</td></tr>;
      })}</tbody>
    </table>
    <table>
      <caption>3.5 秒内确认换向</caption>
      <thead><tr><th scope="col">换向</th><th scope="col">全部反向提示</th><th scope="col">从旧方向切出</th><th scope="col">换向中位耗时（范围）</th></tr></thead>
      <tbody>{reversals.map(row => <tr key={row.to}>
        <th scope="row">{row.to === -1 ? "右 → 左" : "左 → 右"}</th>
        <td>{counted(row.confirmed, row.valid)}</td>
        <td>{counted(row.confirmedFromOld, row.fromOld)}</td>
        <td>{latency(row.latency)}<div className="windway-summary-note">从旧方向切出 · {latency(row.fromOldLatency)}</div></td>
      </tr>)}</tbody>
    </table>
    <p className="windway-summary-note">提示前已在新方向：{reversals.reduce((total, row) => total + row.alreadyInNewDirection, 0)} 次</p>
    <h3>回看中央</h3>
    <p>回中 1 秒后仍有方向指令：{counted(center.withFalsePush, center.monitored)} 段 · 新误推 {center.newFalsePushes} 次</p>
    <p>首次松开中位耗时：{latency(center.releaseLatency)} · 未松开 {center.releaseTimeouts} 段</p>
    <p className="windway-summary-note">有效方向提示 {directions.reduce((total, row) => total + row.correct + row.wrong + row.neutral, 0)}/8 · 有效回中段 {center.monitored}/4。缺少输出和中断的提示可在导出记录中查看。</p>
  </section>;
}
