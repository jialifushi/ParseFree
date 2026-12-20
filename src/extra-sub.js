/**
 * 独立定时订阅源管理模块 (Mihomo / Clash Meta & 小火箭)
 * 支持动态日期模板、7天自动回退、UA 自适应降级、每日定时锁定 (默认 21:30) 与免 KV Edge Cache 持久化
 */

import {
  getBeijingDate, formatDate, formatBeijingDateTime,
  parseTimeHm, computeDailyTargetMeta, parseSubscriptionUserinfo
} from "./utils.js";
import { parseSubscription } from "./parser.js";
import { getSavedConfig, isAlreadyNotified } from "./manager.js";
import { sendExtraSuccessPush, sendExtraAlertPush } from "./bark.js";

export const DEFAULT_EXTRA_TIME = "21:30";
export const DEFAULT_EXTRA_NAME = "独立定时订阅";
export const DEFAULT_EXTRA_RETRY_MINUTES = 30;
export const EXTRA_UA_MAP = {
  mihomo: "mihomo/1.18.10",
  shadowrocket: "Shadowrocket/2100 CFNetwork/1408.0.4 Darwin/22.5.0"
};

let extraState = {
  urlKey: "", date: "", lockedDate: "", rawContent: "", isYaml: false, uaUsed: "", targetUrl: "",
  userinfoRaw: "", lastSuccessTime: 0, lastFailedTime: 0, lastRequestTime: 0, dataVersion: 1
};

export const getExtraCacheVersion = () => extraState.dataVersion || 1;
export const bumpExtraCacheVersion = () => (extraState.dataVersion = Date.now());

function buildExtraUrlKey(url = "", uaMode = "auto", dateMode = "auto") {
  const raw = `${url}|${uaMode}|${dateMode}`;
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) { h ^= raw.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16);
}

/** 读取独立订阅配置（环境变量 / KV） */
export function getExtraConfig(env = {}, savedConfig = {}) {
  const rawUa = String(savedConfig.extraUa || env.EXTRA_SUB_UA || "auto").toLowerCase();
  const uaMode = ["mihomo", "shadowrocket", "auto"].includes(rawUa) ? rawUa : "auto";
  const dateMode = String(savedConfig.extraDateMode || env.EXTRA_SUB_MODE || "auto").toLowerCase() === "fixed" ? "fixed" : "auto";
  return {
    url: String(savedConfig.extraUrl || env.EXTRA_SUB_URL || "").trim(),
    name: String(savedConfig.extraName || env.EXTRA_SUB_NAME || DEFAULT_EXTRA_NAME).trim() || DEFAULT_EXTRA_NAME,
    uaMode, dateMode,
    scheduleTime: parseTimeHm(savedConfig.extraTime || env.EXTRA_SUB_TIME || DEFAULT_EXTRA_TIME).normalized,
    firstName: savedConfig.extraFirstName !== undefined ? String(savedConfig.extraFirstName) : String(env.EXTRA_FIRST_NODE_NAME || ""),
    prefix: savedConfig.extraPrefix !== undefined ? String(savedConfig.extraPrefix) : String(env.EXTRA_NODE_PREFIX || ""),
    retryMinutes: Math.max(5, Number(savedConfig.extraRetryInterval || env.EXTRA_RETRY_INTERVAL_MINUTES) || DEFAULT_EXTRA_RETRY_MINUTES)
  };
}

