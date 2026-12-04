"""Config flow for HACLS.

Steps: confirm the setup, check MQTT (shows run over MQTT on the play topic),
then choose how the public now-playing page is reached (LAN only, an own domain
through a reverse proxy, or a Cloudflare Tunnel) and enter the domain. The
resulting page URL and topic are stored in the config entry as non-secret data;
a sensor exposes the URL. The full domain wizard (DNS checks, generated proxy
config) is a later addition.

The options flow (Configure in the UI) edits the same fields afterwards.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import urlsplit

import voluptuous as vol
from homeassistant.config_entries import (
    ConfigEntry,
    ConfigFlow,
    ConfigFlowResult,
    OptionsFlow,
)
from homeassistant.core import callback

from .const import (
    ACCESS_LAN,
    ACCESS_MODES,
    ACCESS_OWN_DOMAIN,
    CONF_ACCESS_MODE,
    CONF_DOMAIN,
    CONF_MQTT_TOPIC,
    CONF_PLAYER_URL,
    DEFAULT_MQTT_PLAY_TOPIC,
    DOMAIN,
)

_HOSTNAME_RE = re.compile(r"^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$")


def clean_domain(raw: str) -> str | None:
    """Return a lowercase bare hostname, or None when it is not one.

    Accepts a pasted `https://domain/`, strips scheme, path and port.
    """
    value = raw.strip()
    if not value:
        return None
    if "://" in value:
        value = value.split("://", 1)[1]
    value = value.split("/", 1)[0].split("?", 1)[0]
    if ":" in value:  # strip a port
        value = value.rsplit(":", 1)[0]
    value = value.strip().lower()
    if len(value) > 253 or not _HOSTNAME_RE.match(value):
        return None
    return value


def clean_player_url(raw: str) -> str | None:
    """Return a bare http(s) URL, or None when it is not one.

    Mirrors the Designer's own validator: no credentials, no query, no fragment.
    """
    value = raw.strip().rstrip("/")
    if not value:
        return None
    try:
        parts = urlsplit(value)
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return None
    if parts.username or parts.password or parts.query or parts.fragment:
        return None
    return value


def clean_topic(raw: str) -> str | None:
    """Return a publishable MQTT topic, or None when it is not one.

    Wildcards are subscription-only, so `+` and `#` are rejected.
    """
    value = raw.strip()
    if not value or "+" in value or "#" in value:
        return None
    return value


def page_url_for(access_mode: str, domain: str | None) -> str | None:
    """Public page URL for the proxied modes; LAN mode stores its own optional URL."""
    if domain and access_mode in (ACCESS_OWN_DOMAIN, "cloudflare_tunnel"):
        return f"https://{domain}"
    return None


class _MqttCheck:
    """Shared MQTT check for both flows (both provide `self.hass`)."""

    hass: Any  # set by the flow framework (HomeAssistant)

    def _mqtt_configured(self) -> bool:
        """True when the MQTT integration has a configured entry (a broker is set up)."""
        return bool(self.hass.config_entries.async_entries("mqtt"))

    def _mqtt_placeholders(self) -> dict[str, str]:
        if self._mqtt_configured():
            return {"mqtt_state": "MQTT is set up on this Home Assistant."}
        return {
            "mqtt_state": (
                "MQTT is not set up yet, so there is no broker for the show to publish to. "
                "Install and start the Mosquitto broker add-on from Settings > Add-ons, "
                "or configure an existing broker for the MQTT integration."
            )
        }


class HaclsConfigFlow(_MqttCheck, ConfigFlow, domain=DOMAIN):
    """Set up HACLS, record MQTT and how the public page is reached."""

    VERSION = 1

    def __init__(self) -> None:
        self._access_mode: str = ACCESS_LAN
        self._mqtt_topic: str = DEFAULT_MQTT_PLAY_TOPIC

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Confirm the setup. Only one HACLS entry is allowed."""
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()

        if user_input is not None:
            return await self.async_step_mqtt()

        return self.async_show_form(step_id="user")

    async def async_step_mqtt(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Check MQTT and record the play topic."""
        errors: dict[str, str] = {}
        if user_input is not None:
            topic = clean_topic(user_input.get(CONF_MQTT_TOPIC, ""))
            if topic is None:
                errors[CONF_MQTT_TOPIC] = "invalid_topic"
            else:
                self._mqtt_topic = topic
                return await self.async_step_access()

        return self.async_show_form(
            step_id="mqtt",
            data_schema=vol.Schema(
                {vol.Required(CONF_MQTT_TOPIC, default=DEFAULT_MQTT_PLAY_TOPIC): str}
            ),
            errors=errors,
            description_placeholders=self._mqtt_placeholders(),
        )

    async def async_step_access(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Choose how the public page is reached."""
        if user_input is not None:
            self._access_mode = user_input.get(CONF_ACCESS_MODE, ACCESS_LAN)
            if self._access_mode == ACCESS_LAN:
                return self.async_create_entry(
                    title="HACLS",
                    data={
                        CONF_ACCESS_MODE: ACCESS_LAN,
                        CONF_DOMAIN: None,
                        CONF_PLAYER_URL: None,
                        CONF_MQTT_TOPIC: self._mqtt_topic,
                    },
                )
            return await self.async_step_domain()

        return self.async_show_form(
            step_id="access",
            data_schema=vol.Schema(
                {vol.Required(CONF_ACCESS_MODE, default=ACCESS_LAN): vol.In(list(ACCESS_MODES))}
            ),
        )

    async def async_step_domain(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Enter the domain for the proxied modes."""
        errors: dict[str, str] = {}
        if user_input is not None:
            domain = clean_domain(user_input.get(CONF_DOMAIN, ""))
            if domain is None:
                errors[CONF_DOMAIN] = "invalid_domain"
            else:
                return self.async_create_entry(
                    title="HACLS",
                    data={
                        CONF_ACCESS_MODE: self._access_mode,
                        CONF_DOMAIN: domain,
                        CONF_PLAYER_URL: page_url_for(self._access_mode, domain),
                        CONF_MQTT_TOPIC: self._mqtt_topic,
                    },
                )

        return self.async_show_form(
            step_id="domain",
            data_schema=vol.Schema({vol.Required(CONF_DOMAIN): str}),
            errors=errors,
        )

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> HaclsOptionsFlow:
        """Create the options flow."""
        return HaclsOptionsFlow()


class HaclsOptionsFlow(_MqttCheck, OptionsFlow):
    """Edit the public page and MQTT settings of an existing entry."""

    def __init__(self) -> None:
        self._access_mode: str = ACCESS_LAN
        self._mqtt_topic: str = DEFAULT_MQTT_PLAY_TOPIC

    @property
    def _merged(self) -> dict[str, Any]:
        return {**(self.config_entry.data or {}), **(self.config_entry.options or {})}

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Check MQTT and record the play topic."""
        errors: dict[str, str] = {}
        if user_input is not None:
            topic = clean_topic(user_input.get(CONF_MQTT_TOPIC, ""))
            if topic is None:
                errors[CONF_MQTT_TOPIC] = "invalid_topic"
            else:
                self._mqtt_topic = topic
                return await self.async_step_access()

        default = self._merged.get(CONF_MQTT_TOPIC) or DEFAULT_MQTT_PLAY_TOPIC
        return self.async_show_form(
            step_id="mqtt",
            data_schema=vol.Schema({vol.Required(CONF_MQTT_TOPIC, default=default): str}),
            errors=errors,
            description_placeholders=self._mqtt_placeholders(),
        )

    async def async_step_access(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Choose how the public page is reached."""
        if user_input is not None:
            self._access_mode = user_input.get(CONF_ACCESS_MODE, ACCESS_LAN)
            if self._access_mode == ACCESS_LAN:
                return await self.async_step_player_url()
            return await self.async_step_domain()

        return self.async_show_form(
            step_id="access",
            data_schema=vol.Schema(
                {
                    vol.Required(
                        CONF_ACCESS_MODE,
                        default=self._merged.get(CONF_ACCESS_MODE, ACCESS_LAN),
                    ): vol.In(list(ACCESS_MODES))
                }
            ),
        )

    async def async_step_domain(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Enter the domain for the proxied modes."""
        errors: dict[str, str] = {}
        if user_input is not None:
            domain = clean_domain(user_input.get(CONF_DOMAIN, ""))
            if domain is None:
                errors[CONF_DOMAIN] = "invalid_domain"
            else:
                return self.async_create_entry(
                    title="",
                    data={
                        CONF_ACCESS_MODE: self._access_mode,
                        CONF_DOMAIN: domain,
                        CONF_PLAYER_URL: page_url_for(self._access_mode, domain),
                        CONF_MQTT_TOPIC: self._mqtt_topic,
                    },
                )

        default = self._merged.get(CONF_DOMAIN, "")
        return self.async_show_form(
            step_id="domain",
            data_schema=vol.Schema({vol.Required(CONF_DOMAIN, default=default): str}),
            errors=errors,
        )

    async def async_step_player_url(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Optional LAN address of the player page."""
        errors: dict[str, str] = {}
        if user_input is not None:
            raw = (user_input.get(CONF_PLAYER_URL) or "").strip()
            url = clean_player_url(raw) if raw else None
            if raw and url is None:
                errors[CONF_PLAYER_URL] = "invalid_url"
            else:
                return self.async_create_entry(
                    title="",
                    data={
                        CONF_ACCESS_MODE: ACCESS_LAN,
                        CONF_DOMAIN: None,
                        CONF_PLAYER_URL: url,
                        CONF_MQTT_TOPIC: self._mqtt_topic,
                    },
                )

        default = self._merged.get(CONF_PLAYER_URL, "")
        return self.async_show_form(
            step_id="player_url",
            data_schema=vol.Schema({vol.Optional(CONF_PLAYER_URL, default=default): str}),
            errors=errors,
        )
