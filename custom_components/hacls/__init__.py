"""HACLS: a light show designer for Home Assistant.

Serves the packaged Designer web app as an admin-only sidebar panel, authenticated
HTTP views under `/api/hacls/`, a public visitor static path, and an in-integration
now-playing listener plus schedule publisher on the configured MQTT play topic.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from homeassistant.components import frontend, mqtt
from homeassistant.components.http import StaticPathConfig
from homeassistant.components.mqtt.models import ReceiveMessage
from homeassistant.config_entries import ConfigEntry, ConfigEntryNotReady
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant, callback

from .const import (
    CONF_MQTT_TOPIC,
    DATA_MQTT_UNSUB,
    DATA_NOWPLAYING,
    DATA_SCHEDULE,
    DEFAULT_LIGHT_STARTUP_OFFSET,
    DEFAULT_MQTT_PLAY_TOPIC,
    DOMAIN,
    PANEL_ICON,
    PANEL_TITLE,
    PANEL_URL_PATH,
    STATIC_PUBLIC_URL_PATH,
    STATIC_URL_PATH,
)
from .http import async_register_views
from .nowplaying import NowPlayingService
from .schedule import ScheduleService
from .settings import async_load_settings
from .storage_paths import ensure_storage_dirs, hacls_root

PLATFORMS: list[Platform] = [Platform.SENSOR, Platform.SWITCH]

_LOGGER = logging.getLogger(__name__)

_WWW_DIR = Path(__file__).parent / "www" / "designer"
_PUBLIC_WWW_DIR = Path(__file__).parent / "www" / "public"
_STATIC_REGISTERED = f"{DOMAIN}_static_registered"


def _entry_topic(entry: ConfigEntry) -> str:
    data = {**(entry.data or {}), **(entry.options or {})}
    topic = data.get(CONF_MQTT_TOPIC) or DEFAULT_MQTT_PLAY_TOPIC
    return topic if isinstance(topic, str) and topic.strip() else DEFAULT_MQTT_PLAY_TOPIC


async def _async_subscribe_play_topic(
    hass: HomeAssistant, entry: ConfigEntry, service: NowPlayingService
) -> None:
    """(Re)subscribe to the configured play topic; unsubscribe any previous handler."""
    domain_data: dict[str, Any] = hass.data.setdefault(DOMAIN, {})
    previous = domain_data.pop(DATA_MQTT_UNSUB, None)
    if callable(previous):
        previous()

    topic = _entry_topic(entry)

    @callback
    def _on_message(msg: ReceiveMessage) -> None:
        from .const import MAX_MQTT_PAYLOAD_CHARS

        raw = msg.payload
        payload = raw.strip() if isinstance(raw, str) else ""
        if len(payload) > MAX_MQTT_PAYLOAD_CHARS:
            payload = payload[:MAX_MQTT_PAYLOAD_CHARS]
        service.handle_mqtt_payload(payload)

    unsub = await mqtt.async_subscribe(hass, topic, _on_message, qos=0, encoding="utf-8")
    domain_data[DATA_MQTT_UNSUB] = unsub
    _LOGGER.info("HACLS listening for play messages on MQTT topic %s", topic)


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Register static files, panel, now-playing, schedule, and MQTT subscription."""
    index_file = _WWW_DIR / "index.html"
    if not await hass.async_add_executor_job(index_file.is_file):
        _LOGGER.error(
            "The Designer build is missing at %s. Reinstall HACLS from a release, "
            "or build it with scripts/build-designer",
            _WWW_DIR,
        )
        return False

    if not await mqtt.async_wait_for_mqtt_client(hass):
        raise ConfigEntryNotReady("MQTT is not available yet")

    # Ensure config/hacls/ storage tree exists.
    root = hacls_root(hass)
    await hass.async_add_executor_job(ensure_storage_dirs, root)

    # Ensure public static directory exists (frontend may fill it later).
    def _ensure_public() -> None:
        _PUBLIC_WWW_DIR.mkdir(parents=True, exist_ok=True)

    await hass.async_add_executor_job(_ensure_public)

    domain_data = hass.data.setdefault(DOMAIN, {})
    if not domain_data.get(_STATIC_REGISTERED):
        # Static paths and view routes cannot be unregistered, so register once per HA run.
        static_paths = [
            StaticPathConfig(STATIC_URL_PATH, str(_WWW_DIR), cache_headers=False),
            StaticPathConfig(STATIC_PUBLIC_URL_PATH, str(_PUBLIC_WWW_DIR), cache_headers=False),
        ]
        await hass.http.async_register_static_paths(static_paths)
        await hass.async_add_executor_job(async_register_views, hass)
        domain_data[_STATIC_REGISTERED] = True

    settings = await async_load_settings(hass)
    offset = settings.get("lightStartupOffsetSeconds")
    light_offset = (
        float(offset) if isinstance(offset, (int, float)) else DEFAULT_LIGHT_STARTUP_OFFSET
    )
    service = NowPlayingService(hass, light_startup_offset=light_offset)
    await service.async_load_mappings()
    domain_data[DATA_NOWPLAYING] = service
    await _async_subscribe_play_topic(hass, entry, service)

    schedule = ScheduleService(hass, entry)
    await schedule.async_load()
    domain_data[DATA_SCHEDULE] = schedule

    entry.async_on_unload(entry.add_update_listener(_async_options_updated))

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


async def _async_options_updated(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Re-subscribe when the play topic (or other options) change."""
    domain_data = hass.data.get(DOMAIN) or {}
    service = domain_data.get(DATA_NOWPLAYING)
    if isinstance(service, NowPlayingService):
        await _async_subscribe_play_topic(hass, entry, service)
    schedule = domain_data.get(DATA_SCHEDULE)
    if isinstance(schedule, ScheduleService):
        schedule.entry = entry
        await schedule.async_reload_settings()


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload platforms first; only then drop MQTT subscription and services."""
    try:
        unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    except ValueError:
        unloaded = True
    if not unloaded:
        return False

    domain_data = hass.data.get(DOMAIN) or {}
    unsub = domain_data.pop(DATA_MQTT_UNSUB, None)
    if callable(unsub):
        unsub()
    service = domain_data.pop(DATA_NOWPLAYING, None)
    if isinstance(service, NowPlayingService):
        await service.async_stop()
    schedule = domain_data.pop(DATA_SCHEDULE, None)
    if isinstance(schedule, ScheduleService):
        await schedule.async_stop_service()

    frontend.async_remove_panel(hass, PANEL_URL_PATH)
    return True
