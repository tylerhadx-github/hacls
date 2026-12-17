"""Resolve word-timed lyrics for Designer color-word cues.

Sources:
- ``lookup`` — LRCLIB (keyless HTTP)
- ``whisper`` — optional ``faster-whisper`` background job (not a hard requirement)
- ``auto`` — lookup first; never auto-starts Whisper

Output shape matches Designer import: ``{ version: 1, words: [{ t, d?, w }] }``.
"""

from __future__ import annotations

import asyncio
import logging
import re
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .const import DOMAIN, MAX_AUDIO_BYTES

_LOGGER = logging.getLogger(__name__)

LYRICS_VERSION = 1
MAX_WORDS = 20000
MAX_WORD_LEN = 40
MAX_SECONDS = 6 * 3600
LRCLIB_SEARCH = "https://lrclib.net/api/search"
LRCLIB_GET = "https://lrclib.net/api/get"
WHISPER_SIDECAR_URL = "http://127.0.0.1:8791"
WHISPER_JOB_TTL_SEC = 3600
WHISPER_TIMEOUT_SEC = 900
DATA_LYRICS_JOBS = "lyrics_jobs"
DATA_LYRICS_LOCK = "lyrics_whisper_lock"

_LINE_TAG = re.compile(r"^\[(\d{1,3}):(\d{1,2}(?:\.\d{1,3})?)\](.*)$")
_WORD_TAG = re.compile(r"<(\d{1,3}):(\d{1,2}(?:\.\d{1,3})?)>([^<]*)")


class LyricsResolveError(Exception):
    """User-facing lyrics resolve failure."""


def _round3(value: float) -> float:
    return round(value * 1000) / 1000


def _clean_word(value: str) -> str:
    cleaned = re.sub(r"[\x00-\x1f\x7f]+", " ", value).strip()
    return cleaned[:MAX_WORD_LEN]


def _parse_clock(mm: str, ss: str) -> float | None:
    try:
        minutes = int(mm)
        seconds = float(ss)
    except ValueError:
        return None
    total = minutes * 60 + seconds
    if total < 0 or total > MAX_SECONDS:
        return None
    return _round3(total)


def _duration_between(start: float, end: float | None, *, fallback: float = 0.35) -> float:
    if end is None or end <= start:
        return fallback
    return max(0.05, _round3(end - start))


def sanitize_lyric_words(rows: Any, duration: float | None = None) -> list[dict[str, Any]]:
    """Validate / bound untrusted lyric words (API + Whisper)."""
    if not isinstance(rows, list):
        return []
    limit = (
        duration
        if isinstance(duration, (int, float)) and duration > 0
        else MAX_SECONDS
    )
    out: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        t_raw = row.get("t", row.get("time", row.get("start")))
        w_raw = row.get("w", row.get("word", row.get("text")))
        if not isinstance(t_raw, (int, float)) or not isinstance(w_raw, str):
            continue
        t = float(t_raw)
        if t < 0 or t > limit:
            continue
        w = _clean_word(w_raw)
        if not w:
            continue
        item: dict[str, Any] = {"t": _round3(t), "w": w}
        d_raw = row.get("d", row.get("duration"))
        if isinstance(d_raw, (int, float)) and d_raw > 0:
            item["d"] = min(_round3(float(d_raw)), MAX_SECONDS)
        out.append(item)
        if len(out) >= MAX_WORDS:
            break
    out.sort(key=lambda x: (x["t"], x["w"]))
    return out


