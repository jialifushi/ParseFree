/**
 * 独立定时订阅源管理模块 (多订阅 Map 状态机 + 单订阅内多行链接并发拉取)
 * 支持动态日期模板、7天自动回退、UA 自适应降级、每日定时锁定 / 纯手动模式与免 KV Edge Cache 持久化
 */

import { getBeijingDate, formatDate, formatBeijingDateTime, parseTimeHm, computeDailyTargetMeta, parseSubscriptionUserinfo } from "./utils.js";
import { parseSubscription } from "./parser.js";
import { getSavedConfig, isAlreadyNotified } from "./manager.js";
import { sendExtraSuccessPush, sendExtraAlertPush } from "./bark.js";
import { DEFAULT_EXTRA_TIME, DEFAULT_EXTRA_NAME, DEFAULT_EXTRA_RETRY_MINUTES, parseExtraBool, listExtraConfigs, findExtraConfigById, findExactExtraConfigById, parseExtraUrlLines } from "./extra-registry.js";

export const EXTRA_UA_MAP = {
  mihomo: "clash-verge/v2.2.3 mihomo/1.19.2",
  shadowrocket: "Shadowrocket/2100 CFNetwork/1408.0.4 Darwin/22.5.0",
  clashmeta: "ClashMetaForAndroid/2.11.5"
};

const extraStateMap = new Map();
let extraGlobalVersion = 1;
export const getExtraCacheVersion = () => extraGlobalVersion;
export const bumpExtraCacheVersion = () => (extraGlobalVersion = Date.now());

function setExtraMemoryState(urlKey, state) {
  if (!urlKey) return;
  extraStateMap.set(urlKey, state);
  if (extraStateMap.size > 30) { const oldest = extraStateMap.keys().next().value; if (oldest) extraStateMap.delete(oldest); }
}

function buildExtraUrlKey(url = "", uaMode = "auto", dateMode = "auto") {
  const raw = `${url}|${uaMode}|${dateMode}`;
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) { h ^= raw.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16);
}

/** 兼容单订阅配置读取入口 */
export function getExtraConfig(env = {}, savedConfig = {}, id = "") { return findExtraConfigById(id, env, savedConfig); }

