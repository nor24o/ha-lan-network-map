"""WebSocket API for the LAN Network Map frontend panel."""
from __future__ import annotations

from typing import Any
import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback

from .const import DOMAIN
from .coordinator import LanNetworkMapCoordinator
from .scanner import async_ping_burst, send_wake_on_lan


def _get_coordinator(hass: HomeAssistant) -> LanNetworkMapCoordinator | None:
    domain_data = hass.data.get(DOMAIN, {})
    return domain_data.get("coordinator")


@callback
def async_register_websocket_commands(hass: HomeAssistant) -> None:
    """Register all WebSocket commands for LAN Network Map."""
    websocket_api.async_register_command(hass, ws_get_state)
    websocket_api.async_register_command(hass, ws_scan_now)
    websocket_api.async_register_command(hass, ws_save_device)
    websocket_api.async_register_command(hass, ws_delete_device)
    websocket_api.async_register_command(hass, ws_save_zones)
    websocket_api.async_register_command(hass, ws_save_groups)
    websocket_api.async_register_command(hass, ws_ping_test)
    websocket_api.async_register_command(hass, ws_wake_on_lan)
    websocket_api.async_register_command(hass, ws_import_topology)
    websocket_api.async_register_command(hass, ws_export_topology)


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/get_state"})
@callback
def ws_get_state(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    coord = _get_coordinator(hass)
    if coord is None:
        connection.send_error(msg["id"], "not_ready", "LAN Network Map is not initialized")
        return

    data = coord.data or {
        "last_scan": None,
        "subnet": coord.subnet,
        "gateway": coord.gateway,
        "devices": {},
        "zones": coord.store.zones,
        "groups": coord.store.groups,
        "dhcp_pool": None,
        "reservations": {},
        "huawei_ok": False,
        "nvr_ok": False,
        "proxmox_ok": False,
        "nvr_channels": {},
    }
    connection.send_result(msg["id"], data)


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/scan_now"})
@websocket_api.async_response
async def ws_scan_now(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    coord = _get_coordinator(hass)
    if coord is None:
        connection.send_error(msg["id"], "not_ready", "LAN Network Map is not initialized")
        return

    await coord.async_force_scan()
    connection.send_result(msg["id"], coord.data or {})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/save_device",
        vol.Required("device"): dict,
    }
)
@websocket_api.async_response
async def ws_save_device(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    coord = _get_coordinator(hass)
    if coord is None:
        connection.send_error(msg["id"], "not_ready", "LAN Network Map is not initialized")
        return

    try:
        saved = await coord.store.async_upsert_device(msg["device"])
        await coord.async_request_refresh()
        connection.send_result(msg["id"], {"device": saved, "state": coord.data})
    except ValueError as err:
        connection.send_error(msg["id"], "invalid_device", str(err))


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/delete_device",
        vol.Required("ip"): str,
    }
)
@websocket_api.async_response
async def ws_delete_device(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    coord = _get_coordinator(hass)
    if coord is None:
        connection.send_error(msg["id"], "not_ready", "LAN Network Map is not initialized")
        return

    removed = await coord.store.async_delete_device(msg["ip"])
    await coord.async_request_refresh()
    connection.send_result(msg["id"], {"removed": removed, "state": coord.data})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/save_zones",
        vol.Required("zones"): list,
    }
)
@websocket_api.async_response
async def ws_save_zones(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    coord = _get_coordinator(hass)
    if coord is None:
        connection.send_error(msg["id"], "not_ready", "LAN Network Map is not initialized")
        return

    zones = await coord.store.async_set_zones(msg["zones"])
    if coord.data is not None:
        coord.data["zones"] = zones
        coord.async_set_updated_data(coord.data)
    connection.send_result(msg["id"], {"zones": zones})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/save_groups",
        vol.Required("groups"): list,
    }
)
@websocket_api.async_response
async def ws_save_groups(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    coord = _get_coordinator(hass)
    if coord is None:
        connection.send_error(msg["id"], "not_ready", "LAN Network Map is not initialized")
        return

    groups = await coord.store.async_set_groups(msg["groups"])
    if coord.data is not None:
        coord.data["groups"] = groups
        coord.async_set_updated_data(coord.data)
    connection.send_result(msg["id"], {"groups": groups, "state": coord.data})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/ping_test",
        vol.Required("ip"): str,
        vol.Optional("count", default=5): int,
    }
)
@websocket_api.async_response
async def ws_ping_test(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    result = await async_ping_burst(msg["ip"], count=int(msg.get("count", 5)))
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/wake_on_lan",
        vol.Required("mac"): str,
    }
)
@callback
def ws_wake_on_lan(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    ok = send_wake_on_lan(msg["mac"])
    if not ok:
        connection.send_error(msg["id"], "invalid_mac", "Valid 12-hex MAC address required")
        return
    connection.send_result(msg["id"], {"sent": True, "mac": msg["mac"]})


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/import_topology",
        vol.Required("payload"): dict,
        vol.Optional("replace", default=False): bool,
    }
)
@websocket_api.async_response
async def ws_import_topology(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    coord = _get_coordinator(hass)
    if coord is None:
        connection.send_error(msg["id"], "not_ready", "LAN Network Map is not initialized")
        return

    await coord.store.async_import_topology(msg["payload"], replace=bool(msg.get("replace", False)))
    await coord.async_request_refresh()
    connection.send_result(msg["id"], {"state": coord.data})


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/export_topology"})
@callback
def ws_export_topology(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    coord = _get_coordinator(hass)
    if coord is None:
        connection.send_error(msg["id"], "not_ready", "LAN Network Map is not initialized")
        return

    connection.send_result(msg["id"], coord.store.export_topology())
