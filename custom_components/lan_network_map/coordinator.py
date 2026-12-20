"""DataUpdateCoordinator for LAN Network Map."""
from __future__ import annotations

from collections import deque
from datetime import timedelta
import ipaddress
import logging
import socket
from typing import Any
from urllib.parse import urlparse

from homeassistant.components import persistent_notification
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr, entity_registry as er
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator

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
    PANEL_URL_PATH,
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
_NEW_DEV_NOTIF_ID = f"{DOMAIN}_new_devices"

_HA_DOMAIN_CATEGORY: dict[str, str] = {
    "mobile_app": "phone",
    "esphome": "iot",
    "tasmota": "iot",
    "shelly": "iot",
    "tuya": "iot",
    "localtuya": "iot",
    "wled": "iot",
    "cast": "media",
    "webostv": "media",
    "samsungtv": "media",
    "apple_tv": "media",
    "androidtv_remote": "media",
    "roku": "media",
    "sonos": "media",
    "dlna_dmr": "media",
    "brother": "printer",
    "ipp": "printer",
    "synology_dsm": "nas",
    "qnap": "nas",
    "truenas": "nas",
    "onvif": "camera",
    "hikvision": "camera",
    "dahua": "camera",
    "reolink": "camera",
    "unifi": "network",
}


def _merge_hint(target: dict[str, dict[str, str]], key: str, hint: dict[str, str]) -> None:
    if not key:
        return
    existing = target.get(key, {})
    merged = dict(existing)
    for field in ("name", "hostname", "manufacturer", "model", "category"):
        val = str(hint.get(field) or "").strip()
        if val and not merged.get(field):
            merged[field] = val
    if merged:
        target[key] = merged


def _infer_ha_category(dev: dr.DeviceEntry) -> str:
    for ident_domain, _ in dev.identifiers:
        cat = _HA_DOMAIN_CATEGORY.get(str(ident_domain).lower())
        if cat:
            return cat
    return ""


