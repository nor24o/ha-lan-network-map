"""Persistent topology and known-device storage for LAN Network Map."""
from __future__ import annotations

import ipaddress
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store

from .const import DEFAULT_GROUPS, DEFAULT_ZONES, STORAGE_KEY, STORAGE_VERSION


def _device_identity_key(ip: str, mac: str) -> str:
    clean_mac = str(mac or "").strip().lower()
    if clean_mac and clean_mac != "00:00:00:00:00:00":
        return f"mac:{clean_mac}"
    return f"ip:{ip}"


class TopologyStore:
    """Manage user-defined devices, parent links, custom groups, IP zones, and known/new devices."""

    def __init__(self, hass: HomeAssistant) -> None:
        self._store: Store[dict[str, Any]] = Store(hass, STORAGE_VERSION, STORAGE_KEY)
        self._data: dict[str, Any] = {
            "devices": {},
            "zones": list(DEFAULT_ZONES),
            "groups": list(DEFAULT_GROUPS),
            "baseline_recorded": False,
            "known_devices": {},
        }

    async def async_load(self) -> dict[str, Any]:
        """Load stored topology data."""
        loaded = await self._store.async_load()
        if isinstance(loaded, dict):
            devices = loaded.get("devices")
            zones = loaded.get("zones")
            # Preserve an intentionally empty groups list instead of resetting defaults on restart
            has_groups_key = "groups" in loaded and isinstance(loaded.get("groups"), list)
            known = loaded.get("known_devices")
            self._data = {
                "devices": devices if isinstance(devices, dict) else {},
                "zones": zones if isinstance(zones, list) and zones else list(DEFAULT_ZONES),
                "groups": loaded["groups"] if has_groups_key else list(DEFAULT_GROUPS),
                "baseline_recorded": bool(loaded.get("baseline_recorded", False)),
                "known_devices": known if isinstance(known, dict) else {},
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

    @property
    def groups(self) -> list[dict[str, Any]]:
        """Return user-defined custom location/functional groups."""
        return self._data["groups"]

    @property
    def known_devices(self) -> dict[str, dict[str, Any]]:
        """Return persistent registry of known/seen devices keyed by MAC or IP."""
        return self._data["known_devices"]

    async def async_save(self) -> None:
        """Persist current topology to .storage."""
        await self._store.async_save(self._data)

    def _find_known_key(self, ip: str, mac: str = "") -> str | None:
        known: dict[str, dict[str, Any]] = self._data["known_devices"]
        clean_mac = str(mac or "").strip().lower()
        if clean_mac and f"mac:{clean_mac}" in known:
            return f"mac:{clean_mac}"
        if ip and f"ip:{ip}" in known:
            return f"ip:{ip}"
        if ip:
            for k, entry in known.items():
                if entry.get("ip") == ip:
                    return k
        return None

    async def async_record_scan_devices(
        self,
        devices: dict[str, dict[str, Any]],
        now_iso: str,
    ) -> list[dict[str, Any]]:
        """Track discovered devices across restarts and return newly joined ones."""
        known: dict[str, dict[str, Any]] = self._data.setdefault("known_devices", {})
        baseline_done = bool(self._data.get("baseline_recorded", False))
        dirty = False
        newly_discovered: list[dict[str, Any]] = []

        if not baseline_done:
            # First scan (or first upgrade): record all currently present/stored devices as known
            for ip, dev in devices.items():
                mac = (dev.get("mac") or "").strip().lower()
                key = _device_identity_key(ip, mac)
                known[key] = {
                    "key": key,
                    "ip": ip,
                    "mac": mac,
                    "name": dev.get("name") or ip,
                    "hostname": dev.get("hostname") or "",
                    "category": dev.get("category") or "client",
                    "first_seen": now_iso,
                    "last_seen": dev.get("last_seen") or now_iso,
                    "acknowledged": True,
                    "is_baseline": True,
                }
            self._data["baseline_recorded"] = True
            await self.async_save()
            return []

        for ip, dev in devices.items():
            mac = (dev.get("mac") or "").strip().lower()
            online = bool(dev.get("online"))
            managed = ip in self._data["devices"]
            key = _device_identity_key(ip, mac)
            ip_key = f"ip:{ip}"

            existing = known.get(key)
            # If device was previously tracked only by IP and now we have its MAC, migrate silently
            if existing is None and mac and ip_key in known:
                migrated = dict(known.pop(ip_key))
                migrated["key"] = key
                migrated["mac"] = mac
                known[key] = migrated
                existing = migrated
                dirty = True

            if existing is None:
                # Only trigger a new-device alert once the device is actually seen online (or managed)
                if not online and not managed:
                    continue
                entry = {
                    "key": key,
                    "ip": ip,
                    "mac": mac,
                    "name": dev.get("name") or ip,
                    "hostname": dev.get("hostname") or "",
                    "category": dev.get("category") or "client",
                    "first_seen": now_iso,
                    "last_seen": now_iso,
                    "acknowledged": managed,
                    "is_baseline": False,
                }
                known[key] = entry
                dirty = True
                if not managed:
                    newly_discovered.append(dict(entry))
            else:
                # Update volatile fields only when meaningful changes happen (avoid SD-card churn)
                new_name = dev.get("name") or ip
                new_cat = dev.get("category") or existing.get("category", "client")
                new_host = dev.get("hostname") or existing.get("hostname", "")
                if existing.get("ip") != ip:
                    existing["ip"] = ip
                    dirty = True
                if new_name != ip and existing.get("name") != new_name:
                    existing["name"] = new_name
                    dirty = True
                if new_host and existing.get("hostname") != new_host:
                    existing["hostname"] = new_host
                    dirty = True
                if existing.get("category") != new_cat:
                    existing["category"] = new_cat
                    dirty = True
                if managed and not existing.get("acknowledged"):
                    existing["acknowledged"] = True
                    dirty = True
                if online:
                    existing["last_seen"] = now_iso

        if dirty:
            await self.async_save()
        return newly_discovered

    def annotate_devices_and_summaries(
        self,
        devices: dict[str, dict[str, Any]],
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """Attach is_new / first_seen / known_key to devices and build (new_devices, recent_joins)."""
        known: dict[str, dict[str, Any]] = self._data.get("known_devices", {})

        for ip, dev in devices.items():
            k = self._find_known_key(ip, dev.get("mac", ""))
            entry = known.get(k) if k else None
            if entry:
                dev["known_key"] = k
                dev["first_seen"] = entry.get("first_seen")
                dev["is_new"] = not bool(entry.get("acknowledged", True))
            else:
                dev["known_key"] = _device_identity_key(ip, dev.get("mac", ""))
                dev["first_seen"] = None
                dev["is_new"] = False

        new_list: list[dict[str, Any]] = []
        recent_list: list[dict[str, Any]] = []

        for k, entry in known.items():
            ip = entry.get("ip", "")
            live = devices.get(ip, {})
            summary = {
                "key": k,
                "ip": ip,
                "mac": live.get("mac") or entry.get("mac", ""),
                "name": live.get("name") or entry.get("name") or ip,
                "hostname": live.get("hostname") or entry.get("hostname", ""),
                "category": live.get("category") or entry.get("category", "client"),
                "role": live.get("role", ""),
                "online": bool(live.get("online", False)),
                "first_seen": entry.get("first_seen"),
                "last_seen": live.get("last_seen") or entry.get("last_seen"),
                "acknowledged": bool(entry.get("acknowledged", True)),
            }
            if not summary["acknowledged"]:
                new_list.append(summary)
            if not entry.get("is_baseline", False):
                recent_list.append(summary)

        new_list.sort(key=lambda x: x.get("first_seen") or "", reverse=True)
        recent_list.sort(key=lambda x: x.get("first_seen") or "", reverse=True)
        return new_list, recent_list[:25]

    async def async_acknowledge_new(self, key: str = "", ip: str = "", ack_all: bool = False) -> int:
        """Mark one or all unacknowledged new devices as known."""
        known: dict[str, dict[str, Any]] = self._data.get("known_devices", {})
        changed = 0
        if ack_all or (not key and not ip):
            for entry in known.values():
                if not entry.get("acknowledged", True):
                    entry["acknowledged"] = True
                    changed += 1
        else:
            target_key = key if key in known else self._find_known_key(ip)
            if target_key and target_key in known and not known[target_key].get("acknowledged", True):
                known[target_key]["acknowledged"] = True
                changed = 1
        if changed:
            await self.async_save()
        return changed

    async def async_upsert_device(self, device: dict[str, Any], old_ip: str | None = None) -> dict[str, Any]:
        """Insert or update a device entry keyed by IP (with optional IP migration)."""
        ip = str(device.get("ip", "")).strip()
        if not ip:
            raise ValueError("Device IP is required")
        try:
            ipaddress.IPv4Address(ip)
        except ValueError as err:
            raise ValueError(f"Invalid IPv4 address: {ip}") from err

        old_key = str(old_ip or "").strip()
        existing = self._data["devices"].get(ip) or (
            self._data["devices"].get(old_key, {}) if old_key and old_key != ip else {}
        )

        raw_name = str(device.get("name", existing.get("name", ""))).strip()
        # Don't freeze a bare IP as a custom name override — allow auto-discovery to fill it in
        stored_name = "" if raw_name == ip else raw_name

        ch_raw = device.get("channel", existing.get("channel"))
        channel: int | None = None
        if ch_raw is not None and str(ch_raw).strip() != "":
            try:
                ch_int = int(ch_raw)
                if 1 <= ch_int <= 64:
                    channel = ch_int
            except (TypeError, ValueError):
                channel = None

        merged = {
            "ip": ip,
            "name": stored_name,
            "hostname": str(device.get("hostname", existing.get("hostname", ""))).strip(),
            "mac": str(device.get("mac", existing.get("mac", ""))).strip().lower(),
            "category": str(device.get("category", existing.get("category", "client"))).strip().lower() or "client",
            "role": str(device.get("role", existing.get("role", ""))).strip(),
            "parent_ip": str(device.get("parent_ip", existing.get("parent_ip", ""))).strip(),
            "group_id": str(device.get("group_id", existing.get("group_id", ""))).strip(),
            "ip_mode": str(device.get("ip_mode", existing.get("ip_mode", "static"))).strip().lower() or "static",
            "channel": channel,
            "web_url": str(device.get("web_url", existing.get("web_url", ""))).strip(),
            "notes": str(device.get("notes", existing.get("notes", ""))).strip(),
            "pinned": bool(device.get("pinned", existing.get("pinned", True))),
        }
        if merged["parent_ip"] == ip:
            merged["parent_ip"] = ""

        if old_key and old_key != ip and old_key in self._data["devices"]:
            del self._data["devices"][old_key]
            # Repoint children whose parent_ip pointed to the migrated IP
            for dev in self._data["devices"].values():
                if dev.get("parent_ip") == old_key:
                    dev["parent_ip"] = ip

        # Saving/naming a device automatically acknowledges it as known
        k = self._find_known_key(ip, merged["mac"])
        if k and k in self._data["known_devices"]:
            self._data["known_devices"][k]["acknowledged"] = True
            if merged["name"]:
                self._data["known_devices"][k]["name"] = merged["name"]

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
        seen: set[str] = set()
        for idx, z in enumerate(zones):
            name = str(z.get("name") or "").strip()
            if not name:
                continue
            start = max(1, min(254, int(z.get("start", 1))))
            end = max(1, min(254, int(z.get("end", 254))))
            if start > end:
                start, end = end, start
            zid = str(z.get("id") or "").strip().lower()
            if not zid:
                zid = "".join(ch if ch.isalnum() else "_" for ch in name.lower()).strip("_") or f"zone_{idx}"
            if zid in seen:
                zid = f"{zid}_{idx}"
            seen.add(zid)
            cleaned.append(
                {
                    "id": zid,
                    "name": name,
                    "start": start,
                    "end": end,
                    "color": str(z.get("color") or "#64748b"),
                }
            )
        self._data["zones"] = cleaned or list(DEFAULT_ZONES)
        await self.async_save()
        return self._data["zones"]

    async def async_set_groups(self, groups: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Replace custom group/location definitions and clean up deleted group references."""
        cleaned: list[dict[str, Any]] = []
        seen: set[str] = set()
        for idx, g in enumerate(groups):
            name = str(g.get("name") or "").strip()
            if not name:
                continue
            gid = str(g.get("id") or "").strip().lower()
            if not gid:
                gid = "".join(ch if ch.isalnum() else "_" for ch in name.lower()).strip("_") or f"group_{idx}"
            if gid in seen:
                gid = f"{gid}_{idx}"
            seen.add(gid)
            cleaned.append(
                {
                    "id": gid,
                    "name": name,
                    "color": str(g.get("color") or "#0284c7"),
                }
            )
        self._data["groups"] = cleaned
        for dev in self._data["devices"].values():
            if dev.get("group_id") and dev["group_id"] not in seen:
                dev["group_id"] = ""
        await self.async_save()
        return self._data["groups"]

    async def async_import_topology(self, payload: dict[str, Any], replace: bool = False) -> dict[str, Any]:
        """Import a topology JSON object containing devices and optional zones/groups."""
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
                try:
                    ipaddress.IPv4Address(ip)
                except ValueError:
                    continue
                raw_name = str(dev.get("name", "")).strip()
                self._data["devices"][ip] = {
                    "ip": ip,
                    "name": "" if raw_name == ip else raw_name,
                    "hostname": str(dev.get("hostname", "")).strip(),
                    "mac": str(dev.get("mac", "")).strip().lower(),
                    "category": str(dev.get("category", "client")).strip().lower() or "client",
                    "role": str(dev.get("role", "")).strip(),
                    "parent_ip": str(dev.get("parent_ip", "")).strip(),
                    "group_id": str(dev.get("group_id", "")).strip(),
                    "ip_mode": str(dev.get("ip_mode", "static")).strip().lower() or "static",
                    "channel": dev.get("channel"),
                    "web_url": str(dev.get("web_url", "")).strip(),
                    "notes": str(dev.get("notes", "")).strip(),
                    "pinned": bool(dev.get("pinned", True)),
                }

        if isinstance(payload.get("groups"), list):
            await self.async_set_groups(payload["groups"])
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
            "groups": list(self._data["groups"]),
            "devices": list(self._data["devices"].values()),
        }
