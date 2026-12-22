# 録音の解析

録音から、4 台のスピーカーの音が届いた時刻の差を求める。[uv](https://docs.astral.sh/uv/) が必要。

```sh
uv run analyze.py recordings/seat.wav --reference recordings/center.wav
uv run pytest
```

録音は 2 秒以上（推奨 10 秒以上）。`--reference` の録音は同時に始める。ほかの使い方は `--help` を参照。