/** 动态日期模板替换：仅替换占位符或路径部分，避免误改 ?token= 参数 */
export function applyDateTemplate(urlTemplate = "", dateObj = new Date(), dateMode = "auto") {
  if (!urlTemplate || dateMode === "fixed") return urlTemplate;
  const YYYY = String(dateObj.getFullYear()), YY = YYYY.slice(-2);
  const M = String(dateObj.getMonth() + 1), MM = M.padStart(2, "0");
  const D = String(dateObj.getDate()), DD = D.padStart(2, "0");
  const tokens = { "YYYY-MM-DD": `${YYYY}-${MM}-${DD}`, "YYYY/MM/DD": `${YYYY}/${MM}/${DD}`, "YYYY_MM_DD": `${YYYY}_${MM}_${DD}`, YYYYMMDD: `${YYYY}${MM}${DD}`, YYYY, YY, MM, M, DD, D };
  if (/\{[a-zA-Z/_-]+\}/.test(urlTemplate)) {
    return urlTemplate.replace(/\{([a-zA-Z/_-]+)\}/g, (match, key) => tokens[key.toUpperCase()] !== undefined ? tokens[key.toUpperCase()] : match);
  }
  const qIdx = urlTemplate.indexOf("?");
  const pathPart = qIdx === -1 ? urlTemplate : urlTemplate.slice(0, qIdx);
  const queryPart = qIdx === -1 ? "" : urlTemplate.slice(qIdx);
  return pathPart
    .replace(/(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])/g, `${YYYY}-${MM}-${DD}`)
    .replace(/(20\d{2})_(0[1-9]|1[0-2])_(0[1-9]|[12]\d|3[01])/g, `${YYYY}_${MM}_${DD}`)
    .replace(/(20\d{2})\/(0[1-9]|1[0-2])\/(0[1-9]|[12]\d|3[01])/g, `${YYYY}/${MM}/${DD}`)
    .replace(/(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])/g, `${YYYY}${MM}${DD}`)
    .replace(/\/(20\d{2})\/(0[1-9]|1[0-2])\//g, `/${YYYY}/${MM}/`)
    .replace(/\/(20\d{2})\/([1-9]|1[0-2])\//g, `/${YYYY}/${M}/`) + queryPart;
}

/** 发起独立订阅请求，支持 UA 自适应降级与失败原因诊断 */
export async function fetchExtraContent(targetUrl, uaMode = "auto") {
  const attempts = uaMode === "mihomo" ? ["mihomo"] : uaMode === "shadowrocket" ? ["shadowrocket"] : uaMode === "clashmeta" ? ["clashmeta"] : ["mihomo", "shadowrocket", "clashmeta"];
  const logs = [];
  for (const ua of attempts) {
    try {
      const res = await fetch(targetUrl, { redirect: "follow", headers: { "User-Agent": EXTRA_UA_MAP[ua], "Accept": "*/*" } });
      if (!res.ok) { logs.push(`${ua}: HTTP ${res.status}`); continue; }
      const text = await res.text();
      if (!text || text.trim().length < 16) { logs.push(`${ua}: 响应内容过短(${text.length}B)`); continue; }
      const cleanText = text.replace(/^\uFEFF/, ""), isYaml = /^\s*proxies\s*:/m.test(cleanText), parsed = parseSubscription(cleanText);
      if (parsed.length > 0 || isYaml) {
        return { ok: true, content: cleanText, isYaml, uaUsed: ua, nodeCount: parsed.length, userinfoRaw: res.headers.get("subscription-userinfo") || "" };
      }
      logs.push(`${ua}: HTTP ${res.status} 未识别为节点(${res.headers.get("content-type") || "unknown"}, 片段:${cleanText.replace(/\s+/g, " ").trim().slice(0, 60)})`);
    } catch (err) { logs.push(`${ua}: ${err.message}`); }
  }
  return { ok: false, diagnostics: logs.join(" | ") };
}

async function readExtraEdgeCache(cacheKey) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  if (!cache || !cacheKey) return null;
  try { const hit = await cache.match(new Request(`https://parsefree.internal/extra-state/${cacheKey}`)); if (hit) return await hit.json(); } catch (e) {}
  return null;
}

