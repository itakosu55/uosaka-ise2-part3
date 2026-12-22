"""録音から、各スピーカーの音の到達時刻を求める。

1. 上昇・下降チャープそれぞれとの相互相関を取り、包絡線を作る。
2. 1 周期ごとに折りたたみ、「上昇・上昇・下降・下降」の並びからスピーカーを特定する。
3. 機種や向きによる周波数ごとの強弱をならし、ピークを細くする。高い音が弱いままだと
   ピークが太くなり、時刻が決まらない。
4. 周期ごとに、しきい値を超えた最初のピークを到達時刻とする。壁などの反射は直接音より
   遅れて届くので、最大のピークではなく最初のピークを選ぶ。
5. 直線を当てはめて時計の進み方の違いを取り除き、録音の中央の時点での値にそろえる。
"""

import json
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from scipy.fft import next_fast_len
from scipy.ndimage import uniform_filter1d
from scipy.signal import oaconvolve
from scipy.stats import theilslopes

SIGNALS_PATH = Path(__file__).resolve().parent.parent / "signals.json"

# 予定時刻の前後で音を探す幅。教室の端から端まで (約 13 m) の 37 ms と、再生のズレを含む。
SEARCH_SEC = 0.1
# 探す範囲の直前で、雑音の大きさを測る幅。
NOISE_SEC = 0.08
# 検出に必要な、包絡線のピークと雑音の中央値との比。
MIN_PEAK_TO_NOISE = 5.0
# 最大のピークに対する、最初のピークの最小の比。小さいほど弱い直接音を拾えるが、
# 小さすぎると、大きいピークの脇の偽のピークや雑音を拾う。
FIRST_PEAK_RATIO = 0.2
# 最大のピークからさかのぼって、最初のピークを探す幅。直接音と最大の反射との経路の差
# (約 7 m) にあたる。話し声などの一瞬の大きな音を、直接音と間違えにくくする。
LOOKBACK_SEC = 0.02
# 強弱をならすと、ピークの直前に小さい「肩」ができることがある。この時間だけ後ろまでの
# 最大値に対して、この比より小さいピークは肩とみなす。
SHOULDER_SEC = 0.0004
SHOULDER_RATIO = 0.5
# 周波数ごとの強弱を測る幅。狭いと、短い反射による細かい強弱まで打ち消そうとして、
# 直接音より前に偽のピークができる。
EQUALIZER_SMOOTHING_HZ = 2000.0
# 使う帯域の両端を滑らかに 0 にする幅。広いほど、ピークの両脇の偽のピークが小さくなる。
BAND_TAPER_HZ = 1800.0
# 到達時刻を読む刻みを、元のサンプルの何分の 1 にするか。
UPSAMPLING = 4
# 折りたたみの刻みの数と、そこで音があるとみなす中央値との比。
FOLD_BINS = 300
MIN_FOLD_RATIO = 2.0
# 最も大きい音に対する、ほかの音の最小の比 (-60 dB)。無音の区間の計算誤差を拾わないため。
MIN_RELATIVE_LEVEL = 1e-3
# 時計の進み方を推定するのに必要な周期の数。これより短い録音では補正しない。
MIN_PERIODS_FOR_DRIFT = 5


class AnalysisError(Exception):
    """録音から到達時刻を求められない。"""


@dataclass(frozen=True)
class Speaker:
    id: int
    slot_sec: float
    start_hz: float
    end_hz: float

    @property
    def sweep(self) -> tuple[float, float]:
        return (self.start_hz, self.end_hz)


@dataclass(frozen=True)
class Signals:
    period_sec: float
    chirp_sec: float
    fade_sec: float
    speakers: tuple[Speaker, ...]


@dataclass(frozen=True)
class SpeakerArrivals:
    """1 台のスピーカーの検出結果。時刻は録音の先頭からの秒数。"""

    speaker_id: int
    observed: int  # 音が入っているはずの周期の数
    times: np.ndarray  # 検出できた周期の到達時刻
    amplitude: float  # 最も大きい到達音の振幅の中央値 (最大振幅を 1 とする)
    peak_to_noise: float
    strongest_lag_sec: float  # 最大のピークの、最初のピークからの遅れの中央値
    offset_sec: float  # 録音の中央の時点での、予定時刻からのズレ
    drift_ppm: float | None
    scatter_sec: float  # 直線からのばらつき (標準偏差に相当)


