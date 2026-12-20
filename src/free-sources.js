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
    let added = 0;
    for (const uri of parsed) {
      if (!seen.has(uri)) {
        seen.add(uri);
        nodes.push(uri);
        added++;
      }
    }
    providerSources.push({
      id: r.id,
      name: r.name,
      date: r.date,
      isToday: Boolean(r.isToday),
      targetUrl: r.targetUrl,
      nodeCount: added,
      rawCount: parsed.length
    });
  }
  return { nodes, providerSources };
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
