/* LAN Network Map v1.9.0 — Home Assistant Sidebar Panel
 * Compact multi-column expandable Topology Map, touch pan & pinch-zoom,
 * mobile-first responsive UI, New Device alerts & history, mDNS/NetBIOS/HA auto-naming, IP Zone editor.
 */

const CATEGORY_META = {
  network: { label: "Network",  color: "#0284c7", soft: "rgba(2,132,199,0.12)",  icon: "📡" },
  bridge:  { label: "Bridges",  color: "#0891b2", soft: "rgba(8,145,178,0.12)",  icon: "🔗" },
  server:  { label: "Servers",  color: "#7c3aed", soft: "rgba(124,58,237,0.12)", icon: "🖥️" },
  nas:     { label: "NAS",      color: "#9333ea", soft: "rgba(147,51,234,0.12)", icon: "💾" },
  vm:      { label: "VMs/LXC",  color: "#6366f1", soft: "rgba(99,102,241,0.12)", icon: "📦" },
  printer: { label: "Printers", color: "#0d9488", soft: "rgba(13,148,136,0.12)", icon: "🖨️" },
  nvr:     { label: "NVR",      color: "#db2777", soft: "rgba(219,39,119,0.12)", icon: "📼" },
  camera:  { label: "Cameras",  color: "#059669", soft: "rgba(5,150,105,0.12)",  icon: "📷" },
  iot:     { label: "IoT",      color: "#d97706", soft: "rgba(217,119,6,0.12)",  icon: "💡" },
  media:   { label: "Media/TV", color: "#e11d48", soft: "rgba(225,29,72,0.12)",  icon: "📺" },
  pc:      { label: "PCs",      color: "#2563eb", soft: "rgba(37,99,235,0.12)",  icon: "💻" },
  phone:   { label: "Phones",   color: "#4f46e5", soft: "rgba(79,70,229,0.12)",  icon: "📱" },
  client:  { label: "Clients",  color: "#475569", soft: "rgba(71,85,105,0.12)",  icon: "🖧" },
};

const CAT_ORDER = {
  network: 0, bridge: 1, server: 2, nas: 3, vm: 4, printer: 5,
  nvr: 6, camera: 7, media: 8, iot: 9, pc: 10, phone: 11, client: 12,
};

