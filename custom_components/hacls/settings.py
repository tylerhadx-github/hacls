"""Load, validate, and merge HACLS installation settings."""

from __future__ import annotations

import copy
import json
import logging
from pathlib import Path
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant

from .const import (
    ACCESS_TUNNEL,
    AUDIO_SERVING_MODES,
    AUDIO_SERVING_OFF,
    AUDIO_SERVING_PUBLIC_OK,
    CONF_ACCESS_MODE,
    CONF_DOMAIN,
    CONF_MQTT_TOPIC,
    CONF_PLAYER_URL,
    DEFAULT_AUDIO_SERVING,
    DEFAULT_GAP_SECONDS,
    DEFAULT_GUARD_LEAD_MINUTES,
    DEFAULT_HOUSE_PACK_ID,
    DEFAULT_LIGHT_STARTUP_OFFSET,
    DEFAULT_MQTT_PLAY_TOPIC,
    DEFAULT_SCHEDULE_END,
)
from .public_access import new_visitor_token as new_token
from .public_access import visitor_page_url
from .storage_paths import ensure_storage_dirs, hacls_root, settings_path

_LOGGER = logging.getLogger(__name__)

_ENTRY_OPTION_KEYS = (CONF_ACCESS_MODE, CONF_DOMAIN, CONF_PLAYER_URL, CONF_MQTT_TOPIC)


def default_settings() -> dict[str, Any]:
    """Return version-1 settings defaults (settings.json shape)."""
    return {
        "version": 1,
        "setupComplete": False,
        "housePackId": DEFAULT_HOUSE_PACK_ID,
        "audioServing": DEFAULT_AUDIO_SERVING,
        "showWindow": {
            "start": {"mode": "sunset", "offsetMinutes": 0},
            "end": DEFAULT_SCHEDULE_END,
            "guardLeadMinutes": DEFAULT_GUARD_LEAD_MINUTES,
        },
        "timeZone": "ha",
        "gapSeconds": DEFAULT_GAP_SECONDS,
        "lightStartupOffsetSeconds": DEFAULT_LIGHT_STARTUP_OFFSET,
        "scriptPrefix": "light_show_",
        "playlistLoopAlias": "Christmas Playlist Loop",
        "playlistLoop": {"id": "", "alias": "Christmas Playlist Loop"},
        "playlistIndexEntity": "number.hacls_playlist_index",
        "visitorPageEnabled": False,
        "visitorToken": "",
    }


def _bundled_example_path() -> Path:
    return Path(__file__).parent / "installation.example.json"


def _merge_defaults_from_example(base: dict[str, Any]) -> dict[str, Any]:
    """Overlay known fields from the bundled example when present."""
    path = _bundled_example_path()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return base
    if not isinstance(raw, dict):
        return base
    out = copy.deepcopy(base)
    show_window = raw.get("showWindow")
    if isinstance(show_window, dict):
        out["showWindow"] = copy.deepcopy(show_window)
    if isinstance(raw.get("gapSeconds"), (int, float)):
        out["gapSeconds"] = float(raw["gapSeconds"])
    if isinstance(raw.get("scriptPrefix"), str) and raw["scriptPrefix"]:
        out["scriptPrefix"] = raw["scriptPrefix"]
    playlist = raw.get("playlistLoop")
    if isinstance(playlist, dict):
        if isinstance(playlist.get("alias"), str) and playlist["alias"].strip():
            out["playlistLoopAlias"] = playlist["alias"].strip()
            out["playlistLoop"] = {
                "id": playlist["id"].strip()
                if isinstance(playlist.get("id"), str) and playlist["id"].strip()
                else "",
                "alias": playlist["alias"].strip(),
            }
    if isinstance(raw.get("playlistIndexEntity"), str) and raw["playlistIndexEntity"].strip():
        out["playlistIndexEntity"] = raw["playlistIndexEntity"].strip()
    return out


