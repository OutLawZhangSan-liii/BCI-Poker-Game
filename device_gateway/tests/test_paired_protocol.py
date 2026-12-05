import json
import struct
import tempfile
import unittest
import uuid
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from unittest.mock import Mock, patch
from types import SimpleNamespace

import numpy as np
from scipy.signal import sosfreqz, sosfiltfilt
from device_gateway.frame_parser import LegacyFrameParser
from device_gateway.paired_filters import design
from device_gateway.paired_protocol import FREQUENCIES, VERSION, PairedSession, game_choice, handle, scores, MAIN_SCORE_KEY
from device_gateway.replay_paired import LEGACY_VERSION, legacy_epochs, legacy_filtered, load_windows, replay
from device_gateway.websocket_server import DeviceGatewayController
from device_gateway.session_writer import SessionWriter
from device_gateway.stream import EegStreamBuffer


class PairedProtocolTests(unittest.TestCase):
    def test_game_rejects_indistinct_scores(self):
        self.assertIsNone(game_choice([.1, .095]))
        self.assertIsNone(game_choice([-.1, -.2]))
        self.assertEqual(game_choice([.2, .8, -.2, .1]), 1)

    def test_constant_leads_contribute_no_target_evidence(self):
        fs = 1000
        t = np.arange(2 * fs) / fs
        signal = np.sin(2 * np.pi * 12 * t)
        for count in (2, 4):
            expected = scores([signal[:, None]] * 2, fs, count)["FBCCA"]
            data = np.zeros((len(t), 4))
            data[:, 1] = signal
            actual = scores([data] * 2, fs, count)["FBCCA"]
            np.testing.assert_allclose(actual, expected, atol=1e-10)
            self.assertEqual(game_choice(actual), FREQUENCIES[count].index(12))
            data.fill(0)
            no_signal = scores([data] * 2, fs, count)["FBCCA"]
            self.assertEqual(no_signal, [0.] * count)
            self.assertIsNone(game_choice(no_signal))

    def test_filter_edges(self):
        for fs in (250,256,1000):
            notch,broad,_=design(fs)
            h=sosfreqz(notch,worN=[48,50,52],fs=fs)[1]
            np.testing.assert_allclose(abs(h)**2,[.5,0,.5],atol=1e-8)
            np.testing.assert_allclose(abs(sosfreqz(broad,worN=[6.,32.],fs=fs)[1])**2,.5,atol=1e-8)

    def test_model_commands_and_new_training_trials_are_rejected(self):
        writer = SimpleNamespace(session_id="session")
        controller = SimpleNamespace(
            _session_writer=writer, _reader_stop=SimpleNamespace(is_set=lambda: False),
            card_trigger=object(), paired=object(),
        )
        message = {"sessionId": writer.session_id, "count": 2, "modelId": "retired-model"}
        with self.assertRaisesRegex(ValueError, "FBCCA"):
            handle(controller, "paired_prepare", message)
        message.pop("modelId")
        self.assertEqual(handle(controller, "paired_prepare", message), {"protocol": VERSION})
        with self.assertRaisesRegex(ValueError, "未知"):
            handle(controller, "paired_fit", {**message, "trialId": str(uuid.uuid4())})
        with self.assertRaisesRegex(ValueError, "标签"):
            handle(controller, "paired_capture", {
                **message, "trialId": str(uuid.uuid4()), "label": 0, "role": "training",
            })

    def test_right_context_and_hardware_marker(self):
        fs = 250
        onset = 100
        trial = str(uuid.uuid4())
        with tempfile.TemporaryDirectory() as directory:
            writer = Mock(directory=Path(directory), session_id="session")
            session = PairedSession(writer, SimpleNamespace(lead_names=["P3","P4","Oz","Pz"], sample_rate_hz=fs))
            controller = object.__new__(DeviceGatewayController)
            controller.session_id = "session"
            controller._session_writer, controller._reader_stop = writer, Event()
            controller.card_trigger, controller.paired = Mock(), session
            controller.card_trigger.mark.return_value = {"markerSampleIndex": onset}
            marker = dict(sessionId="session", trialId=trial, markerType="stimulus_start")
            with self.assertRaisesRegex(ValueError, "协议"):
                controller.card_stimulus_onset(dict(marker, pairedProtocol=LEGACY_VERSION))
            controller.card_trigger.mark.assert_not_called()
            controller.card_stimulus_onset(dict(marker, pairedProtocol=VERSION))
            raw = np.random.default_rng(318).normal(size=(701, 4))
            def feed(first, end):
                session.observe(SimpleNamespace(first_sample_index=first, transport_gap_suspected=False,
                                block=SimpleNamespace(channels=raw[first:end].T)))
            feed(0, 699)  # TRIG+599 is still missing, so the right margin is incomplete.
            waiting = Event()
            wait = session.condition.wait
            def mark_wait(timeout=None):
                waiting.set()
                return wait(timeout)
            message = dict(marker, count=2, label=0, role="game")
            with patch.object(session.condition, "wait", mark_wait), ThreadPoolExecutor(1) as pool:
                future = pool.submit(handle, controller, "paired_capture", message)
                self.assertTrue(waiting.wait(1))
                self.assertFalse(future.done())
                self.assertFalse(session.pending)
                feed(699, 700)
                actual = future.result(2)["scores"]
            feed(700, 701)  # Later packets cannot change the captured decision or archive.
            handle(controller, "paired_commit", message)
            segment = raw[50:700]
            expected = [sosfiltfilt(sos, segment-segment[0], axis=0)[100:600] for sos in session.filters]
            np.testing.assert_allclose(actual["FBCCA"], scores(expected, fs, 2)["FBCCA"])
            with np.load(session.dir / (trial+".npz")) as saved:
                record = json.loads(str(saved["meta"]))
                self.assertEqual(record["windows"], {"main": [150, 650]})
                self.assertEqual(set(record["scores"]), {MAIN_SCORE_KEY})
                self.assertEqual(set(saved.files), {"raw", MAIN_SCORE_KEY, "meta"})
                np.testing.assert_array_equal(saved["raw"], segment)
                np.testing.assert_allclose(saved[MAIN_SCORE_KEY], expected[0])

    def test_online_fbcca_and_independent_replay(self):
        rng=np.random.default_rng(825)
        leads=["P4","TRIG","Pz","Oz","P3"]
        for legacy, count in ((False,2), (False,4), (True,2), (True,4)):
            with self.subTest(count=count, legacy=legacy), tempfile.TemporaryDirectory() as directory:
                sid=str(uuid.uuid4())
                writer=SessionWriter(Path(directory),sid,dict(lead_names=leads,sample_rate_hz=250,channel_count=5),"test",1)
                session=PairedSession(writer,SimpleNamespace(lead_names=leads,sample_rate_hz=250))
                stream=EegStreamBuffer(5,250,100)
                stream_samples=[]
                for ordinal in range(2 * count):
                    label=ordinal%count
                    f=FREQUENCIES[count][label]
                    t=(np.arange(800)-100)/250
                    wave=np.sin(2*np.pi*f*t[:,None]+np.arange(4)*.3)+.35*np.sin(4*np.pi*f*t[:,None]+np.arange(4)*.5)
                    block=np.zeros((800,5),dtype="<f4")
                    block[:,[0,2,3,4]]=wave+rng.normal(0,.13,wave.shape)
                    block[100,1]=1
                    stream_samples.append(block[:,[4,0,3,2]].astype(float))
                    trial=str(uuid.uuid4())
                    onset=ordinal*800+100
                    writer.write_marker(dict(pairedProtocol=LEGACY_VERSION if legacy else VERSION,trialId=trial,markerSampleIndex=onset,alignmentSource="7110-TRIG"))
                    for i in range(0,800,100):
                        payload=block[i:i+100].tobytes()
                        frame=LegacyFrameParser(4096).feed(b"\xAA\x05"+struct.pack("<HI",500,len(payload))+payload+b"\x55")[0]
                        chunk=stream.ingest(frame,(ordinal*800+i)*4000000)
                        writer.write_eeg_chunk(chunk)
                        session.observe(chunk)
                        stream.pop()
                    role = "test" if ordinal < count else "game"
                    if legacy:
                        # Recreate the previous on-disk schema, including both causal analysis offsets.
                        segment = stream_samples[-1][50:700]
                        old_banks = dict(legacy_epochs(segment, 250, design(250)))
                        old_scores = {k: scores(v, 250, count) for k, v in old_banks.items()}
                        result = old_scores["main_filter_first"]
                        record = dict(protocol=LEGACY_VERSION, trialId=trial, committed=True, trigger=onset,
                                      rawStart=onset-50, rawEnd=onset+600, appearance="card-face", role=role,
                                      frequencies=FREQUENCIES[count], phaseRad=np.pi/2, label=label,
                                      windows={"main":[onset+50,onset+550], "control":[onset+35,onset+535]},
                                      scores=old_scores, onlineScores=result, gameChoices={"FBCCA":game_choice(result["FBCCA"])})
                        np.savez(session.dir/(trial+".npz"), meta=json.dumps(record), raw=segment,
                                 **{key: banks[0] for key, banks in old_banks.items()})
                        writer.write_decision(record)
                    else:
                        result = session.capture(trial, onset, count, label, role, "card-face")
                        session.commit(trial)
                    self.assertEqual(set(result), {"FBCCA"})
                    self.assertEqual(int(np.argmax(result["FBCCA"])), label)
                    self.assertEqual(game_choice(result["FBCCA"]), label)
                writer.complete()
                fs,rows,_,_,banks=load_windows(writer.directory)
                if legacy:
                    uninterrupted=legacy_filtered(np.concatenate(stream_samples),design(fs))
                    for index in (0, count - 1, count):
                        start,stop=rows[index]["rawStart"],rows[index]["rawEnd"]
                        np.testing.assert_allclose(banks[index],[b[start:stop] for b in uninterrupted],atol=1e-10)
                else:
                    self.assertTrue(all(bank is None for bank in banks))
                    self.assertTrue(all(set(row["windows"]) == {"main"} for row in rows))
                report=replay(writer.directory)
                self.assertEqual(report["verifiedTrials"], 2 * count)
                self.assertEqual(len(report["confusion"]), 12 if legacy else 2)
                self.assertTrue(all(group.endswith("/FBCCA") for group in report["confusion"]))
                for matrix in report["confusion"].values():
                    np.testing.assert_array_equal(matrix,np.column_stack((np.eye(count),np.zeros(count))))

                # Previous paired recordings may reference a missing personal
                # model, with archived scores for both decoders.
                if not legacy:
                    continue
                decisions = writer.directory / "decisions.jsonl"
                for row in rows:
                    self.assertNotIn("modelId", row)
                    row["modelId"] = "previous/session-without-model-files"
                    row["onlineScores"]["eTRCA"] = [0] * count
                    row["gameChoices"]["eTRCA"] = None
                    for stored in row["scores"].values():
                        stored["eTRCA"] = [0] * count
                decisions.write_text(
                    "".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8"
                )
                self.assertEqual(replay(writer.directory), report)