def parse_lrc_text(text: str) -> tuple[list[dict[str, Any]], list[str]]:
    """Parse enhanced or plain LRC into word timings."""
    if len(text.encode("utf-8")) > 2 * 1024 * 1024:
        raise LyricsResolveError("Lyrics payload is too large.")

    words: list[dict[str, Any]] = []
    warnings: list[str] = []

    for line in text.splitlines()[:100000]:
        trimmed = line.strip()
        if not trimmed or trimmed.startswith(("[ti:", "[ar:", "[al:")):
            continue

        enhanced: list[dict[str, Any]] = []
        for match in _WORD_TAG.finditer(trimmed):
            t = _parse_clock(match.group(1), match.group(2))
            w = _clean_word(match.group(3))
            if t is None or not w:
                continue
            enhanced.append({"t": t, "w": w})

        if enhanced:
            for i, item in enumerate(enhanced):
                nxt = enhanced[i + 1] if i + 1 < len(enhanced) else None
                words.append(
                    {
                        **item,
                        "d": _duration_between(item["t"], nxt["t"] if nxt else None),
                    }
                )
            continue

        line_match = _LINE_TAG.match(trimmed)
        if not line_match:
            continue
        t = _parse_clock(line_match.group(1), line_match.group(2))
        if t is None:
            continue
        rest = _clean_word(line_match.group(3).lstrip())
        if not rest:
            continue
        parts = [p for p in rest.split() if p]
        if len(parts) <= 1:
            words.append({"t": t, "d": 0.5, "w": rest})
            continue

        step = 0.35
        for i, part in enumerate(parts):
            words.append({"t": _round3(t + i * step), "d": step, "w": part})
        warnings.append(
            "Some lines had no word tags; words were spaced evenly from the line time."
        )

    sanitized = sanitize_lyric_words(words)
    if not sanitized:
        raise LyricsResolveError(
            "No timed words were found. Need synced LRC or word timestamps."
        )
    return sanitized, list(dict.fromkeys(warnings))


def _words_payload(
    words: list[dict[str, Any]],
    *,
    source: str,
    warnings: list[str] | None = None,
    meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "version": LYRICS_VERSION,
        "words": words,
        "source": source,
        "warnings": warnings or [],
        "wordCount": len(words),
    }
    if meta:
        out["meta"] = meta
    return out


async def async_lookup_lrclib(
    hass: HomeAssistant,
    *,
    title: str,
    artist: str | None = None,
    duration_seconds: float | None = None,
) -> dict[str, Any]:
    """Fetch synced lyrics from LRCLIB and parse to word timings."""
    title = (title or "").strip()
    if not title:
        raise LyricsResolveError("title is required for lyrics lookup")
    artist = (artist or "").strip() or None
    session = async_get_clientsession(hass)

    candidate: dict[str, Any] | None = None
    if artist and duration_seconds and duration_seconds > 0:
        params = {
            "track_name": title,
            "artist_name": artist,
            "duration": str(int(round(float(duration_seconds)))),
        }
        async with session.get(LRCLIB_GET, params=params, timeout=30) as resp:
            if resp.status == 200:
                candidate = await resp.json(content_type=None)
            elif resp.status not in (404, 400):
                text = await resp.text()
                raise LyricsResolveError(f"LRCLIB get failed ({resp.status}): {text[:200]}")

    if candidate is None:
        candidate = await _search_lrclib(
            session, title=title, artist=artist, duration_seconds=duration_seconds
        )

    synced = candidate.get("syncedLyrics") if isinstance(candidate, dict) else None
    if not isinstance(synced, str) or not synced.strip():
        raise LyricsResolveError("Matched track has no synced lyrics.")

    words, warnings = parse_lrc_text(synced)
    meta = {
        "provider": "lrclib",
        "title": candidate.get("trackName") or title,
        "artist": candidate.get("artistName") or artist,
        "album": candidate.get("albumName"),
        "duration": candidate.get("duration"),
        "instrumental": candidate.get("instrumental") is True,
    }
    return _words_payload(words, source="lookup", warnings=warnings, meta=meta)


