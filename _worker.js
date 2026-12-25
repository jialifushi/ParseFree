/**
 * ParseFree - Cloudflare Worker / Pages 单文件独立运行版本
 * 适合直接复制全文粘贴到 Cloudflare Dashboard 在线代码编辑器中一键保存并部署
 * 或作为 Pages _worker.js 自动运行
 *
 * 核心功能：
 * 1. 每日00点后自动递增更新主免费源地址，成功后锁定并自动清理边缘缓存
 * 2. 新增独立定时订阅频道 (Mihomo / Clash Meta & 小火箭)，默认每日 21:30 拉取 1 次
 * 3. 支持动态日期模板占位符、7 天自动回退、UA 自适应降级及原样 YAML 透传
 * 4. 独立订阅默认保留原始节点名称（可选自定义首节点/前缀），并统一复用 Bark 配置
 * 5. 支持账号密码访问保护（AUTH_PASSWORD / AUTH_USERNAME 环境变量）
 * 6. 支持浏览器双 Tab 可视化面板、独立节点明细预览与筛选、/extra/clash 与 /extra/sub 订阅
 */

// ==================== 1. 通用工具模块 ====================
/**
 * 通用工具与 Base64 编解码助手
 * 兼容 Node.js 与 Cloudflare Worker 运行环境
 */

const DEFAULT_BASE_URL = "https://free.datiya.com";

function toBase64(str) {
  if (typeof btoa === "function") {
    try {
      return btoa(unescape(encodeURIComponent(str)));
    } catch (e) {
      return btoa(str);
    }
  }
  return Buffer.from(str, "utf-8").toString("base64");
}

function fromBase64(str) {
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
function getBeijingDate() {
  const now = new Date();
  return new Date(now.getTime() + (8 * 60 + now.getTimezoneOffset()) * 60000);
}

/**
 * 将 Date 对象格式化为 YYYYMMDD 字符串
 */
function formatDate(d) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}${mm}${dd}`;
}

/**
 * 格式化时间戳为北京时间 (UTC+8) 字符串: YYYY-MM-DD HH:mm:ss
 */
function formatBeijingDateTime(epochMs) {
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
function getNextDayMidnightEpochMs(nowMs = Date.now()) {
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
function computeTimingMeta({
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
function parseTimeHm(timeStr = "21:30") {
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
function computeDailyTargetMeta({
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
function parseSubscriptionUserinfo(headerVal = "") {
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

// ==================== 2. 协议格式化模块 ====================
/**
 * 代理节点协议转换格式化模块
 * 将各协议的代理配置对象转换为标准通用节点分享链接（格式.txt 结构）
 */



function buildQuery(pairs) {
  return pairs.filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&");
}

/**
 * 将单个 Proxy 节点对象转换为标准通用节点链接
 */
function proxyToUri(p) {
  if (!p || !p.type) return null;
  const type = String(p.type).toLowerCase();
  const name = p.name || `${p.server}:${p.port}`;
  const encodedName = encodeURIComponent(name);

  // 1. VMess 协议 (V2RayN 标准 JSON 格式)
  if (type === "vmess") {
    const vmessObj = {
      v: "2",
      ps: name,
      add: String(p.server || ""),
      port: String(p.port || 443),
      id: String(p.uuid || ""),
      aid: String(p.alterId !== undefined ? p.alterId : 0),
      scy: p.cipher || "auto",
      net: p.network || "tcp",
      type: "none",
      host: p["ws-opts"]?.headers?.Host || p["ws-opts"]?.headers?.host || p["ws-headers"]?.Host || p.servername || "",
      path: p["ws-opts"]?.path || p["ws-path"] || "",
      tls: p.tls ? "tls" : "",
      sni: p.servername || p["ws-opts"]?.headers?.Host || "",
      alpn: Array.isArray(p.alpn) ? p.alpn.join(",") : (p.alpn || "")
    };
    if (p["skip-cert-verify"]) vmessObj.verify_cert = false;
    return "vmess://" + toBase64(JSON.stringify(vmessObj));
  }

  // 2. Shadowsocks 协议 (SIP002 标准)
  if (type === "ss") {
    const userinfo = toBase64(`${p.cipher}:${p.password}`);
    return `ss://${userinfo}@${p.server}:${p.port}#${encodedName}`;
  }

  // 3. AnyTLS 协议 (Clash Meta 默认开启 TLS)
  if (type === "anytls") {
    const sec = p.tls !== false ? "tls" : "none";
    const alpn = Array.isArray(p.alpn) ? p.alpn[0] : (p.alpn || "http/1.1");
    const q = buildQuery([
      ["security", sec], ["sni", p.servername || p.sni || ""], ["alpn", alpn],
      ["insecure", p["skip-cert-verify"] ? "1" : "0"], ["fp", p["client-fingerprint"] || "chrome"]
    ]);
    return `anytls://${p.password || p.uuid}@${p.server}:${p.port}?${q}#${encodedName}`;
  }

  // 4. Trojan 协议
  if (type === "trojan") {
    const q = buildQuery([
      ["security", "tls"], ["sni", p.sni || p.servername || p.server], ["type", p.network || ""],
      ["path", p["ws-opts"]?.path || ""], ["host", p["ws-opts"]?.headers?.Host || p["ws-opts"]?.headers?.host || ""],
      ["serviceName", p["grpc-opts"]?.["grpc-service-name"] || ""],
      ["allowInsecure", p["skip-cert-verify"] ? "1" : "0"], ["fp", p["client-fingerprint"] || ""]
    ]);
    return `trojan://${encodeURIComponent(p.password)}@${p.server}:${p.port}?${q}#${encodedName}`;
  }

  // 5. VLESS 协议 (兼容 Clash Meta reality-opts / flow / fp / grpc-opts)
  if (type === "vless") {
    const realityOpts = p["reality-opts"] || p.realityOpts || null;
    const sec = p.tls ? (realityOpts ? "reality" : "tls") : "none";
    const q = buildQuery([
      ["encryption", "none"], ["security", sec], ["type", p.network || "tcp"],
      ["sni", p.servername || p.sni || ""], ["flow", p.flow || ""], ["fp", p["client-fingerprint"] || ""],
      ["pbk", realityOpts?.["public-key"] || ""], ["sid", realityOpts?.["short-id"] || ""],
      ["host", p["ws-opts"]?.headers?.Host || p["ws-opts"]?.headers?.host || ""],
      ["path", p["ws-opts"]?.path || ""], ["serviceName", p["grpc-opts"]?.["grpc-service-name"] || ""],
      ["allowInsecure", p["skip-cert-verify"] ? "1" : ""]
    ]);
    return `vless://${p.uuid}@${p.server}:${p.port}?${q}#${encodedName}`;
  }

  // 6. Hysteria 2 协议 (兼容 obfs / ports / pinSHA256)
  if (type === "hysteria2" || type === "hy2") {
    const q = buildQuery([
      ["sni", p.sni || p.servername || ""], ["insecure", p["skip-cert-verify"] ? "1" : "0"],
      ["obfs", p.obfs || ""], ["obfs-password", p["obfs-password"] || ""],
      ["mport", p.ports || ""], ["pinSHA256", p.fingerprint || ""]
    ]);
    return `hysteria2://${encodeURIComponent(p.password)}@${p.server}:${p.port}?${q}#${encodedName}`;
  }

  // 7. TUIC 协议
  if (type === "tuic") {
    const q = buildQuery([
      ["sni", p.sni || p.servername || ""],
      ["alpn", Array.isArray(p.alpn) ? p.alpn.join(",") : (p.alpn || "")],
      ["congestion_control", p["congestion-controller"] || ""],
      ["udp_relay_mode", p["udp-relay-mode"] || ""],
      ["allow_insecure", p["skip-cert-verify"] ? "1" : ""]
    ]);
    return `tuic://${p.uuid}:${encodeURIComponent(p.password)}@${p.server}:${p.port}?${q}#${encodedName}`;
  }

  // 8. WireGuard / AmneziaWG / WARP 协议
  if (type === "wireguard" || type === "wg" || type === "amneziawg" || type === "awg") {
    const peer = Array.isArray(p.peers) && p.peers[0] ? p.peers[0] : {};
    const awg = p["amnezia-wg-option"] || p.amneziaWgOption || {};
    const addr = [p.ip, p.ipv6].filter(Boolean).join(",");
    const reservedRaw = p.reserved !== undefined ? p.reserved : peer.reserved;
    const reserved = Array.isArray(reservedRaw) ? reservedRaw.join(",") : (reservedRaw || "");
    const q = buildQuery([
      ["publickey", p["public-key"] || p.publicKey || peer["public-key"] || ""],
      ["psk", p["pre-shared-key"] || peer["pre-shared-key"] || ""],
      ["address", addr], ["mtu", p.mtu || ""], ["reserved", reserved],
      ["jc", awg.jc], ["jmin", awg.jmin], ["jmax", awg.jmax], ["s1", awg.s1], ["s2", awg.s2],
      ["h1", awg.h1], ["h2", awg.h2], ["h3", awg.h3], ["h4", awg.h4]
    ]);
    const priv = encodeURIComponent(p["private-key"] || p.privateKey || "");
    const srv = p.server || peer.server || "";
    const port = p.port || peer.port || "";
    return `wireguard://${priv}@${srv}:${port}${q ? "?" + q : ""}#${encodedName}`;
  }

  // 9. MASQUE 协议 (WARP MASQUE)
  if (type === "masque" || type === "masq") {
    const addr = [p.ip, p.ipv6].filter(Boolean).join(",");
    const q = buildQuery([
      ["publickey", p["public-key"] || p.publicKey || ""],
      ["address", addr], ["mtu", p.mtu || ""],
      ["sni", p.sni || p.servername || ""], ["udp", p.udp ? "1" : ""]
    ]);
    const priv = encodeURIComponent(p["private-key"] || p.privateKey || "");
    return `masque://${priv}@${p.server}:${p.port}${q ? "?" + q : ""}#${encodedName}`;
  }

  // 10. SOCKS5 协议
  if (type === "socks5" || type === "socks") {
    const auth = p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password || "")}@` : "";
    return `socks5://${auth}${p.server}:${p.port}#${encodedName}`;
  }

  return null;
}

// ==================== 3. 节点解析模块 ====================
/**
 * 节点配置与订阅文本解析模块
 * 提供轻量无外部依赖的 Clash Flow/Block YAML 解析及通用订阅识别
 */




/**
 * 解析 Flow 风格紧凑键值对（例如 {name: xxx, port: 443, ...}）
 */
function parseFlow(s) {
  s = s.trim();
  if (s.startsWith("{") && s.endsWith("}")) s = s.slice(1, -1).trim();
  const res = {};
  let i = 0;
  const skipWs = () => { while (i < s.length && /\s/.test(s[i])) i++; };

  while (i < s.length) {
    skipWs();
    if (i >= s.length) break;
    let key = "";
    while (i < s.length && s[i] !== ":" && s[i] !== " " && s[i] !== "\t") {
      if (s[i] === "\"" || s[i] === "\x27") {
        const q = s[i++];
        while (i < s.length && s[i] !== q) {
          if (s[i] === "\\") i++;
          key += s[i++];
        }
        i++;
      } else key += s[i++];
    }
    skipWs();
    if (s[i] === ":") i++;
    skipWs();

    let val = null;
    if (s[i] === "{") {
      let depth = 0, st = i;
      while (i < s.length) {
        if (s[i] === "{") depth++;
        else if (s[i] === "}") {
          depth--;
          if (depth === 0) { i++; break; }
        }
        i++;
      }
      val = parseFlow(s.slice(st, i));
    } else if (s[i] === "[") {
      let depth = 0, st = i;
      while (i < s.length) {
        if (s[i] === "[") depth++;
        else if (s[i] === "]") {
          depth--;
          if (depth === 0) { i++; break; }
        }
        i++;
      }
      val = s.slice(st + 1, i - 1).split(",").map(x => x.trim().replace(/^["\x27]|["\x27]$/g, "")).filter(Boolean);
    } else {
      let raw = "";
      if (s[i] === "\"" || s[i] === "\x27") {
        const q = s[i++];
        while (i < s.length && s[i] !== q) {
          if (s[i] === "\\") i++;
          raw += s[i++];
        }
        i++;
      } else {
        while (i < s.length && s[i] !== ",") raw += s[i++];
      }
      raw = raw.trim();
      if (raw === "true") val = true;
      else if (raw === "false") val = false;
      else if (/^-?\d+(\.\d+)?$/.test(raw)) val = Number(raw);
      else val = raw;
    }
    if (key) res[key] = val;
    skipWs();
    if (s[i] === ",") i++;
  }
  return res;
}

/**
 * 轻量解析 Clash YAML 中的 proxies 列表
 * 支持 Flow 紧凑单行格式和 Block 换行缩进格式
 */
function parseYamlProxies(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  let startIdx = -1;
  let baseIndent = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^(\s*)proxies\s*:/);
    if (m) {
      startIdx = i + 1;
      baseIndent = m[1].length;
      break;
    }
  }
  if (startIdx === -1) return [];

  const proxyLines = [];
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.search(/\S/);
    if (indent <= baseIndent && /^[a-zA-Z0-9_-]+\s*:/.test(trimmed)) {
      break;
    }
    proxyLines.push(line);
  }

  const items = [];
  let curItem = [];
  let itemIndent = -1;
  for (let line of proxyLines) {
    const lineIndent = line.search(/\S/);
    if (/^\s*-\s+/.test(line) && (itemIndent === -1 || lineIndent <= itemIndent)) {
      if (itemIndent === -1) itemIndent = lineIndent;
      if (curItem.length > 0) items.push(curItem);
      curItem = [line];
    } else if (curItem.length > 0) {
      curItem.push(line);
    }
  }
  if (curItem.length > 0) items.push(curItem);

  function parseBlock(linesArr) {
    const root = {};
    const stack = [{ indent: -1, obj: root, parent: null, key: "" }];
    for (let rawIdx = 0; rawIdx < linesArr.length; rawIdx++) {
      let line = linesArr[rawIdx];
      const indent = line.search(/\S/);
      const trimmedRaw = line.trim();
      if (!trimmedRaw || trimmedRaw.startsWith("#")) continue;

      // 支持 YAML 缩进数组项（例如 alpn:\n  - h2\n  - http/1.1）
      if (rawIdx > 0 && /^-\s+/.test(trimmedRaw)) {
        while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
          stack.pop();
        }
        const top = stack[stack.length - 1];
        if (top && top.parent && top.key) {
          if (!Array.isArray(top.parent[top.key])) {
            top.parent[top.key] = [];
            top.obj = top.parent[top.key];
          }
          const itemVal = trimmedRaw.replace(/^-\s+/, "").trim().replace(/^["\x27]|["\x27]$/g, "");
          if (itemVal) top.parent[top.key].push(itemVal);
        }
        continue;
      }

      line = trimmedRaw.replace(/^-\s+/, "").trim();
      if (!line || line.startsWith("#")) continue;

      const m = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!m) continue;
      const key = m[1];
      let valStr = m[2].trim();

      while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
        stack.pop();
      }
      const parent = stack[stack.length - 1].obj;

      if (valStr === "") {
        const newObj = {};
        parent[key] = newObj;
        stack.push({ indent, obj: newObj, parent, key });
      } else if (valStr.startsWith("{") && valStr.endsWith("}")) {
        parent[key] = parseFlow(valStr);
      } else if (valStr.startsWith("[") && valStr.endsWith("]")) {
        parent[key] = valStr.slice(1, -1).split(",").map(x => x.trim().replace(/^["\x27]|["\x27]$/g, "")).filter(Boolean);
      } else {
        valStr = valStr.replace(/^["\x27]|["\x27]$/g, "");
        if (valStr === "true") parent[key] = true;
        else if (valStr === "false") parent[key] = false;
        else if (/^-?\d+(\.\d+)?$/.test(valStr)) parent[key] = Number(valStr);
        else parent[key] = valStr;
      }
    }
    return root;
  }

  const result = [];
  for (let it of items) {
    const first = it[0].trim();
    if (/^-\s*\{/.test(first)) {
      const full = it.map(x => x.trim()).join(" ").replace(/^-\s*/, "");
      result.push(parseFlow(full));
    } else {
      result.push(parseBlock(it));
    }
  }
  return result;
}

/**
 * 智能解析订阅数据（支持 Clash YAML、Base64 订阅、纯文本链接列表）
 */
function parseSubscription(rawContent) {
  if (!rawContent || typeof rawContent !== "string") return [];
  const trimmed = rawContent.replace(/^\uFEFF/, "").trim();

  // A. 若包含 Clash 标记 "proxies:"
  if (/^\s*proxies\s*:/m.test(trimmed)) {
    const list = parseYamlProxies(trimmed);
    const uris = [];
    for (const p of list) {
      const uri = proxyToUri(p);
      if (uri) uris.push(uri);
    }
    return uris;
  }

  // B. 尝试检测是否为直接的 URI 列表 (兼容 WireGuard / AmneziaWG / MASQUE / WARP / SOCKS5 等协议)
  const uriReg = /^(vmess|vless|ss|ssr|trojan|anytls|hysteria2?|hy2|tuic|wg|wireguard|amneziawg|awg|masque|masq|warp|socks5?):\/\//i;
  const uriLines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(l => uriReg.test(l));
  if (uriLines.length > 0) {
    return uriLines;
  }

  // C. 尝试进行 Base64 解码后再匹配
  try {
    const decoded = fromBase64(trimmed);
    const decodedLines = decoded.split(/\r?\n/).map(l => l.trim()).filter(l => uriReg.test(l));
    if (decodedLines.length > 0) {
      return decodedLines;
    }
  } catch (err) {}

  return [];
}

