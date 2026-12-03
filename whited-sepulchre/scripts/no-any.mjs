// 扫描 src 下的显式 any（类型节点层面，注释和字符串里的 "any" 不算）
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ts = require('typescript');
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = 'src';
let bad = 0;

for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
  const path = join(dir, file);
  const sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart());
      console.error(`${path}:${line + 1}:${character + 1} 显式使用了 any`);
      bad += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

if (bad) {
  console.error(`共 ${bad} 处显式 any`);
  process.exit(1);
}
console.log('no explicit any');
