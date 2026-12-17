"""HACLS number entities: playlist index owned by this integration."""

from __future__ import annotations

from typing import Any, Callable

from homeassistant.components.number import NumberEntity, NumberMode
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import DATA_SCHEDULE, DOMAIN, MAX_PLAYLIST_SONGS
from .schedule import ScheduleService


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Set up the HACLS-owned playlist index."""
    service = (hass.data.get(DOMAIN) or {}).get(DATA_SCHEDULE)
    if not isinstance(service, ScheduleService):
        return
    async_add_entities([HaclsPlaylistIndexNumber(entry, service)])


class HaclsPlaylistIndexNumber(NumberEntity):
    """Playlist index for exported HA loop YAML. Stored on the schedule service."""

    _attr_has_entity_name = True
    _attr_translation_key = "playlist_index"
    _attr_name = "Playlist index"
    _attr_icon = "mdi:playlist-play"
    _attr_native_min_value = 0
    _attr_native_step = 1
    _attr_mode = NumberMode.BOX
    _attr_native_max_value = float(max(0, MAX_PLAYLIST_SONGS - 1))

    def __init__(self, entry: ConfigEntry, service: ScheduleService) -> None:
        self._service = service
        self._attr_unique_id = f"{DOMAIN}_playlist_index"
        self._attr_device_info = {"identifiers": {(DOMAIN, entry.entry_id)}, "name": "HACLS"}
        self.entity_id = "number.hacls_playlist_index"
        self._unsub: Callable[[], None] | None = None

    async def async_added_to_hass(self) -> None:
        @callback
        def _on_change() -> None:
            self.async_write_ha_state()

        self._unsub = self._service.add_listener(_on_change)

    async def async_will_remove_from_hass(self) -> None:
        if self._unsub is not None:
            self._unsub()
            self._unsub = None

    @property
    def native_value(self) -> float:
        return float(self._service.playlist_index())

    async def async_set_native_value(self, value: float) -> None:
        self._service.set_playlist_index(int(value))
        self.async_write_ha_state()
