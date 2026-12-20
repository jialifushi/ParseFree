/**
 * 通用工具与 Base64 编解码助手
 * 兼容 Node.js 与 Cloudflare Worker 运行环境
 */

export const DEFAULT_BASE_URL = "https://free.datiya.com";

export function toBase64(str) {
  if (typeof btoa === "function") {
    try {
      return btoa(unescape(encodeURIComponent(str)));
    } catch (e) {
      return btoa(str);
    }
  }
  return Buffer.from(str, "utf-8").toString("base64");
}

export function fromBase64(str) {
  let clean = String(str || "").replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4;
  if (pad) clean += "=".repeat(4 - pad);
  if (typeof atob === "function") {
    try {
      return decodeURIComponent(escape(atob(clean)));
    } catch (e) {
      return atob(clean);
    }
  }
  return Buffer.from(clean, "base64").toString("utf-8");
}

/**
 * 获取当前北京时间 (UTC+8) 的 Date 对象
 */
export function getBeijingDate() {
  const now = new Date();
  return new Date(now.getTime() + (8 * 60 + now.getTimezoneOffset()) * 60000);
}

/**
 * 将 Date 对象格式化为 YYYYMMDD 字符串
 */
export function formatDate(d) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}${mm}${dd}`;
}

/**
 * 格式化时间戳为北京时间 (UTC+8) 字符串: YYYY-MM-DD HH:mm:ss
 */
export function formatBeijingDateTime(epochMs) {
  if (!epochMs) return "-";
  const bjOffsetMs = 8 * 60 * 60 * 1000;
  const d = new Date(epochMs + bjOffsetMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}`;
}

/**
 * 获取接下来一天的 00:00:00 (北京时间) 的 UTC 毫秒时间戳
 */
export function getNextDayMidnightEpochMs(nowMs = Date.now()) {
  const bjOffsetMs = 8 * 60 * 60 * 1000;
  const bjTime = new Date(nowMs + bjOffsetMs);
  const y = bjTime.getUTCFullYear();
  const m = bjTime.getUTCMonth();
  const d = bjTime.getUTCDate();
  return Date.UTC(y, m, d + 1, 0, 0, 0) - bjOffsetMs;
}

/**
 * 计算时间元数据：上次请求时间、下次请求时间以及实时倒计时秒数
 */
export function computeTimingMeta({
  isSuccess = false,
  lastFailedTime = 0,
  retryCooldownMs = 600000,
  nowMs = Date.now()
} = {}) {
  let nextRequestTime = 0;
  if (isSuccess) {
    // 成功锁定今日/或手动成功：下一次请求时间固定为接下来一天的 00:00 (北京时间)
    nextRequestTime = getNextDayMidnightEpochMs(nowMs);
  } else if (lastFailedTime > 0) {
    // 失败重试中：下一次请求时间为 失败时间 + 冷却时间
    nextRequestTime = lastFailedTime + retryCooldownMs;
  } else {
    nextRequestTime = nowMs;
  }
  const countdownSeconds = Math.max(0, Math.floor((nextRequestTime - nowMs) / 1000));
  return {
    nextRequestTime,
    countdownSeconds,
    nextRequestTimeStr: formatBeijingDateTime(nextRequestTime)
  };
}

/**
 * 解析 HH:mm 格式时间字符串，无效时默认回退为 21:30
 */
export function parseTimeHm(timeStr = "21:30") {
  const s = String(timeStr || "").trim().toLowerCase();
  if (s === "off" || s === "manual" || s === "none") {
    return { hour: 21, minute: 30, normalized: "21:30" };
  }
  const m = s.match(/^(\d{1,2}):(\d{1,2})$/);
  if (m) {
    const hour = Number(m[1]);
    const minute = Number(m[2]);
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return { hour, minute, normalized: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` };
    }
  }
  return { hour: 21, minute: 30, normalized: "21:30" };
}

/**
 * 按北京时间每日固定目标时间 (如 21:30) 计算下次拉取时间与倒计时秒数
 */
export function computeDailyTargetMeta({
  targetTimeStr = "21:30",
  isTodayLocked = false,
  lastFailedTime = 0,
  retryCooldownMs = 1800000,
  nowMs = Date.now()
} = {}) {
  const { hour, minute, normalized } = parseTimeHm(targetTimeStr);
  const bjOffsetMs = 8 * 60 * 60 * 1000;
  const bjTime = new Date(nowMs + bjOffsetMs);
  const y = bjTime.getUTCFullYear();
  const m = bjTime.getUTCMonth();
  const d = bjTime.getUTCDate();
  const todayTargetMs = Date.UTC(y, m, d, hour, minute, 0) - bjOffsetMs;
  const tomorrowTargetMs = Date.UTC(y, m, d + 1, hour, minute, 0) - bjOffsetMs;

  let nextRequestTime = todayTargetMs;
  if (isTodayLocked || (nowMs >= todayTargetMs && !lastFailedTime)) {
    nextRequestTime = tomorrowTargetMs;
  } else if (nowMs >= todayTargetMs && lastFailedTime > 0) {
    nextRequestTime = lastFailedTime + retryCooldownMs;
  }
  const countdownSeconds = Math.max(0, Math.floor((nextRequestTime - nowMs) / 1000));
  return {
    nextRequestTime,
    nextRequestTimeStr: formatBeijingDateTime(nextRequestTime),
    countdownSeconds,
    targetTimeStr: normalized
  };
}

/**
 * 解析上游 Subscription-Userinfo 响应头
 */
export function parseSubscriptionUserinfo(headerVal = "") {
  if (!headerVal || typeof headerVal !== "string") return null;
  const fields = {};
  for (const part of headerVal.split(";")) {
    const kv = part.trim().match(/^([a-zA-Z]+)\s*=\s*(-?\d+(?:\.\d+)?)$/);
    if (kv) fields[kv[1].toLowerCase()] = Number(kv[2]);
  }
  if (fields.upload === undefined && fields.download === undefined && fields.total === undefined && fields.expire === undefined) {
    return null;
  }
  const upload = Math.max(0, Number(fields.upload) || 0);
  const download = Math.max(0, Number(fields.download) || 0);
  const used = upload + download;
  const total = Math.max(0, Number(fields.total) || 0);
  const expire = Number(fields.expire) || 0;
  const toGb = bytes => (bytes / 1073741824).toFixed(2);
  const usedGb = toGb(used);
  const totalGb = total > 0 ? toGb(total) : "0.00";
  const remainingGb = total > 0 ? toGb(Math.max(0, total - used)) : "-";
  let expireDate = "长期有效";
  if (expire > 0) {
    const expireMs = expire > 1e12 ? expire : expire * 1000;
    expireDate = formatBeijingDateTime(expireMs).slice(0, 10);
  }
  const quotaPart = total > 0 ? `已用 ${usedGb} GB / 总计 ${totalGb} GB (剩余 ${remainingGb} GB)` : `已用 ${usedGb} GB`;
  return { upload, download, used, total, expire, usedGb, totalGb, remainingGb, expireDate, summaryText: `${quotaPart} · 到期 ${expireDate}` };
}
