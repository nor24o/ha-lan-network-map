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
from .scanner import async_scan_network
from .storage import TopologyStore

_LOGGER = logging.getLogger(__name__)


class LanNetworkMapCoordinator(DataUpdateCoordinator[dict[str, Any]]):
    """Coordinate lightweight LAN scans, latency history, and HA events."""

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
        """Trigger a manual refresh that also updates cached port/HTTP fingerprints."""
        self._force_fp_next = True
        await self.async_request_refresh()

    async def _async_update_data(self) -> dict[str, Any]:
        session = async_get_clientsession(self.hass)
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
        )

        # Update tiny 20-sample ring buffer + fire lightweight HA events on transitions
        for ip, dev in result["devices"].items():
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
