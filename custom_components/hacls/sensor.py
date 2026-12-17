"""HACLS sensors: public page URL, now-playing title, and schedule status."""

from __future__ import annotations

from typing import Any, Callable

from homeassistant.components.sensor import SensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import (
    ACCESS_LAN,
    CONF_ACCESS_MODE,
    CONF_DOMAIN,
    CONF_PLAYER_URL,
    DATA_NOWPLAYING,
    DATA_SCHEDULE,
    DOMAIN,
    IDLE_SONG_TITLE,
    SCHEDULE_STATE_IDLE,
)
from .nowplaying import NowPlayingService
from .schedule import ScheduleService


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Set up the public page URL, now-playing, and schedule sensors."""
    data = {**(entry.data or {}), **(entry.options or {})}
    service = (hass.data.get(DOMAIN) or {}).get(DATA_NOWPLAYING)
    schedule = (hass.data.get(DOMAIN) or {}).get(DATA_SCHEDULE)
    entities: list[SensorEntity] = [HaclsPublicPageUrlSensor(entry, data)]
    if isinstance(service, NowPlayingService):
        entities.append(HaclsNowPlayingSensor(entry, service))
    if isinstance(schedule, ScheduleService):
        entities.append(HaclsScheduleSensor(entry, schedule))
    async_add_entities(entities)


class HaclsPublicPageUrlSensor(SensorEntity):
    """State: the public now-playing page URL, or "Not set"."""

    _attr_has_entity_name = True
    _attr_translation_key = "public_page_url"
    _attr_name = "Public page URL"
    _attr_icon = "mdi:web"

    def __init__(self, entry: ConfigEntry, data: dict[str, Any]) -> None:
        self._attr_unique_id = f"{DOMAIN}_public_page_url"
        self._attr_device_info = {"identifiers": {(DOMAIN, entry.entry_id)}, "name": "HACLS"}
        self._access_mode: str = data.get(CONF_ACCESS_MODE, ACCESS_LAN) or ACCESS_LAN
        self._domain: str | None = data.get(CONF_DOMAIN)
        self._url: str | None = data.get(CONF_PLAYER_URL)

    @property
    def native_value(self) -> str:
        """The URL, or "Not set" when there is none."""
        from .const import DOMAIN
        from .public_access import visitor_page_enabled, visitor_page_url

        settings = (self.hass.data.get(DOMAIN) or {}).get("settings")
        if not isinstance(settings, dict):
            settings = {}
        if visitor_page_enabled(settings):
            token = str(settings.get("visitorToken") or "")
            return visitor_page_url(token, base=self._url)
        return "Not set"

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        """Access mode and domain for dashboards that want them."""
        attrs: dict[str, Any] = {"access_mode": self._access_mode}
        if self._domain:
            attrs["domain"] = self._domain
        return attrs


class HaclsNowPlayingSensor(SensorEntity):
    """State: song title. Attributes are event-driven only (no ticking position)."""

    _attr_has_entity_name = True
    _attr_translation_key = "now_playing"
    _attr_name = "Now playing"
    _attr_icon = "mdi:music-note"

    def __init__(self, entry: ConfigEntry, service: NowPlayingService) -> None:
        self._service = service
        self._attr_unique_id = f"{DOMAIN}_now_playing"
        self._attr_device_info = {"identifiers": {(DOMAIN, entry.entry_id)}, "name": "HACLS"}
        self._snapshot = service.sensor_snapshot()
        self._unsub: Callable[[], None] | None = None

    async def async_added_to_hass(self) -> None:
        """Listen for play/end updates from the shared now-playing service."""

        @callback
        def _on_change() -> None:
            self._snapshot = self._service.sensor_snapshot()
            self.async_write_ha_state()

        self._unsub = self._service.add_listener(_on_change)

    async def async_will_remove_from_hass(self) -> None:
        if self._unsub is not None:
            self._unsub()
            self._unsub = None

    @property
    def native_value(self) -> str:
        title = self._snapshot.get("title")
        return title if isinstance(title, str) and title else IDLE_SONG_TITLE

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        """Stable attributes only — never current_position (recorder thrash)."""
        return {
            "payload": self._snapshot.get("payload"),
            "is_playing": self._snapshot.get("is_playing"),
            "duration": self._snapshot.get("duration"),
            "song_filename": self._snapshot.get("song_filename"),
            "start_time": self._snapshot.get("start_time"),
            "effective_start_time_utc": self._snapshot.get("effective_start_time_utc"),
            "light_startup_offset_seconds": self._snapshot.get("light_startup_offset_seconds"),
        }


class HaclsScheduleSensor(SensorEntity):
    """State: idle | waiting | playing | stopped. No ticking clock attributes."""

    _attr_has_entity_name = True
    _attr_translation_key = "schedule"
    _attr_name = "Schedule"
    _attr_icon = "mdi:playlist-play"

    def __init__(self, entry: ConfigEntry, service: ScheduleService) -> None:
        self._service = service
        self._attr_unique_id = f"{DOMAIN}_schedule_sensor"
        self._attr_device_info = {"identifiers": {(DOMAIN, entry.entry_id)}, "name": "HACLS"}
        self._state = SCHEDULE_STATE_IDLE
        self._attrs: dict[str, Any] = {}
        self._refresh()
        self._unsub: Callable[[], None] | None = None

    def _refresh(self) -> None:
        snap = self._service.snapshot()
        self._state = snap.state
        self._attrs = self._service.sensor_attributes()

    async def async_added_to_hass(self) -> None:
        @callback
        def _on_change() -> None:
            self._refresh()
            self.async_write_ha_state()

        self._unsub = self._service.add_listener(_on_change)

    async def async_will_remove_from_hass(self) -> None:
        if self._unsub is not None:
            self._unsub()
            self._unsub = None

    @property
    def native_value(self) -> str:
        return self._state

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return dict(self._attrs)
