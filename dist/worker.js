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
function formatNodeDisplayName(rawName = "", index = 0, {
  firstName = DEFAULT_FIRST_NODE_NAME,
  prefix = DEFAULT_NODE_PREFIX,
  sourceDate = ""
} = {}) {
  const trimmed = rawName.trim();

  // 首个节点或命中宣传广告特征的节点
  if (isAdvertisement(trimmed, index) || index === 0) {
    let baseName = (firstName || DEFAULT_FIRST_NODE_NAME).trim();
    // 从 sourceDate 中提取 2 位日部分 (如 20261102 -> 02)
    const match = String(sourceDate).match(/(\d{4})(\d{2})(\d{2})/);
    if (match) {
      const dayStr = match[3];
      if (!baseName.endsWith(dayStr)) {
        baseName = `${baseName}${dayStr}`;
      }
    }
    return baseName;
  }

  // 普通节点：若尚未包含该前缀，则添加前缀
  if (prefix && !trimmed.startsWith(prefix.trim())) {
    return `${prefix}${trimmed}`;
  }
  return trimmed;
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

// ==================== 7. 订阅源与状态管理模块 ====================
/**
 * 订阅源与每日更新状态管理模块
 * 支持自动日期递增、失败重试间隔退避、失败期间自动回退最新有效数据与成功后锁定停止机制
 */




const DEFAULT_RETRY_INTERVAL_MINUTES = 10;

// 内存中记录的最新状态缓存
let memoryState = {
  date: "", type: "clash", isTodayReady: false, targetUrl: "", content: "",
  lastSuccessTime: 0, lastFailedTime: 0, lastRequestTime: 0, dataVersion: 1,
  lastNotifiedSuccessDate: "", lastAlertSlots: []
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
    manualUrl: s.manualUrl || env.CUSTOM_SOURCE_URL || "",
    retryInterval: Number(s.retryInterval || env.RETRY_INTERVAL_MINUTES) || DEFAULT_RETRY_INTERVAL_MINUTES,
    barkServer: s.barkServer || env.BARK_SERVER || "",
    barkKey: s.barkKey || env.BARK_KEY || "",
    notifySuccess: s.notifySuccess !== undefined ? Boolean(s.notifySuccess) : (env.BARK_NOTIFY_SUCCESS !== "0"),
    notifyAlert: s.notifyAlert !== undefined ? Boolean(s.notifyAlert) : (env.BARK_NOTIFY_ALERT !== "0"),
    notifyDevice: s.notifyDevice !== undefined ? Boolean(s.notifyDevice) : (env.BARK_NOTIFY_DEVICE !== "0")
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
  requestedSource = "", requestedType = "", requestedInterval = null,
  forceRefresh = false, env = {}, ctx = null, triggerSource = "订阅拉取触发"
}) {
  const savedConfig = await getSavedConfig(env);
  const type = (requestedType || savedConfig.type || "clash").toLowerCase();
  const manualUrl = requestedSource || (savedConfig.mode === "manual" ? savedConfig.manualUrl : "");
  const retryMinutes = Math.max(1, Number(requestedInterval) || savedConfig.retryInterval || DEFAULT_RETRY_INTERVAL_MINUTES);
  const retryCooldownMs = retryMinutes * 60 * 1000;

  // 1. 手动模式：直接使用指定地址
  if (manualUrl) {
    const res = await fetch(manualUrl, {
      headers: { "User-Agent": "ClashforWindows/0.20.39", "Accept": "*/*" }
    });
    if (!res.ok) throw new Error(`手动源获取失败 [HTTP ${res.status}]: ${manualUrl}`);
    const content = await res.text();
    const dateMatch = manualUrl.match(/(\d{8})/);
    return buildReturnData({
      content,
      targetUrl: manualUrl,
      sourceDate: dateMatch ? dateMatch[1] : "manual",
      isToday: true,
      mode: "manual",
      type,
      retryMinutes
    }, retryCooldownMs);
  }

  // 2. 自动模式：基于北京时间 (UTC+8) 的日期自动递增
  const bjNow = getBeijingDate();
  const todayStr = formatDate(bjNow);

  // A. 今日数据已锁定：直接返回，完全停止探测
  if (!forceRefresh && memoryState.isTodayReady && memoryState.date === todayStr && memoryState.type === type && memoryState.content) {
    return buildReturnData({
      content: memoryState.content,
      targetUrl: memoryState.targetUrl,
      sourceDate: memoryState.date,
      isToday: true,
      mode: "auto",
      type,
      retryMinutes,
      statusMsg: "今日数据已锁定 (停止探测)"
    }, retryCooldownMs);
  }

  // B. 检查失败重试冷却期：若刚失败不久且已有可用回退数据，则暂不重复探测，直接回退返回最新数据
  const timeSinceLastFail = Date.now() - memoryState.lastFailedTime;
  const isCoolingDown = !forceRefresh && memoryState.lastFailedTime > 0 && timeSinceLastFail < retryCooldownMs;

  if (isCoolingDown && memoryState.content) {
    const waitSeconds = Math.ceil((retryCooldownMs - timeSinceLastFail) / 1000);
    return buildReturnData({
      content: memoryState.content,
      targetUrl: memoryState.targetUrl,
      sourceDate: memoryState.date,
      isToday: false,
      mode: "auto",
      type,
      retryMinutes,
      isCoolingDown: true,
      statusMsg: `今日源待发布，冷却重试中 (已回退，${waitSeconds} 秒后允许再次探测)`
    }, retryCooldownMs);
  }

  // C. 发起对今日新源的探测
  const candidateTypes = type === "v2ray" ? ["v2ray", "clash"] : ["clash"];
  for (const cType of candidateTypes) {
    const todayUrl = buildSourceUrl(todayStr, cType);
    const content = await fetchValidContent(todayUrl);
    if (content) {
      // 成功拿到今日新数据 -> 锁定状态，清空失败标记，停止后续探测
      memoryState = {
        date: todayStr,
        type,
        isTodayReady: true,
        targetUrl: todayUrl,
        content,
        lastSuccessTime: Date.now(),
        lastFailedTime: 0,
        lastRequestTime: Date.now(),
        dataVersion: memoryState.dataVersion || 1,
        lastNotifiedSuccessDate: memoryState.lastNotifiedSuccessDate,
        lastAlertSlots: memoryState.lastAlertSlots
      };
      bumpCacheVersion();
      if (memoryState.lastNotifiedSuccessDate !== todayStr) {
        memoryState.lastNotifiedSuccessDate = todayStr;
        const already = await isAlreadyNotified(`success-${todayStr}`, 86400);
        if (!already) {
          const p = sendSuccessPush({ todayStr, sourceType: cType, triggerSource, env, savedConfig });
          if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p); else await p;
        }
      }
      return buildReturnData({
        content,
        targetUrl: todayUrl,
        sourceDate: todayStr,
        isToday: true,
        mode: "auto",
        type,
        retryMinutes,
        statusMsg: "今日数据已成功获取并锁定"
      }, retryCooldownMs);
    }
  }

  // D. 探测今日失败 -> 记录失败时间戳，启动间隔退避
  memoryState.lastFailedTime = Date.now();

  // 若已有历史有效数据，立即自动回退返回
  if (memoryState.content && memoryState.type === type) {
    return buildReturnData({
      content: memoryState.content,
      targetUrl: memoryState.targetUrl,
      sourceDate: memoryState.date,
      isToday: false,
      mode: "auto",
      type,
      retryMinutes,
      statusMsg: `今日数据尚未上传，已自动回退使用 ${memoryState.date} 数据`
    }, retryCooldownMs);
  }

  // E. 内存无数据时，向前回退探测前 1~7 天有效数据兜底
  for (let offset = 1; offset <= 7; offset++) {
    const pastDateStr = formatDate(new Date(bjNow.getTime() - offset * 86400000));
    for (const cType of candidateTypes) {
      const pastUrl = buildSourceUrl(pastDateStr, cType);
      const content = await fetchValidContent(pastUrl);
      if (content) {
        memoryState = {
          date: pastDateStr, type, isTodayReady: false, targetUrl: pastUrl, content,
          lastSuccessTime: Date.now(), lastFailedTime: Date.now(), lastRequestTime: Date.now(),
          dataVersion: memoryState.dataVersion || 1, lastNotifiedSuccessDate: memoryState.lastNotifiedSuccessDate, lastAlertSlots: memoryState.lastAlertSlots
        };
        return buildReturnData({
          content, targetUrl: pastUrl, sourceDate: pastDateStr, isToday: false, mode: "auto", type, retryMinutes,
          statusMsg: `已自动回退使用 ${pastDateStr} 最新有效数据`
        }, retryCooldownMs);
      }
    }
  }

  throw new Error(`无法获取可用节点数据，探测今日 [${todayStr}] 及前 7 日源均无有效响应。`);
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

