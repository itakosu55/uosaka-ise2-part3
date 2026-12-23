"""基準端末と、置き場所を変えながら録音した端末の録音から、置いた場所を求める。

1. 基準端末の録音から、各スピーカーの再生のズレと時計の進み方を求める。再生が途中で突然
   ずれたときは、ずれた時刻と大きさも求める。
2. それを差し引き、もう 1 台に音が届いた時刻を、周期ごとの距離に直す。
3. 距離が変わらない区間を、1 か所に置かれていた時間とみなす。
4. すべての場所を、録音開始の差などと一緒に最小二乗法で求める。直接音が遮られると反射を
   拾って長く見えるので、計算より長い観測の影響は小さくする。

長さの単位はすべて cm。ステレオ録音では 2 つのマイクを別々に使い、端末の中心を求める。
"""

import json
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from scipy.optimize import least_squares
from scipy.stats import theilslopes

from arrivals import Analysis, AnalysisError, Signals

Point = tuple[float, float, float]

# 1 周期での距離の変化がこれより小さければ、端末は動いていない。
STILL_CM = 3.0
# 続けて置かれた 2 つの区間の距離の違いがこれより小さければ、同じ場所とみなす。
SAME_PLACE_CM = 5.0
# 動いていない、または同じ場所と判断するのに必要な、条件を満たす観測の割合と数。
# 一部のマイクだけが、直接音と反射の間で行き来することがある。
MIN_AGREEMENT = 0.6
MIN_AGREEING = 3
# 1 か所に置かれていたとみなす最短の時間。
MIN_STAY_SEC = 6.0
# 直接音とみなすまとまりの幅と、その区間の観測に占める最小の割合。
CLUSTER_CM = 9.0
MIN_CLUSTER_RATIO = 0.15
# スマホの 2 つのマイクの間隔と、その機種による違い。
MIC_SPACING_CM = 15.0
MIC_SPACING_SPREAD_CM = 3.0
# 距離の誤差の目安。これより大きく外れた観測ほど、影響を小さくする。
ERROR_CM = 3.0
# 計算との差がこれより大きい観測は、直接音ではないとみなす。
OUTLIER_CM = 15.0
# 時計の進み方を求めるのに必要な、スピーカーごとの検出の数。
MIN_DETECTIONS = 5
# 基準端末で、距離が中央値の近くにそろうべき検出の割合。動かした端末ではこれを下回る。
MIN_STEADY_RATIO = 0.5
# 再生の突然のズレを探すときに、前後で比べる検出の数と、ズレとみなす最小の大きさ。端末の処理が
# 間に合わないと、再生がまとまった単位 (48 kHz で 192 サンプルなら 1.4 m) で遅れる。
STEP_DETECTIONS = 5
MIN_STEP_CM = 30.0
# ズレとみなすのに必要な、前後それぞれの値にそろう検出の割合。
MIN_STEP_AGREEMENT = 0.8
# スピーカーに囲まれた範囲の外側で、位置を探す幅の割合。
SEARCH_MARGIN = 0.15


@dataclass(frozen=True)
class Room:
    speakers: dict[int, Point]
    reference: Point


@dataclass(frozen=True)
class Spot:
    """端末が置かれていた 1 か所。"""

    start_sec: float  # 置き場所を変えた端末の録音での時刻
    end_sec: float
    # 高さは求めずに、与えられた値を使う。聞こえるスピーカーが 3 台未満なら None
    position: Point | None
    observations: int  # スピーカーとマイクの組の数
    direct: int  # そのうち、求めた位置と合ったものの数


def load_room(path: Path) -> Room:
    def point(value: object) -> Point:
        x, y, z = value
        return (float(x), float(y), float(z))

    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        room = Room(
            {int(i): point(p) for i, p in raw["speakers"].items()},
            point(raw["reference"]),
        )
    except OSError as error:
        raise AnalysisError(f"部屋の設定を読めません: {error.strerror}") from None
    except (ValueError, TypeError, KeyError, AttributeError) as error:
        raise AnalysisError(f"部屋の設定の形式が違います ({error!r})") from None
    if len(room.speakers) < 3:
        raise AnalysisError("位置を求めるには、3 台以上のスピーカーの位置が必要です")
    return room


