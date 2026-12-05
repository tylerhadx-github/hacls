"""Show library under config/hacls/library/."""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import Any

from homeassistant.core import HomeAssistant

from .const import LIBRARY_WARN_BYTES, MAX_AUDIO_BYTES, MAX_SHOW_BYTES
from .nowplaying import SongMapping, _parse_mapping, load_mappings
from .storage_paths import (
    ensure_storage_dirs,
    hacls_root,
    library_audio_path,
    library_index_path,
    library_show_path,
    mappings_path,
    validate_audio_filename,
    validate_show_id,
)

_LOGGER = logging.getLogger(__name__)


class LibraryError(ValueError):
    """Client-facing library validation error."""


def _iso_now() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def empty_index() -> dict[str, Any]:
    return {"version": 1, "shows": []}


def load_index_sync(path: Path) -> dict[str, Any]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return empty_index()
    except (OSError, ValueError) as err:
        _LOGGER.warning("HACLS could not read library index: %s", err)
        return empty_index()
    if not isinstance(raw, dict):
        return empty_index()
    shows = raw.get("shows")
    if not isinstance(shows, list):
        shows = []
    clean_shows: list[dict[str, Any]] = []
    for row in shows:
        if isinstance(row, dict) and isinstance(row.get("id"), str):
            clean_shows.append(row)
    return {"version": 1, "shows": clean_shows}


def save_index_sync(path: Path, index: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(index, indent=2, ensure_ascii=False) + "\n"
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def _index_row_from_show(show_id: str, show: dict[str, Any]) -> dict[str, Any]:
    name = show.get("name") or show.get("title") or show_id
    if not isinstance(name, str) or not name.strip():
        name = show_id
    audio = show.get("audioFileName") or show.get("audioFilename") or show.get("songFilename")
    if not isinstance(audio, str):
        audio = None
    duration = show.get("duration")
    try:
        duration_f = float(duration) if duration is not None else None
    except (TypeError, ValueError):
        duration_f = None
    payload = show.get("mqttTopic") or show.get("mqtt_topic") or show.get("payload") or show_id
    if not isinstance(payload, str):
        payload = show_id
    row: dict[str, Any] = {
        "id": show_id,
        "name": name.strip(),
        "updatedAt": _iso_now(),
        "audioFileName": audio,
        "duration": duration_f,
        "payload": payload.strip(),
    }
    kind = show.get("kind")
    if isinstance(kind, str) and kind.strip():
        row["kind"] = kind.strip()
    return row


def _library_bytes(root: Path) -> int:
    total = 0
    lib = root / "library"
    if not lib.is_dir():
        return 0
    for path in lib.rglob("*"):
        if path.is_file():
            try:
                total += path.stat().st_size
            except OSError:
                continue
    return total


def _warn_library_size(root: Path) -> None:
    total = _library_bytes(root)
    if total >= LIBRARY_WARN_BYTES:
        _LOGGER.warning(
            "HACLS library size is %.1f MB (warn threshold %.0f MB)",
            total / (1024 * 1024),
            LIBRARY_WARN_BYTES / (1024 * 1024),
        )


def list_library_sync(root: Path) -> dict[str, Any]:
    ensure_storage_dirs(root)
    return load_index_sync(library_index_path(root))


def get_show_sync(root: Path, show_id: str) -> dict[str, Any] | None:
    safe = validate_show_id(show_id)
    if safe is None:
        raise LibraryError("Invalid show id")
    path = library_show_path(root, safe)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as err:
        raise LibraryError(f"Could not read show: {err}") from err
    if not isinstance(raw, dict):
        raise LibraryError("Show file must be a JSON object")
    return raw


def put_show_sync(
    root: Path,
    show_id: str,
    show: dict[str, Any],
    *,
    upsert_mapping: bool = True,
) -> dict[str, Any]:
    safe = validate_show_id(show_id)
    if safe is None:
        raise LibraryError("Invalid show id (path characters rejected)")
    if not isinstance(show, dict):
        raise LibraryError("Show body must be a JSON object")

    text = json.dumps(show, ensure_ascii=False)
    if len(text.encode("utf-8")) > MAX_SHOW_BYTES:
        raise LibraryError(f"Show JSON exceeds maximum of {MAX_SHOW_BYTES // (1024 * 1024)}MB")

    ensure_storage_dirs(root)
    path = library_show_path(root, safe)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(text + "\n", encoding="utf-8")
    tmp.replace(path)

    index = load_index_sync(library_index_path(root))
    row = _index_row_from_show(safe, show)
    shows = [s for s in index["shows"] if s.get("id") != safe]
    shows.append(row)
    index["shows"] = shows
    save_index_sync(library_index_path(root), index)

    if upsert_mapping:
        _upsert_mapping_for_show(root, row)

    _warn_library_size(root)
    return row


def delete_show_sync(root: Path, show_id: str, *, delete_audio: bool = False) -> bool:
    safe = validate_show_id(show_id)
    if safe is None:
        raise LibraryError("Invalid show id")
    ensure_storage_dirs(root)
    path = library_show_path(root, safe)
    index = load_index_sync(library_index_path(root))
    audio_name: str | None = None
    for row in index["shows"]:
        if row.get("id") == safe and isinstance(row.get("audioFileName"), str):
            audio_name = row["audioFileName"]
            break

    existed = path.is_file()
    if existed:
        path.unlink()
    index["shows"] = [s for s in index["shows"] if s.get("id") != safe]
    save_index_sync(library_index_path(root), index)

    if delete_audio and audio_name:
        bare = validate_audio_filename(audio_name)
        if bare:
            audio_path = library_audio_path(root, bare)
            if audio_path.is_file():
                audio_path.unlink()
    return existed


def put_audio_sync(root: Path, filename: str, data: bytes) -> str:
    bare = validate_audio_filename(filename)
    if bare is None:
        raise LibraryError(
            "Invalid audio filename (bare name with .mp3/.wav/.m4a/.flac required; "
            "path traversal rejected)"
        )
    if len(data) > MAX_AUDIO_BYTES:
        raise LibraryError(f"Audio exceeds maximum of {MAX_AUDIO_BYTES // (1024 * 1024)}MB")
    ensure_storage_dirs(root)
    path = library_audio_path(root, bare)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_bytes(data)
    tmp.replace(path)
    _warn_library_size(root)
    return bare


def get_audio_path_sync(root: Path, filename: str) -> Path | None:
    bare = validate_audio_filename(filename)
    if bare is None:
        raise LibraryError("Invalid audio filename (path traversal rejected)")
    path = library_audio_path(root, bare)
    if not path.is_file():
        return None
    # Resolve and ensure still under audio dir (defense in depth).
    audio_dir = library_audio_path(root, "x").parent.resolve()
    resolved = path.resolve()
    if audio_dir not in resolved.parents and resolved.parent != audio_dir:
        raise LibraryError("Audio path escaped library directory")
    return resolved


def load_mappings_list_sync(root: Path) -> list[dict[str, Any]]:
    path = mappings_path(root)
    mappings = load_mappings(path)
    return [
        {
            "payload": m.payload,
            "filename": m.filename,
            "title": m.title,
            "duration": m.duration,
        }
        for m in mappings
    ]


def save_mappings_list_sync(root: Path, rows: list[Any]) -> list[dict[str, Any]]:
    if not isinstance(rows, list):
        raise LibraryError("Mappings body must be a JSON array")
    parsed: list[SongMapping] = []
    for item in rows:
        mapping = _parse_mapping(item)
        if mapping is None:
            raise LibraryError(
                "Each mapping needs string payload and filename (optional title, duration)"
            )
        parsed.append(mapping)
    ensure_storage_dirs(root)
    path = mappings_path(root)
    out = [
        {
            "payload": m.payload,
            "filename": m.filename,
            "title": m.title,
            "duration": m.duration,
        }
        for m in parsed
    ]
    text = json.dumps(out, indent=2, ensure_ascii=False) + "\n"
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)
    return out