@dataclass(frozen=True)
class Analysis:
    rate: int
    duration_sec: float
    speakers: dict[int, SpeakerArrivals]
    warnings: list[str] = field(default_factory=list)


def load_signals(path: Path = SIGNALS_PATH) -> Signals:
    raw = json.loads(path.read_text(encoding="utf-8"))
    return Signals(
        period_sec=raw["periodSec"],
        chirp_sec=raw["chirpSec"],
        fade_sec=raw["fadeSec"],
        speakers=tuple(
            Speaker(s["id"], s["slotSec"], s["startHz"], s["endHz"])
            for s in raw["speakers"]
        ),
    )


def chirp_at(t: np.ndarray, sweep: tuple[float, float], signals: Signals) -> np.ndarray:
    """時刻 t (秒) でのチャープの値。虚部が web/app/lib/dsp.ts の波形 (振幅 1) にあたる。"""
    start_hz, end_hz = sweep
    duration, fade = signals.chirp_sec, signals.fade_sec
    phase = 2 * np.pi * (start_hz * t + (end_hz - start_hz) / duration * t * t / 2)
    edge = np.clip(np.minimum(t, duration - t) / fade, 0, 1)
    return (1 - np.cos(np.pi * edge)) / 2 * np.exp(1j * phase)


def matched_envelope(
    samples: np.ndarray, rate: int, sweep: tuple[float, float], signals: Signals
) -> np.ndarray:
    """各サンプルからチャープが始まるとしたときの、チャープの振幅の推定値。"""
    template = chirp_at(
        np.arange(round(signals.chirp_sec * rate)) / rate, sweep, signals
    )
    template *= 2 / np.sum(np.abs(template) ** 2)
    kernel = np.conj(template[::-1]).astype(np.complex64)
    return np.abs(oaconvolve(samples, kernel, mode="valid"))


def analyze(samples: np.ndarray, rate: int, signals: Signals) -> Analysis:
    """1 チャンネルの録音 (最大振幅 1) を解析する。"""
    samples = np.asarray(samples, dtype=np.float32)
    duration = len(samples) / rate
    # 4 台の音が、探す範囲ごと必ず 1 回は入る長さ
    shortest = signals.period_sec + signals.chirp_sec + 2 * SEARCH_SEC + NOISE_SEC
    if duration < shortest:
        raise AnalysisError(
            f"録音が短すぎます ({duration:.2f} 秒)。{shortest:.2f} 秒以上必要です"
        )
    if rate < 2 * max(max(s.sweep) for s in signals.speakers):
        raise AnalysisError(f"サンプリング周波数 {rate} Hz が低すぎます")

    envelopes = {
        sweep: matched_envelope(samples, rate, sweep, signals)
        for sweep in {s.sweep for s in signals.speakers}
    }
    origin, found = _identify_speakers(envelopes, rate, signals)

    speakers = {}
    for speaker in found:
        result = _measure(
            samples, envelopes[speaker.sweep], rate, origin, speaker, signals
        )
        if result is not None:
            speakers[speaker.id] = result
    analysis = Analysis(rate, duration, speakers)
    analysis.warnings.extend(_warnings(samples, analysis, signals))
    return analysis


def time_differences(
    target: Analysis, reference: Analysis | None = None
) -> dict[int, float]:
    """最も番号の小さいスピーカーを 0 とした、到達時刻の差 (秒)。

    そのままではスピーカーごとの再生のズレを含む。同時に録音した基準端末の結果を渡すと、
    ズレが打ち消され、2 台の端末の位置の違いによる分だけが残る。
    """
    offsets = {i: s.offset_sec for i, s in target.speakers.items()}
    if reference is not None:
        offsets = {
            i: offset - reference.speakers[i].offset_sec
            for i, offset in offsets.items()
            if i in reference.speakers
        }
    if not offsets:
        return {}
    base = offsets[min(offsets)]
    return {i: offsets[i] - base for i in sorted(offsets)}


