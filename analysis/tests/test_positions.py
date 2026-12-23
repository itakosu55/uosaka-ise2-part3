from collections.abc import Sequence

import numpy as np
import pytest

from arrivals import Analysis, AnalysisError, SpeakerArrivals, load_signals
from positions import Room, load_room, locate

SIGNALS = load_signals()
SOUND_SPEED = 343.4
ROOM = Room(
    {1: (150, 0, 100), 2: (0, 480, 116), 3: (0, 0, 77), 4: (150, 480, 100)},
    (75, 240, 71),
)
PLACES = [(13, 240, 71), (2, 354, 93), (110, 330, 71), (72, 90, 36)]
PLAYBACK = {1: 0.004, 2: -0.021, 3: 0.013, 4: 0.030}
SPEAKER_PPM = {1: 12.0, 2: -18.0, 3: 5.0, 4: 25.0}
STAY_SEC = 20.0
MOVE_SEC = 3.0


def record(
    places: Sequence[tuple[float, float, float]],
    *,
    angles: Sequence[float] = (1.4,),
    channels: int = 2,
    start: float = 0.0,
    ppm: float = 0.0,
    music_from: float = 5.0,
    blocked: Sequence[tuple[int, int, int]] = (),
    late: Sequence[tuple[int, float, float]] = (),
    missing: Sequence[int] = (),
    room: Room = ROOM,
    noise_sec: float = 1e-5,
    seed: int = 0,
) -> list[Analysis]:
    """places に順に置いた端末の、マイクごとの検出結果を作る。

    blocked は、直接音が遮られて反射が届く (場所, マイク, スピーカー)。
    late は、途中から届くのが遅れる (スピーカー, 遅れ始める時刻, 遅れの秒数)。
    """
    rng = np.random.default_rng(seed)
    duration = len(places) * (STAY_SEC + MOVE_SEC)
    results = []
    for channel in range(channels):
        speakers = {}
        for speaker in SIGNALS.speakers:
            if speaker.id in missing:
                continue
            times = []
            for k in range(int((start + duration) / SIGNALS.period_sec) + 1):
                clock = 1 + SPEAKER_PPM[speaker.id] * 1e-6
                played = (speaker.slot_sec + k * SIGNALS.period_sec) / clock
                played += PLAYBACK[speaker.id]
                index, since = divmod(played - start, STAY_SEC + MOVE_SEC)
                if played < max(start, music_from) or index >= len(places):
                    continue
                index = int(index)
                x, y, z = places[index]
                if channels == 2:
                    side = (channel - 0.5) * 16
                    angle = angles[index % len(angles)]
                    x, y = x + side * np.cos(angle), y + side * np.sin(angle)
                distance = np.linalg.norm(
                    np.subtract((x, y, z), room.speakers[speaker.id])
                )
                if since > STAY_SEC and len(set(places)) > 1:  # 移動中
                    distance += rng.uniform(20, 300)
                if (index, channel, speaker.id) in blocked:
                    distance += 150
                heard = played + distance / 100 / SOUND_SPEED - start
                heard += sum(d for i, t, d in late if i == speaker.id and played >= t)
                times.append(heard * (1 + ppm * 1e-6) + rng.normal(0, noise_sec))
            # 鳴り始める前に、雑音を拾った検出
            ghosts = [music_from - start - 3.3] if music_from - start > 4 else []
            speakers[speaker.id] = SpeakerArrivals(
                speaker.id,
                observed=len(times),
                times=np.array(ghosts + times),
                amplitude=0.1,
                peak_to_noise=100.0,
                strongest_lag_sec=0.0,
                offset_sec=0.0,
                drift_ppm=0.0,
                scatter_sec=0.0,
            )
        results.append(Analysis(48000, duration, speakers))
    return results


def reference(count: int = len(PLACES), **options) -> list[Analysis]:
    options = {"ppm": 15.0, "seed": 9} | options
    room = options.get("room", ROOM)
    return record([room.reference] * count, **options)


def errors_cm(spots, places=PLACES) -> list[float]:
    assert len(spots) == len(places)
    return [
        float(np.hypot(*np.subtract(s.position, p)[:2]))
        for s, p in zip(spots, places, strict=True)
    ]


