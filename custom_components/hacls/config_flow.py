"""Config flow for HACLS.

Steps: confirm → MQTT topic → access mode → domain/player URL → house pack →
schedule defaults → audioServing. Defaults are written into config/hacls/settings.json.
"""

from __future__ import annotations

import copy
import logging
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
    ACCESS_TUNNEL,
    AUDIO_SERVING_LAN_ONLY,
    AUDIO_SERVING_MODES,
    AUDIO_SERVING_OFF,
    CONF_ACCESS_MODE,
    CONF_AUDIO_SERVING,
    CONF_DOMAIN,
    CONF_HOUSE_PACK_ID,
    CONF_MQTT_TOPIC,
    CONF_PLAYER_URL,
    CONF_SCHEDULE_ENABLED,
    CONF_SCHEDULE_END,
    DEFAULT_AUDIO_SERVING,
    DEFAULT_HOUSE_PACK_ID,
    DEFAULT_MQTT_PLAY_TOPIC,
    DEFAULT_SCHEDULE_END,
    DOMAIN,
)
from .packs import async_list_packs
from .settings import (
    async_load_settings,
    async_save_settings,
    coerce_audio_for_access,
    default_settings,
)

_LOGGER = logging.getLogger(__name__)
from .storage_paths import ensure_storage_dirs, hacls_root, schedule_path
from .schedule import default_schedule, save_schedule_sync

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
    if domain and access_mode in (ACCESS_OWN_DOMAIN, ACCESS_TUNNEL):
        return f"https://{domain}"
    return None


