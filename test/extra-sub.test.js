import assert from "assert";
import worker from "../src/index.js";
import { parseSubscription } from "../src/parser.js";
import { renameExtraNodes } from "../src/renamer.js";
import { parseTimeHm, computeDailyTargetMeta, parseSubscriptionUserinfo, formatDate, getBeijingDate } from "../src/utils.js";
import { applyDateTemplate, handleExtraScheduledTask, handleAllExtraScheduledTasks } from "../src/extra-sub.js";
import { listExtraConfigs, parseExtraUrlLines } from "../src/extra-registry.js";
import { buildProviderSourceUrl, parseSelectedFreeProviders, normalizeProviderParam } from "../src/free-sources.js";
import { handleScheduledTask } from "../src/manager.js";
import { processAndRenameNodes } from "../src/renamer.js";
import { buildExtraDashboardViews } from "../src/api.js";
import { renderDashboardHtml } from "../src/ui.js";
import vm from "vm";
import distWorkerModule from "../dist/worker.js";
import rootWorkerModule from "../_worker.js";

const SAMPLE_META_YAML = `
proxies:
  - name: "香港 Reality 01"
    type: vless
    server: hk.example.com
    port: 443
    uuid: 11111111-2222-3333-4444-555555555555
    network: tcp
    tls: true
    flow: xtls-rprx-vision
    servername: www.apple.com
    client-fingerprint: chrome
    reality-opts:
      public-key: pubkey123456
      short-id: abcd1234
  - name: "日本 HY2 01"
    type: hysteria2
    server: jp.example.com
    port: 8443
    ports: 20000-40000
    password: hy2password
    sni: jp.example.com
    obfs: salamander
    obfs-password: obfspass
    skip-cert-verify: true
    alpn:
      - h3
      - h2
  - name: "台湾 Trojan 01"
    type: trojan
    server: tw.example.com
    port: 443
    password: trojanpass
    sni: tw.example.com
    network: ws
    skip-cert-verify: false
    ws-opts:
      path: /ws
      headers:
        Host: cdn.example.com
  - { name: "狮城 SS 01", type: ss, server: sg.example.com, port: 8388, cipher: aes-256-gcm, password: sspass }
proxy-groups:
  - name: "AUTO"
    type: select
    proxies:
      - "香港 Reality 01"
`.trim();

function makeWaitUntil() {
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(Promise.resolve(p)); } };
  return { ctx, flush: () => Promise.all(pending) };
}