def heights(places=PLACES) -> list[float]:
    return [z for _, _, z in places]


@pytest.mark.parametrize("channels", [1, 2])
def test_every_place_is_found(channels):
    moving = record(PLACES, channels=channels, ppm=-20, angles=[1.4, -0.3, 3.0, 2.0])

    spots = locate(
        reference(channels=channels), moving, ROOM, SIGNALS, SOUND_SPEED, heights()
    )

    assert max(errors_cm(spots)) < 1.5
    assert [s.position[2] for s in spots] == heights()
    assert all(s.direct == s.observations == 4 * channels for s in spots)
    for i, spot in enumerate(spots):
        begin = max(5, i * (STAY_SEC + MOVE_SEC))
        assert spot.start_sec == pytest.approx(begin, abs=2)
        assert spot.end_sec == pytest.approx((i + 1) * STAY_SEC + i * MOVE_SEC, abs=2.5)


@pytest.mark.parametrize("start", [-2.2, 0.4, 3.1])
def test_recordings_need_not_start_together(start):
    """鳴り始めが両方に入っていれば、録音開始が数秒違っていてもよい。"""
    options = {"music_from": 7.0}
    moving = record(PLACES, start=max(start, 0), **options)
    fixed = reference(start=max(-start, 0), **options)

    spots = locate(fixed, moving, ROOM, SIGNALS, SOUND_SPEED, heights())

    assert max(errors_cm(spots)) < 1.5


def test_recordings_started_while_playing():
    moving = record(PLACES, start=100.3, music_from=0, ppm=-20)
    fixed = reference(start=100, music_from=0)

    spots = locate(fixed, moving, ROOM, SIGNALS, SOUND_SPEED, heights())

    assert max(errors_cm(spots)) < 1.5


def test_blocked_direct_sound():
    """場所ごとに 2 組、直接音が遮られて 1.5 m 長い反射だけが届く。"""
    blocked = [(0, 1, 1), (0, 0, 3), (1, 0, 3), (1, 0, 4)]
    blocked += [(2, 0, 4), (2, 1, 1), (3, 1, 3), (3, 0, 2)]
    moving = record(PLACES, blocked=blocked)

    spots = locate(reference(), moving, ROOM, SIGNALS, SOUND_SPEED, heights())

    assert max(errors_cm(spots)) < 5
    assert [s.direct for s in spots] == [6, 6, 6, 6]


def test_playback_falls_behind():
    """2 台のスピーカーの再生が、置いている間と移動中に突然遅れる。"""
    late = [(4, 33.0, 192 / 48000), (4, 67.5, 1152 / 48000), (2, 52.0, 0.004)]

    spots = locate(
        reference(late=late),
        record(PLACES, late=late),
        ROOM,
        SIGNALS,
        SOUND_SPEED,
        heights(),
    )

    assert max(errors_cm(spots)) < 1.5
    assert all(s.direct == s.observations == 8 for s in spots)


@pytest.mark.parametrize("speaker", [1, 2, 3, 4])
def test_reference_never_hears_direct_sound(speaker):
    """基準端末には、1 台の音が最初から最後まで 1.5 m 長い反射でしか届かない。"""
    blocked = [(i, c, speaker) for i in range(len(PLACES)) for c in (0, 1)]

    spots = locate(
        reference(blocked=blocked),
        record(PLACES),
        ROOM,
        SIGNALS,
        SOUND_SPEED,
        heights(),
    )

    assert max(errors_cm(spots)) < 3


def test_reference_blocked_for_a_while():
    """基準端末の前を 12 秒間だけ遮られても、再生が遅れたとはみなさない。"""
    late = [(4, 29.0, 0.0044), (4, 41.0, -0.0044)]

    spots = locate(
        reference(late=late), record(PLACES), ROOM, SIGNALS, SOUND_SPEED, heights()
    )

    assert max(errors_cm(spots)) < 1.5


def test_short_disturbance_does_not_split_a_place():
    """2 か所目の途中で、1 周期だけすべての検出が乱れる。"""
    rng = np.random.default_rng(4)
    moving = record(PLACES)
    for analysis in moving:
        for speaker in analysis.speakers.values():
            disturbed = np.abs(speaker.times - 33) < 0.75
            speaker.times[disturbed] += rng.uniform(-0.03, 0.03, disturbed.sum())

    spots = locate(reference(), moving, ROOM, SIGNALS, SOUND_SPEED, heights())

    assert max(errors_cm(spots)) < 1.5


