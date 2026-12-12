"""Async LAN scanner with optional Huawei ONT and Dahua NVR enrichment."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import ipaddress
import logging
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import aiohttp

_LOGGER = logging.getLogger(__name__)

_PING_RTT_RE = re.compile(r"time[=<]\s*([0-9]+(?:\.[0-9]+)?)\s*ms", re.IGNORECASE)
_USER_DEV_RE = re.compile(
    r'new USERDevice\("[^"]+","([^"]*)","([^"]*)","([^"]*)","([^"]*)","([^"]*)","([^"]*)","([^"]*)","([^"]*)","([^"]*)"'
)
_DHCP_MAIN_RE = re.compile(
    r'new dhcpmainst\("[^"]+","(\d+)","([^"]+)","([^"]+)","([^"]+)"'
)
_DHCP_STATIC_RE = re.compile(
    r'new stDhcp\("[^"]*\.(\d+)","(\d+)","([^"]+)","([^"]+)"\)'
)


def _unescape_hw(text: str) -> str:
    return (
        text.replace("\\x2e", ".")
        .replace("\\x3a", ":")
        .replace("\\x2d", "-")
        .replace("\\x5f", "_")
        .replace("\\x20", " ")
    )


async def async_ping_host(ip: str, timeout: float = 1.0) -> tuple[bool, float | None]:
    """Ping a single IP using system ping binary, returning (online, rtt_ms)."""
    start = time.monotonic()
    cmd = ["ping", "-c", "1", "-W", str(max(1, int(timeout))), ip]
    if os.name == "nt":
        cmd = ["ping", "-n", "1", "-w", str(int(timeout * 1000)), ip]
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout + 1.5)
        if proc.returncode == 0:
            text = stdout.decode(errors="ignore")
            m = _PING_RTT_RE.search(text)
            rtt = round(float(m.group(1)), 1) if m else round((time.monotonic() - start) * 1000, 1)
            return True, rtt
    except Exception:
        pass
    return False, None


async def async_tcp_probe(ip: str, ports: tuple[int, ...] = (80, 443, 554, 22, 8123)) -> tuple[bool, float | None]:
    """Fallback TCP check for devices that block ICMP."""
    for port in ports:
        start = time.monotonic()
        try:
            reader, writer = await asyncio.wait_for(asyncio.open_connection(ip, port), timeout=0.6)
            rtt = round((time.monotonic() - start) * 1000, 1)
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
            return True, rtt
        except Exception:
            continue
    return False, None


def read_linux_arp_table() -> dict[str, str]:
    """Read kernel ARP table on Linux/HAOS without needing external binaries."""
    arp_map: dict[str, str] = {}
    arp_path = Path("/proc/net/arp")
    if not arp_path.exists():
        return arp_map
    try:
        lines = arp_path.read_text(encoding="utf-8", errors="ignore").splitlines()[1:]
        for line in lines:
            parts = line.split()
            if len(parts) >= 4:
                ip, flags, mac = parts[0], parts[2], parts[3].lower()
                if flags != "0x0" and mac != "00:00:00:00:00:00":
                    arp_map[ip] = mac
    except Exception as err:
        _LOGGER.debug("Failed reading /proc/net/arp: %s", err)
    return arp_map


async def async_poll_huawei(
    session: aiohttp.ClientSession,
    host: str,
    username: str,
    password: str,
) -> dict[str, Any]:
    """Poll Huawei HG8xxx ONT for LAN devices, hostnames, DHCP pool, and static leases."""
    result: dict[str, Any] = {
        "ok": False,
        "devices": {},
        "dhcp_pool": None,
        "reservations": {},
    }
    if not host or not username or not password:
        return result

    base = f"http://{host}"
    timeout = aiohttp.ClientTimeout(total=6)
    jar = aiohttp.CookieJar(unsafe=True)
    try:
        async with aiohttp.ClientSession(cookie_jar=jar, timeout=timeout) as hw_sess:
            headers = {"Cookie": "body:Language:english:id=-1"}
            async with hw_sess.get(f"{base}/asp/GetRandCount.asp", headers=headers) as r:
                if r.status != 200:
                    return result
                rand_token = (await r.text()).strip()

            b64_pw = base64.b64encode(password.encode("utf-8")).decode("ascii")
            form = {
                "UserName": username,
                "PassWord": b64_pw,
                "Language": "english",
                "x.X_HW_Token": rand_token,
            }
            async with hw_sess.post(f"{base}/login.cgi", data=form, headers=headers) as lr:
                if lr.status != 200:
                    return result

            # 1. LAN User Devices
            async with hw_sess.get(f"{base}/html/bbsp/common/GetLanUserDevInfo.asp") as ur:
                if ur.status == 200:
                    raw = _unescape_hw(await ur.text(errors="ignore"))
                    for m in _USER_DEV_RE.finditer(raw):
                        ip = m.group(1).strip()
                        if not ip or ip == "0.0.0.0":
                            continue
                        mac = m.group(2).strip().lower()
                        ip_type = m.group(4).strip()
                        vendor = m.group(5).strip()
                        status = m.group(6).strip()
                        hostname = m.group(9).strip()
                        existing = result["devices"].get(ip)
                        if not existing or (status == "Online" and existing.get("hw_status") != "Online"):
                            result["devices"][ip] = {
                                "ip": ip,
                                "mac": mac,
                                "ip_mode": ip_type.lower() if ip_type else "",
                                "hostname": hostname,
                                "vendor_hint": "" if vendor == "--" else vendor,
                                "hw_status": status,
                            }

            # 2. DHCP Pool Range
            async with hw_sess.get(f"{base}/html/bbsp/dhcpservercfg/dhcp2.asp") as dr:
                if dr.status == 200:
                    raw = _unescape_hw(await dr.text(errors="ignore"))
                    dm = _DHCP_MAIN_RE.search(raw)
                    if dm:
                        result["dhcp_pool"] = {
                            "enabled": dm.group(1) == "1",
                            "start": dm.group(2),
                            "end": dm.group(3),
                            "lease_seconds": int(dm.group(4)) if dm.group(4).isdigit() else 3600,
                        }

            # 3. DHCP Static Reservations
            async with hw_sess.get(f"{base}/html/bbsp/dhcpstatic/dhcpstatic.asp") as sr:
                if sr.status == 200:
                    raw = _unescape_hw(await sr.text(errors="ignore"))
                    for sm in _DHCP_STATIC_RE.finditer(raw):
                        ip = sm.group(3).strip()
                        mac = sm.group(4).strip().lower()
                        result["reservations"][ip] = mac

            result["ok"] = True
    except Exception as err:
        _LOGGER.debug("Huawei poll failed (%s): %s", host, err)

    return result


async def _digest_get(
    session: aiohttp.ClientSession,
    url: str,
    username: str,
    password: str,
    timeout: float = 5.0,
) -> str | None:
    """Perform an HTTP GET with RFC 2617 Digest Auth (pure stdlib MD5)."""
    t = aiohttp.ClientTimeout(total=timeout)
    try:
        async with session.get(url, timeout=t) as r1:
            if r1.status == 200:
                return await r1.text(errors="ignore")
            if r1.status != 401:
                return None
            www = r1.headers.get("WWW-Authenticate", "")
            if not www.lower().startswith("digest"):
                return None

        def _extract(key: str) -> str:
            m = re.search(rf'{key}="([^"]+)"', www)
            if m:
                return m.group(1)
            m2 = re.search(rf"{key}=([^,\s]+)", www)
            return m2.group(1) if m2 else ""

        realm = _extract("realm")
        nonce = _extract("nonce")
        qop = _extract("qop")
        opaque = _extract("opaque")
        uri = "/" + url.split("://", 1)[1].split("/", 1)[1]

        ha1 = hashlib.md5(f"{username}:{realm}:{password}".encode()).hexdigest()
        ha2 = hashlib.md5(f"GET:{uri}".encode()).hexdigest()
        cnonce = hashlib.md5(str(time.time()).encode()).hexdigest()[:16]
        nc = "00000001"

        if qop:
            qop_val = "auth" if "auth" in qop else qop.split(",")[0]
            resp_hash = hashlib.md5(f"{ha1}:{nonce}:{nc}:{cnonce}:{qop_val}:{ha2}".encode()).hexdigest()
            auth = (
                f'Digest username="{username}", realm="{realm}", nonce="{nonce}", '
                f'uri="{uri}", qop={qop_val}, nc={nc}, cnonce="{cnonce}", response="{resp_hash}"'
            )
        else:
            resp_hash = hashlib.md5(f"{ha1}:{nonce}:{ha2}".encode()).hexdigest()
            auth = (
                f'Digest username="{username}", realm="{realm}", nonce="{nonce}", '
                f'uri="{uri}", response="{resp_hash}"'
            )
        if opaque:
            auth += f', opaque="{opaque}"'

        async with session.get(url, headers={"Authorization": auth}, timeout=t) as r2:
            if r2.status == 200:
                return await r2.text(errors="ignore")
    except Exception as err:
        _LOGGER.debug("Digest GET failed for %s: %s", url, err)
    return None


async def async_poll_dahua_nvr(
    session: aiohttp.ClientSession,
    host: str,
    username: str,
    password: str,
) -> dict[str, Any]:
    """Poll Dahua NVR for camera channels, titles, and IP mappings."""
    result: dict[str, Any] = {"ok": False, "channels": {}, "by_ip": {}}
    if not host or not username or not password:
        return result

    base = f"http://{host}"
    titles_raw = await _digest_get(
        session,
        f"{base}/cgi-bin/configManager.cgi?action=getConfig&name=ChannelTitle",
        username,
        password,
    )
    remote_raw = await _digest_get(
        session,
        f"{base}/cgi-bin/configManager.cgi?action=getConfig&name=RemoteDevice",
        username,
        password,
    )
    if not titles_raw and not remote_raw:
        return result

    titles: dict[int, str] = {}
    if titles_raw:
        for line in titles_raw.splitlines():
            m = re.match(r"table\.ChannelTitle\[(\d+)\]\.Name=(.+)", line.strip())
            if m:
                titles[int(m.group(1)) + 1] = m.group(2).strip()

    remotes: dict[int, dict[str, Any]] = {}
    if remote_raw:
        for line in remote_raw.splitlines():
            m = re.match(
                r"table\.RemoteDevice\.uuid:System_CONFIG_NETCAMERA_INFO_(\d+)\.([^=]+)=(.*)",
                line.strip(),
            )
            if m:
                ch = int(m.group(1)) + 1
                key = m.group(2).strip()
                val = m.group(3).strip()
                remotes.setdefault(ch, {"channel": ch})[key] = val

    for ch, info in remotes.items():
        ip = info.get("Address", "")
        if not ip or ip == "192.168.0.0":
            continue
        cam_name = titles.get(ch) or info.get("VideoInputs[0].Name") or f"Camera {ch}"
        model = info.get("Name", "")
        entry = {
            "channel": ch,
            "ip": ip,
            "name": cam_name,
            "model": model,
            "enabled": info.get("Enable", "true").lower() == "true",
        }
        result["channels"][ch] = entry
        result["by_ip"][ip] = entry

    result["ok"] = True
    return result


async def async_scan_network(
    session: aiohttp.ClientSession,
    subnet_cidr: str,
    stored_devices: dict[str, dict[str, Any]],
    auto_discover: bool = True,
    huawei_cfg: tuple[str, str, str] | None = None,
    nvr_cfg: tuple[str, str, str] | None = None,
) -> dict[str, Any]:
    """Run a full async LAN scan and return normalized network state."""
    now_iso = datetime.now(timezone.utc).isoformat()

    hw_task = (
        async_poll_huawei(session, *huawei_cfg)
        if huawei_cfg and all(huawei_cfg)
        else asyncio.sleep(0, result={"ok": False, "devices": {}, "dhcp_pool": None, "reservations": {}})
    )
    nvr_task = (
        async_poll_dahua_nvr(session, *nvr_cfg)
        if nvr_cfg and all(nvr_cfg)
        else asyncio.sleep(0, result={"ok": False, "channels": {}, "by_ip": {}})
    )
    hw_data, nvr_data = await asyncio.gather(hw_task, nvr_task)

    # Determine IPs to ping
    target_ips: set[str] = set(stored_devices.keys())
    target_ips.update(hw_data.get("devices", {}).keys())
    target_ips.update(hw_data.get("reservations", {}).keys())
    target_ips.update(nvr_data.get("by_ip", {}).keys())

    if auto_discover:
        try:
            net = ipaddress.ip_network(subnet_cidr, strict=False)
            if net.num_addresses <= 512:
                for host in net.hosts():
                    target_ips.add(str(host))
        except ValueError:
            pass

    # Concurrent ping sweep with semaphore
    sem = asyncio.Semaphore(48)

    async def _probe(ip: str) -> tuple[str, bool, float | None]:
        async with sem:
            online, rtt = await async_ping_host(ip, timeout=1.0)
            if not online and (ip in stored_devices or ip in nvr_data.get("by_ip", {})):
                online, rtt = await async_tcp_probe(ip)
            return ip, online, rtt

    probe_results = await asyncio.gather(*[_probe(ip) for ip in target_ips])
    live_map: dict[str, tuple[bool, float | None]] = {
        ip: (online, rtt) for ip, online, rtt in probe_results
    }

    arp_map = read_linux_arp_table()

    # Build unified device list (only include stored, router-known, NVR-known, ARP-known, or online IPs)
    interesting_ips = (
        set(stored_devices.keys())
        | set(hw_data.get("devices", {}).keys())
        | set(hw_data.get("reservations", {}).keys())
        | set(nvr_data.get("by_ip", {}).keys())
        | set(arp_map.keys())
        | {ip for ip, (on, _) in live_map.items() if on}
    )

    devices: dict[str, dict[str, Any]] = {}
    for ip in interesting_ips:
        stored = stored_devices.get(ip, {})
        hw_dev = hw_data.get("devices", {}).get(ip, {})
        nvr_cam = nvr_data.get("by_ip", {}).get(ip, {})
        online, rtt = live_map.get(ip, (False, None))

        mac = stored.get("mac") or hw_dev.get("mac") or hw_data.get("reservations", {}).get(ip, "") or arp_map.get(ip, "")
        hostname = stored.get("hostname") or hw_dev.get("hostname") or ""
        name = stored.get("name") or nvr_cam.get("name") or hostname or ip
        category = stored.get("category") or ("camera" if nvr_cam else "client")
        role = stored.get("role") or (
            f"Ch {nvr_cam['channel']} · {nvr_cam.get('model', '')}".strip(" ·")
            if nvr_cam
            else hw_dev.get("vendor_hint", "")
        )

        ip_mode = stored.get("ip_mode") or (
            "reserved" if ip in hw_data.get("reservations", {}) else hw_dev.get("ip_mode") or "dhcp"
        )

        devices[ip] = {
            "ip": ip,
            "name": name,
            "hostname": hostname,
            "mac": mac,
            "category": category,
            "role": role,
            "parent_ip": stored.get("parent_ip", ""),
            "ip_mode": ip_mode,
            "channel": stored.get("channel") or nvr_cam.get("channel"),
            "web_url": stored.get("web_url") or (f"http://{ip}" if category in ("network", "server", "nvr", "camera") else ""),
            "notes": stored.get("notes", ""),
            "pinned": bool(stored.get("pinned", False)),
            "managed": ip in stored_devices,
            "online": online,
            "latency_ms": rtt,
            "last_seen": now_iso if online else stored.get("last_seen"),
        }

    return {
        "last_scan": now_iso,
        "subnet": subnet_cidr,
        "devices": devices,
        "dhcp_pool": hw_data.get("dhcp_pool"),
        "reservations": hw_data.get("reservations", {}),
        "huawei_ok": hw_data.get("ok", False),
        "nvr_ok": nvr_data.get("ok", False),
        "nvr_channels": nvr_data.get("channels", {}),
    }
