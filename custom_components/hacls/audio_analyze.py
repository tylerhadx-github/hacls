"""Song analysis for HACLS (Python port of the Designer / .NET spectral-flux pipeline).

Decode: host ffmpeg → temp mono WAV → stdlib wave. Analyze: numpy FFT (beats, onsets with
band strengths + pitch, 50 ms timeline, section windows). Runs in an executor — never call
from the event loop without hass.async_add_executor_job.
"""

from __future__ import annotations

import logging
import math
import shutil
import subprocess
import tempfile
import uuid
import wave
from pathlib import Path
from typing import Any

import numpy as np

_LOGGER = logging.getLogger(__name__)

MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_DURATION_SECONDS = 300
ALLOWED_EXTENSIONS = {".mp3", ".wav", ".m4a", ".flac"}

TIME_RESOLUTION_MS = 50
TIMELINE_FFT = 1024
BEAT_FFT = 1024
BEAT_THRESHOLD = 1.5
ONSET_FFT = 2048
ONSET_HOP = 512
MIN_ONSET_SEPARATION_SECONDS = 0.06
BASS_LOW_HZ = 20
BASS_HIGH_HZ = 250
MID_HIGH_HZ = 2000
HIGH_HIGH_HZ = 8000
BAND_LOCAL_RADIUS_SECONDS = 2.0
BAND_LOCAL_GRID_FRAMES = 16
BAND_LOCAL_PERCENTILE = 0.9
BAND_GLOBAL_FLOOR_FRACTION = 0.35
BAND_SATURATION = 2.0
PITCH_WINDOW = 4096
PITCH_FFT = 8192
PITCH_ATTACK_OFFSET_SECONDS = 0.035
PITCH_MIN_HZ = 80
PITCH_MAX_HZ = 1600


class AnalyzeError(Exception):
    """User-facing analysis failure (maps to HTTP 400)."""


def _hann(n: int) -> np.ndarray:
    if n <= 1:
        return np.ones(max(n, 0), dtype=np.float64)
    return 0.5 * (1.0 - np.cos(2.0 * np.pi * np.arange(n, dtype=np.float64) / n))


def _decode_with_ffmpeg(src: Path, dst_wav: Path) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise AnalyzeError(
            "ffmpeg was not found on this Home Assistant host. "
            "Install ffmpeg (or the ffmpeg add-on companion) so HACLS can decode audio."
        )
    cmd = [
        ffmpeg,
        "-y",
        "-i",
        str(src),
        "-ac",
        "1",
        "-ar",
        "44100",
        "-f",
        "wav",
        str(dst_wav),
    ]
    try:
        completed = subprocess.run(
            cmd,
            capture_output=True,
            check=False,
            timeout=120,
        )
    except subprocess.TimeoutExpired as err:
        raise AnalyzeError("Audio decoding timed out.") from err
    except OSError as err:
        raise AnalyzeError(f"Could not run ffmpeg: {err}") from err
    if completed.returncode != 0:
        detail = (completed.stderr or b"").decode("utf-8", errors="replace")[-400:]
        raise AnalyzeError(f"ffmpeg could not decode that file. {detail}".strip())


def _read_wav_mono(path: Path) -> tuple[np.ndarray, int, float]:
    with wave.open(str(path), "rb") as wf:
        channels = wf.getnchannels()
        sample_width = wf.getsampwidth()
        sample_rate = wf.getframerate()
        frames = wf.getnframes()
        raw = wf.readframes(frames)
    if sample_width == 1:
        data = np.frombuffer(raw, dtype=np.uint8).astype(np.float64)
        data = (data - 128.0) / 128.0
    elif sample_width == 2:
        data = np.frombuffer(raw, dtype=np.int16).astype(np.float64) / 32768.0
    elif sample_width == 4:
        data = np.frombuffer(raw, dtype=np.int32).astype(np.float64) / 2147483648.0
    else:
        raise AnalyzeError(f"Unsupported WAV sample width: {sample_width}")
    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)
    duration = len(data) / float(sample_rate) if sample_rate else 0.0
    return data.astype(np.float64, copy=False), sample_rate, duration


