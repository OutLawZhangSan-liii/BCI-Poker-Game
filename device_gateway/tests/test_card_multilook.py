import json
import struct
import tempfile
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace

import numpy as np

from device_gateway.frame_parser import LegacyFrameParser
from device_gateway.paired_protocol import (FREQUENCIES, MULTI_VERSION, PairedSession,
                                            confirmed_target, handle, sample)
from device_gateway.replay_paired import replay
from device_gateway.session_writer import SessionWriter
from device_gateway.stream import EegStreamBuffer


class CardMultiWindowTests(unittest.TestCase):
    def test_weak_flips_and_single_peaks(self):
        for weak in ([.20, .01], [.70,.67], [0.,0.], [np.nan,.3]):
            self.assertIsNone(confirmed_target(weak,weak,False))
        self.assertIsNone(confirmed_target(None, [.8,.1], False))
        self.assertIsNone(confirmed_target([.8,.1],[.1,.9],False))
        self.assertIsNone(confirmed_target([.28,.1],[.8,.1],False))
        self.assertIsNone(confirmed_target([.8,.1],[.70,.67],True))
        self.assertEqual(confirmed_target([.8,.1],[.1,.9],True),1)
        self.assertIsNone(confirmed_target([.5,.20],[.56,.2],False))
        self.assertEqual(confirmed_target([.5,.20],[.56,.2],True),0)

    def test_online_prefixes_save_and_replay(self):
        for fs,count in ((250,2),(1000,4)):
            with self.subTest(fs=fs,count=count), tempfile.TemporaryDirectory() as tmp:
                sid = str(uuid.uuid4())
                leads = ["P3","P4","Oz","Pz","TRIG"]
                props = dict(lead_names=leads,sample_rate_hz=fs,channel_count=len(leads))
                writer = SessionWriter(Path(tmp),sid,props,"test",1)
                session = PairedSession(writer,SimpleNamespace(**props))
                controller = SimpleNamespace(_session_writer=writer, _reader_stop=SimpleNamespace(is_set=lambda:False),
                                             card_trigger=object(),paired=session)
                packet = fs // 10
                stream = EegStreamBuffer(5,fs,packet)
                cursor = 0
                for label in (count-1,None):
                    trial = str(uuid.uuid4())
                    onset = cursor + sample(.4,fs)
                    duration = 1.25 if label is not None else 2.
                    valid = sample(.2,fs) + sample(duration,fs)
                    length = onset-cursor+valid+sample(.2,fs)
                    block = np.zeros((((length+packet-1)//packet)*packet,5),dtype="<f4")
                    block[onset-cursor,4] = 1
                    if label is not None:
                        freq = FREQUENCIES[count][label]
                        t = np.arange(len(block))[:,None]/fs
                        block[:,:4] = (np.sin(2*np.pi*freq*t+np.arange(4)*.2)
                                       + .35*np.cos(4*np.pi*freq*t+np.arange(4)*.3))
                    for i in range(0,len(block),packet):
                        samples = block[i:i+packet]
                        payload = samples.tobytes()
                        frame = LegacyFrameParser(8192).feed(b"\xAA\x05"+struct.pack("<HI",samples.size,len(payload))+payload+b"\x55")[0]
                        chunk = stream.ingest(frame,round((cursor+i+len(samples))*1e9/fs))
                        writer.write_eeg_chunk(chunk)
                        session.observe(chunk)
                        stream.pop()
                    # Only packets through the deciding look are available.
                    writer.write_marker(dict(pairedProtocol=MULTI_VERSION,trialId=trial,
                                             markerSampleIndex=onset,alignmentSource="7110-TRIG"))
                    controller.paired_onset = (trial,onset,MULTI_VERSION)
                    msg = dict(sessionId=sid,trialId=trial,count=count,label=0,role="game")
                    result = handle(controller,"paired_capture",msg)
                    self.assertEqual(result["choices"]["FBCCA"],label)
                    self.assertEqual(result["windowEndMs"],1000*valid/fs)
                    handle(controller,"paired_commit",msg)
                    with np.load(session.dir/(trial+".npz")) as archive:
                        row = json.loads(str(archive["meta"]))
                        self.assertEqual(len(row["looks"]),2 if label is not None else 5)
                        self.assertEqual(row["rawEnd"],cursor+length)
                    cursor += len(block)
                writer.complete()
                report = replay(writer.directory)
                self.assertEqual(report["verifiedTrials"],2)
                matrix = next(iter(report["confusion"].values()))
                self.assertEqual((matrix[0][-1],matrix[0][count-1]),(1,1))
