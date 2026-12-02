"""Match a stimulus onset to a device echo on the amplifier's TRIG channel."""
import socket
import threading
import time
from typing import Callable, Dict, Optional, Tuple

from .stream import EegChunk


def send_card_tag(destination: Tuple[str, int] = ("192.168.40.10", 7003), source_port: int = 7003) -> None:
    # Ask the OS which local NIC routes to the amplifier. The manual uses
    # port 7003 at both ends. UDP connect here sends no application data.
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
        route.connect(destination)
        local_ip = route.getsockname()[0]
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sender:
        sender.bind((local_ip, source_port))
        if sender.sendto(b"\x01\x00", destination) != 2:
            raise OSError("UDP 标签发送不完整")


class CardTrigger:
    def __init__(self, channel: int, send: Callable[[], None] = send_card_tag,
                 timeout_seconds: float = 2.0) -> None:
        self.channel = channel
        self.send = send
        self.timeout_seconds = timeout_seconds
        self._condition = threading.Condition()
        self._previous: Optional[float] = None
        self._attempted = set()
        self._waiting = False
        self._ambiguous = False
        self._sent_counter_ns = 0
        self._deadline_ns = 0
        self._sample: Optional[int] = None

    def observe(self, chunk: EegChunk, received_counter_ns: int) -> None:
        values = chunk.block.channels[self.channel]
        with self._condition:
            if (self._waiting and self._sample is None
                    and self._sent_counter_ns <= received_counter_ns <= self._deadline_ns):
                previous = self._previous
                for offset, value in enumerate(values):
                    if previous == 0 and value == 1:
                        self._sample = chunk.first_sample_index + offset
                        self._condition.notify_all()
                        break
                    previous = value
            self._previous = values[-1]

    def mark(self, trial_id: str) -> Dict[str, int]:
        with self._condition:
            if trial_id in self._attempted or self._waiting:
                raise ValueError("本轮已请求 TRIG 标签")
            if self._ambiguous:
                raise RuntimeError("上一枚 TRIG 标签未确认，请重新开始采集")
            if self._previous != 0:
                raise RuntimeError("TRIG 尚未回到零电平，请检查设备数据")
            self._attempted.add(trial_id)
            self._sample = None
            gateway_ns = time.monotonic_ns()
            # Python 3.9 on Windows can report the same monotonic tick for
            # distinct packets. Use QPC for ordering, keep the session clock for logs.
            self._sent_counter_ns = time.perf_counter_ns()
            self._deadline_ns = self._sent_counter_ns + int(self.timeout_seconds * 1e9)
            self._waiting = True
            try:
                self.send()
                while self._sample is None:
                    remaining = (self._deadline_ns - time.perf_counter_ns()) / 1e9
                    if remaining <= 0:
                        # The same verified code (01 00) is used each round.
                        # A late echo must never arm a later round in this stream.
                        self._ambiguous = True
                        raise TimeoutError("未收到 7110 的 TRIG 回标，请重新开始采集")
                    self._condition.wait(remaining)
                return {"gatewayMonotonicNs": gateway_ns, "markerSampleIndex": self._sample}
            finally:
                self._waiting = False
