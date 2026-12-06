/**
 * 轻量零外部依赖响应式暗色 PWA 控制台（电脑 / 手机 / 平板浏览器直开）
 */

export function renderManifestJson(): string {
	return JSON.stringify(
		{
			name: "云端共享记忆中枢",
			short_name: "CloudMemory",
			start_url: "/",
			display: "standalone",
			background_color: "#090d16",
			theme_color: "#0f172a",
		},
		null,
		2,
	);
}

export function renderConsoleHtml(): string {
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="manifest" href="/manifest.json" />
  <title>全端多 Agent 云端记忆与能力中枢</title>
  <style>
    :root { color-scheme: dark; --bg: #090d16; --card: #111827; --border: #243047; --text: #e5edf8; --muted: #8ea0b8; --accent: #38bdf8; --ok: #22c55e; --warn: #f59e0b; --err: #ef4444; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; background: var(--bg); color: var(--text); }
    header { position: sticky; top: 0; z-index: 10; background: rgba(9, 13, 22, 0.9); backdrop-filter: blur(8px); border-bottom: 1px solid var(--border); padding: 12px 16px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
    .brand { font-weight: 700; font-size: 16px; display: flex; align-items: center; gap: 8px; }
    .pill { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: rgba(56,189,248,0.14); color: var(--accent); border: 1px solid rgba(56,189,248,0.3); }
    .pill.ok { background: rgba(34,197,94,0.14); color: var(--ok); border-color: rgba(34,197,94,0.3); }
    .pill.idle { background: rgba(245,158,11,0.14); color: var(--warn); border-color: rgba(245,158,11,0.3); }
    .pill.off { background: rgba(239,68,68,0.14); color: var(--err); border-color: rgba(239,68,68,0.3); }
    main { max-width: 1120px; margin: 0 auto; padding: 16px; }
    .tabs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
    .tab { padding: 8px 14px; border-radius: 10px; border: 1px solid var(--border); background: var(--card); color: var(--muted); cursor: pointer; font-size: 13px; }
    .tab.active { color: #fff; border-color: var(--accent); background: rgba(56,189,248,0.14); }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; margin-bottom: 12px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; }
    input, textarea, select { width: 100%; padding: 9px 11px; border-radius: 8px; border: 1px solid var(--border); background: #0a101d; color: var(--text); font-size: 13px; margin-bottom: 8px; }
    button { padding: 8px 14px; border-radius: 8px; border: 0; background: #0284c7; color: #fff; font-weight: 600; cursor: pointer; font-size: 13px; }
    button.sec { background: #1e293b; color: var(--text); border: 1px solid var(--border); }
    button.danger { background: #b91c1c; }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .muted { color: var(--muted); font-size: 12px; }
    pre { white-space: pre-wrap; word-break: break-word; background: #070b13; padding: 10px; border-radius: 8px; border: 1px solid #1c2638; font-size: 12px; max-height: 360px; overflow: auto; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <header>
    <div class="brand">🧠 云端共享记忆中枢 <span id="revBadge" class="pill">rev -</span> <span id="wsBadge" class="pill idle">未连接</span></div>
    <div class="row">
      <button class="sec" onclick="refreshAll()">刷新</button>
      <button class="sec" onclick="logout()">切换令牌</button>
    </div>
  </header>
  <main>
    <section id="loginCard" class="card">
      <h3 style="margin-top:0">输入访问令牌（Scoped Token 或 Admin Token）</h3>
      <p class="muted">令牌仅保存在当前浏览器 localStorage 中，不会上传第三方。</p>
      <input id="tokenInput" type="password" placeholder="acm_..." />
      <button onclick="saveToken()">连接记忆中枢</button>
      <div id="loginErr" class="muted" style="color:var(--err);margin-top:8px"></div>
    </section>

    <section id="appView" class="hidden">
      <div class="tabs">
        <button class="tab active" onclick="showTab('inventory', this)">设备与能力地图</button>
        <button class="tab" onclick="showTab('memories', this)">共享记忆检索</button>
        <button class="tab" onclick="showTab('handoffs', this)">跨端交接黑板</button>
        <button class="tab" onclick="showTab('tokens', this)">令牌管理</button>
      </div>

      <div id="tab-inventory">
        <h4 style="margin:4px 0 10px">四端设备在线状态</h4>
        <div id="devicesGrid" class="grid"></div>
        <h4 style="margin:18px 0 10px">资产与能力清单</h4>
        <div id="assetsList"></div>
      </div>

      <div id="tab-memories" class="hidden">
        <div class="card">
          <div class="row">
            <input id="searchInput" style="flex:1;margin:0" placeholder="输入中文关键词、代码标识符或报错码进行混合检索..." onkeydown="if(event.key==='Enter')searchMemories()" />
            <button onclick="searchMemories()">混合检索</button>
            <button class="sec" onclick="loadMemoriesIndex()">全部索引</button>
          </div>
        </div>
        <div id="memoriesList"></div>
        <div id="memoryDetail" class="card hidden"></div>
      </div>

      <div id="tab-handoffs" class="hidden">
        <div class="card">
          <h4 style="margin-top:0">新建跨端交接任务</h4>
          <div class="row">
            <input id="hfTaskId" style="flex:1" placeholder="task_id（如 pad-note-01）" />
            <select id="hfTarget" style="width:140px"><option value="pc">目标: pc</option><option value="vps">目标: vps</option><option value="phone">目标: phone</option><option value="tablet">目标: tablet</option></select>
          </div>
          <input id="hfSummary" placeholder="一句摘要：需要目标设备做什么" />
          <textarea id="hfContent" rows="3" placeholder="详细上下文或待办项..."></textarea>
          <button onclick="createHandoff()">写入交接黑板</button>
        </div>
        <div id="handoffsList"></div>
      </div>

      <div id="tab-tokens" class="hidden">
        <div class="card">
          <h4 style="margin-top:0">签发新设备 × Agent 独立令牌</h4>
          <div class="row">
            <input id="tkLabel" style="flex:1" placeholder="备注名称（如 Laptop CLI / Termux Agent）" />
            <input id="tkDevice" style="width:120px" placeholder="device_id" value="pc" />
            <input id="tkAgent" style="width:140px" placeholder="agent_id" value="cli" />
            <select id="tkRole" style="width:120px"><option value="writer">writer</option><option value="admin">admin</option><option value="readonly">readonly</option></select>
            <button onclick="mintToken()">签发</button>
          </div>
          <pre id="newTokenOut" class="hidden"></pre>
        </div>
        <div id="tokensList"></div>
      </div>
    </section>
  </main>

  <script>
    const KEY = "acm_console_token";
    let ws = null;
    const getToken = () => localStorage.getItem(KEY) || "";

    async function api(path, opts = {}) {
      const res = await fetch(path, {
        ...opts,
        headers: { "Authorization": "Bearer " + getToken(), "Content-Type": "application/json", ...(opts.headers || {}) }
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || data.message || ("HTTP " + res.status));
      return data;
    }

    function esc(s) {
      return String(s ?? "").replace(/[&<>"']/g, m => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;","'":"&#39;" }[m]));
    }

    async function saveToken() {
      const t = document.getElementById("tokenInput").value.trim();
      if (!t) return;
      localStorage.setItem(KEY, t);
      await initApp();
    }

    function logout() {
      localStorage.removeItem(KEY);
      if (ws) { ws.close(); ws = null; }
      document.getElementById("appView").classList.add("hidden");
      document.getElementById("loginCard").classList.remove("hidden");
    }

    function showTab(name, btn) {
      ["inventory","memories","handoffs","tokens"].forEach(id => document.getElementById("tab-" + id).classList.toggle("hidden", id !== name));
      document.querySelectorAll(".tab").forEach(b => b.classList.remove("active"));
      if (btn) btn.classList.add("active");
      if (name === "tokens") loadTokens();
    }

    function connectWs() {
      if (ws) ws.close();
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(proto + "//" + location.host + "/api/v1/events/ws?access_token=" + encodeURIComponent(getToken()));
      const b = document.getElementById("wsBadge");
      ws.onopen = () => { b.textContent = "实时同步中"; b.className = "pill ok"; };
      ws.onclose = () => { b.textContent = "实时断开"; b.className = "pill idle"; };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "hello") document.getElementById("revBadge").textContent = "rev " + msg.current_rev;
          if (msg.type === "event") {
            document.getElementById("revBadge").textContent = "rev " + msg.data.rev;
            refreshAll();
          }
        } catch {}
      };
    }

    async function initApp() {
      try {
        await api("/api/v1/whoami");
        document.getElementById("loginCard").classList.add("hidden");
        document.getElementById("appView").classList.remove("hidden");
        document.getElementById("loginErr").textContent = "";
        connectWs();
        await refreshAll();
      } catch (e) {
        document.getElementById("loginErr").textContent = "鉴权失败：" + e.message;
      }
    }

    async function refreshAll() {
      await Promise.all([loadInventory(), loadMemoriesIndex(), loadHandoffs()]);
    }

    async function loadInventory() {
      const data = await api("/api/v1/inventory");
      document.getElementById("devicesGrid").innerHTML = (data.devices || []).map(d => {
        const cls = d.status === "online" ? "ok" : d.status === "idle" ? "idle" : "off";
        return '<div class="card">' +
          '<div class="row" style="justify-content:space-between"><b>' + esc(d.display_name) + '</b><span class="pill ' + cls + '">' + esc(d.status) + '</span></div>' +
          '<div class="muted" style="margin:6px 0">' + esc(d.device_id) + ' · ' + esc(d.os) + '</div>' +
          '<div style="font-size:12px;margin-bottom:6px">' + esc(d.specs_summary) + '</div>' +
          '<div class="muted">Agents: ' + esc((d.agents || []).join(", ")) + '</div>' +
          '<div class="muted">能力: ' + esc((d.capabilities || []).join(" / ")) + '</div>' +
        '</div>';
      }).join("");
      document.getElementById("assetsList").innerHTML = (data.assets || []).map(a =>
        '<div class="card"><div class="row" style="justify-content:space-between"><b>[' + esc(a.kind) + '] ' + esc(a.name) + '</b><span class="pill">' + esc(a.owner_device_id) + '</span></div>' +
        '<div style="font-size:13px;margin:6px 0">' + esc(a.what_it_can_do) + '</div>' +
        '<div class="muted">' + esc(a.location_ref) + (a.constraints ? ' · 约束: ' + esc(a.constraints) : '') + '</div></div>'
      ).join("");
    }

    function renderMemList(items) {
      document.getElementById("memoriesList").innerHTML = (items || []).map(m =>
        '<div class="card" style="cursor:pointer" onclick="openMemory(\\'' + esc(m.id) + '\\')">' +
        '<div class="row" style="justify-content:space-between"><b>' + esc(m.title) + '</b><span class="pill">' + esc(m.tier + '/' + m.scope) + '</span></div>' +
        '<div style="font-size:13px;margin:6px 0">' + esc(m.summary) + '</div>' +
        '<div class="muted">' + esc(m.legacy_path || m.id) + ' · v' + m.version + ' · ' + esc(m.source_device + '/' + m.source_agent) + ' · ' + esc(m.updated_at) + '</div></div>'
      ).join("") || '<div class="card muted">暂无匹配记忆</div>';
    }

    async function loadMemoriesIndex() {
      const data = await api("/api/v1/recall");
      if (data.current_rev !== undefined) document.getElementById("revBadge").textContent = "rev " + data.current_rev;
      renderMemList(data.index || []);
    }

    async function searchMemories() {
      const q = document.getElementById("searchInput").value.trim();
      if (!q) return loadMemoriesIndex();
      const data = await api("/api/v1/recall?q=" + encodeURIComponent(q) + "&top_k=15");
      renderMemList(data.results || []);
    }

    async function openMemory(id) {
      const data = await api("/api/v1/memories/" + encodeURIComponent(id));
      const m = data.memory;
      const box = document.getElementById("memoryDetail");
      box.classList.remove("hidden");
      box.innerHTML = '<div class="row" style="justify-content:space-between"><h3 style="margin:0">' + esc(m.title) + '</h3><button class="sec" onclick="document.getElementById(\\'memoryDetail\\').classList.add(\\'hidden\\')">关闭</button></div>' +
        '<p class="muted">' + esc(m.id) + ' · ' + esc(m.tier + '/' + m.scope) + ' · v' + m.version + ' · 历史快照 ' + (m.revisions || []).length + ' 份</p>' +
        '<pre>' + esc(m.content) + '</pre>';
      box.scrollIntoView({ behavior: "smooth" });
    }

    async function loadHandoffs() {
      const data = await api("/api/v1/handoffs");
      document.getElementById("handoffsList").innerHTML = (data.open_handoffs || []).map(h =>
        '<div class="card"><div class="row" style="justify-content:space-between"><b>' + esc(h.title) + '</b><span class="pill">' + esc(h.scope) + '</span></div>' +
        '<div style="font-size:13px;margin:6px 0">' + esc(h.summary) + '</div>' +
        '<div class="muted">' + esc(h.source_device + '/' + h.source_agent) + ' · ' + esc(h.updated_at) + '</div></div>'
      ).join("") || '<div class="card muted">暂无未完成交接任务</div>';
    }

    async function createHandoff() {
      const task_id = document.getElementById("hfTaskId").value.trim();
      const target_device = document.getElementById("hfTarget").value;
      const summary = document.getElementById("hfSummary").value.trim();
      const content = document.getElementById("hfContent").value.trim();
      if (!task_id || !summary) return alert("请填写 task_id 与摘要");
      await api("/api/v1/handoffs", { method: "POST", body: JSON.stringify({ action: "write", task_id, target_device, summary, content }) });
      document.getElementById("hfTaskId").value = "";
      document.getElementById("hfSummary").value = "";
      document.getElementById("hfContent").value = "";
      await loadHandoffs();
    }

    async function loadTokens() {
      try {
        const data = await api("/api/v1/tokens");
        document.getElementById("tokensList").innerHTML = (data.tokens || []).map(t =>
          '<div class="card"><div class="row" style="justify-content:space-between"><b>' + esc(t.label) + '</b>' +
          (t.revoked_at ? '<span class="pill off">已吊销</span>' : '<button class="danger" onclick="revokeTk(\\'' + esc(t.token_id) + '\\')">吊销</button>') +
          '</div><div class="muted">' + esc(t.token_prefix) + '... · ' + esc(t.device_id + '/' + t.agent_id) + ' · ' + esc(t.role) + ' · 最近使用: ' + esc(t.last_used_at || '从未') + '</div></div>'
        ).join("");
      } catch (e) {
        document.getElementById("tokensList").innerHTML = '<div class="card muted">' + esc(e.message) + '</div>';
      }
    }

    async function mintToken() {
      const res = await api("/api/v1/tokens", {
        method: "POST",
        body: JSON.stringify({
          label: document.getElementById("tkLabel").value.trim(),
          device_id: document.getElementById("tkDevice").value.trim(),
          agent_id: document.getElementById("tkAgent").value.trim(),
          role: document.getElementById("tkRole").value
        })
      });
      const out = document.getElementById("newTokenOut");
      out.classList.remove("hidden");
      out.textContent = "新令牌（仅显示一次，请妥善保存）：\\n" + res.token.raw_token;
      await loadTokens();
    }

    async function revokeTk(id) {
      if (!confirm("确认吊销该设备令牌？吊销后立即生效。")) return;
      await api("/api/v1/tokens/" + encodeURIComponent(id), { method: "DELETE" });
      await loadTokens();
    }

    if (getToken()) initApp();
  </script>
</body>
</html>`;
}
