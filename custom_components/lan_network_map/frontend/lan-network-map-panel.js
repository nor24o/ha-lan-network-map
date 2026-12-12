/* LAN Network Map v1.1.0 — Home Assistant Sidebar Panel
 * Interactive Graphical SVG Topology + Device Tree + 1-254 IP Map + Cameras/NVR
 * Dual Light/Dark/Auto Theme (Light by default)
 */

const CATEGORY_META = {
  network: { label: "Network", color: "#0284c7", soft: "rgba(2,132,199,0.12)", icon: "📡" },
  server:  { label: "Servers", color: "#7c3aed", soft: "rgba(124,58,237,0.12)", icon: "🖥️" },
  vm:      { label: "VMs/LXC", color: "#6366f1", soft: "rgba(99,102,241,0.12)", icon: "📦" },
  printer: { label: "Printers", color: "#0d9488", soft: "rgba(13,148,136,0.12)", icon: "🖨️" },
  nvr:     { label: "NVR",     color: "#db2777", soft: "rgba(219,39,119,0.12)", icon: "📼" },
  camera:  { label: "Cameras", color: "#059669", soft: "rgba(5,150,105,0.12)", icon: "📷" },
  iot:     { label: "IoT",     color: "#d97706", soft: "rgba(217,119,6,0.12)", icon: "💡" },
  media:   { label: "Media/TV", color: "#e11d48", soft: "rgba(225,29,72,0.12)", icon: "📺" },
  client:  { label: "Clients", color: "#475569", soft: "rgba(71,85,105,0.12)", icon: "📱" },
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
    this._statusFilter = "all";
    this._themeMode = localStorage.getItem("lan_network_map_theme") || "light"; // light | dark | auto
    this._editDevice = null;
    this._selectedNode = null;
    this._showImport = false;
    this._pollTimer = null;
    this._rendered = false;

    // Graphical Topology state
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
    if (this._hass && !this._state) {
      this._fetchState();
    }
  }

  disconnectedCallback() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  _startPolling() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    this._pollTimer = setInterval(() => {
      if (this._hass && !this._editDevice && !this._showImport) {
        this._fetchState(true);
      }
    }, 30000);
  }

  _effectiveTheme() {
    if (this._themeMode === "auto") {
      return this._hass?.themes?.darkMode ? "dark" : "light";
    }
    return this._themeMode;
  }

  _applyThemeAttr() {
    const root = this.shadowRoot?.querySelector(".app");
    if (root) root.setAttribute("data-theme", this._effectiveTheme());
  }

  async _ws(type, payload = {}) {
    if (window.__LAN_MAP_MOCK_WS__) {
      return window.__LAN_MAP_MOCK_WS__(type, payload);
    }
    return this._hass.callWS({ type: `lan_network_map/${type}`, ...payload });
  }

  async _fetchState(silent = false) {
    if (!silent) {
      this._loading = true;
      this._render();
    }
    try {
      this._state = await this._ws("get_state");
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

  _allDevices() {
    const map = this._state?.devices || {};
    return Object.values(map).sort((a, b) => IP_ORDER(a.ip, b.ip));
  }

  _filteredDevices() {
    const q = this._search.trim().toLowerCase();
    return this._allDevices().filter((d) => {
      if (this._catFilter !== "all" && d.category !== this._catFilter) return false;
      if (this._statusFilter === "online" && !d.online) return false;
      if (this._statusFilter === "offline" && d.online) return false;
      if (q) {
        const hay = `${d.ip} ${d.name} ${d.hostname} ${d.mac} ${d.role} ${d.notes} ${d.category}`.toLowerCase();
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

  /* ===================== GRAPHICAL SVG TOPOLOGY ENGINE ===================== */

  _buildTopologyTree() {
    let devices = this._allDevices();
    if (this._hideOffline) {
      devices = devices.filter((d) => d.online || d.ip === (this._state?.gateway || "192.168.100.1"));
    }
    if (!devices.length) return null;
    const gwIp = this._state?.gateway || "192.168.100.1";
    const byIp = new Map(devices.map((d) => [d.ip, d]));

    let rootDev = byIp.get(gwIp);
    if (!rootDev) {
      rootDev = {
        ip: gwIp,
        name: "Main Gateway",
        category: "network",
        role: "Router / Gateway",
        online: true,
        latency_ms: null,
        _synthetic: true,
      };
    }

    const childMap = new Map();
    const unparentedIot = [];
    const unparentedClients = [];

    for (const d of devices) {
      if (d.ip === rootDev.ip) continue;
      const pIp = d.parent_ip && byIp.has(d.parent_ip) && d.parent_ip !== d.ip ? d.parent_ip : "";
      if (pIp) {
        if (!childMap.has(pIp)) childMap.set(pIp, []);
        childMap.get(pIp).push(d);
      } else if (d.category === "iot") {
        unparentedIot.push(d);
      } else if (d.category === "client") {
        unparentedClients.push(d);
      } else {
        if (!childMap.has(rootDev.ip)) childMap.set(rootDev.ip, []);
        childMap.get(rootDev.ip).push(d);
      }
    }

    const catOrder = { network: 0, server: 1, vm: 2, printer: 3, nvr: 4, camera: 5, media: 6, iot: 7, client: 8 };
    const sortDevs = (arr) =>
      arr.sort((a, b) => (catOrder[a.category] ?? 9) - (catOrder[b.category] ?? 9) || IP_ORDER(a.ip, b.ip));

    const visited = new Set();
    const makeNode = (dev) => {
      if (visited.has(dev.ip)) return null;
      visited.add(dev.ip);
      const kids = sortDevs([...(childMap.get(dev.ip) || [])])
        .map((k) => makeNode(k))
        .filter(Boolean);
      return { id: dev.ip, dev, children: kids, isCluster: false };
    };

    const rootNode = makeNode(rootDev);

    // Attach IoT cluster or individual IoT nodes
    if (unparentedIot.length) {
      const iotOnline = unparentedIot.filter((d) => d.online).length;
      const cluster = {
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
      };
      rootNode.children.push(cluster);
    }

    // Attach Clients cluster or individual client nodes
    if (unparentedClients.length) {
      const clOnline = unparentedClients.filter((d) => d.online).length;
      const cluster = {
        id: "__cluster_clients__",
        isCluster: true,
        clusterType: "client",
        dev: {
          ip: `${clOnline}/${unparentedClients.length} online`,
          name: `PCs & Mobile (${unparentedClients.length})`,
          category: "client",
          role: this._expandClients ? "Click to collapse" : "Click to expand nodes",
          online: clOnline > 0,
        },
        children: this._expandClients ? sortDevs(unparentedClients).map((d) => ({ id: d.ip, dev: d, children: [], isCluster: false })) : [],
      };
      rootNode.children.push(cluster);
    }

    return rootNode;
  }

  _layoutTree(root) {
    const isH = this._layoutDir === "horizontal";
    const NODE_W = 216;
    const NODE_H = 66;
    const GAP_X = isH ? 88 : 26;
    const GAP_Y = isH ? 18 : 74;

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
      if (isH) {
        node.x = 36 + depth * (NODE_W + GAP_X);
        node.y = 36 + centerPos;
      } else {
        node.x = 36 + centerPos;
        node.y = 36 + depth * (NODE_H + GAP_Y);
      }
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

    const maxX = Math.max(...nodes.map((n) => n.x + n.w)) + 48;
    const maxY = Math.max(...nodes.map((n) => n.y + n.h)) + 48;
    return { nodes, edges, width: maxX, height: maxY };
  }

  _renderTopologyView() {
    const root = this._buildTopologyTree();
    if (!root) {
      return `<div class="empty-card">No devices yet. Click <strong>Scan Now</strong> or <strong>Import / Export</strong> to load your network topology.</div>`;
    }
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
        const isWireless = /link|bridge|wifi|repeater|deco|ap/i.test(`${to.dev.role || ""} ${to.dev.name || ""}`) && from.id !== to.id && to.dev.category === "network";
        const stroke = to.dev.online ? meta.color : "#ef4444";
        const dash = !to.dev.online ? "5 5" : isWireless ? "7 4" : "";
        let d;
        if (isH) {
          const x1 = from.x + from.w;
          const y1 = from.y + from.h / 2;
          const x2 = to.x;
          const y2 = to.y + to.h / 2;
          const mx = (x1 + x2) / 2;
          d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
        } else {
          const x1 = from.x + from.w / 2;
          const y1 = from.y + from.h;
          const x2 = to.x + to.w / 2;
          const y2 = to.y;
          const my = (y1 + y2) / 2;
          d = `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
        }
        return `
          <path d="${d}" fill="none" stroke="${edgeBg}" stroke-width="3.2" opacity="0.45" />
          <path d="${d}" fill="none" stroke="${stroke}" stroke-width="2" ${dash ? `stroke-dasharray="${dash}"` : ""} opacity="${to.dev.online ? "0.85" : "0.7"}" />
        `;
      })
      .join("");

    const nodesSvg = nodes
      .map((n) => {
        const d = n.dev;
        const meta = CATEGORY_META[d.category] || CATEGORY_META.client;
        const selected = this._selectedNode && this._selectedNode.ip === d.ip;
        const borderCol = selected ? meta.color : d.online ? nodeStroke : "#fca5a5";
        const lat = d.latency_ms != null ? `${d.latency_ms}ms` : d.online ? "UP" : "OFF";
        const latColor = d.online ? "#059669" : "#dc2626";
        const latBg = d.online ? "rgba(16,185,129,0.14)" : "rgba(239,68,68,0.14)";
        const subText = trunc(d.role || d.hostname || d.category, d.channel ? 18 : 26);
        const dataAttr = n.isCluster
          ? `data-cluster="${esc(n.clusterType)}"`
          : `data-node-ip="${esc(d.ip)}"`;

        return `
          <g class="svg-node ${n.isCluster ? "is-cluster" : ""}" transform="translate(${n.x},${n.y})" ${dataAttr}>
            <rect x="0" y="0" width="${n.w}" height="${n.h}" rx="12" ry="12"
              fill="${nodeFill}" stroke="${borderCol}" stroke-width="${selected ? 2.4 : 1.3}"
              ${n.isCluster ? 'stroke-dasharray="5 3"' : ""} />
            <rect x="0" y="0" width="5" height="${n.h}" rx="3" fill="${meta.color}" />
            <rect x="13" y="13" width="32" height="32" rx="9" fill="${meta.soft}" />
            <text x="29" y="34" text-anchor="middle" font-size="16">${meta.icon}</text>

            <circle cx="${n.w - 13}" cy="13" r="4.5" fill="${d.online ? "#10b981" : "#ef4444"}" />
            <text x="53" y="24" font-size="12.5" font-weight="700" fill="${textMain}">${esc(trunc(d.name, 17))}</text>

            <rect x="53" y="30" width="102" height="16" rx="4" fill="${chipBg}" />
            <text x="58" y="41.5" font-size="10.5" font-weight="600" font-family="ui-monospace,Consolas,monospace" fill="${textMain}">${esc(trunc(d.ip, 15))}</text>

            ${
              !n.isCluster
                ? `<rect x="${n.w - 54}" y="30" width="44" height="16" rx="8" fill="${latBg}" />
                   <text x="${n.w - 32}" y="41.5" text-anchor="middle" font-size="9.5" font-weight="700" fill="${latColor}">${esc(lat)}</text>`
                : ""
            }
            <text x="53" y="57" font-size="10" fill="${textSub}">${esc(subText)}</text>
            ${
              d.channel
                ? `<rect x="${n.w - 42}" y="48" width="32" height="13" rx="6" fill="${meta.soft}" />
                   <text x="${n.w - 26}" y="57.5" text-anchor="middle" font-size="9" font-weight="700" fill="${meta.color}">Ch ${esc(d.channel)}</text>`
                : ""
            }
          </g>
        `;
      })
      .join("");

    // Inspector side card for selected node
    let inspectorHtml = "";
    if (this._selectedNode) {
      const s = this._selectedNode;
      const meta = CATEGORY_META[s.category] || CATEGORY_META.client;
      const url = s.web_url || (["network", "server", "nvr", "camera"].includes(s.category) ? `http://${s.ip}` : "");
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
            <div><span>IP</span><span class="ip-chip">${esc(s.ip)}</span></div>
            <div><span>Status</span><strong style="color:${s.online ? "var(--ok)" : "var(--down)"}">${s.online ? "Online" : "Offline"}${s.latency_ms != null ? ` (${s.latency_ms} ms)` : ""}</strong></div>
            ${s.hostname ? `<div><span>Hostname</span><span>${esc(s.hostname)}</span></div>` : ""}
            ${s.role ? `<div><span>Role</span><span>${esc(s.role)}</span></div>` : ""}
            ${s.mac ? `<div><span>MAC</span><span class="mono">${esc(s.mac)}</span></div>` : ""}
            ${s.parent_ip ? `<div><span>Parent</span><span class="ip-chip">${esc(s.parent_ip)}</span></div>` : ""}
            ${s.channel ? `<div><span>NVR Channel</span><span class="ch-pill">Ch ${esc(s.channel)}</span></div>` : ""}
          </div>
          <div class="insp-actions">
            ${url ? `<a class="btn-primary-sm" href="${esc(url)}" target="_blank" rel="noopener">Open Web UI ↗</a>` : ""}
            <button class="btn-sm" data-edit-ip="${esc(s.ip)}">✎ Edit / Change Parent</button>
          </div>
        </div>
      `;
    }

    this._lastGraphDims = { width, height };

    return `
      <div class="topo-shell">
        <div class="topo-toolbar">
          <div class="topo-controls">
            <button class="btn-sm" id="zoomInBtn" title="Zoom In">＋</button>
            <button class="btn-sm" id="zoomOutBtn" title="Zoom Out">－</button>
            <button class="btn-sm" id="zoomFitBtn" title="Fit to screen">⤢ Fit</button>
            <button class="btn-sm" id="layoutDirBtn">${isH ? "⇅ Vertical" : "⇄ Horizontal"}</button>
            <button class="btn-sm ${this._expandIot ? "btn-active" : ""}" id="toggleIotBtn">💡 ${this._expandIot ? "Collapse IoT" : "Expand IoT"}</button>
            <button class="btn-sm ${this._expandClients ? "btn-active" : ""}" id="toggleClientsBtn">📱 ${this._expandClients ? "Collapse Clients" : "Expand Clients"}</button>
            <button class="btn-sm ${this._hideOffline ? "btn-active" : ""}" id="toggleOfflineBtn">${this._hideOffline ? "👁️ Show Offline" : "● Online Only"}</button>
          </div>
          <div class="topo-hint">Drag canvas to pan · Scroll to zoom · Click any node to inspect or open Web UI</div>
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
      </div>
    `;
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
    if (world) {
      world.setAttribute("transform", `translate(${this._panX.toFixed(1)},${this._panY.toFixed(1)}) scale(${this._zoom.toFixed(3)})`);
    }
  }

  /* ===================== LIST TREE VIEW ===================== */

  _renderTreeNode(dev, childrenMap, depth = 0, visited = new Set()) {
    if (!dev || visited.has(dev.ip)) return "";
    visited.add(dev.ip);
    const meta = CATEGORY_META[dev.category] || CATEGORY_META.client;
    const kids = (childrenMap.get(dev.ip) || []).sort((a, b) => IP_ORDER(a.ip, b.ip));
    const url = dev.web_url || (["network", "server", "nvr", "camera"].includes(dev.category) ? `http://${dev.ip}` : "");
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
            <span class="lat-pill ${dev.online ? "ok" : "down"}">${esc(lat)}</span>
            ${url ? `<a class="btn-link" href="${esc(url)}" target="_blank" rel="noopener" data-stop="1">Open ↗</a>` : ""}
            <button class="btn-icon" data-edit-ip="${esc(dev.ip)}" title="Edit device">✎</button>
          </div>
        </div>
        ${kids.length ? `<div class="tree-children">${kids.map((k) => this._renderTreeNode(k, childrenMap, depth + 1, visited)).join("")}</div>` : ""}
      </div>
    `;
  }

  _renderTreeView() {
    const devices = this._allDevices();
    if (!devices.length) return `<div class="empty-card">No devices discovered yet.</div>`;
    const gwIp = this._state?.gateway || "192.168.100.1";
    const byIp = new Map(devices.map((d) => [d.ip, d]));
    const root = byIp.get(gwIp) || devices.find((d) => d.category === "network") || devices[0];

    const childrenMap = new Map();
    const unparentedByCat = { network: [], server: [], vm: [], printer: [], nvr: [], camera: [], media: [], iot: [], client: [] };
    for (const d of devices) {
      if (d.ip === root.ip) continue;
      if (d.parent_ip && byIp.has(d.parent_ip) && d.parent_ip !== d.ip) {
        if (!childrenMap.has(d.parent_ip)) childrenMap.set(d.parent_ip, []);
        childrenMap.get(d.parent_ip).push(d);
      } else {
        (unparentedByCat[d.category] || unparentedByCat.client).push(d);
      }
    }

    const visited = new Set();
    const directMap = new Map(childrenMap);
    directMap.set(root.ip, [
      ...(childrenMap.get(root.ip) || []),
      ...unparentedByCat.network,
      ...unparentedByCat.server,
      ...unparentedByCat.vm,
      ...unparentedByCat.printer,
      ...unparentedByCat.nvr,
      ...unparentedByCat.camera,
      ...unparentedByCat.media,
    ]);

    const mainTreeHtml = this._renderTreeNode(root, directMap, 0, visited);
    const remainingIot = unparentedByCat.iot.filter((d) => !visited.has(d.ip));
    const remainingClients = unparentedByCat.client.filter((d) => !visited.has(d.ip));

    const renderGroupBucket = (title, icon, items, catKey) => {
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
            ${items
              .map(
                (d) => `
              <div class="mini-card ${d.online ? "is-online" : "is-offline"}" data-edit-ip="${esc(d.ip)}">
                <div class="mini-top">
                  <span class="status-dot ${d.online ? "online" : "offline"}"></span>
                  <span class="mini-name">${esc(d.name)}</span>
                  <span class="ip-chip">${esc(d.ip)}</span>
                </div>
                <div class="mini-sub">${esc(d.role || d.hostname || d.mac || "LAN device")}</div>
              </div>`
              )
              .join("")}
          </div>
        </details>`;
    };

    return `
      <div class="tree-wrap">
        ${mainTreeHtml}
        <div class="tree-buckets">
          ${renderGroupBucket("Smart Home & IoT Devices", "💡", remainingIot, "iot")}
          ${renderGroupBucket("PCs, Laptops & Mobile Clients", "📱", remainingClients, "client")}
        </div>
      </div>`;
  }

  /* ===================== TABLE, IP MAP, CAMERAS VIEWS ===================== */

  _renderDevicesTable() {
    const list = this._filteredDevices();
    const cats = ["all", "network", "server", "vm", "printer", "nvr", "camera", "media", "iot", "client"];
    return `
      <div class="toolbar">
        <input class="search-input" type="search" placeholder="Search IP, name, hostname, MAC, role..." value="${esc(this._search)}" id="searchInput" />
        <div class="pill-group">
          ${cats.map((c) => `<button class="filter-pill ${this._catFilter === c ? "active" : ""}" data-cat="${c}">${esc(c === "all" ? "All" : CATEGORY_META[c].label)}</button>`).join("")}
        </div>
        <div class="pill-group">
          ${["all", "online", "offline"].map((s) => `<button class="filter-pill ${this._statusFilter === s ? "active" : ""}" data-status="${s}">${s[0].toUpperCase() + s.slice(1)}</button>`).join("")}
        </div>
      </div>
      <div class="table-card">
        <table class="dev-table">
          <thead>
            <tr><th>Status</th><th>IP</th><th>Name &amp; Hostname</th><th>Category</th><th>Role / Link</th><th>Mode</th><th>MAC</th><th>Latency</th><th>Actions</th></tr>
          </thead>
          <tbody>
            ${
              list.length
                ? list
                    .map((d) => {
                      const meta = CATEGORY_META[d.category] || CATEGORY_META.client;
                      const url = d.web_url || (["network", "server", "nvr", "camera"].includes(d.category) ? `http://${d.ip}` : "");
                      return `
                <tr class="${d.online ? "" : "row-offline"}">
                  <td><span class="status-badge ${d.online ? "online" : "offline"}"><span class="status-dot ${d.online ? "online" : "offline"}"></span>${d.online ? "Online" : "Offline"}</span></td>
                  <td><span class="ip-chip">${esc(d.ip)}</span></td>
                  <td><div class="td-name">${esc(d.name)}</div>${d.hostname && d.hostname !== d.name ? `<div class="td-sub">${esc(d.hostname)}</div>` : ""}</td>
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
                    })
                    .join("")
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
        ${cams
          .map((c) => {
            const isNvr = c.category === "nvr";
            const url = c.web_url || `http://${c.ip}`;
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
            <div class="cam-body">
              <div class="cam-row"><span>IP Address</span><span class="ip-chip">${esc(c.ip)}</span></div>
              <div class="cam-row"><span>Role / Model</span><span>${esc(c.role || "—")}</span></div>
              <div class="cam-row"><span>Hostname</span><span>${esc(c.hostname || c.name)}</span></div>
              <div class="cam-row"><span>MAC</span><span class="mono">${esc(c.mac || "—")}</span></div>
              ${c.parent_ip ? `<div class="cam-row"><span>Uplink Bridge</span><span class="ip-chip">${esc(c.parent_ip)}</span></div>` : ""}
              <div class="cam-row"><span>IP Mode</span><span class="mode-pill mode-${esc(c.ip_mode || "static")}">${esc(c.ip_mode || "static")}</span></div>
            </div>
            <div class="cam-foot">
              <a class="btn-primary-sm" href="${esc(url)}" target="_blank" rel="noopener">Open Web UI ↗</a>
              <button class="btn-sm" data-edit-ip="${esc(c.ip)}">Edit</button>
            </div>
          </div>`;
          })
          .join("")}
      </div>`;
  }

  _renderEditModal() {
    const d = this._editDevice;
    if (!d) return "";
    const parentChoices = this._allDevices().filter((x) => x.ip !== d.ip && ["network", "nvr", "server", "vm"].includes(x.category));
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
            </div>
            <label>Role / Model<input name="role" value="${esc(d.role)}" placeholder="e.g. Hikvision CAM130 · Link25 AP" /></label>
            <label>Web UI URL<input name="web_url" value="${esc(d.web_url)}" placeholder="http://192.168.100.x" /></label>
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
            <p class="help-text">Import a JSON topology file (devices, parent links, and IP zones) or export your current map as a backup.</p>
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

  _render() {
    this._rendered = true;
    const theme = this._effectiveTheme();
    const devices = this._allDevices();
    const total = devices.length;
    const online = devices.filter((d) => d.online).length;
    const netDevs = devices.filter((d) => d.category === "network");
    const netOn = netDevs.filter((d) => d.online).length;
    const camDevs = devices.filter((d) => d.category === "camera");
    const camOn = camDevs.filter((d) => d.online).length;
    const srvDevs = devices.filter((d) => ["server", "vm", "nvr", "printer"].includes(d.category));
    const srvOn = srvDevs.filter((d) => d.online).length;
    const freeCount = Math.max(0, 254 - total);
    const dhcp = this._state?.dhcp_pool;
    const lastScan = this._state?.last_scan ? new Date(this._state.last_scan).toLocaleTimeString() : "—";

    let bodyHtml = "";
    if (this._loading && !this._state) {
      bodyHtml = `<div class="empty-card">Loading live network map...</div>`;
    } else if (this._tab === "topology") {
      bodyHtml = this._renderTopologyView();
    } else if (this._tab === "tree") {
      bodyHtml = this._renderTreeView();
    } else if (this._tab === "devices") {
      bodyHtml = this._renderDevicesTable();
    } else if (this._tab === "ipmap") {
      bodyHtml = this._renderIpMapView();
    } else if (this._tab === "cameras") {
      bodyHtml = this._renderCamerasView();
    }

    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; height: 100%; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif; }
        .app {
          --bg: #f4f7fb;
          --surface: #ffffff;
          --surface-2: #f8fafc;
          --border: #e2e8f0;
          --border-strong: #cbd5e1;
          --text: #0f172a;
          --text-muted: #64748b;
          --accent: #0284c7;
          --accent-hover: #0369a1;
          --accent-soft: rgba(2,132,199,0.10);
          --ok: #10b981;
          --ok-soft: rgba(16,185,129,0.12);
          --down: #ef4444;
          --down-soft: rgba(239,68,68,0.12);
          --shadow: 0 1px 3px rgba(15,23,42,0.06), 0 1px 2px rgba(15,23,42,0.04);
          --radius: 12px;
          min-height: 100%;
          background: var(--bg);
          color: var(--text);
          box-sizing: border-box;
        }
        .app[data-theme="dark"] {
          --bg: #0f172a;
          --surface: #1e293b;
          --surface-2: #162032;
          --border: #334155;
          --border-strong: #475569;
          --text: #f1f5f9;
          --text-muted: #94a3b8;
          --accent: #38bdf8;
          --accent-hover: #0ea5e9;
          --accent-soft: rgba(56,189,248,0.14);
          --shadow: 0 2px 6px rgba(0,0,0,0.35);
        }
        * { box-sizing: border-box; }

        .topbar {
          position: sticky; top: 0; z-index: 20;
          display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
          padding: 12px 16px; background: var(--surface); border-bottom: 1px solid var(--border);
        }
        .brand { display: flex; align-items: center; gap: 12px; }
        .menu-btn { display: none; background: transparent; border: 1px solid var(--border); color: var(--text); border-radius: 8px; padding: 6px 10px; font-size: 16px; cursor: pointer; }
        .brand-logo { width: 36px; height: 36px; border-radius: 10px; background: linear-gradient(135deg, #0284c7, #10b981); display: grid; place-items: center; color: #fff; font-size: 18px; font-weight: 700; }
        .brand h1 { margin: 0; font-size: 18px; font-weight: 700; letter-spacing: -0.01em; }
        .brand-sub { font-size: 12px; color: var(--text-muted); display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 2px; }
        .badge-soft { padding: 2px 8px; border-radius: 999px; background: var(--surface-2); border: 1px solid var(--border); font-size: 11px; color: var(--text-muted); }
        .badge-soft.ok { background: var(--ok-soft); border-color: transparent; color: var(--ok); font-weight: 600; }

        .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
        .btn-primary, .btn-ghost, .btn-sm, .btn-danger, .btn-primary-sm, .btn-icon { font: inherit; cursor: pointer; border-radius: 8px; transition: all .15s ease; }
        .btn-primary { background: var(--accent); color: #fff; border: none; padding: 8px 14px; font-size: 13px; font-weight: 600; }
        .btn-primary:hover { background: var(--accent-hover); }
        .btn-primary:disabled { opacity: .6; cursor: wait; }
        .btn-ghost { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); padding: 7px 12px; font-size: 13px; font-weight: 500; }
        .btn-ghost:hover { border-color: var(--accent); color: var(--accent); }
        .btn-sm { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); padding: 5px 10px; font-size: 12px; font-weight: 600; }
        .btn-sm:hover, .btn-sm.btn-active { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
        .btn-primary-sm { display: inline-flex; align-items: center; text-decoration: none; background: var(--accent); color: #fff; border: none; padding: 6px 12px; font-size: 12px; font-weight: 600; }
        .btn-danger { background: var(--down-soft); color: var(--down); border: 1px solid transparent; padding: 8px 14px; font-size: 13px; font-weight: 600; }
        .btn-danger:hover { border-color: var(--down); }
        .btn-icon { background: transparent; border: 1px solid transparent; color: var(--text-muted); padding: 4px 8px; font-size: 14px; }
        .btn-icon:hover { background: var(--surface-2); color: var(--text); border-color: var(--border); }
        .btn-link { display: inline-flex; align-items: center; text-decoration: none; padding: 4px 9px; border-radius: 7px; font-size: 12px; font-weight: 600; color: var(--accent); background: var(--accent-soft); }

        .theme-switch { display: inline-flex; background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; padding: 2px; gap: 2px; }
        .theme-btn { border: none; background: transparent; color: var(--text-muted); font-size: 12px; font-weight: 600; padding: 5px 9px; border-radius: 7px; cursor: pointer; }
        .theme-btn.active { background: var(--surface); color: var(--text); box-shadow: var(--shadow); }

        .container { max-width: 1520px; margin: 0 auto; padding: 16px 20px 36px; }
        .error-banner { background: var(--down-soft); color: var(--down); border: 1px solid var(--down); padding: 10px 14px; border-radius: 10px; margin-bottom: 14px; font-size: 13px; }

        .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 12px; margin-bottom: 16px; }
        .kpi-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 13px 16px; box-shadow: var(--shadow); }
        .kpi-label { font-size: 11.5px; color: var(--text-muted); font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em; }
        .kpi-val { font-size: 23px; font-weight: 800; margin-top: 4px; display: flex; align-items: baseline; gap: 6px; }
        .kpi-sub { font-size: 12px; font-weight: 500; color: var(--text-muted); }

        .tabs { display: flex; gap: 6px; border-bottom: 1px solid var(--border); margin-bottom: 16px; overflow-x: auto; }
        .tab-btn { border: none; background: transparent; color: var(--text-muted); font: inherit; font-size: 13.5px; font-weight: 600; padding: 10px 15px; cursor: pointer; border-bottom: 2px solid transparent; white-space: nowrap; }
        .tab-btn:hover { color: var(--text); }
        .tab-btn.active { color: var(--accent); border-bottom-color: var(--accent); }

        /* Graphical SVG Topology Canvas */
        .topo-shell { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); overflow: hidden; }
        .topo-toolbar {
          display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
          padding: 10px 14px; border-bottom: 1px solid var(--border); background: var(--surface-2);
        }
        .topo-controls { display: flex; flex-wrap: wrap; gap: 6px; }
        .topo-hint { font-size: 12px; color: var(--text-muted); }
        .topo-viewport {
          position: relative; width: 100%; height: 66vh; min-height: 480px;
          overflow: hidden; cursor: grab; user-select: none;
        }
        .topo-viewport.dragging { cursor: grabbing; }
        .svg-node { cursor: pointer; transition: opacity .15s ease; }
        .svg-node:hover rect:first-child { stroke: var(--accent); stroke-width: 2.2; }

        .topo-inspector {
          position: absolute; top: 14px; right: 14px; width: 290px; max-width: calc(100% - 28px);
          background: var(--surface); border: 1px solid var(--border-strong); border-radius: 12px;
          padding: 14px; box-shadow: 0 12px 30px rgba(15,23,42,0.18); z-index: 10;
        }
        .insp-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
        .insp-title { display: flex; align-items: center; gap: 7px; font-size: 14px; flex-wrap: wrap; }
        .insp-rows { display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; margin-bottom: 12px; }
        .insp-rows > div { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
        .insp-rows > div > span:first-child { color: var(--text-muted); }
        .insp-actions { display: flex; gap: 8px; flex-wrap: wrap; padding-top: 10px; border-top: 1px solid var(--border); }

        /* Tree List View */
        .tree-wrap { display: flex; flex-direction: column; gap: 10px; }
        .tree-children { margin-left: 26px; padding-left: 18px; border-left: 2px solid var(--border-strong); display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
        .tree-card { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 11px 14px; box-shadow: var(--shadow); cursor: pointer; }
        .tree-card:hover { border-color: var(--accent); }
        .tree-card.is-offline { opacity: 0.78; }
        .tree-card-left { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; }
        .tree-card-right { display: flex; align-items: center; gap: 8px; }
        .tree-meta { min-width: 0; }
        .tree-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; }
        .dev-name { font-weight: 700; font-size: 14px; }
        .tree-sub { font-size: 12px; color: var(--text-muted); margin-top: 2px; word-break: break-word; }

        .cat-icon { width: 30px; height: 30px; border-radius: 8px; display: grid; place-items: center; font-size: 15px; flex-shrink: 0; }
        .status-dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
        .status-dot.online { background: var(--ok); box-shadow: 0 0 0 3px var(--ok-soft); }
        .status-dot.offline { background: var(--down); box-shadow: 0 0 0 3px var(--down-soft); }

        .ip-chip { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; font-weight: 600; padding: 2px 7px; border-radius: 6px; background: var(--surface-2); border: 1px solid var(--border); color: var(--text); }
        .cat-pill, .ch-pill, .mode-pill, .lat-pill { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; white-space: nowrap; }
        .ch-pill { background: var(--accent-soft); color: var(--accent); }
        .ch-pill.nvr { background: rgba(236,72,153,0.14); color: #ec4899; }
        .mode-pill { background: var(--surface-2); border: 1px solid var(--border); color: var(--text-muted); text-transform: uppercase; font-size: 10px; }
        .mode-pill.mode-static { background: rgba(2,132,199,0.12); border-color: transparent; color: #0284c7; }
        .mode-pill.mode-reserved { background: rgba(124,58,237,0.12); border-color: transparent; color: #7c3aed; }
        .mode-pill.mode-dhcp { background: rgba(217,119,6,0.12); border-color: transparent; color: #b45309; }
        .lat-pill.ok { background: var(--ok-soft); color: var(--ok); }
        .lat-pill.down { background: var(--down-soft); color: var(--down); }
        .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; color: var(--text-muted); }

        .tree-buckets { display: flex; flex-direction: column; gap: 12px; margin-top: 14px; }
        .bucket { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 14px; box-shadow: var(--shadow); }
        .bucket-head { display: flex; align-items: center; gap: 10px; cursor: pointer; list-style: none; font-size: 14px; }
        .bucket-count { margin-left: auto; font-size: 12px; color: var(--text-muted); font-weight: 600; }
        .bucket-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 8px; margin-top: 12px; }
        .mini-card { background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; padding: 8px 10px; cursor: pointer; }
        .mini-card:hover { border-color: var(--accent); }
        .mini-top { display: flex; align-items: center; gap: 6px; }
        .mini-name { font-weight: 600; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
        .mini-sub { font-size: 11.5px; color: var(--text-muted); margin-top: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

        /* Table View */
        .toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 14px; }
        .search-input { flex: 1; min-width: 220px; padding: 8px 12px; border-radius: 9px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font: inherit; font-size: 13px; }
        .pill-group { display: flex; flex-wrap: wrap; gap: 4px; }
        .filter-pill { border: 1px solid var(--border); background: var(--surface); color: var(--text-muted); padding: 6px 10px; border-radius: 8px; font-size: 12px; font-weight: 600; cursor: pointer; }
        .filter-pill.active { background: var(--accent); border-color: var(--accent); color: #fff; }
        .table-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); overflow-x: auto; box-shadow: var(--shadow); }
        .dev-table { width: 100%; border-collapse: collapse; font-size: 13px; }
        .dev-table th { text-align: left; padding: 11px 12px; font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.03em; color: var(--text-muted); background: var(--surface-2); border-bottom: 1px solid var(--border); }
        .dev-table td { padding: 10px 12px; border-bottom: 1px solid var(--border); vertical-align: middle; }
        .dev-table tr:last-child td { border-bottom: none; }
        .dev-table tr.row-offline { opacity: 0.72; }
        .td-name { font-weight: 600; }
        .td-sub { font-size: 11.5px; color: var(--text-muted); margin-top: 2px; }
        .td-actions { display: flex; gap: 6px; align-items: center; }
        .status-badge { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; }
        .status-badge.online { color: var(--ok); }
        .status-badge.offline { color: var(--down); }
        .empty-td, .empty-card { text-align: center; padding: 36px 18px; color: var(--text-muted); background: var(--surface); border-radius: var(--radius); border: 1px solid var(--border); }

        /* IP Map */
        .zone-legend { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; }
        .legend-item { display: inline-flex; align-items: center; gap: 6px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 5px 10px; font-size: 12px; }
        .legend-swatch { width: 11px; height: 11px; border-radius: 3px; }
        .legend-range { color: var(--text-muted); font-family: ui-monospace, monospace; font-size: 11px; }
        .ip-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(84px, 1fr)); gap: 6px; }
        .ip-cell { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 7px 8px; border-radius: 8px; border: 1px solid var(--border); border-top: 3px solid var(--z); background: var(--surface); color: var(--text); cursor: pointer; text-align: left; font: inherit; }
        .ip-cell:hover { transform: translateY(-1px); border-color: var(--accent); }
        .ip-cell.free { opacity: 0.58; background: var(--surface-2); }
        .ip-cell.used-online { box-shadow: inset 0 0 0 1px rgba(16,185,129,0.35); }
        .ip-cell.used-offline { box-shadow: inset 0 0 0 1px rgba(239,68,68,0.35); }
        .cell-num { font-family: ui-monospace, monospace; font-size: 12px; font-weight: 700; }
        .cell-label { font-size: 10.5px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; font-weight: 600; }
        .cell-free { font-size: 10px; color: var(--text-muted); }

        /* Cameras */
        .cam-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 14px; }
        .cam-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px 16px; box-shadow: var(--shadow); display: flex; flex-direction: column; gap: 12px; }
        .cam-card.cam-nvr { border-left: 4px solid #ec4899; }
        .cam-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .cam-title-wrap { display: flex; align-items: center; gap: 7px; font-weight: 700; font-size: 15px; }
        .cam-body { display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; }
        .cam-row { display: flex; justify-content: space-between; gap: 10px; align-items: center; }
        .cam-row > span:first-child { color: var(--text-muted); flex-shrink: 0; }
        .cam-row > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; max-width: 68%; }
        .cam-foot { display: flex; justify-content: space-between; align-items: center; padding-top: 8px; border-top: 1px solid var(--border); }

        /* Modals */
        .modal-backdrop { position: fixed; inset: 0; z-index: 99; background: rgba(15,23,42,0.52); display: grid; place-items: center; padding: 16px; }
        .modal { width: 100%; max-width: 580px; max-height: 90vh; overflow-y: auto; background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px; box-shadow: 0 20px 50px rgba(0,0,0,0.25); }
        .modal-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
        .modal-head h3 { margin: 0; font-size: 17px; }
        .modal-form { display: flex; flex-direction: column; gap: 11px; }
        .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
        .modal-form label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; font-weight: 600; color: var(--text-muted); }
        .modal-form input, .modal-form select, .modal-form textarea { padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface-2); color: var(--text); font: inherit; font-size: 13px; }
        .chk-row { flex-direction: row !important; align-items: center; gap: 8px !important; color: var(--text) !important; font-weight: 500 !important; }
        .chk-row input { width: 16px; height: 16px; }
        .import-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }
        .help-text { margin: 0; font-size: 13px; color: var(--text-muted); }
        .modal-actions { display: flex; justify-content: space-between; align-items: center; margin-top: 8px; }
        .modal-actions-right { display: flex; gap: 8px; }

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
                <span>Last scan: ${esc(lastScan)}</span>
              </div>
            </div>
          </div>

          <div class="actions">
            <button class="btn-primary" id="scanBtn" ${this._scanning ? "disabled" : ""}>${this._scanning ? "Scanning..." : "↻ Scan Now"}</button>
            <button class="btn-ghost" id="addBtn">+ Add Device</button>
            <button class="btn-ghost" id="importOpenBtn">⇅ Import / Export</button>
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
            <div class="kpi-card"><div class="kpi-label">Network Gear</div><div class="kpi-val">${netOn} <span class="kpi-sub">/ ${netDevs.length} online</span></div></div>
            <div class="kpi-card"><div class="kpi-label">IP Cameras</div><div class="kpi-val">${camOn} <span class="kpi-sub">/ ${camDevs.length} online</span></div></div>
            <div class="kpi-card"><div class="kpi-label">Servers &amp; NVR</div><div class="kpi-val">${srvOn} <span class="kpi-sub">/ ${srvDevs.length} online</span></div></div>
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
        ${this._renderImportModal()}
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
    root.getElementById("importOpenBtn")?.addEventListener("click", () => {
      this._showImport = true;
      this._render();
    });

    root.querySelectorAll("[data-theme-set]").forEach((btn) =>
      btn.addEventListener("click", () => this._setTheme(btn.getAttribute("data-theme-set")))
    );
    root.querySelectorAll("[data-tab]").forEach((btn) =>
      btn.addEventListener("click", () => {
        this._tab = btn.getAttribute("data-tab");
        if (this._tab === "topology") this._needsFit = true;
        this._render();
      })
    );
    root.querySelectorAll("[data-cat]").forEach((btn) =>
      btn.addEventListener("click", () => {
        this._catFilter = btn.getAttribute("data-cat");
        this._render();
      })
    );
    root.querySelectorAll("[data-status]").forEach((btn) =>
      btn.addEventListener("click", () => {
        this._statusFilter = btn.getAttribute("data-status");
        this._render();
      })
    );

    // Topology canvas controls & pan/zoom
    root.getElementById("zoomInBtn")?.addEventListener("click", () => {
      this._zoom = Math.min(2.2, this._zoom * 1.18);
      this._applyTransform();
    });
    root.getElementById("zoomOutBtn")?.addEventListener("click", () => {
      this._zoom = Math.max(0.28, this._zoom / 1.18);
      this._applyTransform();
    });
    root.getElementById("zoomFitBtn")?.addEventListener("click", () => this._fitTopology());
    root.getElementById("layoutDirBtn")?.addEventListener("click", () => {
      this._layoutDir = this._layoutDir === "horizontal" ? "vertical" : "horizontal";
      this._needsFit = true;
      this._render();
    });
    root.getElementById("toggleIotBtn")?.addEventListener("click", () => {
      this._expandIot = !this._expandIot;
      this._needsFit = true;
      this._render();
    });
    root.getElementById("toggleClientsBtn")?.addEventListener("click", () => {
      this._expandClients = !this._expandClients;
      this._needsFit = true;
      this._render();
    });
    root.getElementById("toggleOfflineBtn")?.addEventListener("click", () => {
      this._hideOffline = !this._hideOffline;
      this._needsFit = true;
      this._render();
    });
    root.getElementById("closeInspector")?.addEventListener("click", () => {
      this._selectedNode = null;
      this._render();
    });

    const vp = root.getElementById("topoViewport");
    if (vp) {
      vp.addEventListener("wheel", (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.1 : 0.91;
        this._zoom = Math.max(0.25, Math.min(2.4, this._zoom * factor));
        this._applyTransform();
      }, { passive: false });

      vp.addEventListener("pointerdown", (e) => {
        if (e.target.closest(".svg-node") || e.target.closest(".topo-inspector")) return;
        this._dragging = true;
        vp.classList.add("dragging");
        this._dragStart = { x: e.clientX, y: e.clientY, panX: this._panX, panY: this._panY };
        vp.setPointerCapture(e.pointerId);
      });
      vp.addEventListener("pointermove", (e) => {
        if (!this._dragging) return;
        this._panX = this._dragStart.panX + (e.clientX - this._dragStart.x);
        this._panY = this._dragStart.panY + (e.clientY - this._dragStart.y);
        this._applyTransform();
      });
      const stopDrag = () => {
        this._dragging = false;
        vp.classList.remove("dragging");
      };
      vp.addEventListener("pointerup", stopDrag);
      vp.addEventListener("pointercancel", stopDrag);
    }

    root.querySelectorAll("[data-node-ip]").forEach((el) =>
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        const ip = el.getAttribute("data-node-ip");
        this._selectedNode = this._state?.devices?.[ip] || { ip, name: ip, category: "network", online: true };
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

    const search = root.getElementById("searchInput");
    if (search) {
      search.addEventListener("input", (e) => {
        this._search = e.target.value;
        const pos = e.target.selectionStart;
        this._render();
        const s2 = this.shadowRoot.getElementById("searchInput");
        if (s2) {
          s2.focus();
          s2.setSelectionRange(pos, pos);
        }
      });
    }

    root.querySelectorAll("[data-stop='1']").forEach((el) =>
      el.addEventListener("click", (e) => e.stopPropagation())
    );
    root.querySelectorAll("[data-edit-ip]").forEach((el) =>
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        const ip = el.getAttribute("data-edit-ip");
        const dev = this._state?.devices?.[ip];
        this._openEdit(dev || { ip });
      })
    );
    root.querySelectorAll("[data-cell-ip]").forEach((el) =>
      el.addEventListener("click", () => {
        const ip = el.getAttribute("data-cell-ip");
        const dev = this._state?.devices?.[ip];
        const oct = Number(ip.split(".")[3]);
        const z = this._getZoneForOctet(oct);
        const defaultCat = z && CATEGORY_META[z.id] ? z.id : "client";
        this._openEdit(dev || { ip, category: defaultCat, ip_mode: "static" });
      })
    );

    root.getElementById("closeEdit")?.addEventListener("click", () => { this._editDevice = null; this._render(); });
    root.getElementById("cancelEdit")?.addEventListener("click", () => { this._editDevice = null; this._render(); });
    root.getElementById("deleteBtn")?.addEventListener("click", () => this._deleteEditDevice());
    root.getElementById("editForm")?.addEventListener("submit", (e) => { e.preventDefault(); this._saveEditForm(e.target); });

    root.getElementById("closeImport")?.addEventListener("click", () => { this._showImport = false; this._render(); });
    root.getElementById("cancelImport")?.addEventListener("click", () => { this._showImport = false; this._render(); });
    root.getElementById("exportBtn")?.addEventListener("click", () => this._exportJson());
    root.getElementById("importFile")?.addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const ta = this.shadowRoot.getElementById("importText");
        if (ta) ta.value = String(reader.result || "");
      };
      reader.readAsText(file);
    });
    root.getElementById("applyImport")?.addEventListener("click", () => {
      const text = this.shadowRoot.getElementById("importText")?.value?.trim();
      const replace = !!this.shadowRoot.getElementById("importReplace")?.checked;
      if (!text) return;
      this._importJson(text, replace);
    });
  }
}

if (!customElements.get("lan-network-map-panel")) {
  customElements.define("lan-network-map-panel", LanNetworkMapPanel);
}