const IP_ORDER = (a, b) => {
  const pa = String(a || "").split(".").map(Number);
  const pb = String(b || "").split(".").map(Number);
  for (let i = 0; i < 4; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
};

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const trunc = (s, n) => {
  const str = String(s ?? "");
  return str.length > n ? str.slice(0, n - 1) + "…" : str;
};

const WEB_UI_CATS = new Set(["network", "bridge", "server", "nas", "printer", "nvr", "camera"]);

class LanNetworkMapPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._narrow = false;
    this._state = null;
    this._loading = true;
    this._scanning = false;
    this._saving = false;
    this._error = "";
    this._toast = "";
    this._toastKind = "ok";
    this._toastTimer = null;

    this._tab = "topology"; // topology | tree | devices | ipmap | cameras
    this._search = "";
    this._catFilter = "all";
    this._groupFilter = "all";
    this._statusFilter = "all";
    this._zoneFilter = "all";
    this._ipMapUsedOnly = false;
    this._themeMode = this._readStorage("lan_network_map_theme") || "light";

    // Modals & drawers
    this._editDevice = null;
    this._confirmDelete = false;
    this._selectedNode = null;
    this._showImport = false;
    this._showGroups = false;
    this._showZones = false;
    this._showNewModal = false;
    this._zonesDraft = null;
    this._openBuckets = { iot: true, clients: true };
    this._pollTimer = null;
    this._rendered = false;

    // On-demand diagnostics & snapshots (never polled in background)
    this._pingBusy = false;
    this._pingResult = null;
    this._wolMsg = "";
    this._snapUrls = {}; // channel -> objectURL
    this._snapBusy = {}; // channel -> bool
    this._lightboxUrl = "";

    // Graphical Topology state
    this._topoMode = "links"; // links | groups | categories
    this._layoutDir = "horizontal"; // horizontal works great on both desktop and portrait mobile
    this._userChoseDir = false;
    this._collapsedByMode = { links: null, groups: null, categories: null }; // Set<nodeId> per mode
    this._hideOffline = false;
    this._zoom = 1;
    this._panX = 24;
    this._panY = 24;
    this._needsFit = true;
    this._pendingFocusId = null; // nodeId to smoothly frame after expand/locate
    this._anchorBefore = null; // { id, screenX, screenY } to keep collapsed node stationary
    this._lastLayout = null; // { nodes, panels, edges, width, height, byId }
    this._topoSearch = "";

    // Unified Pointer / Touch Pan & Pinch-Zoom state
    this._pointers = new Map(); // pointerId -> { x, y }
    this._panState = null; // { startX, startY, panX, panY, moved }
    this._pinchState = null; // { dist, midX, midY, zoom, panX, panY }
    this._suppressNextClick = false;

    this._onKeyDown = (e) => {
      if (e.key === "Escape") {
        if (this._lightboxUrl) { this._lightboxUrl = ""; this._render(); }
        else if (this._editDevice) { this._editDevice = null; this._confirmDelete = false; this._render(); }
        else if (this._showGroups) { this._showGroups = false; this._render(); }
        else if (this._showZones) { this._showZones = false; this._zonesDraft = null; this._render(); }
        else if (this._showNewModal) { this._showNewModal = false; this._render(); }
        else if (this._showImport) { this._showImport = false; this._render(); }
        else if (this._selectedNode) { this._selectedNode = null; this._pingResult = null; this._wolMsg = ""; this._render(); }
      }
    };
  }

  _readStorage(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }

  _writeStorage(key, val) {
    try { localStorage.setItem(key, val); } catch { /* ignore */ }
  }

  _isMobileViewport() {
    return this._narrow || window.innerWidth <= 760;
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) {
      this._fetchState();
      this._startPolling();
    } else if (this._themeMode === "auto") {
      this._applyThemeAttr();
    }
  }

  set narrow(val) {
    const next = !!val;
    if (this._narrow !== next) {
      this._narrow = next;
      if (this._rendered) this._render();
    }
  }

  connectedCallback() {
    window.addEventListener("keydown", this._onKeyDown);
    this._render();
    if (this._hass && !this._state) this._fetchState();
  }

  disconnectedCallback() {
    window.removeEventListener("keydown", this._onKeyDown);
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._toastTimer) {
      clearTimeout(this._toastTimer);
      this._toastTimer = null;
    }
    Object.values(this._snapUrls).forEach((u) => URL.revokeObjectURL(u));
    this._snapUrls = {};
  }

  _showToast(msg, kind = "ok") {
    this._toast = msg;
    this._toastKind = kind;
    if (this._toastTimer) clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this._toast = "";
      const el = this.shadowRoot?.getElementById("toastEl");
      if (el) el.remove();
    }, 3600);
    // Update toast in place without full re-render if already mounted
    const existing = this.shadowRoot?.getElementById("toastEl");
    if (existing) {
      existing.className = `toast toast-${kind}`;
      existing.textContent = msg;
    } else if (this._rendered) {
      const app = this.shadowRoot?.querySelector(".app");
      if (app) {
        const div = document.createElement("div");
        div.id = "toastEl";
        div.className = `toast toast-${kind}`;
        div.textContent = msg;
        app.appendChild(div);
      }
    }
  }

  _startPolling() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    this._pollTimer = setInterval(() => {
      const busy = this._editDevice || this._showImport || this._showGroups || this._showZones || this._showNewModal || this._lightboxUrl || this._pointers.size > 0;
      const activeEl = this.shadowRoot?.activeElement;
      const typing = activeEl && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA" || activeEl.tagName === "SELECT");
      if (this._hass && !busy && !typing) {
        this._fetchState(true);
      }
    }, 45000);
  }

  _effectiveTheme() {
    if (this._themeMode === "auto") return this._hass?.themes?.darkMode ? "dark" : "light";
    return this._themeMode;
  }

  _applyThemeAttr() {
    const root = this.shadowRoot?.querySelector(".app");
    if (root) root.setAttribute("data-theme", this._effectiveTheme());
  }

  async _ws(type, payload = {}) {
    if (window.__LAN_MAP_MOCK_WS__) return window.__LAN_MAP_MOCK_WS__(type, payload);
    return this._hass.callWS({ type: `lan_network_map/${type}`, ...payload });
  }

  async _fetchState(silent = false) {
    if (!silent) {
      this._loading = true;
      this._render();
    }
    try {
      const prevHasState = !!this._state;
      this._state = await this._ws("get_state");
      if (this._selectedNode && this._state?.devices?.[this._selectedNode.ip]) {
        this._selectedNode = this._state.devices[this._selectedNode.ip];
      }
      if (!prevHasState) this._needsFit = true;
      this._error = "";
    } catch (e) {
      this._error = e?.message || "Failed to load network state";
    } finally {
      this._loading = false;
      this._render({ preserveScroll: silent });
    }
  }

  async _scanNow() {
    if (this._scanning) return;
    this._scanning = true;
    this._render({ preserveScroll: true });
    try {
      this._state = await this._ws("scan_now");
      if (this._selectedNode && this._state?.devices?.[this._selectedNode.ip]) {
        this._selectedNode = this._state.devices[this._selectedNode.ip];
      }
      this._error = "";
      this._showToast("Network scan complete");
    } catch (e) {
      this._error = e?.message || "Scan failed";
    } finally {
      this._scanning = false;
      this._render({ preserveScroll: true });
    }
  }

  async _runPingTest(ip) {
    if (this._pingBusy) return;
    this._pingBusy = true;
    this._pingResult = null;
    this._render({ preserveScroll: true });
    try {
      this._pingResult = await this._ws("ping_test", { ip, count: 5 });
    } catch (e) {
      this._pingResult = { ip, error: e?.message || "Ping failed" };
    } finally {
      this._pingBusy = false;
      this._render({ preserveScroll: true });
    }
  }

  async _sendWol(mac) {
    this._wolMsg = "Sending...";
    this._render({ preserveScroll: true });
    try {
      await this._ws("wake_on_lan", { mac });
      this._wolMsg = "Magic packet sent!";
      this._showToast("Wake-on-LAN packet sent");
    } catch (e) {
      this._wolMsg = "Failed: " + (e?.message || e);
    }
    this._render({ preserveScroll: true });
  }

  async _loadSnapshot(channel) {
    if (!channel || this._snapBusy[channel]) return;
    this._snapBusy[channel] = true;
    this._render({ preserveScroll: true });
    try {
      const url = `/api/lan_network_map/snapshot/${encodeURIComponent(channel)}?t=${Date.now()}`;
      let resp;
      if (typeof this._hass?.fetchWithAuth === "function") {
        resp = await this._hass.fetchWithAuth(url);
      } else {
        const token = this._hass?.auth?.data?.access_token;
        const headers = token ? { Authorization: `Bearer ${token}` } : {};
        resp = await fetch(url, { headers });
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      if (this._snapUrls[channel]) URL.revokeObjectURL(this._snapUrls[channel]);
      this._snapUrls[channel] = URL.createObjectURL(blob);
    } catch (e) {
      this._error = `Snapshot Ch ${channel} unavailable (${e?.message || e})`;
    } finally {
      this._snapBusy[channel] = false;
      this._render({ preserveScroll: true });
    }
  }

  _groups() {
    return this._state?.groups || [];
  }

  _groupById(gid) {
    return this._groups().find((g) => g.id === gid) || null;
  }

  _allDevices() {
    const map = this._state?.devices || {};
    return Object.values(map).sort((a, b) => IP_ORDER(a.ip, b.ip));
  }

  _displayName(dev) {
    if (!dev) return "";
    const n = String(dev.name || "").trim();
    const h = String(dev.hostname || "").trim();
    if (n && n !== "--" && n !== dev.ip) return n;
    if (h && h !== "--" && h !== dev.ip) return h;
    return n || dev.ip || "";
  }

  _newDevices() {
    return this._state?.new_devices || [];
  }

  _recentJoins() {
    return this._state?.recent_joins || [];
  }

  _timeAgo(iso) {
    if (!iso) return "";
    const ts = Date.parse(iso);
    if (Number.isNaN(ts)) return "";
    const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (diffSec < 60) return "just now";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    if (diffSec < 172800) return "yesterday";
    return new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" });
  }

  async _acknowledgeNew({ key = "", ip = "", all = false } = {}) {
    try {
      const res = await this._ws("acknowledge_new", { key, ip, all });
      if (res?.state) this._state = res.state;
      if (this._selectedNode && this._state?.devices?.[this._selectedNode.ip]) {
        this._selectedNode = this._state.devices[this._selectedNode.ip];
      }
      this._showToast(all ? "All new devices marked as known" : "Device marked as known");
      this._render({ preserveScroll: true });
    } catch (e) {
      this._showToast("Failed to acknowledge: " + (e?.message || e), "err");
    }
  }

  _filteredDevices() {
    const q = this._search.trim().toLowerCase();
    return this._allDevices().filter((d) => {
      if (this._catFilter !== "all" && d.category !== this._catFilter) return false;
      if (this._groupFilter !== "all" && (d.group_id || "") !== this._groupFilter) return false;
      if (this._statusFilter === "online" && !d.online) return false;
      if (this._statusFilter === "offline" && d.online) return false;
      if (this._statusFilter === "new" && !d.is_new) return false;
      if (q) {
        const grp = this._groupById(d.group_id)?.name || "";
        const hay = `${d.ip} ${this._displayName(d)} ${d.hostname} ${d.mac} ${d.role} ${d.notes} ${d.category} ${grp}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  _subnetPrefix() {
    const subnet = this._state?.subnet || "192.168.100.0/24";
    return subnet.split("/")[0].split(".").slice(0, 3).join(".");
  }

  _getZoneForOctet(oct) {
    const zones = this._state?.zones || [];
    return zones.find((z) => oct >= z.start && oct <= z.end) || null;
  }

  _openMenu() {
    this.dispatchEvent(new CustomEvent("hass-toggle-menu", { bubbles: true, composed: true }));
  }

  _setTheme(mode) {
    this._themeMode = mode;
    this._writeStorage("lan_network_map_theme", mode);
    this._render({ preserveScroll: true });
  }

  _openEdit(dev, { isNewCell = false } = {}) {
    this._selectedNode = null;
    this._confirmDelete = false;
    const isNew = isNewCell || (!dev?.managed && !dev?.ip);
    const displayName = this._displayName(dev);
    this._editDevice = {
      ip: dev?.ip || "",
      _origIp: dev?.managed ? (dev?.ip || "") : "",
      name: displayName === dev?.ip ? "" : displayName,
      hostname: dev?.hostname || "",
      mac: dev?.mac || "",
      category: dev?.category || "client",
      role: dev?.role || "",
      parent_ip: dev?.parent_ip || "",
      group_id: dev?.group_id || "",
      ip_mode: dev?.ip_mode || "static",
      channel: dev?.channel ?? "",
      web_url: dev?.web_url || "",
      notes: dev?.notes || "",
      pinned: dev?.pinned ?? true,
      _isNew: isNew,
      _managed: !!dev?.managed,
    };
    this._render({ preserveScroll: true });
  }

  async _saveEditForm(form) {
    if (this._saving) return;
    const fd = new FormData(form);
    const chVal = String(fd.get("channel") || "").trim();
    const ip = String(fd.get("ip") || "").trim();
    const device = {
      ip,
      name: String(fd.get("name") || "").trim(),
      hostname: String(fd.get("hostname") || "").trim(),
      mac: String(fd.get("mac") || "").trim(),
      category: String(fd.get("category") || "client"),
      role: String(fd.get("role") || "").trim(),
      parent_ip: String(fd.get("parent_ip") || "").trim(),
      group_id: String(fd.get("group_id") || "").trim(),
      ip_mode: String(fd.get("ip_mode") || "static"),
      channel: chVal ? Number(chVal) : null,
      web_url: String(fd.get("web_url") || "").trim(),
      notes: String(fd.get("notes") || "").trim(),
      pinned: fd.get("pinned") === "on",
    };
    if (!device.ip) return;
    const oldIp = this._editDevice?._origIp || "";
    this._saving = true;
    this._render({ preserveScroll: true });
    try {
      const payload = oldIp && oldIp !== ip ? { device, old_ip: oldIp } : { device };
      const res = await this._ws("save_device", payload);
      if (res?.state) this._state = res.state;
      this._editDevice = null;
      this._confirmDelete = false;
      this._showToast(`Saved ${device.name || ip}`);
    } catch (e) {
      this._showToast("Save failed: " + (e?.message || e), "err");
    } finally {
      this._saving = false;
      this._render({ preserveScroll: true });
    }
  }

  async _deleteEditDevice() {
    const ip = this._editDevice?._origIp || this._editDevice?.ip;
    if (!ip) return;
    if (!this._confirmDelete) {
      this._confirmDelete = true;
      this._render({ preserveScroll: true });
      return;
    }
    this._saving = true;
    this._render({ preserveScroll: true });
    try {
      const res = await this._ws("delete_device", { ip });
      if (res?.state) this._state = res.state;
      this._editDevice = null;
      this._confirmDelete = false;
      this._showToast(`Removed custom entry for ${ip}`);
    } catch (e) {
      this._showToast("Delete failed: " + (e?.message || e), "err");
    } finally {
      this._saving = false;
      this._render({ preserveScroll: true });
    }
  }

  async _saveGroups(groups) {
    try {
      const res = await this._ws("save_groups", { groups });
      if (res?.state) this._state = res.state;
      else if (this._state) this._state.groups = res.groups || groups;
      this._collapsedByMode.groups = null;
      this._showToast("Groups updated");
      this._render({ preserveScroll: true });
    } catch (e) {
      this._showToast("Failed to save groups: " + (e?.message || e), "err");
    }
  }

  async _saveZones(zones) {
    try {
      const res = await this._ws("save_zones", { zones });
      if (res?.state) this._state = res.state;
      else if (this._state) this._state.zones = res.zones || zones;
      this._showZones = false;
      this._zonesDraft = null;
      this._showToast("IP zones saved");
      this._render({ preserveScroll: true });
    } catch (e) {
      this._showToast("Failed to save IP zones: " + (e?.message || e), "err");
    }
  }

  async _exportJson(copyOnly = false) {
    try {
      const data = await this._ws("export_topology");
      const jsonStr = JSON.stringify(data, null, 2);
      if (copyOnly) {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(jsonStr);
          this._showToast("Topology JSON copied to clipboard");
          return;
        }
        const ta = this.shadowRoot?.getElementById("importText");
        if (ta) { ta.value = jsonStr; ta.select(); }
        this._showToast("JSON placed in text box below");
        return;
      }
      const blob = new Blob([jsonStr], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "lan-network-topology.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this._showToast("Exported lan-network-topology.json");
    } catch (e) {
      this._showToast("Export failed: " + (e?.message || e), "err");
    }
  }

  async _importJson(text, replace) {
    try {
      const payload = JSON.parse(text);
      const res = await this._ws("import_topology", { payload, replace });
      if (res?.state) this._state = res.state;
      this._showImport = false;
      this._collapsedByMode = { links: null, groups: null, categories: null };
      this._needsFit = true;
      this._showToast("Topology imported");
      this._render();
    } catch (e) {
      this._showToast("Import failed: " + (e?.message || e), "err");
    }
  }

  /* ===================== SPARKLINE HELPER ===================== */

  _renderSparkline(history) {
    if (!Array.isArray(history) || history.length < 2) return "";
    const w = 248, h = 34;
    const nums = history.filter((x) => x != null);
    const maxV = Math.max(10, ...nums, 1);
    const step = w / Math.max(1, history.length - 1);
    const bars = history
      .map((v, i) => {
        const x = (i * step).toFixed(1);
        if (v == null) {
          return `<rect x="${x}" y="${h - 6}" width="5" height="6" rx="1.5" fill="#ef4444" opacity="0.85" />`;
        }
        const bh = Math.max(4, Math.round((v / maxV) * (h - 4)));
        const col = v > 120 ? "#f59e0b" : "#10b981";
        return `<rect x="${x}" y="${h - bh}" width="5" height="${bh}" rx="1.5" fill="${col}" opacity="0.85"><title>${v} ms</title></rect>`;
      })
      .join("");
    return `<svg class="spark" viewBox="0 0 ${w + 6} ${h}" width="100%" height="${h}">${bars}</svg>`;
  }

  /* ===================== GRAPHICAL SVG TOPOLOGY ENGINE ===================== */

  _getCollapsedSet(fullRoot) {
    let set = this._collapsedByMode[this._topoMode];
    if (set) return set;
    set = new Set();
    const totalDevs = this._allDevices().length;
    if (this._topoMode === "links") {
      // Keep backbone clean: start synthetic IoT & Client clusters collapsed
      set.add("__cluster_iot__");
      set.add("__cluster_clients__");
      // On phones, start sub-branches collapsed too so the backbone renders large and legible;
      // on desktop, collapse very large sub-branches (> 10 children) by default.
      const mobile = this._isMobileViewport();
      const walk = (node, depth) => {
        if (depth >= 1 && node.allChildren.length > (mobile ? 0 : 10)) set.add(node.id);
        for (const c of node.allChildren) walk(c, depth + 1);
      };
      if (fullRoot) walk(fullRoot, 0);
    } else if (this._topoMode === "groups") {
      // If larger network, start groups collapsed for instant clarity; user taps whichever group to open
      if (totalDevs > 16 && fullRoot) {
        for (const c of fullRoot.allChildren) set.add(c.id);
      } else {
        set.add("__grp_unassigned");
      }
    } else if (this._topoMode === "categories") {
      if (totalDevs > 16 && fullRoot) {
        for (const c of fullRoot.allChildren) set.add(c.id);
      }
    }
    this._collapsedByMode[this._topoMode] = set;
    return set;
  }

  _buildTopologyTree() {
    let devices = this._allDevices();
    const gwIp = this._state?.gateway || "192.168.100.1";
    if (this._hideOffline) {
      devices = devices.filter((d) => d.online || d.ip === gwIp);
    }
    if (!devices.length) return null;

    const byIp = new Map(devices.map((d) => [d.ip, d]));
    const rootDev = byIp.get(gwIp) || {
      ip: gwIp, name: "Main Gateway", category: "network", role: "Router / Gateway", online: true, latency_ms: null,
    };

    const sortDevs = (arr) =>
      [...arr].sort((a, b) => (CAT_ORDER[a.category] ?? 99) - (CAT_ORDER[b.category] ?? 99) || IP_ORDER(a.ip, b.ip));

    let fullRoot;

    // MODE 2: GROUP / LOCATION VIEW
    if (this._topoMode === "groups") {
      const groups = this._groups();
      const buckets = new Map();
      for (const g of groups) buckets.set(g.id, { group: g, items: [] });
      const unassigned = [];

      for (const d of devices) {
        if (d.ip === rootDev.ip) continue;
        if (d.group_id && buckets.has(d.group_id)) buckets.get(d.group_id).items.push(d);
        else unassigned.push(d);
      }

      const children = [];
      for (const { group, items } of buckets.values()) {
        if (!items.length) continue;
        const on = items.filter((x) => x.online).length;
        children.push({
          id: `__grp_${group.id}`,
          isCluster: true,
          clusterColor: group.color,
          dev: {
            ip: `${on}/${items.length} online`,
            name: group.name,
            category: "network",
            role: "Custom Group",
            online: on > 0,
          },
          allChildren: sortDevs(items).map((d) => ({ id: d.ip, dev: d, allChildren: [], isCluster: false })),
        });
      }
      if (unassigned.length) {
        const on = unassigned.filter((x) => x.online).length;
        children.push({
          id: "__grp_unassigned",
          isCluster: true,
          dev: {
            ip: `${on}/${unassigned.length} online`,
            name: "Unassigned",
            category: "client",
            role: "Assign groups via Edit",
            online: on > 0,
          },
          allChildren: sortDevs(unassigned).map((d) => ({ id: d.ip, dev: d, allChildren: [], isCluster: false })),
        });
      }
      fullRoot = { id: rootDev.ip, dev: rootDev, allChildren: children, isCluster: false };
    } else if (this._topoMode === "categories") {
      // MODE 3: CATEGORY VIEW
      const byCat = new Map();
      for (const d of devices) {
        if (d.ip === rootDev.ip) continue;
        const k = CATEGORY_META[d.category] ? d.category : "client";
        if (!byCat.has(k)) byCat.set(k, []);
        byCat.get(k).push(d);
      }
      const children = [];
      for (const [k, meta] of Object.entries(CATEGORY_META)) {
        const items = byCat.get(k);
        if (!items?.length) continue;
        const on = items.filter((x) => x.online).length;
        children.push({
          id: `__cat_${k}`,
          isCluster: true,
          clusterColor: meta.color,
          dev: {
            ip: `${on}/${items.length} online`,
            name: meta.label,
            category: k,
            role: "Category",
            online: on > 0,
          },
          allChildren: sortDevs(items).map((d) => ({ id: d.ip, dev: d, allChildren: [], isCluster: false })),
        });
      }
      fullRoot = { id: rootDev.ip, dev: rootDev, allChildren: children, isCluster: false };
    } else {
      // MODE 1 (DEFAULT): PHYSICAL LINK TREE
      const childMap = new Map();
      const unparentedIot = [];
      const unparentedClients = [];
      const clientCats = new Set(["pc", "phone", "client"]);

      for (const d of devices) {
        if (d.ip === rootDev.ip) continue;
        const pIp = d.parent_ip && byIp.has(d.parent_ip) && d.parent_ip !== d.ip ? d.parent_ip : "";
        if (pIp) {
          if (!childMap.has(pIp)) childMap.set(pIp, []);
          childMap.get(pIp).push(d);
        } else if (d.category === "iot") {
          unparentedIot.push(d);
        } else if (clientCats.has(d.category)) {
          unparentedClients.push(d);
        } else {
          if (!childMap.has(rootDev.ip)) childMap.set(rootDev.ip, []);
          childMap.get(rootDev.ip).push(d);
        }
      }

      const visited = new Set();
      const makeNode = (dev) => {
        if (visited.has(dev.ip)) return null;
        visited.add(dev.ip);
        const kids = sortDevs(childMap.get(dev.ip) || []).map((k) => makeNode(k)).filter(Boolean);
        return { id: dev.ip, dev, allChildren: kids, isCluster: false };
      };

      fullRoot = makeNode(rootDev);

      // Attach any orphaned parent cycles safely under root so no device ever vanishes
      const cycleOrphans = devices.filter((d) => !visited.has(d.ip) && !unparentedIot.includes(d) && !unparentedClients.includes(d));
      for (const orphan of sortDevs(cycleOrphans)) {
        if (!visited.has(orphan.ip)) {
          const n = makeNode(orphan);
          if (n) fullRoot.allChildren.push(n);
        }
      }

      if (unparentedIot.length) {
        const iotOnline = unparentedIot.filter((d) => d.online).length;
        fullRoot.allChildren.push({
          id: "__cluster_iot__",
          isCluster: true,
          clusterColor: CATEGORY_META.iot.color,
          dev: {
            ip: `${iotOnline}/${unparentedIot.length} online`,
            name: "Smart Home / IoT",
            category: "iot",
            role: "Unparented IoT devices",
            online: iotOnline > 0,
          },
          allChildren: sortDevs(unparentedIot).map((d) => ({ id: d.ip, dev: d, allChildren: [], isCluster: false })),
        });
      }

      if (unparentedClients.length) {
        const clOnline = unparentedClients.filter((d) => d.online).length;
        fullRoot.allChildren.push({
          id: "__cluster_clients__",
          isCluster: true,
          clusterColor: CATEGORY_META.phone.color,
          dev: {
            ip: `${clOnline}/${unparentedClients.length} online`,
            name: "PCs & Mobile",
            category: "phone",
            role: "Workstations & phones",
            online: clOnline > 0,
          },
          allChildren: sortDevs(unparentedClients).map((d) => ({ id: d.ip, dev: d, allChildren: [], isCluster: false })),
        });
      }
    }

    const collapsedSet = this._getCollapsedSet(fullRoot);

    const countDescendants = (n) => {
      let c = 0;
      for (const ch of n.allChildren) c += (ch.isCluster ? 0 : 1) + countDescendants(ch);
      return c;
    };

    const prune = (n, parentId = null) => {
      const descCount = countDescendants(n);
      const isCollapsed = n.allChildren.length > 0 && collapsedSet.has(n.id);
      const visibleChildren = isCollapsed ? [] : n.allChildren.map((ch) => prune(ch, n.id));
      return {
        id: n.id,
        parentId,
        dev: n.dev,
        isCluster: !!n.isCluster,
        clusterColor: n.clusterColor || null,
        hasChildren: n.allChildren.length > 0,
        childCount: n.allChildren.length,
        descCount,
        collapsed: isCollapsed,
        children: visibleChildren,
        allChildren: n.allChildren,
      };
    };

    return prune(fullRoot, null);
  }

  _layoutTree(root) {
    const isH = this._layoutDir === "horizontal";
    const isMobile = this._isMobileViewport();
    const NODE_W = 232;
    const NODE_H = 72;
    const GAP_X = isH ? (isMobile ? 76 : 96) : 22;
    const GAP_Y = isH ? 18 : 82;
    const PANEL_PAD = 14;
    const PANEL_HEAD = 26;
    const CELL_GAP_X = 12;
    const CELL_GAP_Y = 10;

    // Group >= 4 pure-leaf children of any node into a compact multi-column Leaf Panel
    // instead of a giant 1-column skyscraper.
    const packLayoutNodes = (node) => {
      if (!node.children.length) {
        return { ...node, layoutChildren: [] };
      }
      const subBranches = [];
      const leaves = [];
      for (const ch of node.children) {
        if (ch.hasChildren) subBranches.push(packLayoutNodes(ch));
        else leaves.push({ ...ch, layoutChildren: [] });
      }

      const layoutChildren = [...subBranches];
      if (leaves.length >= 4) {
        const maxCols = isMobile ? 2 : isH ? 3 : 3;
        const cols = leaves.length <= 4 ? 2 : leaves.length <= 9 ? Math.min(3, maxCols) : Math.min(isMobile ? 2 : 4, Math.ceil(Math.sqrt(leaves.length)));
        const rows = Math.ceil(leaves.length / cols);
        const pw = PANEL_PAD * 2 + cols * NODE_W + (cols - 1) * CELL_GAP_X;
        const ph = PANEL_HEAD + PANEL_PAD + rows * NODE_H + (rows - 1) * CELL_GAP_Y;
        const onlineCnt = leaves.filter((l) => l.dev.online).length;
        layoutChildren.push({
          id: `__panel_${node.id}`,
          parentId: node.id,
          isLeafPanel: true,
          panelAccent: node.clusterColor || (CATEGORY_META[node.dev.category] || CATEGORY_META.client).color,
          panelTitle: `${leaves.length} devices · ${onlineCnt} online`,
          cols,
          rows,
          w: pw,
          h: ph,
          leaves,
          dev: { online: onlineCnt > 0, category: node.dev.category },
          layoutChildren: [],
        });
      } else {
        for (const l of leaves) layoutChildren.push(l);
      }

      return { ...node, layoutChildren };
    };

    const packedRoot = packLayoutNodes(root);

    const nodes = [];
    const panels = [];
    const edges = [];
    const byId = new Map();

    const measure = (item) => {
      const ownW = item.isLeafPanel ? item.w : NODE_W;
      const ownH = item.isLeafPanel ? item.h : NODE_H;
      item.w = ownW;
      item.h = ownH;
      if (!item.layoutChildren.length) {
        item._span = isH ? ownH : ownW;
        item._depthSize = isH ? ownW : ownH;
        return item._span;
      }
      const gap = isH ? GAP_Y : GAP_X;
      let total = 0;
      item.layoutChildren.forEach((c, idx) => {
        total += measure(c);
        if (idx > 0) total += gap;
      });
      item._span = Math.max(isH ? ownH : ownW, total);
      return item._span;
    };
    measure(packedRoot);

    const place = (item, xCursor, yCursor, spanOffset) => {
      const mySize = isH ? item.h : item.w;
      const centerPos = spanOffset + (item._span - mySize) / 2;
      item.x = isH ? xCursor : 36 + centerPos;
      item.y = isH ? 36 + centerPos : yCursor;

      if (item.isLeafPanel) {
        panels.push(item);
        byId.set(item.id, item);
        item.leaves.forEach((leaf, idx) => {
          const col = idx % item.cols;
          const row = Math.floor(idx / item.cols);
          leaf.x = item.x + PANEL_PAD + col * (NODE_W + CELL_GAP_X);
          leaf.y = item.y + PANEL_HEAD + row * (NODE_H + CELL_GAP_Y);
          leaf.w = NODE_W;
          leaf.h = NODE_H;
          leaf.inPanelId = item.id;
          nodes.push(leaf);
          byId.set(leaf.id, leaf);
        });
        return;
      }

      nodes.push(item);
      byId.set(item.id, item);

      let cursor = spanOffset;
      const gap = isH ? GAP_Y : GAP_X;
      const nextX = isH ? item.x + item.w + GAP_X : xCursor;
      const nextY = isH ? yCursor : item.y + item.h + GAP_Y;
      for (const c of item.layoutChildren) {
        place(c, nextX, nextY, cursor);
        edges.push({ from: item, to: c });
        cursor += c._span + gap;
      }
    };

    place(packedRoot, 36, 36, 0);

    // Compute subtree bounding boxes for smooth focus-on-expand
    const computeSubtreeBounds = (item) => {
      let minX = item.x, minY = item.y, maxX = item.x + item.w, maxY = item.y + item.h;
      for (const c of item.layoutChildren || []) {
        const b = computeSubtreeBounds(c);
        minX = Math.min(minX, b.minX);
        minY = Math.min(minY, b.minY);
        maxX = Math.max(maxX, b.maxX);
        maxY = Math.max(maxY, b.maxY);
      }
      item._bounds = { minX, minY, maxX, maxY };
      return item._bounds;
    };
    computeSubtreeBounds(packedRoot);

    const allBoxes = [...nodes, ...panels];
    return {
      nodes,
      panels,
      edges,
      byId,
      width: Math.max(...allBoxes.map((n) => n.x + n.w)) + 64,
      height: Math.max(...allBoxes.map((n) => n.y + n.h)) + 64,
    };
  }

  _toggleTopoNode(nodeId) {
    const set = this._collapsedByMode[this._topoMode] || new Set();
    const wasCollapsed = set.has(nodeId);

    // Capture current screen position of toggled node before re-layout
    const prevNode = this._lastLayout?.byId?.get(nodeId);
    if (prevNode) {
      this._anchorBefore = {
        id: nodeId,
        screenX: prevNode.x * this._zoom + this._panX,
        screenY: prevNode.y * this._zoom + this._panY,
      };
    }

    if (wasCollapsed) {
      set.delete(nodeId);
      this._pendingFocusId = nodeId;
    } else {
      set.add(nodeId);
      this._pendingFocusId = null;
    }
    this._collapsedByMode[this._topoMode] = set;
    this._needsFit = false;
    this._render({ preserveScroll: true });
  }

  _expandCollapseAll(expand) {
    const root = this._buildTopologyTree();
    if (!root) return;
    const set = new Set();
    if (!expand) {
      const walk = (n, depth) => {
        if (depth >= 1 && n.allChildren?.length) set.add(n.id);
        for (const c of n.allChildren || []) walk(c, depth + 1);
      };
      walk(root, 0);
    }
    this._collapsedByMode[this._topoMode] = set;
    this._pendingFocusId = null;
    this._anchorBefore = null;
    this._needsFit = true;
    this._render({ preserveScroll: true });
  }

  _locateOnMap(ip) {
    if (!ip || !this._state?.devices?.[ip]) return;
    this._tab = "topology";
    this._topoMode = "links";
    this._hideOffline = false;
    // Build full links tree to find all ancestors of `ip` and uncollapse them
    const root = this._buildTopologyTree();
    if (root) {
      const set = this._getCollapsedSet(root);
      const findPath = (node, targetIp, path) => {
        if (node.id === targetIp) return [...path, node.id];
        for (const ch of node.allChildren || []) {
          const found = findPath(ch, targetIp, [...path, node.id]);
          if (found) return found;
        }
        return null;
      };
      const path = findPath(root, ip, []);
      if (path) {
        for (const ancestorId of path) set.delete(ancestorId);
      }
    }
    this._selectedNode = this._state.devices[ip];
    this._pingResult = null;
    this._wolMsg = "";
    this._needsFit = false;
    this._anchorBefore = null;
    this._pendingFocusId = ip;
    this._render();
  }

  _getHighlightSets(layout) {
    if (!this._selectedNode) return null;
    const selId = this._selectedNode.ip;
    const selNode = layout.byId.get(selId);
    if (!selNode) return null;

    const activeIds = new Set([selId]);
    const activeEdgeKeys = new Set();

    // Walk up ancestors to gateway
    let cur = selNode;
    while (cur && cur.parentId) {
      activeIds.add(cur.parentId);
      if (cur.inPanelId) {
        activeIds.add(cur.inPanelId);
        activeEdgeKeys.add(`${cur.parentId}->${cur.inPanelId}`);
      } else {
        activeEdgeKeys.add(`${cur.parentId}->${cur.id}`);
      }
      cur = layout.byId.get(cur.parentId);
    }

    // Also highlight direct visible children
    for (const c of selNode.layoutChildren || []) {
      activeIds.add(c.id);
      activeEdgeKeys.add(`${selNode.id}->${c.id}`);
      if (c.isLeafPanel) {
        for (const leaf of c.leaves) activeIds.add(leaf.id);
      }
    }

    return { activeIds, activeEdgeKeys };
  }

  _renderTopologyView() {
    const root = this._buildTopologyTree();
    if (!root) return `<div class="empty-card">No devices yet. Click <strong>Scan Now</strong> or <strong>JSON</strong> to import.</div>`;
    const layout = this._layoutTree(root);
    this._lastLayout = layout;
    const { nodes, panels, edges, width, height } = layout;
    const isH = this._layoutDir === "horizontal";
    const isDark = this._effectiveTheme() === "dark";
    const hi = this._getHighlightSets(layout);

    const edgeBg = isDark ? "#334155" : "#cbd5e1";
    const nodeFill = isDark ? "#1e293b" : "#ffffff";
    const nodeStroke = isDark ? "#334155" : "#cbd5e1";
    const panelFill = isDark ? "rgba(30,41,59,0.55)" : "rgba(241,245,249,0.85)";
    const textMain = isDark ? "#f1f5f9" : "#0f172a";
    const textSub = isDark ? "#94a3b8" : "#64748b";
    const chipBg = isDark ? "#0f172a" : "#f1f5f9";
    const badgeBg = isDark ? "#0f172a" : "#ffffff";

    // Count how many collapsible branches are currently collapsed
    const collapsedSet = this._collapsedByMode[this._topoMode] || new Set();
    const anyCollapsed = collapsedSet.size > 0;

    const edgesSvg = edges
      .map(({ from, to }) => {
        const edgeKey = `${from.id}->${to.id}`;
        const isHi = !hi || hi.activeEdgeKeys.has(edgeKey);
        const meta = CATEGORY_META[to.dev?.category] || CATEGORY_META.client;
        const isWireless = !to.isLeafPanel && (to.dev?.category === "bridge" || /link|bridge|wifi|repeater|deco/i.test(`${to.dev?.role || ""} ${to.dev?.name || ""}`));
        const isOnline = to.dev?.online !== false;
        const stroke = isOnline ? (to.panelAccent || to.clusterColor || meta.color) : "#ef4444";
        const dash = !isOnline ? "5 5" : isWireless ? "7 4" : "";
        const pillW = from.hasChildren ? (from.descCount >= 10 ? 42 : 36) : 0;
        let d;
        if (isH) {
          const x1 = from.x + from.w + (pillW ? pillW + 5 : 0);
          const y1 = from.y + from.h / 2;
          const x2 = to.x;
          const y2 = to.isLeafPanel ? Math.min(to.y + to.h - 24, Math.max(to.y + 32, y1)) : to.y + to.h / 2;
          const mx = x1 + (x2 - x1) * 0.5;
          d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
        } else {
          const x1 = from.x + from.w / 2;
          const y1 = from.y + from.h + (pillW ? 27 : 0);
          const x2 = to.isLeafPanel ? Math.min(to.x + to.w - 36, Math.max(to.x + 36, x1)) : to.x + to.w / 2;
          const y2 = to.y;
          const my = y1 + (y2 - y1) * 0.5;
          d = `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
        }
        const op = isHi ? (isOnline ? "0.9" : "0.78") : "0.22";
        const sw = hi && isHi ? "2.8" : "2";
        return `<path d="${d}" fill="none" stroke="${edgeBg}" stroke-width="${hi && isHi ? 4.5 : 3}" opacity="${isHi ? "0.35" : "0.12"}" /><path d="${d}" fill="none" stroke="${stroke}" stroke-width="${sw}" ${dash ? `stroke-dasharray="${dash}"` : ""} opacity="${op}" />`;
      })
      .join("");

    const panelsSvg = panels
      .map((p) => {
        const isHi = !hi || hi.activeIds.has(p.id);
        return `
          <g class="svg-panel" transform="translate(${p.x},${p.y})" opacity="${isHi ? "1" : "0.48"}">
            <rect x="0" y="0" width="${p.w}" height="${p.h}" rx="14" ry="14" fill="${panelFill}" stroke="${p.panelAccent}" stroke-opacity="0.4" stroke-width="1.4" stroke-dasharray="6 4" />
            <circle cx="15" cy="14" r="3.5" fill="${p.panelAccent}" />
            <text x="25" y="17.5" font-size="11" font-weight="700" fill="${textSub}">${esc(p.panelTitle)}</text>
          </g>`;
      })
      .join("");

    const nodesSvg = nodes
      .map((n) => {
        const d = n.dev;
        const meta = CATEGORY_META[d.category] || CATEGORY_META.client;
        const accent = n.clusterColor || meta.color;
        const selected = !n.isCluster && this._selectedNode && this._selectedNode.ip === d.ip;
        const isHi = !hi || hi.activeIds.has(n.id);
        const isNewDev = !n.isCluster && !!d.is_new;
        const borderCol = selected ? accent : isNewDev ? "#f59e0b" : d.online ? nodeStroke : "#fca5a5";
        const lat = d.latency_ms != null ? `${d.latency_ms}ms` : d.online ? "UP" : "OFF";
        const latColor = d.online ? "#059669" : "#dc2626";
        const latBg = d.online ? "rgba(16,185,129,0.14)" : "rgba(239,68,68,0.14)";
        const dispName = n.isCluster ? d.name : this._displayName(d);
        const subRaw = n.isCluster
          ? (n.collapsed ? `Tap to expand ${n.childCount} items` : `Tap to collapse`)
          : (d.role || (d.hostname && d.hostname !== dispName ? d.hostname : "") || meta.label);
        const subText = trunc(subRaw, d.channel ? 20 : 28);
        const titleTip = n.isCluster
          ? `${dispName} — ${d.ip}`
          : `${dispName} (${d.ip})${d.hostname && d.hostname !== dispName ? ` · ${d.hostname}` : ""}${d.role ? ` · ${d.role}` : ""}`;

        const dataAttr = n.isCluster
          ? `data-toggle-node="${esc(n.id)}"`
          : `data-node-ip="${esc(d.ip)}"`;

        // Interactive expand/collapse toggle pill placed cleanly outside the card edge so it never overlaps badges
        let togglePill = "";
        if (n.hasChildren) {
          const pillW = n.descCount >= 10 ? 42 : 36;
          const pillH = 22;
          const px = isH ? n.w + 5 : n.w / 2 - pillW / 2;
          const py = isH ? n.h / 2 - pillH / 2 : n.h + 5;
          const symbol = n.collapsed ? `+${n.descCount}` : `−${n.descCount}`;
          const pillFill = n.collapsed ? accent : badgeBg;
          const pillText = n.collapsed ? "#ffffff" : accent;
          const stem = isH
            ? `<line x1="-5" y1="${pillH / 2}" x2="0" y2="${pillH / 2}" stroke="${accent}" stroke-width="2" />`
            : `<line x1="${pillW / 2}" y1="-5" x2="${pillW / 2}" y2="0" stroke="${accent}" stroke-width="2" />`;
          togglePill = `
            <g class="svg-toggle" data-toggle-node="${esc(n.id)}" transform="translate(${px},${py})">
              ${stem}
              <rect x="-5" y="-5" width="${pillW + 10}" height="${pillH + 10}" fill="transparent" />
              <rect x="0" y="0" width="${pillW}" height="${pillH}" rx="11" fill="${pillFill}" stroke="${accent}" stroke-width="1.5" />
              <text x="${pillW / 2}" y="14.5" text-anchor="middle" font-size="10.5" font-weight="800" fill="${pillText}">${esc(symbol)}</text>
            </g>`;
        }

        return `
          <g class="svg-node ${n.isCluster ? "is-cluster" : ""}" transform="translate(${n.x},${n.y})" ${dataAttr} opacity="${isHi ? "1" : "0.44"}">
            <title>${esc(titleTip)}</title>
            <rect class="node-bg" x="0" y="0" width="${n.w}" height="${n.h}" rx="12" ry="12" fill="${nodeFill}" stroke="${borderCol}" stroke-width="${selected ? 2.5 : isNewDev ? 2.1 : 1.3}" ${n.isCluster ? 'stroke-dasharray="5 3"' : ""} />
            <rect x="0" y="0" width="5" height="${n.h}" rx="3" fill="${isNewDev ? "#f59e0b" : accent}" />
            <rect x="13" y="16" width="34" height="34" rx="9" fill="${meta.soft}" />
            <text x="30" y="38.5" text-anchor="middle" font-size="17">${meta.icon}</text>
            ${isNewDev
              ? `<rect x="${n.w - 42}" y="7" width="34" height="14" rx="7" fill="#f59e0b" /><text x="${n.w - 25}" y="17" text-anchor="middle" font-size="8.5" font-weight="800" fill="#ffffff">NEW</text>`
              : `<circle cx="${n.w - 13}" cy="14" r="4.5" fill="${d.online ? "#10b981" : "#ef4444"}" />`
            }
            <g clip-path="url(#nc-title)">
              <text x="54" y="25" font-size="12.5" font-weight="700" fill="${textMain}">${esc(trunc(dispName, 23))}</text>
            </g>
            <rect x="54" y="31" width="${n.isCluster ? 124 : 108}" height="17" rx="4" fill="${chipBg}" />
            <text x="59" y="43" font-size="10.5" font-weight="600" font-family="ui-monospace,Consolas,monospace" fill="${textMain}">${esc(trunc(d.ip, 17))}</text>
            ${!n.isCluster ? `<rect x="${n.w - 58}" y="31" width="46" height="17" rx="8.5" fill="${latBg}" /><text x="${n.w - 35}" y="43" text-anchor="middle" font-size="9.5" font-weight="700" fill="${latColor}">${esc(lat)}</text>` : ""}
            <g clip-path="url(#${d.channel ? "nc-sub-ch" : "nc-sub"})">
              <text x="54" y="61" font-size="10.5" fill="${textSub}">${esc(subText)}</text>
            </g>
            ${d.channel ? `<rect x="${n.w - 44}" y="51" width="34" height="14" rx="7" fill="${meta.soft}" /><text x="${n.w - 27}" y="61" text-anchor="middle" font-size="9" font-weight="700" fill="${meta.color}">Ch ${esc(d.channel)}</text>` : ""}
            ${togglePill}
          </g>`;
      })
      .join("");

    // Inspector Popover (Floating Card on Desktop, Bottom Sheet on Phone)
    let inspectorHtml = "";
    if (this._selectedNode) {
      const s = this._selectedNode;
      const dispName = this._displayName(s);
      const meta = CATEGORY_META[s.category] || CATEGORY_META.client;
      const grp = this._groupById(s.group_id);
      const url = s.web_url || (WEB_UI_CATS.has(s.category) ? `http://${s.ip}` : "");
      const canWol = s.mac && ["pc", "server", "nas", "client"].includes(s.category);
      const canSnap = s.channel && this._state?.nvr_ok;
      const snapUrl = canSnap ? this._snapUrls[s.channel] : "";
      const pingOut = this._pingResult && this._pingResult.ip === s.ip ? this._pingResult : null;

      inspectorHtml = `
        <div class="insp-scrim" id="inspScrim"></div>
        <div class="topo-inspector">
          <div class="sheet-handle"></div>
          <div class="insp-head">
            <div class="insp-title">
              <span class="status-dot ${s.online ? "online" : "offline"}"></span>
              <strong>${esc(dispName)}</strong>
              ${s.is_new ? `<span class="new-pill">NEW</span>` : ""}
              <span class="cat-pill" style="background:${meta.soft};color:${meta.color}">${esc(meta.label)}</span>
            </div>
            <button class="btn-icon" id="closeInspector" aria-label="Close">✕</button>
          </div>
          <div class="insp-rows">
            <div><span>IP / Mode</span><span><span class="ip-chip">${esc(s.ip)}</span> <span class="mode-pill mode-${esc(s.ip_mode || "dhcp")}">${esc(s.ip_mode || "dhcp")}</span></span></div>
            <div><span>Status</span><strong style="color:${s.online ? "var(--ok)" : "var(--down)"}">${s.online ? "Online" : "Offline"}${s.latency_ms != null ? ` · ${s.latency_ms} ms` : ""}${s.uptime_pct != null ? ` · ${s.uptime_pct}%` : ""}</strong></div>
            ${grp ? `<div><span>Group</span><span class="grp-pill" style="--gc:${esc(grp.color)}">${esc(grp.name)}</span></div>` : ""}
            ${s.hostname ? `<div><span>Hostname</span><span class="insp-val">${esc(s.hostname)}</span></div>` : ""}
            ${s.role ? `<div><span>Role</span><span class="insp-val">${esc(s.role)}</span></div>` : ""}
            ${s.mac ? `<div><span>MAC</span><span class="mono">${esc(s.mac)}</span></div>` : ""}
            ${s.parent_ip ? `<div><span>Parent</span><span class="ip-chip">${esc(s.parent_ip)}</span></div>` : ""}
            ${s.first_seen ? `<div><span>First Seen</span><span class="insp-val">${esc(this._timeAgo(s.first_seen))}</span></div>` : ""}
            ${s.notes ? `<div><span>Notes</span><span class="insp-val">${esc(s.notes)}</span></div>` : ""}
          </div>
          ${s.open_ports?.length ? `<div class="port-row">${s.open_ports.map((p) => `<span class="port-chip">:${p}</span>`).join("")}</div>` : ""}
          ${s.history?.length > 1 ? `<div class="spark-wrap"><div class="spark-lbl">Recent Latency (${s.history.length} scans)</div>${this._renderSparkline(s.history)}</div>` : ""}
          ${pingOut ? `<div class="ping-box">${pingOut.error ? esc(pingOut.error) : `5x Ping: <strong>${pingOut.min_ms ?? "-"} / ${pingOut.avg_ms ?? "-"} / ${pingOut.max_ms ?? "-"} ms</strong> · ${pingOut.loss_pct}% loss`}</div>` : ""}
          ${this._wolMsg ? `<div class="ping-box">${esc(this._wolMsg)}</div>` : ""}
          ${snapUrl ? `<img class="insp-snap" src="${snapUrl}" alt="Snapshot" data-lightbox="${snapUrl}" title="Click to enlarge" />` : ""}
          <div class="insp-actions">
            ${s.is_new ? `<button class="btn-amber-sm" data-ack-ip="${esc(s.ip)}" data-ack-key="${esc(s.known_key || "")}">✓ Mark Known</button>` : ""}
            ${url ? `<a class="btn-primary-sm" href="${esc(url)}" target="_blank" rel="noopener">Open ↗</a>` : ""}
            <button class="btn-sm" id="inspPingBtn" data-ping-ip="${esc(s.ip)}" ${this._pingBusy ? "disabled" : ""}>${this._pingBusy ? "Pinging..." : "📶 5x Ping"}</button>
            ${canSnap ? `<button class="btn-sm" data-snap-ch="${esc(s.channel)}" ${this._snapBusy[s.channel] ? "disabled" : ""}>${this._snapBusy[s.channel] ? "Loading..." : "📷 Preview"}</button>` : ""}
            ${canWol ? `<button class="btn-sm" id="inspWolBtn" data-wol-mac="${esc(s.mac)}">⚡ Wake</button>` : ""}
            <button class="btn-sm" data-edit-ip="${esc(s.ip)}">✎ Edit</button>
          </div>
        </div>`;
    }

    const allDevs = this._allDevices();

    return `
      <div class="topo-shell">
        <div class="topo-toolbar">
          <div class="topo-controls">
            <div class="seg-group">
              <button class="btn-sm ${this._topoMode === "links" ? "btn-active" : ""}" data-topo-mode="links">🔗 Links</button>
              <button class="btn-sm ${this._topoMode === "groups" ? "btn-active" : ""}" data-topo-mode="groups">🏷️ Groups</button>
              <button class="btn-sm ${this._topoMode === "categories" ? "btn-active" : ""}" data-topo-mode="categories">📂 Categories</button>
            </div>
            <button class="btn-sm" id="expandToggleAllBtn" title="${anyCollapsed ? "Expand all branches" : "Collapse branches"}">${anyCollapsed ? "⊞ Expand All" : "⊟ Collapse"}</button>
            <button class="btn-sm" id="layoutDirBtn">${isH ? "⇅ Vertical" : "⇄ Horizontal"}</button>
            <button class="btn-sm ${this._hideOffline ? "btn-active" : ""}" id="toggleOfflineBtn">${this._hideOffline ? "👁️ Show Off" : "● Online"}</button>
            <div class="zoom-group">
              <button class="btn-sm" id="zoomOutBtn" title="Zoom Out">－</button>
              <button class="btn-sm" id="zoomFitBtn" title="Fit map">⤢ Fit</button>
              <button class="btn-sm" id="zoomInBtn" title="Zoom In">＋</button>
            </div>
            <select class="topo-jump" id="topoJumpSelect" aria-label="Find device on map">
              <option value="">🔍 Find device...</option>
              ${allDevs.map((d) => `<option value="${esc(d.ip)}">${esc(this._displayName(d))} (${esc(d.ip)})</option>`).join("")}
            </select>
          </div>
          <div class="topo-hint">Tap +/− pills to expand branches · Pinch or scroll to zoom · Tap node to trace path</div>
        </div>

        <div class="topo-viewport" id="topoViewport">
          <svg id="topoSvg" width="100%" height="100%">
            <defs>
              <pattern id="dotGrid" width="22" height="22" patternUnits="userSpaceOnUse">
                <circle cx="2" cy="2" r="1" fill="${isDark ? "rgba(148,163,184,0.16)" : "rgba(100,116,139,0.18)"}" />
              </pattern>
              <clipPath id="nc-title"><rect x="52" y="6" width="158" height="24" /></clipPath>
              <clipPath id="nc-sub"><rect x="52" y="48" width="170" height="19" /></clipPath>
              <clipPath id="nc-sub-ch"><rect x="52" y="48" width="132" height="19" /></clipPath>
            </defs>
            <rect width="100%" height="100%" fill="url(#dotGrid)" />
            <g id="topoWorld" transform="translate(${this._panX},${this._panY}) scale(${this._zoom})">
              ${edgesSvg}
              ${panelsSvg}
              ${nodesSvg}
            </g>
          </svg>
          <div class="topo-legend">
            <span><i class="leg-line solid"></i>Wired</span>
            <span><i class="leg-line dashed"></i>Wireless</span>
            <span><i class="leg-line down"></i>Offline</span>
          </div>
          ${inspectorHtml}
        </div>
      </div>`;
  }

  _fitTopology() {
    const vp = this.shadowRoot?.getElementById("topoViewport");
    const layout = this._lastLayout;
    if (!vp || !layout) return;
    const rect = vp.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const pad = this._isMobileViewport() ? 16 : 28;
    const scaleX = (rect.width - pad * 2) / layout.width;
    const scaleY = (rect.height - pad * 2) / layout.height;
    this._zoom = Math.max(0.18, Math.min(1.08, Math.min(scaleX, scaleY)));
    this._panX = (rect.width - layout.width * this._zoom) / 2;
    this._panY = (rect.height - layout.height * this._zoom) / 2;
    this._needsFit = false;
    this._applyTransform();
  }

  _focusOnNode(nodeId) {
    const vp = this.shadowRoot?.getElementById("topoViewport");
    const layout = this._lastLayout;
    if (!vp || !layout) return;
    const item = layout.byId.get(nodeId);
    if (!item) return;
    const rect = vp.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const b = item._bounds || { minX: item.x, minY: item.y, maxX: item.x + item.w, maxY: item.y + item.h };
    const bw = Math.max(260, b.maxX - b.minX + 56);
    const bh = Math.max(120, b.maxY - b.minY + 56);

    // Keep user's readable zoom if the expanded subtree fits, otherwise gently zoom to fit JUST this branch
    const fitScale = Math.min((rect.width - 32) / bw, (rect.height - 32) / bh);
    const targetZoom = Math.max(0.45, Math.min(1.05, Math.min(this._zoom < 0.65 ? Math.max(this._zoom, Math.min(0.95, fitScale)) : this._zoom, fitScale)));
    this._zoom = Number.isFinite(targetZoom) ? targetZoom : 0.85;

    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    this._panX = rect.width / 2 - cx * this._zoom;
    this._panY = rect.height / 2 - cy * this._zoom;
    this._applyTransform();
  }

  _restoreAnchor(anchor) {
    const layout = this._lastLayout;
    const item = layout?.byId?.get(anchor.id);
    if (!item) return;
    this._panX = anchor.screenX - item.x * this._zoom;
    this._panY = anchor.screenY - item.y * this._zoom;
    this._applyTransform();
  }

  _zoomAt(factor, clientX = null, clientY = null) {
    const vp = this.shadowRoot?.getElementById("topoViewport");
    if (!vp) return;
    const rect = vp.getBoundingClientRect();
    const ox = clientX != null ? clientX - rect.left : rect.width / 2;
    const oy = clientY != null ? clientY - rect.top : rect.height / 2;
    const nextZoom = Math.max(0.18, Math.min(2.4, this._zoom * factor));
    const ratio = nextZoom / this._zoom;
    this._panX = ox - (ox - this._panX) * ratio;
    this._panY = oy - (oy - this._panY) * ratio;
    this._zoom = nextZoom;
    this._applyTransform();
  }

  _applyTransform() {
    const world = this.shadowRoot?.getElementById("topoWorld");
    if (world) world.setAttribute("transform", `translate(${this._panX.toFixed(1)},${this._panY.toFixed(1)}) scale(${this._zoom.toFixed(3)})`);
  }

  /* ===================== LIST TREE, TABLE/CARDS, IP MAP, CAMERAS ===================== */

  _renderTreeNode(dev, childrenMap, depth = 0, visited = new Set()) {
    if (!dev || visited.has(dev.ip)) return "";
    visited.add(dev.ip);
    const dispName = this._displayName(dev);
    const meta = CATEGORY_META[dev.category] || CATEGORY_META.client;
    const grp = this._groupById(dev.group_id);
    const kids = (childrenMap.get(dev.ip) || []).sort((a, b) => IP_ORDER(a.ip, b.ip));
    const url = dev.web_url || (WEB_UI_CATS.has(dev.category) ? `http://${dev.ip}` : "");
    const lat = dev.latency_ms != null ? `${dev.latency_ms} ms` : dev.online ? "online" : "offline";
    return `
      <div class="tree-branch depth-${Math.min(depth, 4)}">
        <div class="tree-card ${dev.online ? "is-online" : "is-offline"}" data-edit-ip="${esc(dev.ip)}">
          <div class="tree-card-left">
            <span class="status-dot ${dev.online ? "online" : "offline"}"></span>
            <span class="cat-icon" style="background:${meta.soft};color:${meta.color}">${meta.icon}</span>
            <div class="tree-meta">
              <div class="tree-title-row">
                <span class="dev-name">${esc(dispName)}</span>
                ${dev.is_new ? `<span class="new-pill">NEW</span>` : ""}
                <span class="ip-chip">${esc(dev.ip)}</span>
                <span class="cat-pill" style="background:${meta.soft};color:${meta.color}">${esc(meta.label)}</span>
                ${grp ? `<span class="grp-pill" style="--gc:${esc(grp.color)}">${esc(grp.name)}</span>` : ""}
                ${dev.channel ? `<span class="ch-pill">Ch ${esc(dev.channel)}</span>` : ""}
              </div>
              <div class="tree-sub">
                ${dev.hostname && dev.hostname !== dispName ? `<span>${esc(dev.hostname)}</span> · ` : ""}
                ${dev.role ? `<span>${esc(dev.role)}</span>` : ""}
                ${dev.mac ? ` · <span class="mono">${esc(dev.mac)}</span>` : ""}
              </div>
            </div>
          </div>
          <div class="tree-card-right">
            <span class="mode-pill mode-${esc(dev.ip_mode || "dhcp")}">${esc(dev.ip_mode || "dhcp")}</span>
            <span class="lat-pill ${dev.online ? "ok" : "down"}">${esc(lat)}</span>
            <button class="btn-icon" data-locate-ip="${esc(dev.ip)}" title="Locate on Map">📍</button>
            ${url ? `<a class="btn-link" href="${esc(url)}" target="_blank" rel="noopener" data-stop="1">Open ↗</a>` : ""}
            <button class="btn-icon" data-edit-ip="${esc(dev.ip)}" title="Edit">✎</button>
          </div>
        </div>
        ${kids.length ? `<div class="tree-children">${kids.map((k) => this._renderTreeNode(k, childrenMap, depth + 1, visited)).join("")}</div>` : ""}
      </div>`;
  }

  _renderTreeView() {
    const devices = this._allDevices();
    if (!devices.length) return `<div class="empty-card">No devices discovered yet.</div>`;
    const gwIp = this._state?.gateway || "192.168.100.1";
    const byIp = new Map(devices.map((d) => [d.ip, d]));
    const root = byIp.get(gwIp) || devices.find((d) => d.category === "network") || devices[0];

    const childrenMap = new Map();
    const bucketIot = [], bucketClients = [], directRoot = [];
    for (const d of devices) {
      if (d.ip === root.ip) continue;
      if (d.parent_ip && byIp.has(d.parent_ip) && d.parent_ip !== d.ip) {
        if (!childrenMap.has(d.parent_ip)) childrenMap.set(d.parent_ip, []);
        childrenMap.get(d.parent_ip).push(d);
      } else if (d.category === "iot") {
        bucketIot.push(d);
      } else if (["pc", "phone", "client"].includes(d.category)) {
        bucketClients.push(d);
      } else {
        directRoot.push(d);
      }
    }

    const visited = new Set();
    const directMap = new Map(childrenMap);
    directMap.set(root.ip, [...(childrenMap.get(root.ip) || []), ...directRoot]);
    let mainTreeHtml = this._renderTreeNode(root, directMap, 0, visited);

    // Include any orphaned cyclic devices instead of dropping them silently
    const unvisitedNonBucket = devices.filter((d) => !visited.has(d.ip) && !bucketIot.includes(d) && !bucketClients.includes(d));
    for (const d of unvisitedNonBucket) {
      if (!visited.has(d.ip)) mainTreeHtml += this._renderTreeNode(d, directMap, 0, visited);
    }

    const renderBucket = (key, title, icon, items, catKey) => {
      if (!items.length) return "";
      const on = items.filter((i) => i.online).length;
      const meta = CATEGORY_META[catKey];
      const isOpen = this._openBuckets[key] !== false;
      return `
        <details class="bucket" data-bucket-key="${key}" ${isOpen ? "open" : ""}>
          <summary class="bucket-head">
            <span class="cat-icon" style="background:${meta.soft};color:${meta.color}">${icon}</span>
            <strong>${esc(title)}</strong>
            <span class="bucket-count">${on} / ${items.length} online</span>
          </summary>
          <div class="bucket-grid">
            ${items.map((d) => `
              <div class="mini-card ${d.online ? "is-online" : "is-offline"}" data-edit-ip="${esc(d.ip)}">
                <div class="mini-top"><span class="status-dot ${d.online ? "online" : "offline"}"></span><span class="mini-name">${esc(this._displayName(d))}</span>${d.is_new ? `<span class="new-pill">NEW</span>` : ""}<span class="ip-chip">${esc(d.ip)}</span></div>
                <div class="mini-sub">${esc(d.role || d.hostname || d.mac || "LAN device")}</div>
              </div>`).join("")}
          </div>
        </details>`;
    };

    return `
      <div class="tree-wrap">
        ${mainTreeHtml}
        <div class="tree-buckets">
          ${renderBucket("iot", "Smart Home & IoT Devices", "💡", bucketIot.filter((d) => !visited.has(d.ip)), "iot")}
          ${renderBucket("clients", "PCs, Phones & Mobile Clients", "📱", bucketClients.filter((d) => !visited.has(d.ip)), "phone")}
        </div>
      </div>`;
  }

  _renderDevicesRowsHtml() {
    const list = this._filteredDevices();
    if (!list.length) {
      return {
        tableBody: `<tr><td colspan="9" class="empty-td">No matching devices.</td></tr>`,
        mobileCards: `<div class="empty-card">No matching devices.</div>`,
        count: 0,
      };
    }
    const tableBody = list.map((d) => {
      const dispName = this._displayName(d);
      const meta = CATEGORY_META[d.category] || CATEGORY_META.client;
      const grp = this._groupById(d.group_id);
      const url = d.web_url || (WEB_UI_CATS.has(d.category) ? `http://${d.ip}` : "");
      return `
        <tr class="${d.online ? "" : "row-offline"}">
          <td><span class="status-badge ${d.online ? "online" : "offline"}"><span class="status-dot ${d.online ? "online" : "offline"}"></span>${d.online ? "Online" : "Offline"}</span></td>
          <td><span class="ip-chip">${esc(d.ip)}</span></td>
          <td>
            <div class="td-name">${esc(dispName)} ${d.is_new ? `<span class="new-pill">NEW</span>` : ""} ${grp ? `<span class="grp-pill" style="--gc:${esc(grp.color)}">${esc(grp.name)}</span>` : ""}</div>
            ${d.hostname && d.hostname !== dispName ? `<div class="td-sub">${esc(d.hostname)}</div>` : ""}
          </td>
          <td><span class="cat-pill" style="background:${meta.soft};color:${meta.color}">${meta.icon} ${esc(meta.label)}</span></td>
          <td><div>${esc(d.role || "—")}</div>${d.parent_ip ? `<div class="td-sub">via ${esc(d.parent_ip)}</div>` : ""}</td>
          <td><span class="mode-pill mode-${esc(d.ip_mode || "dhcp")}">${esc(d.ip_mode || "dhcp")}</span></td>
          <td class="mono">${esc(d.mac || "—")}</td>
          <td>${d.latency_ms != null ? `${d.latency_ms} ms` : "—"}</td>
          <td class="td-actions">
            ${d.is_new ? `<button class="btn-amber-sm" data-ack-ip="${esc(d.ip)}" data-ack-key="${esc(d.known_key || "")}" title="Mark as known">✓</button>` : ""}
            <button class="btn-icon" data-locate-ip="${esc(d.ip)}" title="Locate on Topology Map">📍</button>
            ${url ? `<a class="btn-link" href="${esc(url)}" target="_blank" rel="noopener">Open ↗</a>` : ""}
            <button class="btn-sm" data-edit-ip="${esc(d.ip)}">Edit</button>
          </td>
        </tr>`;
    }).join("");

    const mobileCards = list.map((d) => {
      const dispName = this._displayName(d);
      const meta = CATEGORY_META[d.category] || CATEGORY_META.client;
      const grp = this._groupById(d.group_id);
      const url = d.web_url || (WEB_UI_CATS.has(d.category) ? `http://${d.ip}` : "");
      return `
        <div class="m-dev-card ${d.online ? "is-online" : "is-offline"}">
          <div class="m-dev-top">
            <div class="m-dev-title">
              <span class="status-dot ${d.online ? "online" : "offline"}"></span>
              <strong>${esc(dispName)}</strong>
              ${d.is_new ? `<span class="new-pill">NEW</span>` : ""}
            </div>
            <span class="lat-pill ${d.online ? "ok" : "down"}">${d.latency_ms != null ? `${d.latency_ms} ms` : d.online ? "Online" : "Offline"}</span>
          </div>
          <div class="m-dev-pills">
            <span class="ip-chip">${esc(d.ip)}</span>
            <span class="cat-pill" style="background:${meta.soft};color:${meta.color}">${meta.icon} ${esc(meta.label)}</span>
            <span class="mode-pill mode-${esc(d.ip_mode || "dhcp")}">${esc(d.ip_mode || "dhcp")}</span>
            ${grp ? `<span class="grp-pill" style="--gc:${esc(grp.color)}">${esc(grp.name)}</span>` : ""}
          </div>
          <div class="m-dev-meta">
            ${d.role ? `<span>${esc(d.role)}</span>` : ""}
            ${d.hostname && d.hostname !== dispName ? `<span>Host: ${esc(d.hostname)}</span>` : ""}
            ${d.parent_ip ? `<span>Via: ${esc(d.parent_ip)}</span>` : ""}
            ${d.mac ? `<span class="mono">${esc(d.mac)}</span>` : ""}
          </div>
          <div class="m-dev-actions">
            ${d.is_new ? `<button class="btn-amber-sm" data-ack-ip="${esc(d.ip)}" data-ack-key="${esc(d.known_key || "")}">✓ Known</button>` : ""}
            <button class="btn-sm" data-locate-ip="${esc(d.ip)}">📍 Map</button>
            ${url ? `<a class="btn-link" href="${esc(url)}" target="_blank" rel="noopener">Open ↗</a>` : ""}
            <button class="btn-sm" data-edit-ip="${esc(d.ip)}">✎ Edit</button>
          </div>
        </div>`;
    }).join("");

    return { tableBody, mobileCards, count: list.length };
  }

  _updateDevicesListOnly() {
    const root = this.shadowRoot;
    const tbody = root?.getElementById("devTableBody");
    const mlist = root?.getElementById("mobileDevList");
    const cnt = root?.getElementById("devMatchCount");
    if (!tbody && !mlist) return;
    const { tableBody, mobileCards, count } = this._renderDevicesRowsHtml();
    if (tbody) tbody.innerHTML = tableBody;
    if (mlist) mlist.innerHTML = mobileCards;
    if (cnt) cnt.textContent = `${count} shown`;
    // Re-bind action buttons inside updated containers only
    [tbody, mlist].filter(Boolean).forEach((box) => {
      box.querySelectorAll("[data-edit-ip]").forEach((el) =>
        el.addEventListener("click", (e) => {
          e.stopPropagation();
          const ip = el.getAttribute("data-edit-ip");
          this._openEdit(this._state?.devices?.[ip] || { ip });
        })
      );
      box.querySelectorAll("[data-locate-ip]").forEach((el) =>
        el.addEventListener("click", (e) => {
          e.stopPropagation();
          this._locateOnMap(el.getAttribute("data-locate-ip"));
        })
      );
      box.querySelectorAll("[data-ack-ip]").forEach((el) =>
        el.addEventListener("click", (e) => {
          e.stopPropagation();
          this._acknowledgeNew({ ip: el.getAttribute("data-ack-ip") || "", key: el.getAttribute("data-ack-key") || "" });
        })
      );
    });
  }

  _renderDevicesTable() {
    const { tableBody, mobileCards, count } = this._renderDevicesRowsHtml();
    const cats = ["all", ...Object.keys(CATEGORY_META)];
    const groups = this._groups();
    return `
      <div class="toolbar">
        <input class="search-input" type="search" placeholder="Search IP, name, hostname, MAC, group, role..." value="${esc(this._search)}" id="searchInput" autocomplete="off" />
        ${groups.length ? `
          <select class="group-select" id="groupFilterSelect">
            <option value="all" ${this._groupFilter === "all" ? "selected" : ""}>All Groups</option>
            ${groups.map((g) => `<option value="${esc(g.id)}" ${this._groupFilter === g.id ? "selected" : ""}>🏷️ ${esc(g.name)}</option>`).join("")}
          </select>` : ""}
        <div class="pill-group">
          ${["all", "online", "offline", "new"].map((s) => {
            const newCnt = this._newDevices().length;
            const label = s === "new" ? `🆕 New${newCnt ? ` (${newCnt})` : ""}` : s[0].toUpperCase() + s.slice(1);
            return `<button class="filter-pill ${this._statusFilter === s ? "active" : ""} ${s === "new" && newCnt ? "pill-new-hi" : ""}" data-status="${s}">${label}</button>`;
          }).join("")}
        </div>
        <span class="match-count" id="devMatchCount">${count} shown</span>
      </div>
      <div class="toolbar cat-bar">
        <div class="pill-group cat-scroll">
          ${cats.map((c) => `<button class="filter-pill ${this._catFilter === c ? "active" : ""}" data-cat="${c}">${c === "all" ? "All" : `${CATEGORY_META[c].icon} ${esc(CATEGORY_META[c].label)}`}</button>`).join("")}
        </div>
      </div>
      <div class="table-card desktop-only">
        <table class="dev-table">
          <thead>
            <tr><th>Status</th><th>IP</th><th>Name &amp; Group</th><th>Category</th><th>Role / Link</th><th>Mode</th><th>MAC</th><th>Latency</th><th>Actions</th></tr>
          </thead>
          <tbody id="devTableBody">${tableBody}</tbody>
        </table>
      </div>
      <div class="mobile-dev-list mobile-only" id="mobileDevList">${mobileCards}</div>`;
  }

  _renderIpMapView() {
    const prefix = this._subnetPrefix();
    const zones = this._state?.zones || [];
    const byOctet = new Map();
    for (const d of this._allDevices()) {
      const parts = d.ip.split(".");
      if (parts.slice(0, 3).join(".") === prefix) byOctet.set(Number(parts[3]), d);
    }
    const cells = [];
    for (let i = 1; i <= 254; i++) {
      const dev = byOctet.get(i);
      const zone = this._getZoneForOctet(i);
      if (this._zoneFilter !== "all" && (zone?.id || "__none") !== this._zoneFilter) continue;
      if (this._ipMapUsedOnly && !dev) continue;
      const ip = `${prefix}.${i}`;
      const zColor = zone?.color || "#94a3b8";
      const dispName = dev ? this._displayName(dev) : "";
      const title = dev ? `${ip} — ${dispName} (${dev.online ? "Online" : "Offline"})` : `${ip} — Free (${zone?.name || "Unassigned"}) · Click to assign`;
      cells.push(`
        <button class="ip-cell ${dev ? (dev.online ? "used-online" : "used-offline") : "free"} ${dev?.is_new ? "is-new-cell" : ""}" style="--z:${zColor}" title="${esc(title)}" data-cell-ip="${esc(ip)}">
          <span class="cell-head">
            <span class="cell-num">.${i}</span>
            ${dev?.is_new ? `<span class="cell-new">NEW</span>` : dev ? `<span class="cell-dot ${dev.online ? "online" : "offline"}"></span>` : ""}
          </span>
          ${dev ? `<span class="cell-label">${esc(dispName)}</span>` : `<span class="cell-free">free</span>`}
        </button>`);
    }
    return `
      <div class="ipmap-bar">
        <div class="zone-legend">
          <button class="legend-item ${this._zoneFilter === "all" ? "active" : ""}" data-zone-filter="all"><strong>All Zones</strong></button>
          ${zones.map((z) => `
            <button class="legend-item ${this._zoneFilter === z.id ? "active" : ""}" data-zone-filter="${esc(z.id)}">
              <span class="legend-swatch" style="background:${esc(z.color)}"></span>
              <strong>${esc(z.name)}</strong>
              <span class="legend-range">.${z.start}–.${z.end}</span>
            </button>`).join("")}
        </div>
        <div class="ipmap-actions">
          <button class="btn-sm ${this._ipMapUsedOnly ? "btn-active" : ""}" id="ipUsedOnlyBtn">${this._ipMapUsedOnly ? "Show Free IPs" : "Used Only"}</button>
          <button class="btn-sm" id="zonesOpenBtn">✎ Edit Zones</button>
        </div>
      </div>
      <div class="ip-grid">${cells.join("") || `<div class="empty-card">No matching IPs in this filter.</div>`}</div>`;
  }

  _renderCamerasView() {
    const cams = this._allDevices()
      .filter((d) => d.category === "camera" || d.category === "nvr")
      .sort((a, b) => {
        if (a.category === "nvr" && b.category !== "nvr") return -1;
        if (b.category === "nvr" && a.category !== "nvr") return 1;
        return (a.channel || 999) - (b.channel || 999) || IP_ORDER(a.ip, b.ip);
      });
    if (!cams.length) return `<div class="empty-card">No cameras or NVR found yet.</div>`;
    return `
      <div class="cam-grid">
        ${cams.map((c) => {
          const dispName = this._displayName(c);
          const isNvr = c.category === "nvr";
          const url = c.web_url || `http://${c.ip}`;
          const canSnap = c.channel && this._state?.nvr_ok;
          const snapUrl = canSnap ? this._snapUrls[c.channel] : "";
          return `
          <div class="cam-card ${isNvr ? "cam-nvr" : ""} ${c.online ? "is-online" : "is-offline"}">
            <div class="cam-head">
              <div class="cam-title-wrap">
                <span class="status-dot ${c.online ? "online" : "offline"}"></span>
                <span class="cam-title" title="${esc(dispName)}">${esc(dispName)}</span>
                ${c.channel ? `<span class="ch-pill">Ch ${esc(c.channel)}</span>` : isNvr ? `<span class="ch-pill nvr">NVR</span>` : ""}
              </div>
              <span class="lat-pill ${c.online ? "ok" : "down"}">${c.latency_ms != null ? `${c.latency_ms} ms` : c.online ? "Online" : "Offline"}</span>
            </div>
            ${snapUrl ? `<img class="cam-snap" src="${snapUrl}" alt="${esc(dispName)}" data-lightbox="${snapUrl}" title="Click to enlarge" />` : ""}
            <div class="cam-body">
              <div class="cam-row"><span>IP Address</span><span class="ip-chip">${esc(c.ip)}</span></div>
              <div class="cam-row"><span>Role / Model</span><span title="${esc(c.role || "")}">${esc(c.role || "—")}</span></div>
              <div class="cam-row"><span>Hostname</span><span>${esc(c.hostname || dispName)}</span></div>
              <div class="cam-row"><span>MAC</span><span class="mono">${esc(c.mac || "—")}</span></div>
              ${c.parent_ip ? `<div class="cam-row"><span>Uplink Bridge</span><span class="ip-chip">${esc(c.parent_ip)}</span></div>` : ""}
              <div class="cam-row"><span>IP Mode</span><span class="mode-pill mode-${esc(c.ip_mode || "static")}">${esc(c.ip_mode || "static")}</span></div>
            </div>
            <div class="cam-foot">
              <div class="cam-foot-left">
                <a class="btn-primary-sm" href="${esc(url)}" target="_blank" rel="noopener">Open UI ↗</a>
                ${canSnap ? `<button class="btn-sm" data-snap-ch="${esc(c.channel)}" ${this._snapBusy[c.channel] ? "disabled" : ""}>${this._snapBusy[c.channel] ? "..." : snapUrl ? "↻ Refresh" : "📷 Snapshot"}</button>` : ""}
              </div>
              <div class="cam-foot-right">
                <button class="btn-icon" data-locate-ip="${esc(c.ip)}" title="Locate on Map">📍</button>
                <button class="btn-sm" data-edit-ip="${esc(c.ip)}">Edit</button>
              </div>
            </div>
          </div>`;
        }).join("")}
      </div>`;
  }

  /* ===================== MODALS ===================== */

  _renderEditModal() {
    const d = this._editDevice;
    if (!d) return "";
    const parentChoices = this._allDevices().filter((x) => x.ip !== d.ip && ["network", "bridge", "nvr", "server", "nas", "vm"].includes(x.category));
    const groups = this._groups();
    return `
      <div class="modal-backdrop" id="editBackdrop" data-backdrop="edit">
        <div class="modal">
          <div class="modal-head">
            <h3>${d._isNew ? (d.ip ? `Add Device (${esc(d.ip)})` : "Add Device") : `Edit ${esc(d.ip)}`}</h3>
            <button class="btn-icon" id="closeEdit">✕</button>
          </div>
          <form id="editForm" class="modal-form">
            <div class="form-grid">
              <label>IP Address *<input name="ip" required value="${esc(d.ip)}" placeholder="192.168.100.x" /></label>
              <label>Display Name <small>(leave blank for auto)</small><input name="name" value="${esc(d.name)}" placeholder="${esc(d.ip || "e.g. cisco-ap1")}" /></label>
              <label>Hostname<input name="hostname" value="${esc(d.hostname)}" placeholder="Optional hostname" /></label>
              <label>MAC Address<input name="mac" value="${esc(d.mac)}" placeholder="aa:bb:cc:dd:ee:ff" /></label>
              <label>Category
                <select name="category">
                  ${Object.entries(CATEGORY_META).map(([k, v]) => `<option value="${k}" ${d.category === k ? "selected" : ""}>${v.icon} ${v.label}</option>`).join("")}
                </select>
              </label>
              <label>Custom Group / Location
                <select name="group_id">
                  <option value="">(None)</option>
                  ${groups.map((g) => `<option value="${esc(g.id)}" ${d.group_id === g.id ? "selected" : ""}>🏷️ ${esc(g.name)}</option>`).join("")}
                </select>
              </label>
              <label>IP Mode
                <select name="ip_mode">
                  ${["static", "reserved", "dhcp"].map((m) => `<option value="${m}" ${d.ip_mode === m ? "selected" : ""}>${m}</option>`).join("")}
                </select>
              </label>
              <label>Parent / Uplink Node
                <select name="parent_ip">
                  <option value="">(Direct to Gateway)</option>
                  ${parentChoices.map((p) => `<option value="${esc(p.ip)}" ${d.parent_ip === p.ip ? "selected" : ""}>${esc(p.ip)} — ${esc(this._displayName(p))}</option>`).join("")}
                </select>
              </label>
              <label>NVR Channel #<input name="channel" type="number" min="1" max="64" value="${esc(d.channel ?? "")}" placeholder="Optional" /></label>
              <label>Web UI URL<input name="web_url" value="${esc(d.web_url)}" placeholder="http://192.168.100.x" /></label>
            </div>
            <label>Role / Model<input name="role" value="${esc(d.role)}" placeholder="e.g. Hikvision CAM130 · Link25 AP" /></label>
            <label>Notes<input name="notes" value="${esc(d.notes)}" placeholder="Physical location or notes" /></label>
            <label class="chk-row"><input type="checkbox" name="pinned" ${d.pinned ? "checked" : ""} /> Create Home Assistant connectivity binary_sensor for this device</label>
            <div class="modal-actions">
              ${d._managed ? `<button type="button" class="btn-danger" id="deleteBtn" ${this._saving ? "disabled" : ""}>${this._confirmDelete ? "Confirm Delete?" : "Delete Entry"}</button>` : `<span></span>`}
              <div class="modal-actions-right">
                <button type="button" class="btn-ghost" id="cancelEdit">Cancel</button>
                <button type="submit" class="btn-primary" ${this._saving ? "disabled" : ""}>${this._saving ? "Saving..." : "Save Device"}</button>
              </div>
            </div>
          </form>
        </div>
      </div>`;
  }

  _renderGroupsModal() {
    if (!this._showGroups) return "";
    const groups = this._groups();
    return `
      <div class="modal-backdrop" id="groupsBackdrop" data-backdrop="groups">
        <div class="modal">
          <div class="modal-head">
            <h3>🏷️ Custom Groups &amp; Locations</h3>
            <button class="btn-icon" id="closeGroups">✕</button>
          </div>
          <div class="modal-form">
            <p class="help-text">Create locations or functional groups (e.g. House, Barn, Yard, Rack) to organize your Topology Map and device list.</p>
            <div class="grp-list">
              ${groups.map((g, i) => `
                <div class="grp-edit-row">
                  <span class="grp-dot" style="background:${esc(g.color)}"></span>
                  <strong>${esc(g.name)}</strong>
                  <span class="mono">${esc(g.id)}</span>
                  <button type="button" class="btn-icon" data-del-grp="${i}" title="Delete group">🗑️</button>
                </div>`).join("") || `<div class="help-text">No custom groups yet.</div>`}
            </div>
            <form id="addGroupForm" class="add-grp-row">
              <input name="gname" required placeholder="New group name (e.g. Barn, Garage)" />
              <input name="gcolor" type="color" value="#0284c7" title="Group color" />
              <button type="submit" class="btn-primary">+ Add</button>
            </form>
            <div class="modal-actions">
              <span></span>
              <button type="button" class="btn-ghost" id="doneGroups">Done</button>
            </div>
          </div>
        </div>
      </div>`;
  }

  _renderZonesModal() {
    if (!this._showZones) return "";
    const zones = this._zonesDraft || (this._state?.zones || []).map((z) => ({ ...z }));
    return `
      <div class="modal-backdrop" id="zonesBackdrop" data-backdrop="zones">
        <div class="modal">
          <div class="modal-head">
            <h3>🗺️ Edit IP Subnet Zones (1–254)</h3>
            <button class="btn-icon" id="closeZones">✕</button>
          </div>
          <div class="modal-form">
            <p class="help-text">Define color-coded IP ranges for the 1–254 Subnet Map.</p>
            <div class="zone-edit-list" id="zoneEditList">
              ${zones.map((z, i) => `
                <div class="zone-edit-row" data-zidx="${i}">
                  <input type="color" class="z-color" value="${esc(z.color || "#64748b")}" />
                  <input type="text" class="z-name" value="${esc(z.name)}" placeholder="Zone name" />
                  <input type="number" class="z-start" min="1" max="254" value="${esc(z.start)}" title="Start octet" />
                  <span class="z-dash">–</span>
                  <input type="number" class="z-end" min="1" max="254" value="${esc(z.end)}" title="End octet" />
                  <button type="button" class="btn-icon" data-del-zone="${i}" title="Remove zone">🗑️</button>
                </div>`).join("")}
            </div>
            <button type="button" class="btn-ghost" id="addZoneRowBtn">+ Add IP Zone</button>
            <div class="modal-actions">
              <span></span>
              <div class="modal-actions-right">
                <button type="button" class="btn-ghost" id="cancelZones">Cancel</button>
                <button type="button" class="btn-primary" id="saveZonesBtn">Save Zones</button>
              </div>
            </div>
          </div>
        </div>
      </div>`;
  }

  _renderImportModal() {
    if (!this._showImport) return "";
    return `
      <div class="modal-backdrop" id="importBackdrop" data-backdrop="import">
        <div class="modal">
          <div class="modal-head">
            <h3>Import / Export Network Topology</h3>
            <button class="btn-icon" id="closeImport">✕</button>
          </div>
          <div class="modal-form">
            <p class="help-text">Import a JSON topology file (devices, parent links, custom groups, and IP zones) or export your current map as a backup.</p>
            <div class="import-row">
              <input type="file" id="importFile" accept=".json,application/json" />
              <div class="import-exp-btns">
                <button type="button" class="btn-ghost" id="copyExportBtn">📋 Copy JSON</button>
                <button type="button" class="btn-ghost" id="exportBtn">⬇ Download</button>
              </div>
            </div>
            <label>Or paste Topology JSON
              <textarea id="importText" rows="8" placeholder='{"devices": [{"ip": "192.168.100.1", "name": "Main Router", "category": "network"}]}'></textarea>
            </label>
            <label class="chk-row"><input type="checkbox" id="importReplace" /> Replace existing custom devices (unchecked = merge)</label>
            <div class="modal-actions">
              <span></span>
              <div class="modal-actions-right">
                <button type="button" class="btn-ghost" id="cancelImport">Cancel</button>
                <button type="button" class="btn-primary" id="applyImport">Import JSON</button>
              </div>
            </div>
          </div>
        </div>
      </div>`;
  }

  _renderNewAlertBanner() {
    const list = this._newDevices();
    if (!list.length) return "";
    const shown = list.slice(0, 4);
    const extra = list.length - shown.length;
    return `
      <section class="new-banner">
        <div class="new-banner-head">
          <div class="new-banner-title">
            <span class="pulse-dot"></span>
            <strong>${list.length === 1 ? "1 New Device Joined Your Network" : `${list.length} New Devices Joined Your Network`}</strong>
          </div>
          <div class="new-banner-head-actions">
            ${extra > 0 ? `<button class="btn-sm" id="bannerViewAllBtn">View All (${list.length})</button>` : ""}
            <button class="btn-amber-sm" id="bannerAckAllBtn">✓ Mark All Known</button>
          </div>
        </div>
        <div class="new-banner-list">
          ${shown.map((d) => {
            const meta = CATEGORY_META[d.category] || CATEGORY_META.client;
            const ago = this._timeAgo(d.first_seen);
            const dispName = this._displayName(d);
            const titleLabel = dispName === d.ip && d.role ? d.role : dispName;
            return `
              <div class="new-item-row">
                <div class="new-item-info">
                  <span class="new-pill">NEW</span>
                  <strong class="new-item-name">${esc(titleLabel)}</strong>
                  ${titleLabel !== d.ip ? `<span class="ip-chip">${esc(d.ip)}</span>` : ""}
                  <span class="cat-pill" style="background:${meta.soft};color:${meta.color}">${meta.icon} ${esc(meta.label)}</span>
                  ${d.role && titleLabel !== d.role ? `<span class="new-time">${esc(d.role)}</span>` : ""}
                  ${d.mac ? `<span class="mono">${esc(d.mac)}</span>` : ""}
                  ${ago ? `<span class="new-time">joined ${esc(ago)}</span>` : ""}
                </div>
                <div class="new-item-actions">
                  <button class="btn-sm" data-locate-ip="${esc(d.ip)}" title="Locate on Map">📍 Map</button>
                  <button class="btn-sm" data-edit-ip="${esc(d.ip)}">✎ Name</button>
                  <button class="btn-amber-sm" data-ack-ip="${esc(d.ip)}" data-ack-key="${esc(d.key || "")}">✓ Known</button>
                </div>
              </div>`;
          }).join("")}
        </div>
      </section>`;
  }

  _renderNewModal() {
    if (!this._showNewModal) return "";
    const unack = this._newDevices();
    const recent = this._recentJoins();
    const renderItem = (d, showAck) => {
      const meta = CATEGORY_META[d.category] || CATEGORY_META.client;
      const ago = this._timeAgo(d.first_seen);
      const exact = d.first_seen ? new Date(d.first_seen).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
      return `
        <div class="new-modal-row ${d.online ? "" : "is-offline"}">
          <div class="new-modal-main">
            <div class="new-modal-top">
              <span class="status-dot ${d.online ? "online" : "offline"}"></span>
              <strong>${esc(this._displayName(d))}</strong>
              ${showAck ? `<span class="new-pill">NEW</span>` : ""}
              <span class="ip-chip">${esc(d.ip)}</span>
              <span class="cat-pill" style="background:${meta.soft};color:${meta.color}">${meta.icon} ${esc(meta.label)}</span>
            </div>
            <div class="new-modal-sub">
              ${d.mac ? `<span class="mono">${esc(d.mac)}</span>` : ""}
              ${exact ? `<span>Joined ${esc(exact)}${ago ? ` (${esc(ago)})` : ""}</span>` : ""}
            </div>
          </div>
          <div class="new-modal-btns">
            <button class="btn-icon" data-locate-ip="${esc(d.ip)}" title="Locate on Map">📍</button>
            <button class="btn-sm" data-edit-ip="${esc(d.ip)}">✎ Edit</button>
            ${showAck ? `<button class="btn-amber-sm" data-ack-ip="${esc(d.ip)}" data-ack-key="${esc(d.key || "")}">✓ Known</button>` : ""}
          </div>
        </div>`;
    };
    return `
      <div class="modal-backdrop" id="newBackdrop" data-backdrop="new">
        <div class="modal modal-wide">
          <div class="modal-head">
            <h3>🔔 New &amp; Recently Joined Devices</h3>
            <button class="btn-icon" id="closeNewModal">✕</button>
          </div>
          <div class="modal-form">
            <div class="new-sec-head">
              <strong>Unacknowledged New Devices (${unack.length})</strong>
              ${unack.length ? `<button type="button" class="btn-amber-sm" id="modalAckAllBtn">✓ Mark All Known</button>` : ""}
            </div>
            ${unack.length
              ? `<div class="new-modal-list">${unack.map((d) => renderItem(d, true)).join("")}</div>`
              : `<div class="all-known-box">✓ No unacknowledged new devices — everything on your network is known.</div>`}

            <div class="new-sec-head" style="margin-top:8px">
              <strong>Recent Join History (${recent.length})</strong>
            </div>
            ${recent.length
              ? `<div class="new-modal-list">${recent.map((d) => renderItem(d, !d.acknowledged)).join("")}</div>`
              : `<p class="help-text">Devices that join your network after initial setup will appear here with their join time, IP, and MAC address.</p>`}

            <p class="help-text" style="margin-top:4px">Tip: Home Assistant exposes <code>sensor.lan_new_devices</code> and fires <code>lan_network_map_new_device</code> events so you can also send phone push alerts via automations.</p>
            <div class="modal-actions">
              <span></span>
              <button type="button" class="btn-ghost" id="doneNewModal">Done</button>
            </div>
          </div>
        </div>
      </div>`;
  }

  _renderLightbox() {
    if (!this._lightboxUrl) return "";
    return `
      <div class="modal-backdrop" id="lightboxBackdrop">
        <img class="lightbox-img" src="${this._lightboxUrl}" alt="Camera Snapshot" />
      </div>`;
  }

  _render({ preserveScroll = false } = {}) {
    const prevScrollY = preserveScroll ? window.scrollY : null;
    const prevHostScroll = preserveScroll ? this.scrollTop : null;

    this._rendered = true;
    const theme = this._effectiveTheme();
    const devices = this._allDevices();
    const total = devices.length;
    const online = devices.filter((d) => d.online).length;
    const netDevs = devices.filter((d) => d.category === "network" || d.category === "bridge");
    const netOn = netDevs.filter((d) => d.online).length;
    const camDevs = devices.filter((d) => d.category === "camera");
    const camOn = camDevs.filter((d) => d.online).length;
    const srvDevs = devices.filter((d) => ["server", "nas", "vm", "nvr", "printer"].includes(d.category));
    const srvOn = srvDevs.filter((d) => d.online).length;
    const newCount = this._newDevices().length;

    const prefix = this._subnetPrefix();
    const usedInSubnet = new Set(
      devices
        .map((d) => d.ip.split("."))
        .filter((p) => p.length === 4 && p.slice(0, 3).join(".") === prefix && Number(p[3]) >= 1 && Number(p[3]) <= 254)
        .map((p) => Number(p[3]))
    ).size;
    const freeCount = Math.max(0, 254 - usedInSubnet);

    const dhcp = this._state?.dhcp_pool;
    const lastScan = this._state?.last_scan ? new Date(this._state.last_scan).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—";

    let bodyHtml = "";
    if (this._loading && !this._state) bodyHtml = `<div class="empty-card">Loading live network map...</div>`;
    else if (this._tab === "topology") bodyHtml = this._renderTopologyView();
    else if (this._tab === "tree") bodyHtml = this._renderTreeView();
    else if (this._tab === "devices") bodyHtml = this._renderDevicesTable();
    else if (this._tab === "ipmap") bodyHtml = this._renderIpMapView();
    else if (this._tab === "cameras") bodyHtml = this._renderCamerasView();

    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; width: 100%; max-width: 100%; overflow-x: clip; height: 100%; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif; -webkit-tap-highlight-color: transparent; }
        .app {
          --bg: #f4f7fb; --surface: #ffffff; --surface-2: #f8fafc; --border: #e2e8f0; --border-strong: #cbd5e1;
          --text: #0f172a; --text-muted: #64748b; --accent: #0284c7; --accent-hover: #0369a1;
          --accent-soft: rgba(2,132,199,0.10); --ok: #10b981; --ok-soft: rgba(16,185,129,0.12);
          --down: #ef4444; --down-soft: rgba(239,68,68,0.12);
          --shadow: 0 1px 3px rgba(15,23,42,0.06), 0 1px 2px rgba(15,23,42,0.04); --radius: 12px;
          min-height: 100%; width: 100%; max-width: 100%; overflow-x: clip; background: var(--bg); color: var(--text); box-sizing: border-box;
          padding-bottom: env(safe-area-inset-bottom, 0px);
        }
        .app[data-theme="dark"] {
          --bg: #0f172a; --surface: #1e293b; --surface-2: #162032; --border: #334155; --border-strong: #475569;
          --text: #f1f5f9; --text-muted: #94a3b8; --accent: #38bdf8; --accent-hover: #0ea5e9;
          --accent-soft: rgba(56,189,248,0.14); --shadow: 0 2px 6px rgba(0,0,0,0.35);
        }
        * { box-sizing: border-box; }

        /* Header */
        .topbar {
          position: sticky; top: 0; z-index: 20; display: flex; flex-wrap: wrap; align-items: center;
          justify-content: space-between; gap: 10px;
          padding: calc(10px + env(safe-area-inset-top, 0px)) 16px 10px;
          background: var(--surface); border-bottom: 1px solid var(--border);
        }
        .brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
        .menu-btn { display: none; background: transparent; border: 1px solid var(--border); color: var(--text); border-radius: 8px; padding: 6px 10px; font-size: 17px; line-height: 1; cursor: pointer; flex-shrink: 0; }
        .app.is-narrow .menu-btn { display: inline-flex; align-items: center; justify-content: center; }
        .brand-logo { width: 32px; height: 32px; border-radius: 9px; background: linear-gradient(135deg, #0284c7, #10b981); display: grid; place-items: center; color: #fff; font-size: 16px; font-weight: 700; flex-shrink: 0; }
        .brand-text { min-width: 0; }
        .brand h1 { margin: 0; font-size: 16.5px; font-weight: 700; letter-spacing: -0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .brand-sub { font-size: 11.5px; color: var(--text-muted); display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 2px; }
        .badge-soft { padding: 2px 7px; border-radius: 999px; background: var(--surface-2); border: 1px solid var(--border); font-size: 11px; color: var(--text-muted); white-space: nowrap; }
        .badge-soft.ok { background: var(--ok-soft); border-color: transparent; color: var(--ok); font-weight: 600; }

        .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
        .btn-primary, .btn-ghost, .btn-sm, .btn-danger, .btn-primary-sm, .btn-icon { font: inherit; cursor: pointer; border-radius: 8px; transition: all .15s ease; }
        .btn-primary { background: var(--accent); color: #fff; border: none; padding: 7px 12px; font-size: 12.5px; font-weight: 600; white-space: nowrap; }
        .btn-primary:hover { background: var(--accent-hover); }
        .btn-primary:disabled { opacity: .6; cursor: wait; }
        .btn-ghost { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); padding: 6px 10px; font-size: 12.5px; font-weight: 500; white-space: nowrap; }
        .btn-ghost:hover { border-color: var(--accent); color: var(--accent); }
        .btn-sm { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); padding: 5px 9px; font-size: 12px; font-weight: 600; white-space: nowrap; }
        .btn-sm:hover, .btn-sm.btn-active { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
        .btn-sm:disabled { opacity: .6; cursor: wait; }
        .btn-primary-sm { display: inline-flex; align-items: center; text-decoration: none; background: var(--accent); color: #fff; border: none; padding: 5px 10px; font-size: 12px; font-weight: 600; white-space: nowrap; }
        .btn-amber-sm { display: inline-flex; align-items: center; gap: 4px; background: #f59e0b; color: #fff; border: none; border-radius: 8px; padding: 5px 9px; font: inherit; font-size: 12px; font-weight: 700; cursor: pointer; white-space: nowrap; }
        .btn-amber-sm:hover { background: #d97706; }
        .btn-new-alert { background: rgba(245,158,11,0.14) !important; border-color: #f59e0b !important; color: #b45309 !important; font-weight: 700 !important; }
        .app[data-theme="dark"] .btn-new-alert { color: #fbbf24 !important; }
        .new-pill { display: inline-flex; align-items: center; background: #f59e0b; color: #fff; font-size: 9.5px; font-weight: 800; letter-spacing: 0.04em; padding: 2px 6px; border-radius: 999px; white-space: nowrap; }
        .pill-new-hi:not(.active) { border-color: #f59e0b; color: #b45309; background: rgba(245,158,11,0.12); }
        .app[data-theme="dark"] .pill-new-hi:not(.active) { color: #fbbf24; }
        .new-cnt-badge { display: inline-grid; place-items: center; min-width: 17px; height: 17px; padding: 0 5px; border-radius: 999px; background: #f59e0b; color: #fff; font-size: 10.5px; font-weight: 800; margin-left: 4px; }

        /* New Devices Alert Banner & Modal */
        .new-banner {
          background: linear-gradient(135deg, rgba(245,158,11,0.12), rgba(2,132,199,0.06));
          border: 1px solid rgba(245,158,11,0.55); border-left: 4px solid #f59e0b;
          border-radius: var(--radius); padding: 11px 14px; margin-bottom: 12px; box-shadow: var(--shadow);
        }
        .new-banner-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 9px; }
        .new-banner-title { display: flex; align-items: center; gap: 8px; font-size: 14px; }
        .new-banner-head-actions { display: flex; gap: 6px; align-items: center; }
        .pulse-dot { width: 10px; height: 10px; border-radius: 50%; background: #f59e0b; box-shadow: 0 0 0 4px rgba(245,158,11,0.28); flex-shrink: 0; }
        .new-banner-list { display: flex; flex-direction: column; gap: 6px; }
        .new-item-row {
          display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
          background: var(--surface); border: 1px solid var(--border); border-radius: 9px; padding: 8px 10px;
        }
        .new-item-info { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
        .new-item-name { font-size: 13px; }
        .new-time { font-size: 11px; color: var(--text-muted); }
        .new-item-actions { display: flex; gap: 5px; align-items: center; }
        .kpi-card.kpi-clickable { cursor: pointer; }
        .kpi-card.kpi-clickable:hover { border-color: var(--accent); }
        .kpi-card.kpi-alert { border-color: rgba(245,158,11,0.65); border-left: 4px solid #f59e0b; background: linear-gradient(135deg, var(--surface), rgba(245,158,11,0.08)); }
        .ip-cell.is-new-cell { border-color: #f59e0b; box-shadow: inset 0 0 0 1px rgba(245,158,11,0.55); }
        .cell-new { font-size: 8px; font-weight: 800; color: #fff; background: #f59e0b; padding: 1px 4px; border-radius: 999px; }
        .modal.modal-wide { max-width: 650px; }
        .new-sec-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 13px; }
        .new-modal-list { display: flex; flex-direction: column; gap: 6px; max-height: 260px; overflow-y: auto; }
        .new-modal-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: 9px; background: var(--surface-2); border: 1px solid var(--border); }
        .new-modal-row.is-offline { opacity: 0.72; }
        .new-modal-main { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }
        .new-modal-top { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 13px; }
        .new-modal-sub { display: flex; flex-wrap: wrap; gap: 8px; font-size: 11px; color: var(--text-muted); }
        .new-modal-btns { display: flex; gap: 5px; align-items: center; }
        .all-known-box { padding: 10px 12px; border-radius: 9px; background: var(--ok-soft); color: var(--ok); font-size: 12.5px; font-weight: 600; }
        .btn-danger { background: var(--down-soft); color: var(--down); border: 1px solid transparent; padding: 7px 12px; font-size: 12.5px; font-weight: 600; }
        .btn-danger:hover { border-color: var(--down); }
        .btn-icon { background: transparent; border: 1px solid transparent; color: var(--text-muted); padding: 4px 7px; font-size: 14px; }
        .btn-icon:hover { background: var(--surface-2); color: var(--text); border-color: var(--border); }
        .btn-link { display: inline-flex; align-items: center; text-decoration: none; padding: 4px 9px; border-radius: 7px; font-size: 12px; font-weight: 600; color: var(--accent); background: var(--accent-soft); white-space: nowrap; }

        .theme-switch { display: inline-flex; background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; padding: 2px; gap: 2px; }
        .theme-btn { border: none; background: transparent; color: var(--text-muted); font-size: 11.5px; font-weight: 600; padding: 4px 8px; border-radius: 7px; cursor: pointer; white-space: nowrap; }
        .theme-btn.active { background: var(--surface); color: var(--text); box-shadow: var(--shadow); }

        .mobile-subbar { display: none; }
        .container { max-width: 1520px; margin: 0 auto; padding: 14px 18px 36px; }
        .error-banner { display: flex; align-items: center; justify-content: space-between; gap: 10px; background: var(--down-soft); color: var(--down); border: 1px solid var(--down); padding: 9px 13px; border-radius: 10px; margin-bottom: 12px; font-size: 13px; }
        .error-banner button { background: transparent; border: none; color: inherit; cursor: pointer; font-size: 15px; padding: 2px 6px; }

        /* KPIs */
        .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; margin-bottom: 14px; }
        .kpi-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 11px 14px; box-shadow: var(--shadow); }
        .kpi-label { font-size: 10.5px; color: var(--text-muted); font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em; white-space: nowrap; }
        .kpi-val { font-size: 21px; font-weight: 800; margin-top: 2px; display: flex; align-items: baseline; gap: 6px; }
        .kpi-sub { font-size: 11.5px; font-weight: 500; color: var(--text-muted); white-space: nowrap; }

        /* Tabs */
        .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--border); margin-bottom: 14px; overflow-x: auto; scrollbar-width: none; -webkit-overflow-scrolling: touch; }
        .tabs::-webkit-scrollbar { display: none; }
        .tab-btn { border: none; background: transparent; color: var(--text-muted); font: inherit; font-size: 13.5px; font-weight: 600; padding: 9px 13px; cursor: pointer; border-bottom: 2px solid transparent; white-space: nowrap; flex-shrink: 0; }
        .tab-btn:hover { color: var(--text); }
        .tab-btn.active { color: var(--accent); border-bottom-color: var(--accent); }

        /* Graphical SVG Topology */
        .topo-shell { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); overflow: hidden; }
        .topo-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 12px; border-bottom: 1px solid var(--border); background: var(--surface-2); }
        .topo-controls { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
        .seg-group { display: inline-flex; gap: 3px; padding-right: 6px; border-right: 1px solid var(--border); }
        .zoom-group { display: inline-flex; gap: 3px; }
        .topo-jump { padding: 5px 8px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font: inherit; font-size: 12px; max-width: 190px; }
        .topo-hint { font-size: 11.5px; color: var(--text-muted); }
        .topo-viewport { position: relative; width: 100%; height: 68vh; min-height: 480px; overflow: hidden; cursor: grab; user-select: none; touch-action: none; }
        .topo-viewport.dragging { cursor: grabbing; }
        .svg-node { cursor: pointer; transition: opacity .15s ease; }
        .svg-node:hover .node-bg { stroke: var(--accent); stroke-width: 2.2; }
        .svg-toggle { cursor: pointer; }
        .svg-toggle:hover rect:nth-child(2) { filter: brightness(1.08); }
        .topo-legend {
          position: absolute; left: 10px; bottom: 10px; display: flex; gap: 10px; align-items: center;
          background: var(--surface); border: 1px solid var(--border); border-radius: 999px;
          padding: 4px 10px; font-size: 10.5px; color: var(--text-muted); opacity: 0.9; pointer-events: none;
        }
        .topo-legend span { display: inline-flex; align-items: center; gap: 5px; }
        .leg-line { display: inline-block; width: 14px; height: 0; border-top: 2px solid var(--accent); }
        .leg-line.dashed { border-top-style: dashed; border-color: #0891b2; }
        .leg-line.down { border-top-style: dotted; border-color: #ef4444; }

        .insp-scrim { display: none; }
        .sheet-handle { display: none; }
        .topo-inspector {
          position: absolute; top: 12px; right: 12px; width: 310px; max-width: calc(100% - 24px); max-height: calc(100% - 24px);
          overflow-y: auto; background: var(--surface); border: 1px solid var(--border-strong); border-radius: 12px;
          padding: 13px; box-shadow: 0 12px 30px rgba(15,23,42,0.2); z-index: 10;
        }
        .insp-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 9px; }
        .insp-title { display: flex; align-items: center; gap: 6px; font-size: 14px; flex-wrap: wrap; min-width: 0; word-break: break-word; }
        .insp-rows { display: flex; flex-direction: column; gap: 5px; font-size: 12px; margin-bottom: 9px; }
        .insp-rows > div { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
        .insp-rows > div > span:first-child { color: var(--text-muted); flex-shrink: 0; }
        .insp-val { text-align: right; word-break: break-word; }
        .port-row { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 8px; }
        .port-chip { font-family: ui-monospace, monospace; font-size: 10.5px; padding: 1px 6px; border-radius: 5px; background: var(--surface-2); border: 1px solid var(--border); color: var(--text-muted); }
        .spark-wrap { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 6px 8px; margin-bottom: 8px; }
        .spark-lbl { font-size: 10.5px; color: var(--text-muted); margin-bottom: 3px; font-weight: 600; }
        .ping-box { font-size: 11.5px; background: var(--accent-soft); color: var(--text); padding: 6px 8px; border-radius: 7px; margin-bottom: 8px; }
        .insp-snap { width: 100%; border-radius: 8px; border: 1px solid var(--border); margin-bottom: 8px; cursor: zoom-in; display: block; }
        .insp-actions { display: flex; gap: 6px; flex-wrap: wrap; padding-top: 8px; border-top: 1px solid var(--border); }

        /* Tree, Pills, Table, Mobile Cards, IP Map, Cameras */
        .tree-wrap { display: flex; flex-direction: column; gap: 10px; }
        .tree-children { margin-left: 24px; padding-left: 16px; border-left: 2px solid var(--border-strong); display: flex; flex-direction: column; gap: 7px; margin-top: 7px; }
        .tree-card { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 13px; box-shadow: var(--shadow); cursor: pointer; }
        .tree-card:hover { border-color: var(--accent); }
        .tree-card.is-offline { opacity: 0.78; }
        .tree-card-left { display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1; }
        .tree-card-right { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .tree-meta { min-width: 0; }
        .tree-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
        .dev-name { font-weight: 700; font-size: 13.5px; word-break: break-word; }
        .tree-sub { font-size: 11.5px; color: var(--text-muted); margin-top: 2px; word-break: break-word; }

        .cat-icon { width: 29px; height: 29px; border-radius: 8px; display: grid; place-items: center; font-size: 15px; flex-shrink: 0; }
        .status-dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
        .status-dot.online { background: var(--ok); box-shadow: 0 0 0 3px var(--ok-soft); }
        .status-dot.offline { background: var(--down); box-shadow: 0 0 0 3px var(--down-soft); }
        .ip-chip { font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; font-weight: 600; padding: 2px 6px; border-radius: 6px; background: var(--surface-2); border: 1px solid var(--border); color: var(--text); white-space: nowrap; }
        .cat-pill, .ch-pill, .mode-pill, .lat-pill, .grp-pill { font-size: 10.5px; font-weight: 600; padding: 2px 7px; border-radius: 999px; white-space: nowrap; }
        .grp-pill { background: color-mix(in srgb, var(--gc) 14%, transparent); color: var(--gc); border: 1px solid color-mix(in srgb, var(--gc) 35%, transparent); }
        .ch-pill { background: var(--accent-soft); color: var(--accent); }
        .ch-pill.nvr { background: rgba(236,72,153,0.14); color: #ec4899; }
        .mode-pill { background: var(--surface-2); border: 1px solid var(--border); color: var(--text-muted); text-transform: uppercase; font-size: 9.5px; }
        .mode-pill.mode-static { background: rgba(2,132,199,0.12); border-color: transparent; color: #0284c7; }
        .mode-pill.mode-reserved { background: rgba(124,58,237,0.12); border-color: transparent; color: #7c3aed; }
        .mode-pill.mode-dhcp { background: rgba(217,119,6,0.12); border-color: transparent; color: #b45309; }
        .lat-pill.ok { background: var(--ok-soft); color: var(--ok); }
        .lat-pill.down { background: var(--down-soft); color: var(--down); }
        .mono { font-family: ui-monospace, Consolas, monospace; font-size: 11px; color: var(--text-muted); }

        .tree-buckets { display: flex; flex-direction: column; gap: 10px; margin-top: 12px; }
        .bucket { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 13px; box-shadow: var(--shadow); }
        .bucket-head { display: flex; align-items: center; gap: 9px; cursor: pointer; list-style: none; font-size: 13.5px; }
        .bucket-count { margin-left: auto; font-size: 12px; color: var(--text-muted); font-weight: 600; white-space: nowrap; }
        .bucket-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(235px, 1fr)); gap: 8px; margin-top: 10px; }
        .mini-card { background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; padding: 8px 10px; cursor: pointer; }
        .mini-card:hover { border-color: var(--accent); }
        .mini-top { display: flex; align-items: center; gap: 6px; }
        .mini-name { font-weight: 600; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
        .mini-sub { font-size: 11px; color: var(--text-muted); margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

        .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
        .cat-bar { margin-bottom: 12px; }
        .search-input, .group-select { padding: 8px 11px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font: inherit; font-size: 13.5px; }
        .search-input { flex: 1; min-width: 200px; }
        .match-count { font-size: 11.5px; color: var(--text-muted); font-weight: 600; margin-left: auto; }
        .pill-group { display: flex; flex-wrap: wrap; gap: 4px; }
        .filter-pill { border: 1px solid var(--border); background: var(--surface); color: var(--text-muted); padding: 5px 9px; border-radius: 8px; font-size: 11.5px; font-weight: 600; cursor: pointer; white-space: nowrap; }
        .filter-pill.active { background: var(--accent); border-color: var(--accent); color: #fff; }
        .table-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); overflow-x: auto; box-shadow: var(--shadow); }
        .dev-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
        .dev-table th { text-align: left; padding: 10px 11px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.03em; color: var(--text-muted); background: var(--surface-2); border-bottom: 1px solid var(--border); white-space: nowrap; }
        .dev-table td { padding: 9px 11px; border-bottom: 1px solid var(--border); vertical-align: middle; }
        .dev-table tr:last-child td { border-bottom: none; }
        .dev-table tr.row-offline { opacity: 0.72; }
        .td-name { font-weight: 600; display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
        .td-sub { font-size: 11px; color: var(--text-muted); margin-top: 2px; }
        .td-actions { display: flex; gap: 5px; align-items: center; }
        .status-badge { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; font-weight: 600; white-space: nowrap; }
        .status-badge.online { color: var(--ok); }
        .status-badge.offline { color: var(--down); }
        .empty-td, .empty-card { text-align: center; padding: 34px 16px; color: var(--text-muted); background: var(--surface); border-radius: var(--radius); border: 1px solid var(--border); }

        .mobile-only { display: none; }
        .mobile-dev-list { flex-direction: column; gap: 9px; }
        .m-dev-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 11px 12px; box-shadow: var(--shadow); display: flex; flex-direction: column; gap: 7px; }
        .m-dev-card.is-offline { opacity: 0.78; }
        .m-dev-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .m-dev-title { display: flex; align-items: center; gap: 7px; min-width: 0; font-size: 14px; }
        .m-dev-title strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .m-dev-pills { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
        .m-dev-meta { display: flex; flex-wrap: wrap; gap: 6px 10px; font-size: 11.5px; color: var(--text-muted); }
        .m-dev-actions { display: flex; gap: 6px; align-items: center; padding-top: 6px; border-top: 1px solid var(--border); }

        /* IP Map */
        .ipmap-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
        .zone-legend { display: flex; flex-wrap: wrap; gap: 6px; }
        .ipmap-actions { display: flex; gap: 6px; align-items: center; }
        .legend-item { display: inline-flex; align-items: center; gap: 6px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 5px 9px; font-size: 12px; color: var(--text); cursor: pointer; font-family: inherit; }
        .legend-item.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
        .legend-swatch { width: 10px; height: 10px; border-radius: 3px; flex-shrink: 0; }
        .legend-range { color: var(--text-muted); font-family: ui-monospace, monospace; font-size: 11px; }
        .ip-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(84px, 1fr)); gap: 6px; }
        .ip-cell { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 6px 7px; border-radius: 8px; border: 1px solid var(--border); border-top: 3px solid var(--z); background: var(--surface); color: var(--text); cursor: pointer; text-align: left; font: inherit; min-width: 0; }
        .ip-cell:hover { transform: translateY(-1px); border-color: var(--accent); }
        .ip-cell.free { opacity: 0.58; background: var(--surface-2); }
        .ip-cell.used-online { box-shadow: inset 0 0 0 1px rgba(16,185,129,0.35); }
        .ip-cell.used-offline { box-shadow: inset 0 0 0 1px rgba(239,68,68,0.35); }
        .cell-head { display: flex; align-items: center; justify-content: space-between; width: 100%; }
        .cell-dot { width: 6px; height: 6px; border-radius: 50%; }
        .cell-dot.online { background: var(--ok); }
        .cell-dot.offline { background: var(--down); }
        .cell-num { font-family: ui-monospace, monospace; font-size: 11.5px; font-weight: 700; }
        .cell-label { font-size: 10px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; font-weight: 600; }
        .cell-free { font-size: 9.5px; color: var(--text-muted); }

        /* Cameras */
        .cam-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(295px, 1fr)); gap: 12px; }
        .cam-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 13px 15px; box-shadow: var(--shadow); display: flex; flex-direction: column; gap: 10px; }
        .cam-card.cam-nvr { border-left: 4px solid #ec4899; }
        .cam-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .cam-title-wrap { display: flex; align-items: center; gap: 7px; font-weight: 700; font-size: 14.5px; min-width: 0; flex: 1; }
        .cam-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .cam-snap { width: 100%; aspect-ratio: 16/9; object-fit: cover; border-radius: 8px; border: 1px solid var(--border); cursor: zoom-in; }
        .cam-body { display: flex; flex-direction: column; gap: 5px; font-size: 12px; }
        .cam-row { display: flex; justify-content: space-between; gap: 10px; align-items: center; }
        .cam-row > span:first-child { color: var(--text-muted); flex-shrink: 0; }
        .cam-row > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; max-width: 68%; }
        .cam-foot { display: flex; justify-content: space-between; align-items: center; padding-top: 8px; border-top: 1px solid var(--border); gap: 6px; }
        .cam-foot-left, .cam-foot-right { display: flex; gap: 6px; align-items: center; }

        /* Modals, Zones, Lightbox, Toast */
        .modal-backdrop { position: fixed; inset: 0; z-index: 99; background: rgba(15,23,42,0.56); display: grid; place-items: center; padding: 14px; }
        .modal { width: 100%; max-width: 580px; max-height: 90vh; overflow-y: auto; background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px; box-shadow: 0 20px 50px rgba(0,0,0,0.28); }
        .modal-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
        .modal-head h3 { margin: 0; font-size: 16.5px; }
        .modal-form { display: flex; flex-direction: column; gap: 10px; }
        .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; }
        .modal-form label { display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; font-weight: 600; color: var(--text-muted); }
        .modal-form label small { font-weight: 400; opacity: 0.85; }
        .modal-form input, .modal-form select, .modal-form textarea { padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface-2); color: var(--text); font: inherit; font-size: 14px; }
        .chk-row { flex-direction: row !important; align-items: center; gap: 8px !important; color: var(--text) !important; font-weight: 500 !important; }
        .chk-row input { width: 17px; height: 17px; }
        .import-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
        .import-exp-btns { display: flex; gap: 6px; }
        .help-text { margin: 0; font-size: 12.5px; color: var(--text-muted); }
        .modal-actions { display: flex; justify-content: space-between; align-items: center; margin-top: 8px; gap: 8px; flex-wrap: wrap; }
        .modal-actions-right { display: flex; gap: 8px; }
        .grp-list, .zone-edit-list { display: flex; flex-direction: column; gap: 6px; }
        .grp-edit-row { display: flex; align-items: center; gap: 8px; padding: 7px 10px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; }
        .grp-edit-row .mono { margin-left: auto; }
        .grp-dot { width: 12px; height: 12px; border-radius: 50%; flex-shrink: 0; }
        .add-grp-row { display: flex; gap: 8px; align-items: center; }
        .add-grp-row input[name="gname"] { flex: 1; min-width: 0; }
        .add-grp-row input[type="color"] { width: 42px; height: 38px; padding: 2px; cursor: pointer; }
        .zone-edit-row { display: flex; gap: 6px; align-items: center; }
        .zone-edit-row .z-color { width: 36px; height: 34px; padding: 2px; flex-shrink: 0; }
        .zone-edit-row .z-name { flex: 1; min-width: 90px; }
        .zone-edit-row .z-start, .zone-edit-row .z-end { width: 64px; text-align: center; }
        .z-dash { color: var(--text-muted); }
        .lightbox-img { max-width: 94vw; max-height: 90vh; border-radius: 12px; box-shadow: 0 24px 60px rgba(0,0,0,0.5); cursor: zoom-out; }
        .toast {
          position: fixed; bottom: calc(18px + env(safe-area-inset-bottom, 0px)); left: 50%; transform: translateX(-50%);
          z-index: 120; padding: 9px 16px; border-radius: 999px; font-size: 13px; font-weight: 600;
          background: #0f172a; color: #f8fafc; box-shadow: 0 10px 28px rgba(0,0,0,0.3); max-width: 92vw; text-align: center;
        }
        .app[data-theme="dark"] .toast { background: #f8fafc; color: #0f172a; }
        .toast.toast-err { background: #dc2626 !important; color: #fff !important; }

        /* ==================== MOBILE / PHONE RESPONSIVE ==================== */
        @media (max-width: 870px) {
          .menu-btn { display: inline-flex; align-items: center; justify-content: center; }
        }
        @media (max-width: 760px) {
          .topbar { padding: calc(8px + env(safe-area-inset-top, 0px)) 12px 8px; gap: 8px; flex-wrap: nowrap; }
          .brand-sub { display: none; }
          .brand-logo { width: 28px; height: 28px; font-size: 14px; }
          .brand h1 { font-size: 15px; }
          .topbar .actions .desktop-act { display: none; }
          .topbar .actions .theme-switch { display: none; }

          .mobile-subbar {
            display: flex; flex-direction: column; gap: 7px; padding: 8px 12px;
            background: var(--surface); border-bottom: 1px solid var(--border);
          }
          .m-badges, .m-tools {
            display: flex; align-items: center; gap: 6px; overflow-x: auto; scrollbar-width: none; -webkit-overflow-scrolling: touch;
          }
          .m-badges::-webkit-scrollbar, .m-tools::-webkit-scrollbar { display: none; }

          .container { padding: 10px 10px 28px; }

          /* Horizontal swipeable compact KPI pills so the map is immediately visible */
          .kpi-grid { display: flex; overflow-x: auto; gap: 8px; margin-bottom: 10px; padding-bottom: 2px; scrollbar-width: none; -webkit-overflow-scrolling: touch; }
          .kpi-grid::-webkit-scrollbar { display: none; }
          .kpi-card { flex: 0 0 auto; min-width: 122px; padding: 8px 11px; }
          .kpi-val { font-size: 17px; }
          .kpi-sub { font-size: 10.5px; }

          .tabs { margin-bottom: 10px; }
          .tab-btn { font-size: 12.5px; padding: 8px 10px; }

          /* Topology mobile */
          .topo-toolbar { padding: 7px 8px; gap: 6px; }
          .topo-controls { flex-wrap: nowrap; overflow-x: auto; width: 100%; scrollbar-width: none; -webkit-overflow-scrolling: touch; padding-bottom: 2px; }
          .topo-controls::-webkit-scrollbar { display: none; }
          .seg-group { flex-shrink: 0; }
          .zoom-group { flex-shrink: 0; }
          .topo-jump { flex-shrink: 0; max-width: 150px; }
          .topo-hint { display: none; }
          .topo-viewport { height: 64vh; min-height: 360px; }
          .topo-legend { font-size: 9.5px; padding: 3px 8px; gap: 7px; }

          /* Mobile Bottom Sheet Inspector */
          .insp-scrim { display: block; position: fixed; inset: 0; background: rgba(15,23,42,0.45); z-index: 60; }
          .sheet-handle { display: block; width: 38px; height: 4px; border-radius: 99px; background: var(--border-strong); margin: 0 auto 10px; }
          .topo-inspector {
            position: fixed; top: auto; left: 0; right: 0; bottom: 0; width: 100%; max-width: 100%;
            max-height: 74vh; border-radius: 16px 16px 0 0; z-index: 65;
            padding: 10px 15px calc(14px + env(safe-area-inset-bottom, 0px));
          }

          /* Mobile Devices Cards instead of wide table */
          .desktop-only { display: none !important; }
          .mobile-only { display: flex !important; }
          .cat-scroll { flex-wrap: nowrap; overflow-x: auto; width: 100%; scrollbar-width: none; -webkit-overflow-scrolling: touch; padding-bottom: 2px; }
          .cat-scroll::-webkit-scrollbar { display: none; }
          .search-input { min-width: 100%; }

          .tree-children { margin-left: 10px; padding-left: 10px; }
          .tree-card { padding: 9px 10px; }
          .bucket-grid { grid-template-columns: 1fr; }

          .ip-grid { grid-template-columns: repeat(auto-fill, minmax(64px, 1fr)); gap: 5px; }
          .ip-cell { padding: 5px 5px; }
          .zone-legend { flex-wrap: nowrap; overflow-x: auto; width: 100%; scrollbar-width: none; padding-bottom: 2px; }
          .zone-legend::-webkit-scrollbar { display: none; }
          .legend-item { flex-shrink: 0; }

          .cam-grid { grid-template-columns: 1fr; }
          .form-grid { grid-template-columns: 1fr; }
          .modal { padding: 14px 14px; max-height: 88vh; }
          .zone-edit-row .z-start, .zone-edit-row .z-end { width: 52px; }
        }
      </style>

      <div class="app ${this._narrow ? "is-narrow" : ""}" data-theme="${theme}">
        <header class="topbar">
          <div class="brand">
            <button class="menu-btn" id="menuBtn" title="Menu" aria-label="Toggle Menu">☰</button>
            <div class="brand-logo">⇄</div>
            <div class="brand-text">
              <h1>LAN Network Map</h1>
              <div class="brand-sub">
                <span class="badge-soft">${esc(this._state?.subnet || "192.168.100.0/24")}</span>
                ${dhcp ? `<span class="badge-soft">DHCP ${esc(dhcp.start)}–.${esc(dhcp.end.split(".")[3])}</span>` : ""}
                ${Object.keys(this._state?.reservations || {}).length ? `<span class="badge-soft">${Object.keys(this._state.reservations).length} reserved</span>` : ""}
                ${this._state?.huawei_ok ? `<span class="badge-soft ok">● Huawei ONT</span>` : ""}
                ${this._state?.nvr_ok ? `<span class="badge-soft ok">● Dahua NVR</span>` : ""}
                ${this._state?.proxmox_ok ? `<span class="badge-soft ok">● Proxmox VE</span>` : ""}
                <span>Scan: ${esc(lastScan)}</span>
              </div>
            </div>
          </div>

          <div class="actions">
            <button class="btn-primary" id="scanBtn" ${this._scanning ? "disabled" : ""}>${this._scanning ? "Scanning..." : "↻ Scan"}</button>
            <button class="btn-ghost desktop-act ${newCount ? "btn-new-alert" : ""}" id="newOpenBtn">🔔 New${newCount ? `<span class="new-cnt-badge">${newCount}</span>` : ""}</button>
            <button class="btn-ghost desktop-act" id="groupsOpenBtn">🏷️ Groups</button>
            <button class="btn-ghost desktop-act" id="addBtn">+ Add</button>
            <button class="btn-ghost desktop-act" id="importOpenBtn">⇅ JSON</button>
            <div class="theme-switch" role="group" aria-label="Theme">
              <button class="theme-btn ${this._themeMode === "light" ? "active" : ""}" data-theme-set="light">☀️ Light</button>
              <button class="theme-btn ${this._themeMode === "dark" ? "active" : ""}" data-theme-set="dark">🌙 Dark</button>
              <button class="theme-btn ${this._themeMode === "auto" ? "active" : ""}" data-theme-set="auto">Auto</button>
            </div>
          </div>
        </header>

        <div class="mobile-subbar">
          <div class="m-badges">
            <span class="badge-soft">${esc(this._state?.subnet || "192.168.100.0/24")}</span>
            ${this._state?.huawei_ok ? `<span class="badge-soft ok">● Huawei</span>` : ""}
            ${this._state?.nvr_ok ? `<span class="badge-soft ok">● NVR</span>` : ""}
            ${this._state?.proxmox_ok ? `<span class="badge-soft ok">● Proxmox</span>` : ""}
            <span class="badge-soft">Scan ${esc(lastScan)}</span>
          </div>
          <div class="m-tools">
            <button class="btn-sm ${newCount ? "btn-new-alert" : ""}" id="mNewBtn">🔔 New${newCount ? ` (${newCount})` : ""}</button>
            <button class="btn-sm" id="mAddBtn">+ Add</button>
            <button class="btn-sm" id="mGroupsBtn">🏷️ Groups</button>
            <button class="btn-sm" id="mImportBtn">⇅ JSON</button>
            <div class="theme-switch" role="group" aria-label="Theme">
              <button class="theme-btn ${this._themeMode === "light" ? "active" : ""}" data-theme-set="light">☀️</button>
              <button class="theme-btn ${this._themeMode === "dark" ? "active" : ""}" data-theme-set="dark">🌙</button>
              <button class="theme-btn ${this._themeMode === "auto" ? "active" : ""}" data-theme-set="auto">Auto</button>
            </div>
          </div>
        </div>

        <main class="container">
          ${this._error ? `<div class="error-banner"><span>${esc(this._error)}</span><button id="dismissError" aria-label="Dismiss">✕</button></div>` : ""}
          ${this._renderNewAlertBanner()}

          <section class="kpi-grid">
            <div class="kpi-card"><div class="kpi-label">Devices Online</div><div class="kpi-val">${online} <span class="kpi-sub">/ ${total} known</span></div></div>
            <div class="kpi-card kpi-clickable ${newCount ? "kpi-alert" : ""}" id="kpiNewCard" title="Click to view new & recently joined devices"><div class="kpi-label">New Devices</div><div class="kpi-val">${newCount} <span class="kpi-sub">${newCount ? "unreviewed" : "all known"}</span></div></div>
            <div class="kpi-card"><div class="kpi-label">Network &amp; Bridges</div><div class="kpi-val">${netOn} <span class="kpi-sub">/ ${netDevs.length} online</span></div></div>
            <div class="kpi-card"><div class="kpi-label">IP Cameras</div><div class="kpi-val">${camOn} <span class="kpi-sub">/ ${camDevs.length} online</span></div></div>
            <div class="kpi-card"><div class="kpi-label">Servers, VMs &amp; NVR</div><div class="kpi-val">${srvOn} <span class="kpi-sub">/ ${srvDevs.length} online</span></div></div>
            <div class="kpi-card"><div class="kpi-label">Free /24 IPs</div><div class="kpi-val">${freeCount} <span class="kpi-sub">/ 254 usable</span></div></div>
          </section>

          <nav class="tabs">
            <button class="tab-btn ${this._tab === "topology" ? "active" : ""}" data-tab="topology">🕸️ Topology</button>
            <button class="tab-btn ${this._tab === "tree" ? "active" : ""}" data-tab="tree">🌳 List Tree</button>
            <button class="tab-btn ${this._tab === "devices" ? "active" : ""}" data-tab="devices">📋 Devices (${total})</button>
            <button class="tab-btn ${this._tab === "ipmap" ? "active" : ""}" data-tab="ipmap">🗺️ IP Map</button>
            <button class="tab-btn ${this._tab === "cameras" ? "active" : ""}" data-tab="cameras">📷 Cameras (${camDevs.length})</button>
          </nav>

          ${bodyHtml}
        </main>

        ${this._renderEditModal()}
        ${this._renderGroupsModal()}
        ${this._renderZonesModal()}
        ${this._renderNewModal()}
        ${this._renderImportModal()}
        ${this._renderLightbox()}
        ${this._toast ? `<div id="toastEl" class="toast toast-${this._toastKind}">${esc(this._toast)}</div>` : ""}
      </div>`;

    this._bindEvents();

    if (preserveScroll) {
      if (prevScrollY != null) window.scrollTo(0, prevScrollY);
      if (prevHostScroll != null) this.scrollTop = prevHostScroll;
    }

    if (this._tab === "topology" && this._state) {
      if (this._needsFit) {
        requestAnimationFrame(() => this._fitTopology());
      } else if (this._pendingFocusId) {
        const focusId = this._pendingFocusId;
        this._pendingFocusId = null;
        this._anchorBefore = null;
        requestAnimationFrame(() => this._focusOnNode(focusId));
      } else if (this._anchorBefore) {
        const anchor = this._anchorBefore;
        this._anchorBefore = null;
        requestAnimationFrame(() => this._restoreAnchor(anchor));
      }
    }
  }

  _bindEvents() {
    const root = this.shadowRoot;
    root.getElementById("menuBtn")?.addEventListener("click", () => this._openMenu());
    root.getElementById("scanBtn")?.addEventListener("click", () => this._scanNow());
    root.getElementById("dismissError")?.addEventListener("click", () => { this._error = ""; this._render({ preserveScroll: true }); });

    const openAdd = () => this._openEdit({}, { isNewCell: true });
    const openGroups = () => { this._showGroups = true; this._render({ preserveScroll: true }); };
    const openImport = () => { this._showImport = true; this._render({ preserveScroll: true }); };
    const openNewModal = () => { this._showNewModal = true; this._render({ preserveScroll: true }); };
    root.getElementById("addBtn")?.addEventListener("click", openAdd);
    root.getElementById("mAddBtn")?.addEventListener("click", openAdd);
    root.getElementById("groupsOpenBtn")?.addEventListener("click", openGroups);
    root.getElementById("mGroupsBtn")?.addEventListener("click", openGroups);
    root.getElementById("importOpenBtn")?.addEventListener("click", openImport);
    root.getElementById("mImportBtn")?.addEventListener("click", openImport);
    root.getElementById("newOpenBtn")?.addEventListener("click", openNewModal);
    root.getElementById("mNewBtn")?.addEventListener("click", openNewModal);
    root.getElementById("kpiNewCard")?.addEventListener("click", openNewModal);
    root.getElementById("bannerViewAllBtn")?.addEventListener("click", openNewModal);
    root.getElementById("bannerAckAllBtn")?.addEventListener("click", () => this._acknowledgeNew({ all: true }));
    root.getElementById("modalAckAllBtn")?.addEventListener("click", () => this._acknowledgeNew({ all: true }));
    root.getElementById("closeNewModal")?.addEventListener("click", () => { this._showNewModal = false; this._render({ preserveScroll: true }); });
    root.getElementById("doneNewModal")?.addEventListener("click", () => { this._showNewModal = false; this._render({ preserveScroll: true }); });

    root.querySelectorAll("[data-theme-set]").forEach((b) =>
      b.addEventListener("click", () => this._setTheme(b.getAttribute("data-theme-set")))
    );
    root.querySelectorAll("[data-tab]").forEach((b) =>
      b.addEventListener("click", () => {
        this._tab = b.getAttribute("data-tab");
        if (this._tab === "topology") this._needsFit = true;
        this._render();
      })
    );
    root.querySelectorAll("[data-topo-mode]").forEach((b) =>
      b.addEventListener("click", () => {
        this._topoMode = b.getAttribute("data-topo-mode");
        this._selectedNode = null;
        this._needsFit = true;
        this._render({ preserveScroll: true });
      })
    );
    root.querySelectorAll("[data-cat]").forEach((b) =>
      b.addEventListener("click", () => { this._catFilter = b.getAttribute("data-cat"); this._render({ preserveScroll: true }); })
    );
    root.querySelectorAll("[data-status]").forEach((b) =>
      b.addEventListener("click", () => { this._statusFilter = b.getAttribute("data-status"); this._render({ preserveScroll: true }); })
    );
    root.getElementById("groupFilterSelect")?.addEventListener("change", (e) => {
      this._groupFilter = e.target.value;
      this._render({ preserveScroll: true });
    });

    // IP Map filters & zone editor
    root.querySelectorAll("[data-zone-filter]").forEach((b) =>
      b.addEventListener("click", () => { this._zoneFilter = b.getAttribute("data-zone-filter"); this._render({ preserveScroll: true }); })
    );
    root.getElementById("ipUsedOnlyBtn")?.addEventListener("click", () => {
      this._ipMapUsedOnly = !this._ipMapUsedOnly;
      this._render({ preserveScroll: true });
    });
    root.getElementById("zonesOpenBtn")?.addEventListener("click", () => {
      this._zonesDraft = (this._state?.zones || []).map((z) => ({ ...z }));
      this._showZones = true;
      this._render({ preserveScroll: true });
    });

    // Topology controls
    root.getElementById("zoomInBtn")?.addEventListener("click", () => this._zoomAt(1.2));
    root.getElementById("zoomOutBtn")?.addEventListener("click", () => this._zoomAt(1 / 1.2));
    root.getElementById("zoomFitBtn")?.addEventListener("click", () => this._fitTopology());
    root.getElementById("layoutDirBtn")?.addEventListener("click", () => {
      this._userChoseDir = true;
      this._layoutDir = this._layoutDir === "horizontal" ? "vertical" : "horizontal";
      this._needsFit = true;
      this._render({ preserveScroll: true });
    });
    root.getElementById("expandToggleAllBtn")?.addEventListener("click", () => {
      const collapsedSet = this._collapsedByMode[this._topoMode] || new Set();
      this._expandCollapseAll(collapsedSet.size > 0);
    });
    root.getElementById("toggleOfflineBtn")?.addEventListener("click", () => {
      this._hideOffline = !this._hideOffline;
      this._needsFit = true;
      this._render({ preserveScroll: true });
    });
    root.getElementById("topoJumpSelect")?.addEventListener("change", (e) => {
      const ip = e.target.value;
      if (ip) this._locateOnMap(ip);
    });

    const closeInsp = () => {
      this._selectedNode = null;
      this._pingResult = null;
      this._wolMsg = "";
      this._render({ preserveScroll: true });
    };
    root.getElementById("closeInspector")?.addEventListener("click", closeInsp);
    root.getElementById("inspScrim")?.addEventListener("click", closeInsp);

    // Unified Pointer Pan + Two-Finger Pinch-Zoom on Topology Viewport
    const vp = root.getElementById("topoViewport");
    if (vp) {
      this._pointers.clear();
      this._panState = null;
      this._pinchState = null;

      vp.addEventListener("wheel", (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
        this._zoomAt(factor, e.clientX, e.clientY);
      }, { passive: false });

      vp.addEventListener("pointerdown", (e) => {
        if (e.target.closest(".topo-inspector") || e.target.closest(".insp-scrim")) return;
        this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (this._pointers.size === 1) {
          // Do NOT capture pointer yet — wait for drag threshold so normal clicks/taps hit SVG nodes & toggle pills!
          this._panState = { startX: e.clientX, startY: e.clientY, panX: this._panX, panY: this._panY, moved: false };
          this._pinchState = null;
        } else if (this._pointers.size === 2) {
          for (const pid of this._pointers.keys()) {
            try { vp.setPointerCapture(pid); } catch { /* ignore */ }
          }
          const pts = [...this._pointers.values()];
          const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
          const midX = (pts[0].x + pts[1].x) / 2;
          const midY = (pts[0].y + pts[1].y) / 2;
          this._pinchState = { dist, midX, midY, zoom: this._zoom, panX: this._panX, panY: this._panY };
          this._panState = null;
          this._suppressNextClick = true;
        }
      });

      vp.addEventListener("pointermove", (e) => {
        if (!this._pointers.has(e.pointerId)) return;
        this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (this._pointers.size === 2 && this._pinchState) {
          const pts = [...this._pointers.values()];
          const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
          const midX = (pts[0].x + pts[1].x) / 2;
          const midY = (pts[0].y + pts[1].y) / 2;
          const rect = vp.getBoundingClientRect();
          const newZoom = Math.max(0.18, Math.min(2.4, this._pinchState.zoom * (dist / this._pinchState.dist)));
          const ratio = newZoom / this._pinchState.zoom;
          const ox0 = this._pinchState.midX - rect.left;
          const oy0 = this._pinchState.midY - rect.top;
          const ox1 = midX - rect.left;
          const oy1 = midY - rect.top;
          this._zoom = newZoom;
          this._panX = ox1 - (ox0 - this._pinchState.panX) * ratio;
          this._panY = oy1 - (oy0 - this._pinchState.panY) * ratio;
          this._applyTransform();
          return;
        }

        if (this._pointers.size === 1 && this._panState) {
          const dx = e.clientX - this._panState.startX;
          const dy = e.clientY - this._panState.startY;
          if (!this._panState.moved && Math.hypot(dx, dy) > 6) {
            this._panState.moved = true;
            this._suppressNextClick = true;
            vp.classList.add("dragging");
            try { vp.setPointerCapture(e.pointerId); } catch { /* ignore */ }
          }
          if (this._panState.moved) {
            this._panX = this._panState.panX + dx;
            this._panY = this._panState.panY + dy;
            this._applyTransform();
          }
        }
      });

      const endPointer = (e) => {
        this._pointers.delete(e.pointerId);
        if (this._pointers.size < 2) this._pinchState = null;
        if (this._pointers.size === 1) {
          const pt = [...this._pointers.values()][0];
          this._panState = { startX: pt.x, startY: pt.y, panX: this._panX, panY: this._panY, moved: true };
        }
        if (this._pointers.size === 0) {
          this._panState = null;
          vp.classList.remove("dragging");
          if (this._suppressNextClick) {
            setTimeout(() => { this._suppressNextClick = false; }, 60);
          }
        }
      };
      vp.addEventListener("pointerup", endPointer);
      vp.addEventListener("pointercancel", endPointer);

      // Clicking empty canvas background clears selection
      vp.addEventListener("click", (e) => {
        if (this._suppressNextClick) return;
        if (e.target.closest(".svg-node") || e.target.closest(".svg-toggle") || e.target.closest(".topo-inspector")) return;
        if (this._selectedNode) closeInsp();
      });
    }

    // Topology node expand/collapse toggle pills & cluster cards
    root.querySelectorAll("[data-toggle-node]").forEach((el) =>
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (this._suppressNextClick) return;
        this._toggleTopoNode(el.getAttribute("data-toggle-node"));
      })
    );

    // Topology device node selection
    root.querySelectorAll("[data-node-ip]").forEach((el) =>
      el.addEventListener("click", (e) => {
        if (e.target.closest(".svg-toggle")) return;
        e.stopPropagation();
        if (this._suppressNextClick) return;
        const ip = el.getAttribute("data-node-ip");
        this._selectedNode = this._state?.devices?.[ip] || { ip, name: ip, category: "network", online: true };
        this._pingResult = null;
        this._wolMsg = "";
        this._render({ preserveScroll: true });
      })
    );

    // Bucket open-state persistence
    root.querySelectorAll("details[data-bucket-key]").forEach((det) =>
      det.addEventListener("toggle", () => {
        this._openBuckets[det.getAttribute("data-bucket-key")] = det.open;
      })
    );

    root.querySelectorAll("[data-ping-ip]").forEach((b) => b.addEventListener("click", () => this._runPingTest(b.getAttribute("data-ping-ip"))));
    root.querySelectorAll("[data-wol-mac]").forEach((b) => b.addEventListener("click", () => this._sendWol(b.getAttribute("data-wol-mac"))));
    root.querySelectorAll("[data-snap-ch]").forEach((b) => b.addEventListener("click", () => this._loadSnapshot(b.getAttribute("data-snap-ch"))));
    root.querySelectorAll("[data-lightbox]").forEach((img) => img.addEventListener("click", () => { this._lightboxUrl = img.getAttribute("data-lightbox"); this._render({ preserveScroll: true }); }));
    root.getElementById("lightboxBackdrop")?.addEventListener("click", () => { this._lightboxUrl = ""; this._render({ preserveScroll: true }); });

    // Search input updates ONLY the devices list DOM — never kills mobile keyboard focus!
    const search = root.getElementById("searchInput");
    if (search) {
      search.addEventListener("input", (e) => {
        this._search = e.target.value;
        this._updateDevicesListOnly();
      });
    }

    root.querySelectorAll("[data-stop='1']").forEach((el) => el.addEventListener("click", (e) => e.stopPropagation()));
    root.querySelectorAll("[data-locate-ip]").forEach((el) =>
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        this._showNewModal = false;
        this._locateOnMap(el.getAttribute("data-locate-ip"));
      })
    );
    root.querySelectorAll("[data-ack-ip]").forEach((el) =>
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        this._acknowledgeNew({
          ip: el.getAttribute("data-ack-ip") || "",
          key: el.getAttribute("data-ack-key") || "",
        });
      })
    );
    root.querySelectorAll("[data-edit-ip]").forEach((el) =>
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        this._showNewModal = false;
        const ip = el.getAttribute("data-edit-ip");
        this._openEdit(this._state?.devices?.[ip] || { ip });
      })
    );
    root.querySelectorAll("[data-cell-ip]").forEach((el) =>
      el.addEventListener("click", () => {
        const ip = el.getAttribute("data-cell-ip");
        const dev = this._state?.devices?.[ip];
        const z = this._getZoneForOctet(Number(ip.split(".")[3]));
        if (dev) {
          this._openEdit(dev);
        } else {
          this._openEdit({ ip, category: z && CATEGORY_META[z.id] ? z.id : "client", ip_mode: "static" }, { isNewCell: true });
        }
      })
    );

    // Click backdrop to close modals
    root.querySelectorAll("[data-backdrop]").forEach((bd) =>
      bd.addEventListener("click", (e) => {
        if (e.target !== bd) return;
        const kind = bd.getAttribute("data-backdrop");
        if (kind === "edit") { this._editDevice = null; this._confirmDelete = false; }
        else if (kind === "groups") this._showGroups = false;
        else if (kind === "zones") { this._showZones = false; this._zonesDraft = null; }
        else if (kind === "new") this._showNewModal = false;
        else if (kind === "import") this._showImport = false;
        this._render({ preserveScroll: true });
      })
    );

    // Edit modal
    root.getElementById("closeEdit")?.addEventListener("click", () => { this._editDevice = null; this._confirmDelete = false; this._render({ preserveScroll: true }); });
    root.getElementById("cancelEdit")?.addEventListener("click", () => { this._editDevice = null; this._confirmDelete = false; this._render({ preserveScroll: true }); });
    root.getElementById("deleteBtn")?.addEventListener("click", () => this._deleteEditDevice());
    root.getElementById("editForm")?.addEventListener("submit", (e) => { e.preventDefault(); this._saveEditForm(e.target); });

    // Groups modal
    root.getElementById("closeGroups")?.addEventListener("click", () => { this._showGroups = false; this._render({ preserveScroll: true }); });
    root.getElementById("doneGroups")?.addEventListener("click", () => { this._showGroups = false; this._render({ preserveScroll: true }); });
    root.querySelectorAll("[data-del-grp]").forEach((b) =>
      b.addEventListener("click", () => {
        const idx = Number(b.getAttribute("data-del-grp"));
        const next = this._groups().filter((_, i) => i !== idx);
        this._saveGroups(next);
      })
    );
    root.getElementById("addGroupForm")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const name = String(fd.get("gname") || "").trim();
      const color = String(fd.get("gcolor") || "#0284c7");
      if (!name) return;
      this._saveGroups([...this._groups(), { name, color }]);
    });

    // Zones modal
    const readZonesFromDom = () => {
      const rows = [...(root.querySelectorAll(".zone-edit-row") || [])];
      return rows.map((r, i) => ({
        id: this._zonesDraft?.[i]?.id || "",
        name: r.querySelector(".z-name")?.value?.trim() || "",
        color: r.querySelector(".z-color")?.value || "#64748b",
        start: Number(r.querySelector(".z-start")?.value || 1),
        end: Number(r.querySelector(".z-end")?.value || 254),
      }));
    };
    root.getElementById("closeZones")?.addEventListener("click", () => { this._showZones = false; this._zonesDraft = null; this._render({ preserveScroll: true }); });
    root.getElementById("cancelZones")?.addEventListener("click", () => { this._showZones = false; this._zonesDraft = null; this._render({ preserveScroll: true }); });
    root.getElementById("addZoneRowBtn")?.addEventListener("click", () => {
      this._zonesDraft = [...readZonesFromDom(), { id: "", name: "New Zone", start: 250, end: 254, color: "#0284c7" }];
      this._render({ preserveScroll: true });
    });
    root.querySelectorAll("[data-del-zone]").forEach((b) =>
      b.addEventListener("click", () => {
        const idx = Number(b.getAttribute("data-del-zone"));
        this._zonesDraft = readZonesFromDom().filter((_, i) => i !== idx);
        this._render({ preserveScroll: true });
      })
    );
    root.getElementById("saveZonesBtn")?.addEventListener("click", () => {
      const cleaned = readZonesFromDom().filter((z) => z.name);
      this._saveZones(cleaned);
    });

    // Import modal
    root.getElementById("closeImport")?.addEventListener("click", () => { this._showImport = false; this._render({ preserveScroll: true }); });
    root.getElementById("cancelImport")?.addEventListener("click", () => { this._showImport = false; this._render({ preserveScroll: true }); });
    root.getElementById("exportBtn")?.addEventListener("click", () => this._exportJson(false));
    root.getElementById("copyExportBtn")?.addEventListener("click", () => this._exportJson(true));
    root.getElementById("importFile")?.addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => { const ta = this.shadowRoot.getElementById("importText"); if (ta) ta.value = String(reader.result || ""); };
      reader.readAsText(file);
    });
    root.getElementById("applyImport")?.addEventListener("click", () => {
      const text = this.shadowRoot.getElementById("importText")?.value?.trim();
      const replace = !!this.shadowRoot.getElementById("importReplace")?.checked;
      if (text) this._importJson(text, replace);
    });
  }
}

if (!customElements.get("lan-network-map-panel")) {
  customElements.define("lan-network-map-panel", LanNetworkMapPanel);
}