def _identify_speakers(
    envelopes: dict[tuple[float, float], np.ndarray], rate: int, signals: Signals
) -> tuple[float, list[Speaker]]:
    """周期の始まりの時刻と、音が聞こえるスピーカーを求める。"""
    period = signals.period_sec
    folded = {k: _fold(env, rate, period) for k, env in envelopes.items()}
    centers = (np.arange(FOLD_BINS) + 0.5) * period / FOLD_BINS

    loudest = max(folded, key=lambda k: folded[k].max())
    least = MIN_RELATIVE_LEVEL * folded[loudest].max()
    floors = {k: max(least, MIN_FOLD_RATIO * np.median(f)) for k, f in folded.items()}
    if folded[loudest].max() <= floors[loudest]:
        raise AnalysisError("スピーカーの音が見つかりません")
    loudest_at = centers[folded[loudest].argmax()]

    # 最も大きい音がどのスピーカーかを順に仮定し、ほかの音の並びが最もよく合うものを選ぶ
    candidates = []
    for assumed in (s for s in signals.speakers if s.sweep == loudest):
        origin = loudest_at - assumed.slot_sec
        lags = {}
        for speaker in signals.speakers:
            lag = (centers - origin - speaker.slot_sec + period / 2) % period
            lag -= period / 2
            near = np.abs(lag) <= SEARCH_SEC
            own = np.where(near, folded[speaker.sweep], 0)
            others = [f[near].max() for k, f in folded.items() if k != speaker.sweep]
            if own.max() > max(floors[speaker.sweep], *others):
                lags[speaker] = lag[own.argmax()]
        candidates.append((origin, lags))

    most = max(len(lags) for _, lags in candidates)
    best = [c for c in candidates if len(c[1]) == most]
    if len(best) > 1:
        raise AnalysisError(
            "聞こえる音が少なく、どのスピーカーの音かを特定できません "
            f"(聞こえた音は {most} 台分)"
        )
    origin, lags = best[0]
    return origin + (min(lags.values()) + max(lags.values())) / 2, list(lags)


def _fold(envelope: np.ndarray, rate: int, period: float) -> np.ndarray:
    """包絡線を 1 周期に折りたたみ、刻みごとの最大値を周期の間で平均する。"""
    width = int(rate * period / FOLD_BINS)
    count = len(envelope) // width
    peaks = envelope[: count * width].reshape(count, width).max(axis=1)
    phase = ((np.arange(count) + 0.5) * width / rate / period) % 1
    index = (phase * FOLD_BINS).astype(int)
    total = np.bincount(index, weights=peaks, minlength=FOLD_BINS)
    return total / np.maximum(np.bincount(index, minlength=FOLD_BINS), 1)


def _measure(
    samples: np.ndarray,
    envelope: np.ndarray,
    rate: int,
    origin: float,
    speaker: Speaker,
    signals: Signals,
) -> SpeakerArrivals | None:
    search, noise_length = round(SEARCH_SEC * rate), round(NOISE_SEC * rate)
    start = (origin + speaker.slot_sec) % signals.period_sec
    schedule = np.arange(start, len(envelope) / rate, signals.period_sec)
    lows = np.round(schedule * rate).astype(int) - search
    inside = (lows >= noise_length) & (lows + 2 * search < len(envelope))
    schedule, lows = schedule[inside], lows[inside]
    if len(lows) == 0:
        return None

    # 各行は、探す範囲の noise_length だけ前から始まる
    begins = lows - noise_length
    width = noise_length + 2 * search + 1
    sharpened = _equalize(samples, rate, begins, width, noise_length, speaker, signals)
    split = noise_length * UPSAMPLING
    fine_rate = rate * UPSAMPLING
    rows = []
    for scheduled, begin, row in zip(schedule, begins, sharpened, strict=True):
        noise = float(np.median(row[:split]))
        window = row[split:]
        floor = max(MIN_PEAK_TO_NOISE * noise, float(row[:split].max()))
        first = _first_peak(window, floor, fine_rate)
        if first is None:
            continue
        position, height = first
        rows.append(
            (
                scheduled,
                begin / rate + (split + position) / fine_rate,
                envelope[begin + noise_length : begin + width].max(),
                height / max(noise, 1e-12),
                max(0.0, int(window.argmax()) - position) / fine_rate,
            )
        )
    if not rows:
        return None

    scheduled, times, amplitude, ratio, lag = np.array(rows).T
    deviation = times - scheduled
    slope = 0.0
    if len(rows) >= MIN_PERIODS_FOR_DRIFT:
        slope = float(theilslopes(deviation, scheduled).slope)
    at_middle = deviation - slope * (scheduled - len(samples) / rate / 2)
    # 予定時刻の起点は録音ごとに違うが、全スピーカーに共通なので差を取ると消える
    offset = float(np.median(at_middle))
    return SpeakerArrivals(
        speaker_id=speaker.id,
        observed=len(lows),
        times=times,
        amplitude=float(np.median(amplitude)),
        peak_to_noise=float(np.median(ratio)),
        strongest_lag_sec=float(np.median(lag)),
        offset_sec=offset,
        drift_ppm=slope * 1e6 if len(rows) >= MIN_PERIODS_FOR_DRIFT else None,
        scatter_sec=float(1.4826 * np.median(np.abs(at_middle - offset))),
    )