def _upsert_mapping_for_show(root: Path, row: dict[str, Any]) -> None:
    payload = row.get("payload")
    filename = row.get("audioFileName")
    if not isinstance(payload, str) or not payload.strip():
        return
    if not isinstance(filename, str) or not filename.strip():
        # Mapping without audio still useful for MQTT → title
        filename = f"{row.get('id', 'show')}.mp3"
    path = mappings_path(root)
    existing = load_mappings(path)
    by_payload = {m.payload.casefold(): m for m in existing}
    title = row.get("name") if isinstance(row.get("name"), str) else payload
    duration = row.get("duration")
    try:
        duration_f = float(duration) if duration is not None else 0.0
    except (TypeError, ValueError):
        duration_f = 0.0
    by_payload[payload.strip().casefold()] = SongMapping(
        payload=payload.strip(),
        filename=filename.strip(),
        title=title.strip() if isinstance(title, str) else payload.strip(),
        duration=duration_f if duration_f >= 0 else 0.0,
    )
    out = [
        {
            "payload": m.payload,
            "filename": m.filename,
            "title": m.title,
            "duration": m.duration,
        }
        for m in by_payload.values()
    ]
    # Never create mappings file from empty example overwrite — only when we have rows.
    if not path.is_file() and not out:
        return
    text = json.dumps(out, indent=2, ensure_ascii=False) + "\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


# Async wrappers


async def async_list_library(hass: HomeAssistant) -> dict[str, Any]:
    root = hacls_root(hass)
    return await hass.async_add_executor_job(list_library_sync, root)


async def async_get_show(hass: HomeAssistant, show_id: str) -> dict[str, Any] | None:
    root = hacls_root(hass)
    return await hass.async_add_executor_job(get_show_sync, root, show_id)


async def async_put_show(
    hass: HomeAssistant, show_id: str, show: dict[str, Any], *, upsert_mapping: bool = True
) -> dict[str, Any]:
    root = hacls_root(hass)
    return await hass.async_add_executor_job(
        partial(put_show_sync, root, show_id, show, upsert_mapping=upsert_mapping)
    )


async def async_delete_show(
    hass: HomeAssistant, show_id: str, *, delete_audio: bool = False
) -> bool:
    root = hacls_root(hass)
    return await hass.async_add_executor_job(
        partial(delete_show_sync, root, show_id, delete_audio=delete_audio)
    )


async def async_put_audio(hass: HomeAssistant, filename: str, data: bytes) -> str:
    root = hacls_root(hass)
    return await hass.async_add_executor_job(put_audio_sync, root, filename, data)


async def async_get_audio_path(hass: HomeAssistant, filename: str) -> Path | None:
    root = hacls_root(hass)
    return await hass.async_add_executor_job(get_audio_path_sync, root, filename)


async def async_get_mappings(hass: HomeAssistant) -> list[dict[str, Any]]:
    root = hacls_root(hass)
    return await hass.async_add_executor_job(load_mappings_list_sync, root)


async def async_put_mappings(hass: HomeAssistant, rows: list[Any]) -> list[dict[str, Any]]:
    root = hacls_root(hass)
    return await hass.async_add_executor_job(save_mappings_list_sync, root, rows)
