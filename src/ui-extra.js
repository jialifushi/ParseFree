/**
 * 多独立订阅 Tab 按钮与面板 HTML 渲染模块
 * 遵循 Element Plus 简洁、克制的企业后台风格
 */

import { fromBase64 } from "./utils.js";

function escapeHtmlAttr(str = "") {
  return String(str).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 提取单条节点 URI 的可读显示名称 */
export function extractNodeDisplayName(uri = "") {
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
export function renderExtraTabButtons(extraViews = [], activeTab = "main") {
  const list = Array.isArray(extraViews) && extraViews.length > 0 ? extraViews : [{ id: "sub-1", name: "HOS WARP", configured: false, nodes: [] }];
  return list.map(v => {
    const count = Array.isArray(v.nodes) ? v.nodes.length : 0;
    const badge = v.configured || count > 0 ? String(count) : "待配置";
    const active = activeTab === v.id ? " active" : "";
    return `<button type="button" class="tab-btn${active}" data-tab-id="${escapeHtmlAttr(v.id)}" onclick="switchTab('${escapeHtmlAttr(v.id)}')">${escapeHtmlAttr(v.name || v.id)}<span class="tab-badge">${escapeHtmlAttr(badge)}</span></button>`;
  }).join("");
}

/** 渲染独立订阅多 Tab 面板 HTML */
export function renderExtraTabHtml(extraViews = [], activeTab = "main", kvBound = false) {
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
