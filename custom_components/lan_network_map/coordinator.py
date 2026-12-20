"""DataUpdateCoordinator for LAN Network Map."""
from __future__ import annotations

from collections import deque
from datetime import timedelta
import logging
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator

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
from .scanner import (
    _clean_hostname,
    _effective_stored_name,
    apply_auto_parenting,
    async_ping_host,
    async_scan_network,
)
from .storage import TopologyStore

_LOGGER = logging.getLogger(__name__)


class LanNetworkMapCoordinator(DataUpdateCoordinator[dict[str, Any]]):
    """Coordinate lightweight LAN scans, latency history, enricher cache, and HA events."""

    def __init__(
        self,
        hass: HomeAssistant,
        entry: ConfigEntry,
        store: TopologyStore,
    ) -> None:
        self.entry = entry
        self.store = store
        self._last_seen_cache: dict[str, str] = {}
        self._history: dict[str, deque[float | None]] = {}
        self._prev_online: dict[str, bool] = {}
        self._baseline_done = False
        self._force_fp_next = False

        # Last-known good enricher results so a transient router/NVR/Proxmox timeout
        # never wipes device names, hostnames, MACs, or camera channels.
        self._hw_cache: dict[str, Any] | None = None
        self._nvr_cache: dict[str, Any] | None = None
        self._pve_cache: dict[str, Any] | None = None
        self._known_meta: dict[str, dict[str, str]] = {}

        interval = int(self._cfg(CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL))
        super().__init__(
            hass,
            _LOGGER,
            name=DOMAIN,
            update_interval=timedelta(seconds=max(15, interval)),
        )

    def _cfg(self, key: str, default: Any = "") -> Any:
        if key in self.entry.options:
            return self.entry.options[key]
        return self.entry.data.get(key, default)

    @property
    def subnet(self) -> str:
        return str(self._cfg(CONF_SUBNET, DEFAULT_SUBNET))

    @property
    def gateway(self) -> str:
        return str(self._cfg(CONF_GATEWAY, DEFAULT_GATEWAY))

    @property
    def nvr_config(self) -> tuple[str, str, str]:
        return (
            str(self._cfg(CONF_NVR_HOST, "")).strip(),
            str(self._cfg(CONF_NVR_USER, "")).strip(),
            str(self._cfg(CONF_NVR_PASS, "")).strip(),
        )

    async def async_force_scan(self) -> None:
        """Trigger an immediate scan that also refreshes cached port/HTTP fingerprints."""
        self._force_fp_next = True
        await self.async_refresh()

    async def async_apply_device_change(self, ip: str, deleted: bool = False) -> dict[str, Any]:
        """Immediately reflect a saved or deleted device in coordinator.data without a slow full scan."""
        if not self.data:
            await self.async_refresh()
            return self.data or {}

        devices: dict[str, dict[str, Any]] = dict(self.data.get("devices", {}))
        stored = self.store.devices.get(ip)

        if deleted:
            existing = devices.get(ip)
            if existing:
                if existing.get("online"):
                    # Keep live device on map as unmanaged; clear custom managed flag
                    updated = dict(existing)
                    updated["managed"] = False
                    updated["pinned"] = False
                    devices[ip] = updated
                else:
                    devices.pop(ip, None)
        elif stored:
            prev = dict(devices.get(ip, {}))
            is_new_ip = ip not in devices
            online = prev.get("online", False)
            rtt = prev.get("latency_ms")
            if is_new_ip:
                online, rtt = await async_ping_host(ip, timeout=0.9)

            custom_name = _effective_stored_name(stored, ip)
            hostname = _clean_hostname(stored.get("hostname", "")) or prev.get("hostname", "")
            fallback_name = hostname or self._known_meta.get(ip, {}).get("auto_name") or prev.get("name") or ip
            mac = (stored.get("mac") or prev.get("mac") or "").lower()
            category = stored.get("category") or prev.get("category") or "client"

            devices[ip] = {
                "ip": ip,
                "name": custom_name or fallback_name,
                "hostname": hostname,
                "mac": mac,
                "category": category,
                "role": stored.get("role") or prev.get("role", ""),
                "parent_ip": stored.get("parent_ip", ""),
                "group_id": stored.get("group_id", ""),
                "ip_mode": stored.get("ip_mode") or prev.get("ip_mode", "static"),
                "channel": stored.get("channel") if stored.get("channel") is not None else prev.get("channel"),
                "open_ports": prev.get("open_ports", []),
                "web_url": stored.get("web_url") or prev.get("web_url", ""),
                "notes": stored.get("notes", ""),
                "pinned": bool(stored.get("pinned", True)),
                "managed": True,
                "online": online,
                "latency_ms": rtt,
                "last_seen": prev.get("last_seen"),
                "history": prev.get("history", [rtt] if online else []),
                "uptime_pct": prev.get("uptime_pct", 100 if online else 0),
            }

        pve_host = (self._pve_cache or {}).get("host_ip", "")
        apply_auto_parenting(devices, gateway_ip=self.gateway, proxmox_host_ip=pve_host)

        next_data = {
            **self.data,
            "devices": devices,
            "zones": self.store.zones,
            "groups": self.store.groups,
        }
        self.async_set_updated_data(next_data)
        return next_data

    async def _async_update_data(self) -> dict[str, Any]:
        session = async_get_clientsession(self.hass, verify_ssl=False)
        hw_host = str(self._cfg(CONF_HUAWEI_HOST, "")).strip()
        hw_user = str(self._cfg(CONF_HUAWEI_USER, "")).strip()
        hw_pass = str(self._cfg(CONF_HUAWEI_PASS, "")).strip()
        nvr_host, nvr_user, nvr_pass = self.nvr_config
        pve_host = str(self._cfg(CONF_PROXMOX_HOST, "")).strip()
        pve_tok_id = str(self._cfg(CONF_PROXMOX_TOKEN_ID, "")).strip()
        pve_tok_sec = str(self._cfg(CONF_PROXMOX_TOKEN_SECRET, "")).strip()

        force_fp = self._force_fp_next
        self._force_fp_next = False

        result = await async_scan_network(
            session=session,
            subnet_cidr=self.subnet,
            gateway_ip=self.gateway,
            stored_devices=self.store.devices,
            auto_discover=bool(self._cfg(CONF_AUTO_DISCOVER, DEFAULT_AUTO_DISCOVER)),
            huawei_cfg=(hw_host, hw_user, hw_pass) if hw_host else None,
            nvr_cfg=(nvr_host, nvr_user, nvr_pass) if nvr_host else None,
            proxmox_cfg=(pve_host, pve_tok_id, pve_tok_sec) if pve_host else None,
            force_fingerprint=force_fp,
            fallback_hw=self._hw_cache if hw_host else None,
            fallback_nvr=self._nvr_cache if nvr_host else None,
            fallback_pve=self._pve_cache if pve_host else None,
            known_meta=self._known_meta,
        )

        cache_blob = result.pop("_cache", {})
        if cache_blob.get("hw"):
            self._hw_cache = cache_blob["hw"]
        if cache_blob.get("nvr"):
            self._nvr_cache = cache_blob["nvr"]
        if cache_blob.get("pve"):
            self._pve_cache = cache_blob["pve"]

        # Update ring buffer, stabilize discovered names across hiccups, and fire HA events
        for ip, dev in result["devices"].items():
            prev_meta = self._known_meta.get(ip, {})
            if not dev.get("hostname") and prev_meta.get("hostname"):
                dev["hostname"] = prev_meta["hostname"]
            if not dev.get("mac") and prev_meta.get("mac"):
                dev["mac"] = prev_meta["mac"]
            if dev.get("name") == ip and prev_meta.get("name") and prev_meta["name"] != ip:
                dev["name"] = prev_meta["name"]

            # Save non-empty discovered metadata for stability on subsequent scans
            if dev.get("name") and dev["name"] != ip:
                prev_meta["name"] = dev["name"]
                if not dev.get("managed"):
                    prev_meta["auto_name"] = dev["name"]
            if dev.get("hostname"):
                prev_meta["hostname"] = dev["hostname"]
            if dev.get("mac"):
                prev_meta["mac"] = dev["mac"]
            if prev_meta:
                self._known_meta[ip] = prev_meta

            online = bool(dev.get("online"))
            rtt = dev.get("latency_ms")
            if online and dev.get("last_seen"):
                self._last_seen_cache[ip] = dev["last_seen"]
            elif ip in self._last_seen_cache:
                dev["last_seen"] = self._last_seen_cache[ip]

            hist = self._history.setdefault(ip, deque(maxlen=20))
            hist.append(rtt if online else None)
            hist_list = list(hist)
            up_count = sum(1 for x in hist_list if x is not None)
            dev["history"] = hist_list
            dev["uptime_pct"] = round(up_count / len(hist_list) * 100) if hist_list else (100 if online else 0)

            if self._baseline_done:
                prev = self._prev_online.get(ip)
                if prev is None and online:
                    self.hass.bus.async_fire(
                        f"{DOMAIN}_new_device",
                        {"ip": ip, "name": dev["name"], "mac": dev.get("mac", ""), "category": dev["category"]},
                    )
                elif prev is True and not online and (dev.get("pinned") or dev["category"] in ("network", "bridge", "server", "nas", "nvr", "camera")):
                    self.hass.bus.async_fire(
                        f"{DOMAIN}_device_offline",
                        {"ip": ip, "name": dev["name"], "mac": dev.get("mac", ""), "category": dev["category"]},
                    )
                elif prev is False and online and (dev.get("pinned") or dev["category"] in ("network", "bridge", "server", "nas", "nvr", "camera")):
                    self.hass.bus.async_fire(
                        f"{DOMAIN}_device_online",
                        {"ip": ip, "name": dev["name"], "mac": dev.get("mac", ""), "category": dev["category"]},
                    )
            self._prev_online[ip] = online

        self._baseline_done = True
        result["gateway"] = self.gateway
        result["zones"] = self.store.zones
        result["groups"] = self.store.groups
        return result
