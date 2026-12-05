"""Authenticated HTTP views for HACLS.

These exist because the Designer is a static web app: it cannot see the login Home Assistant already
has, and nothing injects a token into it. A view requires an authenticated request by default, so when
the browser inside the sidebar panel calls one of these paths it carries the user's own credentials and
the user never pastes a long-lived access token.

- `/api/hacls/health` reports that the integration is loaded.
- `/api/hacls/entities` returns the lights and switches Home Assistant knows about, with the effect
  list and live state the Designer needs. Same-origin, so there is no CORS exception to grant.
- `/api/hacls/scripts` lists scripts (entity-level data), and
  `/api/hacls/scripts/<object_id>` returns one script's stored config from scripts.yaml (read-only).
- `/api/hacls/config` returns the validated installation defaults used to generate scripts.
- `/api/hacls/nowplaying` returns live now-playing state (MQTT play topic), same camelCase shape
  as the Docker playlist player.

Nothing here opens a network listener. Reads only: writes go through the existing Designer paths.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

from aiohttp import web
from homeassistant.components.http import HomeAssistantView
from homeassistant.core import HomeAssistant

_LOGGER = logging.getLogger(__name__)

# Keep the response modest. A large installation can have thousands of states.
_MAX_ENTITIES = 5000

# Name fragments for Govee per-strip accessory switches (music auto colour, gradient, ...), which are
# settings, not fixtures. Mirrors isGoveeAccessorySwitch in the Designer.
_ACCESSORY_SWITCHES = ("music", "gradient", "diy", "scene", "effect", "segment")


def _is_accessory_switch(entity_id: str) -> bool:
    return entity_id.startswith("switch.") and any(
        word in entity_id for word in _ACCESSORY_SWITCHES
    )


def _brightness(attributes: dict[str, Any]) -> int | None:
    """Live brightness 0-255, or None for a switch or a state without one."""
    value = attributes.get("brightness")
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _rgb_color(attributes: dict[str, Any]) -> list[int] | None:
    """Live RGB from a light, or None when the entity has no color (switches, on/off-only)."""
    value = attributes.get("rgb_color")
    if not isinstance(value, (list, tuple)) or len(value) < 3:
        return None
    try:
        return [int(value[0]), int(value[1]), int(value[2])]
    except (TypeError, ValueError):
        return None


def _light_payload(state: Any) -> dict[str, Any] | None:
    entity_id = state.entity_id
    if not (entity_id.startswith("light.") or entity_id.startswith("switch.")):
        return None
    if _is_accessory_switch(entity_id):
        return None
    attributes: dict[str, Any] = state.attributes or {}
    name = attributes.get("friendly_name")
    if not isinstance(name, str) or not name:
        name = entity_id
    effect_list = attributes.get("effect_list") or []
    return {
        "entity_id": entity_id,
        "name": name,
        "type": "light" if entity_id.startswith("light.") else "switch",
        "effects": [e for e in effect_list if isinstance(e, str)],
        "state": state.state or "unknown",
        "brightness": _brightness(attributes),
        "rgb_color": _rgb_color(attributes),
        "last_changed": state.last_changed.isoformat() if state.last_changed is not None else "",
    }


def _iso(value: Any) -> str | None:
    """A string as-is, a datetime as ISO, anything else (including None) as None."""
    if isinstance(value, str):
        return value or None
    return value.isoformat() if hasattr(value, "isoformat") else None


def _script_payload(state: Any) -> dict[str, Any]:
    """Entity-level script data, the same shape the REST states view produces for script.*."""
    attributes: dict[str, Any] = state.attributes or {}
    return {
        "entity_id": state.entity_id,
        "state": state.state or "off",
        "attributes": {
            "alias": attributes.get("alias"),
            "friendly_name": attributes.get("friendly_name"),
            "last_triggered": _iso(attributes.get("last_triggered")),
            "mode": attributes.get("mode"),
        },
    }


def _read_script_config(hass: HomeAssistant, object_id: str) -> dict[str, Any] | None:
    """Read one script from the YAML file Home Assistant uses for scripts (read-only).

    This is the same file the HA config API reads, so scripts created in the UI and
    scripts written by hand are both covered. The Designer writes nothing here.
    """
    from homeassistant.util.yaml import load_yaml

    try:
        data = load_yaml(hass.config.path("scripts.yaml"))
    except OSError:
        return None
    except Exception as err:  # malformed YAML must not crash the view
        _LOGGER.warning("HACLS could not read scripts.yaml: %s", err)
        return None
    if not isinstance(data, dict):
        return None
    entry = data.get(object_id)
    if not isinstance(entry, dict):
        return None
    result: dict[str, Any] = {}
    if isinstance(entry.get("alias"), str):
        result["alias"] = entry["alias"]
    sequence = entry.get("sequence")
    result["sequence"] = sequence if isinstance(sequence, list) else []
    if isinstance(entry.get("mode"), str):
        result["mode"] = entry["mode"]
    return result


class HaclsHealthView(HomeAssistantView):
    """Report that the integration is loaded."""

    url = "/api/hacls/health"
    name = "hacls:health"

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        """Return a small health payload."""
        hass: HomeAssistant = request.app["hass"]
        from .const import DOMAIN

        return self.json(
            {
                "ok": True,
                "integration": DOMAIN,
                "entities": len(hass.states.all()),
            }
        )


class HaclsEntitiesView(HomeAssistantView):
    """List lights and switches with the capabilities the Designer needs."""

    url = "/api/hacls/entities"
    name = "hacls:entities"

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        """Return a JSON list of light and switch entities."""
        hass: HomeAssistant = request.app["hass"]
        result: list[dict[str, Any]] = []
        for state in hass.states.all():
            payload = _light_payload(state)
            if payload is not None:
                result.append(payload)
            if len(result) >= _MAX_ENTITIES:
                break
        return self.json(result)


class HaclsScriptsView(HomeAssistantView):
    """List scripts with the entity-level data the Designer needs."""

    url = "/api/hacls/scripts"
    name = "hacls:scripts"

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        """Return a JSON list of script entities."""
        hass: HomeAssistant = request.app["hass"]
        result = [
            _script_payload(state)
            for state in hass.states.all()
            if state.entity_id.startswith("script.")
        ]
        return self.json(result)


class HaclsScriptConfigView(HomeAssistantView):
    """Return one script's stored config, read from scripts.yaml."""

    url = "/api/hacls/scripts/{object_id}"
    name = "hacls:script_config"

    async def get(self, request: web.Request, object_id: str) -> web.Response:  # noqa: N802
        """Return `{alias, sequence, mode}` for the script, or 404 when it is not stored."""
        hass: HomeAssistant = request.app["hass"]
        config = await hass.async_add_executor_job(_read_script_config, hass, object_id)
        if config is None:
            raise web.HTTPNotFound(text=f"script '{object_id}' has no stored config")
        return self.json(config)


