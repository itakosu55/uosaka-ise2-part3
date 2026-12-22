# 録音の解析

録音から、4 台のスピーカーの音が届いた時刻の差と、端末の位置を求める。[uv](https://docs.astral.sh/uv/) が必要。

```sh
uv run analyze.py recordings/seat.wav --reference recordings/center.wav
uv run locate.py recordings/moving.wav --reference recordings/center.wav --room room.example.json --map recordings/map.svg
uv run pytest
```

録音は 2 秒以上（推奨 10 秒以上）。`--reference` の録音は同時に始める。ほかの使い方は `--help` を参照。

`locate.py` には、1 か所に 10 秒以上ずつ置きながら録った録音を渡す。部屋の設定は `[横, 縦, 高さ]`（cm）。
