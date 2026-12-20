"""Constants for LAN Network Map integration."""

DOMAIN = "lan_network_map"
NAME = "LAN Network Map"
VERSION = "1.8.0"

PANEL_URL_PATH = "lan-network-map"
PANEL_TITLE = "Network Map"
PANEL_ICON = "mdi:lan"
STATIC_URL_PATH = "/lan_network_map_static"

STORAGE_KEY = f"{DOMAIN}.topology"
STORAGE_VERSION = 1

CONF_SUBNET = "subnet"
CONF_GATEWAY = "gateway"
CONF_SCAN_INTERVAL = "scan_interval"
CONF_AUTO_DISCOVER = "auto_discover"
CONF_NOTIFY_NEW_DEVICES = "notify_new_devices"

CONF_HUAWEI_HOST = "huawei_host"
CONF_HUAWEI_USER = "huawei_user"
CONF_HUAWEI_PASS = "huawei_pass"

CONF_NVR_HOST = "nvr_host"
CONF_NVR_USER = "nvr_user"
CONF_NVR_PASS = "nvr_pass"

CONF_PROXMOX_HOST = "proxmox_host"
CONF_PROXMOX_TOKEN_ID = "proxmox_token_id"
CONF_PROXMOX_TOKEN_SECRET = "proxmox_token_secret"

DEFAULT_SUBNET = "192.168.100.0/24"
DEFAULT_GATEWAY = "192.168.100.1"
DEFAULT_SCAN_INTERVAL = 60
DEFAULT_AUTO_DISCOVER = True
DEFAULT_NOTIFY_NEW_DEVICES = True

CATEGORIES = (
    "network",
    "bridge",
    "server",
    "nas",
    "vm",
    "printer",
    "nvr",
    "camera",
    "iot",
    "media",
    "pc",
    "phone",
    "client",
)

DEFAULT_GROUPS = [
    {"id": "house", "name": "House", "color": "#0284c7"},
    {"id": "rack", "name": "Server Rack", "color": "#7c3aed"},
    {"id": "yard", "name": "Yard / Outdoor", "color": "#059669"},
    {"id": "barn", "name": "Barn / Outbuilding", "color": "#d97706"},
]

DEFAULT_ZONES = [
    {"id": "network", "name": "Network Gear", "start": 1, "end": 15, "color": "#0ea5e9"},
    {"id": "server", "name": "Servers & Office", "start": 16, "end": 39, "color": "#8b5cf6"},
    {"id": "iot", "name": "Smart Home / IoT", "start": 40, "end": 99, "color": "#f59e0b"},
    {"id": "nvr", "name": "NVR & Security", "start": 100, "end": 129, "color": "#ec4899"},
    {"id": "dhcp", "name": "DHCP Pool", "start": 130, "end": 199, "color": "#64748b"},
    {"id": "camera", "name": "IP Cameras", "start": 200, "end": 249, "color": "#10b981"},
    {"id": "spare", "name": "Spare / Testing", "start": 250, "end": 254, "color": "#94a3b8"},
]
