"""Config flow and options flow for LAN Network Map."""
from __future__ import annotations

from typing import Any
import voluptuous as vol

from homeassistant import config_entries
from homeassistant.core import callback
from homeassistant.data_entry_flow import FlowResult
from homeassistant.helpers.selector import TextSelector, TextSelectorConfig, TextSelectorType

from .const import (
    CONF_AUTO_DISCOVER,
    CONF_GATEWAY,
    CONF_HUAWEI_HOST,
    CONF_HUAWEI_PASS,
    CONF_HUAWEI_USER,
    CONF_NVR_HOST,
    CONF_NVR_PASS,
    CONF_NVR_USER,
    CONF_PROXMOX_HOST,
    CONF_PROXMOX_TOKEN_ID,
    CONF_PROXMOX_TOKEN_SECRET,
    CONF_SCAN_INTERVAL,
    CONF_SUBNET,
    DEFAULT_AUTO_DISCOVER,
    DEFAULT_GATEWAY,
    DEFAULT_SCAN_INTERVAL,
    DEFAULT_SUBNET,
    DOMAIN,
)

_PASSWORD_SELECTOR = TextSelector(TextSelectorConfig(type=TextSelectorType.PASSWORD))


def _build_schema(defaults: dict[str, Any]) -> vol.Schema:
    return vol.Schema(
        {
            vol.Required(CONF_SUBNET, default=defaults.get(CONF_SUBNET, DEFAULT_SUBNET)): str,
            vol.Required(CONF_GATEWAY, default=defaults.get(CONF_GATEWAY, DEFAULT_GATEWAY)): str,
            vol.Required(
                CONF_SCAN_INTERVAL,
                default=defaults.get(CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL),
            ): vol.All(vol.Coerce(int), vol.Range(min=15, max=3600)),
            vol.Required(
                CONF_AUTO_DISCOVER,
                default=defaults.get(CONF_AUTO_DISCOVER, DEFAULT_AUTO_DISCOVER),
            ): bool,
            vol.Optional(CONF_HUAWEI_HOST, default=defaults.get(CONF_HUAWEI_HOST, "")): str,
            vol.Optional(CONF_HUAWEI_USER, default=defaults.get(CONF_HUAWEI_USER, "")): str,
            vol.Optional(CONF_HUAWEI_PASS, default=defaults.get(CONF_HUAWEI_PASS, "")): _PASSWORD_SELECTOR,
            vol.Optional(CONF_NVR_HOST, default=defaults.get(CONF_NVR_HOST, "")): str,
            vol.Optional(CONF_NVR_USER, default=defaults.get(CONF_NVR_USER, "")): str,
            vol.Optional(CONF_NVR_PASS, default=defaults.get(CONF_NVR_PASS, "")): _PASSWORD_SELECTOR,
            vol.Optional(CONF_PROXMOX_HOST, default=defaults.get(CONF_PROXMOX_HOST, "")): str,
            vol.Optional(CONF_PROXMOX_TOKEN_ID, default=defaults.get(CONF_PROXMOX_TOKEN_ID, "")): str,
            vol.Optional(CONF_PROXMOX_TOKEN_SECRET, default=defaults.get(CONF_PROXMOX_TOKEN_SECRET, "")): _PASSWORD_SELECTOR,
        }
    )


class LanNetworkMapConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Handle initial setup of LAN Network Map."""

    VERSION = 1

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> FlowResult:
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()

        if user_input is not None:
            return self.async_create_entry(
                title=f"LAN Network Map ({user_input[CONF_SUBNET]})",
                data=user_input,
            )

        return self.async_show_form(step_id="user", data_schema=_build_schema({}))

    @staticmethod
    @callback
    def async_get_options_flow(
        config_entry: config_entries.ConfigEntry,
    ) -> LanNetworkMapOptionsFlow:
        return LanNetworkMapOptionsFlow(config_entry)


class LanNetworkMapOptionsFlow(config_entries.OptionsFlow):
    """Handle options editing after installation."""

    def __init__(self, config_entry: config_entries.ConfigEntry) -> None:
        self._entry = config_entry

    async def async_step_init(self, user_input: dict[str, Any] | None = None) -> FlowResult:
        if user_input is not None:
            return self.async_create_entry(title="", data=user_input)

        merged = {**self._entry.data, **self._entry.options}
        return self.async_show_form(step_id="init", data_schema=_build_schema(merged))
