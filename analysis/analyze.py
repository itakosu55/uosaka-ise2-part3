"""録音ファイルを解析し、4 台のスピーカーの音が届いた時刻の差を表示する。

例:
  uv run analyze.py recordings/seat.wav
  uv run analyze.py recordings/seat.wav --reference recordings/center.wav

--reference には、位置の分かっている基準端末で同時に録音したファイルを渡す。
WAV 以外 (m4a など) の読み込みには ffmpeg が必要。
"""

import argparse
import json
import subprocess
import sys
import tempfile
import unicodedata
from pathlib import Path

import numpy as np
from scipy.io import wavfile

from arrivals import Analysis, AnalysisError, analyze, load_signals, time_differences


def read_audio(path: Path, channel: int = 0) -> tuple[np.ndarray, int]:
    """録音の 1 チャンネルを、最大振幅 1 の浮動小数点で読む。

    マイクの位置がチャンネルごとに違うので、混ぜずに 1 つだけ使う。
    """
    data, rate = read_channels(path)
    if not 0 <= channel < data.shape[1]:
        raise AnalysisError(
            f"チャンネル {channel} はありません (0 から {data.shape[1] - 1} まで)"
        )
    return data[:, channel], rate


def read_channels(path: Path) -> tuple[np.ndarray, int]:
    """録音 [サンプル, チャンネル] を、最大振幅 1 の浮動小数点で読む。"""
    if not path.is_file():
        raise AnalysisError(f"ファイルがありません: {path}")
    if path.suffix.lower() == ".wav":
        rate, data = _read_wav(path)
    else:
        with tempfile.TemporaryDirectory() as folder:
            converted = Path(folder) / "audio.wav"
            command = ["ffmpeg", "-v", "error", "-i", str(path.resolve())]
            command += ["-map", "0:a:0", "-c:a", "pcm_f32le", str(converted)]
            try:
                subprocess.run(command, check=True, capture_output=True)
            except FileNotFoundError:
                raise AnalysisError(
                    "WAV 以外のファイルを読むには ffmpeg が必要です"
                ) from None
            except subprocess.CalledProcessError as error:
                detail = error.stderr.decode(errors="replace").strip()
                raise AnalysisError(f"ffmpeg で変換できません: {detail}") from None
            rate, data = _read_wav(converted)

    if data.ndim == 1:
        data = data[:, np.newaxis]
    if data.dtype == np.uint8:
        return (data.astype(np.float32) - 128) / 128, rate
    if np.issubdtype(data.dtype, np.integer):
        # 24 ビットの WAV は、scipy が 32 ビットの上位に詰めて返す
        return (data / -float(np.iinfo(data.dtype).min)).astype(np.float32), rate
    return data.astype(np.float32), rate


def _read_wav(path: Path) -> tuple[int, np.ndarray]:
    try:
        return wavfile.read(path)
    except ValueError as error:
        raise AnalysisError(f"WAV として読めません: {path} ({error})") from None


def speed_of_sound(celsius: float) -> float:
    return 331.3 + 0.606 * celsius


def to_dict(analysis: Analysis) -> dict:
    return {
        "rate": analysis.rate,
        "durationSec": analysis.duration_sec,
        "warnings": analysis.warnings,
        "speakers": [
            {
                "id": s.speaker_id,
                "observed": s.observed,
                "arrivalSamples": [round(t * analysis.rate, 3) for t in s.times],
                "amplitude": s.amplitude,
                "peakToNoise": s.peak_to_noise,
                "strongestLagSec": s.strongest_lag_sec,
                "driftPpm": s.drift_ppm,
                "scatterSec": s.scatter_sec,
            }
            for s in analysis.speakers.values()
        ],
    }


def print_table(header: list[str], rows: list[list[str]]) -> None:
    def width(text: str) -> int:
        return sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in text)

    table = [header, *rows]
    widths = [max(width(row[i]) for row in table) for i in range(len(header))]
    for row in table:
        cells = zip(row, widths, strict=True)
        print("  ".join(" " * (w - width(cell)) + cell for cell, w in cells))


def print_analysis(name: str, analysis: Analysis, sound_speed: float) -> None:
    print(f"\n{name}: {analysis.rate} Hz, {analysis.duration_sec:.1f} 秒")
    print_table(
        [
            "スピーカー",
            "検出",
            "振幅 dB",
            "雑音比 dB",
            "時計 ppm",
            "ばらつき cm",
            "最大ピークの遅れ ms",
        ],
        [
            [
                str(s.speaker_id),
                f"{len(s.times)}/{s.observed}",
                f"{20 * np.log10(s.amplitude):.0f}",
                f"{20 * np.log10(s.peak_to_noise):.0f}",
                "-" if s.drift_ppm is None else f"{s.drift_ppm:+.1f}",
                f"{s.scatter_sec * sound_speed * 100:.1f}",
                f"{s.strongest_lag_sec * 1e3:.2f}",
            ]
            for s in analysis.speakers.values()
        ],
    )
    for warning in analysis.warnings:
        print(f"注意: {warning}")


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("recording", type=Path, help="解析する録音")
    parser.add_argument("--reference", type=Path, help="基準端末で同時に録った録音")
    parser.add_argument(
        "--channel", type=int, default=0, help="使うチャンネル (既定: 0)"
    )
    parser.add_argument(
        "--temperature", type=float, default=20, help="室温 (既定: 20 度)"
    )
    parser.add_argument("--json", action="store_true", help="結果を JSON で出力する")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    sound_speed = speed_of_sound(args.temperature)
    signals = load_signals()
    results: dict[str, Analysis] = {}
    try:
        for role, path in (("target", args.recording), ("reference", args.reference)):
            if path is not None:
                results[role] = analyze(*read_audio(path, args.channel), signals)
    except AnalysisError as error:
        print(f"エラー ({path}): {error}", file=sys.stderr)
        return 1

    reference = results.get("reference")
    differences = time_differences(results["target"], reference)
    if args.json:
        output = {role: to_dict(result) for role, result in results.items()}
        output["timeDifferences"] = [
            {"id": i, "sec": sec, "meters": sec * sound_speed}
            for i, sec in differences.items()
        ]
        print(json.dumps(output, ensure_ascii=False, indent=2))
        return 0

    for role, path in (("target", args.recording), ("reference", args.reference)):
        if role in results:
            print_analysis(path.name, results[role], sound_speed)
    if not differences:
        print("\n2 つの録音に共通して聞こえるスピーカーがありません")
        return 0
    if reference is None:
        print("\n到達時刻の差 (スピーカーごとの再生のズレを含む)")
    else:
        print("\n到達時刻の差 (基準端末との差を取り、再生のズレを除いたもの)")
    base = min(differences)
    print_table(
        ["スピーカー", "時刻差 ms", "距離差 cm"],
        [
            [f"{i} - {base}", f"{sec * 1e3:+.3f}", f"{sec * sound_speed * 100:+.1f}"]
            for i, sec in differences.items()
            if i != base
        ],
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
