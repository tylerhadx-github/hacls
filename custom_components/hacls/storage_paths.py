"""Filesystem helpers for config/hacls/ storage."""

from __future__ import annotations

import re
from pathlib import Path

from homeassistant.core import HomeAssistant

from .const import (
    AUDIO_EXTENSIONS,
    HACLS_CONFIG_DIR,
    LIBRARY_AUDIO_DIR,
    LIBRARY_DIR,
    LIBRARY_INDEX_FILENAME,
    LIBRARY_SHOWS_DIR,
    MAPPINGS_FILENAME,
    PLAYLIST_LOOP_BACKUP_DIR,
    SCHEDULE_FILENAME,
    SETTINGS_FILENAME,
)

_SHOW_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_BARE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$")


def hacls_root(hass: HomeAssistant) -> Path:
    """Return config/hacls/."""
    return Path(hass.config.path(HACLS_CONFIG_DIR))


def ensure_storage_dirs(root: Path) -> None:
    """Create the HACLS storage tree (idempotent)."""
    (root / LIBRARY_DIR / LIBRARY_SHOWS_DIR).mkdir(parents=True, exist_ok=True)
    (root / LIBRARY_DIR / LIBRARY_AUDIO_DIR).mkdir(parents=True, exist_ok=True)
    (root / PLAYLIST_LOOP_BACKUP_DIR).mkdir(parents=True, exist_ok=True)


def playlist_loop_backup_dir(root: Path) -> Path:
    return root / PLAYLIST_LOOP_BACKUP_DIR


def settings_path(root: Path) -> Path:
    return root / SETTINGS_FILENAME


def schedule_path(root: Path) -> Path:
    return root / SCHEDULE_FILENAME


def mappings_path(root: Path) -> Path:
    return root / MAPPINGS_FILENAME


def library_index_path(root: Path) -> Path:
    return root / LIBRARY_DIR / LIBRARY_INDEX_FILENAME


def library_show_path(root: Path, show_id: str) -> Path:
    return root / LIBRARY_DIR / LIBRARY_SHOWS_DIR / f"{show_id}.json"


def library_audio_path(root: Path, filename: str) -> Path:
    return root / LIBRARY_DIR / LIBRARY_AUDIO_DIR / filename


def validate_show_id(show_id: str) -> str | None:
    """Return a safe show id, or None when rejected (path traversal / empty)."""
    if not isinstance(show_id, str):
        return None
    value = show_id.strip()
    if not value or "/" in value or "\\" in value or ".." in value:
        return None
    if not _SHOW_ID_RE.match(value):
        return None
    return value


def validate_audio_filename(filename: str) -> str | None:
    """Return a bare audio filename under library/audio/, or None when rejected."""
    if not isinstance(filename, str):
        return None
    # Reject any path component; only the final name may be used.
    bare = Path(filename).name
    if bare != filename.strip() or not bare:
        return None
    if "/" in bare or "\\" in bare or ".." in bare:
        return None
    if not _BARE_NAME_RE.match(bare):
        return None
    lower = bare.lower()
    if not any(lower.endswith(ext) for ext in AUDIO_EXTENSIONS):
        return None
    return bare
