"""Summary sensors for LAN Network Map."""
from __future__ import annotations

from typing import Any

from homeassistant.components.sensor import SensorEntity, SensorStateClass
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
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
    """Set up summary sensor entities."""
    coordinator: LanNetworkMapCoordinator = hass.data[DOMAIN]["coordinator"]
    async_add_entities(
        [
            LanSummarySensor(coordinator, entry.entry_id, "online_devices", "LAN Online Devices", "mdi:lan-connect"),
            LanSummarySensor(coordinator, entry.entry_id, "offline_devices", "LAN Offline Devices", "mdi:lan-disconnect"),
            LanSummarySensor(coordinator, entry.entry_id, "cameras_online", "LAN Cameras Online", "mdi:cctv"),
            LanSummarySensor(coordinator, entry.entry_id, "network_gear_online", "LAN Network Gear Online", "mdi:router-wireless"),
            LanSummarySensor(coordinator, entry.entry_id, "new_devices", "LAN New Devices", "mdi:new-box"),
        ]
    )


class LanSummarySensor(CoordinatorEntity[LanNetworkMapCoordinator], SensorEntity):
    """Aggregate counter sensor for the LAN Network Map."""

    _attr_state_class = SensorStateClass.MEASUREMENT

    def __init__(
        self,
        coordinator: LanNetworkMapCoordinator,
        entry_id: str,
        metric: str,
        name: str,
        icon: str,
    ) -> None:
        super().__init__(coordinator)
        self._metric = metric
        self._attr_name = name
        self._attr_unique_id = f"{DOMAIN}_{metric}"
        self._attr_icon = icon
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, entry_id)},
            name=NAME,
            manufacturer=NAME,
            model=coordinator.subnet,
            sw_version=VERSION,
        )

    @property
    def native_value(self) -> int:
        devices = (self.coordinator.data or {}).get("devices", {}).values()
        if self._metric == "online_devices":
            return sum(1 for d in devices if d.get("online"))
        if self._metric == "offline_devices":
            return sum(1 for d in devices if not d.get("online"))
        if self._metric == "cameras_online":
            return sum(1 for d in devices if d.get("category") == "camera" and d.get("online"))
        if self._metric == "network_gear_online":
            return sum(1 for d in devices if d.get("category") in ("network", "bridge") and d.get("online"))
        if self._metric == "new_devices":
            return len((self.coordinator.data or {}).get("new_devices", []))
        return 0

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        data = self.coordinator.data or {}
        devices = data.get("devices", {})
        attrs: dict[str, Any] = {
            "subnet": data.get("subnet"),
            "gateway": data.get("gateway"),
            "total_devices": len(devices),
            "dhcp_pool": data.get("dhcp_pool"),
            "reservations_count": len(data.get("reservations", {})),
            "huawei_connected": data.get("huawei_ok", False),
            "nvr_connected": data.get("nvr_ok", False),
            "proxmox_connected": data.get("proxmox_ok", False),
            "last_scan": data.get("last_scan"),
        }
        if self._metric == "new_devices":
            attrs["new_devices"] = [
                {
                    "ip": d.get("ip"),
                    "name": d.get("name"),
                    "mac": d.get("mac"),
                    "category": d.get("category"),
                    "first_seen": d.get("first_seen"),
                }
                for d in data.get("new_devices", [])
            ]
        return attrs