class HaclsConfigView(HomeAssistantView):
    """Return the installation defaults bundled with the integration."""

    url = "/api/hacls/config"
    name = "hacls:config"

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        """Return the bundled installation settings, or an empty object."""
        path = Path(__file__).parent / "installation.example.json"
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as err:
            _LOGGER.warning("HACLS installation defaults could not be read: %s", err)
            return self.json({})
        return self.json(data if isinstance(data, dict) else {})


class HaclsNowPlayingView(HomeAssistantView):
    """Live now-playing state from the MQTT play topic (authenticated)."""

    url = "/api/hacls/nowplaying"
    name = "hacls:nowplaying"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        """Return Docker-compatible camelCase now-playing JSON, including currentPosition."""
        hass: HomeAssistant = request.app["hass"]
        from .const import DATA_NOWPLAYING, DOMAIN
        from .nowplaying import NowPlayingService

        service = (hass.data.get(DOMAIN) or {}).get(DATA_NOWPLAYING)
        if not isinstance(service, NowPlayingService):
            raise web.HTTPServiceUnavailable(text="HACLS now-playing is not ready")
        return self.json(service.build_state(include_position=True))


def async_register_views(hass: HomeAssistant) -> None:
    """Register all HACLS views. Called once per Home Assistant run."""
    for view in (
        HaclsHealthView,
        HaclsEntitiesView,
        HaclsScriptsView,
        HaclsScriptConfigView,
        HaclsConfigView,
        HaclsNowPlayingView,
    ):
        hass.http.register_view(view)
