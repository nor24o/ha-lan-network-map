# LAN Network Map (Home Assistant Integration)

A lightweight, **HACS-compatible** Home Assistant custom integration with a built-in **Sidebar Panel ("Network Map")** featuring a **Light / Dark / Auto dual theme** (light by default).

## Features

- **Dual Theme (Light-first + Dark + HA Auto):** Clean daylight interface by default with a one-click `☀️ Light / 🌙 Dark / Auto` switch in the header.
- **Interactive Device Tree:** Visual hierarchy from your main gateway through switches, APs, and wireless bridges down to cameras, servers, IoT devices, and clients — with live online/offline dots, ping latency badges, and one-click `Open ↗` links.
- **1–254 IP Subnet Map:** Color-coded `/24` IP block grid showing every occupied and free IP by zone (Network Gear, Servers, IoT, NVR, DHCP Pool, Cameras). Click any free cell to assign a new device.
- **Cameras & NVR View:** Dedicated overview of your NVR and all IP cameras with channel numbers, uplink bridges, and direct web UI links.
- **Searchable All Devices Table:** Filter by category or online/offline status, edit any device inline, set parent links, and import/export your topology as JSON.
- **Native Home Assistant Entities:**
  - Summary sensors (`LAN Online Devices`, `LAN Offline Devices`, `LAN Cameras Online`, `LAN Network Gear Online`).
  - `binary_sensor` (connectivity) for every pinned/managed network device, server, NVR, and camera so you can trigger HA alerts when any camera or AP drops offline.
- **Optional Live Enrichers (Zero External Dependencies):**
  - Async ICMP ping + Linux `/proc/net/arp` discovery + TCP fallback.
  - Optional **Huawei HG8xxx ONT** poller (live LAN hostnames, DHCP pool range, static reservations).
  - Optional **Dahua NVR** poller (live camera channels & titles via Digest Auth).

## Installation via HACS

1. Open **HACS** in Home Assistant.
2. Click the **⋮** menu (top right) → **Custom repositories**.
3. Paste `https://github.com/nor24o/ha-lan-network-map`, choose category **Integration**, and click **Add**.
4. Search for **LAN Network Map** in HACS and click **Download**.
5. Restart Home Assistant.
6. Go to **Settings → Devices & Services → Add Integration → LAN Network Map**.
7. Enter your subnet (e.g. `192.168.100.0/24`), gateway (`192.168.100.1`), and optionally your router/NVR credentials.
8. Open **Network Map** from the Home Assistant sidebar!

## Importing / Exporting Your Topology

Click **⇅ Import / Export** in the top bar of the **Network Map** panel to upload or download a JSON topology file containing your device names, categories, parent links, and IP zones. Credentials are never stored in topology exports.

## License

MIT
