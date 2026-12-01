// 词条同步检查：中英 key 一一对应，且代码里写死的 key 都能在字典里找到。
// 用法：npm run i18n:check（只读，不改文件）
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const languagesDir = path.join(root, "src/languages");

function walk(dir, filter, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") walk(p, filter, out);
    } else if (filter(e.name)) out.push(p);
  }
  return out;
}

/** 读取一个 locale 下所有页面文件的 key（index.ts 只做合并，不参与统计） */
function keysOfLocale(locale) {
  const files = walk(
    path.join(languagesDir, locale),
    (name) => name.endsWith(".ts") && name !== "index.ts"
  );
  const keys = new Set();
  const dups = [];
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*"([^"]+)"\s*:/);
      if (!m) continue;
      if (keys.has(m[1])) dups.push(m[1]);
      keys.add(m[1]);
    }
  }
  return { keys, dups, files: files.length };
}

const zh = keysOfLocale("zh-CN");
const en = keysOfLocale("en");
const problems = [];

const zhOnly = [...zh.keys].filter((k) => !en.keys.has(k));
const enOnly = [...en.keys].filter((k) => !zh.keys.has(k));
if (zhOnly.length) problems.push(`en 缺少 ${zhOnly.length} 个 key：${zhOnly.slice(0, 20).join(", ")}`);
if (enOnly.length) problems.push(`en 多出 ${enOnly.length} 个 key：${enOnly.slice(0, 20).join(", ")}`);
if (zh.dups.length) problems.push(`zh-CN 有重复 key：${[...new Set(zh.dups)].slice(0, 20).join(", ")}`);
if (en.dups.length) problems.push(`en 有重复 key：${[...new Set(en.dups)].slice(0, 20).join(", ")}`);

// 业务代码里写死的 key 只认三种位置：t("…") / t('…')、*Key 属性、以及
// `{ key: "命名空间.…" }` 这类列表项（列表项统一用 t(item.key) 消费）。
// 不扫裸字符串，否则 settings.xxx 这类设置字段名会被误判。
const appFiles = walk(
  path.join(root, "src"),
  (name) => /\.(ts|tsx)$/.test(name)
).filter((f) => !f.startsWith(languagesDir + path.sep));

const patterns = [
  /\bt\(\s*"([^"]+)"/g,
  /\bt\(\s*'([^']+)'/g,
  /\b(?:labelKey|titleKey|bodyKey|hintKey|descKey|emptyKey|nameKey|messageKey)\s*:\s*"([^"]+)"/g,
  /\{\s*key:\s*"([^"]+)"\s*\}/g,
];

const referenced = new Set();
const missing = new Set();
for (const file of appFiles) {
  const src = fs.readFileSync(file, "utf8");
  for (const pattern of patterns) {
    for (const m of src.matchAll(pattern)) {
      const key = m[1];
      if (key.includes("${")) continue; // 模板拼接的 key 无法静态校验
      referenced.add(key);
      if (!zh.keys.has(key)) {
        missing.add(`${key} (${path.relative(root, file).replace(/\\/g, "/")})`);
      }
    }
  }
}

if (missing.size) {
  problems.push(
    `代码引用但字典里没有 ${missing.size} 个 key：\n  ` + [...missing].slice(0, 20).join("\n  ")
  );
}

console.log(
  `zh-CN: ${zh.keys.size} keys / ${zh.files} 文件 · en: ${en.keys.size} keys / ${en.files} 文件 · 代码引用 ${referenced.size} 个`
);

if (problems.length) {
  console.error("\n词条不同步：\n- " + problems.join("\n- "));
  process.exit(1);
}
console.log("词条同步检查通过。");
