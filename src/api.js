/**
 * 内部 API 路由处理模块 (/api/cron, /api/test-bark, /api/save-bark, /api/extra-preview)
 */

import { handleScheduledTask, getSavedConfig, saveConfig } from "./manager.js";
import { resolveExtraSubscription, handleExtraScheduledTask, getExtraCacheVersion } from "./extra-sub.js";
import { sendBarkNotification, sendExtraClientFetchPush } from "./bark.js";
import { renameExtraNodes } from "./renamer.js";
import { extractNodeDisplayName } from "./ui-extra.js";
import { toBase64 } from "./utils.js";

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
        handleExtraScheduledTask(env, ctx)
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

  // 3. 独立订阅即时拉取测试与节点明细预览 API
  if (pathname === "/api/extra-preview") {
    try {
      let bodyJson = {};
      if (request.method === "POST") bodyJson = await request.json().catch(() => ({}));
      const firstName = bodyJson.firstName !== undefined ? bodyJson.firstName : searchParams.get("first_name");
      const prefix = bodyJson.prefix !== undefined ? bodyJson.prefix : searchParams.get("prefix");
      const data = await resolveExtraSubscription({
        requestedUrl: bodyJson.url || searchParams.get("url") || searchParams.get("extra_url") || "",
        requestedName: bodyJson.name || searchParams.get("name") || searchParams.get("extra_name") || "",
        requestedUa: bodyJson.uaMode || searchParams.get("ua") || searchParams.get("extra_ua") || "",
        requestedMode: bodyJson.dateMode || searchParams.get("mode") || searchParams.get("extra_mode") || "",
        requestedTime: bodyJson.scheduleTime || searchParams.get("time") || searchParams.get("extra_time") || "",
        requestedSchedule: bodyJson.scheduleEnabled !== undefined ? bodyJson.scheduleEnabled : searchParams.get("extra_schedule"),
        requestedFirstName: firstName, requestedPrefix: prefix,
        forceRefresh: bodyJson.forceRefresh !== undefined ? Boolean(bodyJson.forceRefresh) : true,
        triggerSource: "手动拉取预览", env, ctx
      });
      const renamedNodes = renameExtraNodes(data.nodes || [], {
        firstName: data.firstName,
        prefix: data.prefix,
        sourceDate: data.sourceDate
      });
      const nodeDetails = renamedNodes.map(uri => ({
        proto: (uri.split("://")[0] || "node").toLowerCase(),
        name: extractNodeDisplayName(uri),
        uri
      }));
      return jsonResponse({
        success: Boolean(data.configured && !data.error && renamedNodes.length > 0) || Boolean(data.configured && data.isYaml && !data.error),
        configured: data.configured,
        name: data.name,
        targetUrl: data.targetUrl,
        sourceDate: data.sourceDate,
        isToday: data.isToday,
        isTodayLocked: data.isTodayLocked,
        isYaml: data.isYaml, uaUsed: data.uaUsed, scheduleEnabled: data.scheduleEnabled, userinfo: data.userinfo,
        statusMsg: data.statusMsg,
        error: data.error || "",
        timing: {
          lastRequestTimeStr: data.lastRequestTimeStr,
          nextRequestTimeStr: data.nextRequestTimeStr,
          countdownSeconds: data.countdownSeconds
        },
        nodes: renamedNodes,
        nodeDetails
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
  const isExtraRoute = pathname === "/extra/sub" || pathname === "/extra/clash" || pathname.startsWith("/extra/sub/");
  if (!isExtraRoute) return null;

  const clientUa = request.headers.get("user-agent") || "";
  const clientIp = request.headers.get("cf-connecting-ip") || request.headers.get("x-real-ip") || "";
  const region = request.cf && request.cf.country ? `${request.cf.country}${request.cf.city ? "-" + request.cf.city : ""}` : "";
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const exFormat = (searchParams.get("format") || "").toLowerCase();
  const exB64 = searchParams.get("b64") === "1" || searchParams.get("b64") === "true" || exFormat === "base64" || exFormat === "b64";
  const exForce = searchParams.get("refresh") === "1" || searchParams.get("force") === "1";
  const exFilter = searchParams.get("filter") || "";
  const wantClash = pathname === "/extra/clash" || exFormat === "clash" || exFormat === "yaml"
    || (pathname === "/extra/sub" && !exB64 && !exFormat && (clientUa.toLowerCase().includes("mihomo") || clientUa.toLowerCase().includes("clash")));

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

  const extraData = await resolveExtraSubscription({
    requestedUrl: searchParams.get("extra_url") || searchParams.get("url") || searchParams.get("source") || "",
    requestedName: searchParams.get("extra_name") || "", requestedUa: searchParams.get("extra_ua") || "",
    requestedMode: searchParams.get("extra_mode") || "", requestedTime: searchParams.get("extra_time") || "",
    requestedSchedule: searchParams.get("extra_schedule"),
    requestedFirstName: searchParams.get("first_name"), requestedPrefix: searchParams.get("prefix"),
    forceRefresh: exForce, triggerSource: "独立订阅拉取触发", env, ctx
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
 * 构建控制台独立订阅 Tab 视图数据（异常隔离，绝不影响主控制台）
 */
export async function buildExtraDashboardView({ baseUrl, authToken, searchParams, env, ctx }) {
  try {
    const reqExUrl = searchParams.get("extra_url") || "", reqExName = searchParams.get("extra_name") || "";
    const reqExUa = searchParams.get("extra_ua") || "", reqExMode = searchParams.get("extra_mode") || "";
    const reqExTime = searchParams.get("extra_time") || "", reqExSchedule = searchParams.get("extra_schedule");
    const reqExFirst = searchParams.get("extra_first_name"), reqExPrefix = searchParams.get("extra_prefix");
    const exData = await resolveExtraSubscription({
      requestedUrl: reqExUrl, requestedName: reqExName, requestedUa: reqExUa, requestedMode: reqExMode,
      requestedTime: reqExTime, requestedSchedule: reqExSchedule, requestedFirstName: reqExFirst, requestedPrefix: reqExPrefix,
      forceRefresh: searchParams.get("extra_refresh") === "1", triggerSource: "控制台访问触发", env, ctx
    });
    const exQuery = [];
    if (authToken) exQuery.push(`token=${encodeURIComponent(authToken)}`);
    if (reqExUrl) exQuery.push(`extra_url=${encodeURIComponent(reqExUrl)}`);
    if (reqExName) exQuery.push(`extra_name=${encodeURIComponent(reqExName)}`);
    if (reqExUa) exQuery.push(`extra_ua=${encodeURIComponent(reqExUa)}`);
    if (reqExMode) exQuery.push(`extra_mode=${encodeURIComponent(reqExMode)}`);
    if (reqExTime) exQuery.push(`extra_time=${encodeURIComponent(reqExTime)}`);
    if (reqExSchedule !== null && reqExSchedule !== "") exQuery.push(`extra_schedule=${encodeURIComponent(reqExSchedule)}`);
    if (reqExFirst) exQuery.push(`first_name=${encodeURIComponent(reqExFirst)}`);
    if (reqExPrefix) exQuery.push(`prefix=${encodeURIComponent(reqExPrefix)}`);
    const exQs = exQuery.length ? `?${exQuery.join("&")}` : "";
    const exB64Qs = exQuery.length ? `?b64=1&${exQuery.join("&")}` : "?b64=1";
    return {
      ...exData,
      nodes: renameExtraNodes(exData.nodes || [], { firstName: exData.firstName, prefix: exData.prefix, sourceDate: exData.sourceDate }),
      clashUrl: `${baseUrl}/extra/clash${exQs}`, b64Url: `${baseUrl}/extra/sub${exB64Qs}`, subUrl: `${baseUrl}/extra/sub${exQs}`
    };
  } catch (exErr) {
    return { configured: false, nodes: [], error: exErr.message, statusMsg: "独立订阅模块异常，主订阅不受影响" };
  }
}