class LanNetworkMapCoordinator(DataUpdateCoordinator[dict[str, Any]]):
    """Coordinate lightweight LAN scans, latency history, enricher cache, new-device alerts, and HA events."""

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
    def notify_new_devices(self) -> bool:
        return bool(self._cfg(CONF_NOTIFY_NEW_DEVICES, DEFAULT_NOTIFY_NEW_DEVICES))

    @property
    def nvr_config(self) -> tuple[str, str, str]:
        return (
            str(self._cfg(CONF_NVR_HOST, "")).strip(),
            str(self._cfg(CONF_NVR_USER, "")).strip(),
            str(self._cfg(CONF_NVR_PASS, "")).strip(),
        )

    def _sync_new_device_notification(
        self,
        new_devices: list[dict[str, Any]],
        has_fresh_join: bool = False,
    ) -> None:
        """Create/update or dismiss the Home Assistant persistent notification for new devices."""
        try:
            if not new_devices:
                persistent_notification.async_dismiss(self.hass, _NEW_DEV_NOTIF_ID)
                return
            if not has_fresh_join or not self.notify_new_devices:
                return
            count = len(new_devices)
            lines = [
                f"- **{d.get('name') or d.get('ip')}** (`{d.get('ip')}`"
                + (f" · `{d.get('mac')}`" if d.get("mac") else "")
                + f" · {d.get('category', 'client')})"
                for d in new_devices[:10]
            ]
            if count > 10:
                lines.append(f"- *…and {count - 10} more*")
            lines.append(f"\n[Open Network Map](/{PANEL_URL_PATH}) to review or mark as known.")
            title = (
                "New Device Joined Your Network"
                if count == 1
                else f"{count} New Devices Joined Your Network"
            )
            persistent_notification.async_create(
                self.hass,
                "\n".join(lines),
                title=title,
                notification_id=_NEW_DEV_NOTIF_ID,
            )
        except Exception as err:
            _LOGGER.debug("Persistent notification sync failed: %s", err)

    async def async_force_scan(self) -> None:
        """Trigger an immediate scan that also refreshes cached port/HTTP fingerprints."""
        self._force_fp_next = True
        await self.async_refresh()

    async def async_acknowledge_new(
        self,
        key: str = "",
        ip: str = "",
        ack_all: bool = False,
    ) -> dict[str, Any]:
        """Acknowledge one or all new devices and update coordinator state immediately."""
        await self.store.async_acknowledge_new(key=key, ip=ip, ack_all=ack_all)
        if not self.data:
            return {}
        devices = {k: dict(v) for k, v in self.data.get("devices", {}).items()}
        new_devices, recent_joins = self.store.annotate_devices_and_summaries(devices)
        self._sync_new_device_notification(new_devices, has_fresh_join=False)
        next_data = {
            **self.data,
            "devices": devices,
            "new_devices": new_devices,
            "recent_joins": recent_joins,
        }
        self.async_set_updated_data(next_data)
        return next_data

    async def async_apply_device_change(self, ip: str, deleted: bool = False) -> dict[str, Any]:
        """Immediately reflect a saved or deleted device in coordinator.data without a slow full scan."""
        if not self.data:
            await self.async_refresh()
            return self.data or {}

        devices: dict[str, dict[str, Any]] = {k: dict(v) for k, v in self.data.get("devices", {}).items()}
        stored = self.store.devices.get(ip)

        if deleted:
            existing = devices.get(ip)
            if existing:
                if existing.get("online"):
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
        new_devices, recent_joins = self.store.annotate_devices_and_summaries(devices)
        self._sync_new_device_notification(new_devices, has_fresh_join=False)

        next_data = {
            **self.data,
            "devices": devices,
            "zones": self.store.zones,
            "groups": self.store.groups,
            "new_devices": new_devices,
            "recent_joins": recent_joins,
        }
        self.async_set_updated_data(next_data)
        return next_data

    async def _async_collect_ha_hints(self) -> dict[str, dict[str, dict[str, str]]]:
        """Collect zero-packet device names & hostnames from HA Device Registry, trackers, Mobile App, and Zeroconf."""
        by_mac: dict[str, dict[str, str]] = {}
        by_ip: dict[str, dict[str, str]] = {}

        subnet_net: ipaddress.IPv4Network | None = None
        try:
            subnet_net = ipaddress.IPv4Network(self.subnet, strict=False)
        except ValueError:
            subnet_net = None

        def _valid_lan_ip(raw: str) -> str:
            val = str(raw or "").strip()
            if not val:
                return ""
            try:
                addr = ipaddress.IPv4Address(val)
                if subnet_net is None or addr in subnet_net:
                    return str(addr)
            except ValueError:
                pass
            return ""

        # 1. Home Assistant Device Registry (MAC connections & configuration_url IPs)
        dev_reg = None
        try:
            dev_reg = dr.async_get(self.hass)
            for dev in dev_reg.devices.values():
                if any(ident[0] == DOMAIN for ident in dev.identifiers):
                    continue
                name = (dev.name_by_user or dev.name or "").strip()
                mfr = (dev.manufacturer or "").strip()
                model = (dev.model or "").strip()
                cat = _infer_ha_category(dev)
                if not (name or mfr or model):
                    continue
                hint = {"name": name, "manufacturer": mfr, "model": model, "category": cat}
                for conn_type, conn_val in dev.connections:
                    if conn_type in (dr.CONNECTION_NETWORK_MAC, "mac"):
                        try:
                            mac = dr.format_mac(conn_val).lower()
                            _merge_hint(by_mac, mac, hint)
                        except Exception:
                            pass
                if dev.configuration_url:
                    try:
                        host = urlparse(dev.configuration_url).hostname or ""
                        ip = _valid_lan_ip(host)
                        if ip:
                            _merge_hint(by_ip, ip, hint)
                    except Exception:
                        pass
        except Exception as err:
            _LOGGER.debug("HA device_registry hint collection failed: %s", err)

        # 2. Companion App IP sensors (e.g. sensor.*_wifi_ip_address) & device_tracker entities
        try:
            ent_reg = er.async_get(self.hass)
            for st in self.hass.states.async_all():
                eid = st.entity_id
                attrs = st.attributes
                if eid.startswith("device_tracker."):
                    mac_raw = attrs.get("mac") or attrs.get("mac_address") or ""
                    ip_raw = _valid_lan_ip(attrs.get("ip") or attrs.get("ip_address") or "")
                    host_raw = _clean_hostname(attrs.get("host_name") or attrs.get("hostname") or "")
                    fname = str(attrs.get("friendly_name") or "").strip()
                    hint = {"name": fname, "hostname": host_raw}
                    if mac_raw:
                        try:
                            _merge_hint(by_mac, dr.format_mac(str(mac_raw)).lower(), hint)
                        except Exception:
                            pass
                    if ip_raw:
                        _merge_hint(by_ip, ip_raw, hint)
                elif eid.startswith("sensor.") and ("ip_address" in eid or eid.endswith("_ip")):
                    ip_val = _valid_lan_ip(st.state)
                    if not ip_val or dev_reg is None:
                        continue
                    ent = ent_reg.async_get(eid)
                    if not ent or not ent.device_id:
                        continue
                    dev = dev_reg.async_get(ent.device_id)
                    if not dev or any(ident[0] == DOMAIN for ident in dev.identifiers):
                        continue
                    name = (dev.name_by_user or dev.name or "").strip()
                    mfr = (dev.manufacturer or "").strip()
                    model = (dev.model or "").strip()
                    cat = _infer_ha_category(dev)
                    _merge_hint(by_ip, ip_val, {"name": name, "manufacturer": mfr, "model": model, "category": cat})
        except Exception as err:
            _LOGGER.debug("HA entity/tracker hint collection failed: %s", err)

        # 3. Home Assistant built-in Zeroconf (mDNS) cache
        try:
            from homeassistant.components import zeroconf as ha_zc

            zc = await ha_zc.async_get_instance(self.hass)
            cache_dict = getattr(getattr(zc, "cache", None), "cache", None)
            if isinstance(cache_dict, dict):
                for records in list(cache_dict.values()):
                    for rec in list(records):
                        # DNS Type A = 1 (IPv4 address record)
                        if getattr(rec, "type", None) != 1:
                            continue
                        addr_bytes = getattr(rec, "address", None)
                        if not isinstance(addr_bytes, (bytes, bytearray)) or len(addr_bytes) != 4:
                            continue
                        ip_str = _valid_lan_ip(socket.inet_ntoa(bytes(addr_bytes)))
                        if not ip_str:
                            continue
                        rec_name = _clean_hostname(str(getattr(rec, "name", "")).rstrip("."))
                        if rec_name:
                            _merge_hint(by_ip, ip_str, {"hostname": rec_name})
        except Exception as err:
            _LOGGER.debug("HA zeroconf cache hint collection failed: %s", err)

        return {"by_mac": by_mac, "by_ip": by_ip}

    async def _async_update_data(self) -> dict[str, Any]:
        session = async_get_clientsession(self.hass, verify_ssl=False)
        ha_hints = await self._async_collect_ha_hints()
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
            ha_hints=ha_hints,
        )

        cache_blob = result.pop("_cache", {})
        if cache_blob.get("hw"):
            self._hw_cache = cache_blob["hw"]
        if cache_blob.get("nvr"):
            self._nvr_cache = cache_blob["nvr"]
        if cache_blob.get("pve"):
            self._pve_cache = cache_blob["pve"]

        # Update ring buffer, stabilize discovered names across hiccups, and fire offline/online transitions
        for ip, dev in result["devices"].items():
            prev_meta = self._known_meta.get(ip, {})
            if not dev.get("hostname") and prev_meta.get("hostname"):
                dev["hostname"] = prev_meta["hostname"]
            if not dev.get("mac") and prev_meta.get("mac"):
                dev["mac"] = prev_meta["mac"]
            if dev.get("name") == ip and prev_meta.get("name") and prev_meta["name"] != ip:
                dev["name"] = prev_meta["name"]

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
                if prev is True and not online and (dev.get("pinned") or dev["category"] in ("network", "bridge", "server", "nas", "nvr", "camera")):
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

        # Persistent new-device detection across HA restarts
        newly_discovered = await self.store.async_record_scan_devices(
            result["devices"], result["last_scan"]
        )
        new_devices, recent_joins = self.store.annotate_devices_and_summaries(result["devices"])

        for nd in newly_discovered:
            self.hass.bus.async_fire(
                f"{DOMAIN}_new_device",
                {
                    "ip": nd["ip"],
                    "name": nd["name"],
                    "mac": nd.get("mac", ""),
                    "category": nd.get("category", "client"),
                    "first_seen": nd.get("first_seen"),
                },
            )

        if newly_discovered:
            self._sync_new_device_notification(new_devices, has_fresh_join=True)
        elif not new_devices:
            self._sync_new_device_notification([], has_fresh_join=False)

        self._baseline_done = True
        result["gateway"] = self.gateway
        result["zones"] = self.store.zones
        result["groups"] = self.store.groups
        result["new_devices"] = new_devices
        result["recent_joins"] = recent_joins
        return result
