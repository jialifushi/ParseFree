/**
 * 多独立订阅配置注册表模块
 * 支持兼容单订阅环境变量 (EXTRA_SUB_URL)、编号槽位 (EXTRA_SUB_URL_2..10) 与 JSON 批量配置 (EXTRA_SUBS_JSON)
 */

import { parseTimeHm } from "./utils.js";

export const DEFAULT_EXTRA_TIME = "21:30";
export const DEFAULT_EXTRA_NAME = "HOS WARP";
export const DEFAULT_EXTRA_RETRY_MINUTES = 30;

export function parseExtraBool(val, fallback = true) {
  if (val === undefined || val === null || val === "") return fallback;
  if (val === false || val === "0" || String(val).toLowerCase() === "false") return false;
  if (val === true || val === "1" || String(val).toLowerCase() === "true") return true;
  return fallback;
}

function sanitizeExtraId(raw = "", fallback = "sub-1") {
  const clean = String(raw || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
  return clean || fallback;
}

/**
 * 规范化单个独立订阅配置对象
 */
export function normalizeExtraConfigItem(item = {}, index = 0) {
  const rawUa = String(item.uaMode || item.ua || "auto").toLowerCase();
  const uaMode = ["mihomo", "shadowrocket", "clashmeta", "auto"].includes(rawUa) ? rawUa : "auto";
  const dateMode = String(item.dateMode || item.mode || "auto").toLowerCase() === "fixed" ? "fixed" : "auto";
  const rawTime = String(item.scheduleTime || item.time || DEFAULT_EXTRA_TIME).trim().toLowerCase();
  let scheduleEnabled = true;
  if (item.scheduleEnabled !== undefined) scheduleEnabled = parseExtraBool(item.scheduleEnabled, true);
  else if (rawTime === "off" || rawTime === "manual" || rawTime === "none") scheduleEnabled = false;
  const fallbackName = index === 0 ? DEFAULT_EXTRA_NAME : `独立订阅 ${index + 1}`;
  return {
    id: sanitizeExtraId(item.id, `sub-${index + 1}`),
    name: String(item.name || fallbackName).trim() || fallbackName,
    url: String(item.url ?? item.urlTemplate ?? "").trim(),
    uaMode,
    dateMode,
    scheduleEnabled,
    scheduleTime: parseTimeHm(rawTime).normalized,
    firstName: item.firstName !== undefined ? String(item.firstName) : "",
    prefix: item.prefix !== undefined ? String(item.prefix) : "",
    retryMinutes: Math.max(5, Number(item.retryMinutes || item.retryInterval) || DEFAULT_EXTRA_RETRY_MINUTES),
    fromEnv: Boolean(item.fromEnv),
    fromKv: Boolean(item.fromKv)
  };
}

/**
 * 规范化保存到 KV 的自定义独立订阅列表
 */
export function normalizeSavedExtraSubs(rawList = []) {
  if (!Array.isArray(rawList)) return [];
  const list = [];
  const seen = new Set();
  rawList.forEach((it, idx) => {
    if (!it || typeof it !== "object") return;
    const norm = normalizeExtraConfigItem({ ...it, url: it.url ?? it.urlTemplate ?? "", fromEnv: false, fromKv: true }, idx);
    const key = norm.id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    list.push(norm);
  });
  return list;
}

/**
 * 读取全部环境变量 / KV 独立订阅配置列表（至少返回 1 个默认 HOS WARP 槽位）
 */
export function listExtraConfigs(env = {}, savedConfig = {}) {
  const items = [];
  const seenIds = new Set();
  const pushUnique = (rawItem, idx, fromEnv = true) => {
    const norm = normalizeExtraConfigItem({ ...rawItem, fromEnv }, idx);
    if (!norm.url || seenIds.has(norm.id.toLowerCase())) return;
    seenIds.add(norm.id.toLowerCase());
    items.push(norm);
  };

  // 1. JSON 批量配置 (EXTRA_SUBS_JSON)
  if (env.EXTRA_SUBS_JSON) {
    try {
      const parsed = JSON.parse(String(env.EXTRA_SUBS_JSON));
      if (Array.isArray(parsed)) {
        parsed.forEach((it, idx) => {
          if (it && typeof it === "object") pushUnique(it, idx, true);
        });
      }
    } catch (e) {}
  }

  // 2. 兼容原单订阅槽位 1 (EXTRA_SUB_URL / savedConfig.extraUrl)
  const slot1Url = String(savedConfig.extraUrl || env.EXTRA_SUB_URL || "").trim();
  if (slot1Url) {
    const slot1Time = savedConfig.extraTime || env.EXTRA_SUB_TIME || DEFAULT_EXTRA_TIME;
    const slot1Sched = savedConfig.extraScheduleEnabled !== undefined
      ? savedConfig.extraScheduleEnabled
      : (env.EXTRA_SCHEDULE_ENABLED !== undefined ? env.EXTRA_SCHEDULE_ENABLED : undefined);
    pushUnique({
      id: "sub-1",
      name: savedConfig.extraName || env.EXTRA_SUB_NAME || DEFAULT_EXTRA_NAME,
      url: slot1Url,
      uaMode: savedConfig.extraUa || env.EXTRA_SUB_UA || "auto",
      dateMode: savedConfig.extraDateMode || env.EXTRA_SUB_MODE || "auto",
      scheduleTime: slot1Time,
      scheduleEnabled: slot1Sched,
      firstName: savedConfig.extraFirstName !== undefined ? savedConfig.extraFirstName : (env.EXTRA_FIRST_NODE_NAME || ""),
      prefix: savedConfig.extraPrefix !== undefined ? savedConfig.extraPrefix : (env.EXTRA_NODE_PREFIX || ""),
      retryInterval: savedConfig.extraRetryInterval || env.EXTRA_RETRY_INTERVAL_MINUTES
    }, 0, true);
  }

  // 3. 编号槽位 2..10 (EXTRA_SUB_URL_2 ~ EXTRA_SUB_URL_10)
  for (let i = 2; i <= 10; i++) {
    const urlVal = String(env[`EXTRA_SUB_URL_${i}`] || "").trim();
    if (!urlVal) continue;
    pushUnique({
      id: env[`EXTRA_SUB_ID_${i}`] || `sub-${i}`,
      name: env[`EXTRA_SUB_NAME_${i}`] || `独立订阅 ${i}`,
      url: urlVal,
      uaMode: env[`EXTRA_SUB_UA_${i}`] || "auto",
      dateMode: env[`EXTRA_SUB_MODE_${i}`] || "auto",
      scheduleTime: env[`EXTRA_SUB_TIME_${i}`] || DEFAULT_EXTRA_TIME,
      scheduleEnabled: env[`EXTRA_SCHEDULE_ENABLED_${i}`],
      firstName: env[`EXTRA_FIRST_NODE_NAME_${i}`] || "",
      prefix: env[`EXTRA_NODE_PREFIX_${i}`] || "",
      retryInterval: env[`EXTRA_RETRY_INTERVAL_MINUTES_${i}`] || env.EXTRA_RETRY_INTERVAL_MINUTES
    }, i - 1, true);
  }

  const envItems = [...items];
  if (Array.isArray(savedConfig.extraSubs)) {
    const merged = [];
    const mergedIds = new Set();
    const deletedSet = new Set((Array.isArray(savedConfig.deletedExtraIds) ? savedConfig.deletedExtraIds : []).map(x => String(x || "").trim().toLowerCase()).filter(Boolean));
    for (const kvItem of normalizeSavedExtraSubs(savedConfig.extraSubs)) {
      const k = kvItem.id.toLowerCase();
      if (mergedIds.has(k)) continue;
      mergedIds.add(k);
      merged.push(kvItem);
    }
    for (const envItem of envItems) {
      const k = envItem.id.toLowerCase();
      if (mergedIds.has(k) || deletedSet.has(k)) continue;
      mergedIds.add(k);
      merged.push(envItem);
    }
    if (merged.length === 0) {
      return [normalizeExtraConfigItem({ id: "sub-1", name: DEFAULT_EXTRA_NAME, url: "", fromEnv: false, fromKv: false }, 0)];
    }
    return merged;
  }

  if (items.length === 0) {
    return [normalizeExtraConfigItem({ id: "sub-1", name: DEFAULT_EXTRA_NAME, url: "", fromEnv: false, fromKv: false }, 0)];
  }
  return items;
}

/**
 * 精确按 ID 查找独立订阅配置（未命中返回 null）
 */
export function findExactExtraConfigById(id = "", env = {}, savedConfig = {}) {
  const raw = String(id || "").trim().toLowerCase();
  if (!raw) return null;
  const mapped = /^\d+$/.test(raw) ? `sub-${raw}` : raw;
  return listExtraConfigs(env, savedConfig).find(it => it.id.toLowerCase() === raw || it.id.toLowerCase() === mapped) || null;
}

/**
 * 按 ID 查找独立订阅配置（兼容 "1" -> "sub-1"，未命中回退首个槽位）
 */
export function findExtraConfigById(id = "", env = {}, savedConfig = {}) {
  const list = listExtraConfigs(env, savedConfig);
  const raw = String(id || "").trim().toLowerCase();
  if (!raw) return list[0];
  const mapped = /^\d+$/.test(raw) ? `sub-${raw}` : raw;
  return list.find(it => it.id.toLowerCase() === raw || it.id.toLowerCase() === mapped) || list[0];
}

/**
 * 按换行解析多条订阅链接地址（兼容 "名称|https://..."、"名称 https://..." 与纯 URL，自动去重）
 */
export function parseExtraUrlLines(rawUrl = "") {
  const lines = String(rawUrl || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const items = [];
  const seen = new Set();
  for (const line of lines) {
    let customLabel = "", url = "";
    if (line.includes("|")) {
      const parts = line.split("|");
      customLabel = parts[0].trim();
      url = parts.slice(1).join("|").trim();
    } else {
      const m = line.match(/https?:\/\/\S+/i);
      if (m) {
        url = m[0].trim();
        customLabel = line.replace(m[0], "").trim();
      }
    }
    if (!/^https?:\/\/\S+/i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const index = items.length;
    let label = customLabel;
    if (!label) {
      try { label = `链接 ${index + 1} · ${new URL(url).hostname}`; } catch (e) { label = `链接 ${index + 1}`; }
    }
    items.push({ index, label, url });
  }
  return items;
}
