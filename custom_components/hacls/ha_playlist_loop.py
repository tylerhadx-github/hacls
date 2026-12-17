"""HA playlist-loop helper: generate YAML the operator can copy into Home Assistant.

HACLS never writes ``automations.yaml`` or other user YAML. The nightly loop
runs from the integration's own MQTT scheduler. Preview returns generated
automation YAML for operators who want to add it themselves.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant

from .const import (
    CONF_MQTT_TOPIC,
    DEFAULT_GAP_SECONDS,
    DEFAULT_LIGHT_STARTUP_OFFSET,
    DEFAULT_MQTT_PLAY_TOPIC,
    DEFAULT_PLAYLIST_LOOP_ALIAS,
    DEFAULT_PLAYLIST_LOOP_CONFIG_ID,
    DEFAULT_SONG_DURATION_SECONDS,
    LOOP_MODE_MQTT_PUBLISHER,
    MAX_MQTT_PAYLOAD_CHARS,
    MAX_PLAYLIST_LOOP_BACKUPS,
    MAX_PLAYLIST_SONGS,
)
from .library import LibraryError, get_show_sync, list_library_sync
from .schedule import (
    ScheduleError,
    is_within_window,
    load_schedule_sync,
    window_bounds,
)
from .settings import (
    async_load_settings,
    load_settings_sync,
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
_PREFERRED_INDEX_ENTITY = "number.hacls_playlist_index"
_INDEX_FRIENDLY_RE = re.compile(r"christmas.*playlist.*index", re.IGNORECASE)

# Generated-loop vocabulary (validator allowlist for future harden; generator uses these).
_ALLOWED_ACTION_SERVICES = frozenset(
    {
        "mqtt.publish",
        "mqtt.send_message",
        "number.set_value",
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
# Read-only automation lookup (never writes automations.yaml)
# ---------------------------------------------------------------------------


async def async_read_automation_config(
    hass: HomeAssistant, config_id: str
) -> dict[str, Any] | None:
    """Read one stored automation config. Read-only; used for dual-fire / preview."""
    from homeassistant.util.yaml import load_yaml

    path = hass.config.path("automations.yaml")

    def _load() -> list[dict[str, Any]]:
        try:
            current = load_yaml(path)
        except (OSError, FileNotFoundError):
            return []
        except Exception:  # noqa: BLE001
            return []
        if isinstance(current, list):
            return [item for item in current if isinstance(item, dict)]
        return []

    items = await hass.async_add_executor_job(_load)
    for item in items:
        if str(item.get("id", "")) == config_id:
            return dict(item)
    return None


async def async_write_automation_config(
    hass: HomeAssistant, config_id: str, config: dict[str, Any]
) -> None:
    """Refuse writes. HACLS does not edit user automations.yaml."""
    raise HaPlaylistLoopError(
        "HACLS does not write Home Assistant automations. Copy the generated YAML "
        "from preview and add it yourself if you want an HA-owned loop."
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
                "writable": False,
                "reason": (
                    "HACLS does not write automations.yaml. Copy the generated YAML "
                    "and add it in Home Assistant if you want an HA-owned loop."
                ),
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

    # Alias-only matches are informational for dual-fire warnings. HACLS does not
    # adopt or overwrite an automation just because the alias matches.
    return {
        "mode": "export",
        "configId": DEFAULT_PLAYLIST_LOOP_CONFIG_ID,
        "entityId": None,
        "alias": wanted_alias,
        "enabled": False,
        "writable": False,
        "reason": (
            "HACLS does not write automations.yaml. Copy the generated YAML and "
            "add it in Home Assistant if you want an HA-owned loop."
        ),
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
                "action": "number.set_value",
                "data": {
                    "entity_id": index_entity,
                    "value": 0,
                },
            }
        ],
        "else": [
            {
                "action": "number.set_value",
                "data": {
                    "entity_id": index_entity,
                    "value": "{{ states('" + index_entity + "') | int(0) + 1 }}",
                },
            }
        ],
    }

    while_conditions: list[dict[str, Any]] = [
        {
            "condition": "template",
            "value_template": "{{ is_state(this.entity_id, 'on') }}",
        },
        # Operator kill switch: switch.hacls_schedule off ends the repeat.
        {
            "condition": "state",
            "entity_id": "switch.hacls_schedule",
            "state": "on",
        },
    ]
    if end_time:
        # HH:MM:SS → time condition before end (clock-known end).
        # Pair with a daytime floor so "before 23:59" alone cannot run all morning.
        parts = end_time.split(":")
        time_cond: dict[str, Any] = {
            "condition": "time",
            "after": "16:00:00",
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
            "Generated by HACLS Schedule. HACLS does not write this file; paste "
            "it into Home Assistant yourself if you want an HA-owned loop."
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
    entity_id = _PREFERRED_INDEX_ENTITY
    state = hass.states.get(entity_id)
    if state is None:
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
    """Use the HACLS number entity. Never create or edit input_number helpers."""
    if hass.states.get(_PREFERRED_INDEX_ENTITY) is not None:
        return _PREFERRED_INDEX_ENTITY
    if hass.states.get(entity_id) is not None:
        return entity_id
    if not create_if_missing:
        raise HaPlaylistLoopError(
            f"Playlist index '{_PREFERRED_INDEX_ENTITY}' is not available yet"
        )
    return _PREFERRED_INDEX_ENTITY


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
    index_entity = _PREFERRED_INDEX_ENTITY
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
    generated_yaml = _automation_yaml(generated)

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
        "generatedYaml": generated_yaml,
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


def _automation_yaml(config: dict[str, Any]) -> str:
    """Serialize generated automation config for copy/paste."""
    try:
        from homeassistant.util.yaml import dump as yaml_dump

        dumped = yaml_dump(config)
        if isinstance(dumped, str):
            return dumped
    except Exception:  # noqa: BLE001
        pass
    try:
        import yaml

        return yaml.safe_dump(config, sort_keys=False, allow_unicode=True)
    except Exception:  # noqa: BLE001
        return json.dumps(config, indent=2, ensure_ascii=False) + "\n"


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
    """Refuse writes. Preview still returns YAML the operator can copy."""
    raise HaPlaylistLoopError(
        "HACLS does not write Home Assistant automations. Open preview, copy the "
        "generated YAML, and add it in Home Assistant if you want an HA-owned loop."
    )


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
    """Refuse restores. HACLS never writes user automations.yaml."""
    raise HaPlaylistLoopError(
        "HACLS does not write Home Assistant automations, so backups cannot be restored from here."
    )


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
    """True when a matching HA playlist-loop automation is on (dual-fire guard)."""
    state = find_loop_entity(
        hass, _playlist_loop_id(settings), _playlist_loop_alias(settings)
    )
    return state is not None and state.state != "off"