def load_settings_sync(path: Path) -> dict[str, Any]:
    """Load settings.json or return defaults (never raises for missing file)."""
    defaults = _merge_defaults_from_example(default_settings())
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return defaults
    except (OSError, ValueError) as err:
        _LOGGER.warning("HACLS could not read settings: %s", err)
        return defaults
    if not isinstance(raw, dict):
        _LOGGER.warning("HACLS settings.json must be an object")
        return defaults
    return normalize_settings(raw, defaults=defaults)


def save_settings_sync(path: Path, data: dict[str, Any]) -> None:
    """Write settings.json atomically-ish (write then replace)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def normalize_settings(
    raw: dict[str, Any], *, defaults: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Coerce a partial settings object into a full validated shape."""
    base = copy.deepcopy(defaults or default_settings())
    out = copy.deepcopy(base)

    if isinstance(raw.get("version"), int) and raw["version"] >= 1:
        out["version"] = 1
    if isinstance(raw.get("setupComplete"), bool):
        out["setupComplete"] = raw["setupComplete"]
    if isinstance(raw.get("housePackId"), str) and raw["housePackId"].strip():
        out["housePackId"] = raw["housePackId"].strip()
    audio = raw.get("audioServing")
    if audio in AUDIO_SERVING_MODES:
        out["audioServing"] = audio
    if isinstance(raw.get("timeZone"), str) and raw["timeZone"].strip():
        out["timeZone"] = raw["timeZone"].strip()
    if isinstance(raw.get("gapSeconds"), (int, float)) and 0 <= float(raw["gapSeconds"]) <= 600:
        out["gapSeconds"] = float(raw["gapSeconds"])
    if (
        isinstance(raw.get("lightStartupOffsetSeconds"), (int, float))
        and 0 <= float(raw["lightStartupOffsetSeconds"]) <= 60
    ):
        out["lightStartupOffsetSeconds"] = float(raw["lightStartupOffsetSeconds"])
    if isinstance(raw.get("scriptPrefix"), str):
        out["scriptPrefix"] = raw["scriptPrefix"]
    if isinstance(raw.get("playlistLoopAlias"), str):
        out["playlistLoopAlias"] = raw["playlistLoopAlias"]
    # Playlist index entity used by exported HA loop YAML.
    if isinstance(raw.get("playlistIndexEntity"), str) and raw["playlistIndexEntity"].strip():
        out["playlistIndexEntity"] = raw["playlistIndexEntity"].strip()
    if isinstance(raw.get("visitorPageEnabled"), bool):
        out["visitorPageEnabled"] = raw["visitorPageEnabled"]
    token = raw.get("visitorToken")
    if isinstance(token, str):
        out["visitorToken"] = token.strip()
    # Additive playlistLoop { id, alias } — keeps playlistLoopAlias in sync.
    playlist_loop = raw.get("playlistLoop")
    if isinstance(playlist_loop, dict):
        loop_id = ""
        loop_alias = out.get("playlistLoopAlias") or "Christmas Playlist Loop"
        if isinstance(playlist_loop.get("id"), str) and playlist_loop["id"].strip():
            loop_id = playlist_loop["id"].strip()
        if isinstance(playlist_loop.get("alias"), str) and playlist_loop["alias"].strip():
            loop_alias = playlist_loop["alias"].strip()
            out["playlistLoopAlias"] = loop_alias
        out["playlistLoop"] = {"id": loop_id, "alias": loop_alias}
    elif isinstance(out.get("playlistLoopAlias"), str):
        existing = out.get("playlistLoop")
        existing_id = ""
        if isinstance(existing, dict) and isinstance(existing.get("id"), str):
            existing_id = existing["id"]
        out["playlistLoop"] = {"id": existing_id, "alias": out["playlistLoopAlias"]}

    show_window = raw.get("showWindow")
    if isinstance(show_window, dict):
        out["showWindow"] = _normalize_show_window(show_window, out["showWindow"])

    return out


