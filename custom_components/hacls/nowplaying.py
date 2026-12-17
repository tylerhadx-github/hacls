"""In-integration now-playing state driven by the MQTT play topic.

Uses Home Assistant's MQTT client (no second broker connection, no password in HACLS).
One `build_state()` feeds both the authenticated HTTP view and the now-playing sensor.
`currentPosition` is computed at request time for HTTP only — never stored on the sensor.
"""

from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Callable

from homeassistant.core import HomeAssistant, callback

from .const import (
    DEFAULT_LIGHT_STARTUP_OFFSET,
    DEFAULT_SONG_DURATION_SECONDS,
    IDLE_SONG_TITLE,
    MAPPINGS_FILENAME,
    MAX_MQTT_PAYLOAD_CHARS,
    RESTART_DEBOUNCE_SECONDS,
)

_LOGGER = logging.getLogger(__name__)

_UTC_MIN = datetime.min.replace(tzinfo=UTC)


@dataclass(frozen=True)
class SongMapping:
    """One MQTT payload → song display row."""

    payload: str
    filename: str
    title: str
    duration: float


def _parse_mapping(row: object) -> SongMapping | None:
    if not isinstance(row, dict):
        return None
    payload = row.get("payload")
    filename = row.get("filename")
    if not isinstance(payload, str) or not payload.strip():
        return None
    if not isinstance(filename, str) or not filename.strip():
        return None
    title = row.get("title")
    duration = row.get("duration")
    title_s = title.strip() if isinstance(title, str) and title.strip() else payload.strip()
    try:
        duration_f = float(duration) if duration is not None else 0.0
    except (TypeError, ValueError):
        duration_f = 0.0
    if not (duration_f >= 0) or duration_f > 86400:
        duration_f = 0.0
    return SongMapping(
        payload=payload.strip(),
        filename=filename.strip(),
        title=title_s,
        duration=duration_f,
    )


def load_mappings(path: Path) -> list[SongMapping]:
    """Load mappings from disk. Missing or bad file → empty list (never rewrite the file)."""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    except (OSError, ValueError) as err:
        _LOGGER.warning("HACLS could not read %s: %s", path, err)
        return []
    if not isinstance(raw, list):
        _LOGGER.warning("HACLS song mappings must be a JSON array: %s", path)
        return []
    out: list[SongMapping] = []
    for item in raw:
        mapping = _parse_mapping(item)
        if mapping is not None:
            out.append(mapping)
    return out


def _iso(value: datetime) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=UTC)
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