/** 动态日期模板替换：支持 {YYYYMMDD} 等占位符，或自动识别替换常见日期片段 */
export function applyDateTemplate(urlTemplate = "", dateObj = new Date(), dateMode = "auto") {
  if (!urlTemplate || dateMode === "fixed") return urlTemplate;
  const YYYY = String(dateObj.getFullYear()), YY = YYYY.slice(-2);
  const M = String(dateObj.getMonth() + 1), MM = M.padStart(2, "0");
  const D = String(dateObj.getDate()), DD = D.padStart(2, "0");
  const tokens = { "YYYY-MM-DD": `${YYYY}-${MM}-${DD}`, "YYYY/MM/DD": `${YYYY}/${MM}/${DD}`, "YYYY_MM_DD": `${YYYY}_${MM}_${DD}`, YYYYMMDD: `${YYYY}${MM}${DD}`, YYYY, YY, MM, M, DD, D };
  if (/\{[a-zA-Z/_-]+\}/.test(urlTemplate)) {
    return urlTemplate.replace(/\{([a-zA-Z/_-]+)\}/g, (match, key) => tokens[key.toUpperCase()] !== undefined ? tokens[key.toUpperCase()] : match);
  }
  return urlTemplate
    .replace(/(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])/g, `${YYYY}-${MM}-${DD}`)
    .replace(/(20\d{2})_(0[1-9]|1[0-2])_(0[1-9]|[12]\d|3[01])/g, `${YYYY}_${MM}_${DD}`)
    .replace(/(20\d{2})\/(0[1-9]|1[0-2])\/(0[1-9]|[12]\d|3[01])/g, `${YYYY}/${MM}/${DD}`)
    .replace(/(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])/g, `${YYYY}${MM}${DD}`)
    .replace(/\/(20\d{2})\/(0[1-9]|1[0-2])\//g, `/${YYYY}/${MM}/`)
    .replace(/\/(20\d{2})\/([1-9]|1[0-2])\//g, `/${YYYY}/${M}/`);
}

/** 发起独立订阅请求，支持 UA 自适应降级 (auto: mihomo -> shadowrocket) */
export async function fetchExtraContent(targetUrl, uaMode = "auto") {
  const attempts = uaMode === "mihomo" ? ["mihomo"] : uaMode === "shadowrocket" ? ["shadowrocket"] : ["mihomo", "shadowrocket"];
  for (const ua of attempts) {
    try {
      const res = await fetch(targetUrl, { headers: { "User-Agent": EXTRA_UA_MAP[ua], "Accept": "*/*" } });
      if (!res.ok) continue;
      const text = await res.text();
      if (!text || text.trim().length < 16) continue;
      const isYaml = /^proxies\s*:/m.test(text);
      const parsed = parseSubscription(text);
      if (parsed.length > 0 || isYaml) {
        return { content: text, isYaml, uaUsed: ua, nodeCount: parsed.length, userinfoRaw: res.headers.get("subscription-userinfo") || "" };
      }
    } catch (err) {}
  }
  return null;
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

function buildExtraResponse(base, cfg, stateRef) {
  const nowMs = Date.now();
  const timing = computeDailyTargetMeta({ targetTimeStr: cfg.scheduleTime, isTodayLocked: Boolean(base.isTodayLocked), lastFailedTime: stateRef.lastFailedTime || 0, retryCooldownMs: cfg.retryMinutes * 60 * 1000, nowMs });
  return {
    ...base, name: cfg.name, urlTemplate: cfg.url, uaMode: cfg.uaMode, dateMode: cfg.dateMode,
    scheduleTime: timing.targetTimeStr, retryMinutes: cfg.retryMinutes, firstName: cfg.firstName, prefix: cfg.prefix,
    nodes: base.rawContent ? parseSubscription(base.rawContent) : [], userinfo: parseSubscriptionUserinfo(base.userinfoRaw || ""),
    lastRequestTime: stateRef.lastRequestTime || nowMs, lastRequestTimeStr: formatBeijingDateTime(stateRef.lastRequestTime || nowMs),
    nextRequestTime: timing.nextRequestTime, nextRequestTimeStr: timing.nextRequestTimeStr, countdownSeconds: timing.countdownSeconds
  };
}

/**
 * 解析独立订阅源状态机（免 KV 持久化、每日 21:30 锁定与 7 天日期回退）
 */
export async function resolveExtraSubscription({
  requestedUrl = "", requestedName = "", requestedUa = "", requestedMode = "",
  requestedTime = "", requestedFirstName = null, requestedPrefix = null,
  forceRefresh = false, isCron = false, triggerSource = "访问触发", env = {}, ctx = null
} = {}) {
  const savedConfig = await getSavedConfig(env);
  const envCfg = getExtraConfig(env, savedConfig);
  const cfg = {
    ...envCfg,
    url: String(requestedUrl || envCfg.url || "").trim(),
    name: String(requestedName || envCfg.name || DEFAULT_EXTRA_NAME).trim() || DEFAULT_EXTRA_NAME,
    uaMode: ["mihomo", "shadowrocket", "auto"].includes(String(requestedUa).toLowerCase()) ? String(requestedUa).toLowerCase() : envCfg.uaMode,
    dateMode: requestedMode === "fixed" ? "fixed" : (requestedMode === "auto" ? "auto" : envCfg.dateMode),
    scheduleTime: requestedTime ? parseTimeHm(requestedTime).normalized : envCfg.scheduleTime,
    firstName: requestedFirstName !== null && requestedFirstName !== undefined ? String(requestedFirstName) : envCfg.firstName,
    prefix: requestedPrefix !== null && requestedPrefix !== undefined ? String(requestedPrefix) : envCfg.prefix
  };

  if (!cfg.url) {
    return buildExtraResponse({
      configured: false, rawContent: "", isYaml: false, uaUsed: "", targetUrl: "",
      sourceDate: "", isToday: false, isTodayLocked: false, userinfoRaw: "",
      statusMsg: "尚未配置独立订阅地址，可在下方填写测试或在 CF 环境变量设置 EXTRA_SUB_URL"
    }, cfg, { lastFailedTime: 0, lastRequestTime: 0 });
  }

  const bjNow = getBeijingDate();
  const todayStr = formatDate(bjNow);
  const { hour: targetHour, minute: targetMinute } = parseTimeHm(cfg.scheduleTime);
  const nowMin = bjNow.getHours() * 60 + bjNow.getMinutes();
  const targetMin = targetHour * 60 + targetMinute;
  const urlKey = buildExtraUrlKey(cfg.url, cfg.uaMode, cfg.dateMode);

  // 1. 若未强制刷新，优先命中内存或 Edge Cache 持久化缓存
  let cachedState = extraState.urlKey === urlKey && extraState.rawContent ? extraState : null;
  if (!cachedState && !forceRefresh) {
    const edgeData = await readExtraEdgeCache(urlKey);
    if (edgeData && edgeData.rawContent) {
      cachedState = { ...edgeData, urlKey };
      extraState = { ...extraState, ...cachedState };
    }
  }
  if (!forceRefresh && cachedState) {
    const lockedToday = cachedState.lockedDate === todayStr;
    const beforeScheduleWithCache = nowMin < targetMin && Boolean(cachedState.rawContent);
    if (lockedToday || beforeScheduleWithCache) {
      return buildExtraResponse({
        configured: true, rawContent: cachedState.rawContent, isYaml: cachedState.isYaml,
        uaUsed: cachedState.uaUsed, targetUrl: cachedState.targetUrl, sourceDate: cachedState.date,
        isToday: cachedState.date === todayStr, isTodayLocked: lockedToday,
        userinfoRaw: cachedState.userinfoRaw,
        statusMsg: lockedToday ? `今日数据已锁定 (每日 ${cfg.scheduleTime} 自动更新)` : `缓存生效中，将在今日 ${cfg.scheduleTime} 定时拉取`
      }, cfg, cachedState);
    }
  }

  // 2. 判定是否为带日期变化的动态订阅 URL
  const urlToday = applyDateTemplate(cfg.url, bjNow, cfg.dateMode);
  const urlYest = applyDateTemplate(cfg.url, new Date(bjNow.getTime() - 86400000), cfg.dateMode);
  const isDated = urlToday !== urlYest;
  const maxOffset = isDated ? 7 : 0;

  for (let offset = 0; offset <= maxOffset; offset++) {
    const probeDate = new Date(bjNow.getTime() - offset * 86400000);
    const probeDateStr = formatDate(probeDate);
    const probeUrl = applyDateTemplate(cfg.url, probeDate, cfg.dateMode);
    const fetched = await fetchExtraContent(probeUrl, cfg.uaMode);
    if (fetched) {
      const nowMs = Date.now();
      const isToday = offset === 0;
      const shouldLock = isToday && (isCron || forceRefresh || nowMin >= targetMin);
      const nextState = {
        urlKey, date: isDated ? probeDateStr : todayStr,
        lockedDate: shouldLock ? todayStr : (extraState.urlKey === urlKey ? extraState.lockedDate : ""),
        rawContent: fetched.content, isYaml: fetched.isYaml, uaUsed: fetched.uaUsed,
        targetUrl: probeUrl, userinfoRaw: fetched.userinfoRaw,
        lastSuccessTime: nowMs, lastFailedTime: 0, lastRequestTime: nowMs,
        dataVersion: extraState.dataVersion || 1
      };
      extraState = nextState;
      bumpExtraCacheVersion();
      const persistTask = writeExtraEdgeCache(urlKey, nextState, 604800);
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(persistTask); else await persistTask;

      if (shouldLock && !(await isAlreadyNotified(`extra-success-${urlKey}-${todayStr}`, 86400))) {
        const uiInfo = parseSubscriptionUserinfo(fetched.userinfoRaw);
        const pushTask = sendExtraSuccessPush({
          subName: cfg.name, todayStr: isDated ? probeDateStr : todayStr,
          nodeCount: fetched.nodeCount, formatLabel: fetched.isYaml ? "Mihomo YAML" : "通用节点",
          userinfoText: uiInfo ? uiInfo.summaryText : "", triggerSource, env, savedConfig
        });
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(pushTask); else await pushTask;
      }

      return buildExtraResponse({
        configured: true, rawContent: fetched.content, isYaml: fetched.isYaml,
        uaUsed: fetched.uaUsed, targetUrl: probeUrl, sourceDate: nextState.date,
        isToday, isTodayLocked: nextState.lockedDate === todayStr,
        userinfoRaw: fetched.userinfoRaw,
        statusMsg: isToday ? (shouldLock ? "今日独立订阅已获取并锁定" : "今日独立订阅拉取成功") : `今日源暂不可用，已自动回退至 ${probeDateStr} 有效数据`
      }, cfg, nextState);
    }
  }

  // 3. 全部探测失败：回退内存或 Edge Cache 历史缓存，否则友好返回错误
  const fallback = cachedState || await readExtraEdgeCache(urlKey);
  const failNow = Date.now();
  if (extraState.urlKey === urlKey) { extraState.lastFailedTime = failNow; extraState.lastRequestTime = failNow; }
  if (fallback && fallback.rawContent) {
    return buildExtraResponse({
      configured: true, rawContent: fallback.rawContent, isYaml: fallback.isYaml,
      uaUsed: fallback.uaUsed, targetUrl: fallback.targetUrl, sourceDate: fallback.date,
      isToday: false, isTodayLocked: false, userinfoRaw: fallback.userinfoRaw,
      statusMsg: `今日源暂不可用，已回退至历史缓存 (${fallback.date || "最新有效"})`
    }, cfg, { ...fallback, lastFailedTime: failNow, lastRequestTime: failNow });
  }
  return buildExtraResponse({
    configured: true, rawContent: "", isYaml: false, uaUsed: "", targetUrl: urlToday,
    sourceDate: "", isToday: false, isTodayLocked: false, userinfoRaw: "",
    error: `未能从 ${urlToday}${isDated ? " 及前 7 日地址" : ""} 获取有效 Mihomo/小火箭节点数据`,
    statusMsg: "拉取失败，请检查订阅地址与网络状态"
  }, cfg, { lastFailedTime: failNow, lastRequestTime: failNow });
}

/**
 * 独立订阅每日定时任务 (默认北京时间 21:30 触发，每日锁定 1 次)
 */
export async function handleExtraScheduledTask(env = {}, ctx = null) {
  const savedConfig = await getSavedConfig(env);
  const cfg = getExtraConfig(env, savedConfig);
  if (!cfg.url) return { success: true, configured: false, message: "未配置独立订阅源 (EXTRA_SUB_URL)" };

  const bjNow = getBeijingDate();
  const todayStr = formatDate(bjNow);
  const { hour: targetHour, minute: targetMinute } = parseTimeHm(cfg.scheduleTime);
  const nowMin = bjNow.getHours() * 60 + bjNow.getMinutes();
  const targetMin = targetHour * 60 + targetMinute;

  if (nowMin < targetMin) {
    return { success: true, configured: true, skipped: true, scheduleTime: cfg.scheduleTime, message: `未到每日定时时间 (${cfg.scheduleTime})` };
  }
  const urlKey = buildExtraUrlKey(cfg.url, cfg.uaMode, cfg.dateMode);
  const existing = (extraState.urlKey === urlKey && extraState.lockedDate === todayStr) ? extraState : await readExtraEdgeCache(urlKey);
  if (existing && existing.lockedDate === todayStr) {
    return { success: true, configured: true, isToday: true, date: todayStr, message: `今日独立订阅已锁定 [${todayStr}]` };
  }

  const res = await resolveExtraSubscription({ forceRefresh: true, isCron: true, triggerSource: `每日定时(${cfg.scheduleTime})`, env, ctx });
  if (!res.isToday && nowMin >= targetMin + 30) {
    if (!(await isAlreadyNotified(`extra-alert-${urlKey}-${todayStr}`, 86400))) {
      const alertTask = sendExtraAlertPush({
        subName: cfg.name, todayStr, fallbackDate: res.sourceDate || "",
        scheduleTime: cfg.scheduleTime, errorMsg: res.error || "", env, savedConfig
      });
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(alertTask); else await alertTask;
    }
  }
  return { success: !res.error || Boolean(res.rawContent), configured: true, isToday: res.isToday, date: res.sourceDate, nodeCount: res.nodes.length, message: res.statusMsg };
}
