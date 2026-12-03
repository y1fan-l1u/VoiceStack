# -*- coding: utf-8 -*-
"""对比 whisper turbo 不同解码设置的耗时。"""
import os
import subprocess
import sys
import time

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

HERE = os.path.dirname(os.path.abspath(__file__))
EXE = os.path.join(HERE, "tools", "Release", "whisper-cli.exe")
MDL = os.path.join(HERE, "models", "ggml-large-v3-turbo-q5_0.bin")
WAV = os.path.join(HERE, "sample.wav")

# 音频时长
import wave
with wave.open(WAV) as w:
    dur = w.getnframes() / w.getframerate()
print(f"音频时长: {dur:.2f} 秒\n")

CFGS = [
    ("默认 beam5 t4", ["-t", "4"]),
    ("贪婪 bs1  t4", ["-t", "4", "-bs", "1", "-bo", "1"]),
    ("贪婪 bs1  t2", ["-t", "2", "-bs", "1", "-bo", "1"]),
    ("贪婪 bs1  t8", ["-t", "8", "-bs", "1", "-bo", "1"]),
]

for name, extra in CFGS:
    cmd = [EXE, "-m", MDL, "-f", WAV, "-l", "zh", "-nt"] + extra
    t0 = time.monotonic()
    p = subprocess.run(cmd, capture_output=True)
    wall = time.monotonic() - t0
    text = p.stdout.decode("utf-8", "replace").strip().replace("\n", " ")
    rtf = dur / wall if wall else 0
    print(f"{name:14s} 总耗时 {wall:6.2f}s   实时倍率 {rtf:5.2f}x   文本: {text}")
