import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import plugin, { rule } from '../src/index.mjs';

const root = resolve(import.meta.dirname, '..');
const oxlintBin =
  process.env.OXLINT_BIN ??
  (existsSync(join(root, 'node_modules/.bin/oxlint'))
    ? join(root, 'node_modules/.bin/oxlint')
    : 'oxlint');

function lintCases(t, cases, ruleConfig = 'error') {
  const dir = mkdtempSync(join(tmpdir(), 'oxlint-no-unbounded-body-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, '.oxlintrc.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      categories: { correctness: 'off' },
      jsPlugins: [join(root, 'src/index.mjs')],
      rules: {
        'oxlint-no-unbounded-body-read/no-unbounded-body-read': ruleConfig,
      },
    }),
  );
  const files = [];
  for (let i = 0; i < cases.length; i++) {
    const file = `case-${i}.ts`;
    writeFileSync(join(dir, file), cases[i].code);
    files.push(file);
  }
  const result = spawnSync(oxlintBin, ['-c', configPath, '-f', 'json', '--', ...files], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.ok([0, 1].includes(result.status), result.stderr || result.stdout);
  const parsed = JSON.parse(result.stdout);
  const byFile = new Map(files.map((file) => [file, []]));
  for (const diag of parsed.diagnostics) {
    assert.equal(diag.code, 'oxlint-no-unbounded-body-read(no-unbounded-body-read)');
    const list = byFile.get(diag.filename);
    assert.ok(list, `Unexpected file in diagnostics: ${diag.filename}`);
    list.push(diag);
  }
  return files.map((file, i) => ({
    ...cases[i],
    diagnostics: byFile.get(file),
  }));
}

test('exports plugin metadata and standalone rule', () => {
  assert.equal(plugin.meta.name, 'oxlint-no-unbounded-body-read');
  assert.equal(plugin.rules['no-unbounded-body-read'], rule);
});

test('flags post-buffering size checks and truncation in default mode', (t) => {
  const results = lintCases(t, [
    {
      name: 'arrayBuffer byteLength checked against variable limit',
      code: 'async function f(r: Response) { const b = await r.arrayBuffer(); if (b.byteLength > limit) throw error; }',
    },
    {
      name: 'fetch text sliced after full read',
      code: 'async function f() { const r = await fetch(url); return (await r.text()).slice(0, 100); }',
    },
    {
      name: 'arrayBuffer checked against literal limit in Response parameter',
      code: 'async function data(r: Response) { const b = await r.arrayBuffer(); if (b.byteLength > 4096) throw Error(); return b; }',
    },
    {
      name: 'helper function checks byteLength after full read',
      code: 'function check(b) { if (b.byteLength > 4096) throw Error(); } async function data(r: Response) { const b = await r.arrayBuffer(); check(b); return b; }',
    },
    {
      name: 'helper checks text.length after full read',
      code: 'async function data(r: Response) { const text = await r.text(); ensure(text); return text; } function ensure(value) { if (value.length > 4096) throw Error(); }',
    },
    {
      name: 'reversed literal comparison on fetched arrayBuffer',
      code: 'async function data() { const r = await fetch("https://example.invalid"); const bytes = await r.arrayBuffer(); if (4096 < bytes.byteLength) throw Error(); return bytes; }',
    },
    {
      name: 'blob size check after fetch',
      code: 'async function load(url) { const r = await fetch(url); const b = await r.blob(); if (b.size > 1024) throw Error(); }',
    },
    {
      name: 'bytes() subarray truncation',
      code: 'async function load(req: Request) { const data = await req.bytes(); return data.subarray(0, 512); }',
    },
    {
      name: 'text() substring truncation',
      code: 'async function load(res: Response) { const text = await res.text(); return text.substring(0, 256); }',
    },
    {
      name: 'computed property access on arrayBuffer and byteLength',
      code: "async function load(url) { const r = await fetch(url); const b = await r['arrayBuffer'](); if (b['byteLength'] > 1024) throw Error(); }",
    },
  ]);

  for (const item of results) {
    assert.equal(item.diagnostics.length, 1, item.name);
    assert.match(item.diagnostics[0].message, /entire body has been buffered/u, item.name);
  }
});

