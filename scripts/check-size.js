#!/usr/bin/env node
/**
 * 代码包体积自查
 *
 * 微信限制：主包 2MB，所有包合计 20MB。
 * 用法：node scripts/check-size.js
 *
 * 只看 project.config.json 里 miniprogramRoot 指向的目录 —— 那才是真正上传的东西。
 * 同时扫描根目录常见「体积杀手」，提前报警。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MAIN_LIMIT = 2 * 1024 * 1024; // 主包 2MB
const HARD_LIMIT = 10 * 1024 * 1024; // 上传硬上限

/** TS 编译成 JS 后的膨胀系数（实测 130KB 源码 → 198KB 产物） */
const TS_INFLATE = 1.5;

function readConfig() {
  const file = path.join(ROOT, 'project.config.json');
  if (!fs.existsSync(file)) return { miniprogramRoot: 'miniprogram/' };
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    console.error('project.config.json 解析失败：', error.message);
    process.exit(1);
  }
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue;
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else out.push({ path: full, size: stat.size, rel: path.relative(ROOT, full) });
  }
  return out;
}

function human(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function dirSize(dir) {
  if (!fs.existsSync(dir)) return 0;
  return walk(dir).reduce((sum, f) => sum + f.size, 0);
}

const config = readConfig();
const pkgRoot = path.join(ROOT, config.miniprogramRoot || 'miniprogram/');

console.log('\n代码包体积自查');
console.log('='.repeat(52));
console.log(`打包目录  ${config.miniprogramRoot || 'miniprogram/'}`);

if (!fs.existsSync(pkgRoot)) {
  console.error(`目录不存在：${pkgRoot}`);
  process.exit(1);
}

const files = walk(pkgRoot);
const byExt = new Map();
let rawTotal = 0;
let uploadTotal = 0;

for (const file of files) {
  const ext = (path.extname(file.path) || '(无扩展名)').toLowerCase();
  const entry = byExt.get(ext) || { count: 0, size: 0, upload: 0 };
  entry.count += 1;
  entry.size += file.size;
  // .ts 会被编译器替换成 .js 一起上传，按膨胀系数估算
  entry.upload += ext === '.ts' ? Math.round(file.size * TS_INFLATE) : file.size;
  byExt.set(ext, entry);
  rawTotal += file.size;
  uploadTotal += ext === '.ts' ? Math.round(file.size * TS_INFLATE) : file.size;
}

console.log(`文件数    ${files.length}`);
console.log(`源码体积  ${human(rawTotal)}`);
console.log(`上传体积  ${human(uploadTotal)}  （.ts 按 x${TS_INFLATE} 折算为编译后 JS）`);
console.log('');

console.log('按类型');
console.log('-'.repeat(52));
for (const [ext, entry] of [...byExt.entries()].sort((a, b) => b[1].upload - a[1].upload)) {
  console.log(
    `  ${ext.padEnd(12)} ${String(entry.count).padStart(3)} 个  ` +
      `${human(entry.size).padStart(9)} → 上传 ${human(entry.upload)}`,
  );
}

const pct = ((uploadTotal / MAIN_LIMIT) * 100).toFixed(1);
console.log('');
console.log('限制对照');
console.log('-'.repeat(52));
console.log(`  主包上限 2 MB      已用 ${pct}%   ${pct <= 100 ? '✓ 通过' : '✗ 超出'}`);
console.log(`  上传上限 10 MB     已用 ${((uploadTotal / HARD_LIMIT) * 100).toFixed(1)}%   ${uploadTotal <= HARD_LIMIT ? '✓ 通过' : '✗ 超出'}`);

// 单文件排行，> 100KB 值得看一眼
const big = files.filter((f) => f.size > 100 * 1024).sort((a, b) => b.size - a.size);
if (big.length) {
  console.log('');
  console.log('包内超过 100 KB 的文件（建议压缩或改为网络加载）');
  console.log('-'.repeat(52));
  for (const file of big) console.log(`  ${human(file.size).padStart(9)}  ${file.rel}`);
}

/* ------------------------------ 体积杀手检查 ------------------------------ */

const warnings = [];
const tips = [];

const nodeModules = path.join(ROOT, 'node_modules');
if (fs.existsSync(nodeModules)) {
  const size = dirSize(nodeModules);
  if (size > 1024 * 1024) {
    warnings.push(
      `根目录存在 node_modules（${human(size)}）。这是上传报「代码包不得大于 10MB」的头号原因，` +
        `类型检查跑完请执行：rm -rf node_modules package-lock.json`,
    );
  }
}

const npmDir = path.join(pkgRoot, 'miniprogram_npm');
if (fs.existsSync(npmDir)) {
  tips.push(`存在 miniprogram_npm（${human(dirSize(npmDir))}），确认只保留运行时真正用到的包。`);
}

const strayJs = files.filter((f) => f.path.endsWith('.js'));
const tsSet = new Set(
  files.filter((f) => f.path.endsWith('.ts')).map((f) => f.path.replace(/\.ts$/, '')),
);
const double = strayJs.filter((f) => tsSet.has(f.path.replace(/\.js$/, '')));
if (double.length) {
  warnings.push(
    `发现 ${double.length} 个 .js 与 .ts 同名共存，编译产物和源码会被同时打包，请删掉 .js：` +
      double
        .slice(0, 3)
        .map((f) => f.rel)
        .join('、'),
  );
}

const maps = files.filter((f) => f.path.endsWith('.map'));
if (maps.length) {
  warnings.push(`发现 ${maps.length} 个 sourcemap（${human(maps.reduce((s, f) => s + f.size, 0))}），生产包不需要。`);
}

const media = files.filter((f) =>
  /\.(png|jpe?g|gif|webp|bmp|mp3|mp4|wav|ttf|otf|woff2?)$/i.test(f.path),
);
if (media.length) {
  const size = media.reduce((s, f) => s + f.size, 0);
  if (size > 200 * 1024) {
    tips.push(`${media.length} 个图片/字体/音视频共 ${human(size)}，建议放 CDN 或改用 CSS 绘制。`);
  }
}

if (warnings.length || tips.length) {
  console.log('');
  console.log('体检结果');
  console.log('-'.repeat(52));
  for (const item of warnings) console.log(`  ✗ ${item}\n`);
  for (const item of tips) console.log(`  ! ${item}\n`);
}

if (warnings.length) {
  console.log('');
  process.exitCode = 1;
} else if (!tips.length) {
  console.log('');
  console.log('  体检通过，无冗余大文件。');
}

console.log('');