def locate(
    reference: Sequence[Analysis],
    moving: Sequence[Analysis],
    room: Room,
    signals: Signals,
    sound_speed: float,
    heights: Sequence[float] = (),
) -> list[Spot]:
    """置いた場所を時刻の順に返す。

    reference と moving は、同時に始めた録音のチャンネルごとの解析結果。sound_speed は m/s。
    heights は、置いた場所ごとの端末の高さ。1 つなら全部の場所に使い、空なら基準端末と
    同じとする。
    """
    ids = [
        s.id
        for s in signals.speakers
        if s.id in room.speakers
        and all(
            s.id in a.speakers and len(a.speakers[s.id].times) >= MIN_DETECTIONS
            for a in (reference[0], moving[0])
        )
    ]
    if len(ids) < 3:
        raise AnalysisError(
            "2 つの録音に共通して聞こえるスピーカーが足りません "
            f"({len(ids)} 台。3 台以上必要です)"
        )
    known, times, distances = _distances(
        reference, moving, ids, signals, sound_speed * 100
    )
    steady = np.isfinite(known[0])
    if np.count_nonzero(steady) < 3:
        raise AnalysisError(
            "基準端末に届く音の時刻が安定していません。基準端末を動かしたか、"
            "2 つの録音を逆に指定した可能性があります"
        )
    ids = [i for i, ok in zip(ids, steady, strict=True) if ok]
    known, times, distances = (
        known[:, steady],
        times[..., steady],
        distances[..., steady],
    )
    stays, drift = _find_stays(times, distances, signals.period_sec)
    if not stays:
        raise AnalysisError(
            f"端末が {MIN_STAY_SEC:.0f} 秒以上置かれていた区間が見つかりません"
        )
    if not heights:
        heights = [room.reference[2]]
    if len(heights) == 1:
        heights = [heights[0]] * len(stays)
    if len(heights) != len(stays):
        found = ", ".join(
            f"{np.nanmin(times[s]):.0f}-{np.nanmax(times[s]):.0f} 秒" for s in stays
        )
        raise AnalysisError(
            f"高さが {len(heights)} 個ありますが、置かれていた場所は "
            f"{len(stays)} か所でした ({found})"
        )

    corrected = distances - drift * times
    observed = np.array([_direct_distances(corrected[s]) for s in stays])
    audible = np.isfinite(observed).any(axis=1).sum(axis=1)
    solvable = np.flatnonzero(audible >= 3)
    if len(solvable) == 0:
        raise AnalysisError("どの場所でも、聞こえるスピーカーが 3 台未満でした")
    solver = _Solver(
        np.array([room.speakers[i] for i in ids]),
        np.array(room.reference),
        np.array(heights, dtype=float)[solvable],
        known,
        observed[solvable],
    )
    solution = solver.solve()
    places = solver.unpack(solution).places
    errors = solver.errors(solution)

    spots = []
    for index, stay in enumerate(stays):
        position, direct = None, 0
        if index in solvable:
            row = int(np.searchsorted(solvable, index))
            position = (*map(float, places[row]), float(heights[index]))
            direct = int(np.count_nonzero(np.abs(errors[row]) < OUTLIER_CM))
        spots.append(
            Spot(
                start_sec=float(np.nanmin(times[stay])),
                end_sec=float(np.nanmax(times[stay])),
                position=position,
                observations=int(np.isfinite(observed[index]).sum()),
                direct=direct,
            )
        )
    return spots


