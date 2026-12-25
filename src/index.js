/**
 * Cloudflare Worker 主入口
 * 支持 HTTP 请求路由处理与 Cron 定时事件监听 (scheduled)
 */

import { parseSubscription } from "./parser.js";
import { toBase64 } from "./utils.js";
import { renderDashboardHtml } from "./ui.js";
import { verifyAuth, buildAuthRequiredResponse } from "./auth.js";
import { resolveSubscriptionData, handleScheduledTask, getSavedConfig, getCacheVersion } from "./manager.js";
import { handleAllExtraScheduledTasks } from "./extra-sub.js";
import { processAndRenameNodes, DEFAULT_FIRST_NODE_NAME, DEFAULT_NODE_PREFIX } from "./renamer.js";
import { sendClientFetchPush } from "./bark.js";
import { handleApiRequest, handleExtraSubRequest, buildExtraDashboardViews } from "./api.js";

const CLIENT_UA_PATTERNS = [
  "clash", "mihomo", "v2ray", "shadowrocket", "quantumult",
  "surge", "sing-box", "nekobox", "surfboard", "curl", "wget"
];

// 版本标识：代码更新后自动使 Cloudflare 旧版本边缘缓存完全失效
const WORKER_VERSION = "3.3.0";

function isProxyClient(userAgent = "") {
  const ua = userAgent.toLowerCase();
  return CLIENT_UA_PATTERNS.some(p => ua.includes(p));
}

function scheduleClientPush({ ctx, env, clientUa, clientIp, region, isB64, sourceType, nodeCount, sourceDate }) {
  if (!ctx || typeof ctx.waitUntil !== "function") return;
  ctx.waitUntil(getSavedConfig(env).then(saved => sendClientFetchPush({
    clientUa, clientIp, region, format: isB64 ? "Base64" : "明文", sourceType, nodeCount, sourceDate, env, savedConfig: saved
  })));
}