def _equalize(
    samples: np.ndarray,
    rate: int,
    begins: np.ndarray,
    width: int,
    noise_length: int,
    speaker: Speaker,
    signals: Signals,
) -> np.ndarray:
    """begins から width サンプル分の包絡線を、周波数ごとの強弱をならして求める。

    強弱は全周期の平均から求める。雑音に埋もれた帯域は、持ち上げずに弱める。
    """
    chirp_length = round(signals.chirp_sec * rate)
    size = next_fast_len(width + chirp_length, real=True)
    frequencies = np.fft.rfftfreq(size, 1 / rate)
    template = chirp_at(np.arange(chirp_length) / rate, speaker.sweep, signals).imag
    reference = np.fft.rfft(template, size)

    segments = np.stack([samples[b : b + width + chirp_length] for b in begins])
    received = np.fft.rfft(segments, size)
    noise = np.fft.rfft(segments[:, :noise_length], size)
    step = rate / size
    smooth = max(1, round(EQUALIZER_SMOOTHING_HZ / step))

    def power(spectra: np.ndarray) -> np.ndarray:
        return uniform_filter1d(np.mean(np.abs(spectra) ** 2, axis=0), smooth)

    noise_power = power(noise) * segments.shape[1] / noise_length
    signal_power = np.maximum(power(received) - noise_power, 0)

    low, high = sorted(speaker.sweep)
    edge = np.minimum(frequencies - low, high - frequencies) / BAND_TAPER_HZ
    band = np.sin(np.pi / 2 * np.clip(edge, 0, 1)) ** 2
    total = signal_power + noise_power
    gain = band * np.sqrt(signal_power) / np.where(total > 0, total, 1)

    # 正の周波数だけを逆変換すると、絶対値が包絡線になる。後ろを 0 で埋めると刻みが細かくなる
    phase = np.conj(reference) / np.maximum(np.abs(reference), 1e-12)
    fine_size, fine_width = size * UPSAMPLING, width * UPSAMPLING
    return np.stack(
        [
            np.abs(np.fft.ifft(r * phase * gain, fine_size))[:fine_width]
            for r in received
        ]
    )


def _first_peak(
    window: np.ndarray, floor: float, rate: int
) -> tuple[float, float] | None:
    """条件を満たす最初の極大の位置 (小数点以下は放物線で補間) と高さ。"""
    middle = window[1:-1]
    threshold = max(floor, FIRST_PEAK_RATIO * float(window.max()))
    is_peak = (middle >= threshold) & (middle > window[:-2]) & (middle >= window[2:])
    peaks = np.flatnonzero(is_peak) + 1
    peaks = peaks[peaks >= window.argmax() - LOOKBACK_SEC * rate]
    ahead = round(SHOULDER_SEC * rate)
    peaks = [
        i for i in peaks if window[i] >= SHOULDER_RATIO * window[i : i + ahead].max()
    ]
    if len(peaks) == 0:
        return None
    i = int(peaks[0])
    before, height, after = (float(v) for v in window[i - 1 : i + 2])
    shift = (before - after) / (2 * (before - 2 * height + after))
    return i + shift, height - (before - after) * shift / 4


def _warnings(samples: np.ndarray, analysis: Analysis, signals: Signals) -> list[str]:
    warnings = []
    clipped = int(np.count_nonzero(np.abs(samples) >= 0.999))
    if clipped > len(samples) * 1e-5:
        warnings.append(f"音が大きすぎて {clipped} サンプルが振り切れています")
    missing = [s.id for s in signals.speakers if s.id not in analysis.speakers]
    if missing:
        ids = ", ".join(map(str, missing))
        warnings.append(f"スピーカー {ids} の音が見つかりません")
    for i, s in analysis.speakers.items():
        if len(s.times) < s.observed * 0.8:
            warnings.append(
                f"スピーカー {i} は {s.observed} 回中 {len(s.times)} 回しか検出できていません"
            )
        if s.scatter_sec > 0.3e-3:
            warnings.append(
                f"スピーカー {i} の到達時刻のばらつきが大きくなっています "
                f"({s.scatter_sec * 1e3:.2f} ms)"
            )
    return warnings
