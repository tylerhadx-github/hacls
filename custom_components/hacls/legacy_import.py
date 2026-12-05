"""Detect and import a legacy HA Christmas playlist into HACLS storage.

Read-only against Home Assistant automations/scripts/helpers.
Writes only under config/hacls/ (library stubs, mappings, schedule, settings).
"""

from __future__ import annotations

import copy
import json
import logging
import re
from datetime import UTC, datetime
from typing import Any

from homeassistant.core import HomeAssistant

from .const import (
    DATA_NOWPLAYING,
    DATA_SCHEDULE,
    DEFAULT_GUARD_LEAD_MINUTES,
    DEFAULT_SONG_DURATION_SECONDS,
    DOMAIN,
    MAX_MQTT_PAYLOAD_CHARS,
)
from .library import LibraryError, load_index_sync, put_show_sync
from .nowplaying import SongMapping, load_mappings
from .schedule import ScheduleService, normalize_schedule
from .settings import async_load_settings, async_save_settings, normalize_settings
from .storage_paths import (
    ensure_storage_dirs,
    hacls_root,
    library_index_path,
    mappings_path,
    validate_show_id,
)

_LOGGER = logging.getLogger(__name__)

MAX_LEGACY_SONGS = 100
_MAX_NOTE_CHARS = 200
_MAX_WARNINGS = 20

_SONG_ALIAS_RE = re.compile(
    r"^christmas light show\s*[-—:]\s*(.+)$",
    re.IGNORECASE,
)
_INDEX_FRIENDLY_RE = re.compile(r"christmas.*playlist.*index", re.IGNORECASE)
_START_SUNSET_RE = re.compile(r"turn on christmas lights.*sunset", re.IGNORECASE)
_END_OFF_RE = re.compile(r"christmas lights off", re.IGNORECASE)
_EXCLUDE_SCRIPT_RE = re.compile(r"coordinator|ungrouped", re.IGNORECASE)
_TIME_TRIGGER_RE = re.compile(
    r"^(?:(\d{1,2}):(\d{2})(?::(\d{2}))?)$"
)

_DEFAULT_PLAYLIST_LOOP_ALIAS = "Christmas Playlist Loop"
_DEFAULT_SCRIPT_PREFIX = "light_show_"
_PREFERRED_INDEX_ENTITY = "input_number.christmas_playlist_index"


class LegacyImportError(ValueError):
    """Client-facing validation error for legacy import."""


def _iso_now() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _clip(text: str, limit: int = _MAX_NOTE_CHARS) -> str:
    value = text.strip()
    if len(value) <= limit:
        return value
    return value[: limit - 1] + "…"


def _slug(value: str) -> str:
    """Match frontend showNormalize.slug."""
    lowered = value.lower()
    lowered = re.sub(r"\.[a-z0-9]{2,5}$", "", lowered, flags=re.IGNORECASE)
    lowered = re.sub(r"[^a-z0-9]+", "_", lowered)
    lowered = lowered.strip("_") or "show"
    return lowered


def show_id_for(name: str) -> str:
    """Return show_<slug> passing validate_show_id, or a safe fallback."""
    candidate = f"show_{_slug(name)}"
    safe = validate_show_id(candidate)
    if safe is not None:
        return safe
    # Extremely defensive: collapse to alnum underscore only.
    fallback = "show_" + re.sub(r"[^a-z0-9_]", "", _slug(name))[:120]
    return validate_show_id(fallback) or "show_legacy"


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


def _read_yaml_file(hass: HomeAssistant, relative: str) -> Any:
    from homeassistant.util.yaml import load_yaml

    return load_yaml(hass.config.path(relative))


def _load_automations_yaml(hass: HomeAssistant) -> list[dict[str, Any]]:
    """Load automations.yaml entries (list or single-item dict forms). Soft-fail."""
    try:
        data = _read_yaml_file(hass, "automations.yaml")
    except FileNotFoundError:
        return []
    except OSError as err:
        _LOGGER.debug("HACLS legacy: automations.yaml unreadable: %s", err)
        return []
    except Exception as err:  # noqa: BLE001 — malformed YAML must not crash detect
        _LOGGER.warning("HACLS legacy: could not parse automations.yaml: %s", err)
        return []
    return _coerce_automation_list(data)


def _load_storage_automations(hass: HomeAssistant) -> list[dict[str, Any]]:
    """Load UI-created automations from .storage/automations when present."""
    from pathlib import Path

    path = Path(hass.config.path(".storage", "automations"))
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    except (OSError, ValueError, TypeError) as err:
        _LOGGER.debug("HACLS legacy: .storage/automations unreadable: %s", err)
        return []
    if not isinstance(raw, dict):
        return []
    data = raw.get("data")
    if not isinstance(data, dict):
        return []
    items = data.get("items")
    return _coerce_automation_list(items)


def _coerce_automation_list(data: Any) -> list[dict[str, Any]]:
    if isinstance(data, list):
        return [item for item in data if isinstance(item, dict)]
    if isinstance(data, dict):
        # Rare: keyed by id
        out: list[dict[str, Any]] = []
        for key, value in data.items():
            if isinstance(value, dict):
                entry = dict(value)
                if "id" not in entry and isinstance(key, str):
                    entry["id"] = key
                out.append(entry)
        return out
    return []


