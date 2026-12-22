import itertools

import numpy as np
import pytest
from scipy.signal import butter, lfilter

from arrivals import AnalysisError, analyze, load_signals, time_differences
from tests.synth import synthesize

SIGNALS = load_signals()
SOUND_SPEED = 343.4
DELAYS = {1: 0.0201234, 2: 0.0123456, 3: 0.0309876, 4: 0.0154321}


def expected(delays: dict[int, float]) -> dict[int, float]:
    base = delays[min(delays)]
    return {i: d - base for i, d in delays.items()}


def assert_close(actual: dict[int, float], wanted: dict[int, float], cm: float) -> None:
    assert actual.keys() == wanted.keys()
    for i, sec in wanted.items():
        assert actual[i] == pytest.approx(sec, abs=cm / 100 / SOUND_SPEED), i


@pytest.mark.parametrize("rate", [44100, 48000])
def test_noise_free(rate):
    result = analyze(synthesize(SIGNALS, DELAYS, rate=rate), rate, SIGNALS)

    assert_close(time_differences(result), expected(DELAYS), cm=0.1)
    assert result.warnings == []
    for speaker in result.speakers.values():
        assert speaker.amplitude == pytest.approx(0.1, rel=0.02)
        assert len(speaker.times) == speaker.observed


def worst_error_cm(result) -> float:
    """1 回ごとの到達時刻の誤差のうち、最も大きいもの。"""
    errors = []
    for speaker in SIGNALS.speakers:
        cycle = result.speakers[speaker.id].times - speaker.slot_sec
        lag = (cycle - DELAYS[speaker.id] + 0.75) % 1.5 - 0.75
        errors.append(np.abs(lag).max())
    return max(errors) * SOUND_SPEED * 100


def test_arrival_times_are_absolute():
    result = analyze(synthesize(SIGNALS, DELAYS), 48000, SIGNALS)

    assert worst_error_cm(result) < 0.2


@pytest.mark.parametrize("start", [0.0, 0.3, 0.7, 1.1, 1.4])
def test_two_second_recording_from_any_phase(start):
    delays = {i: d + start for i, d in DELAYS.items()}
    samples = synthesize(SIGNALS, delays, duration=2.0, noise_rms=0.01)

    result = analyze(samples, 48000, SIGNALS)

    assert_close(time_differences(result), expected(DELAYS), cm=2)
    assert all(s.drift_ppm is None for s in result.speakers.values())


@pytest.mark.parametrize("seed", range(3))
def test_noise_louder_than_signal(seed):
    # 音の実効値 0.07 に対し、雑音は 6 dB 大きい
    samples = synthesize(SIGNALS, DELAYS, noise_rms=0.14, seed=seed)

    result = analyze(samples, 48000, SIGNALS)

    assert_close(time_differences(result), expected(DELAYS), cm=5)


def test_first_peak_wins_over_louder_echoes():
    echoes = {
        1: [(0.0012, 1.5), (0.004, 0.8)],
        2: [(0.0008, 1.2)],
        3: [(0.0030, 1.8)],
        4: [(0.0005, 1.0), (0.010, 1.4)],
    }
    samples = synthesize(SIGNALS, DELAYS, echoes=echoes, noise_rms=0.02)

    result = analyze(samples, 48000, SIGNALS)

    assert_close(time_differences(result), expected(DELAYS), cm=3)
    assert result.speakers[3].strongest_lag_sec == pytest.approx(0.003, abs=1e-4)


@pytest.mark.parametrize("level", [0.25, 0.4])
def test_weak_direct_sound_before_narrowband_echoes(level):
    """向きの悪いスマホの実録音で見られた形。

    直接音は弱いが広い帯域を持ち、後から来る反射は 4 kHz 付近だけが強い。
    """
    samples = synthesize(SIGNALS, {i: DELAYS[i] for i in (2, 3, 4)}, noise_rms=0.001)
    samples += synthesize(SIGNALS, {1: DELAYS[1]}, amplitudes={1: 0.1 * level})
    b, a = butter(1, [3200, 4800], "band", fs=48000)
    for lag, ratio in [(0.0014, 1.0), (0.0072, 2.0), (0.0110, 1.6)]:
        echo = synthesize(SIGNALS, {1: DELAYS[1] + lag})
        samples += ratio * lfilter(b, a, echo)

    result = analyze(samples, 48000, SIGNALS)

    assert_close(time_differences(result), expected(DELAYS), cm=3)


@pytest.mark.parametrize("lag", [0.00025, 0.0004])
def test_close_echo_does_not_shift_arrival(lag):
    """机などの近い反射があると、強弱をならしたときにピークの直前に肩ができる。"""
    echoes = {i: [(lag, 0.8)] for i in DELAYS}
    samples = synthesize(SIGNALS, DELAYS, echoes=echoes, noise_rms=0.0005)

    assert worst_error_cm(analyze(samples, 48000, SIGNALS)) < 2