// ==================== 8. 独立定时订阅管理模块 ====================
/**
 * 独立定时订阅源管理模块 (Mihomo / Clash Meta & 小火箭)
 * 支持动态日期模板、7天自动回退、UA 自适应降级、每日定时锁定 (默认 21:30) 与免 KV Edge Cache 持久化
 */






const DEFAULT_EXTRA_TIME = "21:30";
const DEFAULT_EXTRA_NAME = "HOS WARP";
const DEFAULT_EXTRA_RETRY_MINUTES = 30;
const EXTRA_UA_MAP = {
  mihomo: "clash-verge/v2.2.3 mihomo/1.19.2",
  shadowrocket: "Shadowrocket/2100 CFNetwork/1408.0.4 Darwin/22.5.0",
  clashmeta: "ClashMetaForAndroid/2.11.5"
};

let extraState = {
  urlKey: "", date: "", lockedDate: "", rawContent: "", isYaml: false, uaUsed: "", targetUrl: "",
  userinfoRaw: "", lastSuccessTime: 0, lastFailedTime: 0, lastRequestTime: 0, dataVersion: 1
};

const getExtraCacheVersion = () => extraState.dataVersion || 1;
const bumpExtraCacheVersion = () => (extraState.dataVersion = Date.now());

function buildExtraUrlKey(url = "", uaMode = "auto", dateMode = "auto") {
  const raw = `${url}|${uaMode}|${dateMode}`;
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) { h ^= raw.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16);
}

