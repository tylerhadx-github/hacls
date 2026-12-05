"""HA-owned playlist loop: preview/apply/backup/restore via Automation Config API.

Writes use Home Assistant's config-edit helpers (same store as
``/api/config/automation/config/{id}``) — never raw ``automations.yaml`` /
``.storage`` file edits from HACLS. See ADR-010 and the delivery freeze.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError

from .const import (
    CONF_MQTT_TOPIC,
    DEFAULT_GAP_SECONDS,
    DEFAULT_LIGHT_STARTUP_OFFSET,
    DEFAULT_MQTT_PLAY_TOPIC,
    DEFAULT_PLAYLIST_LOOP_ALIAS,
    DEFAULT_PLAYLIST_LOOP_CONFIG_ID,
    DEFAULT_SONG_DURATION_SECONDS,
    LOOP_MODE_HA_AUTOMATION,
    LOOP_MODE_MQTT_PUBLISHER,
    MAX_HA_LOOP_APPLY_BYTES,
    MAX_MQTT_PAYLOAD_CHARS,
    MAX_PLAYLIST_LOOP_BACKUPS,
    MAX_PLAYLIST_SONGS,
    PLAYLIST_LOOP_BACKUP_DIR,
)
from .library import LibraryError, get_show_sync, list_library_sync
from .schedule import (
    ScheduleError,
    is_within_window,
    load_schedule_sync,
    normalize_schedule,
    save_schedule_sync,
    window_bounds,
)
from .settings import (
    async_load_settings,
    async_save_settings,
    load_settings_sync,
    normalize_settings,
)
from .storage_paths import (
    ensure_storage_dirs,
    hacls_root,
    playlist_loop_backup_dir,
    schedule_path,
    settings_path,
)

_LOGGER = logging.getLogger(__name__)

_ABSENT = "absent"
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_BACKUP_NAME_RE = re.compile(
    r"^(\d{8}T\d{6}Z)_([A-Za-z0-9_-]{1,80})\.json$"
)
_PREFERRED_INDEX_ENTITY = "input_number.christmas_playlist_index"
_INDEX_FRIENDLY_RE = re.compile(r"christmas.*playlist.*index", re.IGNORECASE)

# Generated-loop vocabulary (validator allowlist for future harden; generator uses these).
_ALLOWED_ACTION_SERVICES = frozenset(
    {
        "mqtt.publish",
        "mqtt.send_message",
        "input_number.set_value",
        "input_number.increment",
    }
)


class HaPlaylistLoopError(ValueError):
    """Client-facing HA playlist-loop error (maps to 400)."""


class HaPlaylistLoopConflict(HaPlaylistLoopError):
    """Conflict / precondition failure (maps to 409)."""


def _iso_now() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _utc_ts_filename() -> str:
    return datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")


def canonical_json(value: Any) -> str:
    """Deterministic UTF-8 canonical JSON (sorted keys, no whitespace)."""
    if value is None or isinstance(value, (bool, int, float, str)):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        keys = sorted(k for k, v in value.items() if v is not None)
        parts = [f"{json.dumps(k, ensure_ascii=False)}:{canonical_json(value[k])}" for k in keys]
        return "{" + ",".join(parts) + "}"
    return json.dumps(value, ensure_ascii=False)


def sha256_canonical(value: Any) -> str:
    digest = hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()
    return digest


def _entity_label(state: Any) -> str:
    attrs = state.attributes or {}
    for key in ("friendly_name", "alias"):
        value = attrs.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return state.entity_id


def _automation_config_id(state: Any) -> str | None:
    attrs = state.attributes or {}
    config_id = attrs.get("id")
    if isinstance(config_id, str) and config_id.strip():
        return config_id.strip()
    return None


def _playlist_loop_alias(settings: dict[str, Any]) -> str:
    playlist_loop = settings.get("playlistLoop")
    if isinstance(playlist_loop, dict):
        alias = playlist_loop.get("alias")
        if isinstance(alias, str) and alias.strip():
            return alias.strip()
    alias = settings.get("playlistLoopAlias")
    if isinstance(alias, str) and alias.strip():
        return alias.strip()
    return DEFAULT_PLAYLIST_LOOP_ALIAS


def _playlist_loop_id(settings: dict[str, Any]) -> str | None:
    playlist_loop = settings.get("playlistLoop")
    if isinstance(playlist_loop, dict):
        config_id = playlist_loop.get("id")
        if isinstance(config_id, str) and config_id.strip():
            return config_id.strip()
    return None


def _index_entity(settings: dict[str, Any]) -> str:
    entity = settings.get("playlistIndexEntity")
    if isinstance(entity, str) and entity.strip():
        return entity.strip()
    return _PREFERRED_INDEX_ENTITY


def _mqtt_topic(hass: HomeAssistant, entry: ConfigEntry | None, settings: dict[str, Any]) -> str:
    if entry is not None:
        merged = {**(entry.data or {}), **(entry.options or {})}
        topic = merged.get(CONF_MQTT_TOPIC)
        if isinstance(topic, str) and topic.strip():
            return topic.strip()
    mqtt_cfg = settings.get("mqtt")
    if isinstance(mqtt_cfg, dict):
        play = mqtt_cfg.get("playTopic")
        if isinstance(play, str) and play.strip():
            return play.strip()
    return DEFAULT_MQTT_PLAY_TOPIC


def _end_hhmmss(settings: dict[str, Any]) -> str | None:
    show_window = settings.get("showWindow") or {}
    end_raw = show_window.get("end")
    if isinstance(end_raw, str) and end_raw.strip():
        parts = end_raw.strip().split(":")
        if len(parts) == 2:
            return f"{parts[0]}:{parts[1]}:00"
        if len(parts) == 3:
            return end_raw.strip()
    return None


def _is_overnight_window(hass: HomeAssistant, settings: dict[str, Any]) -> bool:
    """True when clock end is on/before start (cross-midnight) — refuse loop apply in v1."""
    show_window = settings.get("showWindow") or {}
    start_cfg = show_window.get("start") or {}
    if start_cfg.get("mode") != "clock":
        # Sunset windows can still overnight if end < sunset; use window_bounds day push.
        start, end, err = window_bounds(hass, settings)
        if err or start is None or end is None:
            return False
        return (end - start).total_seconds() > 20 * 3600  # defensive; normal show < 20h
    end_raw = str(show_window.get("end") or "")
    clock = str(start_cfg.get("time") or "17:00:00")
    try:
        eh, em, *_ = [int(x) for x in end_raw.split(":")]
        sh, sm, *_ = [int(x) for x in clock.split(":")]
    except (TypeError, ValueError):
        return False
    end_m = eh * 60 + em
    start_m = sh * 60 + sm
    return end_m <= start_m


# ---------------------------------------------------------------------------
# HA Automation Config API (in-process helpers — same store as the UI)
# ---------------------------------------------------------------------------


def _config_api_available() -> tuple[Any, Any, Any, str] | None:
    """Import HA config-edit helpers; None when HA version lacks them."""
    try:
        from homeassistant.components.config.view import _read, _write
        from homeassistant.config import AUTOMATION_CONFIG_PATH
        from homeassistant.const import CONF_ID
    except ImportError:
        return None
    return _read, _write, CONF_ID, AUTOMATION_CONFIG_PATH


async def async_read_automation_config(
    hass: HomeAssistant, config_id: str
) -> dict[str, Any] | None:
    """Read one automation via HA's config-edit ``_read`` helper."""
    helpers = _config_api_available()
    if helpers is None:
        raise HaPlaylistLoopError("Home Assistant Automation Config API is unavailable")
    _read, _write, conf_id, path_name = helpers
    path = hass.config.path(path_name)

    def _load() -> list[dict[str, Any]]:
        current = _read(path)
        if not current:
            return []
        if isinstance(current, list):
            return [item for item in current if isinstance(item, dict)]
        return []

    items = await hass.async_add_executor_job(_load)
    for item in items:
        if str(item.get(conf_id, "")) == config_id:
            return dict(item)
    return None


