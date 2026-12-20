import assert from "assert";
import worker from "../src/index.js";
import { parseSubscription } from "../src/parser.js";
import { renameExtraNodes } from "../src/renamer.js";
import { parseTimeHm, computeDailyTargetMeta, parseSubscriptionUserinfo, formatDate, getBeijingDate } from "../src/utils.js";
import { applyDateTemplate, handleExtraScheduledTask } from "../src/extra-sub.js";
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
  console.log("2. ✓ Clash Meta YAML 增强协议与多行缩进数组解析通过");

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
    console.log("4. ✓ Preview API、YAML 原样透传、Base64 输出与 UA 自适应降级通过");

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
  } finally {
    globalThis.fetch = origFetch;
  }

  console.log("\n🎉 独立定时订阅全部测试通过！");
}

runExtraTests().catch(err => {
  console.error("❌ 独立订阅测试失败:", err);
  process.exit(1);
});
