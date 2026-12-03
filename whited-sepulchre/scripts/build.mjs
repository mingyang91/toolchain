// 构建：tsc 产出 build/*.js -> 复制到根目录；若有本地 seed-settings.json，生成 seed.js（已 gitignore）
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.build.json'], { stdio: 'inherit' });
for (const f of readdirSync('build').filter((f) => f.endsWith('.js'))) copyFileSync(`build/${f}`, f);

const SEED = 'seed-settings.json';
if (existsSync(SEED)) {
  const value = JSON.parse(readFileSync(SEED, 'utf8'));
  if (typeof value !== 'object' || value === null || !Array.isArray(value.hosts)) {
    throw new Error(`${SEED} 应是 tc.settings 的值：{ hosts: [...], escScope, mode }`);
  }
  writeFileSync('seed.js', `// 由 ${SEED} 生成，勿提交\nvar wsSeed = ${JSON.stringify(value)};\n`, { mode: 0o600 });
  console.log(`seed.js：${value.hosts.length} 个域名`);
} else {
  rmSync('seed.js', { force: true });
  console.log('没有 seed-settings.json，首次安装用代码默认值');
}
