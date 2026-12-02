import socket
import struct
import time
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock

from device_gateway.card_trigger import CardTrigger, send_card_tag
from device_gateway.config import GatewayConfig
from device_gateway.legacy_adapter import LegacyBciAdapter
from device_gateway.stream import EegStreamBuffer
from device_gateway.websocket_server import DeviceGatewayController


class CardTriggerTests(unittest.TestCase):
    def setUp(self):
        self.stream = EegStreamBuffer(2, 250, 4)
        self.adapter = LegacyBciAdapter(4096)

    def packet(self, trig):
        # Real 7110 format: the trigger is one column of time-major float32.
        payload = b"".join(struct.pack("<ff", value, 1.0) for value in trig)
        raw = b"\xaa\x05" + struct.pack("<HI", 2 * len(trig), len(payload)) + payload + b"\x55"
        frame, = self.adapter.feed(raw)
        return self.stream.ingest(frame, time.monotonic_ns())

    def test_udp_echo_in_middle_of_packet_persisted_once(self):
        gateway = DeviceGatewayController(GatewayConfig())
        gateway.session_id = str(uuid.uuid4())
        writer = gateway._session_writer = Mock()
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as receiver, ThreadPoolExecutor(1) as executor:
            receiver.bind(("127.0.0.1", 0))
            receiver.settimeout(1)
            gateway.card_trigger = trigger = CardTrigger(0, lambda: send_card_tag(receiver.getsockname(), 0))
            trigger.observe(self.packet([0, 0, 0, 0]), time.perf_counter_ns())
            marker = {"markerType": "stimulus_start", "trialId": str(uuid.uuid4()), "sessionId": gateway.session_id}
            before_send = time.perf_counter_ns()
            result = executor.submit(gateway.card_stimulus_onset, marker)
            self.assertEqual(receiver.recv(16), b"\x01\x00")
            trigger.observe(self.packet([0, 1, 0, 0]), before_send)
            trigger.observe(self.packet([0, 0, 1, 1]), time.perf_counter_ns())
            self.assertEqual(result.result(1)["markerSampleIndex"], "10")
            saved = writer.write_marker.call_args.args[0]
            self.assertEqual((saved["markerSampleIndex"], saved["alignmentSource"]), (10, "7110-TRIG"))
            with self.assertRaises(ValueError):
                gateway.card_stimulus_onset(marker)
            trigger.observe(self.packet([1, 0, 0, 0]), time.perf_counter_ns())
            flight_marker = {**marker, "trialId": str(uuid.uuid4()), "markerType": "paper_plane_stimulus_start"}
            second = executor.submit(gateway.card_stimulus_onset, flight_marker)
            self.assertEqual(receiver.recv(16), b"\x01\x00")
            trigger.observe(self.packet([1, 0, 0, 0]), time.perf_counter_ns())
            self.assertEqual(second.result(1)["markerSampleIndex"], "16")
            self.assertEqual(writer.write_marker.call_args.args[0]["markerType"], "paper_plane_stimulus_start")
            receiver.settimeout(.05)
            with self.assertRaises(socket.timeout):
                receiver.recv(16)
            self.assertEqual(writer.write_marker.call_count, 2)

    def test_missing_or_late_echo_never_rearms_next_round(self):
        send = Mock()
        trigger = CardTrigger(0, send, timeout_seconds=.02)
        with self.assertRaises(RuntimeError):
            trigger.mark("no-baseline")
        trigger.observe(self.packet([0, 0, 0, 0]), time.perf_counter_ns())
        with self.assertRaises(TimeoutError):
            trigger.mark("missing")
        trigger.observe(self.packet([0, 1, 0, 0]), time.perf_counter_ns())
        with self.assertRaises(RuntimeError):
            trigger.mark("next")
        send.assert_called_once()

    def test_invalid_session_or_missing_trig_never_sends(self):
        gateway = DeviceGatewayController(GatewayConfig())
        gateway.session_id = str(uuid.uuid4())
        gateway._session_writer = Mock()
        marker = {"sessionId": gateway.session_id, "trialId": str(uuid.uuid4()), "markerType": "stimulus_start"}
        with self.assertRaisesRegex(RuntimeError, "TRIG"):
            gateway.card_stimulus_onset(marker)
        gateway.card_trigger = Mock()
        with self.assertRaises(RuntimeError):
            gateway.card_stimulus_onset({**marker, "sessionId": "stale"})
        with self.assertRaises(ValueError):
            gateway.card_stimulus_onset({**marker, "markerType": "stimulus_end"})
        gateway.card_trigger.mark.assert_not_called()