def _automation_alias(entry: dict[str, Any]) -> str:
    for key in ("alias", "description"):
        value = entry.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _index_automations(
    yaml_items: list[dict[str, Any]], storage_items: list[dict[str, Any]]
) -> dict[str, dict[str, Any]]:
    """Map config id and lowercased alias → automation config dict."""
    by_key: dict[str, dict[str, Any]] = {}
    for entry in yaml_items + storage_items:
        config_id = entry.get("id")
        if isinstance(config_id, (str, int)):
            by_key[str(config_id)] = entry
        alias = _automation_alias(entry)
        if alias:
            by_key[f"alias:{alias.casefold()}"] = entry
    return by_key


def _find_automation_config(
    index: dict[str, dict[str, Any]],
    *,
    config_id: str | None,
    alias: str,
) -> dict[str, Any] | None:
    if config_id and config_id in index:
        return index[config_id]
    if alias:
        return index.get(f"alias:{alias.casefold()}")
    return None


def _walk_actions(node: Any) -> list[dict[str, Any]]:
    """Flatten action/sequence trees into a list of step dicts."""
    steps: list[dict[str, Any]] = []
    if node is None:
        return steps
    if isinstance(node, list):
        for item in node:
            steps.extend(_walk_actions(item))
        return steps
    if not isinstance(node, dict):
        return steps
    steps.append(node)
    for key in ("sequence", "action", "actions", "then", "else", "default"):
        if key in node:
            steps.extend(_walk_actions(node.get(key)))
    choose = node.get("choose")
    if isinstance(choose, list):
        for choice in choose:
            if isinstance(choice, dict):
                steps.extend(_walk_actions(choice.get("sequence")))
                steps.extend(_walk_actions(choice.get("actions")))
    return steps


def _action_service(step: dict[str, Any]) -> str | None:
    for key in ("action", "service"):
        value = step.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _action_data(step: dict[str, Any]) -> dict[str, Any]:
    for key in ("data", "service_data"):
        value = step.get(key)
        if isinstance(value, dict):
            return value
    return {}


def _extract_mqtt_payload(steps: list[dict[str, Any]]) -> str | None:
    for step in steps:
        service = _action_service(step)
        if service is None:
            continue
        lowered = service.casefold()
        if lowered not in ("mqtt.publish", "mqtt.send_message"):
            continue
        data = _action_data(step)
        payload = data.get("payload")
        if payload is None:
            payload = data.get("message")
        if isinstance(payload, (int, float)) and not isinstance(payload, bool):
            payload = str(payload)
        if isinstance(payload, str):
            text = payload.strip()
            if text and len(text) <= MAX_MQTT_PAYLOAD_CHARS:
                return text
    return None


def _extract_script_entity(steps: list[dict[str, Any]]) -> str | None:
    for step in steps:
        service = _action_service(step)
        target = step.get("target") if isinstance(step.get("target"), dict) else {}
        entity = step.get("entity_id")
        if entity is None and isinstance(target, dict):
            entity = target.get("entity_id")
        if isinstance(entity, list) and entity:
            entity = entity[0]
        if isinstance(entity, str) and entity.startswith("script."):
            return entity
        if isinstance(service, str):
            if service.startswith("script.") and service not in (
                "script.turn_on",
                "script.turn_off",
                "script.toggle",
            ):
                return service if service.startswith("script.") else f"script.{service}"
            if service in ("script.turn_on", "script.turn_off", "homeassistant.turn_on"):
                if isinstance(entity, str) and entity.startswith("script."):
                    return entity
                data = _action_data(step)
                data_entity = data.get("entity_id")
                if isinstance(data_entity, list) and data_entity:
                    data_entity = data_entity[0]
                if isinstance(data_entity, str) and data_entity.startswith("script."):
                    return data_entity
    return None


def _delay_seconds(value: Any) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        seconds = float(value)
        return seconds if seconds > 0 else None
    if isinstance(value, str):
        text = value.strip()
        # HH:MM:SS or MM:SS
        parts = text.split(":")
        try:
            if len(parts) == 3:
                h, m, s = int(parts[0]), int(parts[1]), float(parts[2])
                total = h * 3600 + m * 60 + s
                return total if total > 0 else None
            if len(parts) == 2:
                m, s = int(parts[0]), float(parts[1])
                total = m * 60 + s
                return total if total > 0 else None
            as_float = float(text)
            return as_float if as_float > 0 else None
        except ValueError:
            return None
    if isinstance(value, dict):
        try:
            hours = float(value.get("hours") or 0)
            minutes = float(value.get("minutes") or 0)
            seconds = float(value.get("seconds") or 0)
            milliseconds = float(value.get("milliseconds") or 0)
        except (TypeError, ValueError):
            return None
        total = hours * 3600 + minutes * 60 + seconds + milliseconds / 1000.0
        return total if total > 0 else None
    return None


def _extract_duration_seconds(steps: list[dict[str, Any]]) -> float | None:
    for step in steps:
        if "delay" in step:
            found = _delay_seconds(step.get("delay"))
            if found is not None:
                return found
        if "wait_template" in step and "timeout" in step:
            found = _delay_seconds(step.get("timeout"))
            if found is not None:
                return found
    return None


def _normalize_hhmmss(hour: int, minute: int, second: int = 0) -> str | None:
    if not (0 <= hour <= 23 and 0 <= minute <= 59 and 0 <= second <= 59):
        return None
    return f"{hour:02d}:{minute:02d}:{second:02d}"