// ==================== 4. 动态抓取与容错模块 ====================
/**
 * 目标节点源动态探测与抓取模块
 * 针对 free.datiya.com 等每日更新网站提供智能文章抓取与多日容错回退机制
 */



/**
 * 智能定位最新的 Clash YAML 订阅链接
 */
async function discoverLatestClashUrl(baseUrl = DEFAULT_BASE_URL) {
  // 1. 尝试从网站首页解析最新发布的文章
  try {
    const homeRes = await fetch(`${baseUrl}/`, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }
    });
    if (homeRes.ok) {
      const homeHtml = await homeRes.text();
      const postMatch = homeHtml.match(/\/post\/(\d{8})\/?/);
      if (postMatch) {
        const postUrl = `${baseUrl}/post/${postMatch[1]}/`;
        const postRes = await fetch(postUrl, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }
        });
        if (postRes.ok) {
          const postHtml = await postRes.text();
          const yamlMatch = postHtml.match(/https?:\/\/[^\s"'<>]+\/uploads\/\d{8}-clash\.yaml/);
          if (yamlMatch) {
            return {
              url: yamlMatch[0],
              sourceDate: postMatch[1],
              method: "article_discovery"
            };
          }
        }
      }
    }
  } catch (err) {
    console.warn("HomePage scraping failed, proceeding to date fallback:", err.message);
  }

  // 2. 容错机制：按当前北京时间往前探测 3 天（今日、昨日、前日）
  const bjNow = getBeijingDate();
  for (let offset = 0; offset <= 3; offset++) {
    const targetDate = new Date(bjNow.getTime() - offset * 86400000);
    const dateStr = formatDate(targetDate);
    const candidateUrl = `${baseUrl}/uploads/${dateStr}-clash.yaml`;
    try {
      const probeRes = await fetch(candidateUrl, { method: "HEAD" });
      if (probeRes.ok) {
        return {
          url: candidateUrl,
          sourceDate: dateStr,
          method: "date_probe"
        };
      }
    } catch (err) {}
  }

  // 默认兜底尝试昨日
  const yesterday = new Date(bjNow.getTime() - 86400000);
  const fallbackDate = formatDate(yesterday);
  return {
    url: `${baseUrl}/uploads/${fallbackDate}-clash.yaml`,
    sourceDate: fallbackDate,
    method: "fallback"
  };
}

/**
 * 抓取目标订阅内容
 * 支持用户传入自定义 source 或自动探测
 */
async function fetchSubscriptionData(customSourceUrl) {
  let targetUrl = customSourceUrl;
  let meta = { sourceDate: "custom", method: "custom_url" };

  if (!targetUrl) {
    const discovery = await discoverLatestClashUrl();
    targetUrl = discovery.url;
    meta = discovery;
  }

  const response = await fetch(targetUrl, {
    headers: {
      "User-Agent": "ClashforWindows/0.20.39",
      "Accept": "*/*"
    }
  });

  if (!response.ok) {
    throw new Error(`获取订阅源失败 [HTTP ${response.status}]: ${targetUrl}`);
  }

  const content = await response.text();
  return {
    content,
    targetUrl,
    meta
  };
}

// ==================== 5. 节点名称清洗与重命名模块 ====================
/**
 * 节点名称清洗与自定义重命名模块
 * 1. 识别并清理源数据中的广告/宣传信息（如 "tg频道:@freenodedaily"），替换为指定的首节点名称
 * 2. 首节点自动追加数据来源日期的“日”部分（如 20261102 -> "HOS Daily官方维护02"），一目了然识别今日是否已更新
 * 3. 为其他所有节点自动增加指定前缀（如 "HOS自动化线路 "）
 * 4. 支持环境变量与 URL 参数深度自定义
 */



const DEFAULT_FIRST_NODE_NAME = "HOS Daily官方维护";
const DEFAULT_NODE_PREFIX = "HOS自动化线路 ";

// 常见广告与宣传特征正则表达式
const AD_PATTERNS = [
  /tg(?:频道|群|社区)?[:：\s]*@/i,
  /@freenode/i,
  /telegram/i,
  /@\w+/i,
  /关注频道/i,
  /发布页/i,
  /官网/i,
  /最新地址/i,
  /每日更新/i
];

/**
 * 判断指定节点名称是否属于宣传广告
 */
function isAdvertisement(name = "", index = 0) {
  if (!name) return false;
  if (index === 0 && /(tg|@|http|频道|群)/i.test(name)) {
    return true;
  }
  return AD_PATTERNS.some(p => p.test(name));
}

/**
 * 格式化单个节点的显示名称
 * @param {string} rawName 原始名称
 * @param {number} index 节点索引 (0 为首节点)
 * @param {Object} options 配置项 (firstName, prefix, sourceDate)
 */
function cleanSourceWatermark(name = "") {
  const cleaned = String(name || "")
    .replace(/\([^)]*(?:v2clash\.blog|mibei\d*\.com|节点分享|更新)[^)]*\)/gi, "")
    .replace(/（[^）]*(?:v2clash\.blog|mibei\d*\.com|节点分享|更新)[^）]*）/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || String(name || "").trim();
}

function formatNodeDisplayName(rawName = "", index = 0, {
  firstName = DEFAULT_FIRST_NODE_NAME,
  prefix = DEFAULT_NODE_PREFIX,
  sourceDate = ""
} = {}) {
  const trimmed = rawName.trim();

  // 首个节点或命中宣传广告特征的节点
  if (isAdvertisement(trimmed, index) || index === 0) {
    let baseName = (firstName || DEFAULT_FIRST_NODE_NAME).trim();
    const match = String(sourceDate).match(/(\d{4})(\d{2})(\d{2})/);
    if (match) {
      const dayStr = match[3];
      if (!baseName.endsWith(dayStr)) {
        baseName = `${baseName}${dayStr}`;
      }
    }
    return baseName;
  }

  // 普通节点：清理站点/日期水印后再添加前缀
  const cleanName = cleanSourceWatermark(trimmed);
  if (prefix && !cleanName.startsWith(prefix.trim())) {
    return `${prefix}${cleanName}`;
  }
  return cleanName;
}

/**
 * 重写标准节点 URI 链接中的节点名称
 * 支持：
 * 1. 标准 V2RayN JSON 格式 (vmess://base64(json))
 * 2. 小火箭/Quantumult 风格 VMess (vmess://base64?remarks=...#...)
 * 3. 带有 # 备注或 ?remarks= 查询参数的协议 (ss, anytls, trojan, vless, hysteria 等)
 */
