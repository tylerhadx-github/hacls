"""The public page URL as a sensor, so it is visible on any dashboard."""

from __future__ import annotations

from typing import Any

from homeassistant.components.sensor import SensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import (
    ACCESS_LAN,
    CONF_ACCESS_MODE,
    CONF_DOMAIN,
    CONF_PLAYER_URL,
    DOMAIN,
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Set up the public page URL sensor."""
    data = {**(entry.data or {}), **(entry.options or {})}
    async_add_entities([HaclsPublicPageUrlSensor(entry, data)])


class HaclsPublicPageUrlSensor(SensorEntity):
    """State: the public now-playing page URL, or "Not set"."""

    _attr_has_entity_name = True
    # Advisory: with `has_entity_name`, the entity id becomes `sensor.<device name>` unless
    # a translation key is set on the entity class; the class-level key below covers it.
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
        return self._url or "Not set"

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        """Access mode and domain for dashboards that want them."""
        attrs: dict[str, Any] = {"access_mode": self._access_mode}
        if self._domain:
            attrs["domain"] = self._domain
        return attrs
