import json
import shutil
import subprocess

import numpy as np
import pytest
from scipy.io import wavfile

from analyze import main, read_audio
from arrivals import AnalysisError, load_signals
from tests.synth import synthesize

SIGNALS = load_signals()
DELAYS = {1: 0.020, 2: 0.012, 3: 0.031, 4: 0.015}


@pytest.fixture(scope="module")
def samples():
    return synthesize(SIGNALS, DELAYS, duration=6.0, noise_rms=0.005)


@pytest.mark.parametrize(
    ("dtype", "scale", "zero"),
    [("uint8", 127, 128), ("int16", 32767, 0), ("int32", 2**31 - 1, 0)],
)
def test_integer_wav_is_scaled_to_one(tmp_path, dtype, scale, zero):
    wave = np.array([0.0, 0.5, -0.5, 1.0, -1.0])
    path = tmp_path / "a.wav"
    wavfile.write(path, 48000, np.round(wave * scale + zero).astype(dtype))

    data, rate = read_audio(path)

    assert rate == 48000
    assert data == pytest.approx(wave, abs=0.01)


def test_channel_selection(tmp_path):
    path = tmp_path / "a.wav"
    wavfile.write(path, 48000, np.array([[0.1, 0.2], [0.3, 0.4]], dtype=np.float32))

    assert read_audio(path, 1)[0] == pytest.approx([0.2, 0.4])
    with pytest.raises(AnalysisError, match="チャンネル 2"):
        read_audio(path, 2)


def test_json_output(tmp_path, capsys, samples):
    path = tmp_path / "a.wav"
    wavfile.write(path, 48000, samples.astype(np.float32))

    assert main([str(path), "--reference", str(path), "--json"]) == 0

    output = json.loads(capsys.readouterr().out)
    assert [s["id"] for s in output["target"]["speakers"]] == [1, 2, 3, 4]
    assert [d["sec"] for d in output["timeDifferences"]] == [0, 0, 0, 0]


def test_table_output(tmp_path, capsys, samples):
    path = tmp_path / "a.wav"
    wavfile.write(path, 48000, samples.astype(np.float32))

    assert main([str(path)]) == 0

    out = capsys.readouterr().out
    assert "再生のズレを含む" in out
    assert "-8.0" in out  # スピーカー 2 は 1 より 8 ms 早い


def test_errors_are_short(tmp_path, capsys):
    broken = tmp_path / "broken.wav"
    broken.write_bytes(b"not audio")

    for path in (broken, tmp_path / "none.wav"):
        assert main([str(path)]) == 1
        assert capsys.readouterr().err.startswith("エラー")


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg がない")
def test_compressed_audio(tmp_path, capsys, samples):
    wav, m4a = tmp_path / "a.wav", tmp_path / "a.m4a"
    wavfile.write(wav, 48000, samples.astype(np.float32))
    subprocess.run(
        ["ffmpeg", "-v", "error", "-i", wav, "-c:a", "aac", "-b:a", "128k", m4a],
        check=True,
    )

    assert main([str(m4a), "--json"]) == 0

    output = json.loads(capsys.readouterr().out)
    for difference in output["timeDifferences"]:
        wanted = DELAYS[difference["id"]] - DELAYS[1]
        assert difference["sec"] == pytest.approx(wanted, abs=3e-5)