def _parse_time_string(value: str) -> str | None:
    match = _TIME_TRIGGER_RE.match(value.strip())
    if not match:
        return None
    hour = int(match.group(1))
    minute = int(match.group(2))
    second = int(match.group(3) or 0)
    return _normalize_hhmmss(hour, minute, second)


def _infer_sunset_offset(trigger: dict[str, Any]) -> dict[str, Any] | None:
    event = trigger.get("event")
    platform = trigger.get("platform") or trigger.get("trigger")
    is_sun = platform == "sun" or trigger.get("trigger") == "sun"
    if event == "sunrise":
        return None
    if not (is_sun or event == "sunset"):
        return None
    if is_sun and event not in (None, "sunset"):
        return None

    offset = trigger.get("offset")
    offset_minutes = 0
    if isinstance(offset, (int, float)) and not isinstance(offset, bool):
        # Treat large magnitudes as seconds.
        offset_minutes = int(offset // 60) if abs(offset) > 120 else int(offset)
    elif isinstance(offset, str):
        text = offset.strip()
        negative = text.startswith("-")
        text = text.lstrip("+-")
        parsed = _delay_seconds(text)
        if parsed is not None:
            offset_minutes = int(round(parsed / 60.0))
            if negative:
                offset_minutes = -offset_minutes
    return {"mode": "sunset", "offsetMinutes": offset_minutes}


def _infer_end_time(trigger: dict[str, Any]) -> str | None:
    platform = trigger.get("platform") or trigger.get("trigger")
    if platform not in ("time", "time_pattern", None) and "at" not in trigger:
        if trigger.get("trigger") != "time" and platform != "time":
            return None
    at_value = trigger.get("at") or trigger.get("time")
    if isinstance(at_value, str):
        return _parse_time_string(at_value)
    return None


def _automation_triggers(entry: dict[str, Any]) -> list[dict[str, Any]]:
    for key in ("trigger", "triggers"):
        value = entry.get(key)
        if isinstance(value, list):
            return [t for t in value if isinstance(t, dict)]
        if isinstance(value, dict):
            return [value]
    return []


def _automation_actions(entry: dict[str, Any]) -> list[dict[str, Any]]:
    for key in ("action", "actions", "sequence"):
        if key in entry:
            return _walk_actions(entry.get(key))
    return []


def _load_scripts_yaml(hass: HomeAssistant) -> dict[str, Any]:
    try:
        data = _read_yaml_file(hass, "scripts.yaml")
    except FileNotFoundError:
        return {}
    except OSError:
        return {}
    except Exception as err:  # noqa: BLE001
        _LOGGER.debug("HACLS legacy: scripts.yaml unreadable: %s", err)
        return {}
    return data if isinstance(data, dict) else {}


def _script_duration_from_map(
    scripts: dict[str, Any], script_entity_id: str
) -> float | None:
    object_id = script_entity_id.split(".", 1)[-1]
    entry = scripts.get(object_id)
    if not isinstance(entry, dict):
        return None
    steps = _walk_actions(entry.get("sequence"))
    return _extract_duration_seconds(steps)


def _payload_from_script_id(script_entity_id: str) -> str:
    object_id = script_entity_id.split(".", 1)[-1]
    # Strip common prefixes for a cleaner MQTT key.
    for prefix in ("light_show_", "show_"):
        if object_id.startswith(prefix):
            return object_id[len(prefix) :]
    return object_id


def _already_in_library(
    index_shows: list[dict[str, Any]],
    mappings: list[Any],
    *,
    show_id: str,
    payload: str | None,
) -> bool:
    for row in index_shows:
        if isinstance(row, dict) and row.get("id") == show_id:
            return True
    if payload:
        needle = payload.casefold()
        for mapping in mappings:
            mp = getattr(mapping, "payload", None)
            if isinstance(mp, str) and mp.casefold() == needle:
                return True
            if isinstance(mapping, dict):
                mpayload = mapping.get("payload")
                if isinstance(mpayload, str) and mpayload.casefold() == needle:
                    return True
    return False


def _detect_playlist_loop(
    hass: HomeAssistant, alias_wanted: str
) -> dict[str, Any]:
    wanted = alias_wanted.strip().casefold()
    for state in hass.states.async_all("automation"):
        label = _entity_label(state)
        if label.casefold() == wanted:
            enabled = state.state != "off"
            return {
                "found": True,
                "entityId": state.entity_id,
                "alias": label,
                "enabled": enabled,
                "configId": _automation_config_id(state),
            }
    return {
        "found": False,
        "entityId": None,
        "alias": None,
        "enabled": False,
        "configId": None,
    }


def _detect_playlist_index(hass: HomeAssistant) -> dict[str, Any]:
    preferred = hass.states.get(_PREFERRED_INDEX_ENTITY)
    candidates: list[Any] = []
    if preferred is not None:
        candidates.append(preferred)
    else:
        for state in hass.states.async_all("input_number"):
            label = _entity_label(state)
            if label.casefold() == "christmas playlist index" or _INDEX_FRIENDLY_RE.search(
                label
            ):
                candidates.append(state)
                break

    if not candidates:
        return {
            "found": False,
            "entityId": None,
            "friendlyName": None,
            "value": None,
            "min": None,
            "max": None,
            "step": None,
        }

    state = candidates[0]
    attrs = state.attributes or {}

    def _num(key: str) -> float | None:
        value = attrs.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return float(value)
        return None

    try:
        current = float(state.state) if state.state not in (None, "unknown", "unavailable") else None
    except (TypeError, ValueError):
        current = None

    return {
        "found": True,
        "entityId": state.entity_id,
        "friendlyName": _entity_label(state),
        "value": current,
        "min": _num("min"),
        "max": _num("max"),
        "step": _num("step"),
    }


def _detect_show_window(
    hass: HomeAssistant,
    automation_index: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    parse_notes: list[str] = []
    start_info: dict[str, Any] = {
        "found": False,
        "entityId": None,
        "alias": None,
        "inferred": None,
    }
    end_info: dict[str, Any] = {
        "found": False,
        "entityId": None,
        "alias": None,
        "inferred": None,
    }

    for state in hass.states.async_all("automation"):
        label = _entity_label(state)
        config = _find_automation_config(
            automation_index,
            config_id=_automation_config_id(state),
            alias=label,
        )
        triggers = _automation_triggers(config) if config else []

        if not start_info["found"] and _START_SUNSET_RE.search(label):
            inferred = {"mode": "sunset", "offsetMinutes": 0}
            for trigger in triggers:
                parsed = _infer_sunset_offset(trigger)
                if parsed is not None:
                    inferred = parsed
                    break
            else:
                # Alias matched sunset wording even without parseable trigger.
                if not triggers and config is None:
                    parse_notes.append(
                        _clip(f"Start automation '{label}' matched by name; trigger config unavailable")
                    )
            start_info = {
                "found": True,
                "entityId": state.entity_id,
                "alias": label,
                "inferred": inferred,
            }

        if not end_info["found"] and _END_OFF_RE.search(label):
            inferred_end: str | None = None
            for trigger in triggers:
                inferred_end = _infer_end_time(trigger)
                if inferred_end is not None:
                    break
            if inferred_end is None:
                # Alias suggests ~22:00 off; use default when trigger missing.
                inferred_end = "22:00:00"
                if config is None or not triggers:
                    parse_notes.append(
                        _clip(
                            f"End automation '{label}' matched by name; "
                            "using 22:00:00 (trigger time not parsed)"
                        )
                    )
            end_info = {
                "found": True,
                "entityId": state.entity_id,
                "alias": label,
                "inferred": {"end": inferred_end},
            }

        # Also catch sun sunset / ~22:00 without alias match when still missing.
        if config and (not start_info["found"] or not end_info["found"]):
            for trigger in triggers:
                if not start_info["found"]:
                    sunset = _infer_sunset_offset(trigger)
                    if sunset is not None and "christmas" in label.casefold():
                        start_info = {
                            "found": True,
                            "entityId": state.entity_id,
                            "alias": label,
                            "inferred": sunset,
                        }
                if not end_info["found"]:
                    end_time = _infer_end_time(trigger)
                    if end_time is not None and "christmas" in label.casefold():
                        # Prefer times near 22:00 when scanning.
                        hour = int(end_time.split(":", 1)[0])
                        if 20 <= hour <= 23:
                            end_info = {
                                "found": True,
                                "entityId": state.entity_id,
                                "alias": label,
                                "inferred": {"end": end_time},
                            }

    proposed: dict[str, Any] | None = None
    start_inferred = start_info.get("inferred") if start_info["found"] else None
    end_inferred = end_info.get("inferred") if end_info["found"] else None
    start_mode = start_inferred.get("mode") if isinstance(start_inferred, dict) else None
    end_time = end_inferred.get("end") if isinstance(end_inferred, dict) else None
    # proposedShowWindow when both start mode and end time are known (sunset+end ok).
    if start_mode and isinstance(end_time, str) and isinstance(start_inferred, dict):
        proposed = {
            "start": {
                "mode": start_mode,
                "offsetMinutes": int(start_inferred.get("offsetMinutes") or 0),
            },
            "end": end_time,
            "guardLeadMinutes": DEFAULT_GUARD_LEAD_MINUTES,
        }
    elif start_info["found"] and not end_info["found"]:
        parse_notes.append("Show window end time could not be inferred")
    elif end_info["found"] and not start_info["found"]:
        parse_notes.append("Show window start mode could not be inferred")

    return {
        "startAutomation": {
            "found": start_info["found"],
            "entityId": start_info["entityId"],
            "alias": start_info["alias"],
            "inferred": start_info["inferred"],
        },
        "endAutomation": {
            "found": end_info["found"],
            "entityId": end_info["entityId"],
            "alias": end_info["alias"],
            "inferred": end_info["inferred"],
        },
        "proposedShowWindow": proposed,
        "parseNotes": parse_notes[:_MAX_WARNINGS],
    }


def _parse_song_from_automation(
    *,
    state: Any,
    config: dict[str, Any] | None,
    song_name: str,
    index_shows: list[dict[str, Any]],
    mappings: list[Any],
    scripts: dict[str, Any],
) -> dict[str, Any]:
    notes: list[str] = []
    steps = _automation_actions(config) if config else []
    if config is None:
        notes.append("Automation config unavailable; payload/duration may be incomplete")

    payload = _extract_mqtt_payload(steps) if steps else None
    script_entity = _extract_script_entity(steps) if steps else None

    if payload is None and script_entity:
        payload = _payload_from_script_id(script_entity)
        notes.append("Payload inferred from script entity id")

    duration = _extract_duration_seconds(steps) if steps else None
    if duration is None and script_entity:
        duration = _script_duration_from_map(scripts, script_entity)
    if duration is None:
        duration = float(DEFAULT_SONG_DURATION_SECONDS)
        notes.append(
            f"Duration defaulted to {int(DEFAULT_SONG_DURATION_SECONDS)}s"
        )

    show_id = show_id_for(song_name)
    already = _already_in_library(
        index_shows, mappings, show_id=show_id, payload=payload
    )

    return {
        "proposedShowId": show_id,
        "name": song_name,
        "payload": payload,
        "durationSeconds": int(round(duration)),
        "automationEntityId": state.entity_id,
        "scriptEntityId": script_entity,
        "alreadyInLibrary": already,
        "notes": [_clip(n) for n in notes],
    }


def _detect_songs(
    hass: HomeAssistant,
    automation_index: dict[str, dict[str, Any]],
    *,
    index_shows: list[dict[str, Any]],
    mappings: list[Any],
    scripts: dict[str, Any],
) -> tuple[list[dict[str, Any]], list[str], bool]:
    """Return (songs, warnings, truncated). Must run on the HA event loop (states)."""
    songs: list[dict[str, Any]] = []
    warnings: list[str] = []
    seen_ids: set[str] = set()
    truncated = False

    for state in hass.states.async_all("automation"):
        label = _entity_label(state)
        match = _SONG_ALIAS_RE.match(label)
        if not match:
            continue
        song_name = match.group(1).strip()
        if not song_name:
            continue
        if _EXCLUDE_SCRIPT_RE.search(song_name):
            continue

        config = _find_automation_config(
            automation_index,
            config_id=_automation_config_id(state),
            alias=label,
        )
        try:
            song = _parse_song_from_automation(
                state=state,
                config=config,
                song_name=song_name,
                index_shows=index_shows,
                mappings=mappings,
                scripts=scripts,
            )
        except Exception as err:  # noqa: BLE001 — soft-fail per entity
            _LOGGER.debug(
                "HACLS legacy: skipping song automation %s: %s",
                state.entity_id,
                err,
            )
            warnings.append(_clip(f"Skipped malformed song automation {state.entity_id}"))
            continue

        if song["proposedShowId"] in seen_ids:
            continue
        if len(songs) >= MAX_LEGACY_SONGS:
            truncated = True
            break
        seen_ids.add(song["proposedShowId"])
        songs.append(song)

    if truncated:
        warnings.append(
            _clip(f"Song list truncated to {MAX_LEGACY_SONGS} entries")
        )

    return songs, warnings, truncated


def _ordered_payloads_from_loop(
    loop_config: dict[str, Any] | None,
) -> list[str]:
    """Extract ordered MQTT payloads or script object ids from the loop automation."""
    if not loop_config:
        return []
    steps = _automation_actions(loop_config)
    ordered: list[str] = []
    seen: set[str] = set()

    def _add(token: str) -> None:
        key = token.casefold()
        if key in seen:
            return
        seen.add(key)
        ordered.append(token)

    for step in steps:
        payload = _extract_mqtt_payload([step])
        if payload:
            _add(payload)
            continue
        script_entity = _extract_script_entity([step])
        if script_entity:
            _add(_payload_from_script_id(script_entity))
            continue
        # choose options often encode playlist branches
        choose = step.get("choose")
        if isinstance(choose, list):
            for choice in choose:
                if not isinstance(choice, dict):
                    continue
                branch_steps = _walk_actions(choice.get("sequence") or choice.get("actions"))
                branch_payload = _extract_mqtt_payload(branch_steps)
                if branch_payload:
                    _add(branch_payload)
                    continue
                branch_script = _extract_script_entity(branch_steps)
                if branch_script:
                    _add(_payload_from_script_id(branch_script))

    return ordered


def _build_proposed_playlist(
    songs: list[dict[str, Any]],
    *,
    loop_order: list[str],
) -> list[str]:
    by_payload: dict[str, str] = {}
    by_script: dict[str, str] = {}
    for song in songs:
        show_id = song["proposedShowId"]
        payload = song.get("payload")
        if isinstance(payload, str) and payload.strip():
            by_payload[payload.casefold()] = show_id
        script_id = song.get("scriptEntityId")
        if isinstance(script_id, str):
            by_script[script_id.casefold()] = show_id
            by_payload[_payload_from_script_id(script_id).casefold()] = show_id

    ordered_ids: list[str] = []
    used: set[str] = set()
    for token in loop_order:
        show_id = by_payload.get(token.casefold())
        if show_id is None and token.startswith("script."):
            show_id = by_script.get(token.casefold())
        if show_id and show_id not in used:
            ordered_ids.append(show_id)
            used.add(show_id)

    if ordered_ids:
        # Append any detected songs missing from loop order (stable by name).
        rest = sorted(
            (s for s in songs if s["proposedShowId"] not in used),
            key=lambda s: str(s.get("name") or "").casefold(),
        )
        for song in rest:
            ordered_ids.append(song["proposedShowId"])
        return ordered_ids[:MAX_LEGACY_SONGS]

    # Fallback: stable sort by song name.
    sorted_songs = sorted(songs, key=lambda s: str(s.get("name") or "").casefold())
    return [s["proposedShowId"] for s in sorted_songs][:MAX_LEGACY_SONGS]


def _confidence(
    *,
    loop_found: bool,
    songs: list[dict[str, Any]],
    index_found: bool,
    window: dict[str, Any],
    loop_order: list[str],
) -> str:
    songs_with_payload = [
        s for s in songs if isinstance(s.get("payload"), str) and s["payload"].strip()
    ]
    if loop_found and songs_with_payload:
        return "high"
    if songs or (loop_found and not songs_with_payload):
        # medium if songs without loop, or loop without parseable song list
        if songs and not loop_found:
            return "medium"
        if loop_found and (not songs or not loop_order):
            return "medium"
        if songs_with_payload:
            return "medium"
        return "medium"
    if index_found or window.get("startAutomation", {}).get("found") or window.get(
        "endAutomation", {}
    ).get("found"):
        return "low"
    return "none"


def _public_loop(loop: dict[str, Any]) -> dict[str, Any]:
    return {
        "found": bool(loop.get("found")),
        "entityId": loop.get("entityId"),
        "alias": loop.get("alias"),
        "enabled": bool(loop.get("enabled")),
    }


def _public_index(index: dict[str, Any]) -> dict[str, Any]:
    return {
        "found": bool(index.get("found")),
        "entityId": index.get("entityId"),
        "friendlyName": index.get("friendlyName"),
        "value": index.get("value"),
        "min": index.get("min"),
        "max": index.get("max"),
        "step": index.get("step"),
    }


async def async_detect_legacy(hass: HomeAssistant) -> dict[str, Any]:
    """Scan HA for a legacy Christmas playlist setup (read-only)."""
    settings = await async_load_settings(hass)
    loop_alias = settings.get("playlistLoopAlias") or _DEFAULT_PLAYLIST_LOOP_ALIAS
    if not isinstance(loop_alias, str) or not loop_alias.strip():
        loop_alias = _DEFAULT_PLAYLIST_LOOP_ALIAS
    script_prefix = settings.get("scriptPrefix") or _DEFAULT_SCRIPT_PREFIX
    if not isinstance(script_prefix, str):
        script_prefix = _DEFAULT_SCRIPT_PREFIX

    root = hacls_root(hass)

    def _load_local() -> tuple[list[dict[str, Any]], list[Any], dict[str, Any] | None]:
        ensure_storage_dirs(root)
        index = load_index_sync(library_index_path(root))
        shows = index.get("shows") if isinstance(index.get("shows"), list) else []
        mappings = load_mappings(mappings_path(root))
        schedule_raw = None
        try:
            from .schedule import load_schedule_sync
            from .storage_paths import schedule_path

            schedule_raw = load_schedule_sync(schedule_path(root))
        except Exception:  # noqa: BLE001
            schedule_raw = None
        return shows, mappings, schedule_raw

    index_shows, mappings, schedule_data = await hass.async_add_executor_job(_load_local)

    def _load_configs() -> dict[str, dict[str, Any]]:
        # Skip scripts.yaml here — light-show installs make it huge and detect
        # only needs it for optional duration fallback (we default instead).
        yaml_items = _load_automations_yaml(hass)
        storage_items = _load_storage_automations(hass)
        return _index_automations(yaml_items, storage_items)

    automation_index = await hass.async_add_executor_job(_load_configs)

    loop = _detect_playlist_loop(hass, loop_alias)
    playlist_index = _detect_playlist_index(hass)
    window = _detect_show_window(hass, automation_index)

    songs, song_warnings, _truncated = _detect_songs(
        hass,
        automation_index,
        index_shows=index_shows,
        mappings=mappings,
        scripts={},  # durations from automation delays or DEFAULT_SONG_DURATION_SECONDS
    )

    loop_config = None
    if loop.get("found"):
        loop_config = _find_automation_config(
            automation_index,
            config_id=loop.get("configId") if isinstance(loop.get("configId"), str) else None,
            alias=str(loop.get("alias") or ""),
        )
    loop_order = _ordered_payloads_from_loop(loop_config)
    proposed_playlist = _build_proposed_playlist(songs, loop_order=loop_order)

    dual_fire = bool(loop.get("found") and loop.get("enabled"))
    warnings: list[str] = list(song_warnings)
    if dual_fire:
        warnings.insert(
            0,
            _clip(
                "HA playlist loop automation is enabled. "
                "Import will leave schedule.enabled=false until you disable the HA loop."
            ),
        )
    if loop.get("found") and not songs:
        warnings.append(_clip("Playlist loop found but no song automations matched"))
    if loop.get("found") and songs and not loop_order:
        warnings.append(
            _clip(
                "Could not parse playlist order from loop automation; "
                "using alphabetical song names"
            )
        )

    schedule_service = (hass.data.get(DOMAIN) or {}).get(DATA_SCHEDULE)
    if isinstance(schedule_service, ScheduleService):
        live_schedule = schedule_service.get_schedule()
    elif isinstance(schedule_data, dict):
        live_schedule = schedule_data
    else:
        live_schedule = {"enabled": False, "playlist": []}

    playlist = live_schedule.get("playlist") if isinstance(live_schedule, dict) else []
    if not isinstance(playlist, list):
        playlist = []

    detected = bool(
        loop.get("found") or playlist_index.get("found") or len(songs) > 0
    )
    confidence = _confidence(
        loop_found=bool(loop.get("found")),
        songs=songs,
        index_found=bool(playlist_index.get("found")),
        window=window,
        loop_order=loop_order,
    )
    if not detected:
        confidence = "none"

    return {
        "version": 1,
        "detected": detected,
        "confidence": confidence if detected else "none",
        "playlistLoop": _public_loop(loop),
        "playlistIndex": _public_index(playlist_index),
        "showWindow": window,
        "songs": songs,
        "proposedPlaylist": proposed_playlist,
        "dualFireRisk": dual_fire,
        "warnings": warnings[:_MAX_WARNINGS],
        "hacls": {
            "libraryShowCount": len(index_shows),
            "schedulePlaylistCount": len(playlist),
            "scheduleEnabled": bool(
                live_schedule.get("enabled") if isinstance(live_schedule, dict) else False
            ),
            "playlistLoopAlias": loop_alias,
            "scriptPrefix": script_prefix,
        },
    }


def _build_legacy_stub(song: dict[str, Any]) -> dict[str, Any]:
    show_id = song["proposedShowId"]
    name = song.get("name") or show_id
    payload = song.get("payload") or _slug(str(name))
    duration = int(song.get("durationSeconds") or DEFAULT_SONG_DURATION_SECONDS)
    if duration <= 0:
        duration = int(DEFAULT_SONG_DURATION_SECONDS)
    now = _iso_now()
    legacy: dict[str, Any] = {}
    if isinstance(song.get("automationEntityId"), str):
        legacy["automationEntityId"] = song["automationEntityId"]
    if isinstance(song.get("scriptEntityId"), str):
        legacy["scriptEntityId"] = song["scriptEntityId"]
    return {
        "id": show_id,
        "name": name,
        "updatedAt": now,
        "duration": duration,
        "bpm": 120,
        "mqttTopic": payload,
        "kind": "legacy_stub",
        "legacy": legacy,
        "lights": [],
        "effects": [],
        "globalEffects": [],
        "analysisResult": {
            "duration": float(duration),
            "bpm": 120,
            "timeline": [],
        },
    }


def _upsert_mapping_row(
    root: Any,
    *,
    payload: str,
    title: str,
    duration: float,
) -> bool:
    """Upsert one song-mappings.json row by payload casefold. Returns True if written."""
    path = mappings_path(root)
    existing = load_mappings(path)
    by_payload = {m.payload.casefold(): m for m in existing}
    filename = f"{payload}.mp3"
    by_payload[payload.casefold()] = SongMapping(
        payload=payload,
        filename=filename,
        title=title,
        duration=float(duration) if duration >= 0 else 0.0,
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
    text = json.dumps(out, indent=2, ensure_ascii=False) + "\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)
    return True


def _parse_import_body(body: Any) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise LegacyImportError("Expected a JSON object")
    version = body.get("version", 1)
    if version != 1:
        raise LegacyImportError("version must be 1")

    sync_show_window = body.get("syncShowWindow", True)
    if not isinstance(sync_show_window, bool):
        raise LegacyImportError("syncShowWindow must be a boolean")

    replace_playlist = body.get("replacePlaylist", True)
    if not isinstance(replace_playlist, bool):
        raise LegacyImportError("replacePlaylist must be a boolean")

    song_ids = body.get("songIds", None)
    if song_ids is not None:
        if not isinstance(song_ids, list) or not all(isinstance(x, str) for x in song_ids):
            raise LegacyImportError("songIds must be an array of strings or null")
        song_ids = [x.strip() for x in song_ids if x.strip()]

    return {
        "syncShowWindow": sync_show_window,
        "replacePlaylist": replace_playlist,
        "songIds": song_ids,
    }


async def async_import_legacy(
    hass: HomeAssistant, body: Any
) -> dict[str, Any]:
    """Import detected legacy songs into HACLS storage."""
    options = _parse_import_body(body)
    detect = await async_detect_legacy(hass)
    songs = detect.get("songs") or []
    if not isinstance(songs, list):
        songs = []

    by_id = {
        s["proposedShowId"]: s
        for s in songs
        if isinstance(s, dict) and isinstance(s.get("proposedShowId"), str)
    }
    selected_ids: list[str]
    if options["songIds"] is None:
        selected_ids = [
            sid
            for sid in (detect.get("proposedPlaylist") or [])
            if isinstance(sid, str) and sid in by_id
        ]
        # Include any songs missing from proposedPlaylist.
        for sid in by_id:
            if sid not in selected_ids:
                selected_ids.append(sid)
    else:
        selected_ids = [sid for sid in options["songIds"] if sid in by_id]
        if not selected_ids:
            raise LegacyImportError(
                "songIds did not match any detected legacy song candidates"
            )

    dual_fire = bool(detect.get("dualFireRisk"))
    warnings: list[str] = []
    skipped: list[dict[str, Any]] = []
    imported: list[str] = []
    updated_mappings = 0

    root = hacls_root(hass)

    def _write_shows() -> tuple[list[str], int, list[dict[str, Any]]]:
        ensure_storage_dirs(root)
        local_imported: list[str] = []
        local_mappings = 0
        local_skipped: list[dict[str, Any]] = []
        for show_id in selected_ids:
            song = by_id[show_id]
            payload = song.get("payload")
            if not isinstance(payload, str) or not payload.strip():
                local_skipped.append(
                    {
                        "proposedShowId": show_id,
                        "reason": "missing MQTT payload",
                    }
                )
                continue
            stub = _build_legacy_stub(song)
            try:
                put_show_sync(root, show_id, stub, upsert_mapping=False)
                _upsert_mapping_row(
                    root,
                    payload=payload.strip(),
                    title=str(song.get("name") or payload),
                    duration=float(
                        song.get("durationSeconds") or DEFAULT_SONG_DURATION_SECONDS
                    ),
                )
            except LibraryError as err:
                local_skipped.append(
                    {"proposedShowId": show_id, "reason": _clip(str(err))}
                )
                continue
            local_imported.append(show_id)
            local_mappings += 1
        return local_imported, local_mappings, local_skipped

    # OSError / unexpected I/O propagate for HTTP 500; LegacyImportError → 400.
    imported, updated_mappings, skipped = await hass.async_add_executor_job(_write_shows)

    if not imported:
        raise LegacyImportError(
            "No legacy songs could be imported "
            "(missing MQTT payloads or no matching candidates). Playlist unchanged."
        )

    # Schedule playlist update
    schedule_service = (hass.data.get(DOMAIN) or {}).get(DATA_SCHEDULE)
    if isinstance(schedule_service, ScheduleService):
        current = schedule_service.get_schedule()
    else:
        current = {"version": 1, "enabled": False, "playlist": [], "forceOutsideWindow": False}

    existing_playlist = current.get("playlist") if isinstance(current.get("playlist"), list) else []
    existing_clean = [p for p in existing_playlist if isinstance(p, str) and p.strip()]
    current_enabled = bool(current.get("enabled")) if isinstance(current.get("enabled"), bool) else False

    if options["replacePlaylist"]:
        # Preserve detect order when possible.
        proposed = detect.get("proposedPlaylist") or []
        new_playlist: list[str] = []
        if isinstance(proposed, list):
            new_playlist = [sid for sid in proposed if sid in imported]
        for sid in imported:
            if sid not in new_playlist:
                new_playlist.append(sid)
    else:
        new_playlist = list(existing_clean)
        for sid in selected_ids:
            if sid in imported and sid not in new_playlist:
                new_playlist.append(sid)

    force_outside = current.get("forceOutsideWindow")
    if not isinstance(force_outside, bool):
        force_outside = False

    # Never flip schedule.enabled to true. Force false only while HA loop is on.
    if dual_fire:
        loop = detect.get("playlistLoop") or {}
        entity = loop.get("entityId") or "the HA playlist loop"
        alias = loop.get("alias") or "Christmas Playlist Loop"
        warnings.append(
            _clip(
                f"Disable {entity} ({alias}) before enabling switch.hacls_schedule."
            )
        )
        enabled = False
    else:
        enabled = current_enabled

    schedule_body = normalize_schedule(
        {
            "version": 1,
            "enabled": enabled,
            "playlist": new_playlist,
            "forceOutsideWindow": force_outside,
        }
    )

    if isinstance(schedule_service, ScheduleService):
        saved_schedule = await schedule_service.async_save_schedule(schedule_body)
    else:
        from .schedule import save_schedule_sync
        from .storage_paths import schedule_path

        def _save_sched() -> dict[str, Any]:
            ensure_storage_dirs(root)
            save_schedule_sync(schedule_path(root), schedule_body)
            return schedule_body

        saved_schedule = await hass.async_add_executor_job(_save_sched)

    # Settings sync
    settings_synced = {"showWindow": False, "playlistIndexEntity": False}
    settings = await async_load_settings(hass)
    settings_changed = False

    if options["syncShowWindow"]:
        proposed_window = (detect.get("showWindow") or {}).get("proposedShowWindow")
        if isinstance(proposed_window, dict):
            existing_sw = settings.get("showWindow")
            merged_sw = copy.deepcopy(proposed_window)
            if isinstance(existing_sw, dict) and isinstance(
                existing_sw.get("guardLeadMinutes"), (int, float)
            ):
                merged_sw["guardLeadMinutes"] = int(existing_sw["guardLeadMinutes"])
            settings["showWindow"] = merged_sw
            settings_synced["showWindow"] = True
            settings_changed = True

    index_info = detect.get("playlistIndex") or {}
    if index_info.get("found") and isinstance(index_info.get("entityId"), str):
        settings["playlistIndexEntity"] = index_info["entityId"]
        settings_synced["playlistIndexEntity"] = True
        settings_changed = True

    if settings_changed:
        settings = normalize_settings(settings)
        await async_save_settings(hass, settings)
        if isinstance(schedule_service, ScheduleService):
            await schedule_service.async_reload_settings()

    np = (hass.data.get(DOMAIN) or {}).get(DATA_NOWPLAYING)
    if np is not None and hasattr(np, "async_load_mappings"):
        await np.async_load_mappings()

    if dual_fire and not any("Disable" in w for w in warnings):
        loop = detect.get("playlistLoop") or {}
        warnings.append(
            _clip(
                f"Disable {loop.get('entityId') or 'playlist loop'} "
                f"({loop.get('alias') or 'Christmas Playlist Loop'}) "
                "before enabling switch.hacls_schedule."
            )
        )

    return {
        "version": 1,
        "ok": True,
        "importedShowIds": imported,
        "updatedMappings": updated_mappings,
        "schedule": {
            "enabled": bool(saved_schedule.get("enabled")),
            "playlist": list(saved_schedule.get("playlist") or []),
            "forceOutsideWindow": bool(saved_schedule.get("forceOutsideWindow")),
        },
        "settingsSynced": settings_synced,
        "dualFireRisk": dual_fire,
        "warnings": warnings[:_MAX_WARNINGS],
        "skipped": skipped,
    }