async function writeExtraEdgeCache(cacheKey, payload, ttlSec = 604800) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  if (!cache || !cacheKey) return;
  try { await cache.put(new Request(`https://parsefree.internal/extra-state/${cacheKey}`), new Response(JSON.stringify(payload), { headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${ttlSec}` } })); } catch (e) {}
}

function summarizeSource(src) {
  return {
    index: src.index, label: src.label, urlTemplate: src.urlTemplate, targetUrl: src.targetUrl,
    sourceDate: src.sourceDate, isToday: src.isToday, isTodayLocked: src.isTodayLocked,
    isYaml: src.isYaml, uaUsed: src.uaUsed, userinfo: src.userinfo,
    nodes: src.nodes, nodeCount: src.nodes.length, statusMsg: src.statusMsg, error: src.error || ""
  };
}

function buildExtraResponse(base, cfg, stateRef) {
  const nowMs = Date.now();
  const timing = computeDailyTargetMeta({ targetTimeStr: cfg.scheduleTime, isTodayLocked: Boolean(base.isTodayLocked), lastFailedTime: stateRef.lastFailedTime || 0, retryCooldownMs: cfg.retryMinutes * 60 * 1000, nowMs });
  return {
    ...base, id: cfg.id, fromEnv: Boolean(cfg.fromEnv), fromKv: Boolean(cfg.fromKv), name: cfg.name, urlTemplate: cfg.url,
    uaMode: cfg.uaMode, dateMode: cfg.dateMode, scheduleEnabled: cfg.scheduleEnabled,
    scheduleTime: timing.targetTimeStr, retryMinutes: cfg.retryMinutes, firstName: cfg.firstName, prefix: cfg.prefix,
    nodes: Array.isArray(base.nodes) ? base.nodes : (base.rawContent ? parseSubscription(base.rawContent) : []),
    userinfo: base.userinfo !== undefined ? base.userinfo : parseSubscriptionUserinfo(base.userinfoRaw || ""),
    sources: Array.isArray(base.sources) ? base.sources : [],
    lastRequestTime: stateRef.lastRequestTime || nowMs, lastRequestTimeStr: formatBeijingDateTime(stateRef.lastRequestTime || nowMs),
    nextRequestTime: cfg.scheduleEnabled ? timing.nextRequestTime : 0,
    nextRequestTimeStr: cfg.scheduleEnabled ? timing.nextRequestTimeStr : "已取消定时 (仅手动拉取)",
    countdownSeconds: cfg.scheduleEnabled ? timing.countdownSeconds : 0
  };
}

async function resolveSingleExtraSource({ urlItem, cfg, bjNow, todayStr, nowMin, targetMin, forceRefresh, isCron, triggerSource, env, ctx, savedConfig, sendPush }) {
  const urlKey = buildExtraUrlKey(urlItem.url, cfg.uaMode, cfg.dateMode);
  let cachedState = extraStateMap.get(urlKey) || null;
  if (!cachedState && !forceRefresh) {
    const edgeData = await readExtraEdgeCache(urlKey);
    if (edgeData && edgeData.rawContent) { cachedState = { ...edgeData, urlKey }; setExtraMemoryState(urlKey, cachedState); }
  }
  if (!forceRefresh && cachedState && cachedState.rawContent) {
    const lockedToday = cachedState.lockedDate === todayStr, manualWithCache = !cfg.scheduleEnabled;
    if (manualWithCache || lockedToday || nowMin < targetMin) {
      return {
        index: urlItem.index, label: urlItem.label, urlTemplate: urlItem.url, targetUrl: cachedState.targetUrl,
        sourceDate: cachedState.date, isToday: cachedState.date === todayStr, isTodayLocked: lockedToday,
        isYaml: cachedState.isYaml, uaUsed: cachedState.uaUsed, userinfoRaw: cachedState.userinfoRaw,
        userinfo: parseSubscriptionUserinfo(cachedState.userinfoRaw || ""), rawContent: cachedState.rawContent,
        nodes: parseSubscription(cachedState.rawContent), error: "",
        statusMsg: manualWithCache ? "手动拉取模式 · 当前展示最近一次拉取结果" : (lockedToday ? `今日数据已锁定 (每日 ${cfg.scheduleTime} 自动更新)` : `缓存生效中，将在今日 ${cfg.scheduleTime} 定时拉取`),
        lastRequestTime: cachedState.lastRequestTime || Date.now(), lastFailedTime: cachedState.lastFailedTime || 0
      };
    }
  }

  const urlToday = applyDateTemplate(urlItem.url, bjNow, cfg.dateMode);
  const isDated = urlToday !== applyDateTemplate(urlItem.url, new Date(bjNow.getTime() - 86400000), cfg.dateMode);
  let lastDiag = "";
  for (let offset = 0; offset <= (isDated ? 7 : 0); offset++) {
    const probeDate = new Date(bjNow.getTime() - offset * 86400000), probeDateStr = formatDate(probeDate);
    const probeUrl = applyDateTemplate(urlItem.url, probeDate, cfg.dateMode);
    const fetched = await fetchExtraContent(probeUrl, cfg.uaMode);
    if (fetched && fetched.ok) {
      const nowMs = Date.now(), isToday = offset === 0;
      const shouldLock = cfg.scheduleEnabled && isToday && (isCron || forceRefresh || nowMin >= targetMin);
      const nextState = {
        urlKey, date: isDated ? probeDateStr : todayStr, lockedDate: shouldLock ? todayStr : (cachedState?.lockedDate || ""),
        rawContent: fetched.content, isYaml: fetched.isYaml, uaUsed: fetched.uaUsed,
        targetUrl: probeUrl, userinfoRaw: fetched.userinfoRaw, lastSuccessTime: nowMs, lastFailedTime: 0, lastRequestTime: nowMs
      };
      setExtraMemoryState(urlKey, nextState); bumpExtraCacheVersion();
      const persistTask = writeExtraEdgeCache(urlKey, nextState, 604800);
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(persistTask); else await persistTask;
      const uiInfo = parseSubscriptionUserinfo(fetched.userinfoRaw || "");
      if (sendPush && shouldLock && !(await isAlreadyNotified(`extra-success-${urlKey}-${todayStr}`, 86400))) {
        const p = sendExtraSuccessPush({ subName: cfg.name, todayStr: nextState.date, nodeCount: fetched.nodeCount, formatLabel: fetched.isYaml ? "Mihomo YAML" : "通用节点", userinfoText: uiInfo ? uiInfo.summaryText : "", triggerSource, env, savedConfig });
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p); else await p;
      }
      return {
        index: urlItem.index, label: urlItem.label, urlTemplate: urlItem.url, targetUrl: probeUrl,
        sourceDate: nextState.date, isToday, isTodayLocked: nextState.lockedDate === todayStr,
        isYaml: fetched.isYaml, uaUsed: fetched.uaUsed, userinfoRaw: fetched.userinfoRaw, userinfo: uiInfo,
        rawContent: fetched.content, nodes: parseSubscription(fetched.content), error: "",
        statusMsg: !cfg.scheduleEnabled ? "手动拉取成功 (已关闭定时)" : (isToday ? (shouldLock ? "今日独立订阅已获取并锁定" : "今日独立订阅拉取成功") : `今日源暂不可用，已自动回退至 ${probeDateStr} 有效数据`),
        lastRequestTime: nowMs, lastFailedTime: 0
      };
    }
    if (fetched && fetched.diagnostics && !lastDiag) lastDiag = fetched.diagnostics;
  }

  const fallback = cachedState || await readExtraEdgeCache(urlKey), failNow = Date.now();
  if (extraStateMap.has(urlKey)) extraStateMap.set(urlKey, { ...extraStateMap.get(urlKey), lastFailedTime: failNow, lastRequestTime: failNow });
  if (fallback && fallback.rawContent) {
    return {
      index: urlItem.index, label: urlItem.label, urlTemplate: urlItem.url, targetUrl: fallback.targetUrl,
      sourceDate: fallback.date, isToday: false, isTodayLocked: false, isYaml: fallback.isYaml,
      uaUsed: fallback.uaUsed, userinfoRaw: fallback.userinfoRaw, userinfo: parseSubscriptionUserinfo(fallback.userinfoRaw || ""),
      rawContent: fallback.rawContent, nodes: parseSubscription(fallback.rawContent), error: "",
      statusMsg: `今日源暂不可用，已回退至历史缓存 (${fallback.date || "最新有效"})`, lastRequestTime: failNow, lastFailedTime: failNow
    };
  }
  return {
    index: urlItem.index, label: urlItem.label, urlTemplate: urlItem.url, targetUrl: urlToday,
    sourceDate: "", isToday: false, isTodayLocked: false, isYaml: false, uaUsed: "", userinfoRaw: "", userinfo: null,
    rawContent: "", nodes: [], error: `未能从 ${urlToday}${isDated ? " 及前 7 日地址" : ""} 获取有效 Mihomo/小火箭节点数据${lastDiag ? ` | 诊断: ${lastDiag}` : ""}`,
    statusMsg: "拉取失败，请检查下方诊断信息、订阅地址与 UA 模式", lastRequestTime: failNow, lastFailedTime: failNow
  };
}

/** 解析单个独立订阅源（支持单行或多行换行多链接并发拉取） */
export async function resolveExtraSubscription({
  requestedId = "", requestedUrl = "", requestedName = "", requestedUa = "", requestedMode = "",
  requestedTime = "", requestedSchedule = null, requestedFirstName = null, requestedPrefix = null,
  requestedSourceIdx = null, forceRefresh = false, isCron = false, triggerSource = "访问触发", env = {}, ctx = null
} = {}) {
  const savedConfig = await getSavedConfig(env);
  const exactCfg = requestedId ? findExactExtraConfigById(requestedId, env, savedConfig) : null;
  const isCustomLocal = Boolean(requestedId && String(requestedId).startsWith("local-"));
  const baseCfg = exactCfg
    ? exactCfg
    : (isCustomLocal
      ? { id: String(requestedId), name: DEFAULT_EXTRA_NAME, url: "", uaMode: "auto", dateMode: "auto", scheduleEnabled: false, scheduleTime: DEFAULT_EXTRA_TIME, firstName: "", prefix: "", retryMinutes: DEFAULT_EXTRA_RETRY_MINUTES, fromEnv: false, fromKv: false }
      : findExtraConfigById(requestedId, env, savedConfig));
  const cfg = {
    ...baseCfg,
    url: String(requestedUrl || baseCfg.url || "").trim(),
    name: String(requestedName || baseCfg.name || DEFAULT_EXTRA_NAME).trim() || DEFAULT_EXTRA_NAME,
    uaMode: ["mihomo", "shadowrocket", "clashmeta", "auto"].includes(String(requestedUa).toLowerCase()) ? String(requestedUa).toLowerCase() : baseCfg.uaMode,
    dateMode: requestedMode === "fixed" ? "fixed" : (requestedMode === "auto" ? "auto" : baseCfg.dateMode),
    scheduleEnabled: parseExtraBool(requestedSchedule, baseCfg.scheduleEnabled),
    scheduleTime: requestedTime ? parseTimeHm(requestedTime).normalized : baseCfg.scheduleTime,
    firstName: requestedFirstName !== null && requestedFirstName !== undefined ? String(requestedFirstName) : baseCfg.firstName,
    prefix: requestedPrefix !== null && requestedPrefix !== undefined ? String(requestedPrefix) : baseCfg.prefix
  };

  const urlItems = parseExtraUrlLines(cfg.url);
  if (urlItems.length === 0) {
    return buildExtraResponse({ configured: false, rawContent: "", isYaml: false, uaUsed: "", targetUrl: "", sourceDate: "", isToday: false, isTodayLocked: false, userinfoRaw: "", nodes: [], sources: [], statusMsg: "尚未配置订阅地址，可直接填写链接拉取或在 CF 环境变量配置 EXTRA_SUB_URL" }, cfg, { lastFailedTime: 0, lastRequestTime: 0 });
  }

  const bjNow = getBeijingDate(), todayStr = formatDate(bjNow);
  const { hour: targetHour, minute: targetMinute } = parseTimeHm(cfg.scheduleTime);
  const nowMin = bjNow.getHours() * 60 + bjNow.getMinutes(), targetMin = targetHour * 60 + targetMinute;

  if (urlItems.length === 1) {
    const single = await resolveSingleExtraSource({ urlItem: urlItems[0], cfg, bjNow, todayStr, nowMin, targetMin, forceRefresh, isCron, triggerSource, env, ctx, savedConfig, sendPush: true });
    return buildExtraResponse({ configured: true, ...single, sources: [summarizeSource(single)] }, cfg, single);
  }

  const results = await Promise.all(urlItems.map(item => resolveSingleExtraSource({ urlItem: item, cfg, bjNow, todayStr, nowMin, targetMin, forceRefresh, isCron, triggerSource, env, ctx, savedConfig, sendPush: false })));
  const okSources = results.filter(r => !r.error && (r.nodes.length > 0 || r.isYaml));
  const allNodes = results.flatMap(r => r.nodes || []);
  const hasPick = Number.isInteger(requestedSourceIdx) && requestedSourceIdx >= 0 && requestedSourceIdx < results.length;
  const picked = hasPick ? results[requestedSourceIdx] : (okSources[0] || results[0]);
  const anyTodayLocked = okSources.length > 0 && okSources.every(r => r.isTodayLocked);
  const pushKey = buildExtraUrlKey(cfg.url, cfg.uaMode, cfg.dateMode);
  if (okSources.length > 0 && anyTodayLocked && !(await isAlreadyNotified(`extra-success-${pushKey}-${todayStr}`, 86400))) {
    const p = sendExtraSuccessPush({ subName: cfg.name, todayStr, nodeCount: allNodes.length, formatLabel: `多链接合并 (${okSources.length}/${results.length})`, userinfoText: "", triggerSource, env, savedConfig });
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p); else await p;
  }
  return buildExtraResponse({
    configured: true, rawContent: picked.rawContent, isYaml: picked.isYaml, uaUsed: picked.uaUsed,
    targetUrl: hasPick ? picked.targetUrl : `${okSources.length}/${results.length} 个链接成功`,
    sourceDate: picked.sourceDate, isToday: okSources.some(r => r.isToday), isTodayLocked: anyTodayLocked,
    userinfoRaw: picked.userinfoRaw, userinfo: picked.userinfo,
    nodes: hasPick ? picked.nodes : allNodes, sources: results.map(summarizeSource),
    statusMsg: okSources.length ? `多链接已拉取：成功 ${okSources.length}/${results.length} 个，共 ${allNodes.length} 个节点` : "所有订阅链接拉取均失败",
    error: okSources.length ? "" : results.map(r => `[${r.label}] ${r.error}`).join(" ; ")
  }, cfg, { lastRequestTime: Date.now(), lastFailedTime: okSources.length ? 0 : Date.now() });
}

/** 单个独立订阅定时任务 */
export async function handleExtraScheduledTask(env = {}, ctx = null, targetId = "") {
  const savedConfig = await getSavedConfig(env), cfg = findExtraConfigById(targetId, env, savedConfig);
  if (!cfg.url) return { success: true, id: cfg.id, configured: false, message: "未配置独立订阅源 (EXTRA_SUB_URL)" };
  if (!cfg.scheduleEnabled) return { success: true, id: cfg.id, name: cfg.name, configured: true, skipped: true, manualOnly: true, message: "已取消定时拉取 (仅手动模式)" };
  const bjNow = getBeijingDate(), todayStr = formatDate(bjNow), { hour: th, minute: tm } = parseTimeHm(cfg.scheduleTime);
  const nowMin = bjNow.getHours() * 60 + bjNow.getMinutes(), targetMin = th * 60 + tm;
  if (nowMin < targetMin) return { success: true, id: cfg.id, name: cfg.name, configured: true, skipped: true, scheduleTime: cfg.scheduleTime, message: `未到每日定时时间 (${cfg.scheduleTime})` };
  const urlKey = buildExtraUrlKey(cfg.url, cfg.uaMode, cfg.dateMode);
  const existing = extraStateMap.get(urlKey) || await readExtraEdgeCache(urlKey);
  if (existing && existing.lockedDate === todayStr) return { success: true, id: cfg.id, name: cfg.name, configured: true, isToday: true, date: todayStr, message: `今日独立订阅已锁定 [${todayStr}]` };
  const res = await resolveExtraSubscription({ requestedId: cfg.id, forceRefresh: true, isCron: true, triggerSource: `每日定时(${cfg.scheduleTime})`, env, ctx });
  if (!res.isToday && nowMin >= targetMin + 30 && !(await isAlreadyNotified(`extra-alert-${urlKey}-${todayStr}`, 86400))) {
    const p = sendExtraAlertPush({ subName: cfg.name, todayStr, fallbackDate: res.sourceDate || "", scheduleTime: cfg.scheduleTime, errorMsg: res.error || "", env, savedConfig });
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p); else await p;
  }
  return { success: !res.error || Boolean(res.nodes.length), id: cfg.id, name: cfg.name, configured: true, isToday: res.isToday, date: res.sourceDate, nodeCount: res.nodes.length, message: res.statusMsg };
}

/** 遍历执行全部已配置的独立订阅定时任务 */
export async function handleAllExtraScheduledTasks(env = {}, ctx = null) {
  const savedConfig = await getSavedConfig(env), list = listExtraConfigs(env, savedConfig).filter(it => Boolean(it.url));
  if (list.length === 0) return { success: true, total: 0, results: [], message: "未配置任何独立订阅源" };
  const results = await Promise.all(list.map(cfg => handleExtraScheduledTask(env, ctx, cfg.id)));
  return { success: true, total: results.length, results, message: `已巡检 ${results.length} 个独立订阅源` };
}