export default {
  // HTTP 请求处理
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname, searchParams } = url;

    // 1. 访问鉴权校验（环境变量配置 AUTH_USERNAME / AUTH_PASSWORD / AUTH_TOKEN）
    const isCronRoute = pathname === "/api/cron" || pathname === "/cron";
    const auth = verifyAuth(request, env);
    if (!auth.authenticated && !isCronRoute) {
      if (pathname.startsWith("/api/")) {
        return new Response(JSON.stringify({ success: false, error: "鉴权未通过: 请在请求中携带正确的 token 参数" }), {
          status: 401,
          headers: { "Content-Type": "application/json; charset=utf-8" }
        });
      }
      return buildAuthRequiredResponse();
    }

    // 1.1 API 与独立订阅路由委托
    const apiRes = await handleApiRequest({ request, pathname, searchParams, env, ctx });
    if (apiRes) return apiRes;
    const extraRes = await handleExtraSubRequest({ request, url, pathname, searchParams, env, ctx, workerVersion: WORKER_VERSION });
    if (extraRes) return extraRes;

    const clientUa = request.headers.get("user-agent") || "";
    const clientIp = request.headers.get("cf-connecting-ip") || request.headers.get("x-real-ip") || "";
    const region = request.cf && request.cf.country ? `${request.cf.country}${request.cf.city ? "-" + request.cf.city : ""}` : "";
    const cache = typeof caches !== "undefined" ? caches.default : null;

    // 2. 提取请求参数
    const requestedSource = searchParams.get("source") || searchParams.get("url") || "";
    const requestedType = searchParams.get("type") || ""; // clash | v2ray
    const requestedProvider = searchParams.has("provider") ? (searchParams.get("provider") || "none").toLowerCase() : ""; // all | none | datiya,v2clash
    const requestedInterval = searchParams.get("retry_interval") || searchParams.get("interval") || null;
    const format = (searchParams.get("format") || "").toLowerCase();
    const isB64 = searchParams.get("b64") === "1" || searchParams.get("b64") === "true" || format === "base64" || format === "b64";
    const filterKeyword = searchParams.get("filter") || "";
    const forceRefresh = searchParams.get("refresh") === "1" || searchParams.get("force") === "1";

    // 节点自定义名称与前缀参数（支持环境变量与 URL 参数）
    const firstName = searchParams.get("first_name") || searchParams.get("ad_name") || env.FIRST_NODE_NAME || DEFAULT_FIRST_NODE_NAME;
    const prefix = searchParams.get("prefix") !== null ? searchParams.get("prefix") : (env.NODE_PREFIX !== undefined ? env.NODE_PREFIX : DEFAULT_NODE_PREFIX);

    // 3. 边缘缓存处理 (注入版本号与数据版本，定时任务更新或改版时旧缓存立即失效)
    const isSubRoute = pathname === "/sub" || pathname === "/txt" || pathname.startsWith("/sub/");
    const isClientRequest = isSubRoute || isB64 || format !== "" || isProxyClient(clientUa);
    const cacheKeyUrl = new URL(url.toString());
    cacheKeyUrl.searchParams.set("_worker_v", WORKER_VERSION);
    cacheKeyUrl.searchParams.set("_dv", String(getCacheVersion()));
    const cacheKey = new Request(cacheKeyUrl.toString(), request);
    if (cache && !forceRefresh && request.method === "GET") {
      const cached = await cache.match(cacheKey);
      if (cached) {
        if (isClientRequest) {
          scheduleClientPush({
            ctx, env, clientUa, clientIp, region, isB64,
            sourceType: decodeURIComponent(cached.headers.get("X-Source-Type") || "clash"),
            nodeCount: Number(cached.headers.get("X-Total-Nodes")) || 0,
            sourceDate: decodeURIComponent(cached.headers.get("X-Source-Date") || "")
          });
        }
        // 确保客户端始终收到禁止本地缓存标头，避免手机客户端缓存旧备注
        const clientRes = new Response(cached.body, cached);
        clientRes.headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
        clientRes.headers.set("Pragma", "no-cache");
        clientRes.headers.set("Expires", "0");
        return clientRes;
      }
    }

    try {
      // 4. 解析与获取订阅数据（智能日期状态机或手动模式）
      const data = await resolveSubscriptionData({
        requestedSource, requestedType, requestedProvider, requestedInterval, forceRefresh, env, ctx,
        triggerSource: isClientRequest ? "订阅拉取触发" : "控制台访问触发"
      });
      let nodes = data.isDisabled ? [] : (Array.isArray(data.parsedNodes) && data.parsedNodes.length > 0 ? data.parsedNodes : parseSubscription(data.content));
      if (!data.isDisabled) {
        nodes = processAndRenameNodes(nodes, { firstName, prefix, sourceDate: data.sourceDate });
        if (filterKeyword) {
          const kw = filterKeyword.toLowerCase();
          nodes = nodes.filter(n => decodeURIComponent(n).toLowerCase().includes(kw));
        }
      }
      const renamedProviderSources = data.isDisabled ? [] : (data.providerSources || []).map(s => {
        let srcNodes = processAndRenameNodes(Array.isArray(s.nodes) ? s.nodes : [], { firstName, prefix, sourceDate: s.date || data.sourceDate });
        if (filterKeyword) {
          const kw = filterKeyword.toLowerCase();
          srcNodes = srcNodes.filter(n => { try { return decodeURIComponent(n).toLowerCase().includes(kw); } catch (e) { return n.toLowerCase().includes(kw); } });
        }
        return { ...s, nodes: srcNodes, nodeCount: srcNodes.length };
      });

      // 7. 客户端请求 -> 输出纯文本节点列表或 Base64 订阅
      if (isClientRequest) {
        let bodyText = nodes.join("\n");
        if (isB64) {
          bodyText = toBase64(bodyText);
        }

        const headers = {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-cache, no-store, must-revalidate",
          "Pragma": "no-cache",
          "Expires": "0",
          "Access-Control-Allow-Origin": "*",
          "Subscription-Userinfo": "upload=0; download=0; total=10737418240000; expire=0",
          "Profile-Update-Interval": "6",
          "Content-Disposition": `attachment; filename="ParseFree_${data.sourceDate || 'sub'}.txt"`,
          "X-Total-Nodes": String(nodes.length),
          "X-Source-Date": encodeURIComponent(String(data.sourceDate || "unknown")),
          "X-Source-Type": encodeURIComponent(String(data.type)),
          "X-Source-Providers": encodeURIComponent(data.isDisabled ? "none" : (data.providerSources || []).map(s => `${s.id}:${s.date}`).join(",")),
          ...(data.isDisabled ? { "X-Status": "disabled" } : {}),
          "X-Last-Request-Time": encodeURIComponent(data.lastRequestTimeStr || ""),
          "X-Next-Request-Time": encodeURIComponent(data.nextRequestTimeStr || ""),
          "X-Countdown-Seconds": String(data.countdownSeconds || 0)
        };

        const response = new Response(bodyText, { status: 200, headers });
        if (ctx && typeof ctx.waitUntil === "function" && cache) {
          const edgeCacheRes = new Response(bodyText, { status: 200, headers: { ...headers, "Cache-Control": "public, max-age=60" } });
          ctx.waitUntil(cache.put(cacheKey, edgeCacheRes));
        }
        scheduleClientPush({
          ctx, env, clientUa, clientIp, region, isB64,
          sourceType: data.type, nodeCount: nodes.length, sourceDate: data.sourceDate
        });
        return response;
      }

      // 8. 浏览器访问根路径 -> 渲染 Web 控制面板
      const baseUrl = `${url.protocol}//${url.host}`;
      const queryParts = [];
      if (auth.token) queryParts.push(`token=${encodeURIComponent(auth.token)}`);
      if (data.type === "v2ray") queryParts.push("type=v2ray");
      if (data.provider && data.provider !== "all" && data.provider !== "manual") queryParts.push(`provider=${encodeURIComponent(data.provider)}`);
      if (requestedSource) queryParts.push(`source=${encodeURIComponent(requestedSource)}`);
      if (firstName !== DEFAULT_FIRST_NODE_NAME) queryParts.push(`first_name=${encodeURIComponent(firstName)}`);
      if (prefix !== DEFAULT_NODE_PREFIX) queryParts.push(`prefix=${encodeURIComponent(prefix)}`);
      if (requestedInterval) queryParts.push(`retry_interval=${encodeURIComponent(requestedInterval)}`);

      const queryStr = queryParts.length > 0 ? `?${queryParts.join("&")}` : "";
      const b64QueryStr = queryParts.length > 0 ? `?b64=1&${queryParts.join("&")}` : "?b64=1";

      const subUrl = `${baseUrl}/sub${queryStr}`;
      const b64SubUrl = `${baseUrl}/sub${b64QueryStr}`;
      const savedConfig = await getSavedConfig(env);
      const extraViews = await buildExtraDashboardViews({ baseUrl, authToken: auth.token, searchParams, env, ctx });
      const rawTab = searchParams.get("tab") || "main";
      const activeTab = rawTab === "extra" ? (extraViews[0]?.id || "sub-1") : rawTab;

      const html = renderDashboardHtml({
        subUrl, b64SubUrl, nodes, targetUrl: data.targetUrl, sourceDate: data.sourceDate,
        isToday: data.isToday, mode: data.mode, type: data.type, authInfo: auth,
        renameOptions: { firstName, prefix }, retryMinutes: data.retryMinutes, statusMsg: data.statusMsg,
        timing: {
          lastRequestTimeStr: data.lastRequestTimeStr,
          nextRequestTimeStr: data.nextRequestTimeStr,
          countdownSeconds: data.countdownSeconds,
          isToday: data.isToday
        },
        barkConfig: savedConfig,
        provider: data.provider || "all",
        selectedProviders: Array.isArray(data.selectedProviders) ? data.selectedProviders : ["datiya", "v2clash"],
        isDisabled: Boolean(data.isDisabled),
        providerSources: renamedProviderSources,
        extraViews,
        activeTab,
        kvBound: Boolean((env.PARSEFREE_KV || env.KV) && typeof (env.PARSEFREE_KV || env.KV).put === "function")
      });

      const response = new Response(html, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache, no-store, must-revalidate",
          "Pragma": "no-cache",
          "Expires": "0"
        }
      });
      return response;

    } catch (err) {
      return new Response(
        `Error: ${err.message}\n\n请检查源地址是否有效，或稍后重试。`,
        {
          status: 500,
          headers: { "Content-Type": "text/plain; charset=utf-8" }
        }
      );
    }
  },

  // 定时任务 (Cron Trigger) 触发处理
  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.allSettled([
      handleScheduledTask(env, ctx),
      handleAllExtraScheduledTasks(env, ctx)
    ]));
  }
};