def _distances(
    reference: Sequence[Analysis],
    moving: Sequence[Analysis],
    ids: list[int],
    signals: Signals,
    speed: float,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """基準端末のマイク 1 に届いた時刻を 0 とした、各マイクへの距離を求める。

    戻り値は、基準端末の距離 [マイク, スピーカー] と、もう 1 台の到達時刻 (秒) および
    距離 [周期, マイク, スピーカー]。検出できなかったところは NaN。もう 1 台の距離には、
    全スピーカーに共通のズレ (録音開始の差) が残る。
    """
    period = signals.period_sec

    def center(values: np.ndarray) -> float:
        angle = np.angle(np.mean(np.exp(2j * np.pi * values / period)))
        return float(angle * period / (2 * np.pi))

    def wrap(values: np.ndarray) -> np.ndarray:
        return (values + period / 2) % period - period / 2

    def detected(analysis: Analysis, i: int) -> np.ndarray:
        speaker = analysis.speakers.get(i)
        return speaker.times if speaker is not None else np.empty(0)

    # 鳴り始めが両方に入っていれば、録音開始の差が分かる。再生中に録り始めたなら 0 に近い。
    # 時計の進み方の違いにだけ効くので、1 周期ほど違っても結果はほとんど変わらない
    lead = np.median(
        [
            _first_steady(detected(moving[0], i), period)
            - _first_steady(detected(reference[0], i), period)
            for i in ids
        ]
    )

    known = np.full((len(reference), len(ids)), np.nan)
    phases = []
    steps = {}
    for column, i in enumerate(ids):
        channels = [detected(a, i) for a in reference]
        steps[i] = _playback_steps(
            channels[0], detected(moving[0], i) - lead, period, speed
        )
        channels = [_remove_steps(t, t, steps[i]) for t in channels]
        slope = np.median(
            [_clock_slope(t, period) for t in channels if len(t) >= MIN_DETECTIONS]
        )
        phase = center(channels[0] * (1 - slope))
        for channel, t in enumerate(channels):
            if len(t) < MIN_DETECTIONS:
                continue
            values = wrap(t * (1 - slope) - phase) * speed
            near = np.abs(values - np.median(values)) < CLUSTER_CM
            if np.mean(near) >= MIN_STEADY_RATIO:
                known[channel, column] = _earliest(values)
        phases.append((slope, phase))

    slots = {s.id: s.slot_sec for s in signals.speakers}
    origin = center(np.concatenate([detected(moving[0], i) - slots[i] for i in ids]))
    frames = int(moving[0].duration_sec / period) + 2
    times = np.full((frames, len(moving), len(ids)), np.nan)
    delays = np.full_like(times, np.nan)
    for channel, analysis in enumerate(moving):
        for column, (i, (slope, phase)) in enumerate(zip(ids, phases, strict=True)):
            t = detected(analysis, i)
            frame = np.round((t - slots[i] - origin) / period).astype(int) + 1
            inside = (frame >= 0) & (frame < frames)
            frame, t = frame[inside], t[inside]
            times[frame, channel, column] = t
            t = _remove_steps(t, t - lead, steps[i])
            delays[frame, channel, column] = t - slope * (t - lead) - phase
    delays = wrap(delays - center(delays[np.isfinite(delays)]))
    return known, times, delays * speed


def _first_steady(times: np.ndarray, period: float) -> float:
    """音が鳴り始めた時刻。鳴る前の雑音を拾った検出は、間隔が周期と合わないので飛ばす。"""
    steady = np.abs(np.diff(times) - period) < 1e-3
    both = np.flatnonzero(steady[:-1] & steady[1:])
    return float(times[both[0]] if len(both) else times[0])


def _lateness(times: np.ndarray, period: float) -> np.ndarray:
    return times - period * np.round((times - times[0]) / period)


def _clock_slope(times: np.ndarray, period: float) -> float:
    return float(theilslopes(_lateness(times, period), times).slope)


def _playback_steps(
    fixed: np.ndarray, moving: np.ndarray, period: float, speed: float
) -> list[tuple[float, float]]:
    """1 台のスピーカーの再生が突然ずれた時刻と、ズレの大きさ (秒)。

    fixed は基準端末、moving はもう 1 台の到達時刻で、どちらも基準端末の録音での時刻。
    """
    count = STEP_DETECTIONS
    if len(fixed) < 2 * count:
        return []
    lateness = _lateness(fixed, period)
    # 近い検出どうしで比べた変化の中央値は、突然のズレの影響をほとんど受けない
    slope = np.median(
        (lateness[count:] - lateness[:-count]) / (fixed[count:] - fixed[:-count])
    )

    def change(times: np.ndarray, at: float, count: int) -> tuple[float, float]:
        """時刻 at の前後での到達時刻の変化と、前後それぞれの値にそろう検出の割合。"""
        split = np.searchsorted(times, at)
        near = times[max(0, split - count) : split + count]
        if min(split, len(times) - split) < count:
            return 0.0, 0.0
        late = _lateness(near, period) - slope * near
        before, after = np.median(late[:count]), np.median(late[count:])
        spread = np.abs(late - np.repeat([before, after], count))
        return float(after - before), float(np.mean(spread * speed < CLUSTER_CM))

    steps = []
    candidates = []
    for at in [*(fixed - period / 2), np.inf]:
        size, agreement = change(fixed, at, count)
        if abs(size) * speed >= MIN_STEP_CM and agreement >= MIN_STEP_AGREEMENT:
            candidates.append((agreement, at, size))
        elif candidates:
            _, at, size = max(candidates)
            candidates = []
            # 移動の前後を含みにくいように、もう 1 台では短い間だけを比べる
            seen, steady = change(moving, at, MIN_AGREEING)
            if steady >= MIN_STEP_AGREEMENT:
                # そこで変わっていなければ、基準端末の前が一時的に遮られただけ
                confirmed = abs(seen - size) < abs(size) / 2
            else:
                # 移動中で確かめられない。処理が間に合わずに起きるのは、遅れる向きのズレだけ
                confirmed = size > 0
            if confirmed:
                steps.append((float(at), size))
    return steps


def _remove_steps(
    times: np.ndarray, at: np.ndarray, steps: list[tuple[float, float]]
) -> np.ndarray:
    return times - sum(size * (at >= when) for when, size in steps)


def _earliest(values: np.ndarray) -> float:
    """直接音の距離。反射は必ず長くなるので、最も短いまとまりの中央値を選ぶ。"""
    values = np.sort(values[np.isfinite(values)])
    enough = max(2, MIN_CLUSTER_RATIO * len(values))
    for value in values:
        cluster = values[(values >= value) & (values <= value + CLUSTER_CM)]
        if len(cluster) >= enough:
            return float(np.median(cluster))
    return np.nan


def _direct_distances(distances: np.ndarray) -> np.ndarray:
    return np.apply_along_axis(_earliest, 0, distances)


def _agree(differences: np.ndarray, tolerance: float) -> bool:
    differences = differences[np.isfinite(differences)]
    close = np.count_nonzero(np.abs(differences) < tolerance)
    return close >= max(MIN_AGREEING, MIN_AGREEMENT * len(differences))


def _find_stays(
    times: np.ndarray, distances: np.ndarray, period: float
) -> tuple[list[slice], float]:
    """端末が動いていない区間 (周期の範囲) と、2 台の端末の時計のズレ (cm/秒) を求める。"""
    # ほとんどの周期では動いていないので、隣の周期との差の中央値が時計のズレになる
    steps = np.diff(distances, axis=0) / period
    if not np.isfinite(steps).any():
        return [], 0.0
    drift = float(np.nanmedian(steps))
    corrected = distances - drift * times

    runs: list[slice] = []
    start = 0
    for frame in range(1, len(corrected) + 1):
        if frame < len(corrected) and _agree(
            corrected[frame] - corrected[frame - 1], STILL_CM
        ):
            continue
        if frame - start >= 2:
            runs.append(slice(start, frame))
        start = frame

    # 一瞬の雑音で途切れた区間をつなぐ
    stays: list[slice] = []
    for run in runs:
        if stays:
            before = _direct_distances(corrected[stays[-1]])
            if _agree(_direct_distances(corrected[run]) - before, SAME_PLACE_CM):
                stays[-1] = slice(stays[-1].start, run.stop)
                continue
        stays.append(run)
    stays = [s for s in stays if (s.stop - s.start - 1) * period >= MIN_STAY_SEC]

    slopes = []
    for stay in stays:
        a, b = np.triu_indices(stay.stop - stay.start, 3)
        d, t = distances[stay], times[stay]
        slopes.append(((d[b] - d[a]) / (t[b] - t[a])).ravel())
    if slopes:
        drift = float(np.nanmedian(np.concatenate(slopes)))
    return stays, drift


@dataclass(frozen=True)
class _Unknowns:
    playback: np.ndarray  # スピーカーごとの再生のズレ
    start: float  # 録音開始の差
    reference_mics: np.ndarray  # 基準端末の、マイク 1 から 2 への向きと間隔
    places: np.ndarray  # [場所, xy]
    mics: np.ndarray  # [場所, xy] 置いた場所ごとの、マイク 1 から 2 への向きと間隔


class _Solver:
    def __init__(
        self,
        speakers: np.ndarray,
        reference: np.ndarray,
        heights: np.ndarray,
        known: np.ndarray,
        observed: np.ndarray,
    ) -> None:
        self.speakers = speakers
        self.reference = reference
        self.heights = heights
        self.known = known  # [マイク, スピーカー]
        self.observed = observed  # [場所, マイク, スピーカー]
        low, high = speakers[:, :2].min(axis=0), speakers[:, :2].max(axis=0)
        margin = SEARCH_MARGIN * (high - low).max()
        self.low, self.high = low - margin, high + margin

    def unpack(self, vector: np.ndarray) -> _Unknowns:
        count = len(self.speakers)
        rest = vector[count + 3 :].reshape(2, -1, 2)
        return _Unknowns(
            vector[:count],
            vector[count],
            vector[count + 1 : count + 3],
            rest[0],
            rest[1],
        )

    def _to_mics(
        self, places: np.ndarray, heights: np.ndarray, mics: np.ndarray, channels: int
    ) -> np.ndarray:
        """各マイクから各スピーカーまでの距離 [場所, マイク, スピーカー]。"""
        sides = np.array([0.0] if channels == 1 else [-0.5, 0.5])
        at = places[:, None] + sides[:, None] * mics[:, None]
        flat = np.linalg.norm(at[:, :, None] - self.speakers[:, :2], axis=-1)
        return np.hypot(flat, (self.speakers[:, 2] - heights[:, None])[:, None])

    def _reference_errors(self, u: _Unknowns) -> np.ndarray:
        distance = self._to_mics(
            self.reference[None, :2],
            self.reference[2:],
            u.reference_mics[None],
            len(self.known),
        )[0]
        return self.known - u.playback - distance

    def errors(self, vector: np.ndarray) -> np.ndarray:
        """観測と計算の差 [場所, マイク, スピーカー]。正なら、計算より遠く見えている。"""
        u = self.unpack(vector)
        distance = self._to_mics(u.places, self.heights, u.mics, self.observed.shape[1])
        return self.observed - u.playback - u.start - distance

    def _residuals(self, vector: np.ndarray) -> np.ndarray:
        u = self.unpack(vector)
        spacing = np.linalg.norm([u.reference_mics, *u.mics], axis=1)
        return np.concatenate(
            [
                _soften(self._reference_errors(u)).ravel(),
                _soften(self.errors(vector)).ravel(),
                (spacing - MIC_SPACING_CM) / MIC_SPACING_SPREAD_CM,
            ]
        )

    def solve(self) -> np.ndarray:
        best = None
        for playback, start, places in self._initial_guesses():
            # マイクの向きは分からないので、いくつかの向きから始めて最もよく合うものを選ぶ
            for angle in np.arange(8) * np.pi / 4:
                mics = MIC_SPACING_CM * np.array([np.cos(angle), np.sin(angle)])
                tiled = np.tile(mics, len(places))
                vector = np.concatenate(
                    [playback, [start], mics, places.ravel(), tiled]
                )
                result = least_squares(self._residuals, vector, x_scale=10.0)
                if best is None or result.cost < best.cost:
                    best = result
        return best.x

    def _initial_guesses(self) -> Iterator[tuple[np.ndarray, float, np.ndarray]]:
        """再生のズレ、録音開始の差、場所の初期値の候補。

        基準端末で 1 台の直接音が遮られていると、そのスピーカーの再生のズレを大きく見誤る。
        そこで、1 台ずつ除いて場所を求め、除いた 1 台の再生のズレを場所の側から求めた候補も試す。
        """
        distance = np.linalg.norm(self.speakers - self.reference, axis=1)
        playback = self.known[0] - distance
        everyone = np.ones(len(playback), dtype=bool)
        yield playback, *self._initial_places(playback, everyone)
        heard = np.isfinite(self.observed).any(axis=1)
        for doubted in range(len(playback)):
            used = everyone.copy()
            used[doubted] = False
            if np.any(np.count_nonzero(heard[:, used], axis=1) < 3):
                continue
            start, places = self._initial_places(playback, used)
            flat = np.linalg.norm(places - self.speakers[doubted, :2], axis=1)
            away = np.hypot(flat, self.speakers[doubted, 2] - self.heights)
            seen = self.observed[:, :, doubted] - start - away[:, None]
            guess = playback.copy()
            guess[doubted] = _earliest(seen.ravel())
            # 差が小さければ、除かなくても同じ答えに落ち着く
            if abs(guess[doubted] - playback[doubted]) > OUTLIER_CM:
                yield guess, start, places

    def _initial_places(
        self, playback: np.ndarray, used: np.ndarray
    ) -> tuple[float, np.ndarray]:
        """格子の上を総当たりして、録音開始の差と、場所ごとのおおよその位置を選ぶ。"""
        step = max(5.0, (self.high - self.low).max() / 100)
        axes = [
            np.arange(a, b + step, step)
            for a, b in zip(self.low, self.high, strict=True)
        ]
        grid = np.stack(np.meshgrid(*axes), axis=-1).reshape(-1, 2)

        def excess(place: int) -> np.ndarray:
            """格子点ごとの、観測と計算の差 [格子点, マイク x スピーカー]。"""
            flat = np.linalg.norm(grid[:, None] - self.speakers[:, :2], axis=-1)
            distance = np.hypot(flat, self.speakers[:, 2] - self.heights[place])
            errors = self.observed[place] - playback - distance[:, None]
            errors = errors[..., used]
            errors = errors.reshape(len(grid), -1)
            return errors[:, np.isfinite(errors).all(axis=0)]

        def cost(errors: np.ndarray) -> np.ndarray:
            return np.sum(_soften(errors) ** 2, axis=-1)

        errors = [excess(place) for place in range(len(self.heights))]
        candidates = []
        for e in errors:
            # 観測の 1 つが正しいと仮定したときの録音開始の差を、順に試す
            costs = np.stack([cost(e - e[:, [a]]) for a in range(e.shape[1])], axis=1)
            point, anchor = np.unravel_index(costs.argmin(), costs.shape)
            candidates.append(float(e[point, anchor]))
        totals = [sum(cost(e - c).min() for e in errors) for c in candidates]
        start = candidates[int(np.argmin(totals))]
        return start, np.array([grid[cost(e - start).argmin()] for e in errors])


def _soften(errors: np.ndarray) -> np.ndarray:
    """外れた観測の影響を抑える。反射でありうる、計算より長い側は特に強く抑える。"""
    scaled = np.nan_to_num(errors / ERROR_CM, nan=0.0)
    late = np.log1p(scaled**2)
    early = 2 * (np.sqrt(1 + scaled**2) - 1)
    return np.sign(scaled) * np.sqrt(np.where(scaled > 0, late, early))