def _normalize_show_window(raw: dict[str, Any], fallback: dict[str, Any]) -> dict[str, Any]:
    out = copy.deepcopy(fallback)
    start = raw.get("start")
    if isinstance(start, dict):
        mode = start.get("mode")
        if mode in ("sunset", "clock"):
            out["start"]["mode"] = mode
        if isinstance(start.get("offsetMinutes"), (int, float)):
            out["start"]["offsetMinutes"] = int(start["offsetMinutes"])
        if isinstance(start.get("time"), str) and start["time"].strip():
            out["start"]["time"] = start["time"].strip()
    end = raw.get("end")
    if isinstance(end, str) and _valid_hhmmss(end.strip()):
        out["end"] = end.strip()
    if isinstance(raw.get("guardLeadMinutes"), (int, float)):
        out["guardLeadMinutes"] = max(0, int(raw["guardLeadMinutes"]))
    return out


def _valid_hhmmss(value: str) -> bool:
    parts = value.split(":")
    if len(parts) not in (2, 3):
        return False
    try:
        hour = int(parts[0])
        minute = int(parts[1])
        second = int(parts[2]) if len(parts) == 3 else 0
    except ValueError:
        return False
    return 0 <= hour <= 23 and 0 <= minute <= 59 and 0 <= second <= 59


class SettingsError(ValueError):
    """Validation error for settings PUT."""


