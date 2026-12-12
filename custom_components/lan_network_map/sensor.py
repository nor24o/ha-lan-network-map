"""Summary sensors for LAN Network Map."""
from __future__ import annotations

from typing import Any

from homeassistant.components.sensor import SensorEntity, SensorStateClass
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import DOMAIN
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
            LanSummarySensor(coordinator, "online_devices", "LAN Online Devices", "mdi:lan-connect"),
            LanSummarySensor(coordinator, "offline_devices", "LAN Offline Devices", "mdi:lan-disconnect"),
            LanSummarySensor(coordinator, "cameras_online", "LAN Cameras Online", "mdi:cctv"),
            LanSummarySensor(coordinator, "network_gear_online", "LAN Network Gear Online", "mdi:router-wireless"),
        ]
    )


class LanSummarySensor(CoordinatorEntity[LanNetworkMapCoordinator], SensorEntity):
    """Aggregate counter sensor for the LAN Network Map."""

    _attr_state_class = SensorStateClass.MEASUREMENT

    def __init__(
        self,
        coordinator: LanNetworkMapCoordinator,
        metric: str,
        name: str,
        icon: str,
    ) -> None:
        super().__init__(coordinator)
        self._metric = metric
        self._attr_name = name
        self._attr_unique_id = f"{DOMAIN}_{metric}"
        self._attr_icon = icon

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
            return sum(1 for d in devices if d.get("category") == "network" and d.get("online"))
        return 0

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        data = self.coordinator.data or {}
        devices = data.get("devices", {})
        return {
            "subnet": data.get("subnet"),
            "gateway": data.get("gateway"),
            "total_devices": len(devices),
            "dhcp_pool": data.get("dhcp_pool"),
            "huawei_connected": data.get("huawei_ok", False),
            "nvr_connected": data.get("nvr_ok", False),
            "last_scan": data.get("last_scan"),
        }