def test_wrong_height_shifts_place_near_speakers():
    """高さを省くと基準端末と同じとみなす。低い場所に置いた 4 か所目だけがずれる。"""
    places = [(13, 240, 71), (40, 300, 71), (110, 330, 71), (72, 90, 36)]

    spots = locate(reference(), record(places), ROOM, SIGNALS, SOUND_SPEED)

    errors = errors_cm(spots, places)
    assert max(errors[:3]) < 2
    assert errors[3] > 5


def test_classroom_with_one_missing_speaker():
    room = Room(
        {1: (0, 0, 120), 2: (800, 0, 120), 3: (800, 1000, 120), 4: (0, 1000, 120)},
        (400, 500, 75),
    )
    places = [(130, 210, 75), (690, 820, 75), (400, 90, 75)]
    moving = record(places, room=room, missing=[2], noise_sec=3e-5)

    spots = locate(reference(3, room=room), moving, room, SIGNALS, SOUND_SPEED)

    assert max(errors_cm(spots, places)) < 5


def test_single_place():
    spots = locate(reference(1), record(PLACES[:1]), ROOM, SIGNALS, SOUND_SPEED, [71.0])

    assert errors_cm(spots, PLACES[:1])[0] < 1.5


def test_number_of_heights_must_match():
    with pytest.raises(AnalysisError, match="4 か所"):
        locate(reference(), record(PLACES), ROOM, SIGNALS, SOUND_SPEED, [71, 93])


def test_always_moving():
    rng = np.random.default_rng(3)
    places = [(x, y, 71) for x, y in rng.uniform([0, 0], [150, 480], (4, 2))]
    moving = record(places)
    for analysis in moving:
        for speaker in analysis.speakers.values():
            speaker.times[:] += rng.uniform(0, 0.005, len(speaker.times))

    with pytest.raises(AnalysisError, match="置かれていた区間"):
        locate(reference(), moving, ROOM, SIGNALS, SOUND_SPEED)


def test_swapped_recordings():
    with pytest.raises(AnalysisError, match="逆に指定"):
        locate(record(PLACES), reference(), ROOM, SIGNALS, SOUND_SPEED)


def test_two_common_speakers_are_not_enough():
    with pytest.raises(AnalysisError, match="2 台"):
        locate(
            reference(missing=[1]),
            record(PLACES, missing=[2]),
            ROOM,
            SIGNALS,
            SOUND_SPEED,
        )


def test_place_with_too_few_speakers_has_no_position():
    """3 か所目だけ、スピーカー 1 と 2 が聞こえない。"""
    moving = record(PLACES)
    for analysis in moving:
        for i in (1, 2):
            old = analysis.speakers[i]
            quiet = (old.times > 45) & (old.times < 69)
            analysis.speakers[i] = SpeakerArrivals(
                **{**vars(old), "times": old.times[~quiet]}
            )

    spots = locate(reference(), moving, ROOM, SIGNALS, SOUND_SPEED, heights())

    assert [s.position is None for s in spots] == [False, False, True, False]
    solved = [s for s in spots if s.position]
    assert max(errors_cm(solved, [PLACES[i] for i in (0, 1, 3)])) < 1.5


@pytest.mark.parametrize(
    "text",
    [
        "not json",
        "[]",
        '{"speakers": {"1": [0, 0]}, "reference": [0, 0, 0]}',
        '{"speakers": {"a": [0, 0, 0]}, "reference": [0, 0, 0]}',
        '{"speakers": {"1": [0, 0, 0], "2": [1, 0, 0], "3": [0, 1, 0]}}',
        '{"speakers": {"1": [0, 0, 0], "2": [1, 0, 0]}, "reference": [0, 0, 0]}',
    ],
)
def test_broken_room(tmp_path, text):
    path = tmp_path / "room.json"
    path.write_text(text, encoding="utf-8")

    with pytest.raises(AnalysisError):
        load_room(path)
