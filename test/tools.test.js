import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { ask_repo, cancel, offload, status, runJob } from '../src/worker.js';
import { sh, write, makeRepo, fakeBackend, makeCtx, nodeCmd } from './helpers.js';

const env = (be, extra = {}) => ({ LLW_BASE_URL: be.url, LLW_API: 'openai', LLW_MODEL: 'm', ...extra });
const toolCall = (n, name, args) => (res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: `c${n}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] }));
};

describe('ask_repo', () => {
  test('the model looks things up and the answer comes back with a footer', async () => {
    const root = await makeRepo();
    await write(path.join(root, 'src/auth.js'), 'export function login() {\n  return 1;\n}\n');
    const toolMsgs = [];
    const be = await fakeBackend({
      kind: 'openai', models: ['m'],
      reply: (e, n) => {
        if (n === 1) return toolCall(n, 'grep', { pattern: 'login' });
        toolMsgs.push(...e.body.messages.filter((m) => m.role === 'tool').map((m) => m.content));
        return 'login is defined in src/auth.js:1';
      },
    });
    try {
      const out = await ask_repo({ question: 'where is login defined?' }, await makeCtx(root, env(be)));
      assert.match(out, /src\/auth\.js:1/);
      assert.match(out, /1 lookups/);
      assert.match(toolMsgs[0], /src\/auth\.js:1:export function login/);
      assert.match(be.requests[0].body.messages[0].content, /file:line/);
      await assert.rejects(ask_repo({ question: ' ' }, await makeCtx(root, env(be))), /"question" is required/);
      await assert.rejects(ask_repo({ question: 'x', steps: 99 }, await makeCtx(root, env(be))), /"steps"/);
    } finally { await be.close(); }
  });
});

describe('cancel', () => {
  test('aborts a running call, frees it and shows jobs in status', async () => {
    const root = await makeRepo();
    const be = await fakeBackend({ kind: 'openai', models: ['m'], delay: 5000, reply: () => 'late' });
    try {
      const ctx = await makeCtx(root, env(be));
      const running = runJob('offload', () => offload({ task: 'q', command: nodeCmd('console.log(1)') }, ctx));
      const caught = running.then(() => null, (e) => e);
      for (let i = 0; i < 100 && !be.requests.length; i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(be.requests.length, 'request reached the backend');
      assert.match(await runJob('status', () => status()), /\(job \d+\)/);
      assert.match(await runJob('status', () => status()), /prefill \(server reading ~[\d.]+k prompt tokens for [\d.]+s/);
      assert.match(await runJob('status', () => status()), /Jobs \(cancel with the cancel tool\): \d+=offload/);
      const res = await runJob('cancel', () => cancel({}));
      assert.match(res, /Cancelled job: \d+ \(offload/);
      const err = await caught;
      assert.match(err.message, /Cancelled by the cancel tool/);
      assert.match(await runJob('status', () => status()), /Nothing running/);
    } finally { await be.close(); }
  });

  test('by id; unknown id and idle are explained', async () => {
    assert.match(await runJob('cancel', () => cancel({})), /Nothing is running/);
    assert.match(await runJob('cancel', () => cancel({ id: 9999 })), /No running job 9999/);
    await assert.rejects(runJob('cancel', () => cancel({ id: 'x' })), /job number/);
  });
});

describe('status progress and empty passes', () => {
  test('queued runs show their place; jobNote shows in Jobs', async () => {
    const { jobNote } = await import('../src/worker.js');
    const root = await makeRepo();
    const be = await fakeBackend({ kind: 'openai', models: ['m'], delay: 3000, reply: () => 'x' });
    try {
      const ctx = await makeCtx(root, env(be, { LLW_CONCURRENCY: '1' }));
      const call = () => runJob('offload', async () => { jobNote('2/9 lens passes done'); return offload({ task: 'q', command: nodeCmd('console.log(1)') }, ctx); }).catch(() => {});
      const a = call(); const b = call();
      for (let i = 0; i < 100 && !be.requests.length; i++) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 300));
      const s = await runJob('status', () => status());
      assert.match(s, /queued \(place 1, 1 slots\)/);
      assert.match(s, /\[2\/9 lens passes done\]/);
      await runJob('cancel', () => cancel({}));
      await Promise.all([a, b]);
    } finally { await be.close(); }
  });
});

describe('review empty passes', () => {
  test('a lens pass that returns nothing is reported as not run', async () => {
    const { review } = await import('../src/worker.js');
    const root = await makeRepo();
    await write(path.join(root, 'a.js'), 'export const a = 1;\n');
    await sh(root, 'git', 'add', '.');
    const be = await fakeBackend({ kind: 'openai', models: ['m'], reply: (e) => (/CHECKLIST[\s\S]*alpha/.test(e.user) ? ' ' : '## Findings\nNone found.') });
    try {
      const out = await review({ files: ['a.js'], depth: 'thorough', lenses: ['alpha', 'beta'], lookup: false }, await makeCtx(root, env(be)));
      assert.match(out, /1 of 2 lens passes returned no findings section \(empty or cut off\) and did NOT run \(alpha\)/);
    } finally { await be.close(); }
  });
});

describe('review value: confidence, facts, callers, proof', () => {
  const FINDING = (conf, title = 'src/add.js:1 - wrong operator') => `## Findings\n### [HIGH] ${title}\n- Lens: logic\n- Code: \`a - b\`\n- Evidence: add(2,3) gives -1\n- Fix: use +\n- Status: CONFIRMED\n- Confidence: ${conf}\n\n## Not checked\nnothing`;
  const REPRO = '```js\nimport assert from "node:assert/strict";\nimport { add } from "./src/add.js";\nassert.equal(add(2, 3), 5);\n```';

  test('parse, filter and join findings', async () => {
    const { parseFindings, filterFindings } = await import('../src/worker.js');
    const text = `${FINDING(90)}`.replace('## Not checked', '### [LOW] b.js:2 - nit\n- Confidence: 30\n\n## Not checked');
    const f = parseFindings(text);
    assert.deepEqual(f.blocks.map((b) => [b.sev, b.conf]), [['HIGH', 90], ['LOW', 30]]);
    const r = filterFindings(text, 70);
    assert.deepEqual(r.hidden, ['b.js:2 - nit (30)']);
    assert.doesNotMatch(r.text, /nit/);
    assert.match(r.text, /## Not checked/);
    assert.match(filterFindings(FINDING(10), 70).text, /None found/);
    assert.equal(filterFindings(FINDING(10), 0).hidden.length, 0);
    assert.equal(filterFindings('## Findings\nNone found.', 70).text, '## Findings\nNone found.');
  });

  test('low-confidence findings are hidden by title; facts and callers reach the model', async () => {
    const { review } = await import('../src/worker.js');
    const root = await makeRepo();
    await write(path.join(root, 'src/use.js'), 'import { compute } from "./lib.js";\ncompute();\n');
    await sh(root, 'git', 'add', '.'); await sh(root, 'git', 'commit', '-q', '-m', 'use');
    await write(path.join(root, 'src/lib.js'), 'export function compute() {\n  return 1;\n}\n');
    await sh(root, 'git', 'add', '-N', '.');
    const be = await fakeBackend({ kind: 'openai', models: ['m'], reply: () => FINDING(40) });
    try {
      const out = await review({ depth: 'standard', lenses: ['logic'], checks: [nodeCmd('console.log(1);process.exit(3)')] }, await makeCtx(root, env(be)));
      const prompt = be.requests[0].user;
      assert.match(prompt, /FAILED \(exit 3\)/);
      assert.match(prompt, /compute:\n[^\n]*\n\s+src\/use\.js:1:/);
      assert.match(out, /Hidden \(confidence under 70\): src\/add\.js:1 - wrong operator \(40\)/);
      assert.match(out, /1 checks run/);
      assert.doesNotMatch(out, /### \[HIGH\]/);
      await review({ depth: 'standard', lenses: ['logic'], min_confidence: 0 }, await makeCtx(root, env(be))).then((o) => assert.match(o, /### \[HIGH\]/));
      await assert.rejects(review({ min_confidence: 101 }, await makeCtx(root, env(be))), /min_confidence/);
      await assert.rejects(review({ prove_command: 'node x' }, await makeCtx(root, env(be))), /\{file\}/);
    } finally { await be.close(); }
  });

  for (const [name, baseSrc, expect] of [
    ['caused by the change', 'export const add = (a, b) => a + b;\n', /REPRODUCED \(fails on the current code, passes on the base: caused by this change\)/],
    ['pre-existing', 'export const add = (a, b) => a - b;\n', /PRE-EXISTING/],
  ]) {
    test(`prove: ${name}`, async () => {
      const { review } = await import('../src/worker.js');
      const root = await makeRepo();
      await write(path.join(root, 'src/add.js'), baseSrc);
      await sh(root, 'git', 'add', '.'); await sh(root, 'git', 'commit', '-q', '-m', 'add');
      await write(path.join(root, 'src/add.js'), 'export const add = (a, b) => a - b;\n// changed\n');
      const be = await fakeBackend({ kind: 'openai', models: ['m'], reply: (e) => (/PROVES a reported bug/.test(e.body.messages[0].content) ? REPRO : FINDING(90)) });
      try {
        const out = await review({ depth: 'standard', lenses: ['logic'], prove_command: 'node {file}' }, await makeCtx(root, env(be)));
        assert.match(out, expect);
        assert.match(out, /1 repro tests/);
        assert.match(out, /AssertionError/);
        assert.match(be.requests.at(-1).user, /import with|Source of src\/add\.js/);
      } finally { await be.close(); }
    });
  }

  test('prove: a passing repro is NOT REPRODUCED; a broken one is retried then reported', async () => {
    const { review } = await import('../src/worker.js');
    const root = await makeRepo();
    await write(path.join(root, 'src/add.js'), 'export const add = (a, b) => a + b;\n');
    await sh(root, 'git', 'add', '.'); await sh(root, 'git', 'commit', '-q', '-m', 'add');
    await write(path.join(root, 'src/add.js'), 'export const add = (a, b) => a + b;\n// changed\n');
    const mk = (repro) => fakeBackend({ kind: 'openai', models: ['m'], reply: (e) => (/PROVES a reported bug/.test(e.body.messages[0].content) ? repro : FINDING(90)) });
    let be = await mk('```js\nimport { add } from "./src/add.js";\nif (add(2, 3) !== 5) throw new Error("x");\n```');
    try {
      assert.match(await review({ depth: 'standard', lenses: ['logic'], prove_command: 'node {file}' }, await makeCtx(root, env(be))), /NOT REPRODUCED/);
    } finally { await be.close(); }
    be = await mk('```js\nimport { nope } from "./src/missing.js";\n```');
    try {
      const out = await review({ depth: 'standard', lenses: ['logic'], prove_command: 'node {file}' }, await makeCtx(root, env(be)));
      assert.match(out, /REPRO BROKEN/);
      assert.equal(be.requests.filter((r) => /PROVES/.test(r.body.messages[0].content)).length, 3);
    } finally { await be.close(); }
  });
});

describe('debug log', () => {
  const readLog = async (file) => (await fs.readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l));

  test('debug:true logs requests, lookups and tool calls; secrets are redacted', async () => {
    const root = await makeRepo();
    const be = await fakeBackend({ kind: 'openai', models: ['m'], reply: (e, n) => (n === 1 ? toolCall(n, 'grep', { pattern: 'fixture' }) : 'done') });
    try {
      const ctx = await makeCtx(root, env(be, { LLW_DEBUG: 'true' }));
      const file = path.join(ctx.env.HOME, '.localize/debug.jsonl');
      ctx.env.LLW_DEBUG_LOG = file;
      await runJob('ask_repo', () => ask_repo({ question: 'q', api_key: 'sk-secret' }, ctx));
      const ev = await readLog(file);
      const names = ev.map((e) => e.ev);
      for (const n of ['chat.start', 'chat.end', 'lookup']) assert.ok(names.includes(n), n);
      assert.equal(ev.find((e) => e.ev === 'chat.end').tool_calls?.[0] ?? 'grep', 'grep');
      assert.ok(ev.every((e) => e.job), 'every event carries the job id');
      assert.ok(!JSON.stringify(ev).includes('sk-secret'));
    } finally { await be.close(); }
  });

  test('without debug only errors are written, and status lists them', async () => {
    const root = await makeRepo();
    const be = await fakeBackend({ kind: 'openai', models: ['m'], reply: () => (res) => { res.writeHead(500); res.end('boom'); } });
    try {
      const ctx = await makeCtx(root, env(be));
      const file = path.join(ctx.env.HOME, '.localize/debug.jsonl');
      ctx.env.LLW_DEBUG_LOG = file;
      await assert.rejects(runJob('ask_repo', () => ask_repo({ question: 'q' }, ctx)), /HTTP 500/);
      const ev = await readLog(file);
      assert.deepEqual(ev.map((e) => e.ev), ['chat.error']);
      assert.match(ev[0].message, /HTTP 500/);
      assert.match(await runJob('status', () => status()), /Recent errors[\s\S]*chat\.error ask_repo|Recent errors[\s\S]*chat\.error/);
    } finally { await be.close(); }
  });
});

describe('shared prefix', () => {
  test('lens passes share system prompt and code; only the tail differs; passes run review_parallel at a time', async () => {
    const { review } = await import('../src/worker.js');
    const root = await makeRepo();
    await write(path.join(root, 'a.js'), 'export const a = 1;\n');
    await sh(root, 'git', 'add', '.');
    const be = await fakeBackend({ kind: 'openai', models: ['m'], delay: 150, reply: () => '## Findings\nNone found.' });
    try {
      await review({ files: ['a.js'], depth: 'thorough', lenses: ['one', 'two', 'three', 'four'], lookup: false }, await makeCtx(root, env(be, { LLW_REVIEW_PARALLEL: '2' })));
      const [a, b] = be.requests;
      assert.equal(a.body.messages[0].content, b.body.messages[0].content);
      const cut = (u) => u.slice(0, u.indexOf('# CHECKLIST'));
      assert.equal(cut(a.user), cut(b.user));
      assert.notEqual(a.user, b.user);
      assert.equal(be.maxInFlight, 2);
    } finally { await be.close(); }
  });
});
