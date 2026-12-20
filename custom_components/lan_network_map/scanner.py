"""Async LAN scanner with auto-classification, Huawei ONT, Dahua NVR, and Proxmox pollers."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import html
import ipaddress
import logging
import os
import random
import re
import socket
import struct
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import aiohttp

_LOGGER = logging.getLogger(__name__)

# In-memory fingerprint cache so background polls don't port-scan every minute.
# Tuple: (timestamp, open_ports, http_srv, http_title, discovered_host, ttl_seconds)
_FP_CACHE: dict[str, tuple[float, list[int], str, str, str, float]] = {}
_FP_TTL_SECONDS = 900.0
_FP_RETRY_TTL_SECONDS = 90.0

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
_HEX_ESC_RE = re.compile(r"\\x([0-9a-fA-F]{2})")
_MAC_LIKE_RE = re.compile(r"^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$|^[0-9a-f]{12}$", re.IGNORECASE)
_IP_LIKE_RE = re.compile(r"^\d{1,3}(?:\.\d{1,3}){3}$")
_GENERIC_HOST_RE = re.compile(
    r"^(?:esp[_-][0-9a-f]{4,}|espressif|android-[0-9a-f]{6,}|host-\d+|dhcp-\d+|client-\d+|pc-\d+|unknown.*)$",
    re.IGNORECASE,
)

_BAD_HOSTNAMES = {
    "",
    "--",
    "-",
    "*",
    "?",
    "unknown",
    "none",
    "null",
    "n/a",
    "na",
    "localhost",
    "localhost.localdomain",
    "device",
    "host",
    "client",
    "android",
    "dhcp",
    "default",
    "0.0.0.0",
}

_BAD_TITLES = {
    "",
    "index",
    "index of /",
    "error",
    "400 bad request",
    "401 unauthorized",
    "403 forbidden",
    "404 not found",
    "500 internal server error",
    "502 bad gateway",
    "503 service unavailable",
    "301 moved permanently",
    "302 found",
    "moved permanently",
    "document moved",
    "object moved",
    "unauthorized",
    "forbidden",
    "login incorrect",
    "login",
    "log in",
    "sign in",
    "document error: unauthorized",
    "waiting...",
    "please wait",
    "please wait...",
    "loading",
    "loading...",
    "redirect",
    "redirecting",
    "redirecting...",
    "welcome",
    "home",
    "web",
    "webpage",
    "web page",
    "web service",
    "web management",
    "net surveillance web",
    "netsurveillance web",
    "ip camera",
    "network camera",
    "admin",
    "administration",
    "status",
    "overview",
    "configuration",
    "setup",
    "settings",
    "untitled",
    "default",
    "router",
    "gateway",
    "device",
    "luci",
    "luci - lua configuration interface",
    "openwrt",
    "dd-wrt",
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
    "64:bc:0c": ("media", "LG Smart TV"),
    "cc:2d:8c": ("media", "LG Electronics"),
    # Samsung Electronics (Galaxy phones, tablets, TVs)
    "9c:73:b1": ("phone", "Samsung Galaxy"),
    "00:12:47": ("phone", "Samsung"),
    "00:15:99": ("phone", "Samsung"),
    "00:16:32": ("phone", "Samsung"),
    "00:17:d5": ("phone", "Samsung"),
    "00:1d:25": ("phone", "Samsung"),
    "00:21:19": ("phone", "Samsung"),
    "00:23:39": ("phone", "Samsung"),
    "00:24:54": ("phone", "Samsung"),
    "00:26:37": ("phone", "Samsung"),
    "08:d4:2b": ("phone", "Samsung"),
    "10:1d:c0": ("phone", "Samsung"),
    "14:49:e0": ("phone", "Samsung"),
    "18:3a:2d": ("phone", "Samsung"),
    "1c:62:b8": ("phone", "Samsung"),
    "24:4b:81": ("phone", "Samsung"),
    "28:39:5e": ("phone", "Samsung"),
    "30:cb:f8": ("phone", "Samsung"),
    "34:23:ba": ("phone", "Samsung"),
    "38:01:95": ("phone", "Samsung"),
    "3c:5a:37": ("phone", "Samsung"),
    "40:4e:36": ("phone", "Samsung"),
    "44:78:3e": ("phone", "Samsung"),
    "48:44:f7": ("phone", "Samsung"),
    "4c:bc:a5": ("phone", "Samsung"),
    "50:01:bb": ("phone", "Samsung"),
    "50:cc:f8": ("phone", "Samsung"),
    "54:40:ad": ("phone", "Samsung"),
    "58:c3:8b": ("phone", "Samsung"),
    "5c:3c:27": ("phone", "Samsung"),
    "60:a1:0a": ("phone", "Samsung"),
    "64:b3:10": ("phone", "Samsung"),
    "6c:f3:73": ("phone", "Samsung"),
    "70:f9:27": ("phone", "Samsung"),
    "78:47:1d": ("phone", "Samsung"),
    "78:ab:bb": ("phone", "Samsung"),
    "80:18:a7": ("phone", "Samsung"),
    "84:25:db": ("phone", "Samsung"),
    "84:38:38": ("phone", "Samsung"),
    "88:32:9b": ("phone", "Samsung"),
    "8c:71:f8": ("phone", "Samsung"),
    "90:18:7c": ("phone", "Samsung"),
    "94:35:0a": ("phone", "Samsung"),
    "98:52:b1": ("phone", "Samsung"),
    "a0:82:1f": ("phone", "Samsung"),
    "a4:eb:d3": ("phone", "Samsung"),
    "ac:5f:3e": ("phone", "Samsung"),
    "b0:72:bf": ("phone", "Samsung"),
    "b4:79:a7": ("phone", "Samsung"),
    "b8:57:d8": ("phone", "Samsung"),
    "bc:14:85": ("phone", "Samsung"),
    "bc:72:b1": ("phone", "Samsung"),
    "bc:8c:cd": ("phone", "Samsung"),
    "c0:bd:d1": ("phone", "Samsung"),
    "c4:42:02": ("phone", "Samsung"),
    "c4:57:6e": ("phone", "Samsung"),
    "c8:ba:94": ("phone", "Samsung"),
    "cc:07:ab": ("phone", "Samsung"),
    "d0:22:be": ("phone", "Samsung"),
    "d0:59:e4": ("phone", "Samsung"),
    "d4:87:d8": ("phone", "Samsung"),
    "d8:57:ef": ("phone", "Samsung"),
    "dc:71:96": ("phone", "Samsung"),
    "e4:7c:f9": ("phone", "Samsung"),
    "e8:50:8b": ("phone", "Samsung"),
    "ec:1f:72": ("phone", "Samsung"),
    "f0:25:b7": ("phone", "Samsung"),
    "f4:09:d8": ("phone", "Samsung"),
    "f4:42:8f": ("phone", "Samsung"),
    "f8:04:2e": ("phone", "Samsung"),
    "fc:a1:3e": ("phone", "Samsung"),
    # Apple
    "00:1c:b3": ("phone", "Apple Device"),
    "28:cf:e9": ("phone", "Apple Device"),
    "3c:15:c2": ("pc", "Apple Mac"),
    "40:b3:95": ("phone", "Apple Device"),
    "60:03:08": ("phone", "Apple Device"),
    "70:56:81": ("phone", "Apple Device"),
    "7c:d1:c3": ("phone", "Apple Device"),
    "88:66:a5": ("phone", "Apple Device"),
    "a4:83:e7": ("pc", "Apple Mac"),
    "ac:bc:32": ("pc", "Apple Mac"),
    "b8:e8:56": ("phone", "Apple Device"),
    "d0:03:4b": ("phone", "Apple Device"),
    "dc:a9:04": ("phone", "Apple Device"),
    "f0:18:98": ("phone", "Apple Device"),
    # Xiaomi / Redmi / POCO / OnePlus / Google
    "28:6c:07": ("phone", "Xiaomi Device"),
    "34:ce:00": ("phone", "Xiaomi Device"),
    "50:64:2b": ("phone", "Xiaomi Device"),
    "64:cc:2e": ("phone", "Xiaomi Device"),
    "78:11:dc": ("phone", "Xiaomi Device"),
    "8c:be:be": ("phone", "Xiaomi Device"),
    "f8:a4:5f": ("phone", "Xiaomi Device"),
    "94:65:2d": ("phone", "OnePlus Phone"),
    "c0:ee:fb": ("phone", "OnePlus Phone"),
    "3c:28:6d": ("phone", "Google Pixel"),
    "f4:f5:d8": ("media", "Google / Nest"),
    # NAS, Cameras, IoT, PCs
    "00:11:32": ("nas", "Synology NAS"),
    "90:09:d0": ("nas", "Synology NAS"),
    "24:5e:be": ("nas", "QNAP NAS"),
    "ec:71:db": ("camera", "Reolink IP Camera"),
    "9c:8e:cd": ("camera", "Amcrest / Dahua Camera"),
    "3c:ef:8c": ("camera", "Dahua IP Camera"),
    "a0:bd:1d": ("camera", "Dahua IP Camera"),
    "b0:4e:26": ("iot", "TP-Link Tapo / Kasa"),
    "54:af:97": ("iot", "TP-Link Tapo / Kasa"),
    "e8:68:e7": ("iot", "Shelly Smart Device"),
    "c8:c9:a3": ("iot", "Shelly Smart Device"),
    "00:1b:21": ("pc", "Intel NIC / PC"),
    "d8:cb:8a": ("pc", "MSI / PC"),
    "18:c0:4d": ("pc", "Gigabyte / PC"),
    "70:85:c2": ("pc", "ASRock / PC"),
    "a8:a1:59": ("pc", "ASRock / PC"),
    "00:e0:4c": ("pc", "Realtek / PC"),
}


def _normalize_base_url(host: str, default_scheme: str = "http", default_port: int | None = None) -> tuple[str, str]:
    """Normalize a user-provided host/URL into (base_url, bare_host_ip)."""
    raw = str(host or "").strip().rstrip("/")
    if not raw:
        return "", ""
    scheme = default_scheme
    rest = raw
    if "://" in raw:
        scheme_part, rest = raw.split("://", 1)
        if scheme_part.lower() in ("http", "https"):
            scheme = scheme_part.lower()
    authority = rest.split("/", 1)[0].strip()
    bare_host = authority.split(":", 1)[0].strip()
    if default_port and ":" not in authority:
        base_url = f"{scheme}://{authority}:{default_port}"
    else:
        base_url = f"{scheme}://{authority}"
    return base_url, bare_host


def _unescape_hw(text: str) -> str:
    """Decode Huawei JS \\xHH escapes cleanly."""
    return _HEX_ESC_RE.sub(lambda m: chr(int(m.group(1), 16)), text or "")


def _clean_hostname(raw: str) -> str:
    """Sanitize discovered hostnames and filter placeholder junk like '--' or raw MAC/IP."""
    h = html.unescape(re.sub(r"\s+", " ", str(raw or ""))).strip()
    if h.endswith(".local") or h.endswith(".lan") or h.endswith(".home") or h.endswith(".arpa"):
        h = h.rsplit(".", 1)[0].strip()
    hl = h.lower()
    if not h or hl in _BAD_HOSTNAMES or _MAC_LIKE_RE.match(h) or _IP_LIKE_RE.match(h):
        return ""
    if all(ch in "-_*?. " for ch in h):
        return ""
    return h


def _clean_title(title: str) -> str:
    """Sanitize HTTP <title> / realm strings, decoding HTML entities and dropping error/generic pages."""
    t = html.unescape(re.sub(r"\s+", " ", str(title or ""))).strip()
    t = re.sub(r"\s*[-–—|:]\s*LuCI$", "", t, flags=re.IGNORECASE).strip()
    t = re.sub(r"\s*\(build\s+\d+\)\s*[-–—]\s*Info$", "", t, flags=re.IGNORECASE).strip()
    t = re.sub(r"^LuCI\s*[-–—]\s*", "", t, flags=re.IGNORECASE).strip()
    tl = t.lower()
    if (
        not t
        or tl in _BAD_TITLES
        or re.match(r"^(?:30[12]|40[0134]|50[0234])\b", tl)
        or tl.startswith("error ")
        or _IP_LIKE_RE.match(t)
        or len(t) > 72
    ):
        return ""
    return t


def _pick_best_name(hostname: str, http_title: str, fallback: str) -> str:
    """Pick the most reliable human-readable device name without letting generic strings override real names."""
    h = _clean_hostname(hostname)
    t = _clean_title(http_title)
    if h and not _GENERIC_HOST_RE.match(h):
        return h
    if t:
        return t
    if h:
        return h
    return fallback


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


def send_wake_on_lan(mac: str, subnet_cidr: str = "") -> bool:
    """Send a Wake-on-LAN magic packet over UDP broadcast port 9 (zero dependencies)."""
    clean = re.sub(r"[^0-9a-fA-F]", "", mac or "")
    if len(clean) != 12:
        return False
    packet = bytes.fromhex("FF" * 6 + clean * 16)
    targets: list[str] = ["255.255.255.255"]
    if subnet_cidr:
        try:
            bcast = str(ipaddress.ip_network(subnet_cidr, strict=False).broadcast_address)
            if bcast not in targets:
                targets.insert(0, bcast)
        except ValueError:
            pass
    sent_any = False
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        for target in targets:
            try:
                sock.sendto(packet, (target, 9))
                sent_any = True
            except OSError as err:
                _LOGGER.debug("WoL broadcast to %s failed: %s", target, err)
    return sent_any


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
    base, _ = _normalize_base_url(host, default_scheme="http")
    uri = f"/cgi-bin/snapshot.cgi?channel={int(channel)}"
    url = f"{base}{uri}"
    t = aiohttp.ClientTimeout(total=6)
    try:
        async with session.get(url, timeout=t, ssl=False) as r1:
            if r1.status == 200:
                data = await r1.read()
                if len(data) > 500:
                    return data
                return None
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

        async with session.get(url, headers={"Authorization": auth}, timeout=t, ssl=False) as r2:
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
    timeout: float = 0.5,
) -> tuple[list[int], float | None]:
    """Quick concurrent TCP port probe for classification & ICMP fallback."""
    open_ports: list[int] = []
    best_rtt: float | None = None

    async def _try(port: int) -> None:
        nonlocal best_rtt
        start = time.monotonic()
        try:
            _, writer = await asyncio.wait_for(asyncio.open_connection(ip, port), timeout=timeout)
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


class _UdpReplyProtocol(asyncio.DatagramProtocol):
    """Lightweight one-shot UDP protocol for mDNS, LLMNR, and NetBIOS name probes."""

    def __init__(self, loop: asyncio.AbstractEventLoop, validator: Any = None) -> None:
        self.future: asyncio.Future[bytes] = loop.create_future()
        self._validator = validator

    def datagram_received(self, data: bytes, addr: tuple[str, int]) -> None:
        if self.future.done():
            return
        if self._validator is None or self._validator(data):
            self.future.set_result(data)

    def error_received(self, exc: Exception) -> None:
        if not self.future.done():
            self.future.set_result(b"")


def _build_dns_ptr_query(ip: str, unicast_response: bool = True, txid: int = 0) -> tuple[bytes, str]:
    """Build an RFC 1035 / 6762 / 4795 reverse-IP PTR query packet."""
    parts = ip.split(".")
    if len(parts) != 4:
        return b"", ""
    labels = list(reversed(parts)) + ["in-addr", "arpa"]
    qname_str = ".".join(labels).lower()
    qname = b"".join(bytes([len(lbl)]) + lbl.encode("ascii") for lbl in labels) + b"\x00"
    header = struct.pack("!HHHHHH", txid & 0xFFFF, 0x0000, 1, 0, 0, 0)
    qclass = 0x8001 if unicast_response else 0x0001
    return header + qname + struct.pack("!HH", 12, qclass), qname_str


def _parse_dns_name(packet: bytes, offset: int) -> tuple[str, int]:
    """Decode a DNS wire-format domain name with compression-pointer safety."""
    labels: list[str] = []
    jumped = False
    orig_next = offset
    pos = offset
    jumps = 0
    pkt_len = len(packet)
    while pos < pkt_len and jumps < 16:
        length = packet[pos]
        if length == 0:
            if not jumped:
                orig_next = pos + 1
            break
        if (length & 0xC0) == 0xC0:
            if pos + 1 >= pkt_len:
                break
            ptr = ((length & 0x3F) << 8) | packet[pos + 1]
            if not jumped:
                orig_next = pos + 2
                jumped = True
            pos = ptr
            jumps += 1
            continue
        pos += 1
        if pos + length > pkt_len:
            break
        labels.append(packet[pos : pos + length].decode("utf-8", errors="ignore"))
        pos += length
    return ".".join(labels), orig_next


def _parse_dns_ptr_response(packet: bytes, expected_qname: str = "") -> str:
    """Extract the first matching PTR hostname from a DNS/mDNS/LLMNR response packet."""
    if len(packet) < 12:
        return ""
    try:
        _, flags, qdcount, ancount, _, _ = struct.unpack("!HHHHHH", packet[:12])
        if not (flags & 0x8000) or ancount == 0:
            return ""
        off = 12
        for _ in range(qdcount):
            _, off = _parse_dns_name(packet, off)
            off += 4
            if off > len(packet):
                return ""
        for _ in range(ancount):
            rr_name, off = _parse_dns_name(packet, off)
            if off + 10 > len(packet):
                break
            rtype, _, _, rdlength = struct.unpack("!HHIH", packet[off : off + 10])
            off += 10
            if off + rdlength > len(packet):
                break
            if rtype == 12:  # PTR
                if not expected_qname or rr_name.rstrip(".").lower() == expected_qname:
                    target, _ = _parse_dns_name(packet, off)
                    clean = _clean_hostname(target.rstrip("."))
                    if clean:
                        return clean
            off += rdlength
    except Exception:
        pass
    return ""


async def async_mdns_ptr_lookup(ip: str, timeout: float = 0.5) -> str:
    """Active RFC 6762 mDNS reverse PTR query (direct unicast + multicast QU fallback)."""
    packet, qname = _build_dns_ptr_query(ip, unicast_response=True, txid=0)
    if not packet:
        return ""
    loop = asyncio.get_running_loop()
    transport = None
    try:
        proto = _UdpReplyProtocol(loop, validator=lambda d: bool(_parse_dns_ptr_response(d, qname)))
        transport, _ = await loop.create_datagram_endpoint(lambda: proto, family=socket.AF_INET)
        transport.sendto(packet, (ip, 5353))
        try:
            data = await asyncio.wait_for(asyncio.shield(proto.future), timeout=min(0.22, timeout * 0.45))
            if data:
                return _parse_dns_ptr_response(data, qname)
        except asyncio.TimeoutError:
            pass
        # Fallback: multicast mDNS query with QU bit so responder unicasts reply back to our ephemeral port
        try:
            transport.sendto(packet, ("224.0.0.251", 5353))
            data = await asyncio.wait_for(proto.future, timeout=max(0.18, timeout * 0.55))
            if data:
                return _parse_dns_ptr_response(data, qname)
        except (asyncio.TimeoutError, OSError):
            pass
    except Exception:
        pass
    finally:
        if transport is not None:
            transport.close()
    return ""


async def async_llmnr_ptr_lookup(ip: str, timeout: float = 0.35) -> str:
    """Active RFC 4795 LLMNR reverse PTR query on UDP 5355."""
    txid = random.randint(1, 65534)
    packet, qname = _build_dns_ptr_query(ip, unicast_response=False, txid=txid)
    if not packet:
        return ""
    loop = asyncio.get_running_loop()
    transport = None
    try:
        proto = _UdpReplyProtocol(loop, validator=lambda d: bool(_parse_dns_ptr_response(d, qname)))
        transport, _ = await loop.create_datagram_endpoint(lambda: proto, family=socket.AF_INET)
        transport.sendto(packet, (ip, 5355))
        data = await asyncio.wait_for(proto.future, timeout=timeout)
        if data:
            return _parse_dns_ptr_response(data, qname)
    except Exception:
        pass
    finally:
        if transport is not None:
            transport.close()
    return ""


_NBSTAT_QUERY = (
    b"\xa2\x48\x00\x00\x00\x01\x00\x00\x00\x00\x00\x00"
    b"\x20" + b"CK" + b"A" * 30 + b"\x00"
    b"\x00\x21\x00\x01"
)


def _parse_netbios_response(data: bytes) -> str:
    """Parse unique workstation/server name from a NetBIOS NBSTAT (UDP 137) reply."""
    if len(data) < 57:
        return ""
    try:
        idx = data.find(b"\x00\x21\x00\x01", 12)
        if idx == -1 or idx + 11 > len(data):
            return ""
        num_names = data[idx + 10]
        pos = idx + 11
        fallback = ""
        for _ in range(num_names):
            if pos + 18 > len(data):
                break
            raw = data[pos : pos + 15].decode("ascii", errors="ignore").strip()
            suffix = data[pos + 15]
            flags = struct.unpack("!H", data[pos + 16 : pos + 18])[0]
            pos += 18
            if (flags & 0x8000) == 0 and raw:  # unique name (not group/workgroup)
                cleaned = _clean_hostname(raw)
                if not cleaned:
                    continue
                if suffix == 0x00:
                    return cleaned
                if suffix == 0x20 and not fallback:
                    fallback = cleaned
        return fallback
    except Exception:
        return ""


async def async_netbios_name(ip: str, timeout: float = 0.4) -> str:
    """Query NetBIOS Node Status (UDP 137) for Windows PC, NAS, router, and printer names."""
    loop = asyncio.get_running_loop()
    transport = None
    try:
        proto = _UdpReplyProtocol(loop)
        transport, _ = await loop.create_datagram_endpoint(lambda: proto, family=socket.AF_INET)
        transport.sendto(_NBSTAT_QUERY, (ip, 137))
        data = await asyncio.wait_for(proto.future, timeout=timeout)
        if data:
            return _parse_netbios_response(data)
    except Exception:
        pass
    finally:
        if transport is not None:
            transport.close()
    return ""


async def async_reverse_dns(ip: str, timeout: float = 0.45) -> str:
    """Fast bounded PTR lookup in executor so static devices in local DNS get hostnames."""
    loop = asyncio.get_running_loop()
    try:
        host, _, _ = await asyncio.wait_for(loop.run_in_executor(None, socket.gethostbyaddr, ip), timeout=timeout)
        return _clean_hostname(host)
    except Exception:
        return ""


async def async_discover_hostname(ip: str) -> str:
    """Run mDNS PTR, NetBIOS NBSTAT, LLMNR PTR, and Reverse DNS concurrently and return the best hostname."""
    mdns_h, nb_h, llmnr_h, dns_h = await asyncio.gather(
        async_mdns_ptr_lookup(ip),
        async_netbios_name(ip),
        async_llmnr_ptr_lookup(ip),
        async_reverse_dns(ip),
    )
    return mdns_h or nb_h or llmnr_h or dns_h


async def async_grab_http_hint(session: aiohttp.ClientSession, ip: str, port: int = 80) -> tuple[str, str]:
    """Fetch HTTP/HTTPS Server header and clean <title> / auth realm for auto-identification."""
    scheme = "https" if port in (443, 8006) else "http"
    try:
        t = aiohttp.ClientTimeout(total=1.6)
        async with session.get(f"{scheme}://{ip}:{port}/", timeout=t, allow_redirects=True, ssl=False) as resp:
            srv = resp.headers.get("Server", "").strip()
            realm = resp.headers.get("WWW-Authenticate", "").strip()
            body = await resp.text(errors="ignore")
            title = ""
            m = _TITLE_RE.search(body[:8192])
            if m:
                title = _clean_title(m.group(1))
            if not title and realm:
                rm = re.search(r'realm="([^"]+)"', realm)
                if rm:
                    title = _clean_title(rm.group(1))
            if not title and port == 80 and ("luci" in body.lower() or "openwrt" in body.lower() or resp.status in (200, 403)):
                try:
                    async with session.get(f"http://{ip}/cgi-bin/luci/", timeout=t, ssl=False) as lr:
                        lbody = await lr.text(errors="ignore")
                        lm = _TITLE_RE.search(lbody[:8192])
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


async def async_read_reachable_neighbors() -> set[str]:
    """Return IPs actively REACHABLE in Linux neighbor table (catches firewalled hosts that answer ARP)."""
    reachable: set[str] = set()
    if os.name == "nt":
        return reachable
    try:
        proc = await asyncio.create_subprocess_exec(
            "ip",
            "-4",
            "neigh",
            "show",
            "nud",
            "reachable",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=2.0)
        if proc.returncode == 0:
            for line in stdout.decode(errors="ignore").splitlines():
                parts = line.split()
                if parts and _IP_LIKE_RE.match(parts[0]):
                    reachable.add(parts[0])
    except Exception:
        pass
    return reachable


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

    base, _ = _normalize_base_url(host, default_scheme="http")
    timeout = aiohttp.ClientTimeout(total=6)
    try:
        # TCPConnector(ssl=False) avoids blocking load_default_certs inside HA's event loop
        connector = aiohttp.TCPConnector(ssl=False)
        async with aiohttp.ClientSession(
            cookie_jar=aiohttp.DummyCookieJar(),
            connector=connector,
            timeout=timeout,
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
                        if mac == "00:00:00:00:00:00":
                            mac = ""
                        ip_type = m.group(4).strip().lower()
                        vendor_raw = m.group(5).strip()
                        vendor = "" if vendor_raw in ("--", "-", "*", "unknown") else vendor_raw
                        status = m.group(6).strip()
                        hostname = _clean_hostname(m.group(9))

                        existing = result["devices"].get(ip)
                        if not existing:
                            result["devices"][ip] = {
                                "ip": ip,
                                "mac": mac,
                                "ip_mode": ip_type if ip_type in ("static", "dhcp") else "",
                                "hostname": hostname,
                                "vendor_hint": vendor,
                                "hw_status": status,
                            }
                        else:
                            # Merge best non-empty fields instead of wiping a valid hostname/MAC
                            prefer_new = status == "Online" and existing.get("hw_status") != "Online"
                            if prefer_new:
                                existing["hw_status"] = status
                            if mac and (prefer_new or not existing.get("mac")):
                                existing["mac"] = mac
                            if hostname and (prefer_new or not existing.get("hostname")):
                                existing["hostname"] = hostname
                            if vendor and (prefer_new or not existing.get("vendor_hint")):
                                existing["vendor_hint"] = vendor
                            if ip_type in ("static", "dhcp") and (prefer_new or not existing.get("ip_mode")):
                                existing["ip_mode"] = ip_type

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

            # Release Huawei login session cleanly so we never exhaust ONT concurrent-session limits
            try:
                async with hw_sess.post(f"{base}/logout.cgi", headers=auth_headers):
                    pass
            except Exception:
                pass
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
        async with session.get(url, timeout=t, ssl=False) as r1:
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

        async with session.get(url, headers={"Authorization": auth}, timeout=t, ssl=False) as r2:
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
    result: dict[str, Any] = {"ok": False, "channels": {}, "by_ip": {}, "host_ip": ""}
    if not host or not username or not password:
        return result

    base, host_ip = _normalize_base_url(host, default_scheme="http")
    result["host_ip"] = host_ip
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
                val = html.unescape(m.group(2).strip())
                if val and val.lower() not in ("--", "unknown"):
                    titles[int(m.group(1)) + 1] = val

    remotes: dict[int, dict[str, Any]] = {}
    if remote_raw:
        for line in remote_raw.splitlines():
            sline = line.strip()
            m = re.match(
                r"table\.RemoteDevice\.(?:uuid:System_CONFIG_NETCAMERA_INFO_|uuid:)(\d+)\.([^=]+)=(.*)",
                sline,
            ) or re.match(
                r"table\.RemoteDevice\[(\d+)\]\.([^=]+)=(.*)",
                sline,
            )
            if m:
                ch = int(m.group(1)) + 1
                key = m.group(2).strip()
                val = m.group(3).strip()
                remotes.setdefault(ch, {"channel": ch})[key] = val

    for ch, info in remotes.items():
        ip = info.get("Address", "").strip()
        if not ip or ip in ("0.0.0.0", "192.168.0.0"):
            continue
        title_ch = titles.get(ch, "")
        vid_name = info.get("VideoInputs[0].Name", "").strip()
        if title_ch.lower() in ("", "ipc", f"channel{ch}", f"channel {ch}", f"ch{ch}") and vid_name:
            cam_name = vid_name
        else:
            cam_name = title_ch or vid_name or f"Camera {ch}"
        model = info.get("Name", "").strip()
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
    session: aiohttp.ClientSession,
    host: str,
    token_id: str,
    token_secret: str,
) -> dict[str, Any]:
    """Poll Proxmox VE API for VM & LXC names, VMIDs, MACs, and IPs."""
    result: dict[str, Any] = {"ok": False, "by_mac": {}, "by_ip": {}, "host_ip": ""}
    if not host or not token_id or not token_secret:
        return result

    base, host_ip = _normalize_base_url(host, default_scheme="https", default_port=8006)
    result["host_ip"] = host_ip
    headers = {"Authorization": f"PVEAPIToken={token_id}={token_secret}"}
    timeout = aiohttp.ClientTimeout(total=8)

    try:
        async with session.get(
            f"{base}/api2/json/cluster/resources?type=vm",
            headers=headers,
            timeout=timeout,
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
            vname = str(vm.get("name") or f"{vtype}-{vmid}").strip()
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
                async with session.get(
                    f"{base}/api2/json/nodes/{node}/{vtype}/{vmid}/config",
                    headers=headers,
                    timeout=timeout,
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
    clean_host = _clean_hostname(hostname)
    clean_title = _clean_title(http_title)

    if ip == gateway_ip:
        return "network", "Main Router / Gateway", _pick_best_name(clean_host, clean_title, "Main Router")
    if nvr_host and ip == nvr_host:
        return "nvr", "Dahua NVR / Recorder", _pick_best_name(clean_host, clean_title, "Dahua NVR")
    if nvr_cam:
        role = f"Ch {nvr_cam['channel']} · {nvr_cam.get('model', '')}".strip(" ·")
        return "camera", role, nvr_cam.get("name") or f"Camera {nvr_cam['channel']}"

    hl = f"{clean_host} {vendor_hint} {http_srv} {clean_title}".lower()
    oui = mac[:8].lower() if len(mac) >= 8 else ""
    oct4_str = ip.split(".")[-1]

    if 8123 in open_ports or "home assistant" in hl:
        return "vm" if oui == "bc:24:11" or (len(mac) >= 2 and mac[1] in "26ae") else "server", "Home Assistant", "Home Assistant"
    if 8006 in open_ports or "proxmox" in hl:
        return "server", "Proxmox Host", _pick_best_name(clean_host, clean_title, "Proxmox")
    if any(k in hl for k in ("openmediavault", "synology", "truenas", "qnap", "unraid")):
        return "nas", clean_title or "NAS / Storage", _pick_best_name(clean_host, clean_title, "NAS")
    if 21116 in open_ports or "rustdesk" in hl:
        return "vm" if oui == "bc:24:11" else "server", "RustDesk Server", _pick_best_name(clean_host, clean_title, "RustDesk Server")
    if 53 in open_ports and (3000 in open_ports or 80 in open_ports or 443 in open_ports):
        return "vm" if oui == "bc:24:11" else "server", clean_title or "DNS / AdGuard Home", _pick_best_name(clean_host, clean_title, "AdGuard / DNS")
    if 81 in open_ports and ("nginx" in hl or "proxy" in hl or oui == "bc:24:11"):
        return "vm" if oui == "bc:24:11" else "server", clean_title or "Nginx Proxy Manager", _pick_best_name(clean_host, clean_title, f"Proxy .{oct4_str}")
    if 9100 in open_ports or any(k in hl for k in ("brother", "laserjet", "epson", "canon printer", "printer")):
        return "printer", clean_title or "Network Printer", _pick_best_name(clean_host, clean_title, "Printer")
    if 554 in open_ports or 8000 in open_ports or "app-webs" in hl or "ezipc" in hl:
        return "camera", "IP Camera", _pick_best_name(clean_host, clean_title, f"Camera .{oct4_str}")
    if 6668 in open_ports:
        return "iot", "Tuya Local IoT", _pick_best_name(clean_host, clean_title, f"Tuya .{oct4_str}")

    if any(k in hl for k in ("ap-link", "rt-ac", "openwrt", "padavan", "bridge", "repeater")) or oui in ("b0:6e:bf", "2c:56:dc"):
        fallback = _OUI_MAP.get(oui, ("bridge", "Wi-Fi Bridge"))[1]
        return "bridge", clean_title or "Wi-Fi Bridge / Repeater", _pick_best_name(clean_host, clean_title, fallback)

    if any(k in hl for k in ("cisco-ios", "cisco ap", "dd-wrt", "ddwrt", "luci", "tp-link", "wr841", "deco", "router webserver")):
        fallback = _OUI_MAP.get(oui, ("network", "Network AP"))[1]
        return "network", clean_title or _OUI_MAP.get(oui, ("network", "Network Device"))[1], _pick_best_name(clean_host, clean_title, fallback)

    if any(k in hl for k in ("google-home", "lgwebos", "chromecast", "appletv", "roku", "firetv", "sonos", "echo")):
        return "media", clean_title or _OUI_MAP.get(oui, ("media", "Media / TV"))[1], _pick_best_name(clean_host, clean_title, "Media Device")
    if any(k in hl for k in ("esp", "wled", "openbk", "tasmota", "shelly", "tuya", "lwip", "bobcat", "lorahub", "relay", "powermeter", "staircase", "clock")):
        return "iot", clean_title or "Smart Home / IoT", _pick_best_name(clean_host, clean_title, ip)
    if oui == "bc:24:11":
        vm_name = _pick_best_name(clean_host, clean_title, f"VM / LXC .{oct4_str}")
        return "vm", f"Proxmox VM · {clean_title}" if clean_title else "Proxmox VM / LXC", vm_name
    if any(k in hl for k in ("meshcentral", "portainer", "grafana", "jellyfin", "plex", "docker")):
        return "vm", clean_title or "Container / Service", _pick_best_name(clean_host, clean_title, ip)
    if any(k in hl for k in ("msft", "desktop-", "win-", "laptop", "macbook")) or oui in ("58:ce:2a", "34:02:86"):
        return "pc", "PC / Workstation", _pick_best_name(clean_host, clean_title, f"PC .{oct4_str}")
    if any(k in hl for k in ("android-dhcp", "iphone", "ipad", "s23", "s24", "s25", "s22", "s21", "s20", "sm-s", "sm-g", "sm-a", "sm-f", "samsung", "poco", "moto-", "galaxy", "pixel", "redmi", "oneplus", "xiaomi")):
        return "phone", vendor_hint or "Mobile / Phone", _pick_best_name(clean_host, clean_title, f"Phone .{oct4_str}")
    if any(k in hl for k in ("server", "nas", "ubuntu", "debian")):
        return "server", "Server / Host", _pick_best_name(clean_host, clean_title, ip)

    if oui in _OUI_MAP:
        cat, role = _OUI_MAP[oui]
        fallback_label = f"{role} .{oct4_str}" if cat in ("phone", "pc", "iot", "media") else role
        return cat, role, _pick_best_name(clean_host, clean_title, fallback_label)

    # Detect locally-administered / randomized Private Wi-Fi MACs (modern phones & tablets)
    if len(mac) >= 2 and mac[1] in "26ae" and not open_ports:
        return "phone", vendor_hint or "Private MAC (Mobile)", _pick_best_name(clean_host, clean_title, f"Mobile .{oct4_str}")

    try:
        oct4 = int(oct4_str)
        if 1 <= oct4 <= 15 and (80 in open_ports or 443 in open_ports or 22 in open_ports):
            return "network", "Network Device", _pick_best_name(clean_host, clean_title, f"Net .{oct4}")
    except ValueError:
        pass

    return "client", vendor_hint or "LAN Client", _pick_best_name(clean_host, clean_title, ip)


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


def _effective_stored_name(stored: dict[str, Any], ip: str) -> str:
    """Only treat stored name as a manual override if it's real and not just a bare IP placeholder."""
    raw = str(stored.get("name") or "").strip()
    if not raw or raw == ip or raw.lower() in _BAD_HOSTNAMES:
        return ""
    return raw


