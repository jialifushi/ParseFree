/**
 * 每日免费源规则注册与多渠道聚合模块
 * 1. Datiya:  https://free.datiya.com/uploads/{YYYYMMDD}-{clash.yaml|v2ray.txt}
 * 2. V2Clash: https://v2clash.blog/Link/{YYYYMMDD}-{clash.yaml|v2ray.txt}
 */

import { parseSubscription } from "./parser.js";
import { formatDate } from "./utils.js";

export const FREE_SOURCE_PROVIDERS = [
  {
    id: "datiya",
    name: "Datiya",
    buildUrl(dateStr, type = "clash") {
      const ext = String(type).toLowerCase() === "v2ray" ? "v2ray.txt" : "clash.yaml";
      return `https://free.datiya.com/uploads/${dateStr}-${ext}`;
    }
  },
  {
    id: "v2clash",
    name: "V2Clash",
    buildUrl(dateStr, type = "clash") {
      const ext = String(type).toLowerCase() === "v2ray" ? "v2ray.txt" : "clash.yaml";
      return `https://v2clash.blog/Link/${dateStr}-${ext}`;
    }
  }
];

/**
 * 解析勾选的免费源渠道 ID 列表（支持 "all" / "none" / "datiya,v2clash"）
 */
export function parseSelectedFreeProviders(providerParam = "all") {
  const raw = String(providerParam ?? "all").trim().toLowerCase();
  if (raw === "none" || raw === "off" || raw === "disabled" || raw === "0") return [];
  const allIds = FREE_SOURCE_PROVIDERS.map(p => p.id);
  if (raw === "" || raw === "all") return allIds;
  const valid = [...new Set(raw.split(",").map(s => s.trim()).filter(id => allIds.includes(id)))];
  return valid.length > 0 ? valid : allIds;
}

/**
 * 将已勾选渠道 ID 数组规范化为 URL / 环境变量参数
 */
export function normalizeProviderParam(selectedIds = []) {
  if (!Array.isArray(selectedIds) || selectedIds.length === 0) return "none";
  if (selectedIds.length >= FREE_SOURCE_PROVIDERS.length) return "all";
  return selectedIds.join(",");
}

/**
 * 获取当前模式启用的免费源渠道列表 (all | none | datiya,v2clash)
 */
export function getActiveFreeProviders(providerMode = "all") {
  const ids = parseSelectedFreeProviders(providerMode);
  return FREE_SOURCE_PROVIDERS.filter(p => ids.includes(p.id));
}

/**
 * 按渠道 ID、日期和类型生成免费源订阅地址
 */
export function buildProviderSourceUrl(dateStr, type = "clash", providerId = "datiya") {
  const target = FREE_SOURCE_PROVIDERS.find(p => p.id === String(providerId || "datiya").toLowerCase()) || FREE_SOURCE_PROVIDERS[0];
  return target.buildUrl(dateStr, type);
}

/**
 * 探测单个免费源渠道（今日优先，未发布时自动向前回退最多 maxFallbackDays 天）
 */
export async function probeFreeProvider({ provider, todayStr, bjNow, candidateTypes = ["clash"], fetchFn, maxFallbackDays = 7 }) {
  for (let offset = 0; offset <= maxFallbackDays; offset++) {
    const probeDateStr = offset === 0 ? todayStr : formatDate(new Date(bjNow.getTime() - offset * 86400000));
    for (const cType of candidateTypes) {
      const url = provider.buildUrl(probeDateStr, cType);
      const content = await fetchFn(url);
      if (content) {
        return {
          ok: true,
          id: provider.id,
          name: provider.name,
          date: probeDateStr,
          isToday: offset === 0,
          targetUrl: url,
          content,
          matchedType: cType
        };
      }
    }
  }
  return { ok: false, id: provider.id, name: provider.name, date: "", isToday: false, targetUrl: "", content: "" };
}

/**
 * 合并多个已命中免费源的节点并按完整 URI 去重（保留渠道优先级顺序）
 */
