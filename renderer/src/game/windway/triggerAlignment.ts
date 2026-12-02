import type { EegChunk } from "../../bci/protocol";

export interface FlightTriggerReply {
  alignmentSource: string;
  markerSampleIndex: string;
}

type Packet = { chunk: EegChunk; receivedAt: number };
type Consume = (packet: Packet, offset: number) => void;

/** Hold packets until the gateway supplies the sample index of the hardware echo. */
export class FlightTriggerAlignment {
  private pending: Packet[] = [];
  private sample: bigint | null = null;
  private started = false;
  private readonly consume: Consume;

  constructor(consume: Consume) {
    this.consume = consume;
  }

  push(chunk: EegChunk, receivedAt: number): void {
    const packet = { chunk, receivedAt };
    if (this.sample === null) this.pending.push(packet);
    else this.feed(packet, this.sample);
  }

  align(reply: FlightTriggerReply): void {
    if (reply.alignmentSource !== "7110-TRIG" || typeof reply.markerSampleIndex !== "string"
        || !/^\d+$/.test(reply.markerSampleIndex)) {
      throw new Error("网关未返回有效的 TRIG 采样序号");
    }
    if (this.sample !== null) throw new Error("本次飞行已对齐到 TRIG");
    this.sample = BigInt(reply.markerSampleIndex);
    const packets = this.pending;
    this.pending = [];
    for (const packet of packets) this.feed(packet, this.sample);
  }

  private feed(packet: Packet, sample: bigint): void {
    const { chunk } = packet;
    if (this.started) {
      this.consume(packet, 0);
      return;
    }
    const first = chunk.firstSampleIndex;
    if (first + BigInt(chunk.sampleCountPerChannel) <= sample) return;
    if (first > sample) throw new Error("包含 TRIG 的 EEG 数据包缺失");
    this.started = true;
    this.consume(packet, Number(sample - first));
  }
}
