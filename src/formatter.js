/**
 * 代理节点协议转换格式化模块
 * 将各协议的代理配置对象转换为标准通用节点分享链接（格式.txt 结构）
 */

import { toBase64 } from "./utils.js";

function buildQuery(pairs) {
  return pairs.filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&");
}

/**
 * 将单个 Proxy 节点对象转换为标准通用节点链接
 */
export function proxyToUri(p) {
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
