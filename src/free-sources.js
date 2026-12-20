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
 * 获取当前模式启用的免费源渠道列表 (all | datiya | v2clash)
 */
export function getActiveFreeProviders(providerMode = "all") {
  const mode = String(providerMode || "all").toLowerCase();
  if (mode === "datiya") return FREE_SOURCE_PROVIDERS.filter(p => p.id === "datiya");
  if (mode === "v2clash") return FREE_SOURCE_PROVIDERS.filter(p => p.id === "v2clash");
  return FREE_SOURCE_PROVIDERS;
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
    return `<div style="font-size: 13px; color: var(--el-text-regular); font-family: monospace; word-break: break-all; margin-top: 4px;">${fallbackTargetUrl}</div>`;
  }
  return providerSources.map(s => {
    const tagColor = s.isToday ? "color:#67c23a;" : "color:#e6a23c;";
    const statusText = s.isToday ? "今日" : "回退";
    return `<div style="font-size:12px;color:var(--el-text-regular);font-family:monospace;word-break:break-all;margin-top:4px;"><strong style="${tagColor}">[${s.name} · ${s.date}${statusText} · ${s.nodeCount}个]</strong> ${s.targetUrl}</div>`;
  }).join("");
}
