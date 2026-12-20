/**
 * 独立定时订阅 Tab 控制台 UI 渲染与前端交互脚本模块
 * 遵循 Element Plus 简洁、克制的企业后台风格
 */

import { fromBase64 } from "./utils.js";

function escapeHtmlAttr(str = "") {
  return String(str).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 提取单条节点 URI 的可读显示名称
 */
export function extractNodeDisplayName(uri = "") {
  if (!uri || typeof uri !== "string") return "";
  if (uri.startsWith("vmess://")) {
    try {
      const raw = uri.slice(8).split(/[?#]/)[0].trim();
      const obj = JSON.parse(fromBase64(raw));
      if (obj && obj.ps) return String(obj.ps);
    } catch (e) {}
  }
  const hashIdx = uri.indexOf("#");
  if (hashIdx !== -1) {
    const enc = uri.slice(hashIdx + 1);
    try { return decodeURIComponent(enc); } catch (e) { return enc; }
  }
  return uri.slice(0, 48);
}

function getProtoTagClass(proto = "") {
  if (proto === "vmess") return "tag-vmess";
  if (proto === "ss" || proto === "ssr" || proto === "wg" || proto === "wireguard" || proto === "amneziawg" || proto === "awg" || proto === "warp") return "tag-ss";
  if (proto === "anytls") return "tag-anytls";
  if (proto === "vless" || proto === "masque" || proto === "masq") return "tag-vless";
  if (proto === "hysteria2" || proto === "hy2") return "tag-hy2";
  if (proto === "trojan") return "tag-trojan";
  if (proto === "tuic") return "tag-tuic";
  return "tag-other";
}

function buildProtoSummary(nodes = []) {
  const counts = {};
  for (const n of nodes) {
    const p = (n.split("://")[0] || "other").toUpperCase();
    counts[p] = (counts[p] || 0) + 1;
  }
  return Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(" · ") || "暂无节点";
}

/**
 * 渲染独立定时订阅 Tab HTML 内容
 */
export function renderExtraTabHtml(extraView = {}) {
  const name = extraView.name || "HOS WARP";
  const urlTemplate = extraView.urlTemplate || "";
  const targetUrl = extraView.targetUrl || "";
  const uaMode = extraView.uaMode || "auto";
  const dateMode = extraView.dateMode || "auto";
  const scheduleEnabled = extraView.scheduleEnabled !== false;
  const scheduleTime = extraView.scheduleTime || "21:30";
  const firstName = extraView.firstName || "";
  const prefix = extraView.prefix || "";
  const nodes = Array.isArray(extraView.nodes) ? extraView.nodes : [];
  const configured = Boolean(extraView.configured);
  const isToday = Boolean(extraView.isToday);
  const isTodayLocked = Boolean(extraView.isTodayLocked);
  const sourceDate = extraView.sourceDate || "-";
  const uaUsed = extraView.uaUsed || "-";
  const statusMsg = extraView.statusMsg || (configured ? "就绪" : "尚未配置独立订阅地址");
  const errorMsg = extraView.error || "";
  const userinfoText = extraView.userinfo?.summaryText || "上游未返回流量/到期信息";
  const lastReqTime = extraView.lastRequestTimeStr || "-";
  const nextReqTime = extraView.nextRequestTimeStr || "-";
  const countdownSec = Number(extraView.countdownSeconds) || 0;
  const clashUrl = extraView.clashUrl || "";
  const b64Url = extraView.b64Url || "";
  const subUrl = extraView.subUrl || "";
  const protoSummary = buildProtoSummary(nodes);

  const nodeRowsHtml = nodes.length > 0 ? nodes.map(n => {
    const proto = (n.split("://")[0] || "node").toLowerCase();
    const displayName = extractNodeDisplayName(n);
    const cls = getProtoTagClass(proto);
    return `<div class="node-item" data-search="${escapeHtmlAttr((displayName + " " + proto).toLowerCase())}"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:3px;"><div style="font-family:sans-serif;font-weight:600;color:var(--el-text-primary);"><span class="tag ${cls}">${escapeHtmlAttr(proto.toUpperCase())}</span>${escapeHtmlAttr(displayName)}</div><button class="btn btn-default" style="padding:2px 8px;font-size:11px;flex:none;" onclick="copyText(this.dataset.uri)" data-uri="${escapeHtmlAttr(n)}">复制</button></div><div style="color:var(--el-text-secondary);font-size:11px;">${escapeHtmlAttr(n)}</div></div>`;
  }).join("") : `<div style="padding:24px;text-align:center;color:var(--el-text-secondary);font-size:13px;">${configured ? "暂未解析到节点，请检查源地址或点击上方【测试拉取并预览明细】" : "请先在上方填写订阅地址，点击【测试拉取并预览明细】即可实时查看节点明细"}</div>`;

  return `
    <div class="card">
      <div class="card-title">独立订阅运行状态与流量概览</div>
      ${errorMsg ? `<div id="extraErrorBox" style="background:#fef0f0;border:1px solid #fde2e2;color:#f56c6c;padding:8px 12px;border-radius:4px;font-size:12px;margin-bottom:12px;">拉取提示：${escapeHtmlAttr(errorMsg)}</div>` : `<div id="extraErrorBox" style="display:none;background:#fef0f0;border:1px solid #fde2e2;color:#f56c6c;padding:8px 12px;border-radius:4px;font-size:12px;margin-bottom:12px;"></div>`}
      <div class="meta-grid">
        <div class="meta-item"><div class="meta-label">已解析节点</div><div class="meta-value" id="extraNodeCountVal" style="color:var(--el-color-success);">${nodes.length} 个</div></div>
        <div class="meta-item"><div class="meta-label">数据日期与状态</div><div class="meta-value" id="extraDateVal">${escapeHtmlAttr(sourceDate)} (${isTodayLocked ? "今日已锁定" : (isToday ? "今日已获取" : (configured ? "回退/待拉取" : "未配置"))})</div></div>
        <div class="meta-item"><div class="meta-label">命中客户端 UA</div><div class="meta-value" id="extraUaVal" style="font-size:13px;">${escapeHtmlAttr(uaUsed)}</div></div>
        <div class="meta-item"><div class="meta-label">同步说明</div><div class="meta-value" id="extraStatusMsgVal" style="font-size:13px;color:${isToday ? "var(--el-color-success)" : "var(--el-color-warning)"};">${escapeHtmlAttr(statusMsg)}</div></div>
        <div class="meta-item"><div class="meta-label">上次拉取 (北京时间)</div><div class="meta-value" id="extraLastReqVal" style="font-size:13px;">${escapeHtmlAttr(lastReqTime)}</div></div>
        <div class="meta-item"><div class="meta-label" id="extraNextLabel">下次定时 (${scheduleEnabled ? escapeHtmlAttr(scheduleTime) : "已关闭"})</div><div class="meta-value" id="extraNextReqVal" style="font-size:13px;color:var(--el-color-primary);">${escapeHtmlAttr(scheduleEnabled ? nextReqTime : "已取消定时 (手动模式)")}</div></div>
        <div class="meta-item"><div class="meta-label">距离下次定时倒计时</div><div class="meta-value" id="extraCountdownBox" data-sec="${scheduleEnabled ? countdownSec : 0}" data-enabled="${scheduleEnabled ? "1" : "0"}" style="font-size:14px;font-weight:700;color:var(--el-color-primary);font-family:monospace;">${scheduleEnabled ? "计算中..." : "仅手动拉取"}</div></div>
      </div>
      <div style="font-size:12px;color:var(--el-text-regular);margin-bottom:4px;"><strong>订阅流量与到期：</strong><span id="extraUserinfoVal">${escapeHtmlAttr(userinfoText)}</span></div>
      <div style="font-size:12px;color:var(--el-text-secondary);font-family:monospace;word-break:break-all;">当前实际拉取地址：<span id="extraTargetUrlVal">${escapeHtmlAttr(targetUrl || "-")}</span></div>
    </div>

    <div class="card">
      <div class="card-title">新订阅源拉取配置 (Mihomo / Clash Meta & 小火箭)</div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin-bottom:12px;">
        <div><div class="meta-label">订阅名称 (用于通知与区分)：</div><input type="text" class="input-control" id="extraNameInput" value="${escapeHtmlAttr(name)}" style="width:100%;"></div>
        <div><div class="meta-label">每日定时拉取时间 (北京时间)：</div><input type="time" class="input-control" id="extraTimeInput" value="${escapeHtmlAttr(scheduleTime)}" style="width:100%;${scheduleEnabled ? "" : "opacity:0.55;"}" ${scheduleEnabled ? "" : "disabled"}></div>
      </div>
      <div style="margin-bottom:10px;font-size:13px;">
        <span style="font-weight:600;margin-right:10px;">拉取调度：</span>
        <label class="radio-label"><input type="radio" name="extraSchedule" value="1" ${scheduleEnabled ? "checked" : ""} onchange="toggleExtraSchedule()"> 开启每日定时拉取</label>
        <label class="radio-label"><input type="radio" name="extraSchedule" value="0" ${!scheduleEnabled ? "checked" : ""} onchange="toggleExtraSchedule()"> 取消定时 (仅手动拉取)</label>
      </div>
      <div style="margin-bottom:12px;">
        <div class="meta-label">订阅链接地址 (支持直接粘贴 https://.../sub?token=... 或含日期模板 {YYYYMMDD})：</div>
        <input type="text" class="input-control" id="extraUrlInput" value="${escapeHtmlAttr(urlTemplate)}" placeholder="留空则使用 CF 环境变量 EXTRA_SUB_URL" style="width:100%;">
      </div>
      <div style="margin-bottom:10px;font-size:13px;">
        <span style="font-weight:600;margin-right:10px;">日期模式：</span>
        <label class="radio-label"><input type="radio" name="extraDateMode" value="auto" ${dateMode !== "fixed" ? "checked" : ""}> 自动日期递增 (含7天回退)</label>
        <label class="radio-label"><input type="radio" name="extraDateMode" value="fixed" ${dateMode === "fixed" ? "checked" : ""}> 固定地址</label>
      </div>
      <div style="margin-bottom:12px;font-size:13px;">
        <span style="font-weight:600;margin-right:10px;">模拟 UA：</span>
        <label class="radio-label"><input type="radio" name="extraUaMode" value="auto" ${uaMode === "auto" ? "checked" : ""}> 自动适配 (Clash/Mihomo → 小火箭)</label>
        <label class="radio-label"><input type="radio" name="extraUaMode" value="mihomo" ${uaMode === "mihomo" ? "checked" : ""}> 仅 Mihomo</label>
        <label class="radio-label"><input type="radio" name="extraUaMode" value="shadowrocket" ${uaMode === "shadowrocket" ? "checked" : ""}> 仅小火箭</label>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin-bottom:12px;">
        <div><div class="meta-label">首节点名称 (可选，默认留空保留原名)：</div><input type="text" class="input-control" id="extraFirstNameInput" value="${escapeHtmlAttr(firstName)}" placeholder="留空则完全保持原始名称" style="width:100%;"></div>
        <div><div class="meta-label">普通节点前缀 (可选，默认留空保留原名)：</div><input type="text" class="input-control" id="extraPrefixInput" value="${escapeHtmlAttr(prefix)}" placeholder="留空则完全保持原始名称" style="width:100%;"></div>
      </div>
      <div style="background:#f0f9eb;border:1px solid #e1f3d8;border-radius:4px;padding:8px 12px;font-size:12px;color:#67c23a;margin-bottom:12px;line-height:1.5;">
        <strong>免 KV & 复用 Bark：</strong>后台配置 <code>EXTRA_SUB_URL</code>；设置 <code>EXTRA_SCHEDULE_ENABLED=0</code> 可取消后台定时拉取（纯手动模式）。通知自动复用现有 Bark 配置！
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn btn-primary" onclick="testExtraSub()">立即手动拉取并预览</button>
        <button class="btn btn-default" onclick="saveExtraLocalConfig()">保存本地配置</button>
        <button class="btn btn-default" onclick="applyExtraToUrl()">应用参数到当前网址</button>
      </div>
    </div>

    <div class="card">
      <div class="card-title">独立订阅专属客户端链接</div>
      <div style="margin-bottom:10px;"><div class="meta-label">1. Mihomo / Clash Meta / 小火箭 原样 YAML 订阅 (完整保留 WireGuard/AmneziaWG & MASQUE 参数)：</div><div class="input-group"><input type="text" class="input-control" readonly id="extraClashUrlInput" value="${escapeHtmlAttr(clashUrl)}"><button class="btn btn-primary" onclick="copyText(document.getElementById('extraClashUrlInput').value)">复制 Mihomo</button></div></div>
      <div style="margin-bottom:10px;"><div class="meta-label">2. 小火箭 Shadowrocket Base64 订阅：</div><div class="input-group"><input type="text" class="input-control" readonly id="extraB64UrlInput" value="${escapeHtmlAttr(b64Url)}"><button class="btn btn-default" onclick="copyText(document.getElementById('extraB64UrlInput').value)">复制 Base64</button></div></div>
      <div style="margin-bottom:10px;"><div class="meta-label">3. 通用明文节点订阅：</div><div class="input-group"><input type="text" class="input-control" readonly id="extraPlainUrlInput" value="${escapeHtmlAttr(subUrl)}"><button class="btn btn-default" onclick="copyText(document.getElementById('extraPlainUrlInput').value)">复制明文</button></div></div>
      <button class="btn btn-default" onclick="copyExtraNodes()">一键复制全部 ${nodes.length} 个独立订阅节点</button>
    </div>

    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <span>独立节点明细预览 (<span id="extraListCount">${nodes.length}</span>)</span>
        <span id="extraProtoSummary" style="font-size:12px;font-weight:400;color:var(--el-text-secondary);">${escapeHtmlAttr(protoSummary)}</span>
      </div>
      <div style="margin-bottom:10px;"><input type="text" class="input-control" id="extraNodeFilter" placeholder="输入关键词或协议筛选节点（如 台湾 / vless / hy2）" oninput="filterExtraNodes()" style="width:100%;"></div>
      <div class="node-list" id="extraNodeList">${nodeRowsHtml}</div>
    </div>
  `;
}

/**
 * 渲染独立订阅 Tab 的前端交互 JS（嵌入控制台 <script> 标签）
 */
export function renderExtraTabScript() {
  return `
    let extraNodesCache = [];
    let extraLeftSec = Number(document.getElementById("extraCountdownBox")?.dataset?.sec || 0);
    let extraSchedOn = document.getElementById("extraCountdownBox")?.dataset?.enabled !== "0";
    function toggleExtraSchedule() {
      extraSchedOn = document.querySelector('input[name="extraSchedule"]:checked')?.value !== "0";
      const tEl = document.getElementById("extraTimeInput");
      if (tEl) { tEl.disabled = !extraSchedOn; tEl.style.opacity = extraSchedOn ? "1" : "0.55"; }
      const lEl = document.getElementById("extraNextLabel");
      if (lEl) lEl.innerText = extraSchedOn ? "下次定时 (" + (tEl?.value || "21:30") + ")" : "下次定时 (已关闭)";
      updateExtraCountdown();
    }
    function switchTab(tab) {
      const isExtra = tab === "extra";
      document.getElementById("tabPanelMain").style.display = isExtra ? "none" : "block";
      document.getElementById("tabPanelExtra").style.display = isExtra ? "block" : "none";
      document.getElementById("tabBtnMain").className = isExtra ? "tab-btn" : "tab-btn active";
      document.getElementById("tabBtnExtra").className = isExtra ? "tab-btn active" : "tab-btn";
      const u = new URL(window.location.href);
      if (isExtra) u.searchParams.set("tab", "extra"); else u.searchParams.delete("tab");
      window.history.replaceState({}, "", u.toString());
    }
    function updateExtraCountdown() {
      const el = document.getElementById("extraCountdownBox");
      if (!el) return;
      if (!extraSchedOn) { el.innerText = "仅手动拉取"; return; }
      if (extraLeftSec <= 0) { el.innerText = "待定时触发"; return; }
      const h = Math.floor(extraLeftSec / 3600), m = Math.floor((extraLeftSec % 3600) / 60), s = extraLeftSec % 60;
      el.innerText = (h > 0 ? h + "小时" : "") + String(m).padStart(2, "0") + "分" + String(s).padStart(2, "0") + "秒";
      extraLeftSec--;
    }
    updateExtraCountdown(); setInterval(updateExtraCountdown, 1000);
    const escHtml = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const getExtraForm = () => ({
      name: document.getElementById("extraNameInput").value.trim(),
      url: document.getElementById("extraUrlInput").value.trim(),
      scheduleEnabled: document.querySelector('input[name="extraSchedule"]:checked')?.value !== "0",
      scheduleTime: document.getElementById("extraTimeInput").value.trim() || "21:30",
      dateMode: document.querySelector('input[name="extraDateMode"]:checked')?.value || "auto",
      uaMode: document.querySelector('input[name="extraUaMode"]:checked')?.value || "auto",
      firstName: document.getElementById("extraFirstNameInput").value.trim(),
      prefix: document.getElementById("extraPrefixInput").value
    });
    function protoCls(p) {
      return ({ vmess: "tag-vmess", ss: "tag-ss", ssr: "tag-ss", wg: "tag-ss", wireguard: "tag-ss", amneziawg: "tag-ss", awg: "tag-ss", warp: "tag-ss", anytls: "tag-anytls", vless: "tag-vless", masque: "tag-vless", masq: "tag-vless", hysteria2: "tag-hy2", hy2: "tag-hy2", trojan: "tag-trojan", tuic: "tag-tuic" })[p] || "tag-other";
    }
    function renderExtraNodesDom(details, nodes) {
      extraNodesCache = nodes || [];
      document.getElementById("extraNodeCountVal").innerText = extraNodesCache.length + " 个";
      document.getElementById("extraListCount").innerText = String(extraNodesCache.length);
      const cnt = {};
      (details || []).forEach(it => { const k = (it.proto || "other").toUpperCase(); cnt[k] = (cnt[k] || 0) + 1; });
      document.getElementById("extraProtoSummary").innerText = Object.entries(cnt).map(([k, v]) => k + ": " + v).join(" · ") || "暂无节点";
      const box = document.getElementById("extraNodeList");
      if (!details || !details.length) { box.innerHTML = '<div style="padding:24px;text-align:center;color:var(--el-text-secondary);font-size:13px;">未解析到节点，请检查订阅链接</div>'; return; }
      box.innerHTML = details.map(it => {
        const p = (it.proto || "node").toLowerCase();
        return '<div class="node-item" data-search="' + escHtml(((it.name || "") + " " + p).toLowerCase()) + '"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:3px;"><div style="font-family:sans-serif;font-weight:600;color:var(--el-text-primary);"><span class="tag ' + protoCls(p) + '">' + escHtml(p.toUpperCase()) + '</span>' + escHtml(it.name) + '</div><button class="btn btn-default" style="padding:2px 8px;font-size:11px;flex:none;" onclick="copyText(this.dataset.uri)" data-uri="' + escHtml(it.uri) + '">复制</button></div><div style="color:var(--el-text-secondary);font-size:11px;">' + escHtml(it.uri) + '</div></div>';
      }).join("");
      filterExtraNodes();
    }
    function refreshExtraClientUrls(f) {
      const origin = window.location.origin, cur = new URL(window.location.href), q = new URLSearchParams();
      if (cur.searchParams.get("token")) q.set("token", cur.searchParams.get("token"));
      if (f.url) q.set("extra_url", f.url); if (f.name) q.set("extra_name", f.name);
      if (f.uaMode) q.set("extra_ua", f.uaMode); if (f.dateMode) q.set("extra_mode", f.dateMode);
      if (f.scheduleTime) q.set("extra_time", f.scheduleTime); q.set("extra_schedule", f.scheduleEnabled ? "1" : "0");
      if (f.firstName) q.set("first_name", f.firstName); if (f.prefix) q.set("prefix", f.prefix);
      const qs = q.toString() ? "?" + q.toString() : "", qB = new URLSearchParams(q); qB.set("b64", "1");
      document.getElementById("extraClashUrlInput").value = origin + "/extra/clash" + qs;
      document.getElementById("extraB64UrlInput").value = origin + "/extra/sub?" + qB.toString();
      document.getElementById("extraPlainUrlInput").value = origin + "/extra/sub" + qs;
    }
    async function testExtraSub() {
      const f = getExtraForm();
      showToast(f.url ? "正在手动拉取并解析节点..." : "正在使用 CF 环境变量拉取节点...");
      try {
        const u = new URL("/api/extra-preview", window.location.href);
        new URL(window.location.href).searchParams.forEach((v, k) => u.searchParams.set(k, v));
        const res = await fetch(u.toString(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...f, forceRefresh: true }) });
        const d = await res.json();
        const errEl = document.getElementById("extraErrorBox");
        if (d.error) { errEl.style.display = "block"; errEl.innerText = "拉取提示：" + d.error; } else { errEl.style.display = "none"; }
        document.getElementById("extraDateVal").innerText = (d.sourceDate || "-") + (d.isTodayLocked ? " (今日已锁定)" : (!d.scheduleEnabled ? " (手动模式)" : (d.isToday ? " (今日已获取)" : " (回退中)")));
        document.getElementById("extraUaVal").innerText = d.uaUsed || "-";
        document.getElementById("extraStatusMsgVal").innerText = d.statusMsg || "-";
        document.getElementById("extraTargetUrlVal").innerText = d.targetUrl || "-";
        document.getElementById("extraUserinfoVal").innerText = d.userinfo?.summaryText || "上游未返回流量/到期信息";
        extraSchedOn = d.scheduleEnabled !== false;
        if (d.timing) { document.getElementById("extraLastReqVal").innerText = d.timing.lastRequestTimeStr || "-"; document.getElementById("extraNextReqVal").innerText = d.timing.nextRequestTimeStr || "-"; extraLeftSec = Number(d.timing.countdownSeconds || 0); updateExtraCountdown(); }
        renderExtraNodesDom(d.nodeDetails || [], d.nodes || []);
        refreshExtraClientUrls(f);
        if (d.success) showToast("✓ 拉取成功，共解析 " + (d.nodes?.length || 0) + " 个节点");
      } catch (e) { alert("测试请求异常: " + e.message); }
    }
    function saveExtraLocalConfig() {
      const f = getExtraForm();
      try { localStorage.setItem("pf_extra", JSON.stringify(f)); showToast("✓ 已保存至本地浏览器 (后台变量请在 CF 设置)"); } catch (e) { alert("保存失败: " + e.message); }
    }
    function applyExtraToUrl() {
      const f = getExtraForm(), u = new URL(window.location.href);
      u.searchParams.set("tab", "extra");
      const setOrDel = (k, v) => v ? u.searchParams.set(k, v) : u.searchParams.delete(k);
      setOrDel("extra_url", f.url); setOrDel("extra_name", f.name); setOrDel("extra_time", f.scheduleTime);
      setOrDel("extra_schedule", f.scheduleEnabled ? "1" : "0"); setOrDel("extra_mode", f.dateMode);
      setOrDel("extra_ua", f.uaMode); setOrDel("extra_first_name", f.firstName); setOrDel("extra_prefix", f.prefix);
      window.location.href = u.toString();
    }
    function filterExtraNodes() {
      const kw = (document.getElementById("extraNodeFilter")?.value || "").trim().toLowerCase();
      document.querySelectorAll("#extraNodeList .node-item").forEach(el => { el.style.display = (!kw || (el.dataset.search || "").includes(kw)) ? "block" : "none"; });
    }
    function copyExtraNodes() {
      if (extraNodesCache.length) return copyText(extraNodesCache.join("\\n"));
      const arr = Array.from(document.querySelectorAll("#extraNodeList button[data-uri]")).map(b => b.dataset.uri);
      if (!arr.length) return alert("当前无节点可复制");
      copyText(arr.join("\\n"));
    }
    try {
      const ex = JSON.parse(localStorage.getItem("pf_extra") || "{}");
      if (ex.url && !document.getElementById("extraUrlInput").value) document.getElementById("extraUrlInput").value = ex.url;
      if (ex.name && document.getElementById("extraNameInput").value === "HOS WARP") document.getElementById("extraNameInput").value = ex.name;
      if (ex.scheduleTime && document.getElementById("extraTimeInput").value === "21:30") document.getElementById("extraTimeInput").value = ex.scheduleTime;
      if (ex.scheduleEnabled !== undefined) {
        const rd = document.querySelector('input[name="extraSchedule"][value="' + (ex.scheduleEnabled ? "1" : "0") + '"]');
        if (rd) { rd.checked = true; toggleExtraSchedule(); }
      }
      if (ex.firstName && !document.getElementById("extraFirstNameInput").value) document.getElementById("extraFirstNameInput").value = ex.firstName;
      if (ex.prefix && !document.getElementById("extraPrefixInput").value) document.getElementById("extraPrefixInput").value = ex.prefix;
    } catch (e) {}
  `;
}