/** 读取独立订阅配置（环境变量 / KV） */
function getExtraConfig(env = {}, savedConfig = {}) {
  const rawUa = String(savedConfig.extraUa || env.EXTRA_SUB_UA || "auto").toLowerCase();
  const uaMode = ["mihomo", "shadowrocket", "clashmeta", "auto"].includes(rawUa) ? rawUa : "auto";
  const dateMode = String(savedConfig.extraDateMode || env.EXTRA_SUB_MODE || "auto").toLowerCase() === "fixed" ? "fixed" : "auto";
  const rawTime = String(savedConfig.extraTime || env.EXTRA_SUB_TIME || DEFAULT_EXTRA_TIME).trim().toLowerCase();
  let scheduleEnabled = true;
  if (savedConfig.extraScheduleEnabled !== undefined) scheduleEnabled = Boolean(savedConfig.extraScheduleEnabled);
  else if (env.EXTRA_SCHEDULE_ENABLED === "0" || String(env.EXTRA_SCHEDULE_ENABLED).toLowerCase() === "false") scheduleEnabled = false;
  else if (rawTime === "off" || rawTime === "manual" || rawTime === "none") scheduleEnabled = false;
  return {
    url: String(savedConfig.extraUrl || env.EXTRA_SUB_URL || "").trim(),
    name: String(savedConfig.extraName || env.EXTRA_SUB_NAME || DEFAULT_EXTRA_NAME).trim() || DEFAULT_EXTRA_NAME,
    uaMode, dateMode, scheduleEnabled,
    scheduleTime: parseTimeHm(rawTime).normalized,
    firstName: savedConfig.extraFirstName !== undefined ? String(savedConfig.extraFirstName) : String(env.EXTRA_FIRST_NODE_NAME || ""),
    prefix: savedConfig.extraPrefix !== undefined ? String(savedConfig.extraPrefix) : String(env.EXTRA_NODE_PREFIX || ""),
    retryMinutes: Math.max(5, Number(savedConfig.extraRetryInterval || env.EXTRA_RETRY_INTERVAL_MINUTES) || DEFAULT_EXTRA_RETRY_MINUTES)
  };
}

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
  const replaced = pathPart
    .replace(/(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])/g, `${YYYY}-${MM}-${DD}`)
    .replace(/(20\d{2})_(0[1-9]|1[0-2])_(0[1-9]|[12]\d|3[01])/g, `${YYYY}_${MM}_${DD}`)
    .replace(/(20\d{2})\/(0[1-9]|1[0-2])\/(0[1-9]|[12]\d|3[01])/g, `${YYYY}/${MM}/${DD}`)
    .replace(/(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])/g, `${YYYY}${MM}${DD}`)
    .replace(/\/(20\d{2})\/(0[1-9]|1[0-2])\//g, `/${YYYY}/${MM}/`)
    .replace(/\/(20\d{2})\/([1-9]|1[0-2])\//g, `/${YYYY}/${M}/`);
  return replaced + queryPart;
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
      const cleanText = text.replace(/^\uFEFF/, "");
      const isYaml = /^\s*proxies\s*:/m.test(cleanText);
      const parsed = parseSubscription(cleanText);
      if (parsed.length > 0 || isYaml) {
        return { ok: true, content: cleanText, isYaml, uaUsed: ua, nodeCount: parsed.length, userinfoRaw: res.headers.get("subscription-userinfo") || "" };
      }
      const ct = res.headers.get("content-type") || "unknown";
      const snippet = text.replace(/\s+/g, " ").trim().slice(0, 60);
      logs.push(`${ua}: HTTP ${res.status} 未识别为节点(${ct}, 片段:${snippet})`);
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

function buildExtraResponse(base, cfg, stateRef) {
  const nowMs = Date.now();
  const timing = computeDailyTargetMeta({ targetTimeStr: cfg.scheduleTime, isTodayLocked: Boolean(base.isTodayLocked), lastFailedTime: stateRef.lastFailedTime || 0, retryCooldownMs: cfg.retryMinutes * 60 * 1000, nowMs });
  return {
    ...base, name: cfg.name, urlTemplate: cfg.url, uaMode: cfg.uaMode, dateMode: cfg.dateMode,
    scheduleEnabled: cfg.scheduleEnabled, scheduleTime: timing.targetTimeStr, retryMinutes: cfg.retryMinutes,
    firstName: cfg.firstName, prefix: cfg.prefix, nodes: base.rawContent ? parseSubscription(base.rawContent) : [],
    userinfo: parseSubscriptionUserinfo(base.userinfoRaw || ""),
    lastRequestTime: stateRef.lastRequestTime || nowMs, lastRequestTimeStr: formatBeijingDateTime(stateRef.lastRequestTime || nowMs),
    nextRequestTime: cfg.scheduleEnabled ? timing.nextRequestTime : 0,
    nextRequestTimeStr: cfg.scheduleEnabled ? timing.nextRequestTimeStr : "已取消定时 (仅手动拉取)",
    countdownSeconds: cfg.scheduleEnabled ? timing.countdownSeconds : 0
  };
}

function parseScheduleFlag(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  if (val === false || val === "0" || String(val).toLowerCase() === "false") return false;
  if (val === true || val === "1" || String(val).toLowerCase() === "true") return true;
  return fallback;
}

/** 解析独立订阅源状态机（免 KV 持久化、每日定时锁定 / 手动模式与 7 天日期回退） */
async function resolveExtraSubscription({
  requestedUrl = "", requestedName = "", requestedUa = "", requestedMode = "",
  requestedTime = "", requestedSchedule = null, requestedFirstName = null, requestedPrefix = null,
  forceRefresh = false, isCron = false, triggerSource = "访问触发", env = {}, ctx = null
} = {}) {
  const savedConfig = await getSavedConfig(env);
  const envCfg = getExtraConfig(env, savedConfig);
  const cfg = {
    ...envCfg,
    url: String(requestedUrl || envCfg.url || "").trim(),
    name: String(requestedName || envCfg.name || DEFAULT_EXTRA_NAME).trim() || DEFAULT_EXTRA_NAME,
    uaMode: ["mihomo", "shadowrocket", "clashmeta", "auto"].includes(String(requestedUa).toLowerCase()) ? String(requestedUa).toLowerCase() : envCfg.uaMode,
    dateMode: requestedMode === "fixed" ? "fixed" : (requestedMode === "auto" ? "auto" : envCfg.dateMode),
    scheduleEnabled: parseScheduleFlag(requestedSchedule, envCfg.scheduleEnabled),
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
    const manualWithCache = !cfg.scheduleEnabled && Boolean(cachedState.rawContent);
    const beforeScheduleWithCache = nowMin < targetMin && Boolean(cachedState.rawContent);
    if (manualWithCache || lockedToday || beforeScheduleWithCache) {
      return buildExtraResponse({
        configured: true, rawContent: cachedState.rawContent, isYaml: cachedState.isYaml,
        uaUsed: cachedState.uaUsed, targetUrl: cachedState.targetUrl, sourceDate: cachedState.date,
        isToday: cachedState.date === todayStr, isTodayLocked: lockedToday, userinfoRaw: cachedState.userinfoRaw,
        statusMsg: manualWithCache ? "手动拉取模式 · 当前展示最近一次拉取结果" : (lockedToday ? `今日数据已锁定 (每日 ${cfg.scheduleTime} 自动更新)` : `缓存生效中，将在今日 ${cfg.scheduleTime} 定时拉取`)
      }, cfg, cachedState);
    }
  }

  // 2. 判定是否为带日期变化的动态订阅 URL
  const urlToday = applyDateTemplate(cfg.url, bjNow, cfg.dateMode);
  const urlYest = applyDateTemplate(cfg.url, new Date(bjNow.getTime() - 86400000), cfg.dateMode);
  const isDated = urlToday !== urlYest;
  const maxOffset = isDated ? 7 : 0;
  let lastDiag = "";

  for (let offset = 0; offset <= maxOffset; offset++) {
    const probeDate = new Date(bjNow.getTime() - offset * 86400000);
    const probeDateStr = formatDate(probeDate);
    const probeUrl = applyDateTemplate(cfg.url, probeDate, cfg.dateMode);
    const fetched = await fetchExtraContent(probeUrl, cfg.uaMode);
    if (fetched && fetched.ok) {
      const nowMs = Date.now(), isToday = offset === 0;
      const shouldLock = cfg.scheduleEnabled && isToday && (isCron || forceRefresh || nowMin >= targetMin);
      const nextState = {
        urlKey, date: isDated ? probeDateStr : todayStr,
        lockedDate: shouldLock ? todayStr : (extraState.urlKey === urlKey ? extraState.lockedDate : ""),
        rawContent: fetched.content, isYaml: fetched.isYaml, uaUsed: fetched.uaUsed,
        targetUrl: probeUrl, userinfoRaw: fetched.userinfoRaw,
        lastSuccessTime: nowMs, lastFailedTime: 0, lastRequestTime: nowMs, dataVersion: extraState.dataVersion || 1
      };
      extraState = nextState;
      bumpExtraCacheVersion();
      const persistTask = writeExtraEdgeCache(urlKey, nextState, 604800);
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(persistTask); else await persistTask;

      if (shouldLock && !(await isAlreadyNotified(`extra-success-${urlKey}-${todayStr}`, 86400))) {
        const uiInfo = parseSubscriptionUserinfo(fetched.userinfoRaw);
        const pushTask = sendExtraSuccessPush({
          subName: cfg.name, todayStr: isDated ? probeDateStr : todayStr, nodeCount: fetched.nodeCount,
          formatLabel: fetched.isYaml ? "Mihomo YAML" : "通用节点", userinfoText: uiInfo ? uiInfo.summaryText : "",
          triggerSource, env, savedConfig
        });
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(pushTask); else await pushTask;
      }

      return buildExtraResponse({
        configured: true, rawContent: fetched.content, isYaml: fetched.isYaml,
        uaUsed: fetched.uaUsed, targetUrl: probeUrl, sourceDate: nextState.date,
        isToday, isTodayLocked: nextState.lockedDate === todayStr, userinfoRaw: fetched.userinfoRaw,
        statusMsg: !cfg.scheduleEnabled ? "手动拉取成功 (已关闭定时)" : (isToday ? (shouldLock ? "今日独立订阅已获取并锁定" : "今日独立订阅拉取成功") : `今日源暂不可用，已自动回退至 ${probeDateStr} 有效数据`)
      }, cfg, nextState);
    }
    if (fetched && fetched.diagnostics && !lastDiag) lastDiag = fetched.diagnostics;
  }

  // 3. 全部探测失败：回退内存或 Edge Cache 历史缓存，否则友好返回含诊断的错误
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
  const diagSuffix = lastDiag ? ` | 诊断: ${lastDiag}` : "";
  return buildExtraResponse({
    configured: true, rawContent: "", isYaml: false, uaUsed: "", targetUrl: urlToday,
    sourceDate: "", isToday: false, isTodayLocked: false, userinfoRaw: "",
    error: `未能从 ${urlToday}${isDated ? " 及前 7 日地址" : ""} 获取有效 Mihomo/小火箭节点数据${diagSuffix}`,
    statusMsg: "拉取失败，请检查下方诊断信息、订阅地址与 UA 模式"
  }, cfg, { lastFailedTime: failNow, lastRequestTime: failNow });
}

/** 独立订阅每日定时任务 (支持取消定时切换为纯手动模式) */
async function handleExtraScheduledTask(env = {}, ctx = null) {
  const savedConfig = await getSavedConfig(env);
  const cfg = getExtraConfig(env, savedConfig);
  if (!cfg.url) return { success: true, configured: false, message: "未配置独立订阅源 (EXTRA_SUB_URL)" };
  if (!cfg.scheduleEnabled) return { success: true, configured: true, skipped: true, manualOnly: true, message: "已取消定时拉取 (仅手动模式)" };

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

// ==================== 9. 账号密码鉴权模块 ====================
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

// ==================== 10. 独立订阅 UI 渲染模块 ====================
/**
 * 独立定时订阅 Tab 控制台 UI 渲染与前端交互脚本模块
 * 遵循 Element Plus 简洁、克制的企业后台风格
 */



function escapeHtmlAttr(str = "") {
  return String(str).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 提取单条节点 URI 的可读显示名称
 */
function extractNodeDisplayName(uri = "") {
  if (!uri || typeof uri !== "string") return "";
  if (uri.startsWith("vmess://")) {
    try {
      const raw = uri.slice(8).split(/[?#]/)[0].trim();
      const obj = JSON.parse(fromBase64(raw));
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

/**
 * 渲染独立定时订阅 Tab HTML 内容
 */
function renderExtraTabHtml(extraView = {}) {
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
  const configured = Boolean(extraView.configured);
  const isToday = Boolean(extraView.isToday);
  const isTodayLocked = Boolean(extraView.isTodayLocked);
  const sourceDate = extraView.sourceDate || "-";
  const uaUsed = extraView.uaUsed || "-";
  const statusMsg = extraView.statusMsg || (configured ? "就绪" : "尚未配置独立订阅地址");
  const errorMsg = extraView.error || "";
  const userinfoText = extraView.userinfo?.summaryText || "上游未返回流量/到期信息";
  const lastReqTime = extraView.lastRequestTimeStr || "-";
  const nextReqTime = extraView.nextRequestTimeStr || "-";
  const countdownSec = Number(extraView.countdownSeconds) || 0;
  const clashUrl = extraView.clashUrl || "";
  const b64Url = extraView.b64Url || "";
  const subUrl = extraView.subUrl || "";
  const protoSummary = buildProtoSummary(nodes);

  const nodeRowsHtml = nodes.length > 0 ? nodes.map(n => {
    const proto = (n.split("://")[0] || "node").toLowerCase();
    const displayName = extractNodeDisplayName(n);
    const cls = getProtoTagClass(proto);
    return `<div class="node-item" data-search="${escapeHtmlAttr((displayName + " " + proto).toLowerCase())}"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:3px;"><div style="font-family:sans-serif;font-weight:600;color:var(--el-text-primary);"><span class="tag ${cls}">${escapeHtmlAttr(proto.toUpperCase())}</span>${escapeHtmlAttr(displayName)}</div><button class="btn btn-default" style="padding:2px 8px;font-size:11px;flex:none;" onclick="copyText(this.dataset.uri)" data-uri="${escapeHtmlAttr(n)}">复制</button></div><div style="color:var(--el-text-secondary);font-size:11px;">${escapeHtmlAttr(n)}</div></div>`;
  }).join("") : `<div style="padding:24px;text-align:center;color:var(--el-text-secondary);font-size:13px;">${configured ? "暂未解析到节点，请检查源地址或点击上方【测试拉取并预览明细】" : "请先在上方填写订阅地址，点击【测试拉取并预览明细】即可实时查看节点明细"}</div>`;

  return `
    <div class="card">
      <div class="card-title">独立订阅运行状态与流量概览</div>
      ${errorMsg ? `<div id="extraErrorBox" style="background:#fef0f0;border:1px solid #fde2e2;color:#f56c6c;padding:8px 12px;border-radius:4px;font-size:12px;margin-bottom:12px;">拉取提示：${escapeHtmlAttr(errorMsg)}</div>` : `<div id="extraErrorBox" style="display:none;background:#fef0f0;border:1px solid #fde2e2;color:#f56c6c;padding:8px 12px;border-radius:4px;font-size:12px;margin-bottom:12px;"></div>`}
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
      <div class="card-title">新订阅源拉取配置 (Mihomo / Clash Meta & 小火箭)</div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin-bottom:12px;">
        <div><div class="meta-label">订阅名称 (用于通知与区分)：</div><input type="text" class="input-control" id="extraNameInput" value="${escapeHtmlAttr(name)}" style="width:100%;"></div>
        <div><div class="meta-label">每日定时拉取时间 (北京时间)：</div><input type="time" class="input-control" id="extraTimeInput" value="${escapeHtmlAttr(scheduleTime)}" style="width:100%;${scheduleEnabled ? "" : "opacity:0.55;"}" ${scheduleEnabled ? "" : "disabled"}></div>
      </div>
      <div style="margin-bottom:10px;font-size:13px;">
        <span style="font-weight:600;margin-right:10px;">拉取调度：</span>
        <label class="radio-label"><input type="radio" name="extraSchedule" value="1" ${scheduleEnabled ? "checked" : ""} onchange="toggleExtraSchedule()"> 开启每日定时拉取</label>
        <label class="radio-label"><input type="radio" name="extraSchedule" value="0" ${!scheduleEnabled ? "checked" : ""} onchange="toggleExtraSchedule()"> 取消定时 (仅手动拉取)</label>
      </div>
      <div style="margin-bottom:12px;">
        <div class="meta-label">订阅链接地址 (支持直接粘贴 https://.../sub?token=... 或含日期模板 {YYYYMMDD})：</div>
        <input type="text" class="input-control" id="extraUrlInput" value="${escapeHtmlAttr(urlTemplate)}" placeholder="留空则使用 CF 环境变量 EXTRA_SUB_URL" style="width:100%;">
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
        <strong>免 KV & 复用 Bark：</strong>后台配置 <code>EXTRA_SUB_URL</code>；设置 <code>EXTRA_SCHEDULE_ENABLED=0</code> 可取消后台定时拉取（纯手动模式）。通知自动复用现有 Bark 配置！
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn btn-primary" onclick="testExtraSub()">立即手动拉取并预览</button>
        <button class="btn btn-default" onclick="saveExtraLocalConfig()">保存本地配置</button>
        <button class="btn btn-default" onclick="applyExtraToUrl()">应用参数到当前网址</button>
      </div>
    </div>

    <div class="card">
      <div class="card-title">独立订阅专属客户端链接</div>
      <div style="margin-bottom:10px;"><div class="meta-label">1. Mihomo / Clash Meta / 小火箭 原样 YAML 订阅 (完整保留 WireGuard/AmneziaWG & MASQUE 参数)：</div><div class="input-group"><input type="text" class="input-control" readonly id="extraClashUrlInput" value="${escapeHtmlAttr(clashUrl)}"><button class="btn btn-primary" onclick="copyText(document.getElementById('extraClashUrlInput').value)">复制 Mihomo</button></div></div>
      <div style="margin-bottom:10px;"><div class="meta-label">2. 小火箭 Shadowrocket Base64 订阅：</div><div class="input-group"><input type="text" class="input-control" readonly id="extraB64UrlInput" value="${escapeHtmlAttr(b64Url)}"><button class="btn btn-default" onclick="copyText(document.getElementById('extraB64UrlInput').value)">复制 Base64</button></div></div>
      <div style="margin-bottom:10px;"><div class="meta-label">3. 通用明文节点订阅：</div><div class="input-group"><input type="text" class="input-control" readonly id="extraPlainUrlInput" value="${escapeHtmlAttr(subUrl)}"><button class="btn btn-default" onclick="copyText(document.getElementById('extraPlainUrlInput').value)">复制明文</button></div></div>
      <button class="btn btn-default" onclick="copyExtraNodes()">一键复制全部 ${nodes.length} 个独立订阅节点</button>
    </div>

    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <span>独立节点明细预览 (<span id="extraListCount">${nodes.length}</span>)</span>
        <span id="extraProtoSummary" style="font-size:12px;font-weight:400;color:var(--el-text-secondary);">${escapeHtmlAttr(protoSummary)}</span>
      </div>
      <div style="margin-bottom:10px;"><input type="text" class="input-control" id="extraNodeFilter" placeholder="输入关键词或协议筛选节点（如 台湾 / vless / hy2）" oninput="filterExtraNodes()" style="width:100%;"></div>
      <div class="node-list" id="extraNodeList">${nodeRowsHtml}</div>
    </div>
  `;
}

/**
 * 渲染独立订阅 Tab 的前端交互 JS（嵌入控制台 <script> 标签）
 */
function renderExtraTabScript() {
  return `
    let extraNodesCache = [];
    let extraLeftSec = Number(document.getElementById("extraCountdownBox")?.dataset?.sec || 0);
    let extraSchedOn = document.getElementById("extraCountdownBox")?.dataset?.enabled !== "0";
    function toggleExtraSchedule() {
      extraSchedOn = document.querySelector('input[name="extraSchedule"]:checked')?.value !== "0";
      const tEl = document.getElementById("extraTimeInput");
      if (tEl) { tEl.disabled = !extraSchedOn; tEl.style.opacity = extraSchedOn ? "1" : "0.55"; }
      const lEl = document.getElementById("extraNextLabel");
      if (lEl) lEl.innerText = extraSchedOn ? "下次定时 (" + (tEl?.value || "21:30") + ")" : "下次定时 (已关闭)";
      updateExtraCountdown();
    }
    function switchTab(tab) {
      const isExtra = tab === "extra";
      document.getElementById("tabPanelMain").style.display = isExtra ? "none" : "block";
      document.getElementById("tabPanelExtra").style.display = isExtra ? "block" : "none";
      document.getElementById("tabBtnMain").className = isExtra ? "tab-btn" : "tab-btn active";
      document.getElementById("tabBtnExtra").className = isExtra ? "tab-btn active" : "tab-btn";
      const u = new URL(window.location.href);
      if (isExtra) u.searchParams.set("tab", "extra"); else u.searchParams.delete("tab");
      window.history.replaceState({}, "", u.toString());
    }
    function updateExtraCountdown() {
      const el = document.getElementById("extraCountdownBox");
      if (!el) return;
      if (!extraSchedOn) { el.innerText = "仅手动拉取"; return; }
      if (extraLeftSec <= 0) { el.innerText = "待定时触发"; return; }
      const h = Math.floor(extraLeftSec / 3600), m = Math.floor((extraLeftSec % 3600) / 60), s = extraLeftSec % 60;
      el.innerText = (h > 0 ? h + "小时" : "") + String(m).padStart(2, "0") + "分" + String(s).padStart(2, "0") + "秒";
      extraLeftSec--;
    }
    updateExtraCountdown(); setInterval(updateExtraCountdown, 1000);
    const escHtml = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const getExtraForm = () => ({
      name: document.getElementById("extraNameInput").value.trim(),
      url: document.getElementById("extraUrlInput").value.trim(),
      scheduleEnabled: document.querySelector('input[name="extraSchedule"]:checked')?.value !== "0",
      scheduleTime: document.getElementById("extraTimeInput").value.trim() || "21:30",
      dateMode: document.querySelector('input[name="extraDateMode"]:checked')?.value || "auto",
      uaMode: document.querySelector('input[name="extraUaMode"]:checked')?.value || "auto",
      firstName: document.getElementById("extraFirstNameInput").value.trim(),
      prefix: document.getElementById("extraPrefixInput").value
    });
    function protoCls(p) {
      return ({ vmess: "tag-vmess", ss: "tag-ss", ssr: "tag-ss", wg: "tag-ss", wireguard: "tag-ss", amneziawg: "tag-ss", awg: "tag-ss", warp: "tag-ss", anytls: "tag-anytls", vless: "tag-vless", masque: "tag-vless", masq: "tag-vless", hysteria2: "tag-hy2", hy2: "tag-hy2", trojan: "tag-trojan", tuic: "tag-tuic" })[p] || "tag-other";
    }
    function renderExtraNodesDom(details, nodes) {
      extraNodesCache = nodes || [];
      document.getElementById("extraNodeCountVal").innerText = extraNodesCache.length + " 个";
      document.getElementById("extraListCount").innerText = String(extraNodesCache.length);
      const cnt = {};
      (details || []).forEach(it => { const k = (it.proto || "other").toUpperCase(); cnt[k] = (cnt[k] || 0) + 1; });
      document.getElementById("extraProtoSummary").innerText = Object.entries(cnt).map(([k, v]) => k + ": " + v).join(" · ") || "暂无节点";
      const box = document.getElementById("extraNodeList");
      if (!details || !details.length) { box.innerHTML = '<div style="padding:24px;text-align:center;color:var(--el-text-secondary);font-size:13px;">未解析到节点，请检查订阅链接</div>'; return; }
      box.innerHTML = details.map(it => {
        const p = (it.proto || "node").toLowerCase();
        return '<div class="node-item" data-search="' + escHtml(((it.name || "") + " " + p).toLowerCase()) + '"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:3px;"><div style="font-family:sans-serif;font-weight:600;color:var(--el-text-primary);"><span class="tag ' + protoCls(p) + '">' + escHtml(p.toUpperCase()) + '</span>' + escHtml(it.name) + '</div><button class="btn btn-default" style="padding:2px 8px;font-size:11px;flex:none;" onclick="copyText(this.dataset.uri)" data-uri="' + escHtml(it.uri) + '">复制</button></div><div style="color:var(--el-text-secondary);font-size:11px;">' + escHtml(it.uri) + '</div></div>';
      }).join("");
      filterExtraNodes();
    }
    function refreshExtraClientUrls(f) {
      const origin = window.location.origin, cur = new URL(window.location.href), q = new URLSearchParams();
      if (cur.searchParams.get("token")) q.set("token", cur.searchParams.get("token"));
      if (f.url) q.set("extra_url", f.url); if (f.name) q.set("extra_name", f.name);
      if (f.uaMode) q.set("extra_ua", f.uaMode); if (f.dateMode) q.set("extra_mode", f.dateMode);
      if (f.scheduleTime) q.set("extra_time", f.scheduleTime); q.set("extra_schedule", f.scheduleEnabled ? "1" : "0");
      if (f.firstName) q.set("first_name", f.firstName); if (f.prefix) q.set("prefix", f.prefix);
      const qs = q.toString() ? "?" + q.toString() : "", qB = new URLSearchParams(q); qB.set("b64", "1");
      document.getElementById("extraClashUrlInput").value = origin + "/extra/clash" + qs;
      document.getElementById("extraB64UrlInput").value = origin + "/extra/sub?" + qB.toString();
      document.getElementById("extraPlainUrlInput").value = origin + "/extra/sub" + qs;
    }
    async function testExtraSub() {
      const f = getExtraForm();
      showToast(f.url ? "正在手动拉取并解析节点..." : "正在使用 CF 环境变量拉取节点...");
      try {
        const u = new URL("/api/extra-preview", window.location.href);
        new URL(window.location.href).searchParams.forEach((v, k) => u.searchParams.set(k, v));
        const res = await fetch(u.toString(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...f, forceRefresh: true }) });
        const d = await res.json();
        const errEl = document.getElementById("extraErrorBox");
        if (d.error) { errEl.style.display = "block"; errEl.innerText = "拉取提示：" + d.error; } else { errEl.style.display = "none"; }
        document.getElementById("extraDateVal").innerText = (d.sourceDate || "-") + (d.isTodayLocked ? " (今日已锁定)" : (!d.scheduleEnabled ? " (手动模式)" : (d.isToday ? " (今日已获取)" : " (回退中)")));
        document.getElementById("extraUaVal").innerText = d.uaUsed || "-";
        document.getElementById("extraStatusMsgVal").innerText = d.statusMsg || "-";
        document.getElementById("extraTargetUrlVal").innerText = d.targetUrl || "-";
        document.getElementById("extraUserinfoVal").innerText = d.userinfo?.summaryText || "上游未返回流量/到期信息";
        extraSchedOn = d.scheduleEnabled !== false;
        if (d.timing) { document.getElementById("extraLastReqVal").innerText = d.timing.lastRequestTimeStr || "-"; document.getElementById("extraNextReqVal").innerText = d.timing.nextRequestTimeStr || "-"; extraLeftSec = Number(d.timing.countdownSeconds || 0); updateExtraCountdown(); }
        renderExtraNodesDom(d.nodeDetails || [], d.nodes || []);
        refreshExtraClientUrls(f);
        if (d.success) showToast("✓ 拉取成功，共解析 " + (d.nodes?.length || 0) + " 个节点");
      } catch (e) { alert("测试请求异常: " + e.message); }
    }
    function saveExtraLocalConfig() {
      const f = getExtraForm();
      try { localStorage.setItem("pf_extra", JSON.stringify(f)); showToast("✓ 已保存至本地浏览器 (后台变量请在 CF 设置)"); } catch (e) { alert("保存失败: " + e.message); }
    }
    function applyExtraToUrl() {
      const f = getExtraForm(), u = new URL(window.location.href);
      u.searchParams.set("tab", "extra");
      const setOrDel = (k, v) => v ? u.searchParams.set(k, v) : u.searchParams.delete(k);
      setOrDel("extra_url", f.url); setOrDel("extra_name", f.name); setOrDel("extra_time", f.scheduleTime);
      setOrDel("extra_schedule", f.scheduleEnabled ? "1" : "0"); setOrDel("extra_mode", f.dateMode);
      setOrDel("extra_ua", f.uaMode); setOrDel("extra_first_name", f.firstName); setOrDel("extra_prefix", f.prefix);
      window.location.href = u.toString();
    }
    function filterExtraNodes() {
      const kw = (document.getElementById("extraNodeFilter")?.value || "").trim().toLowerCase();
      document.querySelectorAll("#extraNodeList .node-item").forEach(el => { el.style.display = (!kw || (el.dataset.search || "").includes(kw)) ? "block" : "none"; });
    }
    function copyExtraNodes() {
      if (extraNodesCache.length) return copyText(extraNodesCache.join("\\n"));
      const arr = Array.from(document.querySelectorAll("#extraNodeList button[data-uri]")).map(b => b.dataset.uri);
      if (!arr.length) return alert("当前无节点可复制");
      copyText(arr.join("\\n"));
    }
    try {
      const ex = JSON.parse(localStorage.getItem("pf_extra") || "{}");
      if (ex.url && !document.getElementById("extraUrlInput").value) document.getElementById("extraUrlInput").value = ex.url;
      if (ex.name && document.getElementById("extraNameInput").value === "HOS WARP") document.getElementById("extraNameInput").value = ex.name;
      if (ex.scheduleTime && document.getElementById("extraTimeInput").value === "21:30") document.getElementById("extraTimeInput").value = ex.scheduleTime;
      if (ex.scheduleEnabled !== undefined) {
        const rd = document.querySelector('input[name="extraSchedule"][value="' + (ex.scheduleEnabled ? "1" : "0") + '"]');
        if (rd) { rd.checked = true; toggleExtraSchedule(); }
      }
      if (ex.firstName && !document.getElementById("extraFirstNameInput").value) document.getElementById("extraFirstNameInput").value = ex.firstName;
      if (ex.prefix && !document.getElementById("extraPrefixInput").value) document.getElementById("extraPrefixInput").value = ex.prefix;
    } catch (e) {}
  `;
}

// ==================== 11. UI 渲染模块 ====================
/**
 * Web 控制台页面渲染模块
 * 遵循 Element Plus 企业级风格，简洁、专业、克制
 * 支持自动日期模式 / 手动编辑地址模式切换，支持 V2Ray / Clash 源切换与节点重命名规则自定义
 */



function renderDashboardHtml({
  subUrl, b64SubUrl, nodes, targetUrl, sourceDate, isToday, mode, type,
  authInfo = {}, renameOptions = {}, retryMinutes = 10, statusMsg = "",
  timing = {}, barkConfig = {}, extraView = {}, activeTab = "main"
}) {
  const isExtraActive = activeTab === "extra";
  const extraCount = Array.isArray(extraView.nodes) ? extraView.nodes.length : 0;
  const extraBadge = extraView.configured ? `${extraCount}` : "待配置";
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
    .tab-bar { display: flex; gap: 8px; margin-bottom: 16px; border-bottom: 1px solid var(--el-border-color); }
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
      <button id="tabBtnMain" class="tab-btn${isExtraActive ? "" : " active"}" onclick="switchTab('main')">每日免费源 (主订阅)</button>
      <button id="tabBtnExtra" class="tab-btn${isExtraActive ? " active" : ""}" onclick="switchTab('extra')">独立定时订阅 (Mihomo / 小火箭)<span class="tab-badge">${extraBadge}</span></button>
    </div>
    <div id="tabPanelMain" style="${isExtraActive ? "display:none;" : ""}">

    <!-- 1. 运行状态卡片 -->
    <div class="card">
      <div class="card-title">当前同步状态</div>
      <div class="meta-grid">
        <div class="meta-item"><div class="meta-label">已解析可用节点</div><div class="meta-value" style="color: var(--el-color-success);">${nodeCount} 个</div></div>
        <div class="meta-item"><div class="meta-label">数据来源日期</div><div class="meta-value">${sourceDate} (${isAutoMode ? (isToday ? "今日已锁定" : "自动回退中") : "手动"})</div></div>
        <div class="meta-item"><div class="meta-label">探测与回退状态</div><div class="meta-value" style="font-size: 13px; color: ${isToday ? 'var(--el-color-success)' : 'var(--el-color-warning)'};">${statusMsg || (isToday ? "已成功锁定今日数据" : "自动回退使用最新有效数据")}</div></div>
        <div class="meta-item"><div class="meta-label">安全鉴权状态</div><div class="meta-value" style="color: ${isProtected ? 'var(--el-color-success)' : 'var(--el-color-info)'};">${isProtected ? "已开启密码保护" : "公开访问"}</div></div>
        <div class="meta-item"><div class="meta-label">本次请求 (北京时间)</div><div class="meta-value" style="font-size: 13px;">${lastReqTime}</div></div>
        <div class="meta-item"><div class="meta-label">下一次请求 (北京时间)</div><div class="meta-value" style="font-size: 13px; color: var(--el-color-primary);">${nextReqTime} ${isToday ? "(明日0点)" : "(重试探测)"}</div></div>
        <div class="meta-item"><div class="meta-label">距离下一次请求倒计时</div><div class="meta-value" id="countdownBox" style="font-size: 14px; font-weight: 700; color: var(--el-color-primary); font-family: monospace;">计算中...</div></div>
      </div>
      <div class="meta-label">当前生效的上游源地址：</div>
      <div style="font-size: 13px; color: var(--el-text-regular); font-family: monospace; word-break: break-all; margin-top: 4px;">${targetUrl}</div>
    </div>

    <!-- 2. 数据源模式设置与手动编辑卡片 -->
    <div class="card">
      <div class="card-title">数据源模式与探测间隔设置</div>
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
    <div class="card">
      <div class="card-title">节点明细预览 (${nodeCount})</div>
      <div class="node-list">
        ${nodes.map(n => {
          const proto = (n.split("://")[0] || "node").toLowerCase();
          const cls = proto === "vmess" ? "tag-vmess" : (proto === "ss" ? "tag-ss" : (proto === "anytls" ? "tag-anytls" : "tag-other"));
          return `<div class="node-item"><span class="tag ${cls}">${proto.toUpperCase()}</span>${n}</div>`;
        }).join("")}
      </div>
    </div>
    </div>
    <div id="tabPanelExtra" style="${isExtraActive ? "" : "display:none;"}">${renderExtraTabHtml(extraView)}</div>
  </div>

  <script>
    const allNodes = ${escapedNodes};
    let leftSec = ${countdownSec};
    function updateCountdown() {
      const el = document.getElementById("countdownBox");
      if (!el) return;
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
    const applyManualUrl = () => {
      const val = document.getElementById("customInput").value.trim();
      if (!val) return alert("请输入有效地址");
      const u = new URL(window.location.href); u.searchParams.set("source", val); window.location.href = u.toString();
    };
    const applyInterval = () => {
      const val = document.getElementById("intervalInput").value.trim();
      const u = new URL(window.location.href); if (val) u.searchParams.set("retry_interval", val); window.location.href = u.toString();
    };
    const applyRenameOptions = () => {
      const fn = document.getElementById("firstNameInput").value.trim(), p = document.getElementById("prefixInput").value, u = new URL(window.location.href);
      if (fn) u.searchParams.set("first_name", fn); else u.searchParams.delete("first_name");
      if (p) u.searchParams.set("prefix", p); else u.searchParams.delete("prefix");
      window.location.href = u.toString();
    };
    ${renderExtraTabScript()}
  </script>
</body>
</html>`;
}

// ==================== 12. 内部 API 与扩展路由模块 ====================
/**
 * 内部 API 路由处理模块 (/api/cron, /api/test-bark, /api/save-bark, /api/extra-preview)
 */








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
async function handleExtraSubRequest({ request, url, pathname, searchParams, env, ctx, workerVersion }) {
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
async function buildExtraDashboardView({ baseUrl, authToken, searchParams, env, ctx }) {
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

// ==================== 13. Worker 主入口 ====================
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
        requestedSource,
        requestedType,
        requestedInterval,
        forceRefresh,
        env,
        ctx,
        triggerSource: isClientRequest ? "订阅拉取触发" : "控制台访问触发"
      });
      let nodes = parseSubscription(data.content);

      // 5. 广告宣传信息清洗与节点自定义重命名（首节点自动附带日部分）
      nodes = processAndRenameNodes(nodes, { firstName, prefix, sourceDate: data.sourceDate });

      // 6. 关键词过滤
      if (filterKeyword) {
        const kw = filterKeyword.toLowerCase();
        nodes = nodes.filter(n => decodeURIComponent(n).toLowerCase().includes(kw));
      }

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
      if (requestedSource) queryParts.push(`source=${encodeURIComponent(requestedSource)}`);
      if (firstName !== DEFAULT_FIRST_NODE_NAME) queryParts.push(`first_name=${encodeURIComponent(firstName)}`);
      if (prefix !== DEFAULT_NODE_PREFIX) queryParts.push(`prefix=${encodeURIComponent(prefix)}`);
      if (requestedInterval) queryParts.push(`retry_interval=${encodeURIComponent(requestedInterval)}`);

      const queryStr = queryParts.length > 0 ? `?${queryParts.join("&")}` : "";
      const b64QueryStr = queryParts.length > 0 ? `?b64=1&${queryParts.join("&")}` : "?b64=1";

      const subUrl = `${baseUrl}/sub${queryStr}`;
      const b64SubUrl = `${baseUrl}/sub${b64QueryStr}`;
      const savedConfig = await getSavedConfig(env);
      const extraView = await buildExtraDashboardView({ baseUrl, authToken: auth.token, searchParams, env, ctx });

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
        extraView,
        activeTab: searchParams.get("tab") === "extra" ? "extra" : "main"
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
      handleExtraScheduledTask(env, ctx)
    ]));
  }
};
