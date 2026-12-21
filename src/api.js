/**
 * 内部 API 路由处理模块 (/api/cron, /api/test-bark, /api/save-bark, /api/extra-preview)
 */

import { handleScheduledTask, getSavedConfig, saveConfig } from "./manager.js";
import { listExtraConfigs, normalizeSavedExtraSubs } from "./extra-registry.js";
import { resolveExtraSubscription, handleAllExtraScheduledTasks, getExtraCacheVersion } from "./extra-sub.js";
import { sendBarkNotification, sendExtraClientFetchPush } from "./bark.js";
import { renameExtraNodes } from "./renamer.js";
import { extractNodeDisplayName } from "./ui-extra.js";
import { toBase64 } from "./utils.js";

function formatExtraSources(sources = [], renameOpts = {}) {
  return (Array.isArray(sources) ? sources : []).map(src => {
    const nodes = renameExtraNodes(src.nodes || [], renameOpts);
    const nodeDetails = nodes.map(uri => ({ proto: (uri.split("://")[0] || "node").toLowerCase(), name: extractNodeDisplayName(uri), uri }));
    return { ...src, nodes, nodeCount: nodes.length, nodeDetails };
  });
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders }
  });
}

/**
 * 分发 /api/* 与 /cron 路由；不匹配时返回 null 交由主入口继续处理
 */