def apply_auto_parenting(
    devices: dict[str, dict[str, Any]],
    gateway_ip: str,
    proxmox_host_ip: str = "",
) -> None:
    """Auto-link proxy-ARP bridge children and Proxmox VMs/LXCs without overwriting manual parent links."""
    mac_to_net_ip: dict[str, str] = {}
    for ip, dev in sorted(
        devices.items(),
        key=lambda kv: [int(x) for x in kv[0].split(".") if x.isdigit()],
    ):
        if dev.get("category") in ("network", "bridge") and dev.get("mac") and ip != gateway_ip:
            mac_to_net_ip.setdefault(dev["mac"].lower(), ip)

    for ip, dev in devices.items():
        mac = (dev.get("mac") or "").lower()
        if not dev.get("parent_ip") and mac in mac_to_net_ip:
            bridge_ip = mac_to_net_ip[mac]
            if bridge_ip != ip:
                dev["parent_ip"] = bridge_ip

    proxmox_ip = proxmox_host_ip or next(
        (
            ip
            for ip, dev in devices.items()
            if dev.get("category") == "server" and "proxmox" in f"{dev.get('name', '')} {dev.get('role', '')}".lower()
        ),
        "",
    )
    if proxmox_ip and proxmox_ip in devices:
        for ip, dev in devices.items():
            if ip == proxmox_ip or dev.get("parent_ip"):
                continue
            if dev.get("category") == "vm" or (dev.get("mac") or "").lower().startswith("bc:24:11"):
                dev["parent_ip"] = proxmox_ip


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
    fallback_hw: dict[str, Any] | None = None,
    fallback_nvr: dict[str, Any] | None = None,
    fallback_pve: dict[str, Any] | None = None,
    known_meta: dict[str, dict[str, str]] | None = None,
    ha_hints: dict[str, dict[str, dict[str, str]]] | None = None,
) -> dict[str, Any]:
    """Run a full async LAN scan with auto-classification, mDNS/NetBIOS/HA hints, and proxy-ARP / Proxmox hierarchy."""
    now_iso = datetime.now(timezone.utc).isoformat()
    _, nvr_host = _normalize_base_url(nvr_cfg[0]) if (nvr_cfg and nvr_cfg[0]) else ("", "")
    known_meta = known_meta or {}
    ha_hints = ha_hints or {}
    ha_by_mac = ha_hints.get("by_mac", {})
    ha_by_ip = ha_hints.get("by_ip", {})

    subnet_net: ipaddress.IPv4Network | None = None
    try:
        subnet_net = ipaddress.IPv4Network(subnet_cidr, strict=False)
    except ValueError:
        subnet_net = None

    def _in_subnet(ip: str) -> bool:
        if subnet_net is None:
            return True
        try:
            return ipaddress.IPv4Address(ip) in subnet_net
        except ValueError:
            return False

    hw_task = (
        async_poll_huawei(*huawei_cfg)
        if huawei_cfg and all(huawei_cfg)
        else asyncio.sleep(0, result={"ok": False, "devices": {}, "dhcp_pool": None, "reservations": {}})
    )
    nvr_task = (
        async_poll_dahua_nvr(session, *nvr_cfg)
        if nvr_cfg and all(nvr_cfg)
        else asyncio.sleep(0, result={"ok": False, "channels": {}, "by_ip": {}, "host_ip": nvr_host})
    )
    pve_task = (
        async_poll_proxmox(session, *proxmox_cfg)
        if proxmox_cfg and all(proxmox_cfg)
        else asyncio.sleep(0, result={"ok": False, "by_mac": {}, "by_ip": {}, "host_ip": ""})
    )
    hw_live, nvr_live, pve_live = await asyncio.gather(hw_task, nvr_task, pve_task)

    # Preserve last-known good enrichment both on full poll timeouts AND per-device
    # when a single host briefly disappears from Huawei/NVR/Proxmox tables.
    hw_ok = bool(hw_live.get("ok"))
    nvr_ok = bool(nvr_live.get("ok"))
    pve_ok = bool(pve_live.get("ok"))

    if hw_ok and fallback_hw:
        merged_hw_devs = dict(fallback_hw.get("devices", {}))
        for ip, info in hw_live.get("devices", {}).items():
            prev = merged_hw_devs.get(ip, {})
            merged_hw_devs[ip] = {
                **prev,
                **info,
                "hostname": info.get("hostname") or prev.get("hostname", ""),
                "mac": info.get("mac") or prev.get("mac", ""),
                "vendor_hint": info.get("vendor_hint") or prev.get("vendor_hint", ""),
            }
        hw_data = {
            "ok": True,
            "devices": merged_hw_devs,
            "dhcp_pool": hw_live.get("dhcp_pool") or fallback_hw.get("dhcp_pool"),
            "reservations": {**fallback_hw.get("reservations", {}), **hw_live.get("reservations", {})},
        }
    else:
        hw_data = hw_live if hw_ok else (fallback_hw or hw_live)

    if nvr_ok and fallback_nvr:
        nvr_data = {
            "ok": True,
            "host_ip": nvr_live.get("host_ip") or fallback_nvr.get("host_ip", ""),
            "channels": {**fallback_nvr.get("channels", {}), **nvr_live.get("channels", {})},
            "by_ip": {**fallback_nvr.get("by_ip", {}), **nvr_live.get("by_ip", {})},
        }
    else:
        nvr_data = nvr_live if nvr_ok else (fallback_nvr or nvr_live)

    if pve_ok and fallback_pve:
        pve_data = {
            "ok": True,
            "host_ip": pve_live.get("host_ip") or fallback_pve.get("host_ip", ""),
            "by_mac": {**fallback_pve.get("by_mac", {}), **pve_live.get("by_mac", {})},
            "by_ip": {**fallback_pve.get("by_ip", {}), **pve_live.get("by_ip", {})},
        }
    else:
        pve_data = pve_live if pve_ok else (fallback_pve or pve_live)

    # Filter out ancient offline dynamic DHCP entries from Huawei's historical cache
    live_hw_devs = hw_live.get("devices", {}) if hw_ok else hw_data.get("devices", {})
    active_hw_ips = {
        ip
        for ip, info in live_hw_devs.items()
        if _in_subnet(ip)
        and (
            info.get("hw_status") == "Online"
            or info.get("ip_mode") == "static"
            or ip in hw_data.get("reservations", {})
        )
    }

    priority_ips: set[str] = (
        set(stored_devices.keys())
        | {gateway_ip}
        | ({nvr_host} if nvr_host else set())
        | set(nvr_data.get("by_ip", {}).keys())
        | set(hw_data.get("reservations", {}).keys())
    )

    target_ips: set[str] = set(priority_ips) | active_hw_ips
    if auto_discover and subnet_net is not None and subnet_net.num_addresses <= 512:
        for host in subnet_net.hosts():
            target_ips.add(str(host))

    sem = asyncio.Semaphore(24)

    async def _probe(ip: str) -> tuple[str, bool, float | None]:
        async with sem:
            online, rtt = await async_ping_host(ip, timeout=1.0)
            if not online and ip in priority_ips:
                # Retry once on Wi-Fi jitter, then TCP fallback
                online, rtt = await async_ping_host(ip, timeout=1.2)
                if not online:
                    ports, prtt = await async_probe_ports(ip, (80, 443, 445, 554, 22, 8123, 9100, 62078))
                    if ports:
                        return ip, True, prtt
            return ip, online, rtt

    probe_results = await asyncio.gather(*[_probe(ip) for ip in target_ips])
    live_map: dict[str, tuple[bool, float | None]] = {
        ip: (online, rtt) for ip, online, rtt in probe_results
    }

    # Filter kernel ARP & neighbor tables to the configured subnet so HAOS Docker bridge IPs don't leak in
    arp_map = {ip: mac for ip, mac in read_linux_arp_table().items() if _in_subnet(ip)}
    reachable_neigh = {ip for ip in await async_read_reachable_neighbors() if _in_subnet(ip)}

    # Second-chance detection for firewalled hosts (Windows PCs, phones, printers) that drop ICMP
    # but answered ARP during our sweep or are listed Online on the router.
    fallback_candidates = (set(arp_map.keys()) | active_hw_ips) - {
        ip for ip, (on, _) in live_map.items() if on
    }
    if fallback_candidates:
        fb_sem = asyncio.Semaphore(16)

        async def _tcp_or_arp_check(ip: str) -> None:
            if ip in reachable_neigh:
                # Host actively answered ARP just now; try quick TCP for latency, still mark online
                async with fb_sem:
                    _, prtt = await async_probe_ports(ip, (80, 443, 445, 135, 62078, 8008, 9100), timeout=0.35)
                live_map[ip] = (True, prtt)
                return
            async with fb_sem:
                ports, prtt = await async_probe_ports(ip, (80, 443, 445, 135, 22, 554, 62078, 8008, 9100, 6668), timeout=0.4)
                if ports:
                    live_map[ip] = (True, prtt)

        await asyncio.gather(*[_tcp_or_arp_check(ip) for ip in fallback_candidates])

    interesting_ips = (
        priority_ips
        | active_hw_ips
        | set(arp_map.keys())
        | {ip for ip, (on, _) in live_map.items() if on}
    )

    fp_sem = asyncio.Semaphore(16)
    fingerprints: dict[str, tuple[list[int], str, str, str]] = {}
    now_mono = time.monotonic()

    async def _fingerprint(ip: str) -> None:
        if not live_map.get(ip, (False, None))[0]:
            cached = _FP_CACHE.get(ip)
            if cached:
                fingerprints[ip] = (cached[1], cached[2], cached[3], cached[4])
            return
        cached = _FP_CACHE.get(ip)
        if cached and not force_fingerprint and (now_mono - cached[0]) < cached[5]:
            fingerprints[ip] = (cached[1], cached[2], cached[3], cached[4])
            return
        async with fp_sem:
            ports, _ = await async_probe_ports(ip)
            srv, title = ("", "")
            web_ports = [p for p in (81, 3000, 8123, 8080, 9000, 8096, 80, 8006, 443) if p in ports]
            for web_port in web_ports:
                s_try, t_try = await async_grab_http_hint(session, ip, web_port)
                if not srv and s_try:
                    srv = s_try
                if t_try:
                    title = t_try
                    break
            discovered_host = ""
            has_known_host = bool(
                hw_data.get("devices", {}).get(ip, {}).get("hostname")
                or ha_by_ip.get(ip, {}).get("hostname")
            )
            if not has_known_host or force_fingerprint:
                discovered_host = await async_discover_hostname(ip)
            # Preserve previously discovered title/hostname if this transient probe missed it
            if cached:
                if not title and cached[3]:
                    title = cached[3]
                if not discovered_host and cached[4]:
                    discovered_host = cached[4]
                if not srv and cached[2]:
                    srv = cached[2]
            # Retry sooner (90s) if device still has neither hostname nor HTTP title (e.g. phone just joined Wi-Fi)
            need_quick_retry = (web_ports and not title) or (not discovered_host and not has_known_host and not title)
            ttl = _FP_RETRY_TTL_SECONDS if need_quick_retry else _FP_TTL_SECONDS
            _FP_CACHE[ip] = (now_mono, ports, srv, title, discovered_host, ttl)
            fingerprints[ip] = (ports, srv, title, discovered_host)

    await asyncio.gather(*[_fingerprint(ip) for ip in interesting_ips])

    dhcp_pool = hw_data.get("dhcp_pool")
    reservations = hw_data.get("reservations", {})

    devices: dict[str, dict[str, Any]] = {}
    for ip in interesting_ips:
        stored = stored_devices.get(ip, {})
        hw_dev = hw_data.get("devices", {}).get(ip, {})
        nvr_cam = nvr_data.get("by_ip", {}).get(ip, {})
        online, rtt = live_map.get(ip, (False, None))

        prev_meta = known_meta.get(ip, {})
        mac = (
            stored.get("mac")
            or hw_dev.get("mac")
            or reservations.get(ip, "")
            or arp_map.get(ip, "")
            or prev_meta.get("mac", "")
        ).lower()
        ha_hint = ha_by_mac.get(mac) or ha_by_ip.get(ip) or {}
        ports, srv, title, discovered_host = fingerprints.get(ip, ([], "", "", ""))
        hostname = (
            _clean_hostname(stored.get("hostname", ""))
            or _clean_hostname(hw_dev.get("hostname", ""))
            or _clean_hostname(ha_hint.get("hostname", ""))
            or discovered_host
            or _clean_hostname(prev_meta.get("hostname", ""))
        )
        vendor_parts = [p for p in (ha_hint.get("manufacturer", ""), ha_hint.get("model", "")) if p]
        ha_role = " · ".join(vendor_parts)
        vendor_hint = hw_dev.get("vendor_hint", "") or ha_role

        auto_cat, auto_role, auto_name = _auto_classify(
            ip=ip,
            gateway_ip=gateway_ip,
            nvr_host=nvr_host,
            mac=mac,
            hostname=hostname,
            vendor_hint=vendor_hint,
            nvr_cam=nvr_cam,
            open_ports=ports,
            http_srv=srv,
            http_title=title,
        )

        pve_guest = pve_data.get("by_mac", {}).get(mac) or pve_data.get("by_ip", {}).get(ip)

        ha_cat = ha_hint.get("category", "")
        category = stored.get("category") or ("vm" if pve_guest else (ha_cat if (ha_cat and auto_cat == "client") else auto_cat))
        stored_name = _effective_stored_name(stored, ip)
        ha_name = str(ha_hint.get("name") or "").strip()
        if ha_name == ip or ha_name.lower() in _BAD_HOSTNAMES:
            ha_name = ""
        name = (
            stored_name
            or (nvr_cam.get("name") if nvr_cam else "")
            or (pve_guest.get("name") if pve_guest else "")
            or ha_name
            or auto_name
            or hostname
            or ip
        )
        role = stored.get("role") or (
            f"{pve_guest['type']} {pve_guest['vmid']} · {pve_guest['status']}"
            if pve_guest
            else (ha_role or auto_role)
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
        elif 9000 in ports:
            auto_url = f"http://{ip}:9000"
        elif 8096 in ports:
            auto_url = f"http://{ip}:8096"
        elif 443 in ports:
            auto_url = f"https://{ip}"
        elif category in ("network", "bridge", "server", "nas", "printer", "nvr", "camera"):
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

    apply_auto_parenting(devices, gateway_ip=gateway_ip, proxmox_host_ip=pve_data.get("host_ip", ""))

    return {
        "last_scan": now_iso,
        "subnet": subnet_cidr,
        "devices": devices,
        "dhcp_pool": dhcp_pool,
        "reservations": reservations,
        "huawei_ok": hw_ok,
        "nvr_ok": nvr_ok,
        "proxmox_ok": pve_ok,
        "nvr_channels": nvr_data.get("channels", {}),
        "_cache": {
            "hw": hw_data if hw_data.get("ok") else fallback_hw,
            "nvr": nvr_data if nvr_data.get("ok") else fallback_nvr,
            "pve": pve_data if pve_data.get("ok") else fallback_pve,
        },
    }
