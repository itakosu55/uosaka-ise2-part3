"""置き場所を変えながら録音した端末が、部屋のどこに置かれていたかを求める。

例:
  uv run locate.py recordings/moving.m4a --reference recordings/center.m4a \\
    --room room.example.json --heights 71 93 71 36 71 --map map.svg

基準端末は動かさず、2 台の録音を同時に始める。もう 1 台は、1 か所に 10 秒以上置く。
部屋の設定には、スピーカーと基準端末の [横, 縦, 高さ] を cm で書く。
"""

import argparse
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

from analyze import print_table, read_channels, speed_of_sound
from arrivals import Analysis, AnalysisError, Signals, analyze, load_signals
from positions import Room, Spot, load_room, locate

MAP_SIZE = 560


def analyze_channels(path: Path, signals: Signals) -> list[Analysis]:
    """マイクごとに解析する。3 チャンネル目以降は使わない。"""
    try:
        data, rate = read_channels(path)
        # モノラルの音を 2 チャンネルに複製した録音は、マイク 1 つとして扱う
        if data.shape[1] > 1 and np.allclose(data[:, 0], data[:, 1], atol=1e-3):
            data = data[:, :1]
        with ThreadPoolExecutor() as pool:
            return list(pool.map(lambda c: analyze(c, rate, signals), data.T[:2]))
    except AnalysisError as error:
        raise AnalysisError(f"{path}: {error}") from None


def to_dict(spot: Spot) -> dict:
    return {
        "startSec": spot.start_sec,
        "endSec": spot.end_sec,
        "positionCm": spot.position,
        "observations": spot.observations,
        "direct": spot.direct,
    }


def print_spots(spots: list[Spot]) -> None:
    rows = []
    for number, spot in enumerate(spots, 1):
        x, y, z = spot.position or (None, None, None)
        rows.append(
            [
                str(number),
                f"{spot.start_sec:.0f}-{spot.end_sec:.0f}",
                *("-" if v is None else f"{v:.0f}" for v in (x, y, z)),
                f"{spot.direct}/{spot.observations}",
            ]
        )
    print_table(["場所", "時刻 秒", "横 cm", "縦 cm", "高さ cm", "直接音"], rows)
    print("\n直接音: スピーカーとマイクの組のうち、求めた位置と合ったものの数")


def draw_map(room: Room, spots: list[Spot]) -> str:
    """部屋を上から見た図 (SVG)。縦の値は上向きに増える。"""
    found = [(n, s.position) for n, s in enumerate(spots, 1) if s.position]
    points = [*room.speakers.values(), room.reference, *(p for _, p in found)]
    flat = np.array(points)[:, :2]
    low, high = flat.min(axis=0), flat.max(axis=0)
    scale = MAP_SIZE / max(high - low)
    width, height = (high - low) * scale

    def at(point: tuple[float, ...]) -> tuple[float, float]:
        x, y = (np.array(point[:2]) - low) * scale
        return round(40 + x, 1), round(40 + height - y, 1)

    def label(x: float, y: float, text: str, color: str) -> str:
        return (
            f'<text x="{x}" y="{y + 4.5}" text-anchor="middle" fill="{color}">'
            f"{text}</text>"
        )

    shapes = []
    for i, point in room.speakers.items():
        x, y = at(point)
        shapes.append(
            f'<rect x="{x - 11}" y="{y - 11}" width="22" height="22" rx="4" '
            f'fill="#171717"/>{label(x, y, str(i), "#fff")}'
        )
    x, y = at(room.reference)
    shapes.append(f'<path d="M{x - 8} {y}h16M{x} {y - 8}v16" stroke="#171717"/>')
    for number, point in found:
        x, y = at(point)
        shapes.append(
            f'<circle cx="{x}" cy="{y}" r="11" fill="#2563eb"/>'
            f"{label(x, y, str(number), '#fff')}"
        )
    notes = ["四角: スピーカー", "十字: 基準端末", "丸: 置いた場所 (横, 縦 cm)"]
    notes += [f"{n}: {p[0]:.0f}, {p[1]:.0f}" for n, p in found]
    left = 40 + width + 40
    shapes += [
        f'<text x="{left:.1f}" y="{45 + 22 * i}">{note}</text>'
        for i, note in enumerate(notes)
    ]
    total_height = max(height + 80, 45 + 22 * len(notes))
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{left + 200:.0f}" '
        f'height="{total_height:.0f}" font-family="sans-serif" font-size="14">'
        '<rect width="100%" height="100%" fill="#fff"/>'
        f"{''.join(shapes)}</svg>\n"
    )


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("recording", type=Path, help="置き場所を変えた端末の録音")
    parser.add_argument(
        "--reference", type=Path, required=True, help="基準端末で同時に録った録音"
    )
    parser.add_argument("--room", type=Path, required=True, help="部屋の設定 (JSON)")
    parser.add_argument(
        "--heights",
        type=float,
        nargs="+",
        default=[],
        metavar="CM",
        help="置いた場所ごとの端末の高さ。1 つなら全部に使う (既定: 基準端末と同じ)",
    )
    parser.add_argument(
        "--temperature", type=float, default=20, help="室温 (既定: 20 度)"
    )
    parser.add_argument("--map", type=Path, help="部屋の図 (SVG) の保存先")
    parser.add_argument("--json", action="store_true", help="結果を JSON で出力する")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    signals = load_signals()
    try:
        room = load_room(args.room)
        reference = analyze_channels(args.reference, signals)
        moving = analyze_channels(args.recording, signals)
        spots = locate(
            reference,
            moving,
            room,
            signals,
            speed_of_sound(args.temperature),
            args.heights,
        )
        if args.map is not None:
            args.map.write_text(draw_map(room, spots), encoding="utf-8")
    except (AnalysisError, OSError) as error:
        print(f"エラー: {error}", file=sys.stderr)
        return 1

    if args.json:
        output = {"spots": [to_dict(spot) for spot in spots]}
        print(json.dumps(output, ensure_ascii=False, indent=2))
    else:
        print_spots(spots)
    return 0


if __name__ == "__main__":
    sys.exit(main())
