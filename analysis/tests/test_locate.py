import json
from xml.etree import ElementTree

import numpy as np
import pytest
from scipy.io import wavfile

from analyze import speed_of_sound
from arrivals import load_signals
from locate import analyze_channels, main
from tests.synth import synthesize

SIGNALS = load_signals()
RATE = 48000
SPEAKERS = {1: (300, 0, 100), 2: (0, 400, 100), 3: (0, 0, 80), 4: (300, 400, 100)}
CENTER = (150, 200, 70)
PLACES = [(60, 110, 70), (230, 310, 70)]
PLAYBACK = {1: 0.0, 2: 0.012, 3: -0.006, 4: 0.021}
STAY_SEC = 12


def stereo(places: list[tuple[int, int, int]]) -> np.ndarray:
    """places に 12 秒ずつ置いた端末の録音。マイクは縦に 15 cm 離れている。"""
    channels = []
    for side in (-7.5, 7.5):
        parts = []
        for index, (x, y, z) in enumerate(places):
            delays = {
                i: PLAYBACK[i]
                + float(np.linalg.norm(np.subtract((x, y + side, z), p)))
                / 100
                / speed_of_sound(20)
                for i, p in SPEAKERS.items()
            }
            whole = synthesize(
                SIGNALS, delays, duration=STAY_SEC * len(places), noise_rms=0.003
            )
            parts.append(whole[index * STAY_SEC * RATE :][: STAY_SEC * RATE])
        channels.append(np.concatenate(parts))
    return np.stack(channels, axis=1).astype(np.float32)


@pytest.fixture(scope="module")
def arguments(tmp_path_factory) -> list[str]:
    folder = tmp_path_factory.mktemp("recordings")
    wavfile.write(folder / "center.wav", RATE, stereo([CENTER] * len(PLACES)))
    wavfile.write(folder / "moving.wav", RATE, stereo(PLACES))
    room = {"speakers": SPEAKERS, "reference": CENTER}
    (folder / "room.json").write_text(json.dumps(room), encoding="utf-8")
    return [
        str(folder / "moving.wav"),
        "--reference",
        str(folder / "center.wav"),
        "--room",
        str(folder / "room.json"),
    ]


def test_json_and_map(tmp_path, capsys, arguments):
    path = tmp_path / "map.svg"

    assert main([*arguments, "--json", "--map", str(path)]) == 0

    spots = json.loads(capsys.readouterr().out)["spots"]
    assert len(spots) == len(PLACES)
    for spot, place in zip(spots, PLACES, strict=True):
        assert spot["positionCm"] == pytest.approx(place, abs=2)
        assert spot["direct"] == spot["observations"] == 8
    drawing = ElementTree.parse(path).getroot()
    circles = drawing.findall("{http://www.w3.org/2000/svg}circle")
    # 縦の値が大きい場所ほど、図の上に描く
    assert [float(c.get("cy")) for c in circles] == sorted(
        (float(c.get("cy")) for c in circles), reverse=True
    )
    assert len(circles) == len(PLACES)


def test_table(capsys, arguments):
    assert main([*arguments, "--heights", "70", "70"]) == 0

    out = capsys.readouterr().out
    assert "8/8" in out


def test_errors_are_short(tmp_path, capsys, arguments):
    for extra in (
        ["--heights", "70", "70", "70"],
        ["--room", str(tmp_path / "none.json")],
        ["--reference", str(tmp_path / "none.wav")],
        ["--map", str(tmp_path / "none" / "map.svg")],
    ):
        assert main([*arguments, *extra]) == 1
        assert capsys.readouterr().err.startswith("エラー")


def test_duplicated_channel_is_one_microphone(tmp_path):
    one = stereo([CENTER])[:, 0]
    path = tmp_path / "a.wav"
    wavfile.write(path, RATE, np.stack([one, one], axis=1))

    assert len(analyze_channels(path, SIGNALS)) == 1
