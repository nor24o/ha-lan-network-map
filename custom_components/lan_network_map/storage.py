"""Persistent topology storage for LAN Network Map."""
from __future__ import annotations

from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store

from .const import DEFAULT_ZONES, STORAGE_KEY, STORAGE_VERSION


class TopologyStore:
    """Manage user-defined devices, parent links, and IP zones."""

    def __init__(self, hass: HomeAssistant) -> None:
        self._store: Store[dict[str, Any]] = Store(hass, STORAGE_VERSION, STORAGE_KEY)
        self._data: dict[str, Any] = {
            "devices": {},
            "zones": list(DEFAULT_ZONES),
        }

    async def async_load(self) -> dict[str, Any]:
        """Load stored topology data."""
        loaded = await self._store.async_load()
        if isinstance(loaded, dict):
            devices = loaded.get("devices")
            zones = loaded.get("zones")
            self._data = {
                "devices": devices if isinstance(devices, dict) else {},
                "zones": zones if isinstance(zones, list) and zones else list(DEFAULT_ZONES),
            }
        return self._data

    @property
    def devices(self) -> dict[str, dict[str, Any]]:
        """Return stored custom device map keyed by IP."""
        return self._data["devices"]

    @property
    def zones(self) -> list[dict[str, Any]]:
        """Return configured IP zones."""
        return self._data["zones"]

    async def async_save(self) -> None:
        """Persist current topology to .storage."""
        await self._store.async_save(self._data)

    async def async_upsert_device(self, device: dict[str, Any]) -> dict[str, Any]:
        """Insert or update a device entry keyed by IP."""
        ip = str(device.get("ip", "")).strip()
        if not ip:
            raise ValueError("Device IP is required")

        existing = self._data["devices"].get(ip, {})
        merged = {
            "ip": ip,
            "name": str(device.get("name", existing.get("name", ip))).strip() or ip,
            "hostname": str(device.get("hostname", existing.get("hostname", ""))).strip(),
            "mac": str(device.get("mac", existing.get("mac", ""))).strip().lower(),
            "category": str(device.get("category", existing.get("category", "client"))).strip().lower(),
            "role": str(device.get("role", existing.get("role", ""))).strip(),
            "parent_ip": str(device.get("parent_ip", existing.get("parent_ip", ""))).strip(),
            "ip_mode": str(device.get("ip_mode", existing.get("ip_mode", "static"))).strip(),
            "channel": device.get("channel", existing.get("channel")),
            "web_url": str(device.get("web_url", existing.get("web_url", ""))).strip(),
            "notes": str(device.get("notes", existing.get("notes", ""))).strip(),
            "pinned": bool(device.get("pinned", existing.get("pinned", True))),
        }
        self._data["devices"][ip] = merged
        await self.async_save()
        return merged

    async def async_delete_device(self, ip: str) -> bool:
        """Delete a stored device by IP."""
        if ip in self._data["devices"]:
            del self._data["devices"][ip]
            await self.async_save()
            return True
        return False

    async def async_set_zones(self, zones: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Replace IP zone definitions."""
        cleaned: list[dict[str, Any]] = []
        for idx, z in enumerate(zones):
            cleaned.append(
                {
                    "id": str(z.get("id") or f"zone_{idx}"),
                    "name": str(z.get("name") or f"Zone {idx + 1}"),
                    "start": max(1, min(254, int(z.get("start", 1)))),
                    "end": max(1, min(254, int(z.get("end", 254)))),
                    "color": str(z.get("color") or "#64748b"),
                }
            )
        self._data["zones"] = cleaned or list(DEFAULT_ZONES)
        await self.async_save()
        return self._data["zones"]

    async def async_import_topology(self, payload: dict[str, Any], replace: bool = False) -> dict[str, Any]:
        """Import a topology JSON object containing devices and optional zones."""
        if replace:
            self._data["devices"] = {}

        raw_devices = payload.get("devices", [])
        if isinstance(raw_devices, dict):
            raw_list = list(raw_devices.values())
        elif isinstance(raw_devices, list):
            raw_list = raw_devices
        else:
            raw_list = []

        for dev in raw_list:
            if isinstance(dev, dict) and dev.get("ip"):
                ip = str(dev["ip"]).strip()
                self._data["devices"][ip] = {
                    "ip": ip,
                    "name": str(dev.get("name", ip)).strip() or ip,
                    "hostname": str(dev.get("hostname", "")).strip(),
                    "mac": str(dev.get("mac", "")).strip().lower(),
                    "category": str(dev.get("category", "client")).strip().lower(),
                    "role": str(dev.get("role", "")).strip(),
                    "parent_ip": str(dev.get("parent_ip", "")).strip(),
                    "ip_mode": str(dev.get("ip_mode", "static")).strip(),
                    "channel": dev.get("channel"),
                    "web_url": str(dev.get("web_url", "")).strip(),
                    "notes": str(dev.get("notes", "")).strip(),
                    "pinned": bool(dev.get("pinned", True)),
                }

        if isinstance(payload.get("zones"), list) and payload["zones"]:
            await self.async_set_zones(payload["zones"])
        else:
            await self.async_save()

        return self._data

    def export_topology(self) -> dict[str, Any]:
        """Export current stored topology as JSON-serializable dict."""
        return {
            "version": STORAGE_VERSION,
            "zones": list(self._data["zones"]),
            "devices": list(self._data["devices"].values()),
        }
