import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const modules = [
  ["1. 通用工具模块", "src/utils.js"],
  ["2. 协议格式化模块", "src/formatter.js"],
  ["3. 节点解析模块", "src/parser.js"],
  ["4. 动态抓取与容错模块", "src/scraper.js"],
  ["5. 节点名称清洗与重命名模块", "src/renamer.js"],
  ["6. Bark 推送服务模块", "src/bark.js"],
  ["7. 每日免费源规则注册模块", "src/free-sources.js"],
  ["8. 订阅源与状态管理模块", "src/manager.js"],
  ["9. 独立订阅配置注册模块", "src/extra-registry.js"],
  ["10. 独立定时订阅管理模块", "src/extra-sub.js"],
  ["11. 账号密码鉴权模块", "src/auth.js"],
  ["12. 独立订阅 UI 渲染模块", "src/ui-extra.js"],
  ["13. 独立订阅交互脚本模块", "src/ui-extra-script.js"],
  ["14. UI 渲染模块", "src/ui.js"],
  ["15. 内部 API 与扩展路由模块", "src/api.js"]
];

function cleanModule(code) {
  return code
    .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?/gm, "")
    .replace(/^export\s+(async\s+function|function|const|let|var)\s+/gm, "$1 ")
    .trim();
}

const sections = modules.map(([label, relPath]) => {
  const raw = fs.readFileSync(path.join(rootDir, relPath), "utf8");
  return `// ==================== ${label} ====================\n${cleanModule(raw)}`;
});

const cleanedIndex = fs
  .readFileSync(path.join(rootDir, "src/index.js"), "utf8")
  .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?/gm, "")
  .trim();

const bundleContent = `/**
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

${sections.join("\n\n")}

// ==================== 16. Worker 主入口 ====================
${cleanedIndex}
`;

const distDir = path.join(rootDir, "dist");
if (!fs.existsSync(distDir)) {
  fs.mkdirSync(distDir, { recursive: true });
}

fs.writeFileSync(path.join(distDir, "worker.js"), bundleContent, "utf8");
fs.writeFileSync(path.join(rootDir, "_worker.js"), bundleContent, "utf8");
console.log("打包成功: dist/worker.js 与 _worker.js");
