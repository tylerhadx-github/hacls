"""Show schedule: window check, MQTT play publish, playlist advance."""

from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Callable

from homeassistant.components import mqtt
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.util import dt as dt_util

from .const import (
    CONF_MQTT_TOPIC,
    DATA_NOWPLAYING,
    DEFAULT_GAP_SECONDS,
    DEFAULT_LIGHT_STARTUP_OFFSET,
    DEFAULT_MQTT_PLAY_TOPIC,
    DEFAULT_SONG_DURATION_SECONDS,
    DOMAIN,
    LOOP_MODE_HA_AUTOMATION,
    LOOP_MODE_MQTT_PUBLISHER,
    LOOP_MODES,
    SCHEDULE_STATE_IDLE,
    SCHEDULE_STATE_PLAYING,
    SCHEDULE_STATE_STOPPED,
    SCHEDULE_STATE_WAITING,
)
from .library import LibraryError, get_show_sync, list_library_sync
from .settings import load_settings_sync
from .storage_paths import (
    ensure_storage_dirs,
    hacls_root,
    schedule_path,
    settings_path,
)

_LOGGER = logging.getLogger(__name__)


class ScheduleError(ValueError):
    """Client-facing schedule validation error."""


def default_schedule() -> dict[str, Any]:
    return {
        "version": 1,
        "enabled": False,
        "playlist": [],
        "forceOutsideWindow": False,
        "loopMode": LOOP_MODE_MQTT_PUBLISHER,
        "haLoop": None,
    }


def load_schedule_sync(path: Path) -> dict[str, Any]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default_schedule()
    except (OSError, ValueError) as err:
        _LOGGER.warning("HACLS could not read schedule: %s", err)
        return default_schedule()
    if not isinstance(raw, dict):
        return default_schedule()
    return normalize_schedule(raw)