def test_bursts_like_speech_before_arrival():
    """話し声のような短い音が、直接音の 40 ms 前に毎回入る。"""
    rng = np.random.default_rng(0)
    samples = synthesize(SIGNALS, DELAYS, noise_rms=0.0005)
    b, a = butter(2, [1500, 7000], "band", fs=48000)
    burst = np.hanning(960)
    for speaker, k in itertools.product(SIGNALS.speakers, range(7)):
        at = DELAYS[speaker.id] + speaker.slot_sec + (k + 0.96) * 1.5 + 0.02
        begin = round(at * 48000)
        samples[begin : begin + 960] += burst * lfilter(b, a, rng.normal(size=960))

    assert worst_error_cm(analyze(samples, 48000, SIGNALS)) < 2


@pytest.mark.parametrize("missing", [1, 2, 3, 4])
def test_one_missing_speaker_is_named(missing):
    delays = {i: d for i, d in DELAYS.items() if i != missing}
    samples = synthesize(SIGNALS, delays, noise_rms=0.01)

    result = analyze(samples, 48000, SIGNALS)

    assert_close(time_differences(result), expected(delays), cm=1)
    assert any(f"スピーカー {missing} の" in w for w in result.warnings)


@pytest.mark.parametrize("pair", [(1, 2), (3, 4), (1, 4), (2, 3)])
def test_two_speakers_with_unique_spacing(pair):
    delays = {i: DELAYS[i] for i in pair}

    result = analyze(synthesize(SIGNALS, delays, noise_rms=0.01), 48000, SIGNALS)

    assert_close(time_differences(result), expected(delays), cm=1)


@pytest.mark.parametrize("ids", [(1, 3), (2, 4), (1,), (4,)])
def test_unidentifiable_speakers_are_rejected(ids):
    samples = synthesize(SIGNALS, {i: DELAYS[i] for i in ids}, noise_rms=0.01)

    with pytest.raises(AnalysisError, match="特定できません"):
        analyze(samples, 48000, SIGNALS)


def test_quiet_far_speaker_next_to_loud_one():
    amplitudes = {1: 0.5, 2: 0.01, 3: 0.5, 4: 0.01}
    samples = synthesize(SIGNALS, DELAYS, amplitudes=amplitudes, noise_rms=0.003)

    result = analyze(samples, 48000, SIGNALS)

    assert_close(time_differences(result), expected(DELAYS), cm=1)


@pytest.mark.parametrize("seed", range(5))
def test_noise_only(seed):
    samples = np.random.default_rng(seed).normal(0, 0.1, 48000 * 6)

    with pytest.raises(AnalysisError):
        analyze(samples, 48000, SIGNALS)


def test_silence_and_short_recording():
    with pytest.raises(AnalysisError, match="見つかりません"):
        analyze(np.zeros(48000 * 6), 48000, SIGNALS)
    with pytest.raises(AnalysisError, match="短すぎます"):
        analyze(np.zeros(48000), 48000, SIGNALS)


def test_clipping_is_reported():
    samples = np.clip(synthesize(SIGNALS, DELAYS) * 30, -1, 1)

    assert any("振り切れ" in w for w in analyze(samples, 48000, SIGNALS).warnings)


def test_reference_cancels_playback_offsets_and_clocks():
    corners = {1: (0, 0), 2: (10, 0), 3: (10, 8), 4: (0, 8)}
    playback = {1: 0.0, 2: 0.0021, 3: -0.0034, 4: 0.0480}
    speaker_ppm = {1: 12.0, 2: -18.0, 3: 5.0, 4: 25.0}

    def record(position, start, recorder_ppm, rate, seed):
        flight = {
            i: float(np.hypot(*np.subtract(position, corner))) / SOUND_SPEED
            for i, corner in corners.items()
        }
        samples = synthesize(
            SIGNALS,
            {i: start + playback[i] + flight[i] for i in corners},
            rate=rate,
            duration=30.0,
            speaker_ppm=speaker_ppm,
            recorder_ppm=recorder_ppm,
            noise_rms=0.02,
            seed=seed,
        )
        return analyze(samples, rate, SIGNALS), flight

    target, target_flight = record((2.5, 6.1), 0.9, 40.0, 44100, 1)
    reference, reference_flight = record((5, 4), 0.9, -35.0, 48000, 2)

    wanted = expected({i: target_flight[i] - reference_flight[i] for i in corners})
    assert_close(time_differences(target, reference), wanted, cm=1)
    assert target.speakers[1].drift_ppm == pytest.approx(40 - 12, abs=1)


def test_differences_use_only_common_speakers():
    without = [
        analyze(
            synthesize(SIGNALS, {i: d for i, d in DELAYS.items() if i != missing}),
            48000,
            SIGNALS,
        )
        for missing in (1, 3)
    ]

    for target, reference in itertools.permutations(without):
        assert_close(time_differences(target, reference), {2: 0, 4: 0}, cm=0.1)
