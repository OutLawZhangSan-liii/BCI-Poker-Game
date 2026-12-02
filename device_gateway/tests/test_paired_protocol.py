import struct
import tempfile
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from scipy.signal import sosfreqz
from device_gateway.frame_parser import LegacyFrameParser
from device_gateway.paired_filters import design
from device_gateway.paired_protocol import FREQUENCIES, VERSION, PairedSession, filtered, game_choice
from device_gateway.replay_paired import load_windows, replay
from device_gateway.session_writer import SessionWriter
from device_gateway.stream import EegStreamBuffer


class PairedProtocolTests(unittest.TestCase):
    def test_game_rejects_indistinct_scores(self):
        self.assertIsNone(game_choice([.1, .095]))
        self.assertIsNone(game_choice([-.1, -.2]))
        self.assertEqual(game_choice([.2, .8, -.2, .1]), 1)

    def test_filter_edges(self):
        for fs in (250,256,1000):
            notch,broad,_=design(fs)
            h=sosfreqz(notch,worN=[48,50,52],fs=fs)[1]
            np.testing.assert_allclose(abs(h)**2,[.5,0,.5],atol=1e-8)
            np.testing.assert_allclose(abs(sosfreqz(broad,worN=[6.,32.],fs=fs)[1])**2,.5,atol=1e-8)

    def test_online_training_and_independent_replay(self):
        rng=np.random.default_rng(825)
        leads=["P4","TRIG","Pz","Oz","P3"]
        for count in (2,4):
            with self.subTest(count=count), tempfile.TemporaryDirectory() as directory:
                sid=str(uuid.uuid4())
                writer=SessionWriter(Path(directory),sid,dict(lead_names=leads,sample_rate_hz=250,channel_count=5),"test",1)
                session=PairedSession(writer,SimpleNamespace(lead_names=leads,sample_rate_hz=250))
                stream=EegStreamBuffer(5,250,100)
                training=str(uuid.uuid4())
                model=None
                stream_samples=[]
                for ordinal in range(60+count):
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
                    writer.write_marker(dict(pairedProtocol=VERSION,trialId=trial,markerSampleIndex=onset,alignmentSource="7110-TRIG"))
                    for i in range(0,800,100):
                        payload=block[i:i+100].tobytes()
                        frame=LegacyFrameParser(4096).feed(b"\xAA\x05"+struct.pack("<HI",500,len(payload))+payload+b"\x55")[0]
                        chunk=stream.ingest(frame,(ordinal*800+i)*4000000)
                        writer.write_eeg_chunk(chunk)
                        session.observe(chunk)
                        stream.pop()
                    training_phase=ordinal<60
                    result=session.capture(trial,onset,count,label,"training" if training_phase else "test",
                                           training if training_phase else None,model,"card-face")
                    for values in result.values():
                        self.assertEqual(int(np.argmax(values)),label)
                    session.commit(trial)
                    if ordinal==59:
                        model=session.fit(training,count,"card-face")
                        session.models.clear()  # Exercise disk loading in the independent tests.
                    if not training_phase:
                        self.assertEqual(set(result),{"FBCCA","eTRCA"})
                writer.complete()
                fs,rows,_,_,banks=load_windows(writer.directory)
                uninterrupted=filtered(np.concatenate(stream_samples),design(fs))
                for index in (0,59,60):
                    start,stop=rows[index]["rawStart"],rows[index]["rawEnd"]
                    np.testing.assert_allclose(banks[index],[b[start:stop] for b in uninterrupted],atol=1e-10)
                report=replay(writer.directory)
                self.assertEqual(report["verifiedTrials"],60+count)
                self.assertEqual(len(report["confusion"]),12)
                for matrix in report["confusion"].values():
                    np.testing.assert_array_equal(matrix,np.column_stack((np.eye(count),np.zeros(count))))
