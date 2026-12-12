"""Async LAN scanner with auto-classification, Huawei ONT, and Dahua NVR pollers."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import ipaddress
import logging
import os
import re
import socket
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import aiohttp

_LOGGER = logging.getLogger(__name__)

# 15-minute in-memory fingerprint cache so background polls don't port-scan every minute
_FP_CACHE: dict[str, tuple[float, list[int], str, str]] = {}
_FP_TTL_SECONDS = 900.0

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
_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)

_BAD_TITLES = {
    "",
    "index",
    "error",
    "401 unauthorized",
    "403 forbidden",
    "404 not found",
    "unauthorized",
    "forbidden",
    "login incorrect",
    "login",
    "document error: unauthorized",
    "waiting...",
}

# Public IEEE vendor OUI prefixes (first 3 bytes lowercase)
_OUI_MAP: dict[str, tuple[str, str]] = {
    "34:0a:98": ("network", "Huawei Router"),
    "00:06:f6": ("network", "Cisco Access Point / Switch"),
    "00:1b:d5": ("network", "Cisco Network"),
    "f4:cf:e2": ("network", "Cisco Network"),
    "e8:48:b8": ("network", "TP-Link AP / Mesh"),
    "10:fe:ed": ("network", "TP-Link Router / AP"),
    "c0:06:c3": ("network", "TP-Link Deco / AP"),
    "e8:94:f6": ("network", "TP-Link / DD-WRT AP"),
    "50:c7:bf": ("network", "TP-Link Network"),
    "b0:be:76": ("network", "TP-Link Network"),
    "b0:6e:bf": ("network", "ASUS Router / Bridge"),
    "2c:56:dc": ("network", "ASUS Router / Bridge"),
    "04:d4:c4": ("network", "ASUS Network"),
    "74:83:c2": ("network", "Ubiquiti UniFi"),
    "fc:ec:da": ("network", "Ubiquiti UniFi"),
    "80:2a:a8": ("network", "Ubiquiti UniFi"),
    "48:8f:5a": ("network", "MikroTik Router"),
    "d4:ca:6d": ("network", "MikroTik Router"),
    "64:d1:54": ("network", "MikroTik Router"),
    "bc:24:11": ("vm", "Proxmox VM / LXC"),
    "6c:4b:90": ("server", "Server / Host"),
    "b4:45:06": ("server", "Dell Server / NAS"),
    "3c:2a:f4": ("printer", "Brother Printer"),
    "b8:27:eb": ("server", "Raspberry Pi"),
    "dc:a6:32": ("server", "Raspberry Pi"),
    "e4:5f:01": ("server", "Raspberry Pi"),
    "2c:cf:67": ("server", "Raspberry Pi"),
    "e4:24:6c": ("nvr", "Dahua NVR / Recorder"),
    "44:19:b6": ("camera", "Hikvision IP Camera"),
    "2c:a5:9c": ("camera", "Hikvision IP Camera"),
    "c4:2f:90": ("camera", "Hikvision IP Camera"),
    "c0:56:e3": ("camera", "Hikvision IP Camera"),
    "48:ea:63": ("camera", "Tiandy / ONVIF Camera"),
    "c4:5b:be": ("iot", "Espressif ESP"),
    "30:83:98": ("iot", "Espressif ESP"),
    "8c:ce:4e": ("iot", "Espressif ESP"),
    "48:3f:da": ("iot", "Espressif ESP"),
    "08:a6:f7": ("iot", "Espressif ESP"),
    "e8:db:84": ("iot", "Espressif ESP"),
    "20:6e:f1": ("iot", "Espressif ESP"),
    "2c:f4:32": ("iot", "Espressif ESP"),
    "98:88:e0": ("iot", "Espressif ESP32"),
    "3c:71:bf": ("iot", "Espressif ESP"),
    "a0:20:a6": ("iot", "Espressif ESP"),
    "a8:80:55": ("iot", "Tuya / OpenBeken IoT"),
    "d8:c8:0c": ("iot", "Tuya Smart Device"),
    "00:f6:20": ("media", "Google / Nest Speaker"),
    "50:f5:da": ("media", "Amazon Echo / Fire"),
    "a0:6f:aa": ("media", "LG Smart TV"),
}


def _unescape_hw(text: str) -> str:
    return (
        text.replace("\\x2e", ".")
        .replace("\\x3a", ":")
        .replace("\\x2d", "-")
        .replace("\\x5f", "_")
        .replace("\\x20", " ")
    )


def _clean_title(title: str) -> str:
    t = re.sub(r"\s+", " ", title or "").strip()
    tl = t.lower()
    if tl in _BAD_TITLES or tl.startswith("401 ") or tl.startswith("403 ") or tl.startswith("404 "):
        return ""
    t = re.sub(r"\s*-\s*LuCI$", "", t, flags=re.IGNORECASE).strip()
    t = re.sub(r"\s*\(build\s+\d+\)\s*-\s*Info$", "", t, flags=re.IGNORECASE).strip()
    return t


def _ip_in_range(ip: str, start: str, end: str) -> bool:
    try:
        v = int(ipaddress.IPv4Address(ip))
        return int(ipaddress.IPv4Address(start)) <= v <= int(ipaddress.IPv4Address(end))
    except ValueError:
        return False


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


async def async_ping_burst(ip: str, count: int = 5) -> dict[str, Any]:
    """On-demand multi-packet ping test (only runs when user clicks Ping Test)."""
    samples: list[float | None] = []
    for _ in range(max(1, min(count, 10))):
        ok, rtt = await async_ping_host(ip, timeout=1.0)
        samples.append(rtt if ok else None)
    ok_vals = [x for x in samples if x is not None]
    loss = round((len(samples) - len(ok_vals)) / len(samples) * 100, 1)
    return {
        "ip": ip,
        "sent": len(samples),
        "received": len(ok_vals),
        "loss_pct": loss,
        "min_ms": min(ok_vals) if ok_vals else None,
        "avg_ms": round(sum(ok_vals) / len(ok_vals), 1) if ok_vals else None,
        "max_ms": max(ok_vals) if ok_vals else None,
        "samples": samples,
    }


def send_wake_on_lan(mac: str) -> bool:
    """Send a Wake-on-LAN magic packet over UDP broadcast port 9 (zero dependencies)."""
    clean = re.sub(r"[^0-9a-fA-F]", "", mac or "")
    if len(clean) != 12:
        return False
    packet = bytes.fromhex("FF" * 6 + clean * 16)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.sendto(packet, ("255.255.255.255", 9))
    return True


async def async_fetch_nvr_snapshot(
    session: aiohttp.ClientSession,
    host: str,
    username: str,
    password: str,
    channel: int,
) -> bytes | None:
    """On-demand single JPEG snapshot fetch from Dahua NVR (never polled in background)."""
    if not host or not username or not password:
        return None
    url = f"http://{host}/cgi-bin/snapshot.cgi?channel={int(channel)}"
    t = aiohttp.ClientTimeout(total=6)
    try:
        async with session.get(url, timeout=t) as r1:
            if r1.status == 200:
                return await r1.read()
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
        uri = f"/cgi-bin/snapshot.cgi?channel={int(channel)}"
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
            auth = f'Digest username="{username}", realm="{realm}", nonce="{nonce}", uri="{uri}", response="{resp_hash}"'
        if opaque:
            auth += f', opaque="{opaque}"'

        async with session.get(url, headers={"Authorization": auth}, timeout=t) as r2:
            if r2.status == 200:
                data = await r2.read()
                if len(data) > 500:
                    return data
    except Exception as err:
        _LOGGER.debug("NVR snapshot ch %s failed: %s", channel, err)
    return None


async def async_probe_ports(
    ip: str,
    ports: tuple[int, ...] = (53, 80, 81, 443, 554, 22, 8123, 9100, 6668, 8000, 8006, 8080, 3000, 9000, 8096, 21116),
) -> tuple[list[int], float | None]:
    """Quick concurrent TCP port probe for classification & ICMP fallback."""
    open_ports: list[int] = []
    best_rtt: float | None = None

    async def _try(port: int) -> None:
        nonlocal best_rtt
        start = time.monotonic()
        try:
            _, writer = await asyncio.wait_for(asyncio.open_connection(ip, port), timeout=0.5)
            rtt = round((time.monotonic() - start) * 1000, 1)
            open_ports.append(port)
            if best_rtt is None or rtt < best_rtt:
                best_rtt = rtt
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
        except Exception:
            pass

    await asyncio.gather(*[_try(p) for p in ports])
    return sorted(open_ports), best_rtt


async def async_grab_http_hint(session: aiohttp.ClientSession, ip: str, port: int = 80) -> tuple[str, str]:
    """Fetch HTTP Server header and clean <title> / auth realm for auto-identification."""
    try:
        t = aiohttp.ClientTimeout(total=1.5)
        async with session.get(f"http://{ip}:{port}/", timeout=t, allow_redirects=True) as resp:
            srv = resp.headers.get("Server", "").strip()
            realm = resp.headers.get("WWW-Authenticate", "").strip()
            body = await resp.text(errors="ignore")
            title = ""
            m = _TITLE_RE.search(body[:4096])
            if m:
                title = _clean_title(m.group(1))
            if not title and realm:
                rm = re.search(r'realm="([^"]+)"', realm)
                if rm:
                    title = _clean_title(rm.group(1))
            if not title and port == 80 and ("luci" in body.lower() or "openwrt" in body.lower() or resp.status in (200, 403)):
                try:
                    async with session.get(f"http://{ip}/cgi-bin/luci/", timeout=t) as lr:
                        lbody = await lr.text(errors="ignore")
                        lm = _TITLE_RE.search(lbody[:4096])
                        if lm:
                            title = _clean_title(lm.group(1))
                except Exception:
                    pass
            return srv, title
    except Exception:
        return "", ""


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
    host: str,
    username: str,
    password: str,
) -> dict[str, Any]:
    """Poll Huawei HG8xxx ONT with UTF-8 BOM stripping and DummyCookieJar."""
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
    try:
        async with aiohttp.ClientSession(
            cookie_jar=aiohttp.DummyCookieJar(), timeout=timeout
        ) as hw_sess:
            init_headers = {"Cookie": "body:Language:english:id=-1"}
            async with hw_sess.get(f"{base}/asp/GetRandCount.asp", headers=init_headers) as r:
                if r.status != 200:
                    return result
                raw_bytes = await r.read()
                # Strip UTF-8 BOM (EF BB BF) and any whitespace
                rand_token = raw_bytes.decode("utf-8-sig", errors="ignore").strip().lstrip("\ufeff")
                rand_token = re.sub(r"[^0-9a-fA-F]", "", rand_token)
                if not rand_token:
                    return result

            b64_pw = base64.b64encode(password.encode("utf-8")).decode("ascii")
            raw_body = f"UserName={username}&PassWord={b64_pw}&Language=english&x.X_HW_Token={rand_token}"
            post_headers = {
                "Cookie": "body:Language:english:id=-1",
                "Content-Type": "application/x-www-form-urlencoded",
            }
            async with hw_sess.post(f"{base}/login.cgi", data=raw_body, headers=post_headers) as lr:
                if lr.status != 200:
                    return result
                raw_cookies = lr.headers.getall("Set-Cookie", [])
                cookie_parts = [c.split(";", 1)[0].strip() for c in raw_cookies if c.strip()]
                if not cookie_parts:
                    _LOGGER.debug("Huawei login returned no Set-Cookie for %s", host)
                    return result
                auth_headers = {"Cookie": "; ".join(cookie_parts)}

            # 1. LAN User Devices
            async with hw_sess.get(
                f"{base}/html/bbsp/common/GetLanUserDevInfo.asp",
                headers=auth_headers,
            ) as ur:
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
            async with hw_sess.get(
                f"{base}/html/bbsp/dhcpservercfg/dhcp2.asp",
                headers=auth_headers,
            ) as dr:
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
            async with hw_sess.get(
                f"{base}/html/bbsp/dhcpstatic/dhcpstatic.asp",
                headers=auth_headers,
            ) as sr:
                if sr.status == 200:
                    raw = _unescape_hw(await sr.text(errors="ignore"))
                    for sm in _DHCP_STATIC_RE.finditer(raw):
                        ip = sm.group(3).strip()
                        mac = sm.group(4).strip().lower()
                        result["reservations"][ip] = mac

            if result["devices"] or result["dhcp_pool"] or result["reservations"]:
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


async def async_poll_proxmox(
    host: str,
    token_id: str,
    token_secret: str,
) -> dict[str, Any]:
    """Poll Proxmox VE API for VM & LXC names, VMIDs, MACs, and IPs."""
    result: dict[str, Any] = {"ok": False, "by_mac": {}, "by_ip": {}, "host_ip": ""}
    if not host or not token_id or not token_secret:
        return result

    host_clean = host.replace("https://", "").replace("http://", "").strip("/")
    host_ip = host_clean.split(":")[0]
    base = f"https://{host_clean}" if ":" in host_clean else f"https://{host_clean}:8006"
    result["host_ip"] = host_ip
    headers = {"Authorization": f"PVEAPIToken={token_id}={token_secret}"}
    timeout = aiohttp.ClientTimeout(total=8)

    try:
        async with aiohttp.ClientSession(timeout=timeout) as pve_sess:
            async with pve_sess.get(
                f"{base}/api2/json/cluster/resources?type=vm",
                headers=headers,
                ssl=False,
            ) as r:
                if r.status != 200:
                    _LOGGER.debug("Proxmox poll HTTP %s for %s", r.status, base)
                    return result
                payload = await r.json()

            vms = payload.get("data", []) if isinstance(payload, dict) else []
            mac_re = re.compile(r"([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})")
            ip_re = re.compile(r"\bip=([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)")

            async def _fetch_guest(vm: dict[str, Any]) -> None:
                node = vm.get("node")
                vmid = vm.get("vmid")
                vtype = vm.get("type")  # "lxc" or "qemu"
                vname = str(vm.get("name") or f"{vtype}-{vmid}")
                vstatus = str(vm.get("status") or "unknown")
                if not node or not vmid or vtype not in ("lxc", "qemu"):
                    return
                entry = {
                    "vmid": vmid,
                    "name": vname,
                    "type": vtype.upper(),
                    "status": vstatus,
                    "node": node,
                }
                try:
                    async with pve_sess.get(
                        f"{base}/api2/json/nodes/{node}/{vtype}/{vmid}/config",
                        headers=headers,
                        ssl=False,
                    ) as cr:
                        if cr.status == 200:
                            cfg = (await cr.json()).get("data", {})
                            for k, val in cfg.items():
                                if not k.startswith("net") or not isinstance(val, str):
                                    continue
                                for mm in mac_re.findall(val):
                                    result["by_mac"][mm.lower()] = entry
                                for im in ip_re.findall(val):
                                    result["by_ip"][im] = entry
                except Exception:
                    pass

            await asyncio.gather(*[_fetch_guest(vm) for vm in vms])
            result["ok"] = True
    except Exception as err:
        _LOGGER.debug("Proxmox poll failed (%s): %s", host, err)

    return result


def _auto_classify(
    ip: str,
    gateway_ip: str,
    nvr_host: str,
    mac: str,
    hostname: str,
    vendor_hint: str,
    nvr_cam: dict[str, Any],
    open_ports: list[int],
    http_srv: str,
    http_title: str,
) -> tuple[str, str, str]:
    """Return (category, auto_role, auto_name) using gateway, NVR, OUI, hostname, ports & HTTP hints."""
    if ip == gateway_ip:
        return "network", "Main Router / Gateway", http_title or "Main Router"
    if nvr_host and ip == nvr_host:
        return "nvr", "Dahua NVR / Recorder", "Dahua NVR"
    if nvr_cam:
        role = f"Ch {nvr_cam['channel']} · {nvr_cam.get('model', '')}".strip(" ·")
        return "camera", role, nvr_cam.get("name") or f"Camera {nvr_cam['channel']}"

    hl = f"{hostname} {vendor_hint} {http_srv} {http_title}".lower()
    oui = mac[:8].lower() if len(mac) >= 8 else ""

    if 8123 in open_ports or "home assistant" in hl:
        return "vm" if oui == "bc:24:11" or (len(mac) >= 2 and mac[1] in "26ae") else "server", "Home Assistant", "Home Assistant"
    if 8006 in open_ports or "proxmox" in hl:
        return "server", "Proxmox Host", hostname or "Proxmox"
    if any(k in hl for k in ("openmediavault", "synology", "truenas", "qnap", "unraid")):
        return "nas", http_title or "NAS / Storage", http_title or hostname or "NAS"
    if 21116 in open_ports or "rustdesk" in hl:
        return "vm" if oui == "bc:24:11" else "server", "RustDesk Server", hostname or "RustDesk Server"
    if 53 in open_ports and (3000 in open_ports or 80 in open_ports or 443 in open_ports):
        return "vm" if oui == "bc:24:11" else "server", http_title or "DNS / AdGuard Home", http_title or hostname or "AdGuard / DNS"
    if 81 in open_ports and ("nginx" in hl or "proxy" in hl or oui == "bc:24:11"):
        return "vm" if oui == "bc:24:11" else "server", http_title or "Nginx Proxy Manager", http_title or hostname or f"Proxy .{ip.split('.')[-1]}"
    if 9100 in open_ports or any(k in hl for k in ("brother", "laserjet", "epson", "canon printer", "printer")):
        return "printer", http_title or "Network Printer", http_title or hostname or "Printer"
    if 554 in open_ports or 8000 in open_ports or "app-webs" in hl or "ezipc" in hl:
        return "camera", "IP Camera", hostname or f"Camera .{ip.split('.')[-1]}"
    if 6668 in open_ports:
        return "iot", "Tuya Local IoT", hostname or f"Tuya .{ip.split('.')[-1]}"

    if any(k in hl for k in ("ap-link", "rt-ac", "openwrt", "padavan", "bridge", "repeater")) or oui in ("b0:6e:bf", "2c:56:dc"):
        label = http_title or hostname or _OUI_MAP.get(oui, ("bridge", "Wi-Fi Bridge"))[1]
        return "bridge", http_title or "Wi-Fi Bridge / Repeater", label

    if any(k in hl for k in ("cisco-ios", "cisco ap", "dd-wrt", "ddwrt", "luci", "tp-link", "wr841", "deco", "router webserver")):
        label = http_title or hostname or _OUI_MAP.get(oui, ("network", "Network AP"))[1]
        return "network", http_title or _OUI_MAP.get(oui, ("network", "Network Device"))[1], label

    if any(k in hl for k in ("google-home", "lgwebos", "chromecast", "appletv", "roku", "firetv", "sonos", "echo")):
        return "media", http_title or _OUI_MAP.get(oui, ("media", "Media / TV"))[1], hostname or http_title or "Media Device"
    if any(k in hl for k in ("esp", "wled", "openbk", "tasmota", "shelly", "tuya", "lwip", "bobcat", "lorahub", "relay", "powermeter", "staircase", "clock")):
        return "iot", http_title or "Smart Home / IoT", http_title or hostname or ip
    if oui == "bc:24:11":
        vm_name = http_title or hostname or f"VM / LXC .{ip.split('.')[-1]}"
        return "vm", f"Proxmox VM · {http_title}" if http_title else "Proxmox VM / LXC", vm_name
    if any(k in hl for k in ("meshcentral", "portainer", "grafana", "jellyfin", "plex", "docker")):
        return "vm", http_title or "Container / Service", http_title or hostname or ip
    if any(k in hl for k in ("msft", "desktop-", "win-", "laptop", "macbook")) or oui in ("58:ce:2a", "34:02:86"):
        return "pc", "PC / Workstation", hostname or f"PC .{ip.split('.')[-1]}"
    if any(k in hl for k in ("android-dhcp", "iphone", "ipad", "s23", "s20", "poco", "moto-", "galaxy", "pixel", "redmi")):
        return "phone", "Mobile / Phone", hostname or f"Phone .{ip.split('.')[-1]}"
    if any(k in hl for k in ("server", "nas", "ubuntu", "debian")):
        return "server", "Server / Host", hostname or ip

    if oui in _OUI_MAP:
        cat, role = _OUI_MAP[oui]
        return cat, role, hostname or http_title or role

    try:
        oct4 = int(ip.split(".")[-1])
        if 1 <= oct4 <= 15 and (80 in open_ports or 443 in open_ports or 22 in open_ports):
            return "network", "Network Device", hostname or http_title or f"Net .{oct4}"
    except ValueError:
        pass

    return "client", vendor_hint or "LAN Client", hostname or ip


def _resolve_ip_mode(
    ip: str,
    gateway_ip: str,
    nvr_host: str,
    category: str,
    stored: dict[str, Any],
    hw_dev: dict[str, Any],
    reservations: dict[str, str],
    dhcp_pool: dict[str, Any] | None,
) -> str:
    """Determine accurate IP assignment mode without falsely labeling static gear as DHCP."""
    if stored.get("ip_mode"):
        return str(stored["ip_mode"]).lower()
    if ip in reservations:
        return "reserved"
    if ip == gateway_ip or (nvr_host and ip == nvr_host):
        return "static"
    if dhcp_pool and dhcp_pool.get("start") and dhcp_pool.get("end"):
        if not _ip_in_range(ip, dhcp_pool["start"], dhcp_pool["end"]):
            return "static"
    if hw_dev.get("ip_mode") in ("static", "dhcp"):
        return hw_dev["ip_mode"]
    if category in ("network", "bridge", "server", "nas", "vm", "printer", "nvr", "camera"):
        return "static"
    return "dhcp"


async def async_scan_network(
    session: aiohttp.ClientSession,
    subnet_cidr: str,
    gateway_ip: str,
    stored_devices: dict[str, dict[str, Any]],
    auto_discover: bool = True,
    huawei_cfg: tuple[str, str, str] | None = None,
    nvr_cfg: tuple[str, str, str] | None = None,
    proxmox_cfg: tuple[str, str, str] | None = None,
    force_fingerprint: bool = False,
) -> dict[str, Any]:
    """Run a full async LAN scan with auto-classification and proxy-ARP / Proxmox hierarchy."""
    now_iso = datetime.now(timezone.utc).isoformat()
    nvr_host = nvr_cfg[0] if nvr_cfg else ""

    hw_task = (
        async_poll_huawei(*huawei_cfg)
        if huawei_cfg and all(huawei_cfg)
        else asyncio.sleep(0, result={"ok": False, "devices": {}, "dhcp_pool": None, "reservations": {}})
    )
    nvr_task = (
        async_poll_dahua_nvr(session, *nvr_cfg)
        if nvr_cfg and all(nvr_cfg)
        else asyncio.sleep(0, result={"ok": False, "channels": {}, "by_ip": {}})
    )
    pve_task = (
        async_poll_proxmox(*proxmox_cfg)
        if proxmox_cfg and all(proxmox_cfg)
        else asyncio.sleep(0, result={"ok": False, "by_mac": {}, "by_ip": {}, "host_ip": ""})
    )
    hw_data, nvr_data, pve_data = await asyncio.gather(hw_task, nvr_task, pve_task)

    # Filter out ancient offline dynamic DHCP entries from Huawei's historical cache
    active_hw_ips = {
        ip
        for ip, info in hw_data.get("devices", {}).items()
        if info.get("hw_status") == "Online"
        or info.get("ip_mode") == "static"
        or ip in hw_data.get("reservations", {})
    }

    priority_ips: set[str] = (
        set(stored_devices.keys())
        | {gateway_ip}
        | ({nvr_host} if nvr_host else set())
        | set(nvr_data.get("by_ip", {}).keys())
        | set(hw_data.get("reservations", {}).keys())
    )

    target_ips: set[str] = set(priority_ips) | active_hw_ips
    if auto_discover:
        try:
            net = ipaddress.ip_network(subnet_cidr, strict=False)
            if net.num_addresses <= 512:
                for host in net.hosts():
                    target_ips.add(str(host))
        except ValueError:
            pass

    sem = asyncio.Semaphore(24)

    async def _probe(ip: str) -> tuple[str, bool, float | None]:
        async with sem:
            online, rtt = await async_ping_host(ip, timeout=1.0)
            if not online and ip in priority_ips:
                # Retry once on Wi-Fi jitter, then TCP fallback
                online, rtt = await async_ping_host(ip, timeout=1.2)
                if not online:
                    ports, prtt = await async_probe_ports(ip, (80, 443, 554, 22, 8123))
                    if ports:
                        return ip, True, prtt
            return ip, online, rtt

    probe_results = await asyncio.gather(*[_probe(ip) for ip in target_ips])
    live_map: dict[str, tuple[bool, float | None]] = {
        ip: (online, rtt) for ip, online, rtt in probe_results
    }

    arp_map = read_linux_arp_table()

    interesting_ips = (
        priority_ips
        | active_hw_ips
        | set(arp_map.keys())
        | {ip for ip, (on, _) in live_map.items() if on}
    )

    fp_sem = asyncio.Semaphore(16)
    fingerprints: dict[str, tuple[list[int], str, str]] = {}
    now_mono = time.monotonic()

    async def _fingerprint(ip: str) -> None:
        if not live_map.get(ip, (False, None))[0]:
            cached = _FP_CACHE.get(ip)
            if cached:
                fingerprints[ip] = (cached[1], cached[2], cached[3])
            return
        cached = _FP_CACHE.get(ip)
        if cached and not force_fingerprint and (now_mono - cached[0]) < _FP_TTL_SECONDS:
            fingerprints[ip] = (cached[1], cached[2], cached[3])
            return
        async with fp_sem:
            ports, _ = await async_probe_ports(ip)
            srv, title = ("", "")
            for web_port in (81, 3000, 8123, 8080, 9000, 8096, 80):
                if web_port in ports:
                    s_try, t_try = await async_grab_http_hint(session, ip, web_port)
                    if not srv and s_try:
                        srv = s_try
                    if t_try:
                        title = t_try
                        break
            _FP_CACHE[ip] = (now_mono, ports, srv, title)
            fingerprints[ip] = (ports, srv, title)

    await asyncio.gather(*[_fingerprint(ip) for ip in interesting_ips])

    dhcp_pool = hw_data.get("dhcp_pool")
    reservations = hw_data.get("reservations", {})

    devices: dict[str, dict[str, Any]] = {}
    for ip in interesting_ips:
        stored = stored_devices.get(ip, {})
        hw_dev = hw_data.get("devices", {}).get(ip, {})
        nvr_cam = nvr_data.get("by_ip", {}).get(ip, {})
        online, rtt = live_map.get(ip, (False, None))

        mac = stored.get("mac") or hw_dev.get("mac") or reservations.get(ip, "") or arp_map.get(ip, "")
        hostname = stored.get("hostname") or hw_dev.get("hostname") or ""
        ports, srv, title = fingerprints.get(ip, ([], "", ""))

        auto_cat, auto_role, auto_name = _auto_classify(
            ip=ip,
            gateway_ip=gateway_ip,
            nvr_host=nvr_host,
            mac=mac,
            hostname=hostname,
            vendor_hint=hw_dev.get("vendor_hint", ""),
            nvr_cam=nvr_cam,
            open_ports=ports,
            http_srv=srv,
            http_title=title,
        )

        pve_guest = pve_data.get("by_mac", {}).get(mac) or pve_data.get("by_ip", {}).get(ip)

        category = stored.get("category") or ("vm" if pve_guest else auto_cat)
        name = (
            stored.get("name")
            or (nvr_cam.get("name") if nvr_cam else "")
            or (pve_guest.get("name") if pve_guest else "")
            or auto_name
            or hostname
            or ip
        )
        role = stored.get("role") or (
            f"{pve_guest['type']} {pve_guest['vmid']} · {pve_guest['status']}"
            if pve_guest
            else auto_role
        )
        ip_mode = _resolve_ip_mode(
            ip=ip,
            gateway_ip=gateway_ip,
            nvr_host=nvr_host,
            category=category,
            stored=stored,
            hw_dev=hw_dev,
            reservations=reservations,
            dhcp_pool=dhcp_pool,
        )

        auto_url = ""
        if 8006 in ports:
            auto_url = f"https://{ip}:8006"
        elif 8123 in ports:
            auto_url = f"http://{ip}:8123"
        elif 81 in ports:
            auto_url = f"http://{ip}:81"
        elif 3000 in ports:
            auto_url = f"http://{ip}:3000"
        elif 80 in ports:
            auto_url = f"http://{ip}"
        elif 8080 in ports:
            auto_url = f"http://{ip}:8080"
        elif 3000 in ports:
            auto_url = f"http://{ip}:3000"
        elif 9000 in ports:
            auto_url = f"http://{ip}:9000"
        elif 8096 in ports:
            auto_url = f"http://{ip}:8096"
        elif 443 in ports:
            auto_url = f"https://{ip}"
        elif category in ("network", "server", "printer", "nvr", "camera"):
            auto_url = f"http://{ip}"

        devices[ip] = {
            "ip": ip,
            "name": name,
            "hostname": hostname,
            "mac": mac,
            "category": category,
            "role": role,
            "parent_ip": stored.get("parent_ip", ""),
            "group_id": stored.get("group_id", ""),
            "ip_mode": ip_mode,
            "channel": stored.get("channel") or nvr_cam.get("channel"),
            "open_ports": ports,
            "web_url": stored.get("web_url") or auto_url,
            "notes": stored.get("notes", ""),
            "pinned": bool(stored.get("pinned", False)),
            "managed": ip in stored_devices,
            "online": online,
            "latency_ms": rtt,
            "last_seen": now_iso if online else stored.get("last_seen"),
        }

    # 1. Auto-link devices sharing a proxy-ARP Wi-Fi bridge's MAC under that bridge
    mac_to_net_ip: dict[str, str] = {}
    for ip, dev in sorted(devices.items(), key=lambda kv: [int(x) for x in kv[0].split(".") if x.isdigit()]):
        if dev["category"] in ("network", "bridge") and dev["mac"] and ip != gateway_ip:
            mac_to_net_ip.setdefault(dev["mac"], ip)

    for ip, dev in devices.items():
        if not dev["parent_ip"] and dev["mac"] in mac_to_net_ip:
            bridge_ip = mac_to_net_ip[dev["mac"]]
            if bridge_ip != ip:
                dev["parent_ip"] = bridge_ip

    # 2. Auto-link Proxmox VMs / LXCs under the Proxmox Host
    proxmox_ip = pve_data.get("host_ip") or next(
        (
            ip
            for ip, dev in devices.items()
            if dev["category"] == "server" and "proxmox" in f"{dev['name']} {dev['role']}".lower()
        ),
        "",
    )
    if proxmox_ip and proxmox_ip in devices:
        for ip, dev in devices.items():
            if ip == proxmox_ip or dev["parent_ip"]:
                continue
            if dev["category"] == "vm" or (dev["mac"] or "").startswith("bc:24:11"):
                dev["parent_ip"] = proxmox_ip

    return {
        "last_scan": now_iso,
        "subnet": subnet_cidr,
        "devices": devices,
        "dhcp_pool": dhcp_pool,
        "reservations": reservations,
        "huawei_ok": hw_data.get("ok", False),
        "nvr_ok": nvr_data.get("ok", False),
        "proxmox_ok": pve_data.get("ok", False),
        "nvr_channels": nvr_data.get("channels", {}),
    }