async def async_write_automation_config(
    hass: HomeAssistant, config_id: str, config: dict[str, Any]
) -> None:
    """Validate + write one automation via HA config-edit helpers, then reload."""
    helpers = _config_api_available()
    if helpers is None:
        raise HaPlaylistLoopError("Home Assistant Automation Config API is unavailable")
    _read, _write, conf_id, path_name = helpers

    # Validate with the same validator the Config API view uses when available.
    try:
        from homeassistant.components.automation.config import async_validate_config_item
    except ImportError:
        async_validate_config_item = None  # type: ignore[assignment]

    body = dict(config)
    body[conf_id] = config_id
    if async_validate_config_item is not None:
        try:
            await async_validate_config_item(hass, config_id, body)
        except (HomeAssistantError, Exception) as err:  # noqa: BLE001 — surface as 400
            # probatio.Invalid subclasses Exception; keep message short.
            raise HaPlaylistLoopError(f"Automation config invalid: {err}") from err

    path = hass.config.path(path_name)

    def _persist() -> None:
        current = _read(path)
        if not isinstance(current, list):
            current = []
        updated_value: dict[str, Any] = {conf_id: config_id}
        for key in (
            "alias",
            "description",
            "triggers",
            "trigger",
            "conditions",
            "condition",
            "actions",
            "action",
            "mode",
        ):
            if key in body:
                updated_value[key] = body[key]
        updated_value.update(body)
        updated_value[conf_id] = config_id

        updated = False
        for index, cur_value in enumerate(current):
            if not isinstance(cur_value, dict):
                continue
            if conf_id not in cur_value:
                cur_value[conf_id] = uuid.uuid4().hex
            elif str(cur_value.get(conf_id)) == config_id:
                current[index] = updated_value
                updated = True
        if not updated:
            current.append(updated_value)
        _write(path, current)

    await hass.async_add_executor_job(_persist)

    # Same post-write hook as EditAutomationConfigView: reload by id.
    try:
        await hass.services.async_call(
            "automation",
            "reload",
            {"id": config_id},
            blocking=True,
        )
    except Exception:  # noqa: BLE001
        _LOGGER.warning(
            "HACLS wrote automation %s but reload failed; HA may need a manual reload",
            config_id,
            exc_info=True,
        )


# ---------------------------------------------------------------------------
# Resolve adopt / create target
# ---------------------------------------------------------------------------


def resolve_loop_target(
    hass: HomeAssistant, settings: dict[str, Any]
) -> dict[str, Any]:
    """Resolve adopt vs create without writing.

    Returns keys: mode (adopt|create|blocked), configId, entityId, alias,
    enabled, writable, reason, matches.
    """
    wanted_id = _playlist_loop_id(settings)
    wanted_alias = _playlist_loop_alias(settings)
    matches: list[dict[str, Any]] = []

    for state in hass.states.async_all("automation"):
        label = _entity_label(state)
        config_id = _automation_config_id(state)
        id_hit = wanted_id is not None and config_id == wanted_id
        alias_hit = label.casefold() == wanted_alias.casefold()
        if id_hit or alias_hit:
            matches.append(
                {
                    "entityId": state.entity_id,
                    "alias": label,
                    "configId": config_id,
                    "enabled": state.state != "off",
                    "current": _current_instances(state),
                }
            )

    if wanted_id:
        by_id = [m for m in matches if m.get("configId") == wanted_id]
        if len(by_id) == 1:
            hit = by_id[0]
            if not hit.get("configId"):
                return {
                    "mode": "blocked",
                    "configId": None,
                    "entityId": hit.get("entityId"),
                    "alias": hit.get("alias"),
                    "enabled": bool(hit.get("enabled")),
                    "writable": False,
                    "reason": (
                        "Matched loop has no automation config id; assign an id in "
                        "Home Assistant (or recreate as a UI automation) before HACLS can manage it."
                    ),
                    "matches": matches,
                }
            return {
                "mode": "adopt",
                "configId": hit["configId"],
                "entityId": hit["entityId"],
                "alias": hit["alias"],
                "enabled": bool(hit["enabled"]),
                "writable": True,
                "reason": None,
                "matches": matches,
            }
        if len(by_id) > 1:
            return {
                "mode": "blocked",
                "configId": wanted_id,
                "entityId": None,
                "alias": wanted_alias,
                "enabled": False,
                "writable": False,
                "reason": "Multiple automations share playlistLoop.id; fix duplicates in HA.",
                "matches": matches,
            }

    alias_matches = [
        m for m in matches if isinstance(m.get("alias"), str)
        and m["alias"].casefold() == wanted_alias.casefold()
    ]
    if len(alias_matches) > 1:
        return {
            "mode": "blocked",
            "configId": None,
            "entityId": None,
            "alias": wanted_alias,
            "enabled": False,
            "writable": False,
            "reason": (
                f"Multiple automations match alias '{wanted_alias}'. "
                "Set settings.playlistLoop.id to the config id to adopt."
            ),
            "matches": matches,
        }
    if len(alias_matches) == 1:
        hit = alias_matches[0]
        if not hit.get("configId"):
            return {
                "mode": "blocked",
                "configId": None,
                "entityId": hit.get("entityId"),
                "alias": hit.get("alias"),
                "enabled": bool(hit.get("enabled")),
                "writable": False,
                "reason": (
                    "Matched loop has no automation config id; assign an id in "
                    "Home Assistant (or recreate as a UI automation) before HACLS can manage it."
                ),
                "matches": matches,
            }
        return {
            "mode": "adopt",
            "configId": hit["configId"],
            "entityId": hit["entityId"],
            "alias": hit["alias"],
            "enabled": bool(hit["enabled"]),
            "writable": True,
            "reason": None,
            "matches": matches,
        }

    return {
        "mode": "create",
        "configId": DEFAULT_PLAYLIST_LOOP_CONFIG_ID,
        "entityId": None,
        "alias": wanted_alias,
        "enabled": False,
        "writable": True,
        "reason": None,
        "matches": matches,
    }


