"""Config flow for HACLS."""

from __future__ import annotations

from typing import Any

from homeassistant.config_entries import ConfigFlow, ConfigFlowResult

from .const import DOMAIN


class HaclsConfigFlow(ConfigFlow, domain=DOMAIN):
    """Set up HACLS. There is nothing to configure yet, so one confirmation step."""

    VERSION = 1

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Confirm the setup. Only one HACLS entry is allowed."""
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()

        if user_input is not None:
            return self.async_create_entry(title="HACLS", data={})

        return self.async_show_form(step_id="user")