export function mergeMainSourceNodes(providerResults = []) {
  const nodes = [];
  const seen = new Set();
  const providerSources = [];

  for (const r of providerResults) {
    if (!r || !r.ok || !r.content) continue;
    const parsed = parseSubscription(r.content);
    const srcNodes = [];
    const srcSeen = new Set();
    for (const uri of parsed) {
      if (!srcSeen.has(uri)) {
        srcSeen.add(uri);
        srcNodes.push(uri);
      }
      if (!seen.has(uri)) {
        seen.add(uri);
        nodes.push(uri);
      }
    }
    providerSources.push({
      id: r.id,
      name: r.name,
      date: r.date,
      isToday: Boolean(r.isToday),
      targetUrl: r.targetUrl,
      nodeCount: srcNodes.length,
      rawCount: parsed.length,
      nodes: srcNodes
    });
  }
  return { nodes, providerSources };
}

function escMainAttr(str = "") { return String(str).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

function getMainProtoTagClass(proto = "") {
  const p = String(proto || "").toLowerCase();
  if (p === "vmess") return "tag-vmess";
  if (["ss", "ssr", "wg", "wireguard", "amneziawg", "awg", "warp"].includes(p)) return "tag-ss";
  if (p === "anytls") return "tag-anytls";
  if (["vless", "masque", "masq"].includes(p)) return "tag-vless";
  if (p === "hysteria2" || p === "hy2") return "tag-hy2";
  if (p === "trojan") return "tag-trojan";
  return p === "tuic" ? "tag-tuic" : "tag-other";
}

function buildMainPreviewSources(nodes = [], providerSources = []) {
  const list = Array.isArray(providerSources) ? providerSources : [];
  if (list.length > 0) return list.map(s => { const sn = Array.isArray(s.nodes) ? s.nodes : []; return { id: s.id || "source", name: s.name || s.id || "免费源", date: s.date || "", isToday: Boolean(s.isToday), targetUrl: s.targetUrl || "", nodeCount: sn.length, nodes: sn }; });
  const all = Array.isArray(nodes) ? nodes : [];
  return all.length > 0 ? [{ id: "manual", name: "手动指定源", date: "", isToday: true, targetUrl: "", nodeCount: all.length, nodes: all }] : [];
}

/**
 * 渲染主订阅「节点明细预览」卡片（按免费源独立切换，默认展示首个源）
 */
export function renderMainNodePreviewCardHtml(nodes = [], providerSources = [], isDisabled = false) {
  const sources = isDisabled ? [] : buildMainPreviewSources(nodes, providerSources);
  const first = sources[0] || null;
  const firstNodes = first ? first.nodes : [];
  const tabsHtml = sources.length > 0
    ? sources.map((s, i) => `<button type="button" class="${i === 0 ? "btn btn-primary" : "btn btn-default"}" data-main-src-idx="${i}" style="padding:4px 10px;font-size:12px;" onclick="selectMainSource(${i})">${escMainAttr(s.name)} (${s.nodeCount})</button>`).join("")
    : "";
  const metaHtml = first
    ? `<strong>当前查看：</strong>${escMainAttr(first.name)}${first.date ? ` · 日期: ${escMainAttr(first.date)}${first.isToday ? " (今日)" : " (回退)"}` : ""}${first.targetUrl ? ` · 地址: <code>${escMainAttr(first.targetUrl)}</code>` : ""}`
    : "";
  const listHtml = firstNodes.length > 0
    ? firstNodes.map(n => {
      const proto = (n.split("://")[0] || "node").toLowerCase();
      return `<div class="node-item" data-search="${escMainAttr(n.toLowerCase())}"><span class="tag ${getMainProtoTagClass(proto)}">${escMainAttr(proto.toUpperCase())}</span>${escMainAttr(n)}</div>`;
    }).join("")
    : `<div style="padding:24px;text-align:center;color:var(--el-text-secondary);font-size:13px;">${isDisabled ? "已取消拉取（未勾选任何免费订阅源）" : "当前源暂无可预览节点"}</div>`;

  return `<div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <span>节点明细预览<span id="mainActiveSourceName">${first ? ` · ${escMainAttr(first.name)}` : ""}</span> (<span id="mainListCount">${firstNodes.length}</span>)</span>
        <button type="button" class="btn btn-default" id="mainCopySourceBtn" style="padding:4px 10px;font-size:12px;" onclick="copyMainActiveNodes()">复制当前源 ${firstNodes.length} 个节点</button>
      </div>
      <div id="mainSourceTabs" style="${sources.length > 0 ? "display:flex;" : "display:none;"}flex-wrap:wrap;gap:6px;margin-bottom:10px;">${tabsHtml}</div>
      <div id="mainSourceMeta" style="${metaHtml ? "display:block;" : "display:none;"}font-size:12px;color:var(--el-text-secondary);margin-bottom:8px;padding:6px 10px;background:#f5f7fa;border:1px solid var(--el-border-light);border-radius:4px;word-break:break-all;">${metaHtml}</div>
      <div style="margin-bottom:10px;"><input type="text" class="input-control" id="mainNodeFilter" placeholder="输入关键词或协议筛选当前免费源节点" oninput="filterMainNodes()" style="width:100%;"></div>
      <div class="node-list" id="mainNodeList">${listHtml}</div>
    </div>`;
}

/**
 * 渲染主订阅按源切换节点明细的前端脚本
 */
export function renderMainPreviewScript(nodes = [], providerSources = []) {
  const safeSources = JSON.stringify(buildMainPreviewSources(nodes, providerSources)).replace(/</g, "\\u003c");
  return `
    const mainPreviewSources = ${safeSources};
    let activeMainSourceIdx = 0;
    const mainEscHtml = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const mainProtoCls = (p) => ({ vmess: "tag-vmess", ss: "tag-ss", ssr: "tag-ss", wg: "tag-ss", wireguard: "tag-ss", amneziawg: "tag-ss", awg: "tag-ss", warp: "tag-ss", anytls: "tag-anytls", vless: "tag-vless", masque: "tag-vless", masq: "tag-vless", hysteria2: "tag-hy2", hy2: "tag-hy2", trojan: "tag-trojan", tuic: "tag-tuic" })[p] || "tag-other";
    function filterMainNodes() {
      const kw = (document.getElementById("mainNodeFilter")?.value || "").trim().toLowerCase();
      document.querySelectorAll("#mainNodeList .node-item").forEach(el => {
        el.style.display = (!kw || (el.dataset.search || "").includes(kw)) ? "block" : "none";
      });
    }
    function renderMainNodesDom() {
      const cur = mainPreviewSources[activeMainSourceIdx] || null;
      const list = cur && Array.isArray(cur.nodes) ? cur.nodes : [];
      const tabs = document.querySelectorAll("#mainSourceTabs button[data-main-src-idx]");
      tabs.forEach(btn => { btn.className = Number(btn.dataset.mainSrcIdx) === activeMainSourceIdx ? "btn btn-primary" : "btn btn-default"; });
      const nameEl = document.getElementById("mainActiveSourceName"); if (nameEl) nameEl.innerText = cur ? (" · " + cur.name) : "";
      const cntEl = document.getElementById("mainListCount"); if (cntEl) cntEl.innerText = String(list.length);
      const cpBtn = document.getElementById("mainCopySourceBtn"); if (cpBtn) cpBtn.innerText = "复制当前源 " + list.length + " 个节点";
      const metaEl = document.getElementById("mainSourceMeta");
      if (metaEl) {
        if (cur) {
          metaEl.style.display = "block";
          metaEl.innerHTML = "<strong>当前查看：</strong>" + mainEscHtml(cur.name)
            + (cur.date ? " · 日期: " + mainEscHtml(cur.date) + (cur.isToday ? " (今日)" : " (回退)") : "")
            + (cur.targetUrl ? " · 地址: <code>" + mainEscHtml(cur.targetUrl) + "</code>" : "");
        } else { metaEl.style.display = "none"; metaEl.innerHTML = ""; }
      }
      const box = document.getElementById("mainNodeList");
      if (box) {
        box.innerHTML = list.length
          ? list.map(n => { const p = (n.split("://")[0] || "node").toLowerCase(); return '<div class="node-item" data-search="' + mainEscHtml(n.toLowerCase()) + '"><span class="tag ' + mainProtoCls(p) + '">' + mainEscHtml(p.toUpperCase()) + '</span>' + mainEscHtml(n) + '</div>'; }).join("")
          : '<div style="padding:24px;text-align:center;color:var(--el-text-secondary);font-size:13px;">当前源暂无可预览节点</div>';
        filterMainNodes();
      }
    }
    function selectMainSource(idx) {
      activeMainSourceIdx = Number(idx);
      if (activeMainSourceIdx < 0 || activeMainSourceIdx >= mainPreviewSources.length) activeMainSourceIdx = 0;
      renderMainNodesDom();
    }
    function copyMainActiveNodes() {
      const cur = mainPreviewSources[activeMainSourceIdx] || null;
      const list = cur && Array.isArray(cur.nodes) ? cur.nodes : [];
      if (!list.length) return alert("当前源无节点可复制");
      copyText(list.join("\\n"));
    }
  `;
}

/**
 * 渲染主订阅状态卡片中的多渠道来源摘要 HTML
 */
export function renderMainProviderSummaryHtml(providerSources = [], fallbackTargetUrl = "") {
  if (!Array.isArray(providerSources) || providerSources.length === 0) {
    return `<div style="font-size: 13px; color: var(--el-text-regular); font-family: monospace; word-break: break-all; margin-top: 4px;">${fallbackTargetUrl || "已取消拉取（未勾选任何免费订阅源）"}</div>`;
  }
  return providerSources.map(s => {
    const tagColor = s.isToday ? "color:#67c23a;" : "color:#e6a23c;";
    const statusText = s.isToday ? "今日" : "回退";
    return `<div style="font-size:12px;color:var(--el-text-regular);font-family:monospace;word-break:break-all;margin-top:4px;"><strong style="${tagColor}">[${s.name} · ${s.date}${statusText} · ${s.nodeCount}个]</strong> ${s.targetUrl}</div>`;
  }).join("");
}

/**
 * 渲染每日免费源可视化清单与多选勾选框（全不选表示取消拉取，至少勾选一个才生效）
 */
export function renderFreeProviderChecklistHtml(selectedIds = [], type = "clash", providerSources = []) {
  const sel = Array.isArray(selectedIds) ? selectedIds : [];
  const rows = FREE_SOURCE_PROVIDERS.map(p => {
    const checked = sel.includes(p.id);
    const hit = (Array.isArray(providerSources) ? providerSources : []).find(s => s.id === p.id);
    const tpl = p.buildUrl("{YYYYMMDD}", type);
    const badge = hit
      ? `<span style="font-size:11px;padding:1px 6px;border-radius:3px;background:${hit.isToday ? "#f0f9eb;color:#67c23a;border:1px solid #e1f3d8" : "#fdf6ec;color:#e6a23c;border:1px solid #faecd8"};">${hit.date}${hit.isToday ? " 今日" : " 回退"} · ${hit.nodeCount}个</span>`
      : `<span style="font-size:11px;padding:1px 6px;border-radius:3px;background:#f4f4f5;color:#909399;border:1px solid #e9e9eb;">${checked ? "待拉取" : "未勾选"}</span>`;
    return `<label style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 10px;border:1px solid var(--el-border-light);border-radius:4px;background:#fafafa;cursor:pointer;margin-bottom:6px;flex-wrap:wrap;"><span style="display:inline-flex;align-items:center;gap:8px;font-size:13px;"><input type="checkbox" name="freeProviderChk" value="${p.id}" ${checked ? "checked" : ""} onchange="updateFreeProviderTip()"><strong>${p.name}</strong><span style="font-size:11px;color:var(--el-text-secondary);font-family:monospace;word-break:break-all;">${tpl}</span></span>${badge}</label>`;
  }).join("");
  const tipHtml = sel.length === 0
    ? `⚠ 当前未勾选任何订阅源（已取消拉取），请至少勾选 1 个订阅源才会生效拉取规则`
    : `✓ 当前已勾选 ${sel.length} 个订阅源，点击【应用勾选源】即可按所选规则拉取（后台取消可设 <code>FREE_SOURCE_PROVIDER=none</code>）`;
  const tipStyle = sel.length === 0
    ? "background:#fef0f0;border:1px solid #fde2e2;color:#f56c6c;"
    : "background:#f0f9eb;border:1px solid #e1f3d8;color:#67c23a;";
  return `<div style="margin-bottom:14px;">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
      <span style="font-size:13px;font-weight:600;">免费订阅源（勾选生效，全不勾选则取消拉取）：</span>
      <span style="display:inline-flex;gap:6px;">
        <button type="button" class="btn btn-primary" style="padding:3px 10px;font-size:12px;" onclick="applyFreeProviders()">应用勾选源</button>
        <button type="button" class="btn btn-default" style="padding:3px 10px;font-size:12px;" onclick="setAllFreeProviders(true)">全选</button>
        <button type="button" class="btn btn-default" style="padding:3px 10px;font-size:12px;" onclick="setAllFreeProviders(false)">全不选</button>
      </span>
    </div>
    ${rows}
    <div id="freeProviderTip" style="${tipStyle}border-radius:4px;padding:6px 10px;font-size:12px;">${tipHtml}</div>
  </div>`;
}
