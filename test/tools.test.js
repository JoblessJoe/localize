import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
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
