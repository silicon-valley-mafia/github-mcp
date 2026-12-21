import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

test('admin-browser paths match the transitive relative imports of every admin entry', () => {
  // Use Node's module parser without evaluating any Worker code. Only the
  // child needs the VM flag; local-mode runs without installed dependencies.
  const paths = JSON.parse(execFileSync(process.execPath, [
    '--experimental-vm-modules', '--no-warnings', '--input-type=module', '-e', `
      import {SourceTextModule} from 'node:vm';
      import {readdirSync, readFileSync} from 'node:fs';
      import {posix as path} from 'node:path';
      const seen = new Set();
      function visit(file) {
        if (seen.has(file)) return;
        seen.add(file);
        const mod = new SourceTextModule(readFileSync(file, 'utf8'));
        const imports = mod.moduleRequests?.map(r => r.specifier) ?? mod.dependencySpecifiers;
        for (const spec of imports) {
          if (spec.startsWith('./') || spec.startsWith('../'))
            visit(path.join(path.dirname(file), spec));
        }
      }
      function walk(dir) {
        for (const item of readdirSync(dir, {withFileTypes:true})) {
          const file = path.join(dir, item.name);
          if (item.isDirectory()) walk(file);
          else if (/\\.[cm]?js$/.test(file)) visit(file);
        }
      }
      visit('admin.js');
      for (const name of readdirSync('.'))
        if (/^admin-.*\\.js$/.test(name)) visit(name);
      walk('admin-next');
      console.log(JSON.stringify([...seen]));
    `,
  ], {cwd:new URL('../src/', import.meta.url), encoding:'utf8'}));

  const yaml = readFileSync(new URL('../../.github/workflows/admin-browser.yml', import.meta.url), 'utf8');
  const block = yaml.match(/^  pull_request:\r?\n    paths: &watched\r?\n((?:      - .+\r?\n)+)/m);
  assert.ok(block, 'expected the watched PR paths block');
  assert.match(yaml, /^  push:\r?\n    branches: \[main\]\r?\n    paths: \*watched\r?$/m);
  const listed = block[1].trimEnd().split(/\r?\n/).map(line => {
    const item = line.match(/^      - '([^']+)'$/);
    assert.ok(item, `unexpected path syntax: ${line}`);
    return item[1];
  }).filter(p => /^!?worker\/src\//.test(p));
  // The browser harness also bundles index.js, not its unrelated dependencies.
  const expected = new Set(['worker/src/admin*.js', 'worker/src/admin-next/**', 'worker/src/index.js']);
  for (const file of paths) {
    if (!/^admin[^/]*\.js$/.test(file) && !file.startsWith('admin-next/'))
      expected.add('worker/src/' + file);
  }
  assert.deepEqual(listed.sort(), [...expected].sort(), 'update admin-browser.yml for added or removed imports');
});
