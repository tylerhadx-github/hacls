"""HACLS switches: schedule enable/disable."""

from __future__ import annotations

from typing import Any, Callable

from homeassistant.components.switch import SwitchEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import DATA_SCHEDULE, DOMAIN
from .schedule import ScheduleService


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Set up the schedule switch."""
    service = (hass.data.get(DOMAIN) or {}).get(DATA_SCHEDULE)
    if not isinstance(service, ScheduleService):
        return
    async_add_entities([HaclsScheduleSwitch(entry, service)])


class HaclsScheduleSwitch(SwitchEntity):
    """Toggle schedule.json enabled and start/stop the loop helper."""

    _attr_has_entity_name = True
    _attr_translation_key = "schedule"
    _attr_name = "Playlist schedule"
    _attr_icon = "mdi:calendar-clock"

    def __init__(self, entry: ConfigEntry, service: ScheduleService) -> None:
        self._service = service
        self._attr_unique_id = f"{DOMAIN}_schedule_switch"
        self._attr_device_info = {"identifiers": {(DOMAIN, entry.entry_id)}, "name": "HACLS"}
        self._enabled = bool(service.get_schedule().get("enabled"))
        self._unsub: Callable[[], None] | None = None

    async def async_added_to_hass(self) -> None:
        @callback
        def _on_change() -> None:
            self._enabled = bool(self._service.get_schedule().get("enabled"))
            self.async_write_ha_state()

        self._unsub = self._service.add_listener(_on_change)

    async def async_will_remove_from_hass(self) -> None:
        if self._unsub is not None:
            self._unsub()
            self._unsub = None

    @property
    def is_on(self) -> bool:
        return self._enabled

    async def async_turn_on(self, **kwargs: Any) -> None:
        from .schedule import ScheduleError

        try:
            await self._service.async_set_enabled(True)
        except ScheduleError:
            # Dual-fire / mode precondition — leave switch off and re-raise for HA UI.
            self._enabled = bool(self._service.get_schedule().get("enabled"))
            self.async_write_ha_state()
            raise
        self._enabled = True
        self.async_write_ha_state()

    async def async_turn_off(self, **kwargs: Any) -> None:
        await self._service.async_set_enabled(False)
        self._enabled = False
        self.async_write_ha_state()
