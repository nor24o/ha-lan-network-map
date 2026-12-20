"""Config flow and options flow for LAN Network Map."""
from __future__ import annotations

import ipaddress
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
    CONF_NOTIFY_NEW_DEVICES,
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
    DEFAULT_NOTIFY_NEW_DEVICES,
    DEFAULT_SCAN_INTERVAL,
    DEFAULT_SUBNET,
    DOMAIN,
)

_PASSWORD_SELECTOR = TextSelector(TextSelectorConfig(type=TextSelectorType.PASSWORD))

_OPTIONAL_KEYS = (
    CONF_HUAWEI_HOST,
    CONF_HUAWEI_USER,
    CONF_HUAWEI_PASS,
    CONF_NVR_HOST,
    CONF_NVR_USER,
    CONF_NVR_PASS,
    CONF_PROXMOX_HOST,
    CONF_PROXMOX_TOKEN_ID,
    CONF_PROXMOX_TOKEN_SECRET,
)


def _opt_field(key: str, defaults: dict[str, Any]) -> vol.Optional:
    val = defaults.get(key, "")
    if val:
        return vol.Optional(key, description={"suggested_value": val})
    return vol.Optional(key)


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
            vol.Required(
                CONF_NOTIFY_NEW_DEVICES,
                default=defaults.get(CONF_NOTIFY_NEW_DEVICES, DEFAULT_NOTIFY_NEW_DEVICES),
            ): bool,
            _opt_field(CONF_HUAWEI_HOST, defaults): str,
            _opt_field(CONF_HUAWEI_USER, defaults): str,
            _opt_field(CONF_HUAWEI_PASS, defaults): _PASSWORD_SELECTOR,
            _opt_field(CONF_NVR_HOST, defaults): str,
            _opt_field(CONF_NVR_USER, defaults): str,
            _opt_field(CONF_NVR_PASS, defaults): _PASSWORD_SELECTOR,
            _opt_field(CONF_PROXMOX_HOST, defaults): str,
            _opt_field(CONF_PROXMOX_TOKEN_ID, defaults): str,
            _opt_field(CONF_PROXMOX_TOKEN_SECRET, defaults): _PASSWORD_SELECTOR,
        }
    )


def _validate_and_clean(user_input: dict[str, Any]) -> tuple[dict[str, Any], dict[str, str]]:
    errors: dict[str, str] = {}
    cleaned = dict(user_input)
    subnet_raw = str(cleaned.get(CONF_SUBNET, "")).strip()
    gateway_raw = str(cleaned.get(CONF_GATEWAY, "")).strip()

    try:
        net = ipaddress.IPv4Network(subnet_raw, strict=False)
        cleaned[CONF_SUBNET] = str(net)
    except ValueError:
        errors[CONF_SUBNET] = "invalid_subnet"

    try:
        gw = ipaddress.IPv4Address(gateway_raw)
        cleaned[CONF_GATEWAY] = str(gw)
    except ValueError:
        errors[CONF_GATEWAY] = "invalid_gateway"

    # Normalize cleared optional fields back to "" so users can remove saved router/NVR/Proxmox creds
    for key in _OPTIONAL_KEYS:
        cleaned[key] = str(cleaned.get(key) or "").strip()

    return cleaned, errors


class LanNetworkMapConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Handle initial setup of LAN Network Map."""

    VERSION = 1

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> FlowResult:
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()

        errors: dict[str, str] = {}
        defaults: dict[str, Any] = {}
        if user_input is not None:
            cleaned, errors = _validate_and_clean(user_input)
            defaults = cleaned
            if not errors:
                return self.async_create_entry(
                    title=f"LAN Network Map ({cleaned[CONF_SUBNET]})",
                    data=cleaned,
                )

        return self.async_show_form(
            step_id="user",
            data_schema=_build_schema(defaults),
            errors=errors,
        )

    @staticmethod
    @callback
    def async_get_options_flow(
        config_entry: config_entries.ConfigEntry,
    ) -> LanNetworkMapOptionsFlow:
        if hasattr(config_entries.OptionsFlow, "config_entry"):
            return LanNetworkMapOptionsFlow()
        return LanNetworkMapOptionsFlow(config_entry)


class LanNetworkMapOptionsFlow(config_entries.OptionsFlow):
    """Handle options editing after installation."""

    def __init__(self, config_entry: config_entries.ConfigEntry | None = None) -> None:
        if config_entry is not None:
            self._legacy_entry = config_entry

    @property
    def _entry(self) -> config_entries.ConfigEntry:
        return getattr(self, "_legacy_entry", None) or self.config_entry

    async def async_step_init(self, user_input: dict[str, Any] | None = None) -> FlowResult:
        errors: dict[str, str] = {}
        merged = {**self._entry.data, **self._entry.options}

        if user_input is not None:
            cleaned, errors = _validate_and_clean(user_input)
            if not errors:
                return self.async_create_entry(title="", data=cleaned)
            merged = cleaned

        return self.async_show_form(
            step_id="init",
            data_schema=_build_schema(merged),
            errors=errors,
        )
