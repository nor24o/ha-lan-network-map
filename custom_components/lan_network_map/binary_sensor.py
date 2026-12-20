"""Connectivity binary sensors for pinned/managed LAN devices."""
from __future__ import annotations

from typing import Any

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import DOMAIN, NAME, VERSION
from .coordinator import LanNetworkMapCoordinator


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Dynamically create connectivity binary sensors for managed/pinned devices."""
    coordinator: LanNetworkMapCoordinator = hass.data[DOMAIN]["coordinator"]
    tracked: set[str] = set()

    @callback
    def _sync_entities() -> None:
        devices = (coordinator.data or {}).get("devices", {})
        new_entities: list[LanDeviceConnectivitySensor] = []
        for ip, dev in devices.items():
            if ip in tracked:
                continue
            if dev.get("pinned") or dev.get("category") in ("network", "bridge", "server", "nas", "nvr", "camera"):
                tracked.add(ip)
                new_entities.append(LanDeviceConnectivitySensor(coordinator, entry.entry_id, ip))
        if new_entities:
            async_add_entities(new_entities)

    _sync_entities()
    entry.async_on_unload(coordinator.async_add_listener(_sync_entities))


class LanDeviceConnectivitySensor(CoordinatorEntity[LanNetworkMapCoordinator], BinarySensorEntity):
    """Binary connectivity sensor for an individual LAN device."""

    _attr_device_class = BinarySensorDeviceClass.CONNECTIVITY

    def __init__(self, coordinator: LanNetworkMapCoordinator, entry_id: str, ip: str) -> None:
        super().__init__(coordinator)
        self._ip = ip
        slug = ip.replace(".", "_")
        self._attr_unique_id = f"{DOMAIN}_host_{slug}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, entry_id)},
            name=NAME,
            manufacturer=NAME,
            model=coordinator.subnet,
            sw_version=VERSION,
        )

    def _dev(self) -> dict[str, Any]:
        return (self.coordinator.data or {}).get("devices", {}).get(self._ip, {})

    @property
    def available(self) -> bool:
        return super().available and self._ip in (self.coordinator.data or {}).get("devices", {})

    @property
    def name(self) -> str:
        dev = self._dev()
        return f"LAN {dev.get('name') or self._ip}"

    @property
    def is_on(self) -> bool:
        return bool(self._dev().get("online", False))

    @property
    def icon(self) -> str:
        cat = self._dev().get("category", "client")
        return {
            "network": "mdi:router-wireless",
            "bridge": "mdi:bridge",
            "server": "mdi:server",
            "nas": "mdi:nas",
            "vm": "mdi:cube-outline",
            "printer": "mdi:printer",
            "nvr": "mdi:video-box",
            "camera": "mdi:cctv",
            "iot": "mdi:chip",
            "media": "mdi:television",
            "pc": "mdi:desktop-tower-monitor",
            "phone": "mdi:cellphone",
        }.get(cat, "mdi:laptop")

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        dev = self._dev()
        return {
            "ip": self._ip,
            "hostname": dev.get("hostname", ""),
            "mac": dev.get("mac", ""),
            "category": dev.get("category", ""),
            "role": dev.get("role", ""),
            "parent_ip": dev.get("parent_ip", ""),
            "group_id": dev.get("group_id", ""),
            "ip_mode": dev.get("ip_mode", ""),
            "latency_ms": dev.get("latency_ms"),
            "uptime_pct": dev.get("uptime_pct"),
            "last_seen": dev.get("last_seen"),
            "web_url": dev.get("web_url", ""),
        }