test('distinguishes proven findings in enforce and audit modes', (t) => {
  const cases = [
    {
      name: 'local https fetch + literal byteLength throw is proven',
      code: "async function load() { const response = await fetch('https://example.invalid'); const bytes = await response.arrayBuffer(); if (bytes.byteLength > 128) throw Error(); return bytes; }",
      proven: true,
    },
    {
      name: 'local dynamic URL fetch + literal blob.size throw is proven',
      code: 'async function load(url) { const r = await fetch(url); const b = await r.blob(); if (b.size > 1024) throw Error(); }',
      proven: true,
    },
    {
      name: 'Response parameter blob.size check is advisory only',
      code: 'async function load(r: Response) { const b = await r.blob(); if (b.size > 1024) throw Error(); }',
      proven: false,
    },
    {
      name: 'data: URL fetch is advisory only',
      code: "async function load() { const r = await fetch('data:,known'); const b = await r.blob(); if (b.size > 1024) throw Error(); }",
      proven: false,
    },
    {
      name: 'helper-based size check is advisory only',
      code: 'function check(b) { if (b.byteLength > 4096) throw Error(); } async function load(url) { const r = await fetch(url); const b = await r.arrayBuffer(); check(b); }',
      proven: false,
    },
    {
      name: 'text slice after fetch is advisory only',
      code: 'async function load(url) { const r = await fetch(url); return (await r.text()).slice(0, 100); }',
      proven: false,
    },
  ];

  const enforced = lintCases(t, cases, ['error', 'enforce']);
  for (const item of enforced) {
    assert.equal(item.diagnostics.length, item.proven ? 1 : 0, `enforce: ${item.name}`);
    if (item.proven) {
      assert.equal(item.diagnostics[0].message.startsWith('[enforced] '), false);
    }
  }

  const audited = lintCases(t, cases, ['error', 'audit']);
  for (const item of audited) {
    assert.equal(item.diagnostics.length, 1, `audit: ${item.name}`);
    assert.equal(
      item.diagnostics[0].message.startsWith('[enforced] '),
      item.proven,
      `audit prefix: ${item.name}`,
    );
  }
});

test('allows bounded streaming readers, local Responses, and emptiness/minimum checks', (t) => {
  const results = lintCases(t, [
    {
      name: 'streaming bounded helper',
      code: 'async function f(r: Response) { return (await readBounded(r)).slice(0, 100); }',
    },
    {
      name: 'streaming JSON helper with byte limit',
      code: 'async function data(r: Response) { return readJsonWithinLimit(r, { maximumBytes: 4096 }); }',
    },
    {
      name: 'locally constructed new Response text slice',
      code: 'async function f() { return (await new Response(data).text()).slice(0, 20); }',
    },
    {
      name: 'locally constructed new Response blob size check',
      code: "async function load() { const r = new Response('hi'); const b = await r.blob(); if (b.size > 4) throw Error(); }",
    },
    {
      name: 'emptiness check before JSON.parse',
      code: 'async function data(r: Response) { const text = await r.text(); return text.length > 0 ? JSON.parse(text) : null; }',
    },
    {
      name: 'non-empty blob presence check (>= 1)',
      code: 'async function load(r: Response) { const b = await r.blob(); return b.size >= 1; }',
    },
    {
      name: 'minimum length validation throwing when too short',
      code: 'async function load(r: Response) { const b = await r.arrayBuffer(); if (b.byteLength < 16) throw Error("too short"); return b; }',
    },
  ]);

  for (const item of results) {
    assert.deepEqual(item.diagnostics, [], item.name);
  }
});