export async function handleApiRequest({ request, pathname, searchParams, env, ctx }) {
  // 1. 定时任务主动触发端点（同时驱动主免费源与独立定时订阅）
  if (pathname === "/api/cron" || pathname === "/cron") {
    const secret = env.CRON_SECRET || "";
    if (secret && searchParams.get("secret") !== secret && searchParams.get("token") !== secret) {
      return jsonResponse({ success: false, error: "CRON_SECRET 校验未通过" }, 401);
    }
    try {
      const [main, extra] = await Promise.all([
        handleScheduledTask(env, ctx),
        handleAllExtraScheduledTasks(env, ctx)
      ]);
      return jsonResponse({
        success: true,
        message: main?.message || "定时任务执行完成",
        main,
        extra
      }, 200, { "Cache-Control": "no-store" });
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  }

  // 2. Bark 测试与保存 API
  if (pathname === "/api/test-bark" || pathname === "/api/save-bark") {
    try {
      if (pathname === "/api/test-bark") {
        let bodyJson = {};
        if (request.method === "POST") bodyJson = await request.json().catch(() => ({}));
        const saved = await getSavedConfig(env);
        const srv = bodyJson.server || searchParams.get("server") || saved.barkServer || env.BARK_SERVER || "https://api.day.app";
        const k = (bodyJson.key || searchParams.get("key") || saved.barkKey || env.BARK_KEY || "").trim();
        if (!k) {
          return jsonResponse({
            success: false,
            error: "未检测到 Bark 设备 Key。排查建议：1. 直接在页面【设备Key】输入框粘贴后测试；2. 若在 Cloudflare 环境变量中添加了 BARK_KEY，需在 Deployments 重新部署(Redeploy)才能生效。"
          }, 400);
        }
        const res = await sendBarkNotification({
          server: srv,
          key: k,
          title: "【ParseFree】Bark 推送服务配置测试",
          body: `🎉 恭喜！Bark 推送服务已成功连接，当前配置生效正常。\n测试时间：${new Date().toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai" })}`,
          group: "ParseFree"
        });
        return jsonResponse(res, res.success ? 200 : 400);
      }

      if (pathname === "/api/save-bark" && request.method === "POST") {
        const bodyJson = await request.json().catch(() => ({}));
        const res = await saveConfig(env, bodyJson);
        return jsonResponse(res, res.success ? 200 : 500);
      }
    } catch (apiErr) {
      return jsonResponse({ success: false, error: "接口服务异常: " + apiErr.message }, 500);
    }
  }

  // 2.5 保存独立订阅配置列表（绑定 PARSEFREE_KV 时跨设备/客户端/Cron 全局生效）
  if (pathname === "/api/save-extra" && request.method === "POST") {
    try {
      const bodyJson = await request.json().catch(() => ({}));
      const extraSubs = normalizeSavedExtraSubs(bodyJson.extraSubs || []);
      const deletedExtraIds = Array.isArray(bodyJson.deletedExtraIds) ? [...new Set(bodyJson.deletedExtraIds.map(x => String(x || "").trim()).filter(Boolean))] : [];
      const res = await saveConfig(env, { extraSubs, deletedExtraIds });
      return jsonResponse({
        success: Boolean(res.success), kvBound: Boolean(res.kvBound), savedCount: extraSubs.length,
        message: res.kvBound ? `已保存 ${extraSubs.length} 个订阅至云端 KV` : "已保存至当前浏览器本地（绑定 PARSEFREE_KV 可同步云端与定时）"
      }, res.success ? 200 : 500);
    } catch (err) {
      return jsonResponse({ success: false, error: "保存订阅失败: " + err.message }, 500);
    }
  }

  // 3. 独立订阅即时拉取测试与节点明细预览 API
  if (pathname === "/api/extra-preview") {
    try {
      const isPost = request.method === "POST";
      const bodyJson = isPost ? await request.json().catch(() => ({})) : {};
      const pickParam = (bodyKey, ...queryKeys) => {
        if (isPost) return bodyJson[bodyKey] !== undefined ? bodyJson[bodyKey] : "";
        for (const k of queryKeys) {
          const val = searchParams.get(k);
          if (val !== null && val !== undefined) return val;
        }
        return "";
      };
      const firstName = isPost ? (bodyJson.firstName !== undefined ? bodyJson.firstName : null) : searchParams.get("first_name");
      const prefix = isPost ? (bodyJson.prefix !== undefined ? bodyJson.prefix : null) : searchParams.get("prefix");
      const schedVal = isPost ? (bodyJson.scheduleEnabled !== undefined ? bodyJson.scheduleEnabled : null) : searchParams.get("extra_schedule");
      const data = await resolveExtraSubscription({
        requestedId: pickParam("id", "id"),
        requestedUrl: pickParam("url", "url", "extra_url"),
        requestedName: pickParam("name", "name", "extra_name"),
        requestedUa: pickParam("uaMode", "ua", "extra_ua"),
        requestedMode: pickParam("dateMode", "mode", "extra_mode"),
        requestedTime: pickParam("scheduleTime", "time", "extra_time"),
        requestedSchedule: schedVal,
        requestedFirstName: firstName, requestedPrefix: prefix,
        forceRefresh: isPost ? (bodyJson.forceRefresh !== undefined ? Boolean(bodyJson.forceRefresh) : true) : true,
        triggerSource: "手动拉取预览", env, ctx
      });
      const renameOpts = { firstName: data.firstName, prefix: data.prefix, sourceDate: data.sourceDate };
      const renamedNodes = renameExtraNodes(data.nodes || [], renameOpts);
      const nodeDetails = renamedNodes.map(uri => ({ proto: (uri.split("://")[0] || "node").toLowerCase(), name: extractNodeDisplayName(uri), uri }));
      const sources = formatExtraSources(data.sources, renameOpts);
      return jsonResponse({
        success: Boolean(data.configured && !data.error && renamedNodes.length > 0) || Boolean(data.configured && data.isYaml && !data.error),
        id: data.id, configured: data.configured, name: data.name, targetUrl: data.targetUrl,
        sourceDate: data.sourceDate, isToday: data.isToday, isTodayLocked: data.isTodayLocked,
        isYaml: data.isYaml, uaUsed: data.uaUsed, scheduleEnabled: data.scheduleEnabled, userinfo: data.userinfo,
        statusMsg: data.statusMsg, error: data.error || "",
        timing: { lastRequestTimeStr: data.lastRequestTimeStr, nextRequestTimeStr: data.nextRequestTimeStr, countdownSeconds: data.countdownSeconds },
        nodes: renamedNodes, nodeDetails, sources
      }, 200, { "Cache-Control": "no-store" });
    } catch (err) {
      return jsonResponse({ success: false, error: "预览异常: " + err.message }, 500);
    }
  }

  return null;
}

function scheduleExtraClientPush({ ctx, env, subName, clientUa, clientIp, region, formatLabel, nodeCount, sourceDate }) {
  if (!ctx || typeof ctx.waitUntil !== "function") return;
  ctx.waitUntil(getSavedConfig(env).then(saved => sendExtraClientFetchPush({
    subName, clientUa, clientIp, region, format: formatLabel, nodeCount, sourceDate, env, savedConfig: saved
  })));
}

/**
 * 处理独立订阅客户端路由 (/extra/clash, /extra/sub, /extra/sub?b64=1)
 */
export async function handleExtraSubRequest({ request, url, pathname, searchParams, env, ctx, workerVersion }) {
  const exMatch = pathname.match(/^\/extra\/(?:([^/]+)\/)?(clash|sub)\/?$/);
  const isLegacySubPrefix = pathname.startsWith("/extra/sub/");
  if (!exMatch && !isLegacySubPrefix) return null;

  const routeId = exMatch?.[1] || searchParams.get("id") || "";
  const routeAction = exMatch?.[2] || "sub";
  const clientUa = request.headers.get("user-agent") || "";
  const clientIp = request.headers.get("cf-connecting-ip") || request.headers.get("x-real-ip") || "";
  const region = request.cf && request.cf.country ? `${request.cf.country}${request.cf.city ? "-" + request.cf.city : ""}` : "";
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const exFormat = (searchParams.get("format") || "").toLowerCase();
  const exB64 = searchParams.get("b64") === "1" || searchParams.get("b64") === "true" || exFormat === "base64" || exFormat === "b64";
  const exForce = searchParams.get("refresh") === "1" || searchParams.get("force") === "1";
  const exFilter = searchParams.get("filter") || "";
  const wantClash = routeAction === "clash" || exFormat === "clash" || exFormat === "yaml"
    || (routeAction === "sub" && !exB64 && !exFormat && (clientUa.toLowerCase().includes("mihomo") || clientUa.toLowerCase().includes("clash")));

  const exCacheUrl = new URL(url.toString());
  exCacheUrl.searchParams.set("_worker_v", workerVersion);
  exCacheUrl.searchParams.set("_edv", String(getExtraCacheVersion()));
  const exCacheKey = new Request(exCacheUrl.toString(), request);
  if (cache && !exForce && request.method === "GET") {
    const exCached = await cache.match(exCacheKey);
    if (exCached) {
      scheduleExtraClientPush({
        ctx, env, subName: decodeURIComponent(exCached.headers.get("X-Extra-Name") || "HOS WARP"),
        clientUa, clientIp, region, formatLabel: decodeURIComponent(exCached.headers.get("X-Extra-Format") || "订阅"),
        nodeCount: Number(exCached.headers.get("X-Total-Nodes")) || 0, sourceDate: decodeURIComponent(exCached.headers.get("X-Source-Date") || "")
      });
      const resCopy = new Response(exCached.body, exCached);
      resCopy.headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
      return resCopy;
    }
  }

  const rawSrcIdx = searchParams.get("source_idx");
  const reqSrcIdx = rawSrcIdx !== null && rawSrcIdx !== "" && !Number.isNaN(Number(rawSrcIdx)) ? Number(rawSrcIdx) : null;
  const extraData = await resolveExtraSubscription({
    requestedId: routeId,
    requestedUrl: searchParams.get("extra_url") || searchParams.get("url") || searchParams.get("source") || "",
    requestedName: searchParams.get("extra_name") || "", requestedUa: searchParams.get("extra_ua") || "",
    requestedMode: searchParams.get("extra_mode") || "", requestedTime: searchParams.get("extra_time") || "",
    requestedSchedule: searchParams.get("extra_schedule"),
    requestedFirstName: searchParams.get("first_name"), requestedPrefix: searchParams.get("prefix"),
    requestedSourceIdx: reqSrcIdx, forceRefresh: exForce, triggerSource: "独立订阅拉取触发", env, ctx
  });
  if (!extraData.configured) return new Response("尚未配置独立订阅地址 (EXTRA_SUB_URL)", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  if (extraData.error && !extraData.rawContent) return new Response(`Error: ${extraData.error}`, { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8" } });

  let bodyText = "", contentType = "text/plain; charset=utf-8", formatLabel = exB64 ? "Base64" : "明文", outNodeCount = extraData.nodes.length;
  if (wantClash && extraData.isYaml) {
    bodyText = extraData.rawContent; contentType = "text/yaml; charset=utf-8"; formatLabel = "Mihomo YAML";
  } else {
    let exNodes = renameExtraNodes(extraData.nodes, { firstName: extraData.firstName, prefix: extraData.prefix, sourceDate: extraData.sourceDate });
    if (exFilter) {
      const kw = exFilter.toLowerCase();
      exNodes = exNodes.filter(n => { try { return decodeURIComponent(n).toLowerCase().includes(kw); } catch (e) { return n.toLowerCase().includes(kw); } });
    }
    outNodeCount = exNodes.length;
    bodyText = exB64 ? toBase64(exNodes.join("\n")) : exNodes.join("\n");
  }

  const exHeaders = {
    "Content-Type": contentType, "Cache-Control": "no-cache, no-store, must-revalidate",
    "Pragma": "no-cache", "Expires": "0", "Access-Control-Allow-Origin": "*", "Profile-Update-Interval": "6",
    "Content-Disposition": `attachment; filename="ParseFree_Extra_${extraData.sourceDate || "sub"}.${wantClash && extraData.isYaml ? "yaml" : "txt"}"`,
    "X-Total-Nodes": String(outNodeCount), "X-Source-Date": encodeURIComponent(String(extraData.sourceDate || "")),
    "X-Extra-Name": encodeURIComponent(String(extraData.name || "HOS WARP")), "X-Extra-Format": encodeURIComponent(formatLabel)
  };
  if (extraData.userinfoRaw) exHeaders["Subscription-Userinfo"] = extraData.userinfoRaw;
  if (ctx && typeof ctx.waitUntil === "function" && cache) {
    ctx.waitUntil(cache.put(exCacheKey, new Response(bodyText, { status: 200, headers: { ...exHeaders, "Cache-Control": "public, max-age=60" } })));
  }
  scheduleExtraClientPush({ ctx, env, subName: extraData.name, clientUa, clientIp, region, formatLabel, nodeCount: outNodeCount, sourceDate: extraData.sourceDate });
  return new Response(bodyText, { status: 200, headers: exHeaders });
}

/**
 * 构建控制台多独立订阅 Tab 视图数据列表（单订阅异常隔离，绝不影响主控制台）
 */
export async function buildExtraDashboardViews({ baseUrl, authToken, searchParams, env, ctx }) {
  const savedConfig = await getSavedConfig(env);
  const configs = listExtraConfigs(env, savedConfig);
  const reqExUrl = searchParams.get("extra_url") || "";
  const targetTab = searchParams.get("tab") || "";
  const isLocalTab = Boolean(targetTab && targetTab.startsWith("local-"));
  const matchedEnv = configs.find(c => c.id === targetTab);
  const overrideId = reqExUrl && !isLocalTab ? (matchedEnv ? matchedEnv.id : ((!targetTab || targetTab === "extra") ? configs[0].id : "")) : "";

  return Promise.all(configs.map(async cfg => {
    try {
      const applyOverride = cfg.id === overrideId;
      const exData = await resolveExtraSubscription({
        requestedId: cfg.id,
        requestedUrl: applyOverride ? reqExUrl : "",
        requestedName: applyOverride ? (searchParams.get("extra_name") || "") : "",
        requestedUa: applyOverride ? (searchParams.get("extra_ua") || "") : "",
        requestedMode: applyOverride ? (searchParams.get("extra_mode") || "") : "",
        requestedTime: applyOverride ? (searchParams.get("extra_time") || "") : "",
        requestedSchedule: applyOverride ? searchParams.get("extra_schedule") : null,
        requestedFirstName: applyOverride ? searchParams.get("extra_first_name") : null,
        requestedPrefix: applyOverride ? searchParams.get("extra_prefix") : null,
        forceRefresh: searchParams.get("extra_refresh") === "1" && (!targetTab || targetTab === cfg.id || targetTab === "extra"),
        triggerSource: "控制台访问触发", env, ctx
      });
      const exQuery = [];
      if (authToken) exQuery.push(`token=${encodeURIComponent(authToken)}`);
      if (applyOverride && reqExUrl) exQuery.push(`extra_url=${encodeURIComponent(reqExUrl)}`);
      if (applyOverride && searchParams.get("extra_name")) exQuery.push(`extra_name=${encodeURIComponent(searchParams.get("extra_name"))}`);
      if (applyOverride && searchParams.get("extra_ua")) exQuery.push(`extra_ua=${encodeURIComponent(searchParams.get("extra_ua"))}`);
      if (applyOverride && searchParams.get("extra_mode")) exQuery.push(`extra_mode=${encodeURIComponent(searchParams.get("extra_mode"))}`);
      if (applyOverride && searchParams.get("extra_time")) exQuery.push(`extra_time=${encodeURIComponent(searchParams.get("extra_time"))}`);
      if (applyOverride && searchParams.get("extra_schedule") !== null) exQuery.push(`extra_schedule=${encodeURIComponent(searchParams.get("extra_schedule"))}`);
      if (applyOverride && searchParams.get("extra_first_name")) exQuery.push(`first_name=${encodeURIComponent(searchParams.get("extra_first_name"))}`);
      if (applyOverride && searchParams.get("extra_prefix")) exQuery.push(`prefix=${encodeURIComponent(searchParams.get("extra_prefix"))}`);
      const exQs = exQuery.length ? `?${exQuery.join("&")}` : "";
      const exB64Qs = exQuery.length ? `?b64=1&${exQuery.join("&")}` : "?b64=1";
      const renameOpts = { firstName: exData.firstName, prefix: exData.prefix, sourceDate: exData.sourceDate };
      const renamedNodes = renameExtraNodes(exData.nodes || [], renameOpts);
      const nodeDetails = renamedNodes.map(uri => ({ proto: (uri.split("://")[0] || "node").toLowerCase(), name: extractNodeDisplayName(uri), uri }));
      const sources = formatExtraSources(exData.sources, renameOpts);
      const pathBase = `${baseUrl}/extra/${encodeURIComponent(cfg.id)}`;
      return { ...exData, nodes: renamedNodes, nodeDetails, sources, clashUrl: `${pathBase}/clash${exQs}`, b64Url: `${pathBase}/sub${exB64Qs}`, subUrl: `${pathBase}/sub${exQs}` };
    } catch (exErr) {
      return { id: cfg.id, name: cfg.name, fromEnv: cfg.fromEnv, configured: false, nodes: [], nodeDetails: [], sources: [], error: exErr.message, statusMsg: "该订阅加载异常，其他订阅不受影响" };
    }
  }));
}
