#!/usr/bin/env node
// 版本号同步与一致性校验。
// 唯一权威来源是 src-tauri/tauri.conf.json 的 version；同步时写入 package.json、
// Cargo.toml 的 workspace.package.version，以及 Cargo.lock 中 workspace 成员的版本条目。
//   node scripts/sync-version.mjs           同步到各文件
//   node scripts/sync-version.mjs --check  仅校验，任一不一致则以非零状态退出
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check');
const read = (file) => readFileSync(resolve(root, file), 'utf8');
const sourceVersion = JSON.parse(read('src-tauri/tauri.conf.json')).version;

// 每个正则均捕获三段：前缀、版本值、后缀
const SLOTS = [
  ['package.json', /("version":\s*")([^"]+)(")/g],
  ['Cargo.toml', /(\[workspace\.package\][^\[]*?version\s*=\s*")([^"]+)(")/g],
  // 没有 source 行的条目即 workspace 成员（兼容 CRLF 换行）
  ['Cargo.lock', /(\[\[package\]\]\r?\nname = "[^"\n]+"\r?\nversion = ")([^"]+)("\r?\n(?!source ))/g],
];

const results = SLOTS.map(([file, pattern]) => {
  const text = read(file);
  const found = [...text.matchAll(pattern)].map((match) => match[2]);
  if (found.length === 0) {
    console.error(`sync-version: 未能在 ${file} 中找到版本字段`);
    process.exit(1);
  }
  const next = text.replace(pattern, (_m, pre, _old, post) => `${pre}${sourceVersion}${post}`);
  return { file, found, next, stale: found.some((v) => v !== sourceVersion) };
});

if (checkOnly) {
  const lines = results.flatMap(({ file, found }) =>
    found.filter((v) => v !== sourceVersion).map((v) => `  ${file}: ${v}，应为 ${sourceVersion}`));
  if (lines.length > 0) {
    console.error(`版本号不一致（以 src-tauri/tauri.conf.json 的 ${sourceVersion} 为准）：`);
    console.error(lines.join('\n'));
    console.error('请运行 pnpm version:sync 同步，或修正 tauri.conf.json 中的版本号');
    process.exit(1);
  }
  console.log(`版本号一致：${sourceVersion}`);
} else {
  const changed = results.filter((r) => r.stale);
  for (const { file, next } of changed) {
    writeFileSync(resolve(root, file), next);
    console.log(`已同步 ${file} -> ${sourceVersion}`);
  }
  if (changed.length === 0) {
    console.log(`版本号已一致：${sourceVersion}`);
  }
}