def load_audio_bytes(data: bytes, filename: str) -> tuple[np.ndarray, int, float]:
    """Decode upload bytes to mono float64 samples."""
    if len(data) > MAX_FILE_BYTES:
        raise AnalyzeError(f"File size exceeds maximum of {MAX_FILE_BYTES // (1024 * 1024)}MB")
    suffix = Path(filename).suffix.lower() or ".bin"
    if suffix not in ALLOWED_EXTENSIONS:
        raise AnalyzeError("Invalid file format. Supported formats: MP3, WAV, M4A, FLAC")

    with tempfile.TemporaryDirectory(prefix="hacls_audio_") as tmp:
        src = Path(tmp) / f"in{suffix}"
        wav = Path(tmp) / "out.wav"
        src.write_bytes(data)
        if suffix == ".wav":
            try:
                samples, rate, duration = _read_wav_mono(src)
            except (wave.Error, AnalyzeError):
                _decode_with_ffmpeg(src, wav)
                samples, rate, duration = _read_wav_mono(wav)
        else:
            _decode_with_ffmpeg(src, wav)
            samples, rate, duration = _read_wav_mono(wav)
    if duration <= 0 or samples.size == 0:
        raise AnalyzeError("That audio file appears empty.")
    if duration > MAX_DURATION_SECONDS:
        raise AnalyzeError(
            f"Audio file is too long. Maximum duration is {MAX_DURATION_SECONDS} seconds."
        )
    return samples, rate, duration


