import time
import unittest
import uuid
from threading import Event
from types import SimpleNamespace

import numpy as np
from scipy import signal

from device_gateway.live_fbcca import LiveFbcca
from device_gateway.paired_filters import design
from device_gateway.websocket_server import DeviceGatewayController, _GatewayHandler


class LiveFbccaTests(unittest.TestCase):
    def setUp(self):
        self.fs = 250
        self.live = LiveFbcca(SimpleNamespace(sample_rate_hz=self.fs, lead_names=["P3","P4","Oz","Pz","TRIG"]))
        t = np.arange(2500) / self.fs
        self.raw = np.array([10*np.sin(2*np.pi*12*t+p) + np.sin(2*np.pi*24*t+p)
                             + 3*np.cos(2*np.pi*50*t) for p in [0,.2,.4,.6]])
        self.cursor = 0
        self.onset = 125

    def feed(self, stop, gap=False):
        self.live.observe(SimpleNamespace(first_sample_index=self.cursor, received_monotonic_ns=time.monotonic_ns(),
                          transport_gap_suspected=gap, block=SimpleNamespace(channels=self.raw[:,self.cursor:stop])))
        self.cursor = stop

    def test_full_zero_phase_response(self):
        for fs in [250, 1000]:
            notch, broad, upper = design(fs, bidirectional=True)
            for sos, edges in [(notch,[48,52]),(np.vstack([notch,broad]),[6,32]),(np.vstack([notch,upper]),[14,32])]:
                np.testing.assert_allclose(abs(signal.sosfreqz(sos,worN=edges,fs=fs)[1])**2, 2**-.5, atol=1e-7)
            self.assertLess(abs(signal.sosfreqz(notch,worN=[50.],fs=fs)[1][0]),1e-9)

    def test_principle_real_tail_and_psd_input(self):
        self.live.start("p",self.onset,"principle",[12,15])
        self.feed(self.onset+599)
        self.assertEqual(self.live.poll("p"),{})
        self.feed(self.cursor+1)
        w = self.live.poll("p")
        self.assertEqual((w["windowStartSample"],w["windowEndSample"],w["availableEndSample"]), (50,550,600))
        raw = self.raw[:,self.onset-50:self.cursor].T
        expected = signal.sosfiltfilt(self.live.filters[0], raw-raw[0], axis=0)[100:600].T
        np.testing.assert_allclose(w["broad"],expected)
        self.assertEqual(w["candidateIndex"], 0)
        self.assertEqual(self.live.poll("p"), {})
        self.feed(self.cursor+63)
        self.assertEqual(self.live.poll("p")["windowStartSample"],113)
        self.feed(self.cursor+187)
        backlog = [self.live.poll("p") for _ in range(3)]
        self.assertEqual([v["windowStartSample"] for v in backlog], [175,238,300])
        self.assertEqual([v["more"] for v in backlog], [True,True,False])
        self.live.invalidate("p")
        self.assertEqual(self.live.poll("p"),{})

    def test_flight_confirmation_and_gap(self):
        self.raw[0].fill(-187500.015625)  # Flat P3, active P4/Oz/Pz.
        self.live.start("fly",self.onset,"flight",[12,15])
        for offset in [349,350,413]:
            self.feed(self.onset+offset)
            w = self.live.poll("fly")
            if offset==349: self.assertFalse(w)
            elif offset==350: self.assertTrue(w["rejected"])
            else: self.assertEqual(w["candidateIndex"],0)
        self.feed(self.onset+663)
        self.assertEqual(self.live.poll("fly")["candidateIndex"],0)
        self.feed(self.cursor+1, gap=True)
        with self.assertRaises(ValueError): self.live.poll("fly")

    def test_dynamic_flight_windows_for_both_directions_and_release(self):
        for fs in (250, 1000):
            with self.subTest(fs=fs):
                self.live = LiveFbcca(SimpleNamespace(sample_rate_hz=fs, lead_names=["P3","P4","Oz","Pz"]))
                self.cursor = 0
                onset = fs // 2
                t = np.arange(4*fs) / fs
                phase = np.arange(4)[:, None] * .2
                self.raw = np.hstack([np.sin(2*np.pi*hz*t + phase) for hz in (12, 15)]
                                     + [np.zeros((4, 4*fs))])
                self.live.start("drive", onset, "flight", [12, 15])
                tail = fs // 5
                self.feed(onset + fs + 2*tail - 1)
                self.assertEqual(self.live.poll("drive"), {})
                choices = []
                for hop in range(38):
                    start = tail + (hop*fs + 2)//4
                    self.feed(onset + start + fs + tail)
                    w = self.live.poll("drive")
                    duration = w["windowSeconds"]
                    self.assertIn(duration, (1, 2) if hop >= 4 else (1,))
                    end = start + fs
                    self.assertEqual((w["windowStartSample"], w["windowEndSample"], w["availableEndSample"]),
                                     (end-duration*fs, end, end+tail))
                    choices.append(w["candidateIndex"])
                self.assertEqual(choices[:2], [None, 0])
                self.assertEqual(choices[20:24], [1]*4)
                self.assertEqual(choices[-3:], [None]*3)
                self.live.start("resume", self.cursor, "flight", [12, 15])
                self.assertEqual(self.live.poll("resume"), {})

    def test_road_center_is_a_confirmed_target_distinct_from_rejection(self):
        for fs in (250, 1000):
            with self.subTest(fs=fs):
                self.live = LiveFbcca(SimpleNamespace(sample_rate_hz=fs, lead_names=["P3","P4","Oz","Pz"]))
                self.cursor = 0
                frequencies = [12, 15, 13]
                t = np.arange(4*fs) / fs
                phase = np.arange(4)[:, None] * .2
                def tone(hz):
                    return 10*np.sin(2*np.pi*hz*t + phase) + 2*np.sin(4*np.pi*hz*t + phase)
                self.raw = np.hstack([tone(12), tone(13), tone(12), tone(15), np.zeros((4, 4*fs))])
                self.live.start("road", fs // 2, "flight", frequencies)
                for segment, expected in enumerate([0, 2, 0, 1, None]):
                    self.feed((segment+1)*4*fs)
                    w = self.live.poll("road")
                    self.assertEqual([m["frequencyHz"] for m in w["matches"]], frequencies)
                    self.assertEqual(w["candidateIndex"], expected)
                    self.assertEqual(w["rejected"], expected is None)

    def test_long_window_fallback_short_priority_and_neutral(self):
        from unittest.mock import patch
        fs = self.fs
        self.live.start("drive", self.onset, "flight", [12, 15])
        # Give the short window mixed evidence and the long window a stable right vote.
        votes = {1: [.69, .31], 2: [.40, .60]}
        def score(bank, *args, **kwargs):
            return votes[len(bank) // fs]

        def poll_at(hop):
            self.feed(self.onset + 2*self.live.margin + fs + (hop*fs + 2)//4)
            w = self.live.poll("drive")
            return w["windowSeconds"], w["candidateIndex"]

        with patch("device_gateway.live_fbcca.cca_scores", side_effect=score):
            for hop in range(4):
                self.assertEqual(poll_at(hop), (1, None))
            self.assertEqual(poll_at(4), (2, None))  # First long vote needs a second confirmation.
            self.assertEqual(poll_at(5), (2, 1))
            votes[1] = [.8, .2]
            self.assertEqual(poll_at(6), (2, 1))
            self.assertEqual(poll_at(7), (1, 0))  # Both confirm different directions.
            votes[1] = [.51, .49]
            self.assertEqual(poll_at(8), (2, 1))
            votes[2] = [.47, .53]
            self.assertEqual(poll_at(9), (2, None))

    def test_operation_once_and_trial_isolation(self):
        self.live.start("a",self.onset,"operation",[12,15])
        self.feed(self.onset+1099)
        self.assertFalse(self.live.poll("a"))
        self.feed(self.cursor+1)
        w = self.live.poll("a")
        self.assertEqual((w["candidateIndex"],w["windowStartSample"],w["windowEndSample"]), (0,50,1050))
        self.feed(self.cursor+250)
        self.assertFalse(self.live.poll("a"))
        self.live.start("b",self.cursor,"principle",[8,10,12,15])
        with self.assertRaises(ValueError): self.live.poll("a")
        self.assertFalse(self.live.poll("b"))

    def test_teaching_onset_and_window_commands(self):
        from unittest.mock import Mock
        trial, sid = str(uuid.uuid4()), str(uuid.uuid4())
        controller = object.__new__(DeviceGatewayController)
        controller.live_fbcca, controller.session_id = self.live, sid
        controller._reader_stop = Event()
        controller._session_writer, controller.card_trigger = Mock(), Mock()
        controller.card_trigger.mark.return_value = {"markerSampleIndex": self.onset}
        handler = object.__new__(_GatewayHandler)
        handler.server = SimpleNamespace(controller=controller)
        responses = []
        handler._send_json = responses.append
        base = dict(requestId="1", sessionId=sid, trialId=trial)
        handler._handle_command(dict(base, type="stimulus_trigger_onset", markerType="stimulus_start",
                                     liveMode="principle", targetFrequenciesHz=[12,15]))
        self.assertEqual(responses[-1]["data"]["alignmentSource"], "7110-TRIG")
        self.feed(self.onset+600)
        handler._handle_command(dict(base, type="live_window"))
        self.assertEqual(responses[-1]["data"]["candidateIndex"], 0)
        handler._handle_command(dict(base, type="live_window", sessionId="another-session"))
        self.assertFalse(responses[-1]["ok"])
        handler._handle_command(dict(base, type="live_invalidate"))
        self.assertTrue(responses[-1]["ok"])
