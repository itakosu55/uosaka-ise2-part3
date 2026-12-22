"""試験用に、教室で録音した音を合成する。"""

from collections.abc import Mapping, Sequence

import numpy as np

from arrivals import Signals, chirp_at

Echo = tuple[float, float]  # (直接音からの遅れ 秒, 直接音に対する振幅の比)


def synthesize(
    signals: Signals,
    delays: Mapping[int, float],
    *,
    rate: int = 48000,
    duration: float = 12.0,
    amplitudes: Mapping[int, float] | None = None,
    echoes: Mapping[int, Sequence[Echo]] | None = None,
    speaker_ppm: Mapping[int, float] | None = None,
    recorder_ppm: float = 0.0,
    noise_rms: float = 0.0,
    seed: int = 0,
) -> np.ndarray:
    """delays[i] は、スピーカー i の最初の予定時刻からの遅れ (秒)。

    音の波形は、サンプルの刻みに丸めず、任意の時刻に置く。
    recorder_ppm が正なら録音側の時計が、speaker_ppm が正ならスピーカー側の時計が速い。
    """
    count = round(duration * rate)
    out = np.random.default_rng(seed).normal(0, noise_rms, count)
    actual_rate = rate * (1 + recorder_ppm * 1e-6)
    for speaker in signals.speakers:
        if speaker.id not in delays:
            continue
        clock = 1 + (speaker_ppm or {}).get(speaker.id, 0.0) * 1e-6
        gain = (amplitudes or {}).get(speaker.id, 0.1)
        for k in range(-1, int(duration / signals.period_sec) + 2):
            played = (speaker.slot_sec + k * signals.period_sec) / clock
            for lag, ratio in [(0.0, 1.0), *(echoes or {}).get(speaker.id, ())]:
                begin = played + delays[speaker.id] + lag
                first = max(0, int(np.ceil(begin * actual_rate)))
                last = min(
                    count, int((begin + signals.chirp_sec / clock) * actual_rate)
                )
                if first >= last:
                    continue
                t = (np.arange(first, last) / actual_rate - begin) * clock
                out[first:last] += (
                    gain * ratio * chirp_at(t, speaker.sweep, signals).imag
                )
    return out
