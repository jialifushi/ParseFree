/**
 * 订阅源与每日更新状态管理模块
 * 支持自动日期递增、失败重试间隔退避、失败期间自动回退最新有效数据与成功后锁定停止机制
 */

import { getBeijingDate, formatDate, DEFAULT_BASE_URL, formatBeijingDateTime, computeTimingMeta } from "./utils.js";
import { getActiveFreeProviders, parseSelectedFreeProviders, normalizeProviderParam, buildProviderSourceUrl, probeFreeProvider, mergeMainSourceNodes } from "./free-sources.js";
import { sendSuccessPush, sendAlertPush } from "./bark.js";

export const DEFAULT_RETRY_INTERVAL_MINUTES = 10;

// 内存中记录的最新状态缓存
let memoryState = {
  date: "", type: "clash", provider: "all", isTodayReady: false, targetUrl: "", content: "",
  parsedNodes: [], providerSources: [], lastSuccessTime: 0, lastFailedTime: 0, lastRequestTime: 0,
  dataVersion: 1, lastNotifiedSuccessDate: "", lastAlertSlots: []
};

export const getCacheVersion = () => memoryState.dataVersion || 1;
export const bumpCacheVersion = () => (memoryState.dataVersion = Date.now());

export async function isAlreadyNotified(tag, ttl = 86400) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  if (!cache) return false;
  try {
    const req = new Request(`https://parsefree.internal/${tag}`);
    const hit = await cache.match(req);
    if (hit) return true;
    await cache.put(req, new Response("1", { headers: { "Cache-Control": `public, max-age=${ttl}` } }));
  } catch (e) {}
  return false;
}

function buildReturnData(result, retryCooldownMs) {
  const nowMs = Date.now();
  memoryState.lastRequestTime = nowMs;
  const timing = computeTimingMeta({
    isSuccess: Boolean(result.isToday || result.mode === "manual"),
    lastFailedTime: memoryState.lastFailedTime,
    retryCooldownMs,
    nowMs
  });
  return {
    ...result, lastRequestTime: nowMs, lastRequestTimeStr: formatBeijingDateTime(nowMs),
    nextRequestTime: timing.nextRequestTime, nextRequestTimeStr: timing.nextRequestTimeStr, countdownSeconds: timing.countdownSeconds
  };
}

export function buildSourceUrl(dateStr, type = "clash", baseUrl = DEFAULT_BASE_URL) {
  if (String(baseUrl || "").includes("v2clash.blog")) return buildProviderSourceUrl(dateStr, type, "v2clash");
  if (!baseUrl || baseUrl === DEFAULT_BASE_URL) return buildProviderSourceUrl(dateStr, type, "datiya");
  const ext = type.toLowerCase() === "v2ray" ? "v2ray.txt" : "clash.yaml";
  return `${baseUrl}/uploads/${dateStr}-${ext}`;
}

export async function getSavedConfig(env = {}) {
  let s = {};
  const kv = env.PARSEFREE_KV || env.KV;
  if (kv && typeof kv.get === "function") {
    try { s = (await kv.get("PARSEFREE_CONFIG", { type: "json" })) || {}; } catch (e) {}
  }
  return {
    mode: s.mode || env.SOURCE_MODE || "auto",
    type: s.type || env.SOURCE_TYPE || "clash",
    provider: String(s.provider || env.FREE_SOURCE_PROVIDER || "all").toLowerCase(),
    manualUrl: s.manualUrl || env.CUSTOM_SOURCE_URL || "",
    retryInterval: Number(s.retryInterval || env.RETRY_INTERVAL_MINUTES) || DEFAULT_RETRY_INTERVAL_MINUTES,
    barkServer: s.barkServer || env.BARK_SERVER || "",
    barkKey: s.barkKey || env.BARK_KEY || "",
    notifySuccess: s.notifySuccess !== undefined ? Boolean(s.notifySuccess) : (env.BARK_NOTIFY_SUCCESS !== "0"),
    notifyAlert: s.notifyAlert !== undefined ? Boolean(s.notifyAlert) : (env.BARK_NOTIFY_ALERT !== "0"),
    notifyDevice: s.notifyDevice !== undefined ? Boolean(s.notifyDevice) : (env.BARK_NOTIFY_DEVICE !== "0"),
    extraSubs: Array.isArray(s.extraSubs) ? s.extraSubs : null,
    deletedExtraIds: Array.isArray(s.deletedExtraIds) ? s.deletedExtraIds : []
  };
}

export async function saveConfig(env = {}, newConfig = {}) {
  const kv = env.PARSEFREE_KV || env.KV;
  if (kv && typeof kv.put === "function") {
    const current = await getSavedConfig(env);
    const updated = { ...current, ...newConfig };
    await kv.put("PARSEFREE_CONFIG", JSON.stringify(updated));
    return { success: true, kvBound: true, config: updated };
  }
  return { success: true, kvBound: false, message: "本地已保存，全局建议配置在CF环境变量" };
}

