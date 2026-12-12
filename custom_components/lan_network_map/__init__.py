"""LAN Network Map integration for Home Assistant."""
from __future__ import annotations

import logging
from pathlib import Path

from homeassistant.components import frontend, panel_custom
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant

from .const import (
    DOMAIN,
    PANEL_ICON,
    PANEL_TITLE,
    PANEL_URL_PATH,
    STATIC_URL_PATH,
    VERSION,
)
from .coordinator import LanNetworkMapCoordinator
from .storage import TopologyStore
from .websocket_api import async_register_websocket_commands

_LOGGER = logging.getLogger(__name__)

PLATFORMS: list[Platform] = [Platform.SENSOR, Platform.BINARY_SENSOR]


async def _async_register_frontend(hass: HomeAssistant) -> None:
    """Register the static JS bundle and custom sidebar panel once."""
    domain_data = hass.data.setdefault(DOMAIN, {})
    if domain_data.get("panel_registered"):
        return

    frontend_dir = Path(__file__).parent / "frontend"
    try:
        from homeassistant.components.http import StaticPathConfig

        await hass.http.async_register_static_paths(
            [StaticPathConfig(STATIC_URL_PATH, str(frontend_dir), cache_headers=False)]
        )
    except ImportError:
        hass.http.register_static_path(STATIC_URL_PATH, str(frontend_dir), cache_headers=False)

    await panel_custom.async_register_panel(
        hass,
        webcomponent_name="lan-network-map-panel",
        frontend_url_path=PANEL_URL_PATH,
        sidebar_title=PANEL_TITLE,
        sidebar_icon=PANEL_ICON,
        module_url=f"{STATIC_URL_PATH}/lan-network-map-panel.js?v={VERSION}",
        embed_iframe=False,
        require_admin=False,
    )
    domain_data["panel_registered"] = True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up LAN Network Map from a config entry."""
    domain_data = hass.data.setdefault(DOMAIN, {})

    store = TopologyStore(hass)
    await store.async_load()

    coordinator = LanNetworkMapCoordinator(hass, entry, store)
    await coordinator.async_config_entry_first_refresh()

    domain_data["store"] = store
    domain_data["coordinator"] = coordinator
    domain_data["entry"] = entry

    if not domain_data.get("ws_registered"):
        async_register_websocket_commands(hass)
        domain_data["ws_registered"] = True

    await _async_register_frontend(hass)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)

    entry.async_on_unload(entry.add_update_listener(_async_reload_entry))
    return True


async def _async_reload_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Reload integration when options change."""
    await hass.config_entries.async_reload(entry.entry_id)


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload a config entry."""
    unload_ok = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unload_ok:
        domain_data = hass.data.get(DOMAIN, {})
        domain_data.pop("coordinator", None)
        domain_data.pop("entry", None)
        if domain_data.pop("panel_registered", False):
            frontend.async_remove_panel(hass, PANEL_URL_PATH)
    return unload_ok