def save_schedule_sync(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def normalize_schedule(raw: dict[str, Any]) -> dict[str, Any]:
    out = default_schedule()
    if isinstance(raw.get("enabled"), bool):
        out["enabled"] = raw["enabled"]
    if isinstance(raw.get("forceOutsideWindow"), bool):
        out["forceOutsideWindow"] = raw["forceOutsideWindow"]
    playlist = raw.get("playlist")
    if isinstance(playlist, list):
        clean: list[str] = []
        for item in playlist:
            if isinstance(item, str) and item.strip():
                clean.append(item.strip())
        out["playlist"] = clean
    loop_mode = raw.get("loopMode")
    if loop_mode in LOOP_MODES:
        out["loopMode"] = loop_mode
    ha_loop = raw.get("haLoop")
    if isinstance(ha_loop, dict):
        cleaned: dict[str, Any] = {}
        for key in ("configId", "lastWrittenSha256", "writtenAt", "entityIdHint", "alias"):
            value = ha_loop.get(key)
            if isinstance(value, str) and value.strip():
                cleaned[key] = value.strip()
        out["haLoop"] = cleaned or None
    elif ha_loop is None:
        out["haLoop"] = None
    out["version"] = 1
    return out


def validate_schedule_body(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ScheduleError("Schedule body must be a JSON object")
    if "loopMode" in raw and raw["loopMode"] not in LOOP_MODES:
        raise ScheduleError(
            f"loopMode must be one of: {', '.join(LOOP_MODES)}"
        )
    return normalize_schedule(raw)


def _parse_hhmmss(value: str) -> tuple[int, int, int]:
    parts = value.strip().split(":")
    hour = int(parts[0])
    minute = int(parts[1]) if len(parts) > 1 else 0
    second = int(parts[2]) if len(parts) > 2 else 0
    return hour, minute, second


def _local_tz(hass: HomeAssistant):
    """HA's default timezone; already resolved, so this does not hit disk."""
    return dt_util.get_default_time_zone()


def window_bounds(
    hass: HomeAssistant,
    settings: dict[str, Any],
    *,
    now: datetime | None = None,
) -> tuple[datetime | None, datetime | None, str | None]:
    """Return (window_start, window_end, error). Datetimes are timezone-aware local."""
    now = now or dt_util.now()
    if now.tzinfo is None:
        now = now.replace(tzinfo=UTC)
    local_tz = _local_tz(hass)
    local_now = now.astimezone(local_tz)

    show_window = settings.get("showWindow") or {}
    start_cfg = show_window.get("start") or {}
    end_raw = show_window.get("end") or "22:00:00"
    try:
        end_h, end_m, end_s = _parse_hhmmss(str(end_raw))
    except (TypeError, ValueError):
        return None, None, "invalid showWindow.end"

    end_local = local_now.replace(hour=end_h, minute=end_m, second=end_s, microsecond=0)

    mode = start_cfg.get("mode", "sunset")
    offset_minutes = int(start_cfg.get("offsetMinutes") or 0)

    start_local: datetime | None = None
    if mode == "clock":
        clock = start_cfg.get("time") or "17:00:00"
        try:
            sh, sm, ss = _parse_hhmmss(str(clock))
        except (TypeError, ValueError):
            return None, None, "invalid showWindow.start.time"
        start_local = local_now.replace(hour=sh, minute=sm, second=ss, microsecond=0)
        start_local = start_local + timedelta(minutes=offset_minutes)
    else:
        # sunset via sun.sun
        sun = hass.states.get("sun.sun")
        if sun is None:
            return None, None, "sun.sun unavailable"
        next_setting = sun.attributes.get("next_setting")
        # Prefer today's setting: if next_setting is tomorrow and we're after end, use rising logic.
        # Also use elevation / rising as fallback signals.
        setting_dt = dt_util.parse_datetime(str(next_setting)) if next_setting else None
        if setting_dt is None:
            # Fall back: if sun is below horizon, treat start as already passed today.
            if sun.state == "below_horizon":
                start_local = local_now.replace(hour=0, minute=0, second=0, microsecond=0)
            else:
                return None, None, "sun.sun next_setting unavailable"
        else:
            if setting_dt.tzinfo is None:
                setting_dt = setting_dt.replace(tzinfo=UTC)
            start_local = setting_dt.astimezone(local_tz) + timedelta(minutes=offset_minutes)
            # If next_setting is tomorrow (already past today's sunset), use today's by subtracting a day
            # when local_now is after yesterday's equivalent — HA's next_setting flips after sunset.
            if start_local.date() > local_now.date() and sun.state == "below_horizon":
                # After sunset: window started at the most recent setting (approx start_local - 1 day)
                candidate = start_local - timedelta(days=1)
                start_local = candidate

    if start_local is None:
        return None, None, "could not compute window start"

    # If end is before start on the clock (overnight), push end to next day.
    if end_local <= start_local:
        end_local = end_local + timedelta(days=1)

    return start_local, end_local, None


def is_within_window(
    hass: HomeAssistant,
    settings: dict[str, Any],
    *,
    now: datetime | None = None,
) -> tuple[bool, str | None]:
    """Return (active, error_reason). error_reason set when sunset unusable."""
    now = now or dt_util.now()
    start, end, err = window_bounds(hass, settings, now=now)
    if err or start is None or end is None:
        return False, err or "window unavailable"
    local_tz = _local_tz(hass)
    local_now = now.astimezone(local_tz)
    return start <= local_now < end, None


@dataclass
class ScheduleSnapshot:
    state: str = SCHEDULE_STATE_IDLE
    enabled: bool = False
    window_active: bool = False
    current_show_id: str | None = None
    next_show_id: str | None = None
    playlist_index: int = 0
    ends_at: str | None = None


@dataclass
class ScheduleService:
    """Owns schedule.json loop timers and publishes play payloads."""

    hass: HomeAssistant
    entry: ConfigEntry
    _schedule: dict[str, Any] = field(default_factory=default_schedule)
    _settings: dict[str, Any] = field(default_factory=dict)
    _index: int = 0
    _state: str = SCHEDULE_STATE_IDLE
    _current_show_id: str | None = None
    _ends_at: datetime | None = None
    _timer: asyncio.TimerHandle | None = None
    _window_timer: asyncio.TimerHandle | None = None
    _listeners: list[Callable[[], None]] = field(default_factory=list)
    _manual_stopped: bool = False
    _publishing: bool = False
    _publish_lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    def add_listener(self, listener: Callable[[], None]) -> Callable[[], None]:
        self._listeners.append(listener)

        def _remove() -> None:
            if listener in self._listeners:
                self._listeners.remove(listener)

        return _remove

    def _notify(self) -> None:
        for listener in list(self._listeners):
            try:
                listener()
            except Exception:  # noqa: BLE001
                _LOGGER.exception("HACLS schedule listener failed")

    def snapshot(self) -> ScheduleSnapshot:
        playlist = self._schedule.get("playlist") or []
        next_id = None
        if playlist:
            next_idx = self._index % len(playlist) if self._state != SCHEDULE_STATE_PLAYING else (self._index + 1) % len(playlist)
            if self._state == SCHEDULE_STATE_PLAYING and len(playlist) > 0:
                next_id = playlist[next_idx]
            elif self._state in (SCHEDULE_STATE_WAITING, SCHEDULE_STATE_IDLE) and playlist:
                next_id = playlist[self._index % len(playlist)]
            elif playlist:
                next_id = playlist[self._index % len(playlist)]
        ends = None
        if self._ends_at is not None:
            ends = self._ends_at.astimezone(UTC).isoformat().replace("+00:00", "Z")
        window_active, _ = is_within_window(self.hass, self._settings)
        return ScheduleSnapshot(
            state=self._state,
            enabled=bool(self._schedule.get("enabled")),
            window_active=window_active,
            current_show_id=self._current_show_id,
            next_show_id=next_id,
            playlist_index=self._index,
            ends_at=ends,
        )

    def sensor_attributes(self) -> dict[str, Any]:
        snap = self.snapshot()
        return {
            "enabled": snap.enabled,
            "window_active": snap.window_active,
            "current_show_id": snap.current_show_id,
            "next_show_id": snap.next_show_id,
            "playlist_index": snap.playlist_index,
            "ends_at": snap.ends_at,
        }

    async def async_load(self) -> None:
        root = hacls_root(self.hass)

        def _load() -> tuple[dict[str, Any], dict[str, Any]]:
            ensure_storage_dirs(root)
            return (
                load_schedule_sync(schedule_path(root)),
                load_settings_sync(settings_path(root)),
            )

        self._schedule, self._settings = await self.hass.async_add_executor_job(_load)
        if self._schedule.get("loopMode") == LOOP_MODE_HA_AUTOMATION:
            # HACLS no longer owns or writes HA automations; the MQTT scheduler runs the night.
            migrated = {**self._schedule, "loopMode": LOOP_MODE_MQTT_PUBLISHER}
            self._schedule = normalize_schedule(migrated)

            def _save_migrated() -> None:
                save_schedule_sync(schedule_path(root), self._schedule)

            await self.hass.async_add_executor_job(_save_migrated)
            _LOGGER.info(
                "HACLS migrated schedule loopMode from ha_automation to mqtt_publisher"
            )
        self._apply_idle_state()
        self._arm_window_watch()
        if self._schedule.get("enabled") and not self._manual_stopped:
            await self.async_evaluate()

    async def async_reload_settings(self) -> None:
        root = hacls_root(self.hass)
        self._settings = await self.hass.async_add_executor_job(
            load_settings_sync, settings_path(root)
        )
        # Keep now-playing offset in sync.
        service = (self.hass.data.get(DOMAIN) or {}).get(DATA_NOWPLAYING)
        offset = self._settings.get("lightStartupOffsetSeconds")
        if service is not None and isinstance(offset, (int, float)):
            service.light_startup_offset = float(offset)

    async def async_reload_from_disk(self) -> None:
        """Reload schedule.json after an external writer (HA-loop apply/restore)."""
        root = hacls_root(self.hass)
        self._schedule = await self.hass.async_add_executor_job(
            load_schedule_sync, schedule_path(root)
        )
        if self._schedule.get("loopMode") == LOOP_MODE_HA_AUTOMATION:
            migrated = {**self._schedule, "loopMode": LOOP_MODE_MQTT_PUBLISHER}
            self._schedule = normalize_schedule(migrated)

            def _save_migrated() -> None:
                save_schedule_sync(schedule_path(root), self._schedule)

            await self.hass.async_add_executor_job(_save_migrated)
            _LOGGER.info(
                "HACLS migrated schedule loopMode from ha_automation to mqtt_publisher"
            )
        self._notify()

    def _loop_mode(self) -> str:
        mode = self._schedule.get("loopMode")
        return mode if mode in LOOP_MODES else LOOP_MODE_MQTT_PUBLISHER

    def is_ha_automation_mode(self) -> bool:
        # Runtime loop is always the in-integration MQTT scheduler.
        return False

    async def async_save_schedule(self, data: dict[str, Any]) -> dict[str, Any]:
        # Preserve haLoop fingerprint unless the caller explicitly sends a dict.
        # HTTP PUT normalize may set haLoop=None when the client omits it.
        incoming = dict(data)
        confirm_mode = bool(incoming.pop("confirmLoopMode", False))
        existing_ha = self._schedule.get("haLoop")
        if isinstance(existing_ha, dict) and not isinstance(incoming.get("haLoop"), dict):
            incoming["haLoop"] = existing_ha
        normalized = normalize_schedule(incoming)
        if normalized.get("loopMode") == LOOP_MODE_HA_AUTOMATION:
            raise ScheduleError(
                "HA-owned loop writes are disabled. HACLS runs the nightly loop "
                "itself. Copy generated YAML from preview if you want an automation."
            )
        await self._async_validate_loop_mode_transition(
            normalized, confirm_loop_mode=confirm_mode
        )
        root = hacls_root(self.hass)

        def _save() -> None:
            ensure_storage_dirs(root)
            save_schedule_sync(schedule_path(root), normalized)

        await self.hass.async_add_executor_job(_save)
        was_enabled = bool(self._schedule.get("enabled"))
        was_mode = self._loop_mode()
        self._schedule = normalized
        new_mode = self._loop_mode()

        # Switching into HA mode always stops the MQTT publisher.
        if new_mode == LOOP_MODE_HA_AUTOMATION and was_mode != LOOP_MODE_HA_AUTOMATION:
            self._cancel_timer()
            self._current_show_id = None
            self._ends_at = None
            self._publishing = False
            self._state = SCHEDULE_STATE_IDLE
            # Leave HA automation off until switch/UI enables it (do not auto-start).
            if normalized.get("enabled"):
                # Persist enabled=false until explicit start in HA mode after mode switch.
                normalized = {**normalized, "enabled": False}
                self._schedule = normalized

                def _save_disabled() -> None:
                    save_schedule_sync(schedule_path(root), normalized)

                await self.hass.async_add_executor_job(_save_disabled)
            self._notify()
            return normalized

        if new_mode == LOOP_MODE_HA_AUTOMATION:
            if normalized.get("enabled") and not was_enabled:
                self._manual_stopped = False
                await self.async_start(force=False)
            elif not normalized.get("enabled") and was_enabled:
                await self.async_stop()
            else:
                self._apply_idle_state()
                self._notify()
            return normalized

        if normalized.get("enabled") and not was_enabled:
            self._manual_stopped = False
            await self.async_start(force=False)
        elif not normalized.get("enabled") and was_enabled:
            await self.async_stop()
        else:
            self._apply_idle_state()
            self._notify()
        return normalized

    async def _async_validate_loop_mode_transition(
        self, normalized: dict[str, Any], *, confirm_loop_mode: bool = False
    ) -> None:
        """Enforce ADR-010 mode-switch preconditions (raises ScheduleError → 409 via HTTP)."""
        new_mode = normalized.get("loopMode") or LOOP_MODE_MQTT_PUBLISHER
        old_mode = self._loop_mode()
        if new_mode == old_mode:
            # Still block enabling MQTT publisher while HA loop is on.
            if (
                new_mode == LOOP_MODE_MQTT_PUBLISHER
                and normalized.get("enabled")
                and not self._schedule.get("enabled")
            ):
                from .ha_playlist_loop import ha_loop_is_on

                if ha_loop_is_on(self.hass, self._settings):
                    raise ScheduleError(
                        "Refuse enabling MQTT publisher while the HA playlist loop is on; "
                        "disable the HA automation first"
                    )
            return

        if not confirm_loop_mode:
            raise ScheduleError(
                "Changing loopMode requires confirmLoopMode: true"
            )

        from .ha_playlist_loop import ha_loop_is_on, resolve_loop_target

        if new_mode == LOOP_MODE_HA_AUTOMATION:
            target = resolve_loop_target(self.hass, self._settings)
            ha_meta = normalized.get("haLoop") or self._schedule.get("haLoop")
            managed = isinstance(ha_meta, dict) and isinstance(ha_meta.get("configId"), str)
            if target.get("mode") == "blocked":
                raise ScheduleError(target.get("reason") or "HA loop target blocked")
            if not managed and target.get("mode") != "adopt":
                raise ScheduleError(
                    "Switching to ha_automation requires a managed loop; "
                    "preview & apply the HA automation first"
                )
            # Force publisher stopped — caller persists enabled separately.
            return

        if new_mode == LOOP_MODE_MQTT_PUBLISHER:
            if ha_loop_is_on(self.hass, self._settings):
                raise ScheduleError(
                    "Disable the HA playlist-loop automation before switching back "
                    "to mqtt_publisher"
                )
            if normalized.get("enabled") and ha_loop_is_on(self.hass, self._settings):
                raise ScheduleError(
                    "Refuse enabling MQTT publisher while the HA playlist loop is on"
                )

    def get_schedule(self) -> dict[str, Any]:
        return dict(self._schedule)

    def playlist_index(self) -> int:
        return int(self._index)

    def set_playlist_index(self, value: int) -> None:
        playlist = list(self._schedule.get("playlist") or [])
        limit = max(0, len(playlist) - 1) if playlist else 0
        self._index = max(0, min(int(value), limit))
        self._notify()

    def _topic(self) -> str:
        merged = {**(self.entry.data or {}), **(self.entry.options or {})}
        topic = merged.get(CONF_MQTT_TOPIC) or DEFAULT_MQTT_PLAY_TOPIC
        return topic if isinstance(topic, str) and topic.strip() else DEFAULT_MQTT_PLAY_TOPIC

    def _resolve_show_payload(self, show_id: str) -> tuple[str, float, str]:
        """Return (show_id, duration_seconds, mqtt_payload) or raise ScheduleError."""
        root = hacls_root(self.hass)
        index = list_library_sync(root)
        row = next((s for s in index.get("shows", []) if s.get("id") == show_id), None)
        try:
            show = get_show_sync(root, show_id)
        except LibraryError:
            show = None
        if show is None and row is None:
            raise ScheduleError(f"Unknown show '{show_id}'")

        payload: str | None = None
        if isinstance(row, dict) and isinstance(row.get("payload"), str) and row["payload"].strip():
            payload = row["payload"].strip()
        if show and isinstance(show.get("mqttTopic"), str) and show["mqttTopic"].strip():
            payload = show["mqttTopic"].strip()
        if show and isinstance(show.get("payload"), str) and show["payload"].strip():
            payload = show["payload"].strip()

        topic = self._topic()
        # Bad imports sometimes stored the play topic as the payload — fall back to mappings.
        if not payload or payload == topic or "/" in payload:
            from .nowplaying import load_mappings

            mappings = load_mappings(root / "song-mappings.json")
            audio = None
            if isinstance(row, dict) and isinstance(row.get("audioFileName"), str):
                audio = row["audioFileName"]
            if show and isinstance(show.get("audioFileName"), str):
                audio = show["audioFileName"]
            name = None
            if isinstance(row, dict) and isinstance(row.get("name"), str):
                name = row["name"]
            slug = show_id.removeprefix("show_").casefold()
            for mapping in mappings:
                if audio and mapping.filename == audio:
                    payload = mapping.payload
                    break
                if name and mapping.title.casefold() == name.casefold():
                    payload = mapping.payload
                    break
                if mapping.payload.casefold() == slug or mapping.filename.casefold().startswith(
                    slug
                ):
                    payload = mapping.payload
                    break
        if not payload:
            payload = show_id

        duration = 0.0
        if isinstance(row, dict) and isinstance(row.get("duration"), (int, float)):
            duration = float(row["duration"])
        if show and isinstance(show.get("duration"), (int, float)):
            duration = float(show["duration"])
        if duration <= 0:
            duration = DEFAULT_SONG_DURATION_SECONDS
        return show_id, duration, payload

    async def async_play_once(self, show_id: str) -> dict[str, Any]:
        """Publish one show's MQTT play payload without enabling the nightly loop."""
        if not isinstance(show_id, str) or not show_id.strip():
            raise ScheduleError("showId is required")
        show_id = show_id.strip()

        def _resolve() -> tuple[str, float, str]:
            return self._resolve_show_payload(show_id)

        resolved_id, duration, payload = await self.hass.async_add_executor_job(_resolve)
        topic = self._topic()
        try:
            await mqtt.async_publish(self.hass, topic, payload, qos=0, retain=False)
        except Exception as err:  # noqa: BLE001
            _LOGGER.exception("HACLS play-once failed to publish")
            raise ScheduleError(f"Could not publish play payload: {err}") from err

        _LOGGER.info(
            "HACLS play-once: %s → topic %s payload %s (loop unchanged)",
            resolved_id,
            topic,
            payload[:64],
        )
        return {
            "ok": True,
            "showId": resolved_id,
            "payload": payload,
            "topic": topic,
            "duration": duration,
            "scheduleEnabled": bool(self._schedule.get("enabled")),
        }

    def _cancel_timer(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _cancel_window_timer(self) -> None:
        if self._window_timer is not None:
            self._window_timer.cancel()
            self._window_timer = None

    def _arm_window_watch(self) -> None:
        """Re-evaluate periodically so sunset→end transitions are noticed."""
        self._cancel_window_timer()

        @callback
        def _tick() -> None:
            self._window_timer = None
            self.hass.async_create_task(self.async_evaluate())
            self._arm_window_watch()

        self._window_timer = self.hass.loop.call_later(60.0, _tick)

    def _apply_idle_state(self) -> None:
        enabled = bool(self._schedule.get("enabled"))
        if self._manual_stopped and enabled:
            self._state = SCHEDULE_STATE_STOPPED
        elif not enabled:
            self._state = SCHEDULE_STATE_IDLE
            self._current_show_id = None
            self._ends_at = None
        else:
            active, err = is_within_window(self.hass, self._settings)
            if err:
                self._state = SCHEDULE_STATE_WAITING
            elif active:
                # Will be playing once evaluate publishes
                if self._state != SCHEDULE_STATE_PLAYING:
                    self._state = SCHEDULE_STATE_WAITING
            else:
                self._state = SCHEDULE_STATE_WAITING

    async def async_evaluate(self) -> None:
        """Start or stop based on enabled + window."""
        # HA-owned loop: never MQTT-publish; HA automation owns the night.
        if self.is_ha_automation_mode():
            self._cancel_timer()
            self._apply_idle_state()
            self._notify()
            return
        if not self._schedule.get("enabled") or self._manual_stopped:
            self._apply_idle_state()
            self._notify()
            return
        active, err = is_within_window(self.hass, self._settings)
        if err:
            _LOGGER.warning("HACLS schedule window: %s — waiting", err)
            self._cancel_timer()
            self._state = SCHEDULE_STATE_WAITING
            self._current_show_id = None
            self._ends_at = None
            self._notify()
            return
        if not active:
            if self._state == SCHEDULE_STATE_PLAYING:
                _LOGGER.info("HACLS schedule: outside show window, stopping advances")
            self._cancel_timer()
            self._state = SCHEDULE_STATE_WAITING
            self._current_show_id = None
            self._ends_at = None
            self._notify()
            return
        if self._state != SCHEDULE_STATE_PLAYING and not self._publishing:
            await self._async_publish_current(force=False)

    async def async_start(self, *, force: bool = False) -> dict[str, Any]:
        self._manual_stopped = False
        if not self._schedule.get("enabled"):
            # Starting implies enable for the loop helper; persist.
            updated = {**self._schedule, "enabled": True}
            root = hacls_root(self.hass)

            def _save() -> None:
                ensure_storage_dirs(root)
                save_schedule_sync(schedule_path(root), normalize_schedule(updated))

            await self.hass.async_add_executor_job(_save)
            self._schedule = normalize_schedule(updated)

        if self.is_ha_automation_mode():
            from .ha_playlist_loop import async_set_ha_loop_enabled

            result = await async_set_ha_loop_enabled(
                self.hass, self._settings, self._schedule, True
            )
            self._state = SCHEDULE_STATE_PLAYING
            self._notify()
            return {"ok": True, "state": self._state, "haLoop": result}

        if self._state == SCHEDULE_STATE_PLAYING and not force:
            return {"ok": True, "reason": "already_playing", "state": self._state}

        active, err = is_within_window(self.hass, self._settings)
        if err and not force:
            self._state = SCHEDULE_STATE_WAITING
            self._notify()
            return {"ok": False, "reason": err, "state": self._state}
        if not active and not force and not self._schedule.get("forceOutsideWindow"):
            self._state = SCHEDULE_STATE_WAITING
            self._notify()
            return {"ok": False, "reason": "outside_window", "state": self._state}

        await self._async_publish_current(force=force)
        return {"ok": True, "state": self._state}

    async def async_stop(self) -> dict[str, Any]:
        self._manual_stopped = True
        self._cancel_timer()
        self._current_show_id = None
        self._ends_at = None
        self._state = SCHEDULE_STATE_STOPPED
        if self.is_ha_automation_mode():
            from .ha_playlist_loop import async_set_ha_loop_enabled

            try:
                await async_set_ha_loop_enabled(
                    self.hass, self._settings, self._schedule, False
                )
            except ScheduleError as err:
                self._notify()
                return {"ok": False, "reason": str(err), "state": self._state}
            # Kill sticks: flip schedule.enabled / switch.hacls_schedule off.
            if self._schedule.get("enabled"):
                updated = {**self._schedule, "enabled": False}
                root = hacls_root(self.hass)

                def _save() -> None:
                    ensure_storage_dirs(root)
                    save_schedule_sync(schedule_path(root), normalize_schedule(updated))

                await self.hass.async_add_executor_job(_save)
                self._schedule = normalize_schedule(updated)
                self._state = SCHEDULE_STATE_IDLE
                self._manual_stopped = False
        np = (self.hass.data.get(DOMAIN) or {}).get(DATA_NOWPLAYING)
        clear = getattr(np, "clear_playback", None)
        if callable(clear):
            clear()
        self._notify()
        return {"ok": True, "state": self._state}

    async def async_set_enabled(self, enabled: bool) -> None:
        if enabled and not self.is_ha_automation_mode():
            from .ha_playlist_loop import ha_loop_is_on

            if ha_loop_is_on(self.hass, self._settings):
                raise ScheduleError(
                    "Refuse enabling MQTT publisher while the HA playlist loop is on; "
                    "disable the HA automation first"
                )
        updated = {**self._schedule, "enabled": enabled}
        root = hacls_root(self.hass)

        def _save() -> None:
            ensure_storage_dirs(root)
            save_schedule_sync(schedule_path(root), normalize_schedule(updated))

        await self.hass.async_add_executor_job(_save)
        self._schedule = normalize_schedule(updated)
        if enabled:
            self._manual_stopped = False
            await self.async_start(force=False)
        else:
            await self.async_stop()
            self._state = SCHEDULE_STATE_IDLE
            self._manual_stopped = False
            self._notify()

    async def _async_publish_current(self, *, force: bool = False) -> None:
        """Publish the current playlist item. Serialized so evaluate/start cannot double-fire."""
        if self.is_ha_automation_mode():
            _LOGGER.debug("HACLS schedule: skipping MQTT publish (ha_automation mode)")
            return
        async with self._publish_lock:
            if self._publishing:
                return
            # Overlapping evaluate while already playing must not republish.
            # Advance/start(force) pass force=True to move to the next cue.
            if not force and self._state == SCHEDULE_STATE_PLAYING:
                return
            self._publishing = True
            try:
                await self._async_publish_current_unlocked()
            finally:
                self._publishing = False

    async def _async_publish_current_unlocked(self) -> None:
        playlist: list[str] = list(self._schedule.get("playlist") or [])
        if not playlist:
            _LOGGER.warning("HACLS schedule: playlist empty")
            self._state = SCHEDULE_STATE_WAITING
            self._current_show_id = None
            self._ends_at = None
            self._cancel_timer()
            self._notify()
            return

        # Skip unknown items without stalling.
        attempts = 0
        show_id = None
        duration = DEFAULT_SONG_DURATION_SECONDS
        payload = None
        root = hacls_root(self.hass)

        while attempts < len(playlist):
            candidate = playlist[self._index % len(playlist)]
            attempts += 1

            def _resolve(cid: str = candidate) -> tuple[str | None, float, str | None]:
                index = list_library_sync(root)
                row = next((s for s in index.get("shows", []) if s.get("id") == cid), None)
                try:
                    show = get_show_sync(root, cid)
                except LibraryError:
                    show = None
                if show is None and row is None:
                    return None, 0.0, None
                pl = None
                if isinstance(row, dict) and isinstance(row.get("payload"), str):
                    pl = row["payload"]
                if show and isinstance(show.get("mqttTopic"), str) and show["mqttTopic"].strip():
                    pl = show["mqttTopic"].strip()
                if not pl:
                    pl = cid
                dur = 0.0
                if isinstance(row, dict) and isinstance(row.get("duration"), (int, float)):
                    dur = float(row["duration"])
                if show and isinstance(show.get("duration"), (int, float)):
                    dur = float(show["duration"])
                if dur <= 0:
                    dur = DEFAULT_SONG_DURATION_SECONDS
                return cid, dur, pl

            resolved_id, duration, payload = await self.hass.async_add_executor_job(_resolve)
            if resolved_id is None or payload is None:
                _LOGGER.warning(
                    "HACLS schedule: unknown show %s — skipping", candidate
                )
                self._index = (self._index + 1) % len(playlist)
                continue
            show_id = resolved_id
            break

        if show_id is None or payload is None:
            self._state = SCHEDULE_STATE_WAITING
            self._notify()
            return

        topic = self._topic()
        try:
            await mqtt.async_publish(self.hass, topic, payload, qos=0, retain=False)
        except Exception:  # noqa: BLE001
            _LOGGER.exception("HACLS schedule failed to publish play payload")
            self._state = SCHEDULE_STATE_WAITING
            self._notify()
            return

        _LOGGER.info(
            "HACLS schedule play: %s → topic %s payload %s",
            show_id,
            topic,
            payload[:64],
        )
        now = datetime.now(UTC)
        gap = float(self._settings.get("gapSeconds") or DEFAULT_GAP_SECONDS)
        offset = float(
            self._settings.get("lightStartupOffsetSeconds") or DEFAULT_LIGHT_STARTUP_OFFSET
        )
        total = offset + duration + gap
        self._current_show_id = show_id
        self._ends_at = now + timedelta(seconds=total)
        self._state = SCHEDULE_STATE_PLAYING
        self._cancel_timer()

        @callback
        def _advance() -> None:
            self._timer = None
            self.hass.async_create_task(self._async_advance())

        self._timer = self.hass.loop.call_later(total, _advance)
        self._notify()

    async def _async_advance(self) -> None:
        if self.is_ha_automation_mode():
            self._cancel_timer()
            self._apply_idle_state()
            self._notify()
            return
        playlist = list(self._schedule.get("playlist") or [])
        if playlist:
            self._index = (self._index + 1) % len(playlist)
        if not self._schedule.get("enabled") or self._manual_stopped:
            self._apply_idle_state()
            self._notify()
            return
        active, err = is_within_window(self.hass, self._settings)
        if err or not active:
            self._state = SCHEDULE_STATE_WAITING
            self._current_show_id = None
            self._ends_at = None
            self._notify()
            return
        await self._async_publish_current(force=True)

    async def async_stop_service(self) -> None:
        self._cancel_timer()
        self._cancel_window_timer()
        self._listeners.clear()