def _current_instances(state: Any) -> int:
    attrs = state.attributes or {}
    value = attrs.get("current")
    try:
        return int(value) if value is not None else 0
    except (TypeError, ValueError):
        return 0


def find_loop_entity(hass: HomeAssistant, config_id: str | None, alias: str) -> Any | None:
    if config_id:
        for state in hass.states.async_all("automation"):
            if _automation_config_id(state) == config_id:
                return state
    wanted = alias.casefold()
    for state in hass.states.async_all("automation"):
        if _entity_label(state).casefold() == wanted:
            return state
    return None


def ha_loop_status(
    hass: HomeAssistant,
    schedule: dict[str, Any],
    settings: dict[str, Any],
    *,
    live_sha: str | None = None,
) -> dict[str, Any]:
    """Build the ``haLoop`` object for GET /api/hacls/schedule."""
    ha_meta = schedule.get("haLoop") if isinstance(schedule.get("haLoop"), dict) else {}
    last_sha = ha_meta.get("lastWrittenSha256")
    stored_id = ha_meta.get("configId")
    target = resolve_loop_target(hass, settings)
    config_id = target.get("configId") or (stored_id if isinstance(stored_id, str) else None)
    entity_id = target.get("entityId")
    alias = target.get("alias") or _playlist_loop_alias(settings)
    enabled = bool(target.get("enabled"))
    writable = bool(target.get("writable")) and target.get("mode") != "blocked"

    drift = False
    if (
        isinstance(last_sha, str)
        and last_sha
        and isinstance(live_sha, str)
        and live_sha not in (_ABSENT,)
        and live_sha != last_sha
    ):
        drift = True

    return {
        "configId": config_id,
        "entityId": entity_id,
        "alias": alias,
        "enabled": enabled,
        "lastWrittenSha256": last_sha if isinstance(last_sha, str) else None,
        "writtenAt": ha_meta.get("writtenAt") if isinstance(ha_meta.get("writtenAt"), str) else None,
        "drift": drift,
        "writable": writable,
        "resolveMode": target.get("mode"),
        "resolveReason": target.get("reason"),
        "liveSha256": live_sha,
    }


async def async_ha_loop_status(
    hass: HomeAssistant,
    schedule: dict[str, Any],
    settings: dict[str, Any],
) -> dict[str, Any]:
    """Like ``ha_loop_status`` but reads live config SHA when a config id is known."""
    target = resolve_loop_target(hass, settings)
    ha_meta = schedule.get("haLoop") if isinstance(schedule.get("haLoop"), dict) else {}
    config_id = target.get("configId") or ha_meta.get("configId")
    live_sha: str | None = None
    if isinstance(config_id, str) and config_id and target.get("mode") != "create":
        try:
            live = await async_read_automation_config(hass, config_id)
        except HaPlaylistLoopError:
            live = None
        if live is None and isinstance(target.get("entityId"), str):
            live = _entity_raw_config(hass, target["entityId"])
        live_sha = sha256_canonical(live) if live is not None else _ABSENT
    return ha_loop_status(hass, schedule, settings, live_sha=live_sha)


# ---------------------------------------------------------------------------
# Resolve playlist payloads / durations
# ---------------------------------------------------------------------------