def validate_and_build_settings(
    raw: dict[str, Any],
    *,
    access_mode: str,
    existing: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Validate a PUT body into settings.json fields. Raises SettingsError."""
    if not isinstance(raw, dict):
        raise SettingsError("Settings body must be a JSON object")

    current = copy.deepcopy(existing or default_settings())
    # Allow partial updates: merge raw over current, then normalize.
    merged_input = {**current, **{k: v for k, v in raw.items() if k not in _ENTRY_OPTION_KEYS}}
    # Nested showWindow merge
    if isinstance(raw.get("showWindow"), dict) and isinstance(current.get("showWindow"), dict):
        sw = copy.deepcopy(current["showWindow"])
        for key, value in raw["showWindow"].items():
            if key == "start" and isinstance(value, dict) and isinstance(sw.get("start"), dict):
                sw["start"] = {**sw["start"], **value}
            else:
                sw[key] = value
        merged_input["showWindow"] = sw

    settings = normalize_settings(merged_input, defaults=default_settings())
    # Clients may toggle the visitor page, but they must not choose the token.
    existing_token = ""
    if isinstance(existing, dict) and isinstance(existing.get("visitorToken"), str):
        existing_token = existing["visitorToken"].strip()
    if settings.get("visitorPageEnabled") is True:
        settings["visitorToken"] = existing_token or new_token()
    else:
        settings["visitorToken"] = existing_token

    audio = settings.get("audioServing")
    if audio not in AUDIO_SERVING_MODES:
        raise SettingsError(
            f"audioServing must be one of: {', '.join(AUDIO_SERVING_MODES)}"
        )
    if access_mode == ACCESS_TUNNEL and audio != AUDIO_SERVING_OFF:
        raise SettingsError(
            "When access_mode is cloudflare_tunnel, audioServing must be off "
            "(free-plan hosting terms; LAN client checks are unreliable behind the tunnel)."
        )

    end = settings.get("showWindow", {}).get("end")
    if not isinstance(end, str) or not _valid_hhmmss(end):
        raise SettingsError("showWindow.end must be HH:MM or HH:MM:SS")

    start = settings.get("showWindow", {}).get("start")
    if not isinstance(start, dict) or start.get("mode") not in ("sunset", "clock"):
        raise SettingsError("showWindow.start.mode must be sunset or clock")
    if start.get("mode") == "clock":
        clock_time = start.get("time")
        if not isinstance(clock_time, str) or not _valid_hhmmss(clock_time):
            # Accept missing time by defaulting to 17:00
            start["time"] = start.get("time") if isinstance(clock_time, str) else "17:00:00"
            if not _valid_hhmmss(str(start["time"])):
                raise SettingsError("showWindow.start.time must be HH:MM or HH:MM:SS for clock mode")

    return settings


def entry_options_from_body(
    raw: dict[str, Any], *, current: dict[str, Any]
) -> dict[str, Any] | None:
    """Extract entry option updates from a config PUT body, or None if unchanged keys absent."""
    if not any(k in raw for k in _ENTRY_OPTION_KEYS):
        return None
    out = {
        CONF_ACCESS_MODE: current.get(CONF_ACCESS_MODE),
        CONF_DOMAIN: current.get(CONF_DOMAIN),
        CONF_PLAYER_URL: current.get(CONF_PLAYER_URL),
        CONF_MQTT_TOPIC: current.get(CONF_MQTT_TOPIC) or DEFAULT_MQTT_PLAY_TOPIC,
    }
    if CONF_ACCESS_MODE in raw and isinstance(raw[CONF_ACCESS_MODE], str):
        out[CONF_ACCESS_MODE] = raw[CONF_ACCESS_MODE]
    if CONF_DOMAIN in raw:
        out[CONF_DOMAIN] = raw[CONF_DOMAIN]
    if CONF_PLAYER_URL in raw:
        out[CONF_PLAYER_URL] = raw[CONF_PLAYER_URL]
    if CONF_MQTT_TOPIC in raw and isinstance(raw[CONF_MQTT_TOPIC], str):
        out[CONF_MQTT_TOPIC] = raw[CONF_MQTT_TOPIC]
    return out


def merged_config(
    settings: dict[str, Any], entry: ConfigEntry | None
) -> dict[str, Any]:
    """Return the live config object for GET /api/hacls/config."""
    data = copy.deepcopy(settings)
    if entry is not None:
        merged = {**(entry.data or {}), **(entry.options or {})}
        data[CONF_ACCESS_MODE] = merged.get(CONF_ACCESS_MODE)
        data[CONF_DOMAIN] = merged.get(CONF_DOMAIN)
        data[CONF_PLAYER_URL] = merged.get(CONF_PLAYER_URL)
        data[CONF_MQTT_TOPIC] = merged.get(CONF_MQTT_TOPIC) or DEFAULT_MQTT_PLAY_TOPIC
        token = data.get("visitorToken") if isinstance(data.get("visitorToken"), str) else ""
        if data.get("visitorPageEnabled") is True and token:
            base = merged.get(CONF_PLAYER_URL) if isinstance(merged.get(CONF_PLAYER_URL), str) else None
            data["visitorPageUrl"] = visitor_page_url(token, base=base)
        else:
            data["visitorPageUrl"] = None
        data["paths"] = {
            "settings": f"config/hacls/settings.json",
            "schedule": f"config/hacls/schedule.json",
            "library": f"config/hacls/library/",
            "mappings": f"config/hacls/song-mappings.json",
        }
    return data


async def async_load_settings(hass: HomeAssistant) -> dict[str, Any]:
    """Ensure dirs exist and load settings."""
    root = hacls_root(hass)
    path = settings_path(root)

    def _load() -> dict[str, Any]:
        ensure_storage_dirs(root)
        return load_settings_sync(path)

    data = await hass.async_add_executor_job(_load)
    hass.data.setdefault("hacls", {})["settings"] = data
    return data


async def async_save_settings(hass: HomeAssistant, data: dict[str, Any]) -> None:
    """Persist settings.json."""
    root = hacls_root(hass)
    path = settings_path(root)

    def _save() -> None:
        ensure_storage_dirs(root)
        save_settings_sync(path, data)

    await hass.async_add_executor_job(_save)
    hass.data.setdefault("hacls", {})["settings"] = data


def coerce_audio_for_access(audio_serving: str, access_mode: str) -> str:
    """Force audioServing off under Cloudflare Tunnel (terms + unreliable client IP)."""
    if access_mode == ACCESS_TUNNEL:
        return AUDIO_SERVING_OFF
    return audio_serving if audio_serving in AUDIO_SERVING_MODES else AUDIO_SERVING_OFF