async function runExtraTests() {
  console.log("=== 开始测试独立定时订阅频道 (Mihomo / Clash Meta & 小火箭) ===");

  // 1. 动态日期模板与时间工具测试
  const d = new Date(2026, 11, 20);
  assert.strictEqual(applyDateTemplate("https://ex.com/{YYYYMMDD}.yaml", d), "https://ex.com/20261220.yaml");
  assert.strictEqual(applyDateTemplate("https://ex.com/{YYYY-MM-DD}/sub", d), "https://ex.com/2026-12-20/sub");
  assert.strictEqual(applyDateTemplate("https://ex.com/{YYYY}/{MM}/{DD}.yaml", d), "https://ex.com/2026/12/20.yaml");
  assert.strictEqual(applyDateTemplate("https://ex.com/20261101-clash.yaml", d), "https://ex.com/20261220-clash.yaml");
  assert.strictEqual(applyDateTemplate("https://ex.com/2026-11-01/meta.yaml", d), "https://ex.com/2026-12-20/meta.yaml");
  assert.strictEqual(applyDateTemplate("https://ex.com/sub?token=20250101abc", d), "https://ex.com/sub?token=20250101abc", "不能篡改 query token 中的日期数字");
  assert.strictEqual(applyDateTemplate("https://ex.com/20261101-clash.yaml", d, "fixed"), "https://ex.com/20261101-clash.yaml");
  assert.deepStrictEqual(parseTimeHm("bad"), { hour: 21, minute: 30, normalized: "21:30" });
  const beforeTarget = computeDailyTargetMeta({ targetTimeStr: "21:30", nowMs: Date.UTC(2026, 11, 20, 10, 0, 0) }); // BJ 18:00
  assert(beforeTarget.nextRequestTimeStr.endsWith("2026-12-20 21:30:00"), "18:00 应指向今日 21:30");
  const afterLocked = computeDailyTargetMeta({ targetTimeStr: "21:30", isTodayLocked: true, nowMs: Date.UTC(2026, 11, 20, 10, 0, 0) });
  assert(afterLocked.nextRequestTimeStr.endsWith("2026-12-21 21:30:00"), "锁定后应指向明日 21:30");
  const ui = parseSubscriptionUserinfo("upload=1073741824; download=2147483648; total=10737418240; expire=1798675200");
  assert(ui && ui.usedGb === "3.00" && ui.totalGb === "10.00" && ui.remainingGb === "7.00");
  console.log("1. ✓ 动态日期模板、21:30 倒计时与流量头解析通过");

  // 2. Mihomo / Clash Meta YAML 增强解析与缩进数组测试
  const parsed = parseSubscription(SAMPLE_META_YAML);
  assert.strictEqual(parsed.length, 4, "应解析出全部 4 个节点");
  assert(parsed[0].startsWith("vless://") && parsed[0].includes("security=reality") && parsed[0].includes("pbk=pubkey123456") && parsed[0].includes("sid=abcd1234") && parsed[0].includes("flow=xtls-rprx-vision"));
  assert(parsed[1].startsWith("hysteria2://") && parsed[1].includes("obfs=salamander") && parsed[1].includes("obfs-password=obfspass") && parsed[1].includes("mport=20000-40000"));
  assert(parsed[2].startsWith("trojan://") && parsed[2].includes("type=ws") && parsed[2].includes("host=cdn.example.com") && parsed[2].includes("path=%2Fws"));
  assert(parsed[3].startsWith("ss://"));
  // 2.1 WARP / WireGuard / URL-safe Base64 (无 padding + 换行) 解析
  const wgRaw = "wg://privkey123@engage.cloudflareclient.com:2408?publickey=pub123#HOS%20WARP%2001\nwireguard://privkey456@162.159.192.1:2408#HOS%20WARP%2002";
  const urlSafeNoPad = Buffer.from(wgRaw, "utf-8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const wgParsed = parseSubscription(urlSafeNoPad.slice(0, 20) + "\n" + urlSafeNoPad.slice(20));
  assert.strictEqual(wgParsed.length, 2, "应兼容 URL-safe / 缺省 = / 换行的 Base64 WARP 节点");
  const wgYaml = `proxies:\n  - name: "WARP-HK"\n    type: wireguard\n    server: 162.159.192.1\n    port: 2408\n    ip: 172.16.0.2\n    private-key: privabc\n    public-key: pubxyz\n    mtu: 1280\n    reserved: [1, 2, 3]`;
  const wgYamlParsed = parseSubscription(wgYaml);
  assert(wgYamlParsed.length === 1 && wgYamlParsed[0].startsWith("wireguard://") && wgYamlParsed[0].includes("reserved=1%2C2%2C3"));
  // 2.2 含 UTF-8 BOM 的 AmneziaWG (嵌套缩进数组) + MASQUE 双协议 YAML 解析
  const dualWarpYaml = `\uFEFFproxies:\n  - name: "HOS 自动化线路 WG-1"\n    type: wireguard\n    server: 162.159.192.1\n    port: 2408\n    ip: 172.16.0.2\n    ipv6: 2606:4700:110::1\n    private-key: privwg\n    public-key: pubwg\n    pre-shared-key: pskwg\n    allowed-ips:\n      - 0.0.0.0/0\n      - ::/0\n    reserved:\n      - 12\n      - 34\n      - 56\n    amnezia-wg-option:\n      jc: 4\n      jmin: 40\n      jmax: 70\n      s1: 10\n      s2: 20\n      h1: 101\n      h2: 102\n      h3: 103\n      h4: 104\n  - name: "HOS 自动化线路 MASQ2-1"\n    type: masque\n    server: 162.159.198.1\n    port: 443\n    ip: 172.16.0.3\n    private-key: privmq\n    public-key: pubmq\n    sni: engage.cloudflareclient.com\n    mtu: 1280\n    udp: true`;
  const dualParsed = parseSubscription(dualWarpYaml);
  assert.strictEqual(dualParsed.length, 2, "nested YAML arrays must not split proxy items and MASQUE must be parsed");
  assert(dualParsed[0].startsWith("wireguard://") && dualParsed[0].includes("jc=4") && dualParsed[0].includes("h4=104") && dualParsed[0].includes("psk=pskwg") && dualParsed[0].includes("reserved=12%2C34%2C56"));
  assert(dualParsed[1].startsWith("masque://") && dualParsed[1].includes("sni=engage.cloudflareclient.com") && dualParsed[1].includes("udp=1") && dualParsed[1].includes("publickey=pubmq"));
  const uriListMix = "masque://a@1.1.1.1:443#M1\nmasq://b@1.1.1.2:443#M2\namneziawg://c@1.1.1.3:2408#A1\nawg://d@1.1.1.4:2408#A2\nwg://e@1.1.1.5:2408#W1";
  assert.strictEqual(parseSubscription(uriListMix).length, 5, "应识别 masque/masq/amneziawg/awg/wg URI");
  console.log("2. ✓ Clash Meta YAML、WireGuard/AmneziaWG、MASQUE 与 URL-safe Base64 解析通过");

  // 3. 默认保留原始名称 vs 可选改名
  const keepNames = renameExtraNodes(parsed, { firstName: "", prefix: "", sourceDate: "20261220" });
  assert.deepStrictEqual(keepNames, parsed, "默认必须完全保留原始节点名称");
  const customNames = renameExtraNodes(parsed, { firstName: "备用首节点", prefix: "备用-", sourceDate: "20261220" });
  assert(decodeURIComponent(customNames[0].split("#")[1]) === "备用首节点20");
  assert(decodeURIComponent(customNames[1].split("#")[1]) === "备用-日本 HY2 01");
  console.log("3. ✓ 独立订阅默认保留原名与可选自定义改名通过");

  // 4. Mock fetch 测试 UA 自适应降级、原样透传、Base64、Preview、Bark 复用与分组区分
  const barkCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://bark.test/")) {
      barkCalls.push({ url: u, payload: JSON.parse(init.body) });
      return new Response(JSON.stringify({ code: 200, message: "success" }), { status: 200 });
    }
    const ua = String(init.headers?.["User-Agent"] || init.headers?.["user-agent"] || "");
    if (u.includes("fallback-sr.test")) {
      if (ua.toLowerCase().includes("mihomo")) return new Response("forbidden", { status: 403 });
      return new Response(Buffer.from(parsed.join("\n")).toString("base64"), {
        status: 200, headers: { "subscription-userinfo": "upload=0; download=1073741824; total=5368709120; expire=0" }
      });
    }
    if (u.includes("clash-ua-only.test")) {
      if (!ua.toLowerCase().includes("clash")) return new Response("<!DOCTYPE html>denied", { status: 403 });
      return new Response(Buffer.from("wireguard://priv@162.159.192.1:2408#WARP-1").toString("base64"), { status: 200 });
    }
    if (u.includes("always-403.test")) {
      return new Response("forbidden", { status: 403 });
    }
    if (u.includes("meta.test")) {
      return new Response(SAMPLE_META_YAML, {
        status: 200, headers: { "subscription-userinfo": "upload=1073741824; download=1073741824; total=10737418240; expire=1798675200" }
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const todayStr = formatDate(getBeijingDate());
    const env = {
      EXTRA_SUB_URL: "https://meta.test/{YYYYMMDD}.yaml",
      EXTRA_SUB_NAME: "自用备用",
      EXTRA_SUB_TIME: "00:00",
      BARK_SERVER: "https://bark.test",
      BARK_KEY: "shared-bark-key"
    };

    // 4.1 预览 API
    const w1 = makeWaitUntil();
    const resPreview = await worker.fetch(new Request("http://localhost/api/extra-preview", { method: "POST" }), env, w1.ctx);
    await w1.flush();
    assert.strictEqual(resPreview.status, 200);
    const previewJson = await resPreview.json();
    assert.strictEqual(previewJson.success, true);
    assert.strictEqual(previewJson.nodes.length, 4);
    assert.strictEqual(previewJson.nodeDetails[0].name, "香港 Reality 01");
    assert(previewJson.targetUrl.includes(todayStr));
    assert(previewJson.userinfo && previewJson.userinfo.usedGb === "2.00");

    // 4.2 /extra/clash 原样透传 YAML
    const w2 = makeWaitUntil();
    const resClash = await worker.fetch(new Request("http://localhost/extra/clash"), env, w2.ctx);
    await w2.flush();
    assert.strictEqual(resClash.status, 200);
    assert(resClash.headers.get("Content-Type").includes("text/yaml"));
    assert(resClash.headers.get("Subscription-Userinfo").includes("total=10737418240"));
    const yamlOut = await resClash.text();
    assert(yamlOut.includes("proxy-groups:") && yamlOut.includes("reality-opts:"));

    // 4.3 /extra/sub?b64=1 小火箭 Base64
    const w3 = makeWaitUntil();
    const resB64 = await worker.fetch(new Request("http://localhost/extra/sub?b64=1"), env, w3.ctx);
    await w3.flush();
    assert.strictEqual(resB64.status, 200);
    const decoded = Buffer.from(await resB64.text(), "base64").toString("utf-8");
    assert(decoded.includes(encodeURIComponent("香港 Reality 01")));

    // 4.4 UA 自适应降级 (mihomo 403 -> shadowrocket 200)
    const w4 = makeWaitUntil();
    const resSr = await worker.fetch(new Request("http://localhost/api/extra-preview", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://fallback-sr.test/{YYYYMMDD}", uaMode: "auto" })
    }), env, w4.ctx);
    await w4.flush();
    const srJson = await resSr.json();
    assert.strictEqual(srJson.success, true);
    assert.strictEqual(srJson.uaUsed, "shadowrocket");

    // 4.5 严格校验 clash UA 命中、取消定时手动模式与 403 诊断信息
    const wClashUa = makeWaitUntil();
    const resClashUa = await worker.fetch(new Request("http://localhost/api/extra-preview", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://clash-ua-only.test/sub?token=20250101abc", scheduleEnabled: false })
    }), env, wClashUa.ctx);
    await wClashUa.flush();
    const clashUaJson = await resClashUa.json();
    assert.strictEqual(clashUaJson.success, true);
    assert.strictEqual(clashUaJson.uaUsed, "mihomo");
    assert.strictEqual(clashUaJson.scheduleEnabled, false);
    assert(clashUaJson.timing.nextRequestTimeStr.includes("已取消定时"));

    const manualSkip = await handleExtraScheduledTask({ ...env, EXTRA_SCHEDULE_ENABLED: "0" }, wClashUa.ctx);
    assert.strictEqual(manualSkip.skipped, true);
    assert.strictEqual(manualSkip.manualOnly, true);

    const res403 = await worker.fetch(new Request("http://localhost/api/extra-preview", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://always-403.test/sub?token=abc" })
    }), env, wClashUa.ctx);
    const json403 = await res403.json();
    assert.strictEqual(json403.success, false);
    assert(json403.error.includes("HTTP 403"), "失败诊断应包含真实 HTTP 状态码");

    const defaultEnvRes = await worker.fetch(new Request("http://localhost/api/extra-preview", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://meta.test/{YYYYMMDD}.yaml" })
    }), { BARK_SERVER: "https://bark.test", BARK_KEY: "shared-bark-key" }, wClashUa.ctx);
    const defaultEnvJson = await defaultEnvRes.json();
    assert.strictEqual(defaultEnvJson.name, "HOS WARP", "默认订阅名称应为 HOS WARP");
    console.log("4. ✓ Preview、YAML透传、Base64、UA降级/clash命中、HOS WARP手动模式与403诊断通过");

    // 5. 定时调度与 Bark 复用/分组校验
    const w5 = makeWaitUntil();
    const skipRes = await handleExtraScheduledTask({ ...env, EXTRA_SUB_URL: "https://meta.test/{YYYYMMDD}.yaml", EXTRA_SUB_TIME: "23:59" }, w5.ctx);
    await w5.flush();
    const bjNow = getBeijingDate();
    if (bjNow.getHours() * 60 + bjNow.getMinutes() < 23 * 60 + 59) {
      assert.strictEqual(skipRes.skipped, true, "未到定时时间应跳过");
    }
    assert(barkCalls.length >= 2, "应复用 BARK_KEY 发送更新与拉取通知");
    assert(barkCalls.some(c => c.url.endsWith("/shared-bark-key") && c.payload.group === "ParseFree-独立订阅"));
    assert(barkCalls.some(c => c.url.endsWith("/shared-bark-key") && c.payload.group === "ParseFree-独立订阅拉取"));
    console.log("5. ✓ 定时调度与 Bark 配置复用/独立分组通知验证通过");

    // 6. 打包产物 dist/worker.js 与 _worker.js 独立调用验证
    for (const [label, mod] of [["dist/worker.js", distWorkerModule], ["_worker.js", rootWorkerModule]]) {
      const wb = makeWaitUntil();
      const r1 = await mod.fetch(new Request("http://localhost/extra/clash"), env, wb.ctx);
      assert.strictEqual(r1.status, 200, `${label} /extra/clash 应返回 200`);
      const r2 = await mod.fetch(new Request("http://localhost/extra/sub?b64=1"), env, wb.ctx);
      assert.strictEqual(r2.status, 200, `${label} /extra/sub?b64=1 应返回 200`);
      const r3 = await mod.fetch(new Request("http://localhost/api/extra-preview", { method: "POST" }), env, wb.ctx);
      assert.strictEqual(r3.status, 200, `${label} /api/extra-preview 应返回 200`);
      await wb.flush();
    }
    console.log("6. ✓ 打包产物 dist/worker.js 与 _worker.js 扩展路由完整性验证通过");

    // 7. 多订阅注册表、独立 ID 路由、联合定时任务与多 Tab SSR 渲染校验
    const multiEnv = {
      EXTRA_SUB_URL: "https://meta.test/{YYYYMMDD}.yaml",
      EXTRA_SUB_NAME: "HOS WARP",
      EXTRA_SUB_TIME: "00:00",
      EXTRA_SUB_URL_2: "https://clash-ua-only.test/sub?token=20250101abc",
      EXTRA_SUB_NAME_2: "备用WARP",
      EXTRA_SCHEDULE_ENABLED_2: "0",
      BARK_SERVER: "https://bark.test",
      BARK_KEY: "shared-bark-key"
    };
    const cfgs = listExtraConfigs(multiEnv);
    assert.strictEqual(cfgs.length, 2, "应识别 2 条编号槽位订阅");
    assert.strictEqual(cfgs[0].id, "sub-1");
    assert.strictEqual(cfgs[1].id, "sub-2");
    assert.strictEqual(cfgs[1].scheduleEnabled, false);

    const jsonCfgs = listExtraConfigs({ EXTRA_SUBS_JSON: JSON.stringify([{ id: "vip", name: "VIP", url: "https://meta.test/{YYYYMMDD}.yaml" }]) });
    assert.strictEqual(jsonCfgs.length, 1 && jsonCfgs[0].id === "vip" ? 1 : 0);

    const wm = makeWaitUntil();
    const m1 = await worker.fetch(new Request("http://localhost/extra/sub-1/clash"), multiEnv, wm.ctx);
    const m2 = await worker.fetch(new Request("http://localhost/extra/sub-2/sub?b64=1"), multiEnv, wm.ctx);
    assert.strictEqual(m1.status, 200);
    assert.strictEqual(m2.status, 200);
    assert((await m1.text()).includes("香港 Reality 01"));
    assert(Buffer.from(await m2.text(), "base64").toString("utf-8").includes("WARP-1"));

    const p2 = await worker.fetch(new Request("http://localhost/api/extra-preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "sub-2" })
    }), multiEnv, wm.ctx);
    const p2Json = await p2.json();
    assert.strictEqual(p2Json.id, "sub-2");
    assert.strictEqual(p2Json.name, "备用WARP");
    assert(p2Json.nodeDetails.length === 1 && p2Json.nodeDetails[0].name === "WARP-1");

    const allCron = await handleAllExtraScheduledTasks(multiEnv, wm.ctx);
    assert.strictEqual(allCron.total, 2);
    assert.strictEqual(allCron.results[1].manualOnly, true);

    const views = await buildExtraDashboardViews({ baseUrl: "http://localhost", authToken: "", searchParams: new URLSearchParams("tab=sub-2"), env: multiEnv, ctx: wm.ctx });
    assert.strictEqual(views.length, 2);
    const html = renderDashboardHtml({
      subUrl: "http://localhost/sub", b64SubUrl: "http://localhost/sub?b64=1", nodes: [], targetUrl: "", sourceDate: "20261220",
      isToday: true, mode: "auto", type: "clash", extraViews: views, activeTab: "sub-2"
    });
    assert(html.includes("HOS WARP") && html.includes("备用WARP") && html.includes("batchImportBox") && html.includes("addExtraTab"));
    assert(html.includes("<textarea") && html.includes("extraSourceTabs") && html.includes("selectExtraSource") && html.includes("updateExtraUrlCount"));
    assert(html.includes("保存订阅配置") && !html.includes("应用参数到当前网址") && !html.includes("applyExtraToUrl"), "应统一为唯一保存订阅配置按钮");
    assert(!html.includes("全部合并"), "独立订阅面板不应出现全部合并混排按钮");
    const sm = html.match(/<script>([\s\S]*?)<\/script>/);
    assert(sm, "页面应包含内联 script");
    new vm.Script(sm[1]);

    // 7.1 回归验证：POST /api/extra-preview 不受 URL 栏残留 extra_url 污染，buildExtraDashboardViews 不覆盖 sub-1
    const pollRes = await worker.fetch(new Request("http://localhost/api/extra-preview?extra_url=" + encodeURIComponent("https://clash-ua-only.test/sub?token=20250101abc"), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "sub-1", url: "" })
    }), multiEnv, wm.ctx);
    const pollJson = await pollRes.json();
    assert.strictEqual(pollJson.id, "sub-1");
    assert.strictEqual(pollJson.nodes.length, 4, "POST body url 为空时必须拉取 sub-1 自身 EXTRA_SUB_URL，禁止读 URL 栏 extra_url");
    assert.strictEqual(pollJson.nodeDetails[0].name, "香港 Reality 01");

    const localTabViews = await buildExtraDashboardViews({
      baseUrl: "http://localhost", authToken: "",
      searchParams: new URLSearchParams("tab=local-999&extra_url=" + encodeURIComponent("https://clash-ua-only.test/sub?token=20250101abc")),
      env: multiEnv, ctx: wm.ctx
    });
    assert.strictEqual(localTabViews[0].id, "sub-1");
    assert.strictEqual(localTabViews[0].nodes.length, 4, "tab=local-999 带 extra_url 时绝不能覆盖 sub-1 (HOS WARP)");
    assert.strictEqual(localTabViews[1].id, "sub-2");
    assert.strictEqual(localTabViews[1].nodes.length, 1);

    // 7.2 回归验证：主订阅 Tab 徽标与下方按免费源独立切换预览
    const datiyaNodes = ["ss://YWVz@1.1.1.1:443#" + encodeURIComponent("HOS Daily官方维护20"), "vless://u@1.1.1.2:443#" + encodeURIComponent("HOS自动化线路 D1")];
    const v2clashNodes = ["trojan://p@2.2.2.1:443#" + encodeURIComponent("HOS Daily官方维护20"), "vless://u@2.2.2.2:443#" + encodeURIComponent("HOS自动化线路 V1"), "vmess://e30=@2.2.2.3:443"];
    const mainHtml = renderDashboardHtml({
      subUrl: "http://localhost/sub", b64SubUrl: "http://localhost/sub?b64=1",
      nodes: [...datiyaNodes, ...v2clashNodes], targetUrl: "", sourceDate: "20261220",
      isToday: true, mode: "auto", type: "clash",
      providerSources: [
        { id: "datiya", name: "Datiya", date: "20261220", isToday: true, targetUrl: "https://free.datiya.com/uploads/20261220-clash.yaml", nodeCount: 2, nodes: datiyaNodes },
        { id: "v2clash", name: "V2Clash", date: "20261220", isToday: true, targetUrl: "https://v2clash.blog/Link/20261220-clash.yaml", nodeCount: 3, nodes: v2clashNodes }
      ],
      extraViews: localTabViews, activeTab: "main"
    });
    assert(mainHtml.includes('id="tabBtnMain"') && mainHtml.includes('tab-badge">5</span>'), "主订阅 Tab 应显示自身节点总数徽标");
    assert(mainHtml.includes('id="mainSourceTabs"') && mainHtml.includes("selectMainSource(0)") && mainHtml.includes("selectMainSource(1)"));
    assert(mainHtml.includes("Datiya (2)") && mainHtml.includes("V2Clash (3)"), "主订阅免费源切换按钮应各自显示独立总数");
    assert(mainHtml.includes('id="mainListCount">2</span>'), "默认应展示首个免费源的独立节点数 2，而非汇总 5");
    assert(!mainHtml.includes("全部合并"), "主订阅与独立订阅均不应出现全部合并混排按钮");
    const mainSm = mainHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert(mainSm, "主订阅页面应包含内联 script");
    new vm.Script(mainSm[1]);

    // 8. 单订阅框多行粘贴多条链接解析、并发拉取、部分失败隔离与 source_idx 切换
    const parsedLines = parseExtraUrlLines("https://meta.test/{YYYYMMDD}.yaml\n\n备用WARP|https://clash-ua-only.test/sub?token=20250101abc\nhttps://meta.test/{YYYYMMDD}.yaml");
    assert.strictEqual(parsedLines.length, 2, "应自动忽略空行并去重");
    assert.strictEqual(parsedLines[1].label, "备用WARP");

    const multiUrlPreview = await worker.fetch(new Request("http://localhost/api/extra-preview", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "local-multi",
        name: "合集订阅",
        url: "https://meta.test/{YYYYMMDD}.yaml\n备用WARP|https://clash-ua-only.test/sub?token=20250101abc"
      })
    }), multiEnv, wm.ctx);
    const muJson = await multiUrlPreview.json();
    assert.strictEqual(muJson.success, true);
    assert.strictEqual(muJson.sources.length, 2);
    assert.strictEqual(muJson.sources[0].nodeCount, 4);
    assert.strictEqual(muJson.sources[1].nodeCount, 1);
    assert.strictEqual(muJson.sources[1].label, "备用WARP");
    assert.strictEqual(muJson.nodes.length, 5);

    const partialFailRes = await worker.fetch(new Request("http://localhost/api/extra-preview", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "local-partial",
        url: "https://clash-ua-only.test/sub?token=20250101abc\n坏链|https://always-403.test/sub?token=abc"
      })
    }), multiEnv, wm.ctx);
    const pfJson = await partialFailRes.json();
    assert.strictEqual(pfJson.success, true, "单条失败不影响整体成功");
    assert.strictEqual(pfJson.sources[0].nodeCount, 1);
    assert(pfJson.sources[1].error.includes("HTTP 403"));

    const pickSrcRes = await worker.fetch(new Request("http://localhost/extra/sub-1/sub?source_idx=1&extra_url=" + encodeURIComponent("https://meta.test/{YYYYMMDD}.yaml\nhttps://clash-ua-only.test/sub?token=20250101abc")), multiEnv, wm.ctx);
    const pickText = await pickSrcRes.text();
    assert(pickText.includes("WARP-1") && !pickText.includes("香港 Reality 01"), "source_idx=1 应仅输出第 2 条链接节点");
    console.log("8. ✓ 单订阅多行多链接解析、并发拉取、部分失败隔离与明细切换校验通过");

    // 9. 每日免费源 v2clash.blog 规则与节点水印清理校验
    assert.strictEqual(buildProviderSourceUrl("20261218", "clash", "v2clash"), "https://v2clash.blog/Link/20261218-clash.yaml");
    assert.strictEqual(buildProviderSourceUrl("20261218", "v2ray", "v2clash"), "https://v2clash.blog/Link/20261218-v2ray.txt");
    assert.strictEqual(buildProviderSourceUrl("20261218", "clash", "datiya"), "https://free.datiya.com/uploads/20261218-clash.yaml");
    const watermarked = [
      "ss://YWVz@1.1.1.1:443#" + encodeURIComponent("频道@test"),
      "vless://u@2.2.2.2:443#" + encodeURIComponent("US美国(mibei77.com 米贝节点分享) (2)(v2clash.blog 2026-12.18更新)")
    ];
    const cleaned = processAndRenameNodes(watermarked, { sourceDate: "20261218" });
    assert.strictEqual(decodeURIComponent(cleaned[0].split("#")[1]), "HOS Daily官方维护18");
    assert.strictEqual(decodeURIComponent(cleaned[1].split("#")[1]), "HOS自动化线路 US美国 (2)");
    // 9.1 每日免费源多选勾选解析与全不选取消拉取校验（确保 0 次上游请求）
    assert.deepStrictEqual(parseSelectedFreeProviders("all"), ["datiya", "v2clash"]);
    assert.deepStrictEqual(parseSelectedFreeProviders("datiya,v2clash"), ["datiya", "v2clash"]);
    assert.deepStrictEqual(parseSelectedFreeProviders("v2clash"), ["v2clash"]);
    assert.deepStrictEqual(parseSelectedFreeProviders("none"), []);
    assert.deepStrictEqual(parseSelectedFreeProviders("off"), []);
    assert.strictEqual(normalizeProviderParam([]), "none");
    assert.strictEqual(normalizeProviderParam(["datiya", "v2clash"]), "all");
    assert.strictEqual(normalizeProviderParam(["v2clash"]), "v2clash");

    let upstreamCalls = 0;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (u, init) => { upstreamCalls++; return prevFetch(u, init); };
    try {
      const disSub = await worker.fetch(new Request("http://localhost/sub?provider=none"), {});
      assert.strictEqual(disSub.status, 200);
      assert.strictEqual(await disSub.text(), "");
      assert.strictEqual(disSub.headers.get("X-Total-Nodes"), "0");
      assert.strictEqual(disSub.headers.get("X-Source-Providers"), "none");
      assert.strictEqual(disSub.headers.get("X-Status"), "disabled");

      const disCron = await handleScheduledTask({ FREE_SOURCE_PROVIDER: "none" });
      assert.strictEqual(disCron.disabled, true);
      assert.strictEqual(disCron.skipped, true);
      assert.strictEqual(upstreamCalls, 0, "全不勾选时严禁发起任何上游网络请求");

      const disHtmlRes = await worker.fetch(new Request("http://localhost/?provider=none", { headers: { "user-agent": "Mozilla/5.0" } }), {});
      assert.strictEqual(disHtmlRes.status, 200);
      const disHtml = await disHtmlRes.text();
      assert(disHtml.includes("freeProviderChk") && disHtml.includes("已取消拉取") && !disHtml.includes('name="freeProviderChk" value="datiya" checked') && !disHtml.includes('name="freeProviderChk" value="v2clash" checked'));
      const disScript = disHtml.match(/<script>([\s\S]*?)<\/script>/);
      new vm.Script(disScript[1]);
    } finally {
      globalThis.fetch = prevFetch;
    }
    console.log("9. ✓ v2clash.blog 规则、水印清理、免费源勾选清单与全不选取消拉取 (0请求) 校验通过");

    const rMultiDist = await distWorkerModule.fetch(new Request("http://localhost/extra/sub-2/sub?b64=1"), multiEnv, wm.ctx);
    const rMultiRoot = await rootWorkerModule.fetch(new Request("http://localhost/extra/sub-2/sub?b64=1"), multiEnv, wm.ctx);
    assert.strictEqual(rMultiDist.status, 200);
    assert.strictEqual(rMultiRoot.status, 200);
    await wm.flush();
    console.log("7. ✓ 多订阅注册表、独立ID路由、联合定时任务、多Tab SSR渲染与JS语法校验通过");

    // 10. 统一保存按钮 /api/save-extra KV 云端持久化、自定义 local-* 生效与删除防复活验证
    const kvStore = new Map();
    const fakeKv = {
      async get(k, opts) { const v = kvStore.get(k); if (!v) return null; return opts && opts.type === "json" ? JSON.parse(v) : v; },
      async put(k, v) { kvStore.set(k, String(v)); }
    };
    const kvEnv = { ...multiEnv, PARSEFREE_KV: fakeKv };

    const noKvSave = await worker.fetch(new Request("http://localhost/api/save-extra", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ extraSubs: [{ id: "sub-1", name: "改名后", url: "https://meta.test/{YYYYMMDD}.yaml" }], deletedExtraIds: [] })
    }), multiEnv, wm.ctx);
    const noKvJson = await noKvSave.json();
    assert.strictEqual(noKvSave.status, 200);
    assert.strictEqual(noKvJson.success, true);
    assert.strictEqual(noKvJson.kvBound, false, "未绑定 KV 时应返回 kvBound: false");

    const kvSave = await worker.fetch(new Request("http://localhost/api/save-extra", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extraSubs: [
          { id: "sub-1", name: "HOS WARP 已改名", url: "https://meta.test/{YYYYMMDD}.yaml", uaMode: "mihomo", dateMode: "auto", scheduleEnabled: false, scheduleTime: "20:00", firstName: "首节点", prefix: "前缀-" },
          { id: "local-custom-1", name: "我的机场", url: "https://clash-ua-only.test/sub?token=20250101abc", uaMode: "mihomo", dateMode: "fixed", scheduleEnabled: false, scheduleTime: "22:00", firstName: "", prefix: "" }
        ],
        deletedExtraIds: ["sub-2"]
      })
    }), kvEnv, wm.ctx);
    const kvSaveJson = await kvSave.json();
    assert.strictEqual(kvSaveJson.success, true);
    assert.strictEqual(kvSaveJson.kvBound, true);
    assert.strictEqual(kvSaveJson.savedCount, 2);

    const savedViews = await buildExtraDashboardViews({ baseUrl: "http://localhost", authToken: "", searchParams: new URLSearchParams(), env: kvEnv, ctx: wm.ctx });
    assert.strictEqual(savedViews.length, 2, "已删的 sub-2 不得复活，应严格返回 KV 中保存的 2 个订阅");
    assert.strictEqual(savedViews[0].name, "HOS WARP 已改名");
    assert.strictEqual(savedViews[0].fromKv, true);
    assert.strictEqual(savedViews[0].scheduleEnabled, false);
    assert.strictEqual(savedViews[0].scheduleTime, "20:00");
    assert.strictEqual(savedViews[0].firstName, "首节点");
    assert.strictEqual(savedViews[0].prefix, "前缀-");
    assert.strictEqual(savedViews[1].id, "local-custom-1");
    assert.strictEqual(savedViews[1].name, "我的机场");
    assert.strictEqual(savedViews[1].dateMode, "fixed");

    const kvSub1 = await worker.fetch(new Request("http://localhost/extra/sub-1/sub"), kvEnv, wm.ctx);
    const kvSub1Text = await kvSub1.text();
    assert(kvSub1Text.includes(encodeURIComponent("首节点")) && kvSub1Text.includes(encodeURIComponent("前缀-")), "KV 保存的改名规则应直接在 /extra/sub-1/sub 生效");

    const kvLocal = await worker.fetch(new Request("http://localhost/extra/local-custom-1/sub"), kvEnv, wm.ctx);
    const kvLocalText = await kvLocal.text();
    assert.strictEqual(kvLocal.status, 200);
    assert(kvLocalText.includes("WARP-1"), "KV 保存的 local-* 订阅无需 URL 参数即可直接拉取");

    const kvDelRes = await worker.fetch(new Request("http://localhost/api/save-extra", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extraSubs: [{ id: "local-custom-1", name: "我的机场", url: "https://clash-ua-only.test/sub?token=20250101abc" }],
        deletedExtraIds: ["sub-1", "sub-2"]
      })
    }), kvEnv, wm.ctx);
    assert.strictEqual((await kvDelRes.json()).savedCount, 1);
    const afterDelViews = await buildExtraDashboardViews({ baseUrl: "http://localhost", authToken: "", searchParams: new URLSearchParams(), env: kvEnv, ctx: wm.ctx });
    assert.strictEqual(afterDelViews.length, 1);
    assert.strictEqual(afterDelViews[0].id, "local-custom-1", "删除 sub-1 后刷新不得复活");

    // 10.1 KV 同步状态条与跨设备 SSR 渲染校验
    const kvOnHtml = renderDashboardHtml({
      subUrl: "http://localhost/sub", b64SubUrl: "http://localhost/sub?b64=1", nodes: [], targetUrl: "", sourceDate: "20261220",
      isToday: true, mode: "auto", type: "clash", extraViews: savedViews, activeTab: "sub-1", kvBound: true
    });
    assert(kvOnHtml.includes('id="extraSyncStatus"') && kvOnHtml.includes("已绑定 <code>PARSEFREE_KV</code>"), "kvBound=true 应显示已绑定状态条");
    new vm.Script(kvOnHtml.match(/<script>([\s\S]*?)<\/script>/)[1]);

    const kvOffHtml = renderDashboardHtml({
      subUrl: "http://localhost/sub", b64SubUrl: "http://localhost/sub?b64=1", nodes: [], targetUrl: "", sourceDate: "20261220",
      isToday: true, mode: "auto", type: "clash", extraViews: savedViews, activeTab: "sub-1", kvBound: false
    });
    assert(kvOffHtml.includes('id="extraSyncStatus"') && kvOffHtml.includes("未绑定") && kvOffHtml.includes("PARSEFREE_KV"), "kvBound=false 应显示未绑定警告条");
    new vm.Script(kvOffHtml.match(/<script>([\s\S]*?)<\/script>/)[1]);

    const ssrKvRes = await worker.fetch(new Request("http://localhost/?tab=sub-1&provider=none", { headers: { "user-agent": "Mozilla/5.0" } }), kvEnv, wm.ctx);
    assert.strictEqual(ssrKvRes.status, 200);
    const ssrKvHtml = await ssrKvRes.text();
    assert(ssrKvHtml.includes("已绑定 <code>PARSEFREE_KV</code>") && ssrKvHtml.includes("我的机场"), "绑定 KV 时换设备 SSR 应直接返回已保存的订阅");
    console.log("10. ✓ /api/save-extra KV 云端持久化、自定义 local-* 路由、删除防复活与 KV 同步状态条校验通过");
  } finally {
    globalThis.fetch = origFetch;
  }

  console.log("\n🎉 独立定时订阅全部测试通过！");
}

runExtraTests().catch(err => {
  console.error("❌ 独立订阅测试失败:", err);
  process.exit(1);
});