def _resolve_playlist_slots(
    root: Path,
    playlist: list[str],
    *,
    light_offset: float,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Return (slots, notes). Each slot: showId, payload, durationSeconds, usedDefaultDuration."""
    index = list_library_sync(root)
    shows = index.get("shows") if isinstance(index.get("shows"), list) else []
    by_id = {
        row["id"]: row
        for row in shows
        if isinstance(row, dict) and isinstance(row.get("id"), str)
    }
    slots: list[dict[str, Any]] = []
    notes: list[str] = []
    for show_id in playlist:
        row = by_id.get(show_id)
        try:
            show = get_show_sync(root, show_id)
        except LibraryError:
            show = None
        if show is None and row is None:
            notes.append(f"Unknown show '{show_id}' skipped from generated loop")
            continue
        payload = None
        if isinstance(row, dict) and isinstance(row.get("payload"), str) and row["payload"].strip():
            payload = row["payload"].strip()
        if show and isinstance(show.get("mqttTopic"), str) and show["mqttTopic"].strip():
            payload = show["mqttTopic"].strip()
        if not payload:
            payload = show_id
        if len(payload) > MAX_MQTT_PAYLOAD_CHARS:
            raise HaPlaylistLoopError(
                f"MQTT payload for '{show_id}' exceeds {MAX_MQTT_PAYLOAD_CHARS} characters"
            )
        if "{{" in payload or "{%" in payload:
            raise HaPlaylistLoopError(
                f"Templated MQTT payloads are not allowed in the generated loop ('{show_id}')"
            )
        duration = 0.0
        if isinstance(row, dict) and isinstance(row.get("duration"), (int, float)):
            duration = float(row["duration"])
        if show and isinstance(show.get("duration"), (int, float)):
            duration = float(show["duration"])
        used_default = duration <= 0
        if used_default:
            duration = DEFAULT_SONG_DURATION_SECONDS
            notes.append(
                f"Show '{show_id}' missing duration; using default {int(DEFAULT_SONG_DURATION_SECONDS)}s"
            )
        # Match MQTT schedule semantics: delay covers song + light startup offset.
        delay_seconds = float(duration) + float(light_offset)
        slots.append(
            {
                "showId": show_id,
                "payload": payload,
                "durationSeconds": float(duration),
                "delaySeconds": delay_seconds,
                "usedDefaultDuration": used_default,
            }
        )
    return slots, notes


def build_loop_automation(
    *,
    alias: str,
    index_entity: str,
    topic: str,
    slots: list[dict[str, Any]],
    gap_seconds: float,
    end_time: str | None,
) -> dict[str, Any]:
    """Build the canonical v1 playlist-loop automation config (no id field)."""
    if not slots:
        raise HaPlaylistLoopError("Playlist is empty; add shows before applying the HA loop")
    if len(slots) > MAX_PLAYLIST_SONGS:
        raise HaPlaylistLoopError(f"Playlist exceeds {MAX_PLAYLIST_SONGS} songs")

    choose_options: list[dict[str, Any]] = []
    for idx, slot in enumerate(slots):
        choose_options.append(
            {
                "conditions": [
                    {
                        "condition": "template",
                        "value_template": (
                            f"{{{{ states('{index_entity}') | int(0) == {idx} }}}}"
                        ),
                    }
                ],
                "sequence": [
                    {
                        "action": "mqtt.publish",
                        "data": {
                            "topic": topic,
                            "payload": slot["payload"],
                            "qos": 0,
                            "retain": False,
                        },
                    },
                    {
                        "delay": {
                            "seconds": int(round(float(slot["delaySeconds"]))),
                        }
                    },
                ],
            }
        )

    last_index = len(slots) - 1
    advance: dict[str, Any] = {
        "if": [
            {
                "condition": "template",
                "value_template": (
                    f"{{{{ states('{index_entity}') | int(0) >= {last_index} }}}}"
                ),
            }
        ],
        "then": [
            {
                "action": "input_number.set_value",
                "data": {
                    "entity_id": index_entity,
                    "value": 0,
                },
            }
        ],
        "else": [
            {
                "action": "input_number.increment",
                "target": {"entity_id": index_entity},
            }
        ],
    }

    while_conditions: list[dict[str, Any]] = [
        {
            "condition": "template",
            "value_template": "{{ is_state(this.entity_id, 'on') }}",
        }
    ]
    if end_time:
        # HH:MM:SS → time condition before end (clock-known end).
        parts = end_time.split(":")
        time_cond: dict[str, Any] = {
            "condition": "time",
            "before": f"{int(parts[0]):02d}:{int(parts[1]):02d}:{int(parts[2] if len(parts) > 2 else 0):02d}",
        }
        while_conditions.append(time_cond)

    actions: list[dict[str, Any]] = [
        {
            "repeat": {
                "while": while_conditions,
                "sequence": [
                    {"choose": choose_options},
                    advance,
                    {"delay": {"seconds": max(0, int(round(float(gap_seconds))))}},
                ],
            }
        }
    ]

    return {
        "alias": alias,
        "description": (
            "Managed by HACLS Schedule. Hand edits may be overwritten when you "
            "apply from HACLS."
        ),
        "mode": "restart",
        "triggers": [],
        "conditions": [],
        "actions": actions,
    }


# ---------------------------------------------------------------------------
# Index helper adopt / create / max update
# ---------------------------------------------------------------------------


def resolve_index_helper(hass: HomeAssistant, settings: dict[str, Any]) -> dict[str, Any]:
    entity_id = _index_entity(settings)
    state = hass.states.get(entity_id)
    if state is None and entity_id != _PREFERRED_INDEX_ENTITY:
        state = hass.states.get(_PREFERRED_INDEX_ENTITY)
        if state is not None:
            entity_id = _PREFERRED_INDEX_ENTITY
    if state is None:
        for candidate in hass.states.async_all("input_number"):
            label = _entity_label(candidate)
            if label.casefold() == "christmas playlist index" or _INDEX_FRIENDLY_RE.search(
                label
            ):
                state = candidate
                entity_id = candidate.entity_id
                break
    if state is None:
        return {
            "found": False,
            "entityId": entity_id,
            "createNeeded": True,
            "min": 0,
            "max": None,
            "value": None,
        }
    attrs = state.attributes or {}

    def _num(key: str) -> float | None:
        value = attrs.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return float(value)
        return None

    try:
        value = float(state.state) if state.state not in (None, "unknown", "unavailable") else None
    except (TypeError, ValueError):
        value = None
    return {
        "found": True,
        "entityId": state.entity_id,
        "createNeeded": False,
        "min": _num("min"),
        "max": _num("max"),
        "value": value,
        "friendlyName": _entity_label(state),
    }


async def async_ensure_index_helper(
    hass: HomeAssistant,
    *,
    entity_id: str,
    playlist_len: int,
    create_if_missing: bool,
) -> str:
    """Adopt existing helper or create via input_number collection. Returns entity_id."""
    state = hass.states.get(entity_id)
    max_value = max(0, playlist_len - 1)
    if state is not None:
        await _async_update_input_number_max(hass, entity_id, max_value)
        return entity_id
    if not create_if_missing:
        raise HaPlaylistLoopError(
            f"Playlist index helper '{entity_id}' is missing; create it in HA or set playlistIndexEntity"
        )
    created = await _async_create_input_number(
        hass,
        name="Christmas Playlist Index",
        minimum=0,
        maximum=max_value,
        step=1,
        initial=0,
        preferred_entity_id=entity_id,
    )
    return created


async def _async_create_input_number(
    hass: HomeAssistant,
    *,
    name: str,
    minimum: float,
    maximum: float,
    step: float,
    initial: float,
    preferred_entity_id: str,
) -> str:
    """Create via WS storage collection when available."""
    # Preferred: collection create used by input_number/create websocket.
    try:
        from homeassistant.components.input_number import DOMAIN as IN_DOMAIN
    except ImportError as err:
        raise HaPlaylistLoopError(
            "input_number integration unavailable; create the playlist index helper manually"
        ) from err

    # Storage collection lives under hass.data[DOMAIN] in modern HA.
    domain_data = hass.data.get(IN_DOMAIN)
    collection = None
    if isinstance(domain_data, dict):
        for key in ("collections", "storage_collection", "yaml_collection"):
            candidate = domain_data.get(key)
            if candidate is not None and hasattr(candidate, "async_create_item"):
                collection = candidate
                break
        if collection is None:
            # Some versions nest under EntityComponent-like structures.
            for value in domain_data.values():
                if hasattr(value, "async_create_item"):
                    collection = value
                    break

    if collection is None:
        raise HaPlaylistLoopError(
            "Cannot create input_number via collection API; create "
            f"'{preferred_entity_id}' (Christmas Playlist Index) manually in HA Helpers"
        )

    item = {
        "name": name,
        "min": minimum,
        "max": maximum,
        "step": step,
        "initial": initial,
        "mode": "box",
        "unit_of_measurement": "",
        "icon": "mdi:playlist-play",
    }
    try:
        created = await collection.async_create_item(item)
    except Exception as err:  # noqa: BLE001
        raise HaPlaylistLoopError(f"Failed to create playlist index helper: {err}") from err

    # Collection returns id (object_id) or entity dict depending on HA version.
    if isinstance(created, dict):
        object_id = created.get("id") or created.get("entity_id")
    else:
        object_id = created
    if isinstance(object_id, str) and object_id.startswith("input_number."):
        return object_id
    if isinstance(object_id, str) and object_id.strip():
        return f"input_number.{object_id.strip()}"
    # Fall back: look up by friendly name after create.
    for state in hass.states.async_all("input_number"):
        if _entity_label(state).casefold() == name.casefold():
            return state.entity_id
    return preferred_entity_id


async def _async_update_input_number_max(
    hass: HomeAssistant, entity_id: str, max_value: int
) -> None:
    """Update helper max when playlist length changes (best-effort)."""
    state = hass.states.get(entity_id)
    if state is None:
        return
    attrs = state.attributes or {}
    current_max = attrs.get("max")
    try:
        if current_max is not None and float(current_max) == float(max_value):
            return
    except (TypeError, ValueError):
        pass

    object_id = entity_id.split(".", 1)[-1]
    try:
        from homeassistant.components.input_number import DOMAIN as IN_DOMAIN
    except ImportError:
        return

    domain_data = hass.data.get(IN_DOMAIN)
    collection = None
    if isinstance(domain_data, dict):
        for value in domain_data.values():
            if hasattr(value, "async_update_item"):
                collection = value
                break
    if collection is None:
        _LOGGER.debug(
            "HACLS could not update %s max to %s (no collection update API)",
            entity_id,
            max_value,
        )
        return
    try:
        await collection.async_update_item(
            object_id,
            {"max": float(max_value)},
        )
    except Exception:  # noqa: BLE001
        _LOGGER.warning(
            "HACLS failed to update playlist index max for %s", entity_id, exc_info=True
        )


# ---------------------------------------------------------------------------
# Backups
# ---------------------------------------------------------------------------


def _backup_path(root: Path, backup_id: str) -> Path:
    return playlist_loop_backup_dir(root) / f"{backup_id}.json"


def list_backups_sync(root: Path, *, config_id: str | None = None) -> list[dict[str, Any]]:
    directory = playlist_loop_backup_dir(root)
    if not directory.is_dir():
        return []
    rows: list[dict[str, Any]] = []
    for path in sorted(directory.glob("*.json"), reverse=True):
        match = _BACKUP_NAME_RE.match(path.name)
        if not match:
            continue
        file_config_id = match.group(2)
        if config_id and file_config_id != config_id:
            continue
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(raw, dict):
            continue
        rows.append(
            {
                "backupId": path.stem,
                "configId": raw.get("configId") or file_config_id,
                "alias": raw.get("alias"),
                "sha256": raw.get("sha256"),
                "savedAt": raw.get("savedAt"),
                "gapSeconds": raw.get("gapSeconds"),
                "playlistCount": len(raw.get("schedulePlaylist") or [])
                if isinstance(raw.get("schedulePlaylist"), list)
                else None,
            }
        )
    return rows


def write_backup_sync(
    root: Path,
    *,
    config_id: str,
    alias: str,
    sha256: str,
    config: dict[str, Any] | None,
    schedule_playlist: list[str],
    gap_seconds: float,
) -> dict[str, Any]:
    directory = playlist_loop_backup_dir(root)
    directory.mkdir(parents=True, exist_ok=True)
    saved_at = _iso_now()
    backup_id = f"{_utc_ts_filename()}_{config_id}"
    doc = {
        "configId": config_id,
        "alias": alias,
        "sha256": sha256,
        "savedAt": saved_at,
        "config": config,
        "schedulePlaylist": list(schedule_playlist),
        "gapSeconds": gap_seconds,
    }
    path = directory / f"{backup_id}.json"
    text = json.dumps(doc, indent=2, ensure_ascii=False) + "\n"
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)
    _prune_backups_sync(directory, config_id=config_id, keep=MAX_PLAYLIST_LOOP_BACKUPS)
    return {
        "backupId": backup_id,
        "configId": config_id,
        "alias": alias,
        "sha256": sha256,
        "savedAt": saved_at,
    }


def _prune_backups_sync(directory: Path, *, config_id: str, keep: int) -> None:
    matching: list[Path] = []
    for path in directory.glob("*.json"):
        match = _BACKUP_NAME_RE.match(path.name)
        if match and match.group(2) == config_id:
            matching.append(path)
    matching.sort(key=lambda p: p.name, reverse=True)
    for stale in matching[keep:]:
        try:
            stale.unlink()
        except OSError:
            _LOGGER.debug("HACLS could not prune backup %s", stale)


def load_backup_sync(root: Path, backup_id: str) -> dict[str, Any]:
    if "/" in backup_id or "\\" in backup_id or ".." in backup_id:
        raise HaPlaylistLoopError("Invalid backupId")
    path = _backup_path(root, backup_id)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as err:
        raise HaPlaylistLoopError("Backup not found") from err
    except (OSError, ValueError) as err:
        raise HaPlaylistLoopError(f"Could not read backup: {err}") from err
    if not isinstance(raw, dict):
        raise HaPlaylistLoopError("Backup file is malformed")
    return raw


# ---------------------------------------------------------------------------
# Preview / apply / restore
# ---------------------------------------------------------------------------


async def async_preview(
    hass: HomeAssistant,
    entry: ConfigEntry | None,
) -> dict[str, Any]:
    """Build generated config + resolve target. No writes."""
    root = hacls_root(hass)

    def _load() -> tuple[dict[str, Any], dict[str, Any]]:
        ensure_storage_dirs(root)
        return (
            load_schedule_sync(schedule_path(root)),
            load_settings_sync(settings_path(root)),
        )

    schedule, settings = await hass.async_add_executor_job(_load)
    target = resolve_loop_target(hass, settings)
    alias = target.get("alias") or _playlist_loop_alias(settings)
    index_info = resolve_index_helper(hass, settings)
    index_entity = index_info.get("entityId") or _index_entity(settings)
    playlist = list(schedule.get("playlist") or [])
    if len(playlist) > MAX_PLAYLIST_SONGS:
        raise HaPlaylistLoopError(f"Playlist exceeds {MAX_PLAYLIST_SONGS} songs")

    light_offset = float(
        settings.get("lightStartupOffsetSeconds") or DEFAULT_LIGHT_STARTUP_OFFSET
    )
    gap = float(settings.get("gapSeconds") or DEFAULT_GAP_SECONDS)
    topic = _mqtt_topic(hass, entry, settings)

    def _slots() -> tuple[list[dict[str, Any]], list[str]]:
        return _resolve_playlist_slots(root, playlist, light_offset=light_offset)

    slots, notes = await hass.async_add_executor_job(_slots)
    overnight = _is_overnight_window(hass, settings)
    if overnight:
        notes.append("Show window crosses midnight; loop apply is refused in v1")

    end_time = _end_hhmmss(settings)
    generated = build_loop_automation(
        alias=str(alias),
        index_entity=str(index_entity),
        topic=topic,
        slots=slots,
        gap_seconds=gap,
        end_time=end_time if not overnight else None,
    )
    generated_sha = sha256_canonical(generated)

    live_config = None
    live_sha: str | None = _ABSENT
    if target.get("mode") == "adopt" and isinstance(target.get("configId"), str):
        live_config = await async_read_automation_config(hass, target["configId"])
        if live_config is None:
            # Fallback: entity raw_config when YAML store miss (still unwritable for apply if absent).
            entity_id = target.get("entityId")
            if isinstance(entity_id, str):
                live_config = _entity_raw_config(hass, entity_id)
        if live_config is not None:
            # Compare without id for drift vs lastWritten; include id for expectSha.
            live_sha = sha256_canonical(live_config)
        else:
            live_sha = _ABSENT

    ha_meta = schedule.get("haLoop") if isinstance(schedule.get("haLoop"), dict) else {}
    last_sha = ha_meta.get("lastWrittenSha256")
    drift = False
    if (
        isinstance(last_sha, str)
        and last_sha
        and isinstance(live_sha, str)
        and live_sha not in (_ABSENT, last_sha)
    ):
        drift = True

    backup_needed = target.get("mode") == "adopt" and live_sha != _ABSENT
    running = False
    if isinstance(target.get("entityId"), str):
        state = hass.states.get(target["entityId"])
        if state is not None and _current_instances(state) > 0:
            running = True

    window_active, _ = is_within_window(hass, settings)

    return {
        "target": {
            "mode": target.get("mode"),
            "configId": target.get("configId"),
            "entityId": target.get("entityId"),
            "alias": alias,
            "enabled": bool(target.get("enabled")),
            "writable": bool(target.get("writable")),
            "reason": target.get("reason"),
        },
        "indexHelper": index_info,
        "mqttTopic": topic,
        "gapSeconds": gap,
        "playlist": playlist,
        "slots": [
            {
                "showId": s["showId"],
                "payload": s["payload"],
                "durationSeconds": s["durationSeconds"],
                "delaySeconds": s["delaySeconds"],
                "usedDefaultDuration": s["usedDefaultDuration"],
            }
            for s in slots
        ],
        "generatedConfig": generated,
        "generatedSha256": generated_sha,
        "liveConfigPresent": live_config is not None,
        "liveSha256": live_sha,
        "lastWrittenSha256": last_sha if isinstance(last_sha, str) else None,
        "drift": drift,
        "backupNeeded": backup_needed,
        "running": running,
        "windowActive": window_active,
        "overnightWindow": overnight,
        "loopMode": schedule.get("loopMode") or LOOP_MODE_MQTT_PUBLISHER,
        "notes": notes,
        "vocabulary": sorted(_ALLOWED_ACTION_SERVICES | {"delay", "choose", "if", "repeat"}),
    }


def _entity_raw_config(hass: HomeAssistant, entity_id: str) -> dict[str, Any] | None:
    try:
        component = hass.data.get("automation")
        entity = None
        if component is not None and hasattr(component, "get_entity"):
            entity = component.get_entity(entity_id)
        if entity is not None:
            raw = getattr(entity, "raw_config", None)
            if isinstance(raw, dict):
                return dict(raw)
    except Exception:  # noqa: BLE001
        _LOGGER.debug("HACLS could not read raw_config for %s", entity_id, exc_info=True)
    return None


async def async_apply(
    hass: HomeAssistant,
    entry: ConfigEntry | None,
    body: dict[str, Any],
) -> dict[str, Any]:
    """Backup → write automation → update helper max → persist fingerprint / loopMode."""
    if not isinstance(body, dict):
        raise HaPlaylistLoopError("Apply body must be a JSON object")
    raw_size = len(canonical_json(body).encode("utf-8"))
    if raw_size > MAX_HA_LOOP_APPLY_BYTES:
        raise HaPlaylistLoopError(f"Apply body exceeds {MAX_HA_LOOP_APPLY_BYTES} bytes")
    if body.get("confirm") is not True:
        raise HaPlaylistLoopError("Apply requires confirm: true")

    expect = body.get("expectSha256")
    if not isinstance(expect, str) or not (expect == _ABSENT or _SHA256_RE.match(expect)):
        raise HaPlaylistLoopError("expectSha256 must be a sha256 hex digest or 'absent'")
    force_hand = bool(body.get("forceHandEditOverwrite"))
    window_ack = bool(body.get("forceOutsideWindow") or body.get("windowAck"))
    set_loop_mode = body.get("setLoopMode")
    if set_loop_mode is not None and set_loop_mode not in (
        LOOP_MODE_MQTT_PUBLISHER,
        LOOP_MODE_HA_AUTOMATION,
        True,
    ):
        raise HaPlaylistLoopError("setLoopMode must be ha_automation, mqtt_publisher, or true")

    preview = await async_preview(hass, entry)
    target = preview["target"]
    if target.get("mode") == "blocked" or not target.get("writable"):
        raise HaPlaylistLoopConflict(target.get("reason") or "Loop target is not writable")
    if preview.get("overnightWindow"):
        raise HaPlaylistLoopConflict(
            "Show window crosses midnight; loop apply is refused in v1"
        )
    if preview.get("running"):
        raise HaPlaylistLoopConflict(
            "Playlist loop automation is running; disable it in HA before apply"
        )
    if preview.get("windowActive") and not window_ack:
        raise HaPlaylistLoopConflict(
            "Inside show window; pass forceOutsideWindow/windowAck to acknowledge"
        )

    live_sha = preview.get("liveSha256") or _ABSENT
    if expect != live_sha:
        raise HaPlaylistLoopConflict(
            f"expectSha256 mismatch (live={live_sha}); refresh preview and retry"
        )

    if preview.get("drift") and not force_hand:
        raise HaPlaylistLoopConflict(
            "Live automation differs from last HACLS write; "
            "pass forceHandEditOverwrite: true to overwrite hand edits"
        )

    config_id = target["configId"]
    alias = target["alias"]
    generated = preview["generatedConfig"]
    if not isinstance(config_id, str) or not config_id:
        raise HaPlaylistLoopError("Resolved config id missing")

    # Attach id for storage (Config API keys by path id).
    to_write = dict(generated)
    to_write["id"] = config_id
    encoded = canonical_json(to_write).encode("utf-8")
    if len(encoded) > MAX_HA_LOOP_APPLY_BYTES:
        raise HaPlaylistLoopError("Generated automation exceeds size limit")

    root = hacls_root(hass)
    playlist = list(preview.get("playlist") or [])
    gap = float(preview.get("gapSeconds") or DEFAULT_GAP_SECONDS)

    # Backup pre-image when adopting an existing config.
    backup_meta = None
    if target.get("mode") == "adopt" and live_sha != _ABSENT:
        live_config = await async_read_automation_config(hass, config_id)
        if live_config is None and isinstance(target.get("entityId"), str):
            live_config = _entity_raw_config(hass, target["entityId"])

        def _backup() -> dict[str, Any]:
            ensure_storage_dirs(root)
            return write_backup_sync(
                root,
                config_id=config_id,
                alias=str(alias),
                sha256=str(live_sha),
                config=live_config,
                schedule_playlist=playlist,
                gap_seconds=gap,
            )

        backup_meta = await hass.async_add_executor_job(_backup)

    # Ensure index helper (create only on greenfield / missing).
    index_info = preview.get("indexHelper") or {}
    index_entity = index_info.get("entityId") or _index_entity(
        await async_load_settings(hass)
    )
    index_entity = await async_ensure_index_helper(
        hass,
        entity_id=str(index_entity),
        playlist_len=len(preview.get("slots") or playlist),
        create_if_missing=not bool(index_info.get("found")),
    )

    # Rebuild generated with the resolved index entity if it changed.
    settings = await async_load_settings(hass)
    if index_entity != (index_info.get("entityId") or _index_entity(settings)):
        light_offset = float(
            settings.get("lightStartupOffsetSeconds") or DEFAULT_LIGHT_STARTUP_OFFSET
        )

        def _rebuild() -> dict[str, Any]:
            slots, _notes = _resolve_playlist_slots(
                root, playlist, light_offset=light_offset
            )
            return build_loop_automation(
                alias=str(alias),
                index_entity=index_entity,
                topic=str(preview.get("mqttTopic") or DEFAULT_MQTT_PLAY_TOPIC),
                slots=slots,
                gap_seconds=gap,
                end_time=_end_hhmmss(settings),
            )

        to_write = await hass.async_add_executor_job(_rebuild)
        to_write["id"] = config_id

    _LOGGER.debug(
        "HACLS applying playlist loop config_id=%s sha_preview=%s (body truncated)",
        config_id,
        preview.get("generatedSha256"),
    )
    await async_write_automation_config(hass, config_id, to_write)

    written_sha = sha256_canonical(
        await async_read_automation_config(hass, config_id) or to_write
    )
    written_at = _iso_now()

    # Persist settings playlistLoop id/alias + index entity.
    settings = await async_load_settings(hass)
    playlist_loop = settings.get("playlistLoop")
    if not isinstance(playlist_loop, dict):
        playlist_loop = {}
    playlist_loop = {
        **playlist_loop,
        "id": config_id,
        "alias": str(alias),
    }
    settings["playlistLoop"] = playlist_loop
    settings["playlistLoopAlias"] = str(alias)
    settings["playlistIndexEntity"] = index_entity
    settings = normalize_settings(settings)
    await async_save_settings(hass, settings)

    # Persist schedule fingerprint + optionally opt into ha_automation mode.
    def _load_sched() -> dict[str, Any]:
        ensure_storage_dirs(root)
        return load_schedule_sync(schedule_path(root))

    schedule = await hass.async_add_executor_job(_load_sched)
    schedule = normalize_schedule(schedule)
    schedule["haLoop"] = {
        "configId": config_id,
        "lastWrittenSha256": written_sha,
        "writtenAt": written_at,
        "entityIdHint": target.get("entityId"),
        "alias": str(alias),
    }
    if set_loop_mode is True or set_loop_mode == LOOP_MODE_HA_AUTOMATION:
        schedule["loopMode"] = LOOP_MODE_HA_AUTOMATION
        # Do not auto-enable the live night; leave automation enabled state alone.
        schedule["enabled"] = False

    def _save_sched() -> dict[str, Any]:
        save_schedule_sync(schedule_path(root), schedule)
        return schedule

    saved = await hass.async_add_executor_job(_save_sched)

    # Sync in-memory schedule service when present.
    from .const import DATA_SCHEDULE, DOMAIN
    from .schedule import ScheduleService

    service = (hass.data.get(DOMAIN) or {}).get(DATA_SCHEDULE)
    if isinstance(service, ScheduleService):
        await service.async_reload_from_disk()
        await service.async_reload_settings()

    return {
        "ok": True,
        "configId": config_id,
        "alias": alias,
        "entityId": target.get("entityId"),
        "indexEntity": index_entity,
        "writtenSha256": written_sha,
        "writtenAt": written_at,
        "backup": backup_meta,
        "loopMode": saved.get("loopMode"),
        "drift": False,
        "mode": target.get("mode"),
    }


async def async_list_backups(hass: HomeAssistant) -> dict[str, Any]:
    root = hacls_root(hass)
    settings = await async_load_settings(hass)
    target = resolve_loop_target(hass, settings)
    config_id = target.get("configId") if isinstance(target.get("configId"), str) else None

    def _list() -> list[dict[str, Any]]:
        ensure_storage_dirs(root)
        return list_backups_sync(root, config_id=None)

    backups = await hass.async_add_executor_job(_list)
    return {"backups": backups, "configId": config_id}


async def async_restore(
    hass: HomeAssistant,
    entry: ConfigEntry | None,
    body: dict[str, Any],
) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise HaPlaylistLoopError("Restore body must be a JSON object")
    if body.get("confirm") is not True:
        raise HaPlaylistLoopError("Restore requires confirm: true")
    backup_id = body.get("backupId")
    if not isinstance(backup_id, str) or not backup_id.strip():
        raise HaPlaylistLoopError("backupId is required")
    expect = body.get("expectSha256")
    if not isinstance(expect, str) or not (expect == _ABSENT or _SHA256_RE.match(expect)):
        raise HaPlaylistLoopError("expectSha256 must be a sha256 hex digest or 'absent'")

    root = hacls_root(hass)

    def _load() -> dict[str, Any]:
        ensure_storage_dirs(root)
        return load_backup_sync(root, backup_id.strip())

    backup = await hass.async_add_executor_job(_load)
    config_id = backup.get("configId")
    config = backup.get("config")
    if not isinstance(config_id, str) or not config_id:
        raise HaPlaylistLoopError("Backup missing configId")
    if not isinstance(config, dict):
        raise HaPlaylistLoopError("Backup has no automation config to restore")

    settings = await async_load_settings(hass)
    alias = _playlist_loop_alias(settings)
    state = find_loop_entity(hass, config_id, alias)
    if state is not None and _current_instances(state) > 0:
        raise HaPlaylistLoopConflict(
            "Playlist loop automation is running; disable it before restore"
        )

    live = await async_read_automation_config(hass, config_id)
    live_sha = sha256_canonical(live) if live is not None else _ABSENT
    if expect != live_sha:
        raise HaPlaylistLoopConflict(
            f"expectSha256 mismatch (live={live_sha}); refresh and retry"
        )

    # Backup current before overwrite when present.
    if live is not None:
        schedule = await hass.async_add_executor_job(
            load_schedule_sync, schedule_path(root)
        )
        gap = float(settings.get("gapSeconds") or DEFAULT_GAP_SECONDS)

        def _backup_current() -> None:
            write_backup_sync(
                root,
                config_id=config_id,
                alias=str(backup.get("alias") or alias),
                sha256=live_sha,
                config=live,
                schedule_playlist=list(schedule.get("playlist") or []),
                gap_seconds=gap,
            )

        await hass.async_add_executor_job(_backup_current)

    to_write = dict(config)
    to_write["id"] = config_id
    await async_write_automation_config(hass, config_id, to_write)
    written = await async_read_automation_config(hass, config_id) or to_write
    written_sha = sha256_canonical(written)
    written_at = _iso_now()

    def _touch_schedule() -> dict[str, Any]:
        schedule = normalize_schedule(load_schedule_sync(schedule_path(root)))
        schedule["haLoop"] = {
            "configId": config_id,
            "lastWrittenSha256": written_sha,
            "writtenAt": written_at,
            "alias": backup.get("alias") or alias,
        }
        save_schedule_sync(schedule_path(root), schedule)
        return schedule

    saved = await hass.async_add_executor_job(_touch_schedule)

    from .const import DATA_SCHEDULE, DOMAIN
    from .schedule import ScheduleService

    service = (hass.data.get(DOMAIN) or {}).get(DATA_SCHEDULE)
    if isinstance(service, ScheduleService):
        await service.async_reload_from_disk()

    return {
        "ok": True,
        "configId": config_id,
        "backupId": backup_id.strip(),
        "writtenSha256": written_sha,
        "writtenAt": written_at,
        "loopMode": saved.get("loopMode"),
    }


# ---------------------------------------------------------------------------
# HA automation on/off (used by ScheduleService in ha_automation mode)
# ---------------------------------------------------------------------------


async def async_set_ha_loop_enabled(
    hass: HomeAssistant,
    settings: dict[str, Any],
    schedule: dict[str, Any],
    enabled: bool,
) -> dict[str, Any]:
    """Turn the adopted/managed loop automation on or off."""
    target = resolve_loop_target(hass, settings)
    entity_id = target.get("entityId")
    config_id = target.get("configId")
    if not isinstance(entity_id, str) or not entity_id:
        # Try fingerprint / settings id → entity registry lookup by attributes.id
        ha_meta = schedule.get("haLoop") if isinstance(schedule.get("haLoop"), dict) else {}
        config_id = config_id or ha_meta.get("configId") or _playlist_loop_id(settings)
        if isinstance(config_id, str):
            state = find_loop_entity(hass, config_id, _playlist_loop_alias(settings))
            entity_id = state.entity_id if state is not None else None
    if not isinstance(entity_id, str) or not entity_id:
        raise ScheduleError(
            "No HA playlist-loop automation to toggle; preview & apply first"
        )

    service = "turn_on" if enabled else "turn_off"
    await hass.services.async_call(
        "automation",
        service,
        {"entity_id": entity_id},
        blocking=True,
    )
    if enabled:
        # Kick once so the night starts without relying on a trigger.
        try:
            await hass.services.async_call(
                "automation",
                "trigger",
                {"entity_id": entity_id},
                blocking=True,
            )
        except Exception:  # noqa: BLE001
            _LOGGER.warning(
                "HACLS enabled %s but trigger kick failed", entity_id, exc_info=True
            )
    return {"ok": True, "entityId": entity_id, "enabled": enabled}


def ha_loop_is_on(hass: HomeAssistant, settings: dict[str, Any]) -> bool:
    target = resolve_loop_target(hass, settings)
    entity_id = target.get("entityId")
    if not isinstance(entity_id, str):
        return False
    state = hass.states.get(entity_id)
    return state is not None and state.state != "off"