class NowPlayingService:
    """MQTT play-topic → now-playing state shared by sensor and HTTP."""

    def __init__(
        self,
        hass: HomeAssistant,
        *,
        light_startup_offset: float = DEFAULT_LIGHT_STARTUP_OFFSET,
    ) -> None:
        self.hass = hass
        self.light_startup_offset = light_startup_offset
        self._mappings: dict[str, SongMapping] = {}
        self._payload: str | None = None
        self._song_filename: str | None = None
        self._song_start: datetime = _UTC_MIN
        self._last_update: datetime = _UTC_MIN
        self._end_handle: asyncio.TimerHandle | None = None
        self._listeners: list[Callable[[], None]] = []

    def mappings_path(self) -> Path:
        return Path(self.hass.config.path("hacls", MAPPINGS_FILENAME))

    async def async_load_mappings(self) -> None:
        path = self.mappings_path()
        mappings = await self.hass.async_add_executor_job(load_mappings, path)
        by_payload = {m.payload.casefold(): m for m in mappings}
        self._mappings = by_payload
        _LOGGER.debug("HACLS loaded %s song mapping(s) from %s", len(by_payload), path)

    def add_listener(self, listener: Callable[[], None]) -> Callable[[], None]:
        """Register a no-arg callback for play/end changes. Returns an unsubscribe."""
        self._listeners.append(listener)

        def _remove() -> None:
            if listener in self._listeners:
                self._listeners.remove(listener)

        return _remove

    def _notify(self) -> None:
        for listener in list(self._listeners):
            try:
                listener()
            except Exception:  # noqa: BLE001 — a bad sensor must not break MQTT handling
                _LOGGER.exception("HACLS now-playing listener failed")

    def _find(self, payload: str) -> SongMapping | None:
        return self._mappings.get(payload.casefold())

    def _duration_for(self, payload: str | None) -> float:
        if not payload:
            return 0.0
        mapping = self._find(payload)
        if mapping and mapping.duration > 0:
            return mapping.duration
        return DEFAULT_SONG_DURATION_SECONDS

    def _is_playing(self, now: datetime) -> bool:
        if not self._song_filename or self._song_start == _UTC_MIN:
            return False
        elapsed = (now - self._song_start).total_seconds()
        return elapsed < self.light_startup_offset + self._duration_for(self._payload)

    def build_state(self, *, include_position: bool = True) -> dict[str, Any]:
        """Docker-compatible camelCase state. Position only when include_position is True."""
        now = datetime.now(UTC)
        mapping = self._find(self._payload) if self._payload else None
        has_started = self._song_filename is not None and self._song_start != _UTC_MIN
        duration = self._duration_for(self._payload) if has_started else 0.0
        effective_start = (
            self._song_start + timedelta(seconds=self.light_startup_offset)
            if has_started
            else _UTC_MIN
        )
        position = 0.0
        if include_position and has_started and now >= effective_start:
            position = min(max((now - effective_start).total_seconds(), 0.0), duration)

        title = IDLE_SONG_TITLE
        if mapping is not None:
            title = mapping.title
        elif self._payload:
            title = self._payload

        state: dict[str, Any] = {
            "payload": self._payload,
            "songFilename": self._song_filename,
            "songTitle": title,
            "lastUpdate": _iso(self._last_update) if self._last_update != _UTC_MIN else _iso(_UTC_MIN),
            "startTime": _iso(self._song_start) if has_started else _iso(_UTC_MIN),
            "isPlaying": self._is_playing(now),
            "serverTimeUtc": _iso(now),
            "effectiveStartTimeUtc": _iso(effective_start) if has_started else _iso(_UTC_MIN),
            "duration": duration,
            "lightStartupOffsetSeconds": self.light_startup_offset,
        }
        if include_position:
            state["currentPosition"] = position
        return state

    def sensor_snapshot(self) -> dict[str, Any]:
        """Event-driven fields only (no ticking position)."""
        full = self.build_state(include_position=False)
        return {
            "title": full["songTitle"],
            "payload": full["payload"],
            "is_playing": full["isPlaying"],
            "duration": full["duration"],
            "song_filename": full["songFilename"],
            "start_time": full["startTime"],
            "effective_start_time_utc": full["effectiveStartTimeUtc"],
            "light_startup_offset_seconds": full["lightStartupOffsetSeconds"],
        }

    def _cancel_end_timer(self) -> None:
        if self._end_handle is not None:
            self._end_handle.cancel()
            self._end_handle = None

    def _schedule_end(self, now: datetime) -> None:
        self._cancel_end_timer()
        if not self._is_playing(now):
            return
        remaining = (
            self.light_startup_offset
            + self._duration_for(self._payload)
            - (now - self._song_start).total_seconds()
        )
        delay = min(max(remaining + 0.05, 0.0), 86400.0)
        self._end_handle = self.hass.loop.call_later(delay, self._on_song_end)

    @callback
    def _on_song_end(self) -> None:
        self._end_handle = None
        now = datetime.now(UTC)
        if self._is_playing(now):
            self._schedule_end(now)
            return
        _LOGGER.debug("HACLS song ended")
        self._notify()

    @callback
    def handle_mqtt_payload(self, payload: str) -> None:
        """Apply a play-topic message (already stripped and length-capped)."""
        if not payload:
            return
        now = datetime.now(UTC)
        mapping = self._find(payload)
        is_new = (
            self._payload != payload
            or not self._is_playing(now)
            or (now - self._song_start).total_seconds() >= RESTART_DEBOUNCE_SECONDS
        )
        self._payload = payload
        self._last_update = now
        if is_new:
            self._song_start = now
        if mapping is not None:
            self._song_filename = mapping.filename
            _LOGGER.info(
                "HACLS play: %s → %s (new=%s)",
                payload[:64],
                mapping.title[:64],
                is_new,
            )
        else:
            # Match Docker: unknown payloads are recorded but do not start a playing session.
            self._song_filename = None
            _LOGGER.warning("HACLS unknown song payload (no mapping): %s", payload[:64])
        self._schedule_end(now)
        self._notify()

    def clear_playback(self) -> None:
        """Clear current song so public/now-playing shows idle (schedule kill)."""
        self._cancel_end_timer()
        self._payload = None
        self._song_filename = None
        self._song_start = _UTC_MIN
        self._last_update = datetime.now(UTC)
        self._notify()

    async def async_stop(self) -> None:
        """Cancel timers on unload."""
        self._cancel_end_timer()
        self._listeners.clear()