async function fetchValidContent(url) {
  try {
    const res = await fetch(url, { headers: { "User-Agent": "ClashforWindows/0.20.39", "Accept": "*/*" } });
    if (res.ok) {
      const text = await res.text();
      if (text && text.trim().length > 50) return text;
    }
  } catch (err) {}
  return null;
}

/**
 * 智能解析订阅数据（状态机）
 * 每天00点后自动递增，失败按设定间隔重试，失败期间自动回退最新可用数据，成功后立刻停止探测
 */
export async function resolveSubscriptionData({
  requestedSource = "", requestedType = "", requestedProvider = "", requestedInterval = null,
  forceRefresh = false, env = {}, ctx = null, triggerSource = "订阅拉取触发"
}) {
  const savedConfig = await getSavedConfig(env);
  const type = (requestedType || savedConfig.type || "clash").toLowerCase();
  const rawProvider = requestedProvider !== "" ? requestedProvider : savedConfig.provider;
  const selectedProviders = parseSelectedFreeProviders(rawProvider);
  const provider = normalizeProviderParam(selectedProviders);
  const manualUrl = requestedSource || (savedConfig.mode === "manual" ? savedConfig.manualUrl : "");
  const retryMinutes = Math.max(1, Number(requestedInterval) || savedConfig.retryInterval || DEFAULT_RETRY_INTERVAL_MINUTES);
  const retryCooldownMs = retryMinutes * 60 * 1000;

  // 1. 手动模式：直接使用指定地址
  if (manualUrl) {
    const res = await fetch(manualUrl, { headers: { "User-Agent": "ClashforWindows/0.20.39", "Accept": "*/*" } });
    if (!res.ok) throw new Error(`手动源获取失败 [HTTP ${res.status}]: ${manualUrl}`);
    const content = await res.text(), dateMatch = manualUrl.match(/(\d{8})/);
    return buildReturnData({ content, parsedNodes: null, targetUrl: manualUrl, sourceDate: dateMatch ? dateMatch[1] : "manual", isToday: true, isDisabled: false, mode: "manual", type, provider: "manual", selectedProviders, providerSources: [], retryMinutes }, retryCooldownMs);
  }

  // 1.5 全不勾选订阅源 -> 取消拉取（不发起任何上游请求）
  if (selectedProviders.length === 0) {
    return {
      content: "", parsedNodes: [], targetUrl: "", sourceDate: "", isToday: false, isDisabled: true,
      mode: "auto", type, provider: "none", selectedProviders: [], providerSources: [], retryMinutes,
      statusMsg: "已取消拉取（未勾选任何免费订阅源）",
      lastRequestTime: 0, lastRequestTimeStr: "-", nextRequestTime: 0, nextRequestTimeStr: "已取消拉取", countdownSeconds: 0
    };
  }

  // 2. 自动模式：基于北京时间 (UTC+8) 的日期自动递增，支持 Datiya + V2Clash 双源聚合与 7 天回退
  const bjNow = getBeijingDate(), todayStr = formatDate(bjNow);
  if (!forceRefresh && memoryState.isTodayReady && memoryState.date === todayStr && memoryState.type === type && memoryState.provider === provider && memoryState.content) {
    return buildReturnData({
      content: memoryState.content, parsedNodes: memoryState.parsedNodes, targetUrl: memoryState.targetUrl,
      sourceDate: memoryState.date, isToday: true, isDisabled: false, mode: "auto", type, provider, selectedProviders, providerSources: memoryState.providerSources, retryMinutes,
      statusMsg: "今日数据已锁定 (停止探测)"
    }, retryCooldownMs);
  }

  const timeSinceLastFail = Date.now() - memoryState.lastFailedTime;
  if (!forceRefresh && memoryState.lastFailedTime > 0 && timeSinceLastFail < retryCooldownMs && memoryState.content && memoryState.type === type && memoryState.provider === provider) {
    const waitSeconds = Math.ceil((retryCooldownMs - timeSinceLastFail) / 1000);
    return buildReturnData({
      content: memoryState.content, parsedNodes: memoryState.parsedNodes, targetUrl: memoryState.targetUrl,
      sourceDate: memoryState.date, isToday: false, isDisabled: false, mode: "auto", type, provider, selectedProviders, providerSources: memoryState.providerSources, retryMinutes, isCoolingDown: true,
      statusMsg: `今日源待发布，冷却重试中 (已回退，${waitSeconds} 秒后允许再次探测)`
    }, retryCooldownMs);
  }

  // C. 并发探测启用的全部免费源渠道（每个渠道独立尝试今日 + 前 7 日回退）
  const candidateTypes = type === "v2ray" ? ["v2ray", "clash"] : ["clash"];
  const activeProviders = getActiveFreeProviders(provider);
  const probeResults = await Promise.all(activeProviders.map(p => probeFreeProvider({ provider: p, todayStr, bjNow, candidateTypes, fetchFn: fetchValidContent, maxFallbackDays: 7 })));
  const okResults = probeResults.filter(r => r.ok);

  if (okResults.length > 0) {
    const { nodes: mergedNodes, providerSources } = mergeMainSourceNodes(okResults);
    const latestDate = okResults.map(r => r.date).sort().pop() || todayStr;
    const hasToday = okResults.some(r => r.isToday);
    const combinedTargetUrl = okResults.map(r => r.targetUrl).join(" | ");
    const summaryParts = providerSources.map(s => `${s.name}(${s.date}${s.isToday ? "" : "回退"}:${s.nodeCount}个)`).join(" + ");
    const statusMsg = hasToday ? `今日已更新 · ${summaryParts}` : `自动回退中 · ${summaryParts}`;
    memoryState = {
      date: latestDate, type, provider, isTodayReady: hasToday, targetUrl: combinedTargetUrl, content: okResults[0].content,
      parsedNodes: mergedNodes, providerSources, lastSuccessTime: Date.now(), lastFailedTime: hasToday ? 0 : Date.now(), lastRequestTime: Date.now(),
      dataVersion: memoryState.dataVersion || 1, lastNotifiedSuccessDate: memoryState.lastNotifiedSuccessDate, lastAlertSlots: memoryState.lastAlertSlots
    };
    if (hasToday) {
      bumpCacheVersion();
      if (memoryState.lastNotifiedSuccessDate !== todayStr) {
        memoryState.lastNotifiedSuccessDate = todayStr;
        if (!(await isAlreadyNotified(`success-${todayStr}`, 86400))) {
          const p = sendSuccessPush({ todayStr, sourceType: `${provider}/${type}`, triggerSource, env, savedConfig });
          if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p); else await p;
        }
      }
    }
    return buildReturnData({ content: okResults[0].content, parsedNodes: mergedNodes, targetUrl: combinedTargetUrl, sourceDate: latestDate, isToday: hasToday, isDisabled: false, mode: "auto", type, provider, selectedProviders, providerSources, retryMinutes, statusMsg }, retryCooldownMs);
  }

  // D. 全部渠道探测均失败 -> 记录失败时间戳并回退内存历史缓存
  memoryState.lastFailedTime = Date.now();
  if (memoryState.content && memoryState.type === type) {
    return buildReturnData({
      content: memoryState.content, parsedNodes: memoryState.parsedNodes, targetUrl: memoryState.targetUrl,
      sourceDate: memoryState.date, isToday: false, isDisabled: false, mode: "auto", type, provider, selectedProviders, providerSources: memoryState.providerSources, retryMinutes,
      statusMsg: `今日数据尚未上传，已自动回退使用 ${memoryState.date} 数据`
    }, retryCooldownMs);
  }
  throw new Error(`无法获取可用节点数据，探测今日 [${todayStr}] 及前 7 日源 (${activeProviders.map(p => p.name).join("/")}) 均无有效响应。`);
}