async def _search_lrclib(
    session: Any,
    *,
    title: str,
    artist: str | None,
    duration_seconds: float | None,
) -> dict[str, Any]:
    """Search LRCLIB and pick the best synced match."""
    query = f"{title} {artist}".strip() if artist else title
    async with session.get(LRCLIB_SEARCH, params={"q": query}, timeout=30) as resp:
        if resp.status != 200:
            text = await resp.text()
            raise LyricsResolveError(f"LRCLIB search failed ({resp.status}): {text[:200]}")
        rows = await resp.json(content_type=None)

    if not isinstance(rows, list) or not rows:
        raise LyricsResolveError("No synced lyrics found for that title/artist.")

    scored: list[tuple[float, dict[str, Any]]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        synced = row.get("syncedLyrics")
        if not isinstance(synced, str) or not synced.strip():
            continue
        score = 0.0
        if duration_seconds and isinstance(row.get("duration"), (int, float)):
            score = -abs(float(row["duration"]) - float(duration_seconds))
        scored.append((score, row))

    if not scored:
        raise LyricsResolveError(
            "LRCLIB had matches but none included synced (timed) lyrics."
        )
    return max(scored, key=lambda item: item[0])[1]


def _local_faster_whisper() -> bool:
    try:
        import faster_whisper  # noqa: F401
    except ImportError:
        return False
    return True


async def async_whisper_available(hass: HomeAssistant) -> tuple[bool, str | None, str]:
    """Return (ok, error_hint, mode) where mode is local|sidecar|none."""
    if await hass.async_add_executor_job(_local_faster_whisper):
        return True, None, "local"
    session = async_get_clientsession(hass)
    try:
        async with session.get(f"{WHISPER_SIDECAR_URL}/health", timeout=3) as resp:
            if resp.status == 200:
                return True, None, "sidecar"
    except Exception:  # noqa: BLE001 — sidecar optional
        pass
    return (
        False,
        "Whisper is not available in this Home Assistant Python env (Alpine often cannot "
        "install faster-whisper). Run the optional hacls-whisper sidecar on 127.0.0.1:8791, "
        "or install faster-whisper where wheels exist, then retry Transcribe.",
        "none",
    )


def _run_faster_whisper(path: str) -> list[dict[str, Any]]:
    from faster_whisper import WhisperModel

    # Small CPU-friendly default; operators with GPU can change later via settings.
    model = WhisperModel("base", device="cpu", compute_type="int8")
    segments, _info = model.transcribe(path, word_timestamps=True)
    words: list[dict[str, Any]] = []
    for segment in segments:
        for word in getattr(segment, "words", None) or []:
            text = _clean_word(str(getattr(word, "word", "") or ""))
            if not text:
                continue
            start = float(getattr(word, "start", 0.0) or 0.0)
            end = float(getattr(word, "end", start) or start)
            words.append({"t": _round3(start), "d": _duration_between(start, end), "w": text})
            if len(words) >= MAX_WORDS:
                break
        if len(words) >= MAX_WORDS:
            break

    sanitized = sanitize_lyric_words(words)
    if not sanitized:
        raise LyricsResolveError("Whisper produced no word timestamps.")
    return sanitized


async def _async_run_whisper_sidecar(
    hass: HomeAssistant, data: bytes, filename: str
) -> list[dict[str, Any]]:
    from aiohttp import FormData

    session = async_get_clientsession(hass)
    form = FormData()
    form.add_field(
        "file",
        data,
        filename=Path(filename).name or "audio.bin",
        content_type="application/octet-stream",
    )
    async with session.post(
        f"{WHISPER_SIDECAR_URL}/transcribe",
        data=form,
        timeout=WHISPER_TIMEOUT_SEC,
    ) as resp:
        if resp.status >= 400:
            text = await resp.text()
            raise LyricsResolveError(f"Whisper sidecar failed ({resp.status}): {text[:240]}")
        payload = await resp.json(content_type=None)
    words = sanitize_lyric_words(payload.get("words") if isinstance(payload, dict) else None)
    if not words:
        raise LyricsResolveError("Whisper sidecar returned no word timestamps.")
    return words


def _domain(hass: HomeAssistant) -> dict[str, Any]:
    return hass.data.setdefault(DOMAIN, {})


def _jobs(hass: HomeAssistant) -> dict[str, dict[str, Any]]:
    domain = _domain(hass)
    jobs = domain.get(DATA_LYRICS_JOBS)
    if not isinstance(jobs, dict):
        jobs = {}
        domain[DATA_LYRICS_JOBS] = jobs
    return jobs


def _whisper_lock(hass: HomeAssistant) -> asyncio.Lock:
    domain = _domain(hass)
    lock = domain.get(DATA_LYRICS_LOCK)
    if not isinstance(lock, asyncio.Lock):
        lock = asyncio.Lock()
        domain[DATA_LYRICS_LOCK] = lock
    return lock


def _prune_stale_jobs(jobs: dict[str, dict[str, Any]], now: float) -> None:
    stale = [
        jid
        for jid, row in jobs.items()
        if now - float(row.get("createdAt") or 0) > WHISPER_JOB_TTL_SEC
    ]
    for jid in stale:
        jobs.pop(jid, None)


def _set_job(job: dict[str, Any], **fields: Any) -> None:
    job.update(fields)
    job["updatedAt"] = time.time()


def get_job(hass: HomeAssistant, job_id: str) -> dict[str, Any] | None:
    job = _jobs(hass).get(job_id)
    if not isinstance(job, dict):
        return None
    return {
        "jobId": job_id,
        "status": job.get("status"),
        "source": "whisper",
        "message": job.get("message"),
        "words": job.get("words"),
        "version": LYRICS_VERSION,
        "warnings": job.get("warnings") or [],
        "wordCount": job.get("wordCount"),
        "createdAt": job.get("createdAt"),
        "updatedAt": job.get("updatedAt"),
    }


async def async_start_whisper_job(
    hass: HomeAssistant,
    data: bytes,
    filename: str,
) -> dict[str, Any]:
    """Queue a Whisper transcription job; returns job metadata immediately."""
    ok, reason, mode = await async_whisper_available(hass)
    if not ok:
        raise LyricsResolveError(reason or "Whisper unavailable")
    if not data:
        raise LyricsResolveError("Empty audio body")
    if len(data) > MAX_AUDIO_BYTES:
        raise LyricsResolveError(
            f"Audio exceeds maximum of {MAX_AUDIO_BYTES // (1024 * 1024)}MB"
        )

    lock = _whisper_lock(hass)
    if lock.locked():
        raise LyricsResolveError("A Whisper job is already running. Try again shortly.")

    job_id = uuid.uuid4().hex
    now = time.time()
    jobs = _jobs(hass)
    _prune_stale_jobs(jobs, now)

    jobs[job_id] = {
        "status": "queued",
        "createdAt": now,
        "updatedAt": now,
        "message": "Queued",
        "filename": Path(filename).name,
        "mode": mode,
    }

    async def _runner() -> None:
        async with lock:
            _set_job(
                jobs[job_id],
                status="running",
                message="Transcribing…" if mode == "local" else "Transcribing via sidecar…",
            )
            suffix = Path(filename).suffix or ".bin"
            tmp_path: str | None = None
            try:
                if mode == "sidecar":
                    words = await asyncio.wait_for(
                        _async_run_whisper_sidecar(hass, data, filename),
                        timeout=float(WHISPER_TIMEOUT_SEC),
                    )
                else:
                    def _write_tmp() -> str:
                        with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
                            tmp.write(data)
                            return tmp.name

                    tmp_path = await hass.async_add_executor_job(_write_tmp)
                    words = await asyncio.wait_for(
                        hass.async_add_executor_job(_run_faster_whisper, tmp_path),
                        timeout=float(WHISPER_TIMEOUT_SEC),
                    )
                _set_job(
                    jobs[job_id],
                    status="done",
                    words=words,
                    wordCount=len(words),
                    warnings=[],
                    message=f"{len(words)} words from Whisper ({mode})",
                )
            except LyricsResolveError as err:
                _set_job(jobs[job_id], status="error", message=str(err))
            except TimeoutError:
                _set_job(
                    jobs[job_id],
                    status="error",
                    message="Whisper transcription timed out.",
                )
            except Exception:  # noqa: BLE001
                _LOGGER.exception("HACLS Whisper job %s failed", job_id)
                _set_job(
                    jobs[job_id],
                    status="error",
                    message="Whisper transcription failed.",
                )
            finally:
                if tmp_path:
                    def _unlink(path: str = tmp_path) -> None:
                        try:
                            Path(path).unlink(missing_ok=True)
                        except OSError:
                            pass

                    await hass.async_add_executor_job(_unlink)

    hass.async_create_task(_runner())
    return {"jobId": job_id, "status": "queued", "source": "whisper", "mode": mode}


async def async_fetch(
    hass: HomeAssistant,
    body: dict[str, Any],
) -> dict[str, Any]:
    """Handle lookup / auto JSON fetch (not Whisper upload)."""
    source = str(body.get("source") or "lookup").strip().lower()
    if source not in ("lookup", "auto"):
        raise LyricsResolveError("source must be lookup or auto (use /lyrics/whisper for Whisper)")
    title = body.get("title")
    if not isinstance(title, str) or not title.strip():
        raise LyricsResolveError("title is required")
    artist = body.get("artist") if isinstance(body.get("artist"), str) else None
    duration = body.get("durationSeconds")
    duration_f = float(duration) if isinstance(duration, (int, float)) else None

    try:
        return await async_lookup_lrclib(
            hass, title=title.strip(), artist=artist, duration_seconds=duration_f
        )
    except LyricsResolveError:
        if source != "auto":
            raise
        ok, whisper_msg, _mode = await async_whisper_available(hass)
        return {
            "version": LYRICS_VERSION,
            "words": [],
            "source": "auto",
            "needsWhisper": True,
            "whisperAvailable": ok,
            "message": "No synced lyrics found via lookup.",
            "whisperHint": whisper_msg,
            "warnings": [],
            "wordCount": 0,
        }
