/* LAN Network Map v1.6.0 — Home Assistant Sidebar Panel
 * Ultra-Lightweight Edition: Dual Light/Dark/Auto Theme, 13 Categories, Custom Groups,
 * Physical/Group/Category Topology Modes, Latency Sparklines, On-Demand Ping/WoL/Snapshots.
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

class LanNetworkMapPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._state = null;
    this._loading = true;
    this._scanning = false;
    this._error = "";
    this._tab = "topology"; // topology | tree | devices | ipmap | cameras
    this._search = "";
    this._catFilter = "all";
    this._groupFilter = "all";
    this._statusFilter = "all";
    this._themeMode = localStorage.getItem("lan_network_map_theme") || "light";
    this._editDevice = null;
    this._selectedNode = null;
    this._showImport = false;
    this._showGroups = false;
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
    this._layoutDir = "horizontal"; // horizontal | vertical
    this._expandIot = false;
    this._expandClients = false;
    this._hideOffline = false;
    this._zoom = 1;
    this._panX = 24;
    this._panY = 24;
    this._needsFit = true;
    this._dragging = false;
    this._dragStart = { x: 0, y: 0, panX: 0, panY: 0 };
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
    this._narrow = !!val;
    if (this._rendered) this._render();
  }

  connectedCallback() {
    this._render();
    if (this._hass && !this._state) this._fetchState();
  }

  disconnectedCallback() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    Object.values(this._snapUrls).forEach((u) => URL.revokeObjectURL(u));
    this._snapUrls = {};
  }

  _startPolling() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    this._pollTimer = setInterval(() => {
      if (this._hass && !this._editDevice && !this._showImport && !this._showGroups) {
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
      this._state = await this._ws("get_state");
      if (this._selectedNode && this._state?.devices?.[this._selectedNode.ip]) {
        this._selectedNode = this._state.devices[this._selectedNode.ip];
      }
      this._error = "";
    } catch (e) {
      this._error = e?.message || "Failed to load network state";
    } finally {
      this._loading = false;
      this._render();
    }
  }

  async _scanNow() {
    if (this._scanning) return;
    this._scanning = true;
    this._render();
    try {
      this._state = await this._ws("scan_now");
      this._error = "";
    } catch (e) {
      this._error = e?.message || "Scan failed";
    } finally {
      this._scanning = false;
      this._render();
    }
  }

  async _runPingTest(ip) {
    if (this._pingBusy) return;
    this._pingBusy = true;
    this._pingResult = null;
    this._render();
    try {
      this._pingResult = await this._ws("ping_test", { ip, count: 5 });
    } catch (e) {
      this._pingResult = { ip, error: e?.message || "Ping failed" };
    } finally {
      this._pingBusy = false;
      this._render();
    }
  }

  async _sendWol(mac) {
    this._wolMsg = "Sending...";
    this._render();
    try {
      await this._ws("wake_on_lan", { mac });
      this._wolMsg = "Magic packet sent!";
    } catch (e) {
      this._wolMsg = "Failed: " + (e?.message || e);
    }
    this._render();
  }

  async _loadSnapshot(channel) {
    if (!channel || this._snapBusy[channel]) return;
    this._snapBusy[channel] = true;
    this._render();
    try {
      const token = this._hass?.auth?.data?.access_token;
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      const resp = await fetch(`/api/lan_network_map/snapshot/${channel}?t=${Date.now()}`, { headers });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      if (this._snapUrls[channel]) URL.revokeObjectURL(this._snapUrls[channel]);
      this._snapUrls[channel] = URL.createObjectURL(blob);
    } catch (e) {
      this._error = `Snapshot Ch ${channel} unavailable (${e?.message || e})`;
    } finally {
      this._snapBusy[channel] = false;
      this._render();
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

  _filteredDevices() {
    const q = this._search.trim().toLowerCase();
    return this._allDevices().filter((d) => {
      if (this._catFilter !== "all" && d.category !== this._catFilter) return false;
      if (this._groupFilter !== "all" && (d.group_id || "") !== this._groupFilter) return false;
      if (this._statusFilter === "online" && !d.online) return false;
      if (this._statusFilter === "offline" && d.online) return false;
      if (q) {
        const grp = this._groupById(d.group_id)?.name || "";
        const hay = `${d.ip} ${d.name} ${d.hostname} ${d.mac} ${d.role} ${d.notes} ${d.category} ${grp}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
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
    localStorage.setItem("lan_network_map_theme", mode);
    this._render();
  }

  _openEdit(dev) {
    this._selectedNode = null;
    this._editDevice = {
      ip: dev?.ip || "",
      name: dev?.name || "",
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
      _isNew: !dev?.managed && !dev?.ip,
      _managed: !!dev?.managed,
    };
    this._render();
  }

  async _saveEditForm(form) {
    const fd = new FormData(form);
    const chVal = String(fd.get("channel") || "").trim();
    const device = {
      ip: String(fd.get("ip") || "").trim(),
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
    try {
      const res = await this._ws("save_device", { device });
      if (res?.state) this._state = res.state;
      this._editDevice = null;
      this._needsFit = true;
      this._render();
    } catch (e) {
      alert("Save failed: " + (e?.message || e));
    }
  }

  async _deleteEditDevice() {
    const ip = this._editDevice?.ip;
    if (!ip) return;
    if (!confirm(`Remove custom entry for ${ip}?`)) return;
    try {
      const res = await this._ws("delete_device", { ip });
      if (res?.state) this._state = res.state;
      this._editDevice = null;
      this._needsFit = true;
      this._render();
    } catch (e) {
      alert("Delete failed: " + (e?.message || e));
    }
  }

  async _saveGroups(groups) {
    try {
      const res = await this._ws("save_groups", { groups });
      if (res?.state) this._state = res.state;
      else if (this._state) this._state.groups = res.groups || groups;
      this._needsFit = true;
      this._render();
    } catch (e) {
      alert("Failed to save groups: " + (e?.message || e));
    }
  }

  async _exportJson() {
    try {
      const data = await this._ws("export_topology");
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "lan-network-topology.json";
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      alert("Export failed: " + (e?.message || e));
    }
  }

  async _importJson(text, replace) {
    try {
      const payload = JSON.parse(text);
      const res = await this._ws("import_topology", { payload, replace });
      if (res?.state) this._state = res.state;
      this._showImport = false;
      this._needsFit = true;
      this._render();
    } catch (e) {
      alert("Import failed: " + (e?.message || e));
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

    // MODE 2: GROUP / LOCATION VIEW
    if (this._topoMode === "groups") {
      const groups = this._groups();
      const buckets = new Map();
      for (const g of groups) buckets.set(g.id, { group: g, items: [] });
      const unassigned = [];

      for (const d of devices) {
        if (d.ip === rootDev.ip) continue;
        if (d.group_id && buckets.has(d.group_id)) {
          buckets.get(d.group_id).items.push(d);
        } else {
          unassigned.push(d);
        }
      }

      const children = [];
      for (const { group, items } of buckets.values()) {
        if (!items.length) continue;
        const on = items.filter((x) => x.online).length;
        children.push({
          id: `__grp_${group.id}`,
          isCluster: true,
          clusterColor: group.color,
          dev: { ip: `${on}/${items.length} online`, name: `${group.name} (${items.length})`, category: "network", role: "Custom Group", online: on > 0 },
          children: items.sort((a, b) => IP_ORDER(a.ip, b.ip)).map((d) => ({ id: d.ip, dev: d, children: [], isCluster: false })),
        });
      }
      if (unassigned.length) {
        const on = unassigned.filter((x) => x.online).length;
        children.push({
          id: "__grp_unassigned",
          isCluster: true,
          clusterType: "client",
          dev: {
            ip: `${on}/${unassigned.length} online`,
            name: `Unassigned (${unassigned.length})`,
            category: "client",
            role: this._expandClients ? "Click to collapse" : "Click to expand (assign groups via Edit)",
            online: on > 0,
          },
          children: this._expandClients
            ? unassigned.sort((a, b) => IP_ORDER(a.ip, b.ip)).map((d) => ({ id: d.ip, dev: d, children: [], isCluster: false }))
            : [],
        });
      }
      return { id: rootDev.ip, dev: rootDev, children, isCluster: false };
    }

    // MODE 3: CATEGORY VIEW
    if (this._topoMode === "categories") {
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
          dev: { ip: `${on}/${items.length} online`, name: `${meta.label} (${items.length})`, category: k, role: "Category Group", online: on > 0 },
          children: items.sort((a, b) => IP_ORDER(a.ip, b.ip)).map((d) => ({ id: d.ip, dev: d, children: [], isCluster: false })),
        });
      }
      return { id: rootDev.ip, dev: rootDev, children, isCluster: false };
    }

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

    const catOrder = { network: 0, bridge: 1, server: 2, nas: 3, vm: 4, printer: 5, nvr: 6, camera: 7, media: 8, iot: 9, pc: 10, phone: 11, client: 12 };
    const sortDevs = (arr) => arr.sort((a, b) => (catOrder[a.category] ?? 99) - (catOrder[b.category] ?? 99) || IP_ORDER(a.ip, b.ip));

    const visited = new Set();
    const makeNode = (dev) => {
      if (visited.has(dev.ip)) return null;
      visited.add(dev.ip);
      const kids = sortDevs([...(childMap.get(dev.ip) || [])]).map((k) => makeNode(k)).filter(Boolean);
      return { id: dev.ip, dev, children: kids, isCluster: false };
    };

    const rootNode = makeNode(rootDev);

    if (unparentedIot.length) {
      const iotOnline = unparentedIot.filter((d) => d.online).length;
      rootNode.children.push({
        id: "__cluster_iot__",
        isCluster: true,
        clusterType: "iot",
        dev: {
          ip: `${iotOnline}/${unparentedIot.length} online`,
          name: `Smart Home / IoT (${unparentedIot.length})`,
          category: "iot",
          role: this._expandIot ? "Click to collapse" : "Click to expand nodes",
          online: iotOnline > 0,
        },
        children: this._expandIot ? sortDevs(unparentedIot).map((d) => ({ id: d.ip, dev: d, children: [], isCluster: false })) : [],
      });
    }

    if (unparentedClients.length) {
      const clOnline = unparentedClients.filter((d) => d.online).length;
      rootNode.children.push({
        id: "__cluster_clients__",
        isCluster: true,
        clusterType: "client",
        dev: {
          ip: `${clOnline}/${unparentedClients.length} online`,
          name: `PCs & Mobile (${unparentedClients.length})`,
          category: "phone",
          role: this._expandClients ? "Click to collapse" : "Click to expand nodes",
          online: clOnline > 0,
        },
        children: this._expandClients ? sortDevs(unparentedClients).map((d) => ({ id: d.ip, dev: d, children: [], isCluster: false })) : [],
      });
    }

    return rootNode;
  }

  _layoutTree(root) {
    const isH = this._layoutDir === "horizontal";
    const NODE_W = 218;
    const NODE_H = 66;
    const GAP_X = isH ? 86 : 24;
    const GAP_Y = isH ? 16 : 72;

    const nodes = [];
    const edges = [];

    const measure = (node) => {
      if (!node.children.length) {
        node._span = isH ? NODE_H : NODE_W;
        return node._span;
      }
      const gap = isH ? GAP_Y : GAP_X;
      let total = 0;
      node.children.forEach((c, idx) => {
        total += measure(c);
        if (idx > 0) total += gap;
      });
      node._span = Math.max(isH ? NODE_H : NODE_W, total);
      return node._span;
    };
    measure(root);

    const place = (node, depth, offset) => {
      const mySize = isH ? NODE_H : NODE_W;
      const centerPos = offset + (node._span - mySize) / 2;
      node.x = isH ? 36 + depth * (NODE_W + GAP_X) : 36 + centerPos;
      node.y = isH ? 36 + centerPos : 36 + depth * (NODE_H + GAP_Y);
      node.w = NODE_W;
      node.h = NODE_H;
      nodes.push(node);

      let cursor = offset;
      const gap = isH ? GAP_Y : GAP_X;
      for (const c of node.children) {
        place(c, depth + 1, cursor);
        edges.push({ from: node, to: c });
        cursor += c._span + gap;
      }
    };
    place(root, 0, 0);

    return {
      nodes,
      edges,
      width: Math.max(...nodes.map((n) => n.x + n.w)) + 48,
      height: Math.max(...nodes.map((n) => n.y + n.h)) + 48,
    };
  }

  _renderTopologyView() {
    const root = this._buildTopologyTree();
    if (!root) return `<div class="empty-card">No devices yet. Click <strong>Scan Now</strong> or <strong>Import / Export</strong>.</div>`;
    const { nodes, edges, width, height } = this._layoutTree(root);
    const isH = this._layoutDir === "horizontal";
    const isDark = this._effectiveTheme() === "dark";

    const edgeBg = isDark ? "#334155" : "#cbd5e1";
    const nodeFill = isDark ? "#1e293b" : "#ffffff";
    const nodeStroke = isDark ? "#334155" : "#cbd5e1";
    const textMain = isDark ? "#f1f5f9" : "#0f172a";
    const textSub = isDark ? "#94a3b8" : "#64748b";
    const chipBg = isDark ? "#0f172a" : "#f1f5f9";

    const edgesSvg = edges
      .map(({ from, to }) => {
        const meta = CATEGORY_META[to.dev.category] || CATEGORY_META.client;
        const isWireless = to.dev.category === "bridge" || /link|bridge|wifi|repeater|deco/i.test(`${to.dev.role || ""} ${to.dev.name || ""}`);
        const stroke = to.dev.online ? (to.clusterColor || meta.color) : "#ef4444";
        const dash = !to.dev.online ? "5 5" : isWireless ? "7 4" : "";
        let d;
        if (isH) {
          const x1 = from.x + from.w, y1 = from.y + from.h / 2, x2 = to.x, y2 = to.y + to.h / 2, mx = (x1 + x2) / 2;
          d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
        } else {
          const x1 = from.x + from.w / 2, y1 = from.y + from.h, x2 = to.x + to.w / 2, y2 = to.y, my = (y1 + y2) / 2;
          d = `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
        }
        return `<path d="${d}" fill="none" stroke="${edgeBg}" stroke-width="3" opacity="0.4" /><path d="${d}" fill="none" stroke="${stroke}" stroke-width="2" ${dash ? `stroke-dasharray="${dash}"` : ""} opacity="${to.dev.online ? "0.85" : "0.7"}" />`;
      })
      .join("");

    const nodesSvg = nodes
      .map((n) => {
        const d = n.dev;
        const meta = CATEGORY_META[d.category] || CATEGORY_META.client;
        const accent = n.clusterColor || meta.color;
        const selected = this._selectedNode && this._selectedNode.ip === d.ip;
        const borderCol = selected ? accent : d.online ? nodeStroke : "#fca5a5";
        const lat = d.latency_ms != null ? `${d.latency_ms}ms` : d.online ? "UP" : "OFF";
        const latColor = d.online ? "#059669" : "#dc2626";
        const latBg = d.online ? "rgba(16,185,129,0.14)" : "rgba(239,68,68,0.14)";
        const subText = trunc(d.role || d.hostname || d.category, d.channel ? 18 : 26);
        const dataAttr = n.isCluster ? (n.clusterType ? `data-cluster="${esc(n.clusterType)}"` : "") : `data-node-ip="${esc(d.ip)}"`;

        return `
          <g class="svg-node ${n.isCluster ? "is-cluster" : ""}" transform="translate(${n.x},${n.y})" ${dataAttr}>
            <rect x="0" y="0" width="${n.w}" height="${n.h}" rx="12" ry="12" fill="${nodeFill}" stroke="${borderCol}" stroke-width="${selected ? 2.4 : 1.3}" ${n.isCluster ? 'stroke-dasharray="5 3"' : ""} />
            <rect x="0" y="0" width="5" height="${n.h}" rx="3" fill="${accent}" />
            <rect x="13" y="13" width="32" height="32" rx="9" fill="${meta.soft}" />
            <text x="29" y="34" text-anchor="middle" font-size="16">${meta.icon}</text>
            <circle cx="${n.w - 13}" cy="13" r="4.5" fill="${d.online ? "#10b981" : "#ef4444"}" />
            <text x="53" y="24" font-size="12.5" font-weight="700" fill="${textMain}">${esc(trunc(d.name, 17))}</text>
            <rect x="53" y="30" width="102" height="16" rx="4" fill="${chipBg}" />
            <text x="58" y="41.5" font-size="10.5" font-weight="600" font-family="ui-monospace,Consolas,monospace" fill="${textMain}">${esc(trunc(d.ip, 15))}</text>
            ${!n.isCluster ? `<rect x="${n.w - 54}" y="30" width="44" height="16" rx="8" fill="${latBg}" /><text x="${n.w - 32}" y="41.5" text-anchor="middle" font-size="9.5" font-weight="700" fill="${latColor}">${esc(lat)}</text>` : ""}
            <text x="53" y="57" font-size="10" fill="${textSub}">${esc(subText)}</text>
            ${d.channel ? `<rect x="${n.w - 42}" y="48" width="32" height="13" rx="6" fill="${meta.soft}" /><text x="${n.w - 26}" y="57.5" text-anchor="middle" font-size="9" font-weight="700" fill="${meta.color}">Ch ${esc(d.channel)}</text>` : ""}
          </g>`;
      })
      .join("");

    // Inspector Popover with Sparkline, Ports, On-Demand Ping, WoL, Snapshot
    let inspectorHtml = "";
    if (this._selectedNode) {
      const s = this._selectedNode;
      const meta = CATEGORY_META[s.category] || CATEGORY_META.client;
      const grp = this._groupById(s.group_id);
      const url = s.web_url || (["network", "bridge", "server", "nas", "printer", "nvr", "camera"].includes(s.category) ? `http://${s.ip}` : "");
      const canWol = s.mac && ["pc", "server", "nas", "client"].includes(s.category);
      const canSnap = s.channel && this._state?.nvr_ok;
      const snapUrl = canSnap ? this._snapUrls[s.channel] : "";
      const pingOut = this._pingResult && this._pingResult.ip === s.ip ? this._pingResult : null;

      inspectorHtml = `
        <div class="topo-inspector">
          <div class="insp-head">
            <div class="insp-title">
              <span class="status-dot ${s.online ? "online" : "offline"}"></span>
              <strong>${esc(s.name)}</strong>
              <span class="cat-pill" style="background:${meta.soft};color:${meta.color}">${esc(meta.label)}</span>
            </div>
            <button class="btn-icon" id="closeInspector">✕</button>
          </div>
          <div class="insp-rows">
            <div><span>IP / Mode</span><span><span class="ip-chip">${esc(s.ip)}</span> <span class="mode-pill mode-${esc(s.ip_mode || "dhcp")}">${esc(s.ip_mode || "dhcp")}</span></span></div>
            <div><span>Status</span><strong style="color:${s.online ? "var(--ok)" : "var(--down)"}">${s.online ? "Online" : "Offline"}${s.latency_ms != null ? ` · ${s.latency_ms} ms` : ""}${s.uptime_pct != null ? ` · ${s.uptime_pct}%` : ""}</strong></div>
            ${grp ? `<div><span>Group</span><span class="grp-pill" style="--gc:${esc(grp.color)}">${esc(grp.name)}</span></div>` : ""}
            ${s.hostname ? `<div><span>Hostname</span><span>${esc(s.hostname)}</span></div>` : ""}
            ${s.role ? `<div><span>Role</span><span>${esc(s.role)}</span></div>` : ""}
            ${s.mac ? `<div><span>MAC</span><span class="mono">${esc(s.mac)}</span></div>` : ""}
            ${s.parent_ip ? `<div><span>Parent</span><span class="ip-chip">${esc(s.parent_ip)}</span></div>` : ""}
          </div>
          ${s.open_ports?.length ? `<div class="port-row">${s.open_ports.map((p) => `<span class="port-chip">:${p}</span>`).join("")}</div>` : ""}
          ${s.history?.length > 1 ? `<div class="spark-wrap"><div class="spark-lbl">Recent Latency (${s.history.length} scans)</div>${this._renderSparkline(s.history)}</div>` : ""}
          ${pingOut ? `<div class="ping-box">${pingOut.error ? esc(pingOut.error) : `5x Ping: <strong>${pingOut.min_ms ?? "-"} / ${pingOut.avg_ms ?? "-"} / ${pingOut.max_ms ?? "-"} ms</strong> · ${pingOut.loss_pct}% loss`}</div>` : ""}
          ${this._wolMsg ? `<div class="ping-box">${esc(this._wolMsg)}</div>` : ""}
          ${snapUrl ? `<img class="insp-snap" src="${snapUrl}" alt="Snapshot" data-lightbox="${snapUrl}" title="Click to enlarge" />` : ""}
          <div class="insp-actions">
            ${url ? `<a class="btn-primary-sm" href="${esc(url)}" target="_blank" rel="noopener">Open ↗</a>` : ""}
            <button class="btn-sm" id="inspPingBtn" data-ping-ip="${esc(s.ip)}" ${this._pingBusy ? "disabled" : ""}>${this._pingBusy ? "Pinging..." : "📶 5x Ping"}</button>
            ${canSnap ? `<button class="btn-sm" data-snap-ch="${esc(s.channel)}" ${this._snapBusy[s.channel] ? "disabled" : ""}>${this._snapBusy[s.channel] ? "Loading..." : "📷 Preview"}</button>` : ""}
            ${canWol ? `<button class="btn-sm" id="inspWolBtn" data-wol-mac="${esc(s.mac)}">⚡ Wake</button>` : ""}
            <button class="btn-sm" data-edit-ip="${esc(s.ip)}">✎ Edit</button>
          </div>
        </div>`;
    }

    this._lastGraphDims = { width, height };

    return `
      <div class="topo-shell">
        <div class="topo-toolbar">
          <div class="topo-controls">
            <div class="seg-group">
              <button class="btn-sm ${this._topoMode === "links" ? "btn-active" : ""}" data-topo-mode="links">🔗 Links</button>
              <button class="btn-sm ${this._topoMode === "groups" ? "btn-active" : ""}" data-topo-mode="groups">🏷️ Groups</button>
              <button class="btn-sm ${this._topoMode === "categories" ? "btn-active" : ""}" data-topo-mode="categories">📂 Categories</button>
            </div>
            <button class="btn-sm" id="zoomInBtn" title="Zoom In">＋</button>
            <button class="btn-sm" id="zoomOutBtn" title="Zoom Out">－</button>
            <button class="btn-sm" id="zoomFitBtn" title="Fit">⤢ Fit</button>
            <button class="btn-sm" id="layoutDirBtn">${isH ? "⇅ Vertical" : "⇄ Horizontal"}</button>
            ${this._topoMode === "links" ? `<button class="btn-sm ${this._expandIot ? "btn-active" : ""}" id="toggleIotBtn">💡 ${this._expandIot ? "Collapse IoT" : "Expand IoT"}</button>` : ""}
            ${this._topoMode !== "categories" ? `<button class="btn-sm ${this._expandClients ? "btn-active" : ""}" id="toggleClientsBtn">📱 ${this._expandClients ? "Collapse" : "Expand"}</button>` : ""}
            <button class="btn-sm ${this._hideOffline ? "btn-active" : ""}" id="toggleOfflineBtn">${this._hideOffline ? "👁️ Show Offline" : "● Online Only"}</button>
          </div>
          <div class="topo-hint">Drag to pan · Scroll to zoom · Click any node to inspect</div>
        </div>

        <div class="topo-viewport" id="topoViewport">
          <svg id="topoSvg" width="100%" height="100%">
            <defs>
              <pattern id="dotGrid" width="22" height="22" patternUnits="userSpaceOnUse">
                <circle cx="2" cy="2" r="1" fill="${isDark ? "rgba(148,163,184,0.16)" : "rgba(100,116,139,0.18)"}" />
              </pattern>
            </defs>
            <rect width="100%" height="100%" fill="url(#dotGrid)" />
            <g id="topoWorld" transform="translate(${this._panX},${this._panY}) scale(${this._zoom})">
              ${edgesSvg}
              ${nodesSvg}
            </g>
          </svg>
          ${inspectorHtml}
        </div>
      </div>`;
  }

  _fitTopology() {
    const vp = this.shadowRoot?.getElementById("topoViewport");
    const dims = this._lastGraphDims;
    if (!vp || !dims) return;
    const rect = vp.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const scaleX = (rect.width - 24) / dims.width;
    const scaleY = (rect.height - 24) / dims.height;
    this._zoom = Math.max(0.35, Math.min(1.08, Math.min(scaleX, scaleY)));
    this._panX = Math.max(12, (rect.width - dims.width * this._zoom) / 2);
    this._panY = Math.max(12, (rect.height - dims.height * this._zoom) / 2);
    this._needsFit = false;
    this._applyTransform();
  }

  _applyTransform() {
    const world = this.shadowRoot?.getElementById("topoWorld");
    if (world) world.setAttribute("transform", `translate(${this._panX.toFixed(1)},${this._panY.toFixed(1)}) scale(${this._zoom.toFixed(3)})`);
  }

  /* ===================== LIST TREE, TABLE, IP MAP, CAMERAS ===================== */

  _renderTreeNode(dev, childrenMap, depth = 0, visited = new Set()) {
    if (!dev || visited.has(dev.ip)) return "";
    visited.add(dev.ip);
    const meta = CATEGORY_META[dev.category] || CATEGORY_META.client;
    const grp = this._groupById(dev.group_id);
    const kids = (childrenMap.get(dev.ip) || []).sort((a, b) => IP_ORDER(a.ip, b.ip));
    const url = dev.web_url || (["network", "bridge", "server", "nas", "printer", "nvr", "camera"].includes(dev.category) ? `http://${dev.ip}` : "");
    const lat = dev.latency_ms != null ? `${dev.latency_ms} ms` : dev.online ? "online" : "offline";
    return `
      <div class="tree-branch depth-${Math.min(depth, 4)}">
        <div class="tree-card ${dev.online ? "is-online" : "is-offline"}" data-edit-ip="${esc(dev.ip)}">
          <div class="tree-card-left">
            <span class="status-dot ${dev.online ? "online" : "offline"}"></span>
            <span class="cat-icon" style="background:${meta.soft};color:${meta.color}">${meta.icon}</span>
            <div class="tree-meta">
              <div class="tree-title-row">
                <span class="dev-name">${esc(dev.name)}</span>
                <span class="ip-chip">${esc(dev.ip)}</span>
                <span class="cat-pill" style="background:${meta.soft};color:${meta.color}">${esc(meta.label)}</span>
                ${grp ? `<span class="grp-pill" style="--gc:${esc(grp.color)}">${esc(grp.name)}</span>` : ""}
                ${dev.channel ? `<span class="ch-pill">Ch ${esc(dev.channel)}</span>` : ""}
              </div>
              <div class="tree-sub">
                ${dev.hostname && dev.hostname !== dev.name ? `<span>${esc(dev.hostname)}</span> · ` : ""}
                ${dev.role ? `<span>${esc(dev.role)}</span>` : ""}
                ${dev.mac ? ` · <span class="mono">${esc(dev.mac)}</span>` : ""}
              </div>
            </div>
          </div>
          <div class="tree-card-right">
            <span class="mode-pill mode-${esc(dev.ip_mode || "dhcp")}">${esc(dev.ip_mode || "dhcp")}</span>
            <span class="lat-pill ${dev.online ? "ok" : "down"}">${esc(lat)}</span>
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
    const mainTreeHtml = this._renderTreeNode(root, directMap, 0, visited);

    const renderBucket = (title, icon, items, catKey) => {
      if (!items.length) return "";
      const on = items.filter((i) => i.online).length;
      const meta = CATEGORY_META[catKey];
      return `
        <details class="bucket" open>
          <summary class="bucket-head">
            <span class="cat-icon" style="background:${meta.soft};color:${meta.color}">${icon}</span>
            <strong>${esc(title)}</strong>
            <span class="bucket-count">${on} / ${items.length} online</span>
          </summary>
          <div class="bucket-grid">
            ${items.map((d) => `
              <div class="mini-card ${d.online ? "is-online" : "is-offline"}" data-edit-ip="${esc(d.ip)}">
                <div class="mini-top"><span class="status-dot ${d.online ? "online" : "offline"}"></span><span class="mini-name">${esc(d.name)}</span><span class="ip-chip">${esc(d.ip)}</span></div>
                <div class="mini-sub">${esc(d.role || d.hostname || d.mac || "LAN device")}</div>
              </div>`).join("")}
          </div>
        </details>`;
    };

    return `
      <div class="tree-wrap">
        ${mainTreeHtml}
        <div class="tree-buckets">
          ${renderBucket("Smart Home & IoT Devices", "💡", bucketIot.filter((d) => !visited.has(d.ip)), "iot")}
          ${renderBucket("PCs, Phones & Mobile Clients", "📱", bucketClients.filter((d) => !visited.has(d.ip)), "phone")}
        </div>
      </div>`;
  }

  _renderDevicesTable() {
    const list = this._filteredDevices();
    const cats = ["all", ...Object.keys(CATEGORY_META)];
    const groups = this._groups();
    return `
      <div class="toolbar">
        <input class="search-input" type="search" placeholder="Search IP, name, hostname, MAC, group, role..." value="${esc(this._search)}" id="searchInput" />
        ${groups.length ? `
          <select class="group-select" id="groupFilterSelect">
            <option value="all" ${this._groupFilter === "all" ? "selected" : ""}>All Groups</option>
            ${groups.map((g) => `<option value="${esc(g.id)}" ${this._groupFilter === g.id ? "selected" : ""}>🏷️ ${esc(g.name)}</option>`).join("")}
          </select>` : ""}
        <div class="pill-group">
          ${["all", "online", "offline"].map((s) => `<button class="filter-pill ${this._statusFilter === s ? "active" : ""}" data-status="${s}">${s[0].toUpperCase() + s.slice(1)}</button>`).join("")}
        </div>
      </div>
      <div class="toolbar cat-bar">
        <div class="pill-group">
          ${cats.map((c) => `<button class="filter-pill ${this._catFilter === c ? "active" : ""}" data-cat="${c}">${c === "all" ? "All" : `${CATEGORY_META[c].icon} ${esc(CATEGORY_META[c].label)}`}</button>`).join("")}
        </div>
      </div>
      <div class="table-card">
        <table class="dev-table">
          <thead>
            <tr><th>Status</th><th>IP</th><th>Name &amp; Group</th><th>Category</th><th>Role / Link</th><th>Mode</th><th>MAC</th><th>Latency</th><th>Actions</th></tr>
          </thead>
          <tbody>
            ${
              list.length
                ? list.map((d) => {
                    const meta = CATEGORY_META[d.category] || CATEGORY_META.client;
                    const grp = this._groupById(d.group_id);
                    const url = d.web_url || (["network", "bridge", "server", "nas", "printer", "nvr", "camera"].includes(d.category) ? `http://${d.ip}` : "");
                    return `
                <tr class="${d.online ? "" : "row-offline"}">
                  <td><span class="status-badge ${d.online ? "online" : "offline"}"><span class="status-dot ${d.online ? "online" : "offline"}"></span>${d.online ? "Online" : "Offline"}</span></td>
                  <td><span class="ip-chip">${esc(d.ip)}</span></td>
                  <td>
                    <div class="td-name">${esc(d.name)} ${grp ? `<span class="grp-pill" style="--gc:${esc(grp.color)}">${esc(grp.name)}</span>` : ""}</div>
                    ${d.hostname && d.hostname !== d.name ? `<div class="td-sub">${esc(d.hostname)}</div>` : ""}
                  </td>
                  <td><span class="cat-pill" style="background:${meta.soft};color:${meta.color}">${meta.icon} ${esc(meta.label)}</span></td>
                  <td><div>${esc(d.role || "—")}</div>${d.parent_ip ? `<div class="td-sub">via ${esc(d.parent_ip)}</div>` : ""}</td>
                  <td><span class="mode-pill mode-${esc(d.ip_mode || "dhcp")}">${esc(d.ip_mode || "dhcp")}</span></td>
                  <td class="mono">${esc(d.mac || "—")}</td>
                  <td>${d.latency_ms != null ? `${d.latency_ms} ms` : "—"}</td>
                  <td class="td-actions">
                    ${url ? `<a class="btn-link" href="${esc(url)}" target="_blank" rel="noopener">Open ↗</a>` : ""}
                    <button class="btn-sm" data-edit-ip="${esc(d.ip)}">Edit</button>
                  </td>
                </tr>`;
                  }).join("")
                : `<tr><td colspan="9" class="empty-td">No matching devices.</td></tr>`
            }
          </tbody>
        </table>
      </div>`;
  }

  _renderIpMapView() {
    const subnet = this._state?.subnet || "192.168.100.0/24";
    const prefix = subnet.split("/")[0].split(".").slice(0, 3).join(".");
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
      const ip = `${prefix}.${i}`;
      const zColor = zone?.color || "#94a3b8";
      const title = dev ? `${ip} — ${dev.name} (${dev.online ? "Online" : "Offline"})` : `${ip} — Free (${zone?.name || "Unassigned"}) · Click to assign`;
      cells.push(`
        <button class="ip-cell ${dev ? (dev.online ? "used-online" : "used-offline") : "free"}" style="--z:${zColor}" title="${esc(title)}" data-cell-ip="${esc(ip)}">
          <span class="cell-num">.${i}</span>
          ${dev ? `<span class="cell-label">${esc(dev.name)}</span>` : `<span class="cell-free">free</span>`}
        </button>`);
    }
    return `
      <div class="zone-legend">
        ${zones.map((z) => `<div class="legend-item"><span class="legend-swatch" style="background:${esc(z.color)}"></span><strong>${esc(z.name)}</strong><span class="legend-range">.${z.start}–.${z.end}</span></div>`).join("")}
      </div>
      <div class="ip-grid">${cells.join("")}</div>`;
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
          const isNvr = c.category === "nvr";
          const url = c.web_url || `http://${c.ip}`;
          const canSnap = c.channel && this._state?.nvr_ok;
          const snapUrl = canSnap ? this._snapUrls[c.channel] : "";
          return `
          <div class="cam-card ${isNvr ? "cam-nvr" : ""} ${c.online ? "is-online" : "is-offline"}">
            <div class="cam-head">
              <div class="cam-title-wrap">
                <span class="status-dot ${c.online ? "online" : "offline"}"></span>
                <span class="cam-title">${esc(c.name)}</span>
                ${c.channel ? `<span class="ch-pill">Ch ${esc(c.channel)}</span>` : isNvr ? `<span class="ch-pill nvr">NVR</span>` : ""}
              </div>
              <span class="lat-pill ${c.online ? "ok" : "down"}">${c.latency_ms != null ? `${c.latency_ms} ms` : c.online ? "Online" : "Offline"}</span>
            </div>
            ${snapUrl ? `<img class="cam-snap" src="${snapUrl}" alt="${esc(c.name)}" data-lightbox="${snapUrl}" title="Click to enlarge" />` : ""}
            <div class="cam-body">
              <div class="cam-row"><span>IP Address</span><span class="ip-chip">${esc(c.ip)}</span></div>
              <div class="cam-row"><span>Role / Model</span><span title="${esc(c.role || "")}">${esc(c.role || "—")}</span></div>
              <div class="cam-row"><span>Hostname</span><span>${esc(c.hostname || c.name)}</span></div>
              <div class="cam-row"><span>MAC</span><span class="mono">${esc(c.mac || "—")}</span></div>
              ${c.parent_ip ? `<div class="cam-row"><span>Uplink Bridge</span><span class="ip-chip">${esc(c.parent_ip)}</span></div>` : ""}
              <div class="cam-row"><span>IP Mode</span><span class="mode-pill mode-${esc(c.ip_mode || "static")}">${esc(c.ip_mode || "static")}</span></div>
            </div>
            <div class="cam-foot">
              <div class="cam-foot-left">
                <a class="btn-primary-sm" href="${esc(url)}" target="_blank" rel="noopener">Open UI ↗</a>
                ${canSnap ? `<button class="btn-sm" data-snap-ch="${esc(c.channel)}" ${this._snapBusy[c.channel] ? "disabled" : ""}>${this._snapBusy[c.channel] ? "..." : snapUrl ? "↻ Refresh" : "📷 Snapshot"}</button>` : ""}
              </div>
              <button class="btn-sm" data-edit-ip="${esc(c.ip)}">Edit</button>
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
      <div class="modal-backdrop" id="editBackdrop">
        <div class="modal">
          <div class="modal-head">
            <h3>${d._isNew ? "Add Device" : `Edit ${esc(d.ip)}`}</h3>
            <button class="btn-icon" id="closeEdit">✕</button>
          </div>
          <form id="editForm" class="modal-form">
            <div class="form-grid">
              <label>IP Address *<input name="ip" required value="${esc(d.ip)}" placeholder="192.168.100.x" /></label>
              <label>Display Name *<input name="name" required value="${esc(d.name)}" placeholder="e.g. cisco-ap1" /></label>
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
                  ${parentChoices.map((p) => `<option value="${esc(p.ip)}" ${d.parent_ip === p.ip ? "selected" : ""}>${esc(p.ip)} — ${esc(p.name)}</option>`).join("")}
                </select>
              </label>
              <label>NVR Channel #<input name="channel" type="number" min="1" max="64" value="${esc(d.channel ?? "")}" placeholder="Optional" /></label>
              <label>Web UI URL<input name="web_url" value="${esc(d.web_url)}" placeholder="http://192.168.100.x" /></label>
            </div>
            <label>Role / Model<input name="role" value="${esc(d.role)}" placeholder="e.g. Hikvision CAM130 · Link25 AP" /></label>
            <label>Notes<input name="notes" value="${esc(d.notes)}" placeholder="Physical location or notes" /></label>
            <label class="chk-row"><input type="checkbox" name="pinned" ${d.pinned ? "checked" : ""} /> Create Home Assistant connectivity binary_sensor for this device</label>
            <div class="modal-actions">
              ${d._managed ? `<button type="button" class="btn-danger" id="deleteBtn">Delete Entry</button>` : `<span></span>`}
              <div class="modal-actions-right">
                <button type="button" class="btn-ghost" id="cancelEdit">Cancel</button>
                <button type="submit" class="btn-primary">Save Device</button>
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
      <div class="modal-backdrop" id="groupsBackdrop">
        <div class="modal">
          <div class="modal-head">
            <h3>🏷️ Custom Groups &amp; Locations</h3>
            <button class="btn-icon" id="closeGroups">✕</button>
          </div>
          <div class="modal-form">
            <p class="help-text">Create locations or functional groups (e.g. Casa, Sura, Hangar, Curte, Rack) to organize your Topology Map and device table. Zero extra CPU or network usage.</p>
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
              <input name="gname" required placeholder="New group name (e.g. Sura, Hangar)" />
              <input name="gcolor" type="color" value="#0284c7" title="Group color" />
              <button type="submit" class="btn-primary">+ Add Group</button>
            </form>
            <div class="modal-actions">
              <span></span>
              <button type="button" class="btn-ghost" id="doneGroups">Done</button>
            </div>
          </div>
        </div>
      </div>`;
  }

  _renderImportModal() {
    if (!this._showImport) return "";
    return `
      <div class="modal-backdrop" id="importBackdrop">
        <div class="modal">
          <div class="modal-head">
            <h3>Import / Export Network Topology</h3>
            <button class="btn-icon" id="closeImport">✕</button>
          </div>
          <div class="modal-form">
            <p class="help-text">Import a JSON topology file (devices, parent links, custom groups, and IP zones) or export your current map as a backup.</p>
            <div class="import-row">
              <input type="file" id="importFile" accept=".json,application/json" />
              <button type="button" class="btn-ghost" id="exportBtn">⬇ Export Current JSON</button>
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

  _renderLightbox() {
    if (!this._lightboxUrl) return "";
    return `
      <div class="modal-backdrop" id="lightboxBackdrop">
        <img class="lightbox-img" src="${this._lightboxUrl}" alt="Camera Snapshot" />
      </div>`;
  }

  _render() {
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
    const freeCount = Math.max(0, 254 - total);
    const dhcp = this._state?.dhcp_pool;
    const lastScan = this._state?.last_scan ? new Date(this._state.last_scan).toLocaleTimeString() : "—";

    let bodyHtml = "";
    if (this._loading && !this._state) bodyHtml = `<div class="empty-card">Loading live network map...</div>`;
    else if (this._tab === "topology") bodyHtml = this._renderTopologyView();
    else if (this._tab === "tree") bodyHtml = this._renderTreeView();
    else if (this._tab === "devices") bodyHtml = this._renderDevicesTable();
    else if (this._tab === "ipmap") bodyHtml = this._renderIpMapView();
    else if (this._tab === "cameras") bodyHtml = this._renderCamerasView();

    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; height: 100%; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif; }
        .app {
          --bg: #f4f7fb; --surface: #ffffff; --surface-2: #f8fafc; --border: #e2e8f0; --border-strong: #cbd5e1;
          --text: #0f172a; --text-muted: #64748b; --accent: #0284c7; --accent-hover: #0369a1;
          --accent-soft: rgba(2,132,199,0.10); --ok: #10b981; --ok-soft: rgba(16,185,129,0.12);
          --down: #ef4444; --down-soft: rgba(239,68,68,0.12);
          --shadow: 0 1px 3px rgba(15,23,42,0.06), 0 1px 2px rgba(15,23,42,0.04); --radius: 12px;
          min-height: 100%; background: var(--bg); color: var(--text); box-sizing: border-box;
        }
        .app[data-theme="dark"] {
          --bg: #0f172a; --surface: #1e293b; --surface-2: #162032; --border: #334155; --border-strong: #475569;
          --text: #f1f5f9; --text-muted: #94a3b8; --accent: #38bdf8; --accent-hover: #0ea5e9;
          --accent-soft: rgba(56,189,248,0.14); --shadow: 0 2px 6px rgba(0,0,0,0.35);
        }
        * { box-sizing: border-box; }

        .topbar {
          position: sticky; top: 0; z-index: 20; display: flex; flex-wrap: wrap; align-items: center;
          justify-content: space-between; gap: 10px; padding: 11px 16px; background: var(--surface); border-bottom: 1px solid var(--border);
        }
        .brand { display: flex; align-items: center; gap: 10px; }
        .menu-btn { display: none; background: transparent; border: 1px solid var(--border); color: var(--text); border-radius: 8px; padding: 6px 10px; font-size: 16px; cursor: pointer; }
        .brand-logo { width: 34px; height: 34px; border-radius: 9px; background: linear-gradient(135deg, #0284c7, #10b981); display: grid; place-items: center; color: #fff; font-size: 17px; font-weight: 700; }
        .brand h1 { margin: 0; font-size: 17px; font-weight: 700; letter-spacing: -0.01em; }
        .brand-sub { font-size: 11.5px; color: var(--text-muted); display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 2px; }
        .badge-soft { padding: 2px 7px; border-radius: 999px; background: var(--surface-2); border: 1px solid var(--border); font-size: 11px; color: var(--text-muted); }
        .badge-soft.ok { background: var(--ok-soft); border-color: transparent; color: var(--ok); font-weight: 600; }

        .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
        .btn-primary, .btn-ghost, .btn-sm, .btn-danger, .btn-primary-sm, .btn-icon { font: inherit; cursor: pointer; border-radius: 8px; transition: all .15s ease; }
        .btn-primary { background: var(--accent); color: #fff; border: none; padding: 7px 12px; font-size: 12.5px; font-weight: 600; }
        .btn-primary:hover { background: var(--accent-hover); }
        .btn-primary:disabled { opacity: .6; cursor: wait; }
        .btn-ghost { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); padding: 6px 10px; font-size: 12.5px; font-weight: 500; }
        .btn-ghost:hover { border-color: var(--accent); color: var(--accent); }
        .btn-sm { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); padding: 5px 9px; font-size: 12px; font-weight: 600; }
        .btn-sm:hover, .btn-sm.btn-active { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
        .btn-sm:disabled { opacity: .6; cursor: wait; }
        .btn-primary-sm { display: inline-flex; align-items: center; text-decoration: none; background: var(--accent); color: #fff; border: none; padding: 5px 10px; font-size: 12px; font-weight: 600; }
        .btn-danger { background: var(--down-soft); color: var(--down); border: 1px solid transparent; padding: 7px 12px; font-size: 12.5px; font-weight: 600; }
        .btn-danger:hover { border-color: var(--down); }
        .btn-icon { background: transparent; border: 1px solid transparent; color: var(--text-muted); padding: 4px 7px; font-size: 14px; }
        .btn-icon:hover { background: var(--surface-2); color: var(--text); border-color: var(--border); }
        .btn-link { display: inline-flex; align-items: center; text-decoration: none; padding: 4px 9px; border-radius: 7px; font-size: 12px; font-weight: 600; color: var(--accent); background: var(--accent-soft); }

        .theme-switch { display: inline-flex; background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; padding: 2px; gap: 2px; }
        .theme-btn { border: none; background: transparent; color: var(--text-muted); font-size: 11.5px; font-weight: 600; padding: 4px 8px; border-radius: 7px; cursor: pointer; }
        .theme-btn.active { background: var(--surface); color: var(--text); box-shadow: var(--shadow); }

        .container { max-width: 1520px; margin: 0 auto; padding: 14px 18px 36px; }
        .error-banner { background: var(--down-soft); color: var(--down); border: 1px solid var(--down); padding: 9px 13px; border-radius: 10px; margin-bottom: 12px; font-size: 13px; }

        .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; margin-bottom: 14px; }
        .kpi-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px 14px; box-shadow: var(--shadow); }
        .kpi-label { font-size: 11px; color: var(--text-muted); font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em; }
        .kpi-val { font-size: 22px; font-weight: 800; margin-top: 3px; display: flex; align-items: baseline; gap: 6px; }
        .kpi-sub { font-size: 11.5px; font-weight: 500; color: var(--text-muted); }

        .tabs { display: flex; gap: 6px; border-bottom: 1px solid var(--border); margin-bottom: 14px; overflow-x: auto; }
        .tab-btn { border: none; background: transparent; color: var(--text-muted); font: inherit; font-size: 13.5px; font-weight: 600; padding: 9px 14px; cursor: pointer; border-bottom: 2px solid transparent; white-space: nowrap; }
        .tab-btn:hover { color: var(--text); }
        .tab-btn.active { color: var(--accent); border-bottom-color: var(--accent); }

        /* Graphical SVG Topology */
        .topo-shell { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); overflow: hidden; }
        .topo-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 12px; border-bottom: 1px solid var(--border); background: var(--surface-2); }
        .topo-controls { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
        .seg-group { display: inline-flex; gap: 3px; padding-right: 6px; border-right: 1px solid var(--border); }
        .topo-hint { font-size: 11.5px; color: var(--text-muted); }
        .topo-viewport { position: relative; width: 100%; height: 67vh; min-height: 490px; overflow: hidden; cursor: grab; user-select: none; }
        .topo-viewport.dragging { cursor: grabbing; }
        .svg-node { cursor: pointer; }
        .svg-node:hover rect:first-child { stroke: var(--accent); stroke-width: 2.2; }

        .topo-inspector {
          position: absolute; top: 12px; right: 12px; width: 300px; max-width: calc(100% - 24px); max-height: calc(100% - 24px);
          overflow-y: auto; background: var(--surface); border: 1px solid var(--border-strong); border-radius: 12px;
          padding: 13px; box-shadow: 0 12px 30px rgba(15,23,42,0.2); z-index: 10;
        }
        .insp-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 9px; }
        .insp-title { display: flex; align-items: center; gap: 6px; font-size: 14px; flex-wrap: wrap; }
        .insp-rows { display: flex; flex-direction: column; gap: 5px; font-size: 12px; margin-bottom: 9px; }
        .insp-rows > div { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
        .insp-rows > div > span:first-child { color: var(--text-muted); flex-shrink: 0; }
        .port-row { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 8px; }
        .port-chip { font-family: ui-monospace, monospace; font-size: 10.5px; padding: 1px 6px; border-radius: 5px; background: var(--surface-2); border: 1px solid var(--border); color: var(--text-muted); }
        .spark-wrap { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 6px 8px; margin-bottom: 8px; }
        .spark-lbl { font-size: 10.5px; color: var(--text-muted); margin-bottom: 3px; font-weight: 600; }
        .ping-box { font-size: 11.5px; background: var(--accent-soft); color: var(--text); padding: 6px 8px; border-radius: 7px; margin-bottom: 8px; }
        .insp-snap { width: 100%; border-radius: 8px; border: 1px solid var(--border); margin-bottom: 8px; cursor: zoom-in; display: block; }
        .insp-actions { display: flex; gap: 6px; flex-wrap: wrap; padding-top: 8px; border-top: 1px solid var(--border); }

        /* Tree, Pills, Table, IP Map, Cameras */
        .tree-wrap { display: flex; flex-direction: column; gap: 10px; }
        .tree-children { margin-left: 24px; padding-left: 16px; border-left: 2px solid var(--border-strong); display: flex; flex-direction: column; gap: 7px; margin-top: 7px; }
        .tree-card { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 13px; box-shadow: var(--shadow); cursor: pointer; }
        .tree-card:hover { border-color: var(--accent); }
        .tree-card.is-offline { opacity: 0.78; }
        .tree-card-left { display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1; }
        .tree-card-right { display: flex; align-items: center; gap: 7px; }
        .tree-meta { min-width: 0; }
        .tree-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
        .dev-name { font-weight: 700; font-size: 13.5px; }
        .tree-sub { font-size: 11.5px; color: var(--text-muted); margin-top: 2px; word-break: break-word; }

        .cat-icon { width: 29px; height: 29px; border-radius: 8px; display: grid; place-items: center; font-size: 15px; flex-shrink: 0; }
        .status-dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
        .status-dot.online { background: var(--ok); box-shadow: 0 0 0 3px var(--ok-soft); }
        .status-dot.offline { background: var(--down); box-shadow: 0 0 0 3px var(--down-soft); }
        .ip-chip { font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; font-weight: 600; padding: 2px 6px; border-radius: 6px; background: var(--surface-2); border: 1px solid var(--border); color: var(--text); }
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
        .bucket-count { margin-left: auto; font-size: 12px; color: var(--text-muted); font-weight: 600; }
        .bucket-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(235px, 1fr)); gap: 8px; margin-top: 10px; }
        .mini-card { background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; padding: 8px 10px; cursor: pointer; }
        .mini-card:hover { border-color: var(--accent); }
        .mini-top { display: flex; align-items: center; gap: 6px; }
        .mini-name { font-weight: 600; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
        .mini-sub { font-size: 11px; color: var(--text-muted); margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

        .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
        .cat-bar { margin-bottom: 12px; }
        .search-input, .group-select { padding: 7px 11px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font: inherit; font-size: 13px; }
        .search-input { flex: 1; min-width: 210px; }
        .pill-group { display: flex; flex-wrap: wrap; gap: 4px; }
        .filter-pill { border: 1px solid var(--border); background: var(--surface); color: var(--text-muted); padding: 5px 9px; border-radius: 8px; font-size: 11.5px; font-weight: 600; cursor: pointer; }
        .filter-pill.active { background: var(--accent); border-color: var(--accent); color: #fff; }
        .table-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); overflow-x: auto; box-shadow: var(--shadow); }
        .dev-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
        .dev-table th { text-align: left; padding: 10px 11px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.03em; color: var(--text-muted); background: var(--surface-2); border-bottom: 1px solid var(--border); }
        .dev-table td { padding: 9px 11px; border-bottom: 1px solid var(--border); vertical-align: middle; }
        .dev-table tr:last-child td { border-bottom: none; }
        .dev-table tr.row-offline { opacity: 0.72; }
        .td-name { font-weight: 600; display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
        .td-sub { font-size: 11px; color: var(--text-muted); margin-top: 2px; }
        .td-actions { display: flex; gap: 5px; align-items: center; }
        .status-badge { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; font-weight: 600; }
        .status-badge.online { color: var(--ok); }
        .status-badge.offline { color: var(--down); }
        .empty-td, .empty-card { text-align: center; padding: 34px 16px; color: var(--text-muted); background: var(--surface); border-radius: var(--radius); border: 1px solid var(--border); }

        .zone-legend { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
        .legend-item { display: inline-flex; align-items: center; gap: 6px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 5px 9px; font-size: 12px; }
        .legend-swatch { width: 11px; height: 11px; border-radius: 3px; }
        .legend-range { color: var(--text-muted); font-family: ui-monospace, monospace; font-size: 11px; }
        .ip-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(84px, 1fr)); gap: 6px; }
        .ip-cell { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 6px 7px; border-radius: 8px; border: 1px solid var(--border); border-top: 3px solid var(--z); background: var(--surface); color: var(--text); cursor: pointer; text-align: left; font: inherit; }
        .ip-cell:hover { transform: translateY(-1px); border-color: var(--accent); }
        .ip-cell.free { opacity: 0.58; background: var(--surface-2); }
        .ip-cell.used-online { box-shadow: inset 0 0 0 1px rgba(16,185,129,0.35); }
        .ip-cell.used-offline { box-shadow: inset 0 0 0 1px rgba(239,68,68,0.35); }
        .cell-num { font-family: ui-monospace, monospace; font-size: 11.5px; font-weight: 700; }
        .cell-label { font-size: 10px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; font-weight: 600; }
        .cell-free { font-size: 9.5px; color: var(--text-muted); }

        .cam-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(295px, 1fr)); gap: 12px; }
        .cam-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 13px 15px; box-shadow: var(--shadow); display: flex; flex-direction: column; gap: 10px; }
        .cam-card.cam-nvr { border-left: 4px solid #ec4899; }
        .cam-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .cam-title-wrap { display: flex; align-items: center; gap: 7px; font-weight: 700; font-size: 14.5px; }
        .cam-snap { width: 100%; aspect-ratio: 16/9; object-fit: cover; border-radius: 8px; border: 1px solid var(--border); cursor: zoom-in; }
        .cam-body { display: flex; flex-direction: column; gap: 5px; font-size: 12px; }
        .cam-row { display: flex; justify-content: space-between; gap: 10px; align-items: center; }
        .cam-row > span:first-child { color: var(--text-muted); flex-shrink: 0; }
        .cam-row > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; max-width: 68%; }
        .cam-foot { display: flex; justify-content: space-between; align-items: center; padding-top: 8px; border-top: 1px solid var(--border); }
        .cam-foot-left { display: flex; gap: 6px; align-items: center; }

        /* Modals & Lightbox */
        .modal-backdrop { position: fixed; inset: 0; z-index: 99; background: rgba(15,23,42,0.56); display: grid; place-items: center; padding: 16px; }
        .modal { width: 100%; max-width: 580px; max-height: 90vh; overflow-y: auto; background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px; box-shadow: 0 20px 50px rgba(0,0,0,0.28); }
        .modal-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
        .modal-head h3 { margin: 0; font-size: 16.5px; }
        .modal-form { display: flex; flex-direction: column; gap: 10px; }
        .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; }
        .modal-form label { display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; font-weight: 600; color: var(--text-muted); }
        .modal-form input, .modal-form select, .modal-form textarea { padding: 7px 9px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface-2); color: var(--text); font: inherit; font-size: 13px; }
        .chk-row { flex-direction: row !important; align-items: center; gap: 8px !important; color: var(--text) !important; font-weight: 500 !important; }
        .chk-row input { width: 16px; height: 16px; }
        .import-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }
        .help-text { margin: 0; font-size: 12.5px; color: var(--text-muted); }
        .modal-actions { display: flex; justify-content: space-between; align-items: center; margin-top: 8px; }
        .modal-actions-right { display: flex; gap: 8px; }
        .grp-list { display: flex; flex-direction: column; gap: 6px; }
        .grp-edit-row { display: flex; align-items: center; gap: 8px; padding: 7px 10px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; }
        .grp-edit-row .mono { margin-left: auto; }
        .grp-dot { width: 12px; height: 12px; border-radius: 50%; flex-shrink: 0; }
        .add-grp-row { display: flex; gap: 8px; align-items: center; }
        .add-grp-row input[name="gname"] { flex: 1; }
        .add-grp-row input[type="color"] { width: 42px; height: 36px; padding: 2px; cursor: pointer; }
        .lightbox-img { max-width: 94vw; max-height: 90vh; border-radius: 12px; box-shadow: 0 24px 60px rgba(0,0,0,0.5); cursor: zoom-out; }

        @media (max-width: 760px) {
          .menu-btn { display: inline-flex; }
          .form-grid { grid-template-columns: 1fr; }
          .tree-children { margin-left: 12px; padding-left: 10px; }
        }
      </style>

      <div class="app" data-theme="${theme}">
        <header class="topbar">
          <div class="brand">
            <button class="menu-btn" id="menuBtn" title="Menu">☰</button>
            <div class="brand-logo">⇄</div>
            <div>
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
            <button class="btn-primary" id="scanBtn" ${this._scanning ? "disabled" : ""}>${this._scanning ? "Scanning..." : "↻ Scan Now"}</button>
            <button class="btn-ghost" id="groupsOpenBtn">🏷️ Groups</button>
            <button class="btn-ghost" id="addBtn">+ Add</button>
            <button class="btn-ghost" id="importOpenBtn">⇅ JSON</button>
            <div class="theme-switch" role="group" aria-label="Theme">
              <button class="theme-btn ${this._themeMode === "light" ? "active" : ""}" data-theme-set="light">☀️ Light</button>
              <button class="theme-btn ${this._themeMode === "dark" ? "active" : ""}" data-theme-set="dark">🌙 Dark</button>
              <button class="theme-btn ${this._themeMode === "auto" ? "active" : ""}" data-theme-set="auto">Auto</button>
            </div>
          </div>
        </header>

        <main class="container">
          ${this._error ? `<div class="error-banner">${esc(this._error)}</div>` : ""}

          <section class="kpi-grid">
            <div class="kpi-card"><div class="kpi-label">Devices Online</div><div class="kpi-val">${online} <span class="kpi-sub">/ ${total} known</span></div></div>
            <div class="kpi-card"><div class="kpi-label">Network &amp; Bridges</div><div class="kpi-val">${netOn} <span class="kpi-sub">/ ${netDevs.length} online</span></div></div>
            <div class="kpi-card"><div class="kpi-label">IP Cameras</div><div class="kpi-val">${camOn} <span class="kpi-sub">/ ${camDevs.length} online</span></div></div>
            <div class="kpi-card"><div class="kpi-label">Servers, VMs &amp; NVR</div><div class="kpi-val">${srvOn} <span class="kpi-sub">/ ${srvDevs.length} online</span></div></div>
            <div class="kpi-card"><div class="kpi-label">Free /24 IPs</div><div class="kpi-val">${freeCount} <span class="kpi-sub">/ 254 usable</span></div></div>
          </section>

          <nav class="tabs">
            <button class="tab-btn ${this._tab === "topology" ? "active" : ""}" data-tab="topology">🕸️ Topology Map</button>
            <button class="tab-btn ${this._tab === "tree" ? "active" : ""}" data-tab="tree">🌳 List Tree</button>
            <button class="tab-btn ${this._tab === "devices" ? "active" : ""}" data-tab="devices">📋 All Devices (${total})</button>
            <button class="tab-btn ${this._tab === "ipmap" ? "active" : ""}" data-tab="ipmap">🗺️ IP Map (1–254)</button>
            <button class="tab-btn ${this._tab === "cameras" ? "active" : ""}" data-tab="cameras">📷 Cameras &amp; NVR (${camDevs.length})</button>
          </nav>

          ${bodyHtml}
        </main>

        ${this._renderEditModal()}
        ${this._renderGroupsModal()}
        ${this._renderImportModal()}
        ${this._renderLightbox()}
      </div>`;

    this._bindEvents();
    if (this._tab === "topology" && this._needsFit && this._state) {
      requestAnimationFrame(() => this._fitTopology());
    }
  }

  _bindEvents() {
    const root = this.shadowRoot;
    root.getElementById("menuBtn")?.addEventListener("click", () => this._openMenu());
    root.getElementById("scanBtn")?.addEventListener("click", () => this._scanNow());
    root.getElementById("addBtn")?.addEventListener("click", () => this._openEdit({}));
    root.getElementById("groupsOpenBtn")?.addEventListener("click", () => { this._showGroups = true; this._render(); });
    root.getElementById("importOpenBtn")?.addEventListener("click", () => { this._showImport = true; this._render(); });

    root.querySelectorAll("[data-theme-set]").forEach((b) => b.addEventListener("click", () => this._setTheme(b.getAttribute("data-theme-set"))));
    root.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => { this._tab = b.getAttribute("data-tab"); if (this._tab === "topology") this._needsFit = true; this._render(); }));
    root.querySelectorAll("[data-topo-mode]").forEach((b) => b.addEventListener("click", () => { this._topoMode = b.getAttribute("data-topo-mode"); this._needsFit = true; this._render(); }));
    root.querySelectorAll("[data-cat]").forEach((b) => b.addEventListener("click", () => { this._catFilter = b.getAttribute("data-cat"); this._render(); }));
    root.querySelectorAll("[data-status]").forEach((b) => b.addEventListener("click", () => { this._statusFilter = b.getAttribute("data-status"); this._render(); }));
    root.getElementById("groupFilterSelect")?.addEventListener("change", (e) => { this._groupFilter = e.target.value; this._render(); });

    root.getElementById("zoomInBtn")?.addEventListener("click", () => { this._zoom = Math.min(2.2, this._zoom * 1.18); this._applyTransform(); });
    root.getElementById("zoomOutBtn")?.addEventListener("click", () => { this._zoom = Math.max(0.28, this._zoom / 1.18); this._applyTransform(); });
    root.getElementById("zoomFitBtn")?.addEventListener("click", () => this._fitTopology());
    root.getElementById("layoutDirBtn")?.addEventListener("click", () => { this._layoutDir = this._layoutDir === "horizontal" ? "vertical" : "horizontal"; this._needsFit = true; this._render(); });
    root.getElementById("toggleIotBtn")?.addEventListener("click", () => { this._expandIot = !this._expandIot; this._needsFit = true; this._render(); });
    root.getElementById("toggleClientsBtn")?.addEventListener("click", () => { this._expandClients = !this._expandClients; this._needsFit = true; this._render(); });
    root.getElementById("toggleOfflineBtn")?.addEventListener("click", () => { this._hideOffline = !this._hideOffline; this._needsFit = true; this._render(); });
    root.getElementById("closeInspector")?.addEventListener("click", () => { this._selectedNode = null; this._pingResult = null; this._wolMsg = ""; this._render(); });

    const vp = root.getElementById("topoViewport");
    if (vp) {
      vp.addEventListener("wheel", (e) => { e.preventDefault(); this._zoom = Math.max(0.25, Math.min(2.4, this._zoom * (e.deltaY < 0 ? 1.1 : 0.91))); this._applyTransform(); }, { passive: false });
      vp.addEventListener("pointerdown", (e) => {
        if (e.target.closest(".svg-node") || e.target.closest(".topo-inspector")) return;
        this._dragging = true; vp.classList.add("dragging");
        this._dragStart = { x: e.clientX, y: e.clientY, panX: this._panX, panY: this._panY };
        vp.setPointerCapture(e.pointerId);
      });
      vp.addEventListener("pointermove", (e) => {
        if (!this._dragging) return;
        this._panX = this._dragStart.panX + (e.clientX - this._dragStart.x);
        this._panY = this._dragStart.panY + (e.clientY - this._dragStart.y);
        this._applyTransform();
      });
      const stopDrag = () => { this._dragging = false; vp.classList.remove("dragging"); };
      vp.addEventListener("pointerup", stopDrag);
      vp.addEventListener("pointercancel", stopDrag);
    }

    root.querySelectorAll("[data-node-ip]").forEach((el) =>
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        const ip = el.getAttribute("data-node-ip");
        this._selectedNode = this._state?.devices?.[ip] || { ip, name: ip, category: "network", online: true };
        this._pingResult = null;
        this._wolMsg = "";
        this._render();
      })
    );
    root.querySelectorAll("[data-cluster]").forEach((el) =>
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        const ct = el.getAttribute("data-cluster");
        if (ct === "iot") this._expandIot = !this._expandIot;
        if (ct === "client") this._expandClients = !this._expandClients;
        this._needsFit = true;
        this._render();
      })
    );

    root.querySelectorAll("[data-ping-ip]").forEach((b) => b.addEventListener("click", () => this._runPingTest(b.getAttribute("data-ping-ip"))));
    root.querySelectorAll("[data-wol-mac]").forEach((b) => b.addEventListener("click", () => this._sendWol(b.getAttribute("data-wol-mac"))));
    root.querySelectorAll("[data-snap-ch]").forEach((b) => b.addEventListener("click", () => this._loadSnapshot(b.getAttribute("data-snap-ch"))));
    root.querySelectorAll("[data-lightbox]").forEach((img) => img.addEventListener("click", () => { this._lightboxUrl = img.getAttribute("data-lightbox"); this._render(); }));
    root.getElementById("lightboxBackdrop")?.addEventListener("click", () => { this._lightboxUrl = ""; this._render(); });

    const search = root.getElementById("searchInput");
    if (search) {
      search.addEventListener("input", (e) => {
        this._search = e.target.value;
        const pos = e.target.selectionStart;
        this._render();
        const s2 = this.shadowRoot.getElementById("searchInput");
        if (s2) { s2.focus(); s2.setSelectionRange(pos, pos); }
      });
    }

    root.querySelectorAll("[data-stop='1']").forEach((el) => el.addEventListener("click", (e) => e.stopPropagation()));
    root.querySelectorAll("[data-edit-ip]").forEach((el) =>
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        const ip = el.getAttribute("data-edit-ip");
        this._openEdit(this._state?.devices?.[ip] || { ip });
      })
    );
    root.querySelectorAll("[data-cell-ip]").forEach((el) =>
      el.addEventListener("click", () => {
        const ip = el.getAttribute("data-cell-ip");
        const dev = this._state?.devices?.[ip];
        const z = this._getZoneForOctet(Number(ip.split(".")[3]));
        this._openEdit(dev || { ip, category: z && CATEGORY_META[z.id] ? z.id : "client", ip_mode: "static" });
      })
    );

    // Edit modal
    root.getElementById("closeEdit")?.addEventListener("click", () => { this._editDevice = null; this._render(); });
    root.getElementById("cancelEdit")?.addEventListener("click", () => { this._editDevice = null; this._render(); });
    root.getElementById("deleteBtn")?.addEventListener("click", () => this._deleteEditDevice());
    root.getElementById("editForm")?.addEventListener("submit", (e) => { e.preventDefault(); this._saveEditForm(e.target); });

    // Groups modal
    root.getElementById("closeGroups")?.addEventListener("click", () => { this._showGroups = false; this._render(); });
    root.getElementById("doneGroups")?.addEventListener("click", () => { this._showGroups = false; this._render(); });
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

    // Import modal
    root.getElementById("closeImport")?.addEventListener("click", () => { this._showImport = false; this._render(); });
    root.getElementById("cancelImport")?.addEventListener("click", () => { this._showImport = false; this._render(); });
    root.getElementById("exportBtn")?.addEventListener("click", () => this._exportJson());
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
