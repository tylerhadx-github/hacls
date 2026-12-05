"""Generate a short royalty-free demo WAV for the GitHub Pages house preview.

Pure synthetic tones (no samples, no copyrighted melody). Safe to redistribute.
Writes demo/audio/demo-clip.wav (gitignored via *.wav — recreate on every Pages build).
"""

from __future__ import annotations

import math
import struct
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "demo" / "audio" / "demo-clip.wav"

SAMPLE_RATE = 22050
DURATION_S = 24.0
BPM = 120
# C-major festive arpeggio loop (Hz)
NOTES = [261.63, 329.63, 392.00, 523.25, 392.00, 329.63, 293.66, 261.63]


def sample_at(t: float) -> float:
    beat = t * (BPM / 60.0)
    note_index = int(beat) % len(NOTES)
    note_phase = beat - math.floor(beat)
    freq = NOTES[note_index]
    # Soft pluck envelope per beat
    env = math.exp(-note_phase * 3.2) * (0.55 + 0.45 * math.sin(note_phase * math.pi))
    # Quiet sub-pulse so strips "feel" the beat even if the melody is thin
    kick = math.exp(-((beat % 1.0) * 8.0)) * 0.22 * math.sin(2 * math.pi * 55 * t)
    tone = math.sin(2 * math.pi * freq * t) * 0.35 * env
    fifth = math.sin(2 * math.pi * freq * 1.5 * t) * 0.12 * env
    return max(-1.0, min(1.0, tone + fifth + kick))


def main() -> None:
    OUT.parent.mkdir(parents=True, exist_ok=True)
    n = int(DURATION_S * SAMPLE_RATE)
    with wave.open(str(OUT), "w") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        frames = bytearray()
        for i in range(n):
            t = i / SAMPLE_RATE
            # Fade in/out 0.4 s
            fade = 1.0
            if t < 0.4:
                fade = t / 0.4
            elif t > DURATION_S - 0.4:
                fade = (DURATION_S - t) / 0.4
            v = int(sample_at(t) * fade * 32767)
            frames += struct.pack("<h", v)
        wf.writeframes(frames)
    print(f"Wrote {OUT} ({OUT.stat().st_size} bytes, {DURATION_S:.0f}s)")


if __name__ == "__main__":
    main()
