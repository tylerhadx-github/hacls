"""HACLS: a light show designer for Home Assistant.

Serves the packaged Designer web app as an admin-only sidebar panel, and three authenticated
HTTP views under `/api/hacls/` so the Designer can reach Home Assistant with the user's own
login instead of a pasted long-lived access token. See `http.py` for what they expose.

It adds no entities, services, or network listeners of its own.
"""

from __future__ import annotations

import logging
from pathlib import Path

from homeassistant.components import frontend
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant

from homeassistant.const import Platform

from .const import DOMAIN, PANEL_ICON, PANEL_TITLE, PANEL_URL_PATH, STATIC_URL_PATH
from .http import async_register_views

PLATFORMS: list[Platform] = [Platform.SENSOR]

_LOGGER = logging.getLogger(__name__)

_WWW_DIR = Path(__file__).parent / "www" / "designer"
_STATIC_REGISTERED = f"{DOMAIN}_static_registered"


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Register the static Designer files and the sidebar panel."""
    index_file = _WWW_DIR / "index.html"
    if not await hass.async_add_executor_job(index_file.is_file):
        _LOGGER.error(
            "The Designer build is missing at %s. Reinstall HACLS from a release, "
            "or build it with scripts/build-designer",
            _WWW_DIR,
        )
        return False

    domain_data = hass.data.setdefault(DOMAIN, {})
    if not domain_data.get(_STATIC_REGISTERED):
        # Static paths and view routes cannot be unregistered, so register once per Home Assistant run.
        await hass.http.async_register_static_paths(
            [StaticPathConfig(STATIC_URL_PATH, str(_WWW_DIR), cache_headers=False)]
        )
        await hass.async_add_executor_job(async_register_views, hass)
        domain_data[_STATIC_REGISTERED] = True

    frontend.async_register_built_in_panel(
        hass,
        component_name="iframe",
        sidebar_title=PANEL_TITLE,
        sidebar_icon=PANEL_ICON,
        frontend_url_path=PANEL_URL_PATH,
        config={"url": f"{STATIC_URL_PATH}/index.html"},
        require_admin=True,
    )
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload the sensor platform and remove the sidebar panel."""
    try:
        unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    except ValueError:
        unloaded = True
    frontend.async_remove_panel(hass, PANEL_URL_PATH)
    return unloaded