def _valid_hhmmss(value: str) -> bool:
    parts = value.strip().split(":")
    if len(parts) not in (2, 3):
        return False
    try:
        hour = int(parts[0])
        minute = int(parts[1])
        second = int(parts[2]) if len(parts) == 3 else 0
    except ValueError:
        return False
    return 0 <= hour <= 23 and 0 <= minute <= 59 and 0 <= second <= 59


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
        self._domain: str | None = None
        self._player_url: str | None = None
        self._house_pack_id: str = DEFAULT_HOUSE_PACK_ID
        self._schedule_enabled: bool = False
        self._schedule_end: str = DEFAULT_SCHEDULE_END
        self._audio_serving: str = DEFAULT_AUDIO_SERVING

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
                return await self.async_step_house_pack()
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
                self._domain = domain
                self._player_url = page_url_for(self._access_mode, domain)
                return await self.async_step_house_pack()

        return self.async_show_form(
            step_id="domain",
            data_schema=vol.Schema({vol.Required(CONF_DOMAIN): str}),
            errors=errors,
        )

    async def async_step_house_pack(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Pick a bundled house pack (fallback id when packs are not installed yet)."""
        packs = await async_list_packs(self.hass)
        pack_ids = [p["id"] for p in packs if isinstance(p.get("id"), str)]
        if DEFAULT_HOUSE_PACK_ID not in pack_ids:
            pack_ids.insert(0, DEFAULT_HOUSE_PACK_ID)
        choices = pack_ids or [DEFAULT_HOUSE_PACK_ID]

        if user_input is not None:
            pack_id = user_input.get(CONF_HOUSE_PACK_ID, DEFAULT_HOUSE_PACK_ID)
            if pack_id not in choices:
                pack_id = DEFAULT_HOUSE_PACK_ID
            self._house_pack_id = pack_id
            return await self.async_step_schedule_defaults()

        return self.async_show_form(
            step_id="house_pack",
            data_schema=vol.Schema(
                {
                    vol.Required(
                        CONF_HOUSE_PACK_ID, default=DEFAULT_HOUSE_PACK_ID
                    ): vol.In(choices)
                }
            ),
        )

    async def async_step_schedule_defaults(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Schedule enable flag and nightly end time (default disabled)."""
        errors: dict[str, str] = {}
        if user_input is not None:
            end = (user_input.get(CONF_SCHEDULE_END) or DEFAULT_SCHEDULE_END).strip()
            if not _valid_hhmmss(end):
                errors[CONF_SCHEDULE_END] = "invalid_time"
            else:
                if len(end.split(":")) == 2:
                    end = f"{end}:00"
                self._schedule_end = end
                self._schedule_enabled = bool(user_input.get(CONF_SCHEDULE_ENABLED, False))
                return await self.async_step_audio_serving()

        return self.async_show_form(
            step_id="schedule_defaults",
            data_schema=vol.Schema(
                {
                    vol.Required(CONF_SCHEDULE_ENABLED, default=False): bool,
                    vol.Required(CONF_SCHEDULE_END, default=DEFAULT_SCHEDULE_END): str,
                }
            ),
            errors=errors,
        )

    async def async_step_audio_serving(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Audio serving policy (tunnel forces off)."""
        errors: dict[str, str] = {}
        allowed = list(AUDIO_SERVING_MODES)
        if self._access_mode == ACCESS_TUNNEL:
            allowed = [AUDIO_SERVING_OFF]

        if user_input is not None:
            mode = user_input.get(CONF_AUDIO_SERVING, DEFAULT_AUDIO_SERVING)
            if mode not in allowed:
                errors[CONF_AUDIO_SERVING] = "invalid_audio_serving"
            else:
                self._audio_serving = coerce_audio_for_access(mode, self._access_mode)
                return await self._async_finish()

        return self.async_show_form(
            step_id="audio_serving",
            data_schema=vol.Schema(
                {
                    vol.Required(
                        CONF_AUDIO_SERVING, default=DEFAULT_AUDIO_SERVING
                    ): vol.In(allowed)
                }
            ),
            errors=errors,
        )

    async def _async_finish(self) -> ConfigFlowResult:
        """Write settings/schedule defaults and create the config entry."""
        settings = default_settings()
        settings["housePackId"] = self._house_pack_id
        settings["audioServing"] = self._audio_serving
        settings["setupComplete"] = False
        show_window = copy.deepcopy(settings["showWindow"])
        show_window["end"] = self._schedule_end
        settings["showWindow"] = show_window

        await async_save_settings(self.hass, settings)

        schedule = default_schedule()
        schedule["enabled"] = self._schedule_enabled
        root = hacls_root(self.hass)

        def _write_schedule() -> None:
            ensure_storage_dirs(root)
            save_schedule_sync(schedule_path(root), schedule)

        await self.hass.async_add_executor_job(_write_schedule)

        return self.async_create_entry(
            title="HACLS",
            data={
                CONF_ACCESS_MODE: self._access_mode,
                CONF_DOMAIN: self._domain,
                CONF_PLAYER_URL: self._player_url,
                CONF_MQTT_TOPIC: self._mqtt_topic,
            },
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

    async def _async_create_options(self, data: dict[str, Any]) -> ConfigFlowResult:
        """Persist options and coerce settings.json audioServing for the new access mode."""
        access_mode = data.get(CONF_ACCESS_MODE, ACCESS_LAN)
        try:
            settings = await async_load_settings(self.hass)
            coerced = coerce_audio_for_access(
                str(settings.get("audioServing") or AUDIO_SERVING_OFF),
                str(access_mode),
            )
            if settings.get("audioServing") != coerced:
                settings = copy.deepcopy(settings)
                settings["audioServing"] = coerced
                await async_save_settings(self.hass, settings)
        except Exception as err:  # noqa: BLE001 — options must still save if settings I/O fails
            _LOGGER.warning("HACLS could not coerce audioServing after options change: %s", err)
        return self.async_create_entry(title="", data=data)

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
                return await self._async_create_options(
                    {
                        CONF_ACCESS_MODE: self._access_mode,
                        CONF_DOMAIN: domain,
                        CONF_PLAYER_URL: page_url_for(self._access_mode, domain),
                        CONF_MQTT_TOPIC: self._mqtt_topic,
                    }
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
                return await self._async_create_options(
                    {
                        CONF_ACCESS_MODE: ACCESS_LAN,
                        CONF_DOMAIN: None,
                        CONF_PLAYER_URL: url,
                        CONF_MQTT_TOPIC: self._mqtt_topic,
                    }
                )

        default = self._merged.get(CONF_PLAYER_URL, "")
        return self.async_show_form(
            step_id="player_url",
            data_schema=vol.Schema({vol.Optional(CONF_PLAYER_URL, default=default): str}),
            errors=errors,
            description_placeholders={
                "example_url": "http://homeassistant.local:8123/hacls_static/public/",
            },
        )