function replaceUriNodeName(uri, nameTransformFn) {
  if (!uri || typeof uri !== "string") return uri;

  // 1. VMess 协议 URI: 优先尝试标准 V2RayN JSON 格式
  if (uri.startsWith("vmess://")) {
    const rawRest = uri.slice(8).trim();
    try {
      const questionIdx = rawRest.indexOf("?");
      const hashIdx = rawRest.indexOf("#");
      let b64Part = rawRest;
      if (questionIdx !== -1) b64Part = rawRest.substring(0, questionIdx);
      else if (hashIdx !== -1) b64Part = rawRest.substring(0, hashIdx);

      const jsonStr = fromBase64(b64Part.trim());
      if (jsonStr.startsWith("{") && jsonStr.endsWith("}")) {
        const vmessObj = JSON.parse(jsonStr);
        vmessObj.ps = nameTransformFn(vmessObj.ps || "");
        return "vmess://" + toBase64(JSON.stringify(vmessObj));
      }
    } catch (e) {}
  }

  // 2. 带有 # 备注名称或 ?remarks= 的各类 URI
  let workingUri = uri;
  const hashIdx = workingUri.indexOf("#");
  let rawName = "";
  if (hashIdx !== -1) {
    const rawNameEncoded = workingUri.substring(hashIdx + 1);
    try { rawName = decodeURIComponent(rawNameEncoded); } catch (e) { rawName = rawNameEncoded; }
  } else {
    const remarksMatch = workingUri.match(/[?&]remarks=([^&#]*)/i);
    if (remarksMatch) {
      try { rawName = decodeURIComponent(remarksMatch[1]); } catch (e) { rawName = remarksMatch[1]; }
    }
  }

  if (rawName || hashIdx !== -1) {
    const encodedNewName = encodeURIComponent(nameTransformFn(rawName));
    if (/[?&]remarks=/i.test(workingUri)) {
      workingUri = workingUri.replace(/([?&]remarks=)[^&#]*/i, `$1${encodedNewName}`);
    }
    return hashIdx !== -1 ? `${workingUri.substring(0, hashIdx)}#${encodedNewName}` : `${workingUri}#${encodedNewName}`;
  }
  return uri;
}

function renameUriNode(uri, index = 0, options = {}) {
  return replaceUriNodeName(uri, rawName => formatNodeDisplayName(rawName, index, options));
}

/**
 * 批量处理并重命名节点链接列表
 */
function processAndRenameNodes(nodes = [], options = {}) {
  return nodes.map((nodeUri, idx) => renameUriNode(nodeUri, idx, options));
}

/**
 * 独立订阅可选重命名：默认完全保留原始节点名称；仅在明确传入 firstName 或 prefix 时改名
 */
function renameExtraNodes(nodes = [], { firstName = "", prefix = "", sourceDate = "" } = {}) {
  const cleanFirst = String(firstName || "").trim();
  const rawPrefix = String(prefix || "");
  if (!cleanFirst && !rawPrefix) return nodes;
  const dayMatch = String(sourceDate || "").match(/(\d{4})(\d{2})(\d{2})/);
  const dayStr = dayMatch ? dayMatch[3] : "";
  return nodes.map((uri, idx) => replaceUriNodeName(uri, rawName => {
    const trimmed = String(rawName || "").trim();
    if (idx === 0 && cleanFirst) {
      return dayStr && !cleanFirst.endsWith(dayStr) ? `${cleanFirst}${dayStr}` : cleanFirst;
    }
    if (rawPrefix && !trimmed.startsWith(rawPrefix.trim())) {
      return `${rawPrefix}${trimmed}`;
    }
    return trimmed;
  }));
}

// ==================== 6. Bark 推送服务模块 ====================
/**
 * Bark 推送服务模块
 * 支持每日更新成功通知、9/12/18点未发布告警与客户端拉取通知 (带 5 分钟防抖节流)
 */

const DEFAULT_BARK_SERVER = "https://api.day.app";
const DEFAULT_TITLE_PREFIX = "【ParseFree】";

// 内存中记录的客户端拉取节流缓存: Map<IP+UA, timestamp>
const clientFetchThrottleMap = new Map();

/**
 * 获取生效的 Bark 配置
 */
function getBarkConfig(env = {}, kvConfig = {}) {
  const server = (kvConfig.barkServer || env.BARK_SERVER || DEFAULT_BARK_SERVER).replace(/\/+$/, "");
  const key = (kvConfig.barkKey || env.BARK_KEY || "").trim();
  const titlePrefix = kvConfig.titlePrefix || env.BARK_TITLE_PREFIX || DEFAULT_TITLE_PREFIX;
  const notifySuccess = kvConfig.notifySuccess !== undefined ? Boolean(kvConfig.notifySuccess) : (env.BARK_NOTIFY_SUCCESS !== "0");
  const notifyAlert = kvConfig.notifyAlert !== undefined ? Boolean(kvConfig.notifyAlert) : (env.BARK_NOTIFY_ALERT !== "0");
  const notifyDevice = kvConfig.notifyDevice !== undefined ? Boolean(kvConfig.notifyDevice) : (env.BARK_NOTIFY_DEVICE !== "0");
  const throttleMinutes = Number(kvConfig.throttleMinutes || env.BARK_THROTTLE_MINUTES || 5);

  return {
    server,
    key,
    enabled: Boolean(key),
    titlePrefix,
    notifySuccess,
    notifyAlert,
    notifyDevice,
    throttleMinutes
  };
}

/**
 * 发送 Bark 推送消息
 */
async function sendBarkNotification({
  server = DEFAULT_BARK_SERVER,
  key = "",
  title = "ParseFree 通知",
  body = "",
  group = "ParseFree",
  sound = "",
  icon = "",
  url = ""
} = {}) {
  if (!key) return { success: false, error: "未配置 Bark 设备 Key" };

  const cleanServer = server.replace(/\/+$/, "");
  const targetUrl = `${cleanServer}/${encodeURIComponent(key)}`;

  const payload = {
    title,
    body,
    group,
    ...(sound ? { sound } : {}),
    ...(icon ? { icon } : {}),
    ...(url ? { url } : {})
  };

  try {
    const res = await fetch(targetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload)
    });

    const data = await res.json().catch(() => ({}));
    if (res.ok && (data.code === 200 || data.message === "success" || data.status === "success")) {
      return { success: true, data };
    }
    return { success: false, status: res.status, error: data.message || `HTTP ${res.status}` };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * 设备拉取节点防抖节流检查
 */
function shouldThrottleClientFetch(clientKey, throttleMinutes = 5) {
  const now = Date.now();
  const lastTime = clientFetchThrottleMap.get(clientKey) || 0;
  if (now - lastTime < throttleMinutes * 60 * 1000) {
    return true; // 冷却中，应当节流
  }
  clientFetchThrottleMap.set(clientKey, now);
  if (clientFetchThrottleMap.size > 200) {
    for (const [k, t] of clientFetchThrottleMap.entries()) {
      if (now - t > 3600000) clientFetchThrottleMap.delete(k);
    }
  }
  return false;
}

function formatBjTime() {
  return new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
}

async function isClientThrottled(clientKey, throttleMinutes = 5) {
  if (shouldThrottleClientFetch(clientKey, throttleMinutes)) return true;
  const cache = typeof caches !== "undefined" ? caches.default : null;
  if (!cache || throttleMinutes <= 0) return false;
  try {
    const req = new Request(`https://parsefree.internal/client-throttle/${encodeURIComponent(clientKey)}`);
    if (await cache.match(req)) return true;
    await cache.put(req, new Response("1", {
      headers: { "Cache-Control": `public, max-age=${Math.max(60, Math.round(throttleMinutes * 60))}` }
    }));
  } catch (e) {}
  return false;
}

/**
 * 发送今日更新成功通知 (定时巡检/自动更新分组)
 */
async function sendSuccessPush({ todayStr, sourceType = "clash", triggerSource = "定时巡检", env, savedConfig }) {
  const cfg = getBarkConfig(env, savedConfig);
  if (!cfg.enabled || !cfg.notifySuccess) return { success: false, skipped: true };
  const dayPart = todayStr.slice(-2);
  return sendBarkNotification({
    server: cfg.server,
    key: cfg.key,
    title: `${cfg.titlePrefix} [定时巡检] 今日节点已更新 🚀`,
    body: `状态：今日新节点已发布并锁定\n数据源：${todayStr} (${String(sourceType).toUpperCase()})\n首节点标识：已附带日期【${dayPart}】\n触发方式：${triggerSource}\n检查时间：${formatBjTime()} (北京时间)\n边缘缓存：已自动清理生效`,
    group: "ParseFree-定时巡检"
  }).catch(() => {});
}

/**
 * 发送 09:00 / 12:00 / 18:00 未发布告警通知 (定时巡检分组)
 */
async function sendAlertPush({ hour, todayStr, fallbackDate, retryMinutes = 10, env, savedConfig }) {
  const cfg = getBarkConfig(env, savedConfig);
  if (!cfg.enabled || !cfg.notifyAlert) return { success: false, skipped: true };
  const hourStr = String(hour).padStart(2, "0");
  return sendBarkNotification({
    server: cfg.server,
    key: cfg.key,
    title: `${cfg.titlePrefix} [定时巡检] 今日节点暂未发布 ⚠️`,
    body: `巡检时段：${hourStr}:00 自动检查 (北京时间)\n状态：今日（${todayStr}）免费节点尚未发布\n回退策略：已自动回退使用【${fallbackDate || "最新有效"}】数据\n重试间隔：每 ${retryMinutes} 分钟自动探测一次`,
    group: "ParseFree-定时巡检"
  }).catch(() => {});
}

function detectClientName(clientUa = "") {
  const ua = String(clientUa || "").toLowerCase();
  if (ua.includes("shadowrocket")) return "Shadowrocket (小火箭)";
  if (ua.includes("mihomo")) return "Mihomo (Clash Meta)";
  if (ua.includes("clash")) return "Clash";
  if (ua.includes("v2ray")) return "v2rayN";
  if (ua.includes("sing-box")) return "sing-box";
  if (ua.includes("quantumult")) return "Quantumult X";
  if (ua.includes("surge")) return "Surge";
  if (ua.includes("nekobox")) return "NekoBox";
  if (ua.includes("surfboard")) return "Surfboard";
  if (ua.includes("curl") || ua.includes("wget")) return "命令行 (cURL/Wget)";
  if (ua.includes("mozilla") || ua.includes("chrome") || ua.includes("safari")) return "浏览器直接拉取";
  return "未知设备/客户端";
}

/**
 * 发送设备端拉取订阅通知 (访问审计分组，带跨实例5分钟防刷节流)
 */
async function sendClientFetchPush({
  clientUa = "", clientIp = "", region = "", format = "明文", sourceType = "clash",
  nodeCount = 0, sourceDate = "", env, savedConfig
}) {
  const cfg = getBarkConfig(env, savedConfig);
  if (!cfg.enabled || !cfg.notifyDevice) return { success: false, skipped: true };

  const throttleKey = `${clientIp}_${clientUa.slice(0, 30)}`;
  if (await isClientThrottled(throttleKey, cfg.throttleMinutes)) {
    return { success: false, throttled: true };
  }

  const clientName = detectClientName(clientUa);
  return sendBarkNotification({
    server: cfg.server,
    key: cfg.key,
    title: `${cfg.titlePrefix} [访问审计] ${clientName} 拉取了节点 📥`,
    body: `事件：检测到订阅拉取请求\n客户端：${clientName}\n拉取格式：${format} (${String(sourceType).toUpperCase()})\n来源 IP：${clientIp || "未知"}${region ? ` (${region})` : ""}\n下发节点：${nodeCount} 个 (源日期 ${sourceDate || "未知"})\n拉取时间：${formatBjTime()} (北京时间)`,
    group: "ParseFree-拉取记录"
  }).catch(() => {});
}

/**
 * 发送独立订阅每日更新成功通知（复用现有 Bark 配置）
 */
async function sendExtraSuccessPush({
  subName = "HOS WARP", todayStr = "", nodeCount = 0, formatLabel = "YAML",
  userinfoText = "", triggerSource = "每日定时(21:30)", env, savedConfig
}) {
  const cfg = getBarkConfig(env, savedConfig);
  if (!cfg.enabled || !cfg.notifySuccess) return { success: false, skipped: true };
  const quotaLine = userinfoText ? `\n流量状态：${userinfoText}` : "";
  return sendBarkNotification({
    server: cfg.server,
    key: cfg.key,
    title: `${cfg.titlePrefix} [独立订阅] ${subName} 今日已更新 🚀`,
    body: `订阅名称：${subName}\n数据日期：${todayStr || "固定源"}\n解析节点：${nodeCount} 个 (${formatLabel})${quotaLine}\n触发方式：${triggerSource}\n检查时间：${formatBjTime()} (北京时间)\n边缘缓存：已自动清理生效`,
    group: "ParseFree-独立订阅"
  }).catch(() => {});
}

/**
 * 发送独立订阅未更新告警通知（复用现有 Bark 配置）
 */
async function sendExtraAlertPush({
  subName = "HOS WARP", todayStr = "", fallbackDate = "",
  scheduleTime = "21:30", errorMsg = "", env, savedConfig
}) {
  const cfg = getBarkConfig(env, savedConfig);
  if (!cfg.enabled || !cfg.notifyAlert) return { success: false, skipped: true };
  const reasonLine = errorMsg ? `\n异常信息：${errorMsg}` : "";
  return sendBarkNotification({
    server: cfg.server,
    key: cfg.key,
    title: `${cfg.titlePrefix} [独立订阅] ${subName} 今日暂未更新 ⚠️`,
    body: `订阅名称：${subName}\n定时时间：${scheduleTime} (北京时间)\n状态：今日（${todayStr}）新订阅暂未获取到\n回退策略：已回退使用【${fallbackDate || "历史缓存"}】数据${reasonLine}`,
    group: "ParseFree-独立订阅"
  }).catch(() => {});
}

/**
 * 发送独立订阅设备拉取审计通知（复用现有 Bark 配置，独立分组与5分钟防抖）
 */
async function sendExtraClientFetchPush({
  subName = "HOS WARP", clientUa = "", clientIp = "", region = "",
  format = "Mihomo YAML", nodeCount = 0, sourceDate = "", env, savedConfig
}) {
  const cfg = getBarkConfig(env, savedConfig);
  if (!cfg.enabled || !cfg.notifyDevice) return { success: false, skipped: true };

  const throttleKey = `extra_${clientIp}_${clientUa.slice(0, 30)}`;
  if (await isClientThrottled(throttleKey, cfg.throttleMinutes)) {
    return { success: false, throttled: true };
  }

  const clientName = detectClientName(clientUa);
  return sendBarkNotification({
    server: cfg.server,
    key: cfg.key,
    title: `${cfg.titlePrefix} [独立订阅-访问审计] ${clientName} 拉取了 ${subName} 📥`,
    body: `订阅名称：${subName}\n客户端：${clientName}\n拉取格式：${format}\n来源 IP：${clientIp || "未知"}${region ? ` (${region})` : ""}\n下发节点：${nodeCount} 个 (源日期 ${sourceDate || "固定源"})\n拉取时间：${formatBjTime()} (北京时间)`,
    group: "ParseFree-独立订阅拉取"
  }).catch(() => {});
}

// ==================== 7. 每日免费源规则注册模块 ====================
/**
 * 每日免费源规则注册与多渠道聚合模块
 * 1. Datiya:  https://free.datiya.com/uploads/{YYYYMMDD}-{clash.yaml|v2ray.txt}
 * 2. V2Clash: https://v2clash.blog/Link/{YYYYMMDD}-{clash.yaml|v2ray.txt}
 */




const FREE_SOURCE_PROVIDERS = [
  {
    id: "datiya",
    name: "Datiya",
    buildUrl(dateStr, type = "clash") {
      const ext = String(type).toLowerCase() === "v2ray" ? "v2ray.txt" : "clash.yaml";
      return `https://free.datiya.com/uploads/${dateStr}-${ext}`;
    }
  },
  {
    id: "v2clash",
    name: "V2Clash",
    buildUrl(dateStr, type = "clash") {
      const ext = String(type).toLowerCase() === "v2ray" ? "v2ray.txt" : "clash.yaml";
      return `https://v2clash.blog/Link/${dateStr}-${ext}`;
    }
  }
];

/**
 * 解析勾选的免费源渠道 ID 列表（支持 "all" / "none" / "datiya,v2clash"）
 */
function parseSelectedFreeProviders(providerParam = "all") {
  const raw = String(providerParam ?? "all").trim().toLowerCase();
  if (raw === "none" || raw === "off" || raw === "disabled" || raw === "0") return [];
  const allIds = FREE_SOURCE_PROVIDERS.map(p => p.id);
  if (raw === "" || raw === "all") return allIds;
  const valid = [...new Set(raw.split(",").map(s => s.trim()).filter(id => allIds.includes(id)))];
  return valid.length > 0 ? valid : allIds;
}

/**
 * 将已勾选渠道 ID 数组规范化为 URL / 环境变量参数
 */
function normalizeProviderParam(selectedIds = []) {
  if (!Array.isArray(selectedIds) || selectedIds.length === 0) return "none";
  if (selectedIds.length >= FREE_SOURCE_PROVIDERS.length) return "all";
  return selectedIds.join(",");
}

/**
 * 获取当前模式启用的免费源渠道列表 (all | none | datiya,v2clash)
 */
function getActiveFreeProviders(providerMode = "all") {
  const ids = parseSelectedFreeProviders(providerMode);
  return FREE_SOURCE_PROVIDERS.filter(p => ids.includes(p.id));
}

/**
 * 按渠道 ID、日期和类型生成免费源订阅地址
 */
function buildProviderSourceUrl(dateStr, type = "clash", providerId = "datiya") {
  const target = FREE_SOURCE_PROVIDERS.find(p => p.id === String(providerId || "datiya").toLowerCase()) || FREE_SOURCE_PROVIDERS[0];
  return target.buildUrl(dateStr, type);
}

/**
 * 探测单个免费源渠道（今日优先，未发布时自动向前回退最多 maxFallbackDays 天）
 */
async function probeFreeProvider({ provider, todayStr, bjNow, candidateTypes = ["clash"], fetchFn, maxFallbackDays = 7 }) {
  for (let offset = 0; offset <= maxFallbackDays; offset++) {
    const probeDateStr = offset === 0 ? todayStr : formatDate(new Date(bjNow.getTime() - offset * 86400000));
    for (const cType of candidateTypes) {
      const url = provider.buildUrl(probeDateStr, cType);
      const content = await fetchFn(url);
      if (content) {
        return {
          ok: true,
          id: provider.id,
          name: provider.name,
          date: probeDateStr,
          isToday: offset === 0,
          targetUrl: url,
          content,
          matchedType: cType
        };
      }
    }
  }
  return { ok: false, id: provider.id, name: provider.name, date: "", isToday: false, targetUrl: "", content: "" };
}

/**
 * 合并多个已命中免费源的节点并按完整 URI 去重（保留渠道优先级顺序）
 */
function mergeMainSourceNodes(providerResults = []) {
  const nodes = [];
  const seen = new Set();
  const providerSources = [];

  for (const r of providerResults) {
    if (!r || !r.ok || !r.content) continue;
    const parsed = parseSubscription(r.content);
    const srcNodes = [];
    const srcSeen = new Set();
    for (const uri of parsed) {
      if (!srcSeen.has(uri)) {
        srcSeen.add(uri);
        srcNodes.push(uri);
      }
      if (!seen.has(uri)) {
        seen.add(uri);
        nodes.push(uri);
      }
    }
    providerSources.push({
      id: r.id,
      name: r.name,
      date: r.date,
      isToday: Boolean(r.isToday),
      targetUrl: r.targetUrl,
      nodeCount: srcNodes.length,
      rawCount: parsed.length,
      nodes: srcNodes
    });
  }
  return { nodes, providerSources };
}

function escMainAttr(str = "") { return String(str).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

function getMainProtoTagClass(proto = "") {
  const p = String(proto || "").toLowerCase();
  if (p === "vmess") return "tag-vmess";
  if (["ss", "ssr", "wg", "wireguard", "amneziawg", "awg", "warp"].includes(p)) return "tag-ss";
  if (p === "anytls") return "tag-anytls";
  if (["vless", "masque", "masq"].includes(p)) return "tag-vless";
  if (p === "hysteria2" || p === "hy2") return "tag-hy2";
  if (p === "trojan") return "tag-trojan";
  return p === "tuic" ? "tag-tuic" : "tag-other";
}

function buildMainPreviewSources(nodes = [], providerSources = []) {
  const list = Array.isArray(providerSources) ? providerSources : [];
  if (list.length > 0) return list.map(s => { const sn = Array.isArray(s.nodes) ? s.nodes : []; return { id: s.id || "source", name: s.name || s.id || "免费源", date: s.date || "", isToday: Boolean(s.isToday), targetUrl: s.targetUrl || "", nodeCount: sn.length, nodes: sn }; });
  const all = Array.isArray(nodes) ? nodes : [];
  return all.length > 0 ? [{ id: "manual", name: "手动指定源", date: "", isToday: true, targetUrl: "", nodeCount: all.length, nodes: all }] : [];
}

/**
 * 渲染主订阅「节点明细预览」卡片（按免费源独立切换，默认展示首个源）
 */
function renderMainNodePreviewCardHtml(nodes = [], providerSources = [], isDisabled = false) {
  const sources = isDisabled ? [] : buildMainPreviewSources(nodes, providerSources);
  const first = sources[0] || null;
  const firstNodes = first ? first.nodes : [];
  const tabsHtml = sources.length > 0
    ? sources.map((s, i) => `<button type="button" class="${i === 0 ? "btn btn-primary" : "btn btn-default"}" data-main-src-idx="${i}" style="padding:4px 10px;font-size:12px;" onclick="selectMainSource(${i})">${escMainAttr(s.name)} (${s.nodeCount})</button>`).join("")
    : "";
  const metaHtml = first
    ? `<strong>当前查看：</strong>${escMainAttr(first.name)}${first.date ? ` · 日期: ${escMainAttr(first.date)}${first.isToday ? " (今日)" : " (回退)"}` : ""}${first.targetUrl ? ` · 地址: <code>${escMainAttr(first.targetUrl)}</code>` : ""}`
    : "";
  const listHtml = firstNodes.length > 0
    ? firstNodes.map(n => {
      const proto = (n.split("://")[0] || "node").toLowerCase();
      return `<div class="node-item" data-search="${escMainAttr(n.toLowerCase())}"><span class="tag ${getMainProtoTagClass(proto)}">${escMainAttr(proto.toUpperCase())}</span>${escMainAttr(n)}</div>`;
    }).join("")
    : `<div style="padding:24px;text-align:center;color:var(--el-text-secondary);font-size:13px;">${isDisabled ? "已取消拉取（未勾选任何免费订阅源）" : "当前源暂无可预览节点"}</div>`;

  return `<div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <span>节点明细预览<span id="mainActiveSourceName">${first ? ` · ${escMainAttr(first.name)}` : ""}</span> (<span id="mainListCount">${firstNodes.length}</span>)</span>
        <button type="button" class="btn btn-default" id="mainCopySourceBtn" style="padding:4px 10px;font-size:12px;" onclick="copyMainActiveNodes()">复制当前源 ${firstNodes.length} 个节点</button>
      </div>
      <div id="mainSourceTabs" style="${sources.length > 0 ? "display:flex;" : "display:none;"}flex-wrap:wrap;gap:6px;margin-bottom:10px;">${tabsHtml}</div>
      <div id="mainSourceMeta" style="${metaHtml ? "display:block;" : "display:none;"}font-size:12px;color:var(--el-text-secondary);margin-bottom:8px;padding:6px 10px;background:#f5f7fa;border:1px solid var(--el-border-light);border-radius:4px;word-break:break-all;">${metaHtml}</div>
      <div style="margin-bottom:10px;"><input type="text" class="input-control" id="mainNodeFilter" placeholder="输入关键词或协议筛选当前免费源节点" oninput="filterMainNodes()" style="width:100%;"></div>
      <div class="node-list" id="mainNodeList">${listHtml}</div>
    </div>`;
}

/**
 * 渲染主订阅按源切换节点明细的前端脚本
 */
function renderMainPreviewScript(nodes = [], providerSources = []) {
  const safeSources = JSON.stringify(buildMainPreviewSources(nodes, providerSources)).replace(/</g, "\\u003c");
  return `
    const mainPreviewSources = ${safeSources};
    let activeMainSourceIdx = 0;
    const mainEscHtml = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const mainProtoCls = (p) => ({ vmess: "tag-vmess", ss: "tag-ss", ssr: "tag-ss", wg: "tag-ss", wireguard: "tag-ss", amneziawg: "tag-ss", awg: "tag-ss", warp: "tag-ss", anytls: "tag-anytls", vless: "tag-vless", masque: "tag-vless", masq: "tag-vless", hysteria2: "tag-hy2", hy2: "tag-hy2", trojan: "tag-trojan", tuic: "tag-tuic" })[p] || "tag-other";
    function filterMainNodes() {
      const kw = (document.getElementById("mainNodeFilter")?.value || "").trim().toLowerCase();
      document.querySelectorAll("#mainNodeList .node-item").forEach(el => {
        el.style.display = (!kw || (el.dataset.search || "").includes(kw)) ? "block" : "none";
      });
    }
    function renderMainNodesDom() {
      const cur = mainPreviewSources[activeMainSourceIdx] || null;
      const list = cur && Array.isArray(cur.nodes) ? cur.nodes : [];
      const tabs = document.querySelectorAll("#mainSourceTabs button[data-main-src-idx]");
      tabs.forEach(btn => { btn.className = Number(btn.dataset.mainSrcIdx) === activeMainSourceIdx ? "btn btn-primary" : "btn btn-default"; });
      const nameEl = document.getElementById("mainActiveSourceName"); if (nameEl) nameEl.innerText = cur ? (" · " + cur.name) : "";
      const cntEl = document.getElementById("mainListCount"); if (cntEl) cntEl.innerText = String(list.length);
      const cpBtn = document.getElementById("mainCopySourceBtn"); if (cpBtn) cpBtn.innerText = "复制当前源 " + list.length + " 个节点";
      const metaEl = document.getElementById("mainSourceMeta");
      if (metaEl) {
        if (cur) {
          metaEl.style.display = "block";
          metaEl.innerHTML = "<strong>当前查看：</strong>" + mainEscHtml(cur.name)
            + (cur.date ? " · 日期: " + mainEscHtml(cur.date) + (cur.isToday ? " (今日)" : " (回退)") : "")
            + (cur.targetUrl ? " · 地址: <code>" + mainEscHtml(cur.targetUrl) + "</code>" : "");
        } else { metaEl.style.display = "none"; metaEl.innerHTML = ""; }
      }
      const box = document.getElementById("mainNodeList");
      if (box) {
        box.innerHTML = list.length
          ? list.map(n => { const p = (n.split("://")[0] || "node").toLowerCase(); return '<div class="node-item" data-search="' + mainEscHtml(n.toLowerCase()) + '"><span class="tag ' + mainProtoCls(p) + '">' + mainEscHtml(p.toUpperCase()) + '</span>' + mainEscHtml(n) + '</div>'; }).join("")
          : '<div style="padding:24px;text-align:center;color:var(--el-text-secondary);font-size:13px;">当前源暂无可预览节点</div>';
        filterMainNodes();
      }
    }
    function selectMainSource(idx) {
      activeMainSourceIdx = Number(idx);
      if (activeMainSourceIdx < 0 || activeMainSourceIdx >= mainPreviewSources.length) activeMainSourceIdx = 0;
      renderMainNodesDom();
    }
    function copyMainActiveNodes() {
      const cur = mainPreviewSources[activeMainSourceIdx] || null;
      const list = cur && Array.isArray(cur.nodes) ? cur.nodes : [];
      if (!list.length) return alert("当前源无节点可复制");
      copyText(list.join("\\n"));
    }
  `;
}

/**
 * 渲染主订阅状态卡片中的多渠道来源摘要 HTML
 */
function renderMainProviderSummaryHtml(providerSources = [], fallbackTargetUrl = "") {
  if (!Array.isArray(providerSources) || providerSources.length === 0) {
    return `<div style="font-size: 13px; color: var(--el-text-regular); font-family: monospace; word-break: break-all; margin-top: 4px;">${fallbackTargetUrl || "已取消拉取（未勾选任何免费订阅源）"}</div>`;
  }
  return providerSources.map(s => {
    const tagColor = s.isToday ? "color:#67c23a;" : "color:#e6a23c;";
    const statusText = s.isToday ? "今日" : "回退";
    return `<div style="font-size:12px;color:var(--el-text-regular);font-family:monospace;word-break:break-all;margin-top:4px;"><strong style="${tagColor}">[${s.name} · ${s.date}${statusText} · ${s.nodeCount}个]</strong> ${s.targetUrl}</div>`;
  }).join("");
}

/**
 * 渲染每日免费源可视化清单与多选勾选框（全不选表示取消拉取，至少勾选一个才生效）
 */
function renderFreeProviderChecklistHtml(selectedIds = [], type = "clash", providerSources = []) {
  const sel = Array.isArray(selectedIds) ? selectedIds : [];
  const rows = FREE_SOURCE_PROVIDERS.map(p => {
    const checked = sel.includes(p.id);
    const hit = (Array.isArray(providerSources) ? providerSources : []).find(s => s.id === p.id);
    const tpl = p.buildUrl("{YYYYMMDD}", type);
    const badge = hit
      ? `<span style="font-size:11px;padding:1px 6px;border-radius:3px;background:${hit.isToday ? "#f0f9eb;color:#67c23a;border:1px solid #e1f3d8" : "#fdf6ec;color:#e6a23c;border:1px solid #faecd8"};">${hit.date}${hit.isToday ? " 今日" : " 回退"} · ${hit.nodeCount}个</span>`
      : `<span style="font-size:11px;padding:1px 6px;border-radius:3px;background:#f4f4f5;color:#909399;border:1px solid #e9e9eb;">${checked ? "待拉取" : "未勾选"}</span>`;
    return `<label style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 10px;border:1px solid var(--el-border-light);border-radius:4px;background:#fafafa;cursor:pointer;margin-bottom:6px;flex-wrap:wrap;"><span style="display:inline-flex;align-items:center;gap:8px;font-size:13px;"><input type="checkbox" name="freeProviderChk" value="${p.id}" ${checked ? "checked" : ""} onchange="updateFreeProviderTip()"><strong>${p.name}</strong><span style="font-size:11px;color:var(--el-text-secondary);font-family:monospace;word-break:break-all;">${tpl}</span></span>${badge}</label>`;
  }).join("");
  const tipHtml = sel.length === 0
    ? `⚠ 当前未勾选任何订阅源（已取消拉取），请至少勾选 1 个订阅源才会生效拉取规则`
    : `✓ 当前已勾选 ${sel.length} 个订阅源，点击【应用勾选源】即可按所选规则拉取（后台取消可设 <code>FREE_SOURCE_PROVIDER=none</code>）`;
  const tipStyle = sel.length === 0
    ? "background:#fef0f0;border:1px solid #fde2e2;color:#f56c6c;"
    : "background:#f0f9eb;border:1px solid #e1f3d8;color:#67c23a;";
  return `<div style="margin-bottom:14px;">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
      <span style="font-size:13px;font-weight:600;">免费订阅源（勾选生效，全不勾选则取消拉取）：</span>
      <span style="display:inline-flex;gap:6px;">
        <button type="button" class="btn btn-primary" style="padding:3px 10px;font-size:12px;" onclick="applyFreeProviders()">应用勾选源</button>
        <button type="button" class="btn btn-default" style="padding:3px 10px;font-size:12px;" onclick="setAllFreeProviders(true)">全选</button>
        <button type="button" class="btn btn-default" style="padding:3px 10px;font-size:12px;" onclick="setAllFreeProviders(false)">全不选</button>
      </span>
    </div>
    ${rows}
    <div id="freeProviderTip" style="${tipStyle}border-radius:4px;padding:6px 10px;font-size:12px;">${tipHtml}</div>
  </div>`;
}

// ==================== 8. 订阅源与状态管理模块 ====================
/**
 * 订阅源与每日更新状态管理模块
 * 支持自动日期递增、失败重试间隔退避、失败期间自动回退最新有效数据与成功后锁定停止机制
 */





const DEFAULT_RETRY_INTERVAL_MINUTES = 10;

// 内存中记录的最新状态缓存
let memoryState = {
  date: "", type: "clash", provider: "all", isTodayReady: false, targetUrl: "", content: "",
  parsedNodes: [], providerSources: [], lastSuccessTime: 0, lastFailedTime: 0, lastRequestTime: 0,
  dataVersion: 1, lastNotifiedSuccessDate: "", lastAlertSlots: []
};

const getCacheVersion = () => memoryState.dataVersion || 1;
const bumpCacheVersion = () => (memoryState.dataVersion = Date.now());

async function isAlreadyNotified(tag, ttl = 86400) {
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

function buildSourceUrl(dateStr, type = "clash", baseUrl = DEFAULT_BASE_URL) {
  if (String(baseUrl || "").includes("v2clash.blog")) return buildProviderSourceUrl(dateStr, type, "v2clash");
  if (!baseUrl || baseUrl === DEFAULT_BASE_URL) return buildProviderSourceUrl(dateStr, type, "datiya");
  const ext = type.toLowerCase() === "v2ray" ? "v2ray.txt" : "clash.yaml";
  return `${baseUrl}/uploads/${dateStr}-${ext}`;
}

async function getSavedConfig(env = {}) {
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

async function saveConfig(env = {}, newConfig = {}) {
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
async function resolveSubscriptionData({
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
async function handleScheduledTask(env = {}, ctx = null) {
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

// ==================== 9. 独立订阅配置注册模块 ====================
/**
 * 多独立订阅配置注册表模块
 * 支持兼容单订阅环境变量 (EXTRA_SUB_URL)、编号槽位 (EXTRA_SUB_URL_2..10) 与 JSON 批量配置 (EXTRA_SUBS_JSON)
 */



const DEFAULT_EXTRA_TIME = "21:30";
const DEFAULT_EXTRA_NAME = "HOS WARP";
const DEFAULT_EXTRA_RETRY_MINUTES = 30;

function parseExtraBool(val, fallback = true) {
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
function normalizeExtraConfigItem(item = {}, index = 0) {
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
function normalizeSavedExtraSubs(rawList = []) {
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
function listExtraConfigs(env = {}, savedConfig = {}) {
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
function findExactExtraConfigById(id = "", env = {}, savedConfig = {}) {
  const raw = String(id || "").trim().toLowerCase();
  if (!raw) return null;
  const mapped = /^\d+$/.test(raw) ? `sub-${raw}` : raw;
  return listExtraConfigs(env, savedConfig).find(it => it.id.toLowerCase() === raw || it.id.toLowerCase() === mapped) || null;
}

/**
 * 按 ID 查找独立订阅配置（兼容 "1" -> "sub-1"，未命中回退首个槽位）
 */
function findExtraConfigById(id = "", env = {}, savedConfig = {}) {
  const list = listExtraConfigs(env, savedConfig);
  const raw = String(id || "").trim().toLowerCase();
  if (!raw) return list[0];
  const mapped = /^\d+$/.test(raw) ? `sub-${raw}` : raw;
  return list.find(it => it.id.toLowerCase() === raw || it.id.toLowerCase() === mapped) || list[0];
}

/**
 * 按换行解析多条订阅链接地址（兼容 "名称|https://..."、"名称 https://..." 与纯 URL，自动去重）
 */
function parseExtraUrlLines(rawUrl = "") {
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

// ==================== 10. 独立定时订阅管理模块 ====================
/**
 * 独立定时订阅源管理模块 (多订阅 Map 状态机 + 单订阅内多行链接并发拉取)
 * 支持动态日期模板、7天自动回退、UA 自适应降级、每日定时锁定 / 纯手动模式与免 KV Edge Cache 持久化
 */







const EXTRA_UA_MAP = {
  mihomo: "clash-verge/v2.2.3 mihomo/1.19.2",
  shadowrocket: "Shadowrocket/2100 CFNetwork/1408.0.4 Darwin/22.5.0",
  clashmeta: "ClashMetaForAndroid/2.11.5"
};

const extraStateMap = new Map();
let extraGlobalVersion = 1;
const getExtraCacheVersion = () => extraGlobalVersion;
const bumpExtraCacheVersion = () => (extraGlobalVersion = Date.now());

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
function getExtraConfig(env = {}, savedConfig = {}, id = "") { return findExtraConfigById(id, env, savedConfig); }

/** 动态日期模板替换：仅替换占位符或路径部分，避免误改 ?token= 参数 */
function applyDateTemplate(urlTemplate = "", dateObj = new Date(), dateMode = "auto") {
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
async function fetchExtraContent(targetUrl, uaMode = "auto") {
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
async function resolveExtraSubscription({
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
async function handleExtraScheduledTask(env = {}, ctx = null, targetId = "") {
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
async function handleAllExtraScheduledTasks(env = {}, ctx = null) {
  const savedConfig = await getSavedConfig(env), list = listExtraConfigs(env, savedConfig).filter(it => Boolean(it.url));
  if (list.length === 0) return { success: true, total: 0, results: [], message: "未配置任何独立订阅源" };
  const results = await Promise.all(list.map(cfg => handleExtraScheduledTask(env, ctx, cfg.id)));
  return { success: true, total: results.length, results, message: `已巡检 ${results.length} 个独立订阅源` };
}

// ==================== 11. 账号密码鉴权模块 ====================
/**
 * 账号密码与访问鉴权模块
 * 支持环境变量配置：AUTH_USERNAME、AUTH_PASSWORD、AUTH_TOKEN
 * 支持 HTTP Basic Auth、URL UserInfo 及 URL 查询参数 (?token= / ?key= / ?pwd=)
 */



/**
 * 校验请求是否通过身份认证
 * @param {Request} request 
 * @param {Object} env 环境变量对象
 * @returns {{ authenticated: boolean, active: boolean, token?: string }}
 */
function verifyAuth(request, env = {}) {
  const expectedUser = env.AUTH_USERNAME ? String(env.AUTH_USERNAME).trim() : "";
  const expectedPass = (env.AUTH_PASSWORD || env.AUTH_TOKEN) ? String(env.AUTH_PASSWORD || env.AUTH_TOKEN).trim() : "";

  // 若未配置任何账号密码或 Token，则不开启认证
  if (!expectedUser && !expectedPass) {
    return { authenticated: true, active: false };
  }

  const url = new URL(request.url);
  const searchParams = url.searchParams;

  // 1. 从 URL 查询参数中提取凭证 (?token= / ?key= / ?auth= / ?pwd=)
  const queryToken = searchParams.get("token") || searchParams.get("key") || searchParams.get("auth") || searchParams.get("pwd") || searchParams.get("password");
  const queryUser = searchParams.get("user") || searchParams.get("username");

  if (queryToken && queryToken === expectedPass) {
    if (!queryUser || !expectedUser || queryUser === expectedUser) {
      return { authenticated: true, active: true, token: queryToken };
    }
  }

  // 2. 从 HTTP Authorization 请求头提取 (Basic Auth)
  const authHeader = request.headers.get("authorization") || request.headers.get("Authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("basic ")) {
    try {
      const b64Credentials = authHeader.slice(6).trim();
      const decoded = fromBase64(b64Credentials);
      const colonIndex = decoded.indexOf(":");
      if (colonIndex !== -1) {
        const user = decoded.substring(0, colonIndex);
        const pass = decoded.substring(colonIndex + 1);

        const userMatches = !expectedUser || user === expectedUser;
        const passMatches = pass === expectedPass;
        if (userMatches && passMatches) {
          return { authenticated: true, active: true, token: pass };
        }
      }
    } catch (err) {}
  }

  // 3. 从 URL 的 UserInfo 中提取 (如 https://user:pass@domain/sub)
  if (url.username || url.password) {
    const userMatches = !expectedUser || url.username === expectedUser;
    const passMatches = url.password === expectedPass;
    if (userMatches && passMatches) {
      return { authenticated: true, active: true, token: url.password };
    }
  }

  return { authenticated: false, active: true };
}

/**
 * 构造 401 认证挑战响应
 */
function buildAuthRequiredResponse() {
  return new Response(
    "401 Unauthorized: 访问已被保护。请提供正确的账号密码，或在订阅链接中添加 ?token=您的密码 参数。",
    {
      status: 401,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "WWW-Authenticate": 'Basic realm="ParseFree Protected Area"',
        "Access-Control-Allow-Origin": "*"
      }
    }
  );
}

// ==================== 12. 独立订阅 UI 渲染模块 ====================
/**
 * 多独立订阅 Tab 按钮与面板 HTML 渲染模块
 * 遵循 Element Plus 简洁、克制的企业后台风格
 */



function escapeHtmlAttr(str = "") {
  return String(str).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 提取单条节点 URI 的可读显示名称 */
function extractNodeDisplayName(uri = "") {
  if (!uri || typeof uri !== "string") return "";
  if (uri.startsWith("vmess://")) {
    try {
      const obj = JSON.parse(fromBase64(uri.slice(8).split(/[?#]/)[0].trim()));
      if (obj && obj.ps) return String(obj.ps);
    } catch (e) {}
  }
  const hashIdx = uri.indexOf("#");
  if (hashIdx !== -1) {
    const enc = uri.slice(hashIdx + 1);
    try { return decodeURIComponent(enc); } catch (e) { return enc; }
  }
  return uri.slice(0, 48);
}

function getProtoTagClass(proto = "") {
  if (proto === "vmess") return "tag-vmess";
  if (proto === "ss" || proto === "ssr" || proto === "wg" || proto === "wireguard" || proto === "amneziawg" || proto === "awg" || proto === "warp") return "tag-ss";
  if (proto === "anytls") return "tag-anytls";
  if (proto === "vless" || proto === "masque" || proto === "masq") return "tag-vless";
  if (proto === "hysteria2" || proto === "hy2") return "tag-hy2";
  if (proto === "trojan") return "tag-trojan";
  if (proto === "tuic") return "tag-tuic";
  return "tag-other";
}

function buildProtoSummary(nodes = []) {
  const counts = {};
  for (const n of nodes) {
    const p = (n.split("://")[0] || "other").toUpperCase();
    counts[p] = (counts[p] || 0) + 1;
  }
  return Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(" · ") || "暂无节点";
}

/** 渲染顶部全部独立订阅 Tab 按钮 */
function renderExtraTabButtons(extraViews = [], activeTab = "main") {
  const list = Array.isArray(extraViews) && extraViews.length > 0 ? extraViews : [{ id: "sub-1", name: "HOS WARP", configured: false, nodes: [] }];
  return list.map(v => {
    const count = Array.isArray(v.nodes) ? v.nodes.length : 0;
    const badge = v.configured || count > 0 ? String(count) : "待配置";
    const active = activeTab === v.id ? " active" : "";
    return `<button type="button" class="tab-btn${active}" data-tab-id="${escapeHtmlAttr(v.id)}" onclick="switchTab('${escapeHtmlAttr(v.id)}')">${escapeHtmlAttr(v.name || v.id)}<span class="tab-badge">${escapeHtmlAttr(badge)}</span></button>`;
  }).join("");
}

/** 渲染独立订阅多 Tab 面板 HTML */
function renderExtraTabHtml(extraViews = [], activeTab = "main", kvBound = false) {
  const list = Array.isArray(extraViews) && extraViews.length > 0 ? extraViews : [{ id: "sub-1", name: "HOS WARP", configured: false, nodes: [] }];
  const extraView = list.find(v => v.id === activeTab) || list[0];
  const name = extraView.name || "HOS WARP";
  const urlTemplate = extraView.urlTemplate || "";
  const targetUrl = extraView.targetUrl || "";
  const uaMode = extraView.uaMode || "auto";
  const dateMode = extraView.dateMode || "auto";
  const scheduleEnabled = extraView.scheduleEnabled !== false;
  const scheduleTime = extraView.scheduleTime || "21:30";
  const firstName = extraView.firstName || "";
  const prefix = extraView.prefix || "";
  const nodes = Array.isArray(extraView.nodes) ? extraView.nodes : [];
  const sources = Array.isArray(extraView.sources) ? extraView.sources : [];
  const initialSource = sources.length > 0 ? sources[0] : null;
  const previewNodes = initialSource ? (Array.isArray(initialSource.nodes) ? initialSource.nodes : []) : nodes;
  const previewTitleSuffix = initialSource ? ` · ${initialSource.label || "链接 1"}` : "";
  const sourceTabsHtml = sources.length > 0
    ? sources.map((src, i) => `<button type="button" class="${i === 0 ? "btn btn-primary" : "btn btn-default"}" style="padding:4px 10px;font-size:12px;${i !== 0 && src.error && !src.nodeCount ? "color:#f56c6c;border-color:#fbc4c4;" : ""}" title="${escapeHtmlAttr(src.urlTemplate || "")}" onclick="selectExtraSource(${i})">${escapeHtmlAttr(src.label || `链接 ${i + 1}`)} (${src.error && !src.nodeCount ? "失败" : (src.nodeCount || 0)})</button>`).join("")
    : "";
  const configured = Boolean(extraView.configured);
  const isToday = Boolean(extraView.isToday);
  const isTodayLocked = Boolean(extraView.isTodayLocked);
  const sourceDate = extraView.sourceDate || "-";
  const uaUsed = extraView.uaUsed || "-";
  const statusMsg = extraView.statusMsg || (configured ? "就绪" : "尚未配置订阅地址");
  const errorMsg = extraView.error || "";
  const userinfoText = extraView.userinfo?.summaryText || "上游未返回流量/到期信息";
  const lastReqTime = extraView.lastRequestTimeStr || "-";
  const nextReqTime = extraView.nextRequestTimeStr || "-";
  const countdownSec = Number(extraView.countdownSeconds) || 0;
  const clashUrl = extraView.clashUrl || "";
  const b64Url = extraView.b64Url || "";
  const subUrl = extraView.subUrl || "";
  const protoSummary = buildProtoSummary(previewNodes);

  const nodeRowsHtml = previewNodes.length > 0 ? previewNodes.map(n => {
    const proto = (n.split("://")[0] || "node").toLowerCase();
    const displayName = extractNodeDisplayName(n);
    return `<div class="node-item" data-search="${escapeHtmlAttr((displayName + " " + proto).toLowerCase())}"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:3px;"><div style="font-family:sans-serif;font-weight:600;color:var(--el-text-primary);"><span class="tag ${getProtoTagClass(proto)}">${escapeHtmlAttr(proto.toUpperCase())}</span>${escapeHtmlAttr(displayName)}</div><button class="btn btn-default" style="padding:2px 8px;font-size:11px;flex:none;" onclick="copyText(this.dataset.uri)" data-uri="${escapeHtmlAttr(n)}">复制</button></div><div style="color:var(--el-text-secondary);font-size:11px;">${escapeHtmlAttr(n)}</div></div>`;
  }).join("") : `<div style="padding:24px;text-align:center;color:var(--el-text-secondary);font-size:13px;">${configured ? "暂未解析到节点，请检查源地址或点击【立即手动拉取并预览】" : "请填写订阅链接并点击【立即手动拉取并预览】，拉取后即可切换顶部 Tab 查看各订阅节点"}</div>`;

  return `
    <div class="card" style="padding:12px 18px;margin-bottom:16px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <div style="font-size:13px;color:var(--el-text-regular);">多订阅管理：共 <strong id="extraTotalSubsVal">${list.length}</strong> 个独立订阅 Tab（点击顶部 Tab 即时切换查看对应节点明细）</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn btn-primary" style="padding:6px 12px;font-size:12px;" onclick="addExtraTab()">+ 添加订阅</button>
          <button type="button" class="btn btn-default" style="padding:6px 12px;font-size:12px;" onclick="toggleBatchImport()">批量导入多条链接</button>
          <button type="button" class="btn btn-default" style="padding:6px 12px;font-size:12px;" onclick="fetchAllExtraTabs()">一键拉取全部订阅</button>
        </div>
      </div>
      <div id="extraSyncStatus" style="${kvBound ? "background:#f0f9eb;border:1px solid #e1f3d8;color:#67c23a;" : "background:#fdf6ec;border:1px solid #faecd8;color:#e6a23c;"}border-radius:4px;padding:8px 12px;font-size:12px;margin-top:10px;line-height:1.6;">
        ${kvBound
          ? "✓ <strong>云端同步：</strong>已绑定 <code>PARSEFREE_KV</code>，点击【保存订阅配置】后跨设备、客户端订阅链接与定时任务全部生效（KV 全球同步约需 1 分钟）。"
          : "⚠ <strong>云端同步：未绑定 <code>PARSEFREE_KV</code></strong> —— 当前订阅只保存在本浏览器，换设备/换浏览器不会出现。跨设备方法任选其一：① Cloudflare 控制台 → Workers &amp; Pages → 你的项目 → 设置 → 绑定 → 添加 KV 命名空间，变量名填 <code>PARSEFREE_KV</code>，然后重新部署；② 点【复制 EXTRA_SUBS_JSON】，把内容粘到环境变量 <code>EXTRA_SUBS_JSON</code>，然后重新部署。"}
      </div>
      <div id="batchImportBox" style="display:none;margin-top:12px;padding-top:12px;border-top:1px solid var(--el-border-light);">
        <div class="meta-label">每行一条订阅链接，支持 <code>名称|https://...</code> 或纯 <code>https://...</code>（自动生成独立 Tab 并依次拉取）：</div>
        <textarea id="batchImportInput" rows="4" class="input-control" style="width:100%;font-family:monospace;margin:6px 0 8px;" placeholder="HOS WARP|https://example.com/sub?token=xxx&#10;备用机场|https://example2.com/clash.yaml"></textarea>
        <div style="display:flex;gap:8px;"><button type="button" class="btn btn-primary" style="padding:6px 14px;font-size:12px;" onclick="runBatchImport()">导入并立即拉取</button><button type="button" class="btn btn-default" style="padding:6px 14px;font-size:12px;" onclick="toggleBatchImport()">收起</button></div>
      </div>
    </div>

    <div class="card">
      <div class="card-title" id="extraPanelTitle">当前订阅状态：${escapeHtmlAttr(name)}</div>
      <div id="extraErrorBox" style="${errorMsg ? "" : "display:none;"}background:#fef0f0;border:1px solid #fde2e2;color:#f56c6c;padding:8px 12px;border-radius:4px;font-size:12px;margin-bottom:12px;">${errorMsg ? `拉取提示：${escapeHtmlAttr(errorMsg)}` : ""}</div>
      <div class="meta-grid">
        <div class="meta-item"><div class="meta-label">已解析节点</div><div class="meta-value" id="extraNodeCountVal" style="color:var(--el-color-success);">${nodes.length} 个</div></div>
        <div class="meta-item"><div class="meta-label">数据日期与状态</div><div class="meta-value" id="extraDateVal">${escapeHtmlAttr(sourceDate)} (${isTodayLocked ? "今日已锁定" : (isToday ? "今日已获取" : (configured ? "回退/待拉取" : "未配置"))})</div></div>
        <div class="meta-item"><div class="meta-label">命中客户端 UA</div><div class="meta-value" id="extraUaVal" style="font-size:13px;">${escapeHtmlAttr(uaUsed)}</div></div>
        <div class="meta-item"><div class="meta-label">同步说明</div><div class="meta-value" id="extraStatusMsgVal" style="font-size:13px;color:${isToday ? "var(--el-color-success)" : "var(--el-color-warning)"};">${escapeHtmlAttr(statusMsg)}</div></div>
        <div class="meta-item"><div class="meta-label">上次拉取 (北京时间)</div><div class="meta-value" id="extraLastReqVal" style="font-size:13px;">${escapeHtmlAttr(lastReqTime)}</div></div>
        <div class="meta-item"><div class="meta-label" id="extraNextLabel">下次定时 (${scheduleEnabled ? escapeHtmlAttr(scheduleTime) : "已关闭"})</div><div class="meta-value" id="extraNextReqVal" style="font-size:13px;color:var(--el-color-primary);">${escapeHtmlAttr(scheduleEnabled ? nextReqTime : "已取消定时 (手动模式)")}</div></div>
        <div class="meta-item"><div class="meta-label">距离下次定时倒计时</div><div class="meta-value" id="extraCountdownBox" data-sec="${scheduleEnabled ? countdownSec : 0}" data-enabled="${scheduleEnabled ? "1" : "0"}" style="font-size:14px;font-weight:700;color:var(--el-color-primary);font-family:monospace;">${scheduleEnabled ? "计算中..." : "仅手动拉取"}</div></div>
      </div>
      <div style="font-size:12px;color:var(--el-text-regular);margin-bottom:4px;"><strong>订阅流量与到期：</strong><span id="extraUserinfoVal">${escapeHtmlAttr(userinfoText)}</span></div>
      <div style="font-size:12px;color:var(--el-text-secondary);font-family:monospace;word-break:break-all;">当前实际拉取地址：<span id="extraTargetUrlVal">${escapeHtmlAttr(targetUrl || "-")}</span></div>
    </div>

    <div class="card">
      <div class="card-title">订阅源拉取配置 (Mihomo / Clash Meta & 小火箭)</div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin-bottom:12px;">
        <div><div class="meta-label">订阅名称 (同步显示在顶部 Tab 与通知)：</div><input type="text" class="input-control" id="extraNameInput" value="${escapeHtmlAttr(name)}" style="width:100%;"></div>
        <div><div class="meta-label">每日定时拉取时间 (北京时间)：</div><input type="time" class="input-control" id="extraTimeInput" value="${escapeHtmlAttr(scheduleTime)}" style="width:100%;${scheduleEnabled ? "" : "opacity:0.55;"}" ${scheduleEnabled ? "" : "disabled"}></div>
      </div>
      <div style="margin-bottom:10px;font-size:13px;">
        <span style="font-weight:600;margin-right:10px;">拉取调度：</span>
        <label class="radio-label"><input type="radio" name="extraSchedule" value="1" ${scheduleEnabled ? "checked" : ""} onchange="toggleExtraSchedule()"> 开启每日定时拉取</label>
        <label class="radio-label"><input type="radio" name="extraSchedule" value="0" ${!scheduleEnabled ? "checked" : ""} onchange="toggleExtraSchedule()"> 取消定时 (仅手动拉取)</label>
      </div>
      <div style="margin-bottom:12px;">
        <div class="meta-label">订阅链接地址（支持多行粘贴多条链接，每换行识别为一个地址，可选 <code>名称|https://...</code>）：<span id="extraUrlCountTip" style="color:var(--el-color-primary);font-weight:600;margin-left:6px;"></span></div>
        <textarea rows="3" class="input-control" id="extraUrlInput" oninput="updateExtraUrlCount()" placeholder="每行粘贴一条订阅链接，例如：&#10;https://example1.com/sub?token=xxx&#10;备用|https://example2.com/clash.yaml" style="width:100%;font-family:monospace;resize:vertical;">${escapeHtmlAttr(urlTemplate)}</textarea>
      </div>
      <div style="margin-bottom:10px;font-size:13px;">
        <span style="font-weight:600;margin-right:10px;">日期模式：</span>
        <label class="radio-label"><input type="radio" name="extraDateMode" value="auto" ${dateMode !== "fixed" ? "checked" : ""}> 自动日期递增 (含7天回退)</label>
        <label class="radio-label"><input type="radio" name="extraDateMode" value="fixed" ${dateMode === "fixed" ? "checked" : ""}> 固定地址</label>
      </div>
      <div style="margin-bottom:12px;font-size:13px;">
        <span style="font-weight:600;margin-right:10px;">模拟 UA：</span>
        <label class="radio-label"><input type="radio" name="extraUaMode" value="auto" ${uaMode === "auto" ? "checked" : ""}> 自动适配 (Clash/Mihomo → 小火箭)</label>
        <label class="radio-label"><input type="radio" name="extraUaMode" value="mihomo" ${uaMode === "mihomo" ? "checked" : ""}> 仅 Mihomo</label>
        <label class="radio-label"><input type="radio" name="extraUaMode" value="shadowrocket" ${uaMode === "shadowrocket" ? "checked" : ""}> 仅小火箭</label>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin-bottom:12px;">
        <div><div class="meta-label">首节点名称 (可选，默认留空保留原名)：</div><input type="text" class="input-control" id="extraFirstNameInput" value="${escapeHtmlAttr(firstName)}" placeholder="留空则完全保持原始名称" style="width:100%;"></div>
        <div><div class="meta-label">普通节点前缀 (可选，默认留空保留原名)：</div><input type="text" class="input-control" id="extraPrefixInput" value="${escapeHtmlAttr(prefix)}" placeholder="留空则完全保持原始名称" style="width:100%;"></div>
      </div>
      <div style="background:#f0f9eb;border:1px solid #e1f3d8;border-radius:4px;padding:8px 12px;font-size:12px;color:#67c23a;margin-bottom:12px;line-height:1.5;">
        点击【保存订阅配置】保存当前全部订阅的名称、链接、日期模式、模拟 UA、定时与重命名设置。
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" class="btn btn-primary" onclick="saveExtraConfig()">保存订阅配置</button>
        <button type="button" class="btn btn-default" onclick="testExtraSub()">立即手动拉取并预览</button>
        <button type="button" class="btn btn-default" onclick="copyExtraSubsJson()">复制 EXTRA_SUBS_JSON</button>
        <button type="button" class="btn btn-default" id="extraDeleteBtn" style="color:#f56c6c;border-color:#fbc4c4;" onclick="removeCurrentExtraTab()">删除此订阅</button>
      </div>
    </div>

    <div class="card">
      <div class="card-title">当前订阅专属客户端链接</div>
      <div style="margin-bottom:10px;"><div class="meta-label">1. Mihomo / Clash Meta / 小火箭 原样 YAML 订阅 (完整保留 WireGuard/AmneziaWG & MASQUE 参数)：</div><div class="input-group"><input type="text" class="input-control" readonly id="extraClashUrlInput" value="${escapeHtmlAttr(clashUrl)}"><button type="button" class="btn btn-primary" onclick="copyText(document.getElementById('extraClashUrlInput').value)">复制 Mihomo</button></div></div>
      <div style="margin-bottom:10px;"><div class="meta-label">2. 小火箭 Shadowrocket Base64 订阅：</div><div class="input-group"><input type="text" class="input-control" readonly id="extraB64UrlInput" value="${escapeHtmlAttr(b64Url)}"><button type="button" class="btn btn-default" onclick="copyText(document.getElementById('extraB64UrlInput').value)">复制 Base64</button></div></div>
      <div style="margin-bottom:10px;"><div class="meta-label">3. 通用明文节点订阅：</div><div class="input-group"><input type="text" class="input-control" readonly id="extraPlainUrlInput" value="${escapeHtmlAttr(subUrl)}"><button type="button" class="btn btn-default" onclick="copyText(document.getElementById('extraPlainUrlInput').value)">复制明文</button></div></div>
      <button type="button" class="btn btn-default" id="extraCopyAllBtn" onclick="copyExtraNodes()">一键复制当前预览 ${previewNodes.length} 个节点</button>
    </div>

    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <span>节点明细预览<span id="extraListSourceName">${escapeHtmlAttr(previewTitleSuffix)}</span> (<span id="extraListCount">${previewNodes.length}</span>)</span>
        <span id="extraProtoSummary" style="font-size:12px;font-weight:400;color:var(--el-text-secondary);">${escapeHtmlAttr(protoSummary)}</span>
      </div>
      <div id="extraSourceTabs" style="${sources.length > 0 ? "display:flex;" : "display:none;"}flex-wrap:wrap;gap:6px;margin-bottom:10px;">${sourceTabsHtml}</div>
      <div id="extraSourceMeta" style="display:none;font-size:12px;color:var(--el-text-secondary);margin-bottom:8px;padding:6px 10px;background:#f5f7fa;border:1px solid var(--el-border-light);border-radius:4px;word-break:break-all;"></div>
      <div style="margin-bottom:10px;"><input type="text" class="input-control" id="extraNodeFilter" placeholder="输入关键词或协议筛选节点（如 台湾 / masque / wireguard / vless）" oninput="filterExtraNodes()" style="width:100%;"></div>
      <div class="node-list" id="extraNodeList">${nodeRowsHtml}</div>
    </div>
  `;
}

// ==================== 13. 独立订阅交互脚本模块 ====================
/**
 * 多独立订阅 Tab 前端交互脚本生成模块
 * 支持单订阅多行粘贴多条链接、节点明细内多链接快速切换预览、本地持久化 (pf_extra_subs) 与批量导入
 */

function renderExtraTabScript(extraViews = [], activeTab = "main", kvBound = false) {
  const safeJson = JSON.stringify(Array.isArray(extraViews) ? extraViews : []).replace(/</g, "\\u003c");
  const safeActive = JSON.stringify(String(activeTab || "main")).replace(/</g, "\\u003c");
  return `
    const serverExtraSubs = ${safeJson};
    const EXTRA_URL_KEYS = ["extra_url", "extra_name", "extra_time", "extra_schedule", "extra_mode", "extra_ua", "extra_first_name", "extra_prefix", "extra_refresh"];
    const AUTH_QUERY_KEYS = ["token", "key", "auth", "pwd", "password", "user", "username"]; const serverKvBound = ${kvBound ? "true" : "false"};
    let activeTabId = ${safeActive}, activeSourceIdx = 0;
    let activeExtraId = (activeTabId !== "main" && serverExtraSubs.some(s => s.id === activeTabId)) ? activeTabId : (serverExtraSubs[0]?.id || "sub-1");
    let extraSubs = [], extraLeftSec = Number(document.getElementById("extraCountdownBox")?.dataset?.sec || 0);
    let extraSchedOn = document.getElementById("extraCountdownBox")?.dataset?.enabled !== "0";
    const escHtml = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const protoCls = (p) => ({ vmess: "tag-vmess", ss: "tag-ss", ssr: "tag-ss", wg: "tag-ss", wireguard: "tag-ss", amneziawg: "tag-ss", awg: "tag-ss", warp: "tag-ss", anytls: "tag-anytls", vless: "tag-vless", masque: "tag-vless", masq: "tag-vless", hysteria2: "tag-hy2", hy2: "tag-hy2", trojan: "tag-trojan", tuic: "tag-tuic" })[p] || "tag-other";

    function countInputUrls(raw) {
      const seen = new Set();
      String(raw || "").split(/\\r?\\n/).forEach(l => {
        const line = l.trim(); if (!line) return;
        const u = line.includes("|") ? line.split("|").slice(1).join("|").trim() : ((line.match(/https?:\\/\\/\\S+/i) || [""])[0].trim());
        if (/^https?:\\/\\/\\S+/i.test(u)) seen.add(u);
      });
      return seen.size;
    }
    function updateExtraUrlCount() {
      const tip = document.getElementById("extraUrlCountTip"), el = document.getElementById("extraUrlInput"); if (!tip || !el) return;
      const n = countInputUrls(el.value);
      tip.innerText = n >= 2 ? ("已识别 " + n + " 个订阅链接（拉取后可在下方明细快速切换）") : (n === 1 ? "已识别 1 个链接" : "");
    }
    const getDeletedIds = () => { try { const a = JSON.parse(localStorage.getItem("pf_extra_deleted") || "[]"); return Array.isArray(a) ? a : []; } catch (e) { return []; } };
    const saveDeletedIds = (arr) => { try { localStorage.setItem("pf_extra_deleted", JSON.stringify([...new Set(arr)])); } catch (e) {} };
    const cloneSrcList = (arr) => (Array.isArray(arr) ? arr.map(x => ({ ...x, nodes: [...(x.nodes || [])], nodeDetails: [...(x.nodeDetails || [])] })) : []);
    const makeEmptySub = (id, name, sched = false, url = "") => ({ id, name, urlTemplate: url, uaMode: "auto", dateMode: "auto", scheduleEnabled: sched, scheduleTime: "21:30", firstName: "", prefix: "", nodes: [], nodeDetails: [], sources: [], configured: Boolean(url), fromEnv: false, fromKv: false, localModified: true });
    const exportSubConfigs = () => extraSubs.map(x => ({ id: x.id, name: x.name, url: x.urlTemplate || x.url || "", uaMode: x.uaMode || "auto", dateMode: x.dateMode || "auto", scheduleEnabled: x.scheduleEnabled !== false, scheduleTime: x.scheduleTime || "21:30", firstName: x.firstName || "", prefix: x.prefix || "" }));
    function loadExtraSubsStore() {
      let localList = []; try { localList = JSON.parse(localStorage.getItem("pf_extra_subs") || "[]"); } catch (e) {}
      if (!Array.isArray(localList)) localList = [];
      const deletedSet = new Set(getDeletedIds().map(x => String(x || "").toLowerCase()));
      try { const lg = JSON.parse(localStorage.getItem("pf_extra") || "null"); if (lg && lg.url && !localList.length) localList.push({ ...makeEmptySub("sub-1", lg.name || "HOS WARP", lg.scheduleEnabled !== false, lg.url), scheduleTime: lg.scheduleTime || "21:30", dateMode: lg.dateMode || "auto", uaMode: lg.uaMode || "auto", firstName: lg.firstName || "", prefix: lg.prefix || "" }); } catch (e) {}
      const hasAnyKv = serverExtraSubs.some(sv => sv.fromKv), merged = [];
      serverExtraSubs.forEach(sv => {
        const hit = localList.find(it => it.id === sv.id);
        if (!sv.fromKv && !hit && deletedSet.has(String(sv.id || "").toLowerCase())) return;
        const base = { ...sv, nodes: [...(sv.nodes || [])], nodeDetails: [...(sv.nodeDetails || [])], sources: cloneSrcList(sv.sources) };
        if (sv.fromKv || !hit || (!hit.localModified && sv.fromEnv)) { merged.push(base); return; }
        merged.push({ ...base, name: hit.name ?? sv.name, urlTemplate: hit.urlTemplate ?? hit.url ?? sv.urlTemplate ?? "", uaMode: hit.uaMode || sv.uaMode || "auto", dateMode: hit.dateMode || sv.dateMode || "auto", scheduleEnabled: hit.scheduleEnabled !== undefined ? hit.scheduleEnabled !== false : sv.scheduleEnabled !== false, scheduleTime: hit.scheduleTime || sv.scheduleTime || "21:30", firstName: hit.firstName !== undefined ? hit.firstName : (sv.firstName || ""), prefix: hit.prefix !== undefined ? hit.prefix : (sv.prefix || ""), localModified: Boolean(hit.localModified), nodes: (sv.nodes?.length && !hit.localModified) ? [...sv.nodes] : [...(hit.nodes || sv.nodes || [])], nodeDetails: (sv.nodeDetails?.length && !hit.localModified) ? [...sv.nodeDetails] : [...(hit.nodeDetails || sv.nodeDetails || [])], sources: (sv.sources?.length && !hit.localModified) ? cloneSrcList(sv.sources) : cloneSrcList(hit.sources || sv.sources), sourceDate: hit.sourceDate || sv.sourceDate || "", uaUsed: hit.uaUsed || sv.uaUsed || "", targetUrl: hit.targetUrl || sv.targetUrl || "", userinfo: hit.userinfo || sv.userinfo || null });
      });
      localList.forEach(it => { if (it && it.id && (!hasAnyKv || it.localModified) && !merged.some(m => m.id === it.id)) merged.push({ ...it, fromEnv: false }); });
      if (!merged.length) merged.push({ ...makeEmptySub("sub-1", "HOS WARP", true), localModified: false });
      extraSubs = merged; if (!extraSubs.some(s => s.id === activeExtraId)) activeExtraId = extraSubs[0].id;
    }
    function persistExtraSubs() {
      const compact = extraSubs.map(s => ({
        id: s.id, name: s.name, urlTemplate: s.urlTemplate || s.url || "", uaMode: s.uaMode || "auto", dateMode: s.dateMode || "auto",
        scheduleEnabled: s.scheduleEnabled !== false, scheduleTime: s.scheduleTime || "21:30", firstName: s.firstName || "", prefix: s.prefix || "",
        sourceDate: s.sourceDate || "", uaUsed: s.uaUsed || "", targetUrl: s.targetUrl || "", userinfo: s.userinfo || null,
        statusMsg: s.statusMsg || "", error: s.error || "", configured: Boolean(s.configured || s.urlTemplate || (s.nodes && s.nodes.length)),
        isToday: Boolean(s.isToday), isTodayLocked: Boolean(s.isTodayLocked), lastRequestTimeStr: s.lastRequestTimeStr || "-",
        nextRequestTimeStr: s.nextRequestTimeStr || "-", countdownSeconds: Number(s.countdownSeconds || 0),
        fromEnv: Boolean(s.fromEnv), fromKv: Boolean(s.fromKv), localModified: Boolean(s.localModified),
        nodes: (s.nodes || []).slice(0, 500), nodeDetails: (s.nodeDetails || []).slice(0, 500),
        sources: (s.sources || []).map(src => ({ ...src, nodes: (src.nodes || []).slice(0, 200), nodeDetails: (src.nodeDetails || []).slice(0, 200) }))
      }));
      try { localStorage.setItem("pf_extra_subs", JSON.stringify(compact)); }
      catch (e) { try { localStorage.setItem("pf_extra_subs", JSON.stringify(compact.map(x => ({ ...x, nodes: [], nodeDetails: [], sources: [] })))); } catch (err) {} }
    }
    function buildClientUrlsForSub(s) {
      const origin = window.location.origin, cur = new URL(window.location.href), q = new URLSearchParams();
      if (cur.searchParams.get("token")) q.set("token", cur.searchParams.get("token"));
      const rawUrl = s.urlTemplate || s.url || "", needQuery = !s.fromKv && (Boolean(s.localModified) || !s.fromEnv);
      if (needQuery) {
        if (rawUrl) q.set("extra_url", rawUrl); if (s.name) q.set("extra_name", s.name);
        if (s.uaMode && s.uaMode !== "auto") q.set("extra_ua", s.uaMode); if (s.dateMode && s.dateMode !== "auto") q.set("extra_mode", s.dateMode);
        if (s.scheduleTime && s.scheduleTime !== "21:30") q.set("extra_time", s.scheduleTime); if (s.scheduleEnabled === false) q.set("extra_schedule", "0");
        if (s.firstName) q.set("first_name", s.firstName); if (s.prefix) q.set("prefix", s.prefix);
      }
      const basePath = s.id ? "/extra/" + encodeURIComponent(s.id) : "/extra", qs = q.toString() ? "?" + q.toString() : "", qB = new URLSearchParams(q); qB.set("b64", "1");
      return { clashUrl: origin + basePath + "/clash" + qs, b64Url: origin + basePath + "/sub?" + qB.toString(), subUrl: origin + basePath + "/sub" + qs };
    }
    function renderExtraTabBar() {
      const holder = document.getElementById("extraTabBtns");
      if (holder) holder.innerHTML = extraSubs.map(s => {
        const cnt = (s.nodes || []).length, badge = (s.configured || cnt > 0 || s.urlTemplate) ? String(cnt) : "待配置";
        return '<button type="button" class="' + (activeTabId === s.id ? "tab-btn active" : "tab-btn") + '" data-tab-id="' + escHtml(s.id) + '" onclick="switchTab(this.dataset.tabId)">' + escHtml(s.name || s.id) + '<span class="tab-badge">' + escHtml(badge) + '</span></button>';
      }).join("");
      const totalEl = document.getElementById("extraTotalSubsVal"); if (totalEl) totalEl.innerText = String(extraSubs.length);
    }
    function toggleExtraSchedule() {
      extraSchedOn = document.querySelector('input[name="extraSchedule"]:checked')?.value !== "0";
      const tEl = document.getElementById("extraTimeInput"); if (tEl) { tEl.disabled = !extraSchedOn; tEl.style.opacity = extraSchedOn ? "1" : "0.55"; }
      const lEl = document.getElementById("extraNextLabel"); if (lEl) lEl.innerText = extraSchedOn ? "下次定时 (" + (tEl?.value || "21:30") + ")" : "下次定时 (已关闭)";
      updateExtraCountdown();
    }
    function updateExtraCountdown() {
      const el = document.getElementById("extraCountdownBox"); if (!el) return;
      if (!extraSchedOn) { el.innerText = "仅手动拉取"; return; }
      if (extraLeftSec <= 0) { el.innerText = "待定时触发"; return; }
      const h = Math.floor(extraLeftSec / 3600), m = Math.floor((extraLeftSec % 3600) / 60), s = extraLeftSec % 60;
      el.innerText = (h > 0 ? h + "小时" : "") + String(m).padStart(2, "0") + "分" + String(s).padStart(2, "0") + "秒"; extraLeftSec--;
    }
    function renderExtraNodesDom(details, nodes) {
      const list = Array.isArray(nodes) ? nodes : [];
      const items = (details && details.length) ? details : list.map(uri => ({ proto: (uri.split("://")[0] || "node").toLowerCase(), name: uri.includes("#") ? decodeURIComponent(uri.split("#")[1] || "") : uri.slice(0, 48), uri }));
      document.getElementById("extraListCount").innerText = String(list.length);
      const copyBtn = document.getElementById("extraCopyAllBtn"); if (copyBtn) copyBtn.innerText = "一键复制当前预览 " + list.length + " 个节点";
      const cnt = {}; items.forEach(it => { const k = (it.proto || "other").toUpperCase(); cnt[k] = (cnt[k] || 0) + 1; });
      document.getElementById("extraProtoSummary").innerText = Object.entries(cnt).map(([k, v]) => k + ": " + v).join(" · ") || "暂无节点";
      const box = document.getElementById("extraNodeList");
      if (!items.length) { box.innerHTML = '<div style="padding:24px;text-align:center;color:var(--el-text-secondary);font-size:13px;">暂未拉取到节点，请检查链接或点击【立即手动拉取并预览】</div>'; return; }
      box.innerHTML = items.map(it => {
        const p = (it.proto || "node").toLowerCase();
        return '<div class="node-item" data-search="' + escHtml(((it.name || "") + " " + p).toLowerCase()) + '"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:3px;"><div style="font-family:sans-serif;font-weight:600;color:var(--el-text-primary);"><span class="tag ' + protoCls(p) + '">' + escHtml(p.toUpperCase()) + '</span>' + escHtml(it.name) + '</div><button type="button" class="btn btn-default" style="padding:2px 8px;font-size:11px;flex:none;" onclick="copyText(this.dataset.uri)" data-uri="' + escHtml(it.uri) + '">复制</button></div><div style="color:var(--el-text-secondary);font-size:11px;">' + escHtml(it.uri) + '</div></div>';
      }).join("");
      filterExtraNodes();
    }
    function renderExtraSourceSwitcher(s) {
      const bar = document.getElementById("extraSourceTabs"), meta = document.getElementById("extraSourceMeta"), snEl = document.getElementById("extraListSourceName"), sources = Array.isArray(s?.sources) ? s.sources : [];
      if (!sources.length) {
        if (bar) { bar.style.display = "none"; bar.innerHTML = ""; } if (meta) { meta.style.display = "none"; meta.innerText = ""; }
        if (snEl) snEl.innerText = ""; renderExtraNodesDom(s.nodeDetails || [], s.nodes || []); return;
      }
      if (activeSourceIdx < 0 || activeSourceIdx >= sources.length) activeSourceIdx = 0;
      if (bar) {
        bar.style.display = "flex";
        bar.innerHTML = sources.map((src, i) => {
          const isFail = src.error && !src.nodeCount;
          const style = (isFail && activeSourceIdx !== i) ? "padding:4px 10px;font-size:12px;color:#f56c6c;border-color:#fbc4c4;" : "padding:4px 10px;font-size:12px;";
          return '<button type="button" class="' + (activeSourceIdx === i ? "btn btn-primary" : "btn btn-default") + '" style="' + style + '" title="' + escHtml(src.urlTemplate || "") + '" onclick="selectExtraSource(' + i + ')">' + escHtml(src.label || ("链接 " + (i + 1))) + ' (' + (isFail ? "失败" : (src.nodeCount || 0)) + ')</button>';
        }).join("");
      }
      const cur = sources[activeSourceIdx];
      if (snEl) snEl.innerText = " · " + (cur.label || ("链接 " + (activeSourceIdx + 1)));
      if (meta) {
        meta.style.display = "block";
        meta.innerHTML = (cur.error && !cur.nodeCount)
          ? '<span style="color:#f56c6c;"><strong>' + escHtml(cur.label) + ' 拉取失败：</strong>' + escHtml(cur.error) + '</span>'
          : '<strong>当前预览：</strong>' + escHtml(cur.label) + ' · 地址: <code>' + escHtml(cur.targetUrl || cur.urlTemplate) + '</code> · UA: ' + escHtml(cur.uaUsed || "-") + (cur.userinfo?.summaryText ? " · " + escHtml(cur.userinfo.summaryText) : "");
      }
      renderExtraNodesDom(cur.nodeDetails || [], cur.nodes || []);
    }
    function selectExtraSource(idx) {
      activeSourceIdx = Number(idx);
      const s = extraSubs.find(it => it.id === activeExtraId) || extraSubs[0]; if (s) renderExtraSourceSwitcher(s);
    }
    function renderActiveExtraPanel() {
      const s = extraSubs.find(it => it.id === activeExtraId) || extraSubs[0]; if (!s) return;
      document.getElementById("extraPanelTitle").innerText = "当前订阅状态：" + (s.name || s.id);
      document.getElementById("extraNodeCountVal").innerText = (s.nodes?.length || 0) + " 个";
      const errEl = document.getElementById("extraErrorBox");
      if (s.error) { errEl.style.display = "block"; errEl.innerText = "拉取提示：" + s.error; } else errEl.style.display = "none";
      document.getElementById("extraDateVal").innerText = (s.sourceDate || "-") + (s.isTodayLocked ? " (今日已锁定)" : (s.scheduleEnabled === false ? " (手动模式)" : (s.isToday ? " (今日已获取)" : (s.configured ? " (回退/待拉取)" : " (未配置)"))));
      document.getElementById("extraUaVal").innerText = s.uaUsed || "-";
      document.getElementById("extraStatusMsgVal").innerText = s.statusMsg || (s.configured ? "就绪" : "尚未配置订阅地址");
      document.getElementById("extraTargetUrlVal").innerText = s.targetUrl || "-";
      document.getElementById("extraUserinfoVal").innerText = s.userinfo?.summaryText || "上游未返回流量/到期信息";
      document.getElementById("extraLastReqVal").innerText = s.lastRequestTimeStr || "-";
      document.getElementById("extraNextReqVal").innerText = s.scheduleEnabled === false ? "已取消定时 (手动模式)" : (s.nextRequestTimeStr || "-");
      document.getElementById("extraNameInput").value = s.name || ""; document.getElementById("extraUrlInput").value = s.urlTemplate || s.url || "";
      document.getElementById("extraTimeInput").value = s.scheduleTime || "21:30"; document.getElementById("extraFirstNameInput").value = s.firstName || ""; document.getElementById("extraPrefixInput").value = s.prefix || "";
      const sd = document.querySelector('input[name="extraSchedule"][value="' + (s.scheduleEnabled === false ? "0" : "1") + '"]'); if (sd) sd.checked = true;
      const dm = document.querySelector('input[name="extraDateMode"][value="' + (s.dateMode === "fixed" ? "fixed" : "auto") + '"]'); if (dm) dm.checked = true;
      const um = document.querySelector('input[name="extraUaMode"][value="' + (["mihomo", "shadowrocket"].includes(s.uaMode) ? s.uaMode : "auto") + '"]'); if (um) um.checked = true;
      extraSchedOn = s.scheduleEnabled !== false; extraLeftSec = Number(s.countdownSeconds || 0); toggleExtraSchedule();
      const delBtn = document.getElementById("extraDeleteBtn"); if (delBtn) delBtn.style.display = "inline-block";
      const urls = buildClientUrlsForSub(s);
      document.getElementById("extraClashUrlInput").value = urls.clashUrl;
      document.getElementById("extraB64UrlInput").value = urls.b64Url;
      document.getElementById("extraPlainUrlInput").value = urls.subUrl;
      updateExtraUrlCount(); renderExtraSourceSwitcher(s);
    }
    function switchTab(tabId) {
      const target = tabId === "extra" ? (extraSubs[0]?.id || "sub-1") : (tabId || "main"), isMain = target === "main";
      activeTabId = target; activeSourceIdx = 0;
      document.getElementById("tabPanelMain").style.display = isMain ? "block" : "none";
      document.getElementById("tabPanelExtra").style.display = isMain ? "none" : "block";
      document.getElementById("tabBtnMain").className = isMain ? "tab-btn active" : "tab-btn";
      if (!isMain) { activeExtraId = target; renderActiveExtraPanel(); }
      renderExtraTabBar();
      const u = new URL(window.location.href); EXTRA_URL_KEYS.forEach(k => u.searchParams.delete(k));
      if (isMain) u.searchParams.delete("tab"); else u.searchParams.set("tab", target);
      window.history.replaceState({}, "", u.toString());
    }
    const getExtraForm = () => ({
      name: document.getElementById("extraNameInput").value.trim() || "独立订阅",
      url: document.getElementById("extraUrlInput").value.trim(),
      scheduleEnabled: document.querySelector('input[name="extraSchedule"]:checked')?.value !== "0",
      scheduleTime: document.getElementById("extraTimeInput").value.trim() || "21:30",
      dateMode: document.querySelector('input[name="extraDateMode"]:checked')?.value || "auto",
      uaMode: document.querySelector('input[name="extraUaMode"]:checked')?.value || "auto",
      firstName: document.getElementById("extraFirstNameInput").value.trim(),
      prefix: document.getElementById("extraPrefixInput").value
    });
    async function syncExtraSubsToServer() {
      const u = new URL("/api/save-extra", window.location.href), sp = new URL(window.location.href).searchParams;
      AUTH_QUERY_KEYS.forEach(k => { if (sp.get(k)) u.searchParams.set(k, sp.get(k)); });
      const res = await fetch(u.toString(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ extraSubs: exportSubConfigs(), deletedExtraIds: getDeletedIds() }) });
      return res.json().catch(() => ({}));
    }
    const copyExtraSubsJson = () => copyText(JSON.stringify(exportSubConfigs().filter(x => Boolean(x.url))));
    async function saveExtraConfig() {
      const s = extraSubs.find(it => it.id === activeExtraId); if (!s) return;
      const f = getExtraForm();
      Object.assign(s, { name: f.name, urlTemplate: f.url, scheduleEnabled: f.scheduleEnabled, scheduleTime: f.scheduleTime, dateMode: f.dateMode, uaMode: f.uaMode, firstName: f.firstName, prefix: f.prefix, localModified: true, configured: Boolean(f.url || s.fromEnv || s.fromKv) });
      saveDeletedIds(getDeletedIds().filter(id => id !== s.id)); persistExtraSubs(); renderExtraTabBar(); renderActiveExtraPanel();
      try {
        const d = await syncExtraSubsToServer();
        if (d.kvBound) { extraSubs.forEach(x => { x.fromKv = true; x.localModified = false; }); persistExtraSubs(); renderActiveExtraPanel(); showToast("✓ 已保存订阅【" + s.name + "】并同步至云端 KV"); }
        else alert("已保存订阅【" + s.name + "】到本浏览器。\\n注意：当前未绑定 PARSEFREE_KV，换设备不会出现。请按页面顶部橙色提示绑定 KV，或复制 EXTRA_SUBS_JSON 填入环境变量。");
      } catch (e) { if (!serverKvBound) alert("已保存订阅【" + s.name + "】到本浏览器。\\n注意：当前未绑定 PARSEFREE_KV，换设备不会出现。请按页面顶部橙色提示绑定 KV，或复制 EXTRA_SUBS_JSON 填入环境变量。"); else showToast("✓ 已保存订阅【" + s.name + "】至本地浏览器"); }
    }
    function addExtraTab() {
      const id = "local-" + Date.now(); extraSubs.push(makeEmptySub(id, "新订阅 " + (extraSubs.length + 1), false));
      persistExtraSubs(); switchTab(id); setTimeout(() => document.getElementById("extraUrlInput")?.focus(), 50);
    }
    async function removeCurrentExtraTab() {
      const s = extraSubs.find(it => it.id === activeExtraId); if (!s || !confirm("确定删除订阅【" + (s.name || s.id) + "】吗？")) return;
      saveDeletedIds([...getDeletedIds(), s.id]); extraSubs = extraSubs.filter(it => it.id !== s.id);
      if (!extraSubs.length) extraSubs.push(makeEmptySub("sub-1", "HOS WARP", true));
      persistExtraSubs(); switchTab(extraSubs[0].id);
      try { const d = await syncExtraSubsToServer(); showToast(d.kvBound ? "✓ 已删除并同步至云端 KV" : "✓ 已删除该订阅（本机已生效）"); } catch (e) { showToast("✓ 已删除该订阅"); }
    }
    async function fetchExtraTabById(id, silent = false) {
      const s = extraSubs.find(it => it.id === id); if (!s) return false;
      if (!silent) showToast("正在拉取【" + (s.name || s.id) + "】...");
      try {
        const u = new URL("/api/extra-preview", window.location.href), curSp = new URL(window.location.href).searchParams;
        AUTH_QUERY_KEYS.forEach(k => { if (curSp.get(k)) u.searchParams.set(k, curSp.get(k)); });
        const res = await fetch(u.toString(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: s.id, name: s.name, url: s.urlTemplate || s.url || "", scheduleEnabled: s.scheduleEnabled !== false, scheduleTime: s.scheduleTime || "21:30", dateMode: s.dateMode || "auto", uaMode: s.uaMode || "auto", firstName: s.firstName || "", prefix: s.prefix || "", forceRefresh: true }) });
        const d = await res.json(), urls = buildClientUrlsForSub(s);
        Object.assign(s, {
          configured: Boolean(d.configured), name: d.name || s.name, sourceDate: d.sourceDate || "", isToday: Boolean(d.isToday), isTodayLocked: Boolean(d.isTodayLocked),
          uaUsed: d.uaUsed || "", targetUrl: d.targetUrl || "", userinfo: d.userinfo || null, statusMsg: d.statusMsg || "", error: d.error || "",
          scheduleEnabled: d.scheduleEnabled !== false, lastRequestTimeStr: d.timing?.lastRequestTimeStr || "-", nextRequestTimeStr: d.timing?.nextRequestTimeStr || "-",
          countdownSeconds: Number(d.timing?.countdownSeconds || 0), nodes: d.nodes || [], nodeDetails: d.nodeDetails || [], sources: d.sources || [],
          clashUrl: urls.clashUrl, b64Url: urls.b64Url, subUrl: urls.subUrl
        });
        persistExtraSubs(); renderExtraTabBar(); if (activeTabId === s.id) { activeSourceIdx = 0; renderActiveExtraPanel(); }
        if (!silent) showToast(d.success ? "✓ 【" + s.name + "】已解析 " + (d.nodes?.length || 0) + " 个节点" : "⚠ 拉取失败，请查看红色诊断信息");
        return Boolean(d.success);
      } catch (e) { s.error = "网络异常: " + e.message; persistExtraSubs(); if (activeTabId === s.id) renderActiveExtraPanel(); return false; }
    }
    async function testExtraSub() {
      const s = extraSubs.find(it => it.id === activeExtraId); if (!s) return;
      const f = getExtraForm();
      Object.assign(s, { name: f.name, urlTemplate: f.url, scheduleEnabled: f.scheduleEnabled, scheduleTime: f.scheduleTime, dateMode: f.dateMode, uaMode: f.uaMode, firstName: f.firstName, prefix: f.prefix, localModified: true });
      persistExtraSubs(); await fetchExtraTabById(s.id, false);
    }
    async function fetchAllExtraTabs() {
      const targets = extraSubs.filter(s => Boolean(s.urlTemplate || s.url || s.fromEnv));
      if (!targets.length) return alert("请先至少填写一条订阅链接");
      showToast("开始拉取全部 " + targets.length + " 个订阅...");
      let ok = 0; for (const s of targets) { if (await fetchExtraTabById(s.id, true)) ok++; }
      showToast("✓ 全部拉取完成：成功 " + ok + " / " + targets.length);
    }
    function toggleBatchImport() { const box = document.getElementById("batchImportBox"); if (box) box.style.display = box.style.display === "none" ? "block" : "none"; }
    async function runBatchImport() {
      const raw = (document.getElementById("batchImportInput")?.value || "").trim(); if (!raw) return alert("请先粘贴至少一条订阅链接");
      const addedIds = [];
      raw.split(/\\r?\\n/).map(l => l.trim()).filter(Boolean).forEach((line, i) => {
        const hasPipe = line.includes("|"), url = hasPipe ? line.split("|").slice(1).join("|").trim() : ((line.match(/https?:\\/\\/\\S+/i) || [""])[0].trim());
        const name = hasPipe ? line.split("|")[0].trim() : line.replace(url, "").trim();
        if (!/^https?:\\/\\/\\S+/i.test(url)) return;
        const exist = extraSubs.find(s => (s.urlTemplate || s.url) === url); if (exist) { addedIds.push(exist.id); return; }
        const id = "local-" + (Date.now() + i);
        extraSubs.push({ id, name: name || ("订阅 " + (extraSubs.length + 1)), urlTemplate: url, uaMode: "auto", dateMode: "auto", scheduleEnabled: false, scheduleTime: "21:30", firstName: "", prefix: "", nodes: [], nodeDetails: [], sources: [], configured: true, fromEnv: false });
        addedIds.push(id);
      });
      if (!addedIds.length) return alert("未识别到有效的 http/https 订阅链接");
      persistExtraSubs(); renderExtraTabBar(); switchTab(addedIds[0]);
      document.getElementById("batchImportInput").value = ""; toggleBatchImport();
      let ok = 0; for (const id of addedIds) { if (await fetchExtraTabById(id, true)) ok++; }
      showToast("✓ 批量导入 " + addedIds.length + " 个订阅，成功拉取 " + ok + " 个");
    }
    function filterExtraNodes() {
      const kw = (document.getElementById("extraNodeFilter")?.value || "").trim().toLowerCase();
      document.querySelectorAll("#extraNodeList .node-item").forEach(el => { el.style.display = (!kw || (el.dataset.search || "").includes(kw)) ? "block" : "none"; });
    }
    function copyExtraNodes() {
      const s = extraSubs.find(it => it.id === activeExtraId);
      const srcNodes = s?.sources?.[activeSourceIdx]?.nodes;
      const curNodes = Array.isArray(srcNodes) && srcNodes.length ? srcNodes : (s?.sources?.length ? [] : s?.nodes);
      if (curNodes && curNodes.length) return copyText(curNodes.join("\\n"));
      const arr = Array.from(document.querySelectorAll("#extraNodeList button[data-uri]")).map(b => b.dataset.uri);
      if (!arr.length) return alert("当前源无节点可复制");
      copyText(arr.join("\\n"));
    }
    loadExtraSubsStore(); renderExtraTabBar();
    if (activeTabId !== "main") { activeExtraId = extraSubs.some(s => s.id === activeTabId) ? activeTabId : extraSubs[0].id; renderActiveExtraPanel(); }
    else updateExtraUrlCount();
    updateExtraCountdown(); setInterval(updateExtraCountdown, 1000);
  `;
}

// ==================== 14. UI 渲染模块 ====================
/**
 * Web 控制台页面渲染模块
 * 遵循 Element Plus 企业级风格，简洁、专业、克制
 * 支持自动日期模式 / 手动编辑地址模式切换，支持 V2Ray / Clash 源切换与节点重命名规则自定义
 */





function renderDashboardHtml({
  subUrl, b64SubUrl, nodes, targetUrl, sourceDate, isToday, mode, type,
  authInfo = {}, renameOptions = {}, retryMinutes = 10, statusMsg = "",
  timing = {}, barkConfig = {}, provider = "all", selectedProviders = ["datiya", "v2clash"], isDisabled = false, providerSources = [],
  extraViews = [], extraView = null, activeTab = "main", kvBound = false
}) {
  const views = Array.isArray(extraViews) && extraViews.length > 0 ? extraViews : (extraView ? [extraView] : [{ id: "sub-1", name: "HOS WARP", configured: false, nodes: [] }]);
  const normalizedTab = activeTab === "extra" ? (views[0]?.id || "sub-1") : (activeTab || "main");
  const isExtraActive = normalizedTab !== "main";
  const nodeCount = nodes.length;
  const escapedNodes = JSON.stringify(nodes);
  const isProtected = Boolean(authInfo.active);
  const isAutoMode = mode !== "manual";
  const isV2ray = type === "v2ray";
  const firstName = renameOptions.firstName || "HOS Daily官方维护";
  const prefix = renameOptions.prefix !== undefined ? renameOptions.prefix : "HOS自动化线路 ";
  const lastReqTime = timing.lastRequestTimeStr || "-";
  const nextReqTime = timing.nextRequestTimeStr || "-";
  const countdownSec = Number(timing.countdownSeconds) || 0;
  const barkServer = barkConfig.barkServer || "";
  const barkKey = barkConfig.barkKey || "";
  const notifySuccess = barkConfig.notifySuccess !== false;
  const notifyAlert = barkConfig.notifyAlert !== false;
  const notifyDevice = Boolean(barkConfig.notifyDevice);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>免费节点自动同步与转换服务 - ParseFree</title>
  <style>
    :root {
      --el-color-primary: #409eff; --el-color-success: #67c23a; --el-color-warning: #e6a23c;
      --el-color-info: #909399; --el-color-danger: #f56c6c; --el-bg-color: #f5f7fa;
      --el-text-primary: #303133; --el-text-regular: #606266; --el-text-secondary: #909399;
      --el-border-color: #dcdfe6; --el-border-light: #e4e7ed; --card-bg: #ffffff;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; background: var(--el-bg-color); color: var(--el-text-primary); line-height: 1.6; padding: 24px 16px; }
    .container { max-width: 960px; margin: 0 auto; }
    .card { background: var(--card-bg); border: 1px solid var(--el-border-light); border-radius: 6px; padding: 20px 24px; margin-bottom: 20px; }
    .card-title { font-size: 16px; font-weight: 600; margin-bottom: 16px; border-left: 4px solid var(--el-color-primary); padding-left: 10px; }
    .meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px; margin-bottom: 16px; }
    .meta-item { background: #fafafa; border: 1px solid var(--el-border-light); padding: 12px; border-radius: 4px; }
    .meta-label { font-size: 12px; color: var(--el-text-secondary); margin-bottom: 4px; }
    .meta-value { font-size: 14px; font-weight: 600; word-break: break-all; }
    .input-group { display: flex; gap: 8px; margin-bottom: 12px; }
    .input-control { flex: 1; padding: 8px 12px; border: 1px solid var(--el-border-color); border-radius: 4px; font-size: 13px; background: #fafafa; color: var(--el-text-primary); }
    .btn { padding: 8px 16px; border-radius: 4px; font-size: 13px; cursor: pointer; font-weight: 500; border: 1px solid transparent; transition: all 0.2s; }
    .btn-primary { background: var(--el-color-primary); color: #fff; } .btn-primary:hover { background: #66b1ff; }
    .btn-default { background: #fff; border-color: var(--el-border-color); color: var(--el-text-regular); } .btn-default:hover { border-color: var(--el-color-primary); color: var(--el-color-primary); }
    .node-list { max-height: 360px; overflow-y: auto; border: 1px solid var(--el-border-light); border-radius: 4px; }
    .node-item { padding: 9px 12px; font-size: 12px; font-family: monospace; border-bottom: 1px solid var(--el-border-light); word-break: break-all; background: #fff; } .node-item:nth-child(even) { background: #fafafa; }
    .tag { display: inline-block; padding: 2px 6px; font-size: 11px; border-radius: 3px; font-weight: 600; margin-right: 8px; }
    .tag-vmess { background: #ecf5ff; color: #409eff; border: 1px solid #d9ecff; }
    .tag-ss { background: #f0f9eb; color: #67c23a; border: 1px solid #e1f3d8; }
    .tag-anytls { background: #fdf6ec; color: #e6a23c; border: 1px solid #faecd8; }
    .tag-vless { background: #ecf5ff; color: #337ecc; border: 1px solid #c6e2ff; }
    .tag-hy2 { background: #fef0f0; color: #f56c6c; border: 1px solid #fde2e2; }
    .tag-trojan { background: #fdf6ec; color: #b88230; border: 1px solid #f3d19e; }
    .tag-tuic { background: #f4f4f5; color: #606266; border: 1px solid #d3d4d6; }
    .tag-other { background: #f4f4f5; color: #909399; border: 1px solid #e9e9eb; }
    .tab-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 16px; border-bottom: 1px solid var(--el-border-color); }
    .tab-btn { padding: 10px 18px; font-size: 14px; font-weight: 500; background: transparent; border: none; border-bottom: 2px solid transparent; color: var(--el-text-regular); cursor: pointer; margin-bottom: -1px; }
    .tab-btn.active { color: var(--el-color-primary); border-bottom-color: var(--el-color-primary); font-weight: 600; }
    .tab-badge { display: inline-block; margin-left: 6px; padding: 1px 6px; font-size: 11px; border-radius: 10px; background: #ecf5ff; color: var(--el-color-primary); border: 1px solid #d9ecff; }
    .radio-label { margin-right: 18px; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; }
    .toast { position: fixed; top: 20px; left: 50%; transform: translateX(-50%); background: rgba(0,0,0,0.8); color: #fff; padding: 8px 18px; border-radius: 4px; font-size: 13px; display: none; z-index: 9999; }
  </style>
</head>
<body>
  <div class="toast" id="toast">复制成功</div>
  <div class="container">
    <div class="card" style="margin-bottom: 14px;">
      <h1 style="font-size: 18px; font-weight: 600; margin-bottom: 6px;">ParseFree 节点自动同步与转换服务</h1>
      <p style="font-size: 13px; color: var(--el-text-regular);">支持每日免费源自动更新与独立定时订阅频道 (Mihomo / Clash Meta & 小火箭)，统一复用 Bark 通知配置。</p>
    </div>
    <div class="tab-bar">
      <button type="button" id="tabBtnMain" class="tab-btn${isExtraActive ? "" : " active"}" onclick="switchTab('main')">每日免费源 (主订阅)<span class="tab-badge">${isDisabled ? "已取消" : nodeCount}</span></button>
      <span id="extraTabBtns" style="display:contents;">${renderExtraTabButtons(views, normalizedTab)}</span>
      <button type="button" class="tab-btn" style="color:var(--el-color-primary);" onclick="addExtraTab()">+ 添加订阅</button>
    </div>
    <div id="tabPanelMain" style="${isExtraActive ? "display:none;" : ""}">

    <!-- 1. 运行状态卡片 -->
    <div class="card">
      <div class="card-title">当前同步状态</div>
      <div class="meta-grid">
        <div class="meta-item"><div class="meta-label">已解析可用节点</div><div class="meta-value" style="color: var(--el-color-success);">${nodeCount} 个</div></div>
        <div class="meta-item"><div class="meta-label">数据来源日期</div><div class="meta-value">${isDisabled ? "已取消拉取" : `${sourceDate} (${isAutoMode ? (isToday ? "今日已锁定" : "自动回退中") : "手动"})`}</div></div>
        <div class="meta-item"><div class="meta-label">探测与回退状态</div><div class="meta-value" style="font-size: 13px; color: ${isDisabled ? 'var(--el-color-danger)' : (isToday ? 'var(--el-color-success)' : 'var(--el-color-warning)')};">${statusMsg || (isToday ? "已成功锁定今日数据" : "自动回退使用最新有效数据")}</div></div>
        <div class="meta-item"><div class="meta-label">安全鉴权状态</div><div class="meta-value" style="color: ${isProtected ? 'var(--el-color-success)' : 'var(--el-color-info)'};">${isProtected ? "已开启密码保护" : "公开访问"}</div></div>
        <div class="meta-item"><div class="meta-label">本次请求 (北京时间)</div><div class="meta-value" style="font-size: 13px;">${lastReqTime}</div></div>
        <div class="meta-item"><div class="meta-label">下一次请求 (北京时间)</div><div class="meta-value" style="font-size: 13px; color: var(--el-color-primary);">${isDisabled ? "已取消拉取" : `${nextReqTime} ${isToday ? "(明日0点)" : "(重试探测)"}`}</div></div>
        <div class="meta-item"><div class="meta-label">距离下一次请求倒计时</div><div class="meta-value" id="countdownBox" style="font-size: 14px; font-weight: 700; color: var(--el-color-primary); font-family: monospace;">${isDisabled ? "已取消拉取" : "计算中..."}</div></div>
      </div>
      <div class="meta-label">当前生效的上游源地址：</div>
      ${renderMainProviderSummaryHtml(providerSources, targetUrl)}
    </div>

    <!-- 2. 数据源模式设置与手动编辑卡片 -->
    <div class="card">
      <div class="card-title">数据源模式与探测间隔设置</div>
      ${renderFreeProviderChecklistHtml(selectedProviders, type, providerSources)}
      <div style="margin-bottom: 14px;">
        <span style="font-size: 13px; font-weight: 600; margin-right: 12px;">运行模式：</span>
        <label class="radio-label"><input type="radio" name="workMode" value="auto" ${isAutoMode ? "checked" : ""} onchange="switchMode('auto')"> 自动日期递增模式 (每日00点后自动更新)</label>
        <label class="radio-label"><input type="radio" name="workMode" value="manual" ${!isAutoMode ? "checked" : ""} onchange="switchMode('manual')"> 手动编辑指定地址模式</label>
      </div>
      <div style="margin-bottom: 14px;">
        <span style="font-size: 13px; font-weight: 600; margin-right: 12px;">源文件类型：</span>
        <label class="radio-label"><input type="radio" name="srcType" value="clash" ${!isV2ray ? "checked" : ""} onchange="switchType('clash')"> Clash (.yaml)</label>
        <label class="radio-label"><input type="radio" name="srcType" value="v2ray" ${isV2ray ? "checked" : ""} onchange="switchType('v2ray')"> V2Ray (.txt)</label>
      </div>
      <div id="manualBox" style="${isAutoMode ? 'display: none;' : ''}">
        <div style="font-size: 13px; color: var(--el-text-regular); margin-bottom: 6px;">输入自定义或指定日期的节点订阅地址：</div>
        <div class="input-group">
          <input type="text" class="input-control" id="customInput" value="${targetUrl}" placeholder="例如: https://free.datiya.com/uploads/20261102-clash.yaml">
          <button class="btn btn-primary" onclick="applyManualUrl()">应用此地址</button>
        </div>
      </div>
      <div style="display: flex; align-items: center; gap: 10px; margin-top: 8px;">
        <span style="font-size: 13px; color: var(--el-text-regular);">失败重试探测间隔 (分钟)：</span>
        <input type="number" min="1" max="1440" class="input-control" id="intervalInput" value="${retryMinutes}" style="width: 100px; flex: none;">
        <button class="btn btn-default" onclick="applyInterval()">更新间隔</button>
      </div>
    </div>

    <!-- 3. 自定义节点命名与广告清理卡片 -->
    <div class="card">
      <div class="card-title">节点命名与广告清理设置</div>
      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; margin-bottom: 12px;">
        <div>
          <div style="font-size: 13px; color: var(--el-text-regular); margin-bottom: 4px;">首节点名称 (将自动附带日期后2位)：</div>
          <input type="text" class="input-control" id="firstNameInput" value="${firstName}" style="width: 100%;">
          <div style="font-size: 11px; color: var(--el-text-secondary); margin-top: 2px;">例如数据源为 02日，首节点将自动显示为：“${firstName}02”</div>
        </div>
        <div>
          <div style="font-size: 13px; color: var(--el-text-regular); margin-bottom: 4px;">普通节点线路前缀：</div>
          <input type="text" class="input-control" id="prefixInput" value="${prefix}" style="width: 100%;">
          <div style="font-size: 11px; color: var(--el-text-secondary); margin-top: 2px;">后续所有节点前面都统一加上该前缀</div>
        </div>
      </div>
      <button class="btn btn-primary" onclick="applyRenameOptions()">应用命名规则</button>
    </div>

    <!-- 4. 订阅地址获取卡片 -->
    <div class="card">
      <div class="card-title">客户端订阅链接</div>
      <div style="margin-bottom: 12px;">
        <div style="font-size: 13px; font-weight: 500; margin-bottom: 6px;">1. Base64 订阅链接 (🔥 推荐小火箭 Shadowrocket / v2rayN 导入，全量同步覆盖备注)：</div>
        <div class="input-group"><input type="text" class="input-control" readonly id="b64SubInput" value="${b64SubUrl}"><button class="btn btn-primary" onclick="copyText('${b64SubUrl}')">复制 Base64 订阅</button></div>
      </div>
      <div style="margin-bottom: 12px;">
        <div style="font-size: 13px; font-weight: 500; margin-bottom: 6px;">2. 通用明文订阅链接 (单行 URI 格式，与 格式.txt 一致)：</div>
        <div class="input-group"><input type="text" class="input-control" readonly id="subInput" value="${subUrl}"><button class="btn btn-default" onclick="copyText('${subUrl}')">复制明文链接</button></div>
      </div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px;">
        <button class="btn btn-primary" onclick="copyAllNodes()">一键复制全部 ${nodeCount} 个节点链接</button>
        <button class="btn btn-default" onclick="forceRefreshData()">强制刷新源数据并穿透缓存</button>
      </div>
      <div style="background: #fdf6ec; border: 1px solid #faecd8; border-radius: 4px; padding: 10px 12px; font-size: 12px; color: #e6a23c; line-height: 1.5;">
        <strong>💡 小火箭更新提示：</strong>小火箭对已导入过的节点默认会保留本地旧备注。若小火箭拉取后名称未更新，建议在小火箭中<strong>左滑删除旧订阅重新添加</strong>，或优先使用上方 <strong>Base64 订阅链接</strong> 下拉刷新。
      </div>
    </div>

    <!-- 5. Bark 配置卡片 -->
    <div class="card">
      <div class="card-title">Bark 通知配置 (无需绑定 KV，支持 CF 环境变量)</div>
      <div style="margin-bottom: 12px;"><div style="font-size: 13px; color: var(--el-text-regular); margin-bottom: 4px;">服务器地址 ${barkServer ? '<span style="color:#67c23a;font-size:12px;">(已生效)</span>' : ''}</div><input type="text" class="input-control" id="barkServerInput" value="${barkServer}" placeholder="例如: https://apple.hertzhe.dpdns.org" style="width: 100%;"></div>
      <div style="margin-bottom: 12px;"><div style="font-size: 13px; color: var(--el-text-regular); margin-bottom: 4px;">设备Key ${barkKey ? '<span style="color:#67c23a;font-size:12px;">(已检测到有效配置)</span>' : '<span style="color:#e6a23c;font-size:12px;">(可直接输入，或在CF环境变量配置 BARK_KEY)</span>'}</div><input type="text" class="input-control" id="barkKeyInput" value="${barkKey}" placeholder="输入 Bark 设备Key，留空则默认使用 CF 环境变量" style="width: 100%;"></div>
      <div style="margin-bottom: 12px; font-size: 13px;">
        <label class="radio-label"><input type="checkbox" id="barkNotifySuccess" ${notifySuccess ? 'checked' : ''}> 每日更新成功推送</label>
        <label class="radio-label"><input type="checkbox" id="barkNotifyAlert" ${notifyAlert ? 'checked' : ''}> 9/12/18点未发布告警</label>
        <label class="radio-label"><input type="checkbox" id="barkNotifyDevice" ${notifyDevice ? 'checked' : ''}> 设备拉取节点通知 (5分钟防抖)</label>
      </div>
      <div style="background: #f0f9eb; border: 1px solid #e1f3d8; border-radius: 4px; padding: 8px 12px; font-size: 12px; color: #67c23a; margin-bottom: 12px; line-height: 1.5;">
        <strong>💡 提示：</strong>完全无需绑定 KV 空间！推荐在 Cloudflare 后台设置环境变量 <code>BARK_KEY</code> 与 <code>BARK_SERVER</code>，全局自动生效；点击下方【测试通知】可直接校验连通性。
      </div>
      <div style="display: flex; justify-content: flex-end; gap: 8px;">
        <button class="btn btn-primary" onclick="saveBarkConfig()">保存配置</button>
        <button class="btn btn-default" style="background: #5a626d; color: #fff;" onclick="testBarkNotification()">测试通知</button>
      </div>
    </div>

    <!-- 6. 节点列表预览卡片 -->
    ${renderMainNodePreviewCardHtml(nodes, providerSources, isDisabled)}
    </div>
    <div id="tabPanelExtra" style="${isExtraActive ? "" : "display:none;"}">${renderExtraTabHtml(views, normalizedTab, kvBound)}</div>
  </div>

  <script>
    const allNodes = ${escapedNodes};
    let leftSec = ${isDisabled ? -1 : countdownSec}, isMainDisabled = ${isDisabled ? "true" : "false"};
    function updateCountdown() {
      const el = document.getElementById("countdownBox"); if (!el) return;
      if (isMainDisabled) { el.innerText = "已取消拉取"; return; }
      if (leftSec <= 0) { el.innerText = "00分00秒 (已到期可探测)"; return; }
      const h = Math.floor(leftSec / 3600), m = Math.floor((leftSec % 3600) / 60), s = leftSec % 60;
      el.innerText = (h > 0 ? h + "小时" : "") + String(m).padStart(2, "0") + "分" + String(s).padStart(2, "0") + "秒"; leftSec--;
    }
    updateCountdown(); setInterval(updateCountdown, 1000);

    function showToast(msg) {
      const t = document.getElementById("toast"); t.innerText = msg; t.style.display = "block";
      setTimeout(() => { t.style.display = "none"; }, 2500);
    }
    const copyText = (val) => navigator.clipboard.writeText(val).then(() => showToast("已复制到剪贴板")).catch(() => prompt("请复制：", val));
    const copyAllNodes = () => copyText(allNodes.join("\\n"));
    const forceRefreshData = () => { const u = new URL(window.location.href); u.searchParams.set("refresh", "1"); window.location.href = u.toString(); };

    async function testBarkNotification() {
      const server = document.getElementById("barkServerInput").value.trim();
      const key = document.getElementById("barkKeyInput").value.trim();
      showToast("正在发送测试通知...");
      try {
        const u = new URL("/api/test-bark", window.location.href);
        new URL(window.location.href).searchParams.forEach((v, k) => u.searchParams.set(k, v));
        const res = await fetch(u.toString(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ server, key }) });
        const text = await res.text();
        let d = {};
        try { d = JSON.parse(text); } catch(err) {
          if (text.includes("<!DOCTYPE") || text.includes("<html")) {
            return alert("接口返回了 HTML 页面。可能原因：Cloudflare 正在部署最新代码，请稍候刷新重试。");
          }
          return alert("接口响应异常: " + text.slice(0, 80));
        }
        if (d.success) showToast("✓ 测试通知已成功送达 Bark"); else alert("测试失败: " + (d.error || "未知错误"));
      } catch (e) { alert("网络异常: " + e.message); }
    }
    async function saveBarkConfig() {
      const barkServer = document.getElementById("barkServerInput").value.trim();
      const barkKey = document.getElementById("barkKeyInput").value.trim();
      const notifySuccess = document.getElementById("barkNotifySuccess").checked;
      const notifyAlert = document.getElementById("barkNotifyAlert").checked;
      const notifyDevice = document.getElementById("barkNotifyDevice").checked;
      try { localStorage.setItem("pf_bark", JSON.stringify({ barkServer, barkKey, notifySuccess, notifyAlert, notifyDevice })); } catch (e) {}
      try {
        const u = new URL("/api/save-bark", window.location.href);
        new URL(window.location.href).searchParams.forEach((v, k) => u.searchParams.set(k, v));
        const res = await fetch(u.toString(), {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ barkServer, barkKey, notifySuccess, notifyAlert, notifyDevice })
        });
        const d = await res.json().catch(() => ({}));
        showToast(d.kvBound ? "✓ 配置已同步保存至 KV 与本地" : "✓ 配置已在本地保存！(推荐在CF环境变量配置)");
      } catch (e) { showToast("✓ 配置已在本地保存生效！"); }
    }
    try {
      const loc = JSON.parse(localStorage.getItem("pf_bark") || "{}");
      if (loc.barkServer && !document.getElementById("barkServerInput").value) document.getElementById("barkServerInput").value = loc.barkServer;
      if (loc.barkKey && !document.getElementById("barkKeyInput").value) document.getElementById("barkKeyInput").value = loc.barkKey;
      if (loc.notifySuccess !== undefined) document.getElementById("barkNotifySuccess").checked = loc.notifySuccess;
      if (loc.notifyAlert !== undefined) document.getElementById("barkNotifyAlert").checked = loc.notifyAlert;
      if (loc.notifyDevice !== undefined) document.getElementById("barkNotifyDevice").checked = loc.notifyDevice;
    } catch (e) {}
    const switchMode = (m) => {
      document.getElementById("manualBox").style.display = m === "manual" ? "block" : "none";
      if (m === "auto") { const u = new URL(window.location.href); u.searchParams.delete("source"); u.searchParams.delete("mode"); window.location.href = u.toString(); }
    };
    const switchType = (t) => { const u = new URL(window.location.href); u.searchParams.set("type", t); window.location.href = u.toString(); };
    const updateFreeProviderTip = () => {
      const n = document.querySelectorAll('input[name="freeProviderChk"]:checked').length, el = document.getElementById("freeProviderTip"); if (!el) return;
      el.style.cssText = (n === 0 ? "background:#fef0f0;border:1px solid #fde2e2;color:#f56c6c;" : "background:#f0f9eb;border:1px solid #e1f3d8;color:#67c23a;") + "border-radius:4px;padding:6px 10px;font-size:12px;";
      el.innerHTML = n === 0 ? "⚠ 当前未勾选任何订阅源（已取消拉取），请至少勾选 1 个订阅源才会生效拉取规则" : ("✓ 当前已勾选 " + n + " 个订阅源，点击【应用勾选源】生效");
    };
    const applyFreeProviders = () => { const all = document.querySelectorAll('input[name="freeProviderChk"]'), vals = Array.from(all).filter(c => c.checked).map(c => c.value), u = new URL(window.location.href); u.searchParams.set("provider", vals.length === 0 ? "none" : (vals.length >= all.length ? "all" : vals.join(","))); window.location.href = u.toString(); };
    const setAllFreeProviders = (chk) => { document.querySelectorAll('input[name="freeProviderChk"]').forEach(c => { c.checked = Boolean(chk); }); applyFreeProviders(); };
    const applyManualUrl = () => { const val = document.getElementById("customInput").value.trim(); if (!val) return alert("请输入有效地址"); const u = new URL(window.location.href); u.searchParams.set("source", val); window.location.href = u.toString(); };
    const applyInterval = () => { const val = document.getElementById("intervalInput").value.trim(); const u = new URL(window.location.href); if (val) u.searchParams.set("retry_interval", val); window.location.href = u.toString(); };
    const applyRenameOptions = () => { const fn = document.getElementById("firstNameInput").value.trim(), p = document.getElementById("prefixInput").value, u = new URL(window.location.href); if (fn) u.searchParams.set("first_name", fn); else u.searchParams.delete("first_name"); if (p) u.searchParams.set("prefix", p); else u.searchParams.delete("prefix"); window.location.href = u.toString(); };
    ${renderMainPreviewScript(nodes, providerSources)}
    ${renderExtraTabScript(views, normalizedTab, kvBound)}
  </script>
</body>
</html>`;
}

// ==================== 15. 内部 API 与扩展路由模块 ====================
/**
 * 内部 API 路由处理模块 (/api/cron, /api/test-bark, /api/save-bark, /api/extra-preview)
 */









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
async function handleApiRequest({ request, pathname, searchParams, env, ctx }) {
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
async function handleExtraSubRequest({ request, url, pathname, searchParams, env, ctx, workerVersion }) {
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
async function buildExtraDashboardViews({ baseUrl, authToken, searchParams, env, ctx }) {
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

// ==================== 16. Worker 主入口 ====================
/**
 * Cloudflare Worker 主入口
 * 支持 HTTP 请求路由处理与 Cron 定时事件监听 (scheduled)
 */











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
