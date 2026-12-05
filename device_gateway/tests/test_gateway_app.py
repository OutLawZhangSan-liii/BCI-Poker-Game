import json
import os
import subprocess
import sys
import unittest
import tempfile
import uuid
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlparse

from device_gateway.gateway_smoke import connect_local, send_json
from device_gateway.tests.test_integration import MockAcquisitionServer
from device_gateway.websocket_protocol import receive_frame


class GatewayAppTests(unittest.TestCase):
    def test_acquire_with_decoder_leads_and_idle_stdin(self) -> None:
        device = MockAcquisitionServer(stream_on_start=True, leads=("P3", "P4", "Oz", "Pz", "TRIG"))
        device.start()
        token = "isolated-sidecar-test"
        # Only redirect the vendor socket. Run the normal gateway entry point with
        # stdin held open exactly as it is by Electron throughout acquisition.
        bootstrap = (
            "from device_gateway import gateway_app as app; "
            "from device_gateway.config import GatewayConfig; "
            f"app.GatewayConfig = lambda: GatewayConfig(port={device.port}, receive_timeout_seconds=.2); "
            "raise SystemExit(app.main())"
        )
        with tempfile.TemporaryDirectory() as directory:
            process = subprocess.Popen([sys.executable, "-c", bootstrap], text=True,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env=dict(os.environ, BRAIN_GAME_GATEWAY_TOKEN=token, BRAIN_GAME_SESSIONS_DIR=directory))
            try:
                line = process.stdout.readline()
                self.assertTrue(line, "gateway exited before reporting ready")
                url = urlparse(json.loads(line)["url"])
                session = str(uuid.uuid4())
                with connect_local(SimpleNamespace(server_address=(url.hostname, url.port), token=token)) as ws:
                    ws.settimeout(5)
                    send_json(ws, {"type": "start_acquisition", "requestId": "start", "sessionId": session})
                    for _ in range(3):  # command acknowledgement and both mock EEG packets
                        frame = receive_frame(ws, require_mask=False)
                        if frame.opcode == 1:
                            result = json.loads(frame.payload)
                            self.assertTrue(result["ok"], result)
                            self.assertEqual(result["requestId"], "start")
                        else:
                            self.assertEqual(frame.opcode, 2)
                            self.assertEqual(frame.payload[:4], b"BGEE")
                    send_json(ws, {"type": "stop_acquisition", "requestId": "stop"})
                    stop = json.loads(receive_frame(ws, require_mask=False).payload)
                    self.assertTrue(stop["ok"], stop)
                    metadata = json.loads((Path(directory) / session / "session.json").read_text(encoding="utf-8"))
                    self.assertEqual(metadata["status"], "completed")
                    self.assertEqual(metadata["eegSampleCountPerChannel"], 16)
            finally:
                try:
                    process.communicate("shutdown\n", timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.communicate()
                device.join()

    def test_readiness_and_stdin_shutdown(self) -> None:
        environment = dict(os.environ)
        environment["BRAIN_GAME_GATEWAY_TOKEN"] = "sidecar-test-token"
        process = subprocess.Popen(
            [sys.executable, "-m", "device_gateway.gateway_app", "--port", "0"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=environment,
        )
        try:
            ready = json.loads(process.stdout.readline())
            self.assertEqual(ready["type"], "gateway_ready")
            self.assertTrue(ready["url"].startswith("ws://127.0.0.1:"))
            process.stdin.write("shutdown\n")
            process.stdin.flush()
            self.assertEqual(process.wait(timeout=3), 0)
        finally:
            if process.poll() is None:
                process.kill()
            for stream in (process.stdin, process.stdout, process.stderr):
                if stream is not None:
                    stream.close()


if __name__ == "__main__":
    unittest.main()