/**
 * 定时任务 (Cron Trigger) 处理函数
 * 遵循重试间隔限制，今日一旦成功获取立即停止探测
 * 支持 09:00 / 12:00 / 18:00 固定时段未发布告警推送
 */
export async function handleScheduledTask(env = {}, ctx = null) {
  const bjNow = getBeijingDate();
  const todayStr = formatDate(bjNow);
  const bjHour = bjNow.getHours();
  const savedConfig = await getSavedConfig(env);
  if (parseSelectedFreeProviders(savedConfig.provider).length === 0) {
    return { success: true, skipped: true, disabled: true, message: "主订阅已取消拉取（未勾选任何免费源）" };
  }

  let data = null;
  try {
    data = await resolveSubscriptionData({ forceRefresh: true, env, ctx, triggerSource: "定时巡检" });
  } catch (err) {
    console.warn(`[Cron] 探测今日源异常:`, err.message);
  }

  if (data && data.isToday) {
    const already = await isAlreadyNotified(`success-${todayStr}`, 86400);
    if (!already) {
      const p = sendSuccessPush({ todayStr, sourceType: data.type || savedConfig.type || "clash", triggerSource: "定时巡检", env, savedConfig });
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p); else await p;
    }
    return { success: true, isToday: true, date: todayStr, message: `今日新源已锁定 [${todayStr}]` };
  }

  if ([9, 12, 18].includes(bjHour)) {
    const already = await isAlreadyNotified(`alert-${todayStr}-${bjHour}`, 7200);
    if (!already) {
      const p = sendAlertPush({
        hour: bjHour, todayStr, fallbackDate: (data && data.sourceDate) || memoryState.date || "最新有效",
        retryMinutes: savedConfig.retryInterval, env, savedConfig
      });
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p); else await p;
    }
  }
  return { success: true, isToday: false, date: (data && data.sourceDate) || memoryState.date, message: "今日新源待发布，已回退数据" };
}