def _detect_beats(samples: np.ndarray, sample_rate: int) -> list[float]:
    hop = BEAT_FFT // 2
    if samples.size < BEAT_FFT + hop:
        return []
    num_frames = (samples.size - BEAT_FFT) // hop + 1
    if num_frames < 3:
        return []
    window = _hann(BEAT_FFT)
    previous = np.zeros(BEAT_FFT // 2, dtype=np.float64)
    flux = np.zeros(num_frames, dtype=np.float64)
    for frame in range(num_frames):
        offset = frame * hop
        chunk = samples[offset : offset + BEAT_FFT] * window
        if chunk.size < BEAT_FFT:
            padded = np.zeros(BEAT_FFT, dtype=np.float64)
            padded[: chunk.size] = chunk
            chunk = padded
        mag = np.abs(np.fft.rfft(chunk))[: BEAT_FFT // 2]
        diff = mag - previous
        flux[frame] = float(np.sum(diff[diff > 0]))
        previous = mag
    threshold = np.zeros(num_frames, dtype=np.float64)
    window_size = 10
    for i in range(num_frames):
        start = max(0, i - window_size)
        end = min(num_frames, i + window_size)
        threshold[i] = flux[start:end].mean() * BEAT_THRESHOLD
    beats: list[float] = []
    for i in range(1, num_frames - 1):
        if flux[i] > threshold[i] and flux[i] > flux[i - 1] and flux[i] > flux[i + 1]:
            beats.append((i * hop) / sample_rate)
    return beats


def _normalise_band_flux(flux: np.ndarray, sample_rate: int) -> np.ndarray:
    count = flux.size
    result = np.zeros(count, dtype=np.float64)
    if count == 0:
        return result
    sorted_flux = np.sort(flux)
    global_reference = float(sorted_flux[int(sorted_flux.size * 0.95)]) if sorted_flux.size else 0.0
    if global_reference <= 0:
        return result
    global_floor = global_reference * BAND_GLOBAL_FLOOR_FRACTION
    radius_frames = max(16, int(round((BAND_LOCAL_RADIUS_SECONDS * sample_rate) / ONSET_HOP)))
    grid_count = (count - 1) // BAND_LOCAL_GRID_FRAMES + 2
    floors = np.zeros(grid_count, dtype=np.float64)
    for g in range(grid_count):
        center = min(count - 1, g * BAND_LOCAL_GRID_FRAMES)
        frm = max(0, center - radius_frames)
        to = min(count - 1, center + radius_frames)
        slice_ = np.sort(flux[frm : to + 1])
        n = slice_.size
        floors[g] = max(float(slice_[int((n - 1) * BAND_LOCAL_PERCENTILE)]), global_floor)
    for i in range(count):
        position = i / BAND_LOCAL_GRID_FRAMES
        g0 = int(math.floor(position))
        g1 = min(g0 + 1, grid_count - 1)
        floor = floors[g0] + (floors[g1] - floors[g0]) * (position - g0)
        result[i] = min(100.0, (100.0 * flux[i]) / (floor * BAND_SATURATION))
    return result


def _estimate_pitch(
    samples: np.ndarray, onset_center: int, sample_rate: int
) -> tuple[float, float]:
    if samples.size == 0 or sample_rate <= 0:
        return 0.0, 0.0
    start = min(
        max(0, onset_center + int(round(PITCH_ATTACK_OFFSET_SECONDS * sample_rate))),
        samples.size - 1,
    )
    copy_length = min(PITCH_WINDOW, samples.size - start)
    if copy_length < 256:
        return 0.0, 0.0
    chunk = samples[start : start + copy_length]
    if float(np.sqrt(np.mean(chunk * chunk))) < 1e-5:
        return 0.0, 0.0
    window = _hann(copy_length if copy_length < PITCH_WINDOW else PITCH_WINDOW)
    buf = np.zeros(PITCH_FFT, dtype=np.float64)
    buf[:copy_length] = chunk * window[:copy_length]
    mags = np.abs(np.fft.rfft(buf))
    bin_hz = sample_rate / PITCH_FFT
    nyquist_bin = PITCH_FFT // 2 - 1
    low = max(2, int(math.ceil(PITCH_MIN_HZ / bin_hz)))
    high = min(nyquist_bin - 1, int(math.ceil(PITCH_MAX_HZ / bin_hz)))
    if high <= low:
        return 0.0, 0.0
    max_harmonic_bin = min(nyquist_bin, (high + 1) * 4)
    scores = np.zeros(max_harmonic_bin + 1, dtype=np.float64)
    best_bin = 0
    best_score = 0.0
    for bin_i in range(max(1, low - 1), min(high + 2, max_harmonic_bin + 1)):
        score = float(mags[bin_i])
        b2 = bin_i * 2
        if b2 <= max_harmonic_bin:
            score += 0.6 * float(mags[b2])
        b3 = bin_i * 3
        if b3 <= max_harmonic_bin:
            score += 0.4 * float(mags[b3])
        b4 = bin_i * 4
        if b4 <= max_harmonic_bin:
            score += 0.25 * float(mags[b4])
        scores[bin_i] = score
        if low <= bin_i <= high and score > best_score:
            best_score = score
            best_bin = bin_i
    if best_bin == 0 or best_score <= 0:
        return 0.0, 0.0
    if (
        best_bin * 2 <= high
        and float(mags[best_bin]) < 0.25 * float(mags[best_bin * 2])
        and scores[best_bin * 2] > 0.6 * best_score
    ):
        best_bin *= 2
        best_score = float(scores[best_bin])
    a = float(scores[best_bin - 1]) if best_bin > 0 else 0.0
    b = float(scores[best_bin])
    c = float(scores[best_bin + 1]) if best_bin + 1 < scores.size else 0.0
    denom = a - 2 * b + c
    shift = 0.0
    if denom < -1e-12:
        shift = max(-0.5, min(0.5, (0.5 * (a - c)) / denom))
    pitch_hz = round((best_bin + shift) * bin_hz * 10) / 10
    region = scores[low : high + 1]
    median = float(np.median(region)) if region.size else 0.0
    prominence = best_score / median if median > 1e-12 else 0.0
    confidence = round(max(0.0, min(1.0, (prominence - 3) / (prominence + 12))) * 1000) / 1000
    return pitch_hz, confidence


def _detect_onsets(samples: np.ndarray, sample_rate: int) -> list[dict[str, Any]]:
    if samples.size < ONSET_FFT + ONSET_HOP * 8:
        return []
    frame_count = (samples.size - ONSET_FFT) // ONSET_HOP + 1
    if frame_count < 8:
        return []
    bin_hz = sample_rate / ONSET_FFT
    nyquist_bin = ONSET_FFT // 2 - 1
    max_bin = min(nyquist_bin, int(math.floor(5000 / bin_hz)))
    bass_start = max(1, int(math.ceil(BASS_LOW_HZ / bin_hz)))
    mid_start = int(math.ceil(BASS_HIGH_HZ / bin_hz))
    high_start = int(math.ceil(MID_HIGH_HZ / bin_hz))
    band_max = max(max_bin, min(nyquist_bin, int(math.ceil(HIGH_HIGH_HZ / bin_hz)) - 1))
    window = _hann(ONSET_FFT)
    flux = np.zeros(frame_count, dtype=np.float64)
    bass_flux = np.zeros(frame_count, dtype=np.float64)
    mid_flux = np.zeros(frame_count, dtype=np.float64)
    high_flux = np.zeros(frame_count, dtype=np.float64)
    previous_log = np.zeros(band_max + 1, dtype=np.float64)
    for frame in range(frame_count):
        offset = frame * ONSET_HOP
        chunk = samples[offset : offset + ONSET_FFT] * window
        mag = np.abs(np.fft.rfft(chunk))
        log_spectrum = np.log1p(100.0 * mag[: band_max + 1])
        if frame > 0:
            rise = log_spectrum - previous_log
            positive = rise > 0
            flux[frame] = float(np.sum(rise[1 : max_bin + 1][positive[1 : max_bin + 1]]))
            for bin_i in range(bass_start, band_max + 1):
                if rise[bin_i] <= 0:
                    continue
                if bin_i < mid_start:
                    bass_flux[frame] += rise[bin_i]
                elif bin_i < high_start:
                    mid_flux[frame] += rise[bin_i]
                else:
                    high_flux[frame] += rise[bin_i]
        previous_log = log_spectrum

    bass_strength = _normalise_band_flux(bass_flux, sample_rate)
    mid_strength = _normalise_band_flux(mid_flux, sample_rate)
    high_strength = _normalise_band_flux(high_flux, sample_rate)
    sorted_flux = np.sort(flux)
    reference = float(sorted_flux[int(sorted_flux.size * 0.95)]) if sorted_flux.size else 0.0
    if reference <= 0:
        return []
    delta = reference * 0.12
    median_radius = 20
    peak_radius = 3
    strengths: list[tuple[int, float]] = []
    for i in range(peak_radius, frame_count - peak_radius):
        frm = max(0, i - median_radius)
        to = min(frame_count - 1, i + median_radius)
        median = float(np.median(flux[frm : to + 1]))
        if flux[i] <= median + delta:
            continue
        neighbourhood = flux[i - peak_radius : i + peak_radius + 1].copy()
        neighbourhood[peak_radius] = -np.inf
        if float(np.max(neighbourhood)) > flux[i]:
            continue
        strengths.append((i, float(flux[i])))

    peak = max((v for _, v in strengths), default=1.0) or 1.0
    onsets: list[dict[str, Any]] = []
    kept_frames: list[int] = []
    min_gap = int(math.ceil((MIN_ONSET_SEPARATION_SECONDS * sample_rate) / ONSET_HOP))
    last_frame = -min_gap
    for frame, value in strengths:
        if frame - last_frame < min_gap and onsets:
            if value > (onsets[-1]["strength"] / 100.0) * peak:
                onsets.pop()
                kept_frames.pop()
            else:
                continue
        onsets.append(
            {
                "time": round(((frame * ONSET_HOP + ONSET_FFT / 2) / sample_rate), 3),
                "strength": int(round(min(1.0, value / peak) * 100)),
                "pitchHz": 0.0,
                "bassStrength": int(round(bass_strength[frame])),
                "midStrength": int(round(mid_strength[frame])),
                "highStrength": int(round(high_strength[frame])),
            }
        )
        kept_frames.append(frame)
        last_frame = frame

    for i, onset in enumerate(onsets):
        center = kept_frames[i] * ONSET_HOP + ONSET_FFT // 2
        pitch_hz, confidence = _estimate_pitch(samples, center, sample_rate)
        onset["pitchHz"] = pitch_hz
        onset["pitchConfidence"] = confidence
    return onsets


def _detect_tempo(onsets: list[dict[str, Any]], duration: float) -> float:
    if len(onsets) < 8 or duration <= 0:
        return 0.0
    bin_s = 0.01
    length = int(duration / bin_s) + 1
    train = np.zeros(length, dtype=np.float64)
    for onset in onsets:
        index = int(onset["time"] / bin_s)
        if 0 <= index < length:
            train[index] += onset["strength"]

    def autocorr(lag: int) -> float:
        if lag <= 0 or lag >= length:
            return 0.0
        total = 0.0
        for i in range(length - lag):
            if train[i] == 0:
                continue
            neighbour = train[i + lag]
            if i + lag + 2 < length:
                neighbour += 0.5 * train[i + lag + 2]
            if i + lag - 2 >= 0:
                neighbour += 0.5 * train[i + lag - 2]
            total += train[i] * neighbour
        return total

    best_bpm = 0.0
    best_score = 0.0
    for bpm in range(80, 181):
        lag = int(round(60 / bpm / bin_s))
        if lag * 2 + 2 >= length:
            continue
        score = autocorr(lag) + 0.5 * autocorr(lag * 2)
        if score > best_score:
            best_score = score
            best_bpm = float(bpm)
    return best_bpm


def _detect_bpm_from_beats(beats: list[float]) -> float:
    if len(beats) < 2:
        return 120.0
    intervals = sorted(beats[i] - beats[i - 1] for i in range(1, len(beats)))
    bpm = 60.0 / intervals[len(intervals) // 2]
    while bpm < 60:
        bpm *= 2
    while bpm > 180:
        bpm /= 2
    return float(round(bpm))


def _analyze_bands(
    samples: np.ndarray, start: int, fft_length: int, sample_rate: int, window: np.ndarray
) -> dict[str, int]:
    if start + fft_length > samples.size:
        return {"bass": 0, "mid": 0, "high": 0, "volume": 0}
    chunk = samples[start : start + fft_length] * window
    rms = float(np.sqrt(np.mean(chunk * chunk)))
    mag = np.abs(np.fft.rfft(chunk))
    freq_per_bin = sample_rate / fft_length
    bass = mid = high = 0.0
    for i, magnitude in enumerate(mag):
        freq = i * freq_per_bin
        if 20 <= freq < 250:
            bass += magnitude
        elif 250 <= freq < 2000:
            mid += magnitude
        elif 2000 <= freq < 20000:
            high += magnitude
    max_energy = max(bass, mid, high)
    if max_energy > 0:
        bass = (bass / max_energy) * 100
        mid = (mid / max_energy) * 100
        high = (high / max_energy) * 100
    return {
        "bass": int(round(bass)),
        "mid": int(round(mid)),
        "high": int(round(high)),
        "volume": int(min(100, math.floor(rms * 500))),
    }


def _analyze_timeline(
    samples: np.ndarray, sample_rate: int, beats: list[float], duration: float
) -> list[dict[str, Any]]:
    time_step = TIME_RESOLUTION_MS / 1000.0
    frame_count = int(math.ceil(duration / time_step))
    beat_frames: set[int] = set()
    for beat_time in beats:
        if beat_time < 0 or beat_time >= duration:
            continue
        frame = int(round(beat_time / time_step))
        beat_frames.add(min(frame, frame_count - 1))
    window = _hann(TIMELINE_FFT)
    timeline: list[dict[str, Any]] = []
    for frame_index in range(frame_count):
        time = frame_index * time_step
        sample_index = int(math.floor(time * sample_rate))
        bands = _analyze_bands(samples, sample_index, TIMELINE_FFT, sample_rate, window)
        timeline.append(
            {
                "time": round(time * 100) / 100,
                "beat": frame_index in beat_frames,
                "bass": bands["bass"],
                "mid": bands["mid"],
                "high": bands["high"],
                "volume": bands["volume"],
            }
        )
    return timeline


def _extract_window_features(
    timeline: list[dict[str, Any]], start_time: float, end_time: float
) -> list[float] | None:
    points = [p for p in timeline if start_time <= p["time"] <= end_time]
    if len(points) < 2:
        return None

    def avg(key: str) -> float:
        return sum(p[key] for p in points) / len(points)

    avg_bass, avg_mid, avg_high, avg_volume = avg("bass"), avg("mid"), avg("high"), avg("volume")

    def var(key: str, mean: float) -> float:
        return sum((p[key] - mean) ** 2 for p in points) / len(points)

    return [
        avg_bass / 100,
        avg_mid / 100,
        avg_high / 100,
        avg_volume / 100,
        math.sqrt(var("bass", avg_bass)) / 100,
        math.sqrt(var("mid", avg_mid)) / 100,
        math.sqrt(var("high", avg_high)) / 100,
    ]


def _cosine(a: list[float], b: list[float]) -> float:
    dot = m1 = m2 = 0.0
    for i in range(len(a)):
        dot += a[i] * b[i]
        m1 += a[i] * a[i]
        m2 += b[i] * b[i]
    if m1 == 0 or m2 == 0:
        return 0.0
    return dot / (math.sqrt(m1) * math.sqrt(m2))


def _detect_sections(timeline: list[dict[str, Any]], duration: float) -> list[dict[str, Any]]:
    if len(timeline) < 20:
        return []
    window_size = 3.0
    step_size = 1.0
    min_similarity = 0.7
    windows: list[dict[str, Any]] = []
    start = 0.0
    while start < duration - window_size:
        end = min(start + window_size, duration)
        features = _extract_window_features(timeline, start, end)
        if features:
            windows.append({"startTime": start, "endTime": end, "features": features})
        start += step_size
    if len(windows) < 2:
        return []

    similar_pairs: list[tuple[int, int, float]] = []
    for i in range(len(windows)):
        for j in range(i + 1, len(windows)):
            similarity = _cosine(windows[i]["features"], windows[j]["features"])
            if similarity >= min_similarity:
                similar_pairs.append((i, j, similarity))
    similar_pairs.sort(key=lambda p: p[2], reverse=True)

    processed: set[int] = set()
    section_groups: list[list[int]] = []
    for i, j, _sim in similar_pairs:
        if i in processed or j in processed:
            continue
        group = next((g for g in section_groups if i in g or j in g), None)
        if group is None:
            group = [i, j]
            section_groups.append(group)
        else:
            if i not in group:
                group.append(i)
            if j not in group:
                group.append(j)
        processed.add(i)
        processed.add(j)

    sections: list[dict[str, Any]] = []
    verse_num = 1
    chorus_num = 1
    for group in sorted(section_groups, key=lambda g: windows[g[0]]["startTime"]):
        group_windows = sorted((windows[idx] for idx in group), key=lambda w: w["startTime"])
        section_start = group_windows[0]["startTime"]
        section_end = group_windows[-1]["endTime"]
        pair_sims = [s for i, j, s in similar_pairs if i in group and j in group]
        avg_similarity = sum(pair_sims) / len(pair_sims) if pair_sims else 0.0
        if section_start < duration * 0.1:
            section_type, label = "intro", "Intro"
        elif section_end > duration * 0.9:
            section_type, label = "outro", "Outro"
        else:
            section_points = [p for p in timeline if section_start <= p["time"] <= section_end]
            avg_volume = (
                sum(p["volume"] for p in section_points) / len(section_points) if section_points else 0
            )
            avg_energy = (
                sum((p["bass"] + p["mid"] + p["high"]) / 3 for p in section_points) / len(section_points)
                if section_points
                else 0
            )
            if avg_volume > 60 and avg_energy > 50 and len(group) >= 2:
                section_type = "chorus"
                label = f"Chorus {chorus_num}"
                chorus_num += 1
            else:
                section_type = "verse"
                label = f"Verse {verse_num}"
                verse_num += 1
        sections.append(
            {
                "id": str(uuid.uuid4()),
                "startTime": round(section_start * 100) / 100,
                "endTime": round(section_end * 100) / 100,
                "sectionType": section_type,
                "similarityScore": round(avg_similarity * 1000) / 1000,
                "isRepeating": len(group) >= 2,
                "label": label,
            }
        )

    all_times = sorted({t for s in sections for t in (s["startTime"], s["endTime"])})
    if not all_times or all_times[0] > 0.5:
        sections.insert(
            0,
            {
                "id": str(uuid.uuid4()),
                "startTime": 0,
                "endTime": all_times[0] if all_times else min(5.0, duration),
                "sectionType": "intro",
                "label": "Intro",
                "isRepeating": False,
                "similarityScore": 0,
            },
        )
    if all_times and all_times[-1] < duration - 0.5:
        sections.append(
            {
                "id": str(uuid.uuid4()),
                "startTime": all_times[-1],
                "endTime": duration,
                "sectionType": "outro",
                "label": "Outro",
                "isRepeating": False,
                "similarityScore": 0,
            }
        )
    sections.sort(key=lambda s: s["startTime"])
    return sections


def analyze_audio_bytes(data: bytes, filename: str) -> dict[str, Any]:
    """Full pipeline: decode + analyze → Designer AudioAnalysisResult (camelCase)."""
    samples, sample_rate, duration = load_audio_bytes(data, filename)
    _LOGGER.info(
        "HACLS analyzing %s (%0.1fs, %s Hz, %s samples)",
        filename,
        duration,
        sample_rate,
        samples.size,
    )
    beats = _detect_beats(samples, sample_rate)
    onsets = _detect_onsets(samples, sample_rate)
    bpm = _detect_tempo(onsets, duration)
    if bpm == 0:
        bpm = _detect_bpm_from_beats(beats)
    timeline = _analyze_timeline(samples, sample_rate, beats, duration)
    sections = _detect_sections(timeline, duration)
    return {
        "duration": round(duration * 1000) / 1000,
        "bpm": bpm,
        "timeline": timeline,
        "sections": sections,
        "onsets": onsets,
    }
