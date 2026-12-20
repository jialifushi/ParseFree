/**
 * 多独立订阅 Tab 前端交互脚本生成模块
 * 支持单订阅多行粘贴多条链接、节点明细内多链接快速切换预览、本地持久化 (pf_extra_subs) 与批量导入
 */

export function renderExtraTabScript(extraViews = [], activeTab = "main") {
  const safeJson = JSON.stringify(Array.isArray(extraViews) ? extraViews : []).replace(/</g, "\\u003c");
  const safeActive = JSON.stringify(String(activeTab || "main")).replace(/</g, "\\u003c");
  return `
    const serverExtraSubs = ${safeJson};
    const EXTRA_URL_KEYS = ["extra_url", "extra_name", "extra_time", "extra_schedule", "extra_mode", "extra_ua", "extra_first_name", "extra_prefix", "extra_refresh"];
    const AUTH_QUERY_KEYS = ["token", "key", "auth", "pwd", "password", "user", "username"];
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
    function loadExtraSubsStore() {
      let localList = []; try { localList = JSON.parse(localStorage.getItem("pf_extra_subs") || "[]"); } catch (e) {}
      if (!Array.isArray(localList)) localList = [];
      try {
        const lg = JSON.parse(localStorage.getItem("pf_extra") || "null");
        if (lg && lg.url && !localList.length) localList.push({ id: "sub-1", name: lg.name || "HOS WARP", urlTemplate: lg.url, scheduleEnabled: lg.scheduleEnabled !== false, scheduleTime: lg.scheduleTime || "21:30", dateMode: lg.dateMode || "auto", uaMode: lg.uaMode || "auto", firstName: lg.firstName || "", prefix: lg.prefix || "", nodes: [], nodeDetails: [], sources: [] });
      } catch (e) {}
      const merged = serverExtraSubs.map(sv => {
        const hit = localList.find(it => it.id === sv.id), cloneSrcs = (arr) => (Array.isArray(arr) ? arr.map(x => ({ ...x, nodes: [...(x.nodes || [])], nodeDetails: [...(x.nodeDetails || [])] })) : []);
        const svReady = Boolean(sv.configured || (sv.nodes && sv.nodes.length));
        if (!hit) return { ...sv, nodes: [...(sv.nodes || [])], nodeDetails: [...(sv.nodeDetails || [])], sources: cloneSrcs(sv.sources) };
        if (sv.fromEnv && svReady) return { ...sv, urlTemplate: sv.urlTemplate || hit.urlTemplate || hit.url || "", nodes: [...(sv.nodes || [])], nodeDetails: [...(sv.nodeDetails || [])], sources: cloneSrcs(sv.sources) };
        return {
          ...sv, urlTemplate: sv.urlTemplate || hit.urlTemplate || hit.url || "", name: sv.fromEnv ? (sv.name || hit.name) : (hit.name || sv.name),
          nodes: (sv.nodes && sv.nodes.length) ? [...sv.nodes] : [...(hit.nodes || [])], nodeDetails: (sv.nodeDetails && sv.nodeDetails.length) ? [...sv.nodeDetails] : [...(hit.nodeDetails || [])],
          sources: (sv.sources && sv.sources.length) ? cloneSrcs(sv.sources) : cloneSrcs(hit.sources),
          sourceDate: sv.sourceDate || hit.sourceDate || "", uaUsed: sv.uaUsed || hit.uaUsed || "", targetUrl: sv.targetUrl || hit.targetUrl || "", userinfo: sv.userinfo || hit.userinfo || null
        };
      });
      localList.forEach(it => { if (it && it.id && !merged.some(m => m.id === it.id)) merged.push({ ...it, fromEnv: false }); });
      if (!merged.length) merged.push({ id: "sub-1", name: "HOS WARP", urlTemplate: "", uaMode: "auto", dateMode: "auto", scheduleEnabled: true, scheduleTime: "21:30", firstName: "", prefix: "", nodes: [], nodeDetails: [], sources: [], fromEnv: false });
      extraSubs = merged; if (!extraSubs.some(s => s.id === activeExtraId)) activeExtraId = extraSubs[0].id;
    }
    function persistExtraSubs() {
      const compact = extraSubs.map(s => ({
        id: s.id, name: s.name, urlTemplate: s.urlTemplate || s.url || "", uaMode: s.uaMode || "auto", dateMode: s.dateMode || "auto",
        scheduleEnabled: s.scheduleEnabled !== false, scheduleTime: s.scheduleTime || "21:30", firstName: s.firstName || "", prefix: s.prefix || "",
        sourceDate: s.sourceDate || "", uaUsed: s.uaUsed || "", targetUrl: s.targetUrl || "", userinfo: s.userinfo || null,
        statusMsg: s.statusMsg || "", error: s.error || "", configured: Boolean(s.configured || s.urlTemplate || (s.nodes && s.nodes.length)),
        isToday: Boolean(s.isToday), isTodayLocked: Boolean(s.isTodayLocked), lastRequestTimeStr: s.lastRequestTimeStr || "-",
        nextRequestTimeStr: s.nextRequestTimeStr || "-", countdownSeconds: Number(s.countdownSeconds || 0), fromEnv: Boolean(s.fromEnv),
        nodes: (s.nodes || []).slice(0, 500), nodeDetails: (s.nodeDetails || []).slice(0, 500),
        sources: (s.sources || []).map(src => ({ ...src, nodes: (src.nodes || []).slice(0, 200), nodeDetails: (src.nodeDetails || []).slice(0, 200) }))
      }));
      try { localStorage.setItem("pf_extra_subs", JSON.stringify(compact)); }
      catch (e) { try { localStorage.setItem("pf_extra_subs", JSON.stringify(compact.map(x => ({ ...x, nodes: [], nodeDetails: [], sources: [] })))); } catch (err) {} }
    }
    function buildClientUrlsForSub(s) {
      const origin = window.location.origin, cur = new URL(window.location.href), q = new URLSearchParams();
      if (cur.searchParams.get("token")) q.set("token", cur.searchParams.get("token"));
      const rawUrl = s.urlTemplate || s.url || "";
      if (!s.fromEnv && rawUrl) q.set("extra_url", rawUrl); if (!s.fromEnv && s.name) q.set("extra_name", s.name);
      if (s.uaMode && s.uaMode !== "auto") q.set("extra_ua", s.uaMode); if (s.dateMode && s.dateMode !== "auto") q.set("extra_mode", s.dateMode);
      if (s.scheduleTime && s.scheduleTime !== "21:30") q.set("extra_time", s.scheduleTime); if (s.scheduleEnabled === false) q.set("extra_schedule", "0");
      if (s.firstName) q.set("first_name", s.firstName); if (s.prefix) q.set("prefix", s.prefix);
      const basePath = s.id ? "/extra/" + encodeURIComponent(s.id) : "/extra";
      const qs = q.toString() ? "?" + q.toString() : "", qB = new URLSearchParams(q); qB.set("b64", "1");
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
      const delBtn = document.getElementById("extraDeleteBtn"); if (delBtn) delBtn.style.display = s.fromEnv ? "none" : "inline-block";
      const urls = buildClientUrlsForSub(s);
      document.getElementById("extraClashUrlInput").value = s.clashUrl || urls.clashUrl;
      document.getElementById("extraB64UrlInput").value = s.b64Url || urls.b64Url;
      document.getElementById("extraPlainUrlInput").value = s.subUrl || urls.subUrl;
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
    function saveExtraLocalConfig() {
      const s = extraSubs.find(it => it.id === activeExtraId); if (!s) return;
      const f = getExtraForm();
      Object.assign(s, { name: f.name, urlTemplate: f.url, scheduleEnabled: f.scheduleEnabled, scheduleTime: f.scheduleTime, dateMode: f.dateMode, uaMode: f.uaMode, firstName: f.firstName, prefix: f.prefix, configured: Boolean(f.url || s.fromEnv) });
      persistExtraSubs(); renderExtraTabBar(); renderActiveExtraPanel(); showToast("✓ 已保存订阅【" + s.name + "】至本地浏览器");
    }
    function addExtraTab() {
      const id = "local-" + Date.now();
      extraSubs.push({ id, name: "新订阅 " + (extraSubs.length + 1), urlTemplate: "", uaMode: "auto", dateMode: "auto", scheduleEnabled: false, scheduleTime: "21:30", firstName: "", prefix: "", nodes: [], nodeDetails: [], sources: [], configured: false, fromEnv: false });
      persistExtraSubs(); switchTab(id); setTimeout(() => document.getElementById("extraUrlInput")?.focus(), 50);
    }
    function removeCurrentExtraTab() {
      const s = extraSubs.find(it => it.id === activeExtraId); if (!s || s.fromEnv) return;
      if (!confirm("确定删除本地订阅【" + (s.name || s.id) + "】吗？")) return;
      extraSubs = extraSubs.filter(it => it.id !== s.id);
      if (!extraSubs.length) extraSubs.push({ id: "sub-1", name: "HOS WARP", urlTemplate: "", uaMode: "auto", dateMode: "auto", scheduleEnabled: true, scheduleTime: "21:30", firstName: "", prefix: "", nodes: [], nodeDetails: [], sources: [], fromEnv: false });
      persistExtraSubs(); switchTab(extraSubs[0].id); showToast("已删除该订阅");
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
      Object.assign(s, { name: f.name, urlTemplate: f.url, scheduleEnabled: f.scheduleEnabled, scheduleTime: f.scheduleTime, dateMode: f.dateMode, uaMode: f.uaMode, firstName: f.firstName, prefix: f.prefix });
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
    function applyExtraToUrl() {
      saveExtraLocalConfig();
      const f = getExtraForm(), u = new URL(window.location.href); u.searchParams.set("tab", activeExtraId);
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
