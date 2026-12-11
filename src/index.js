#!/usr/bin/env node
// MCP server over stdio: newline-delimited JSON-RPC 2.0.
// Only protocol JSON goes to stdout; everything else goes to stderr.

import { readFileSync } from 'node:fs';
import readline from 'node:readline';
import { configure, offload, research, delegate, review, models, status, cancel, ask_repo, runJob, dlog, CONFIG_KEYS } from './worker.js';

console.log = console.error;

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// Shown to every MCP client on connect, so agents get the usage rules even without the plugin's skill or hooks.
const INSTRUCTIONS = [
  'localize runs a LOCAL model so big reading, reviews and lookups cost no cloud tokens.',
  '- Slow calls (review, research, delegate, ask_repo, big offload) take minutes: run them in a background subagent and keep working.',
  '- Run ONE localize call at a time: the local server has few slots, parallel calls only queue. Check `status`; stop with `cancel`.',
  '- Call `models` first and pass the best id as "model" (strongest for review).',
  '- review: pass checks:["<test cmd>","<lint cmd>"] so it starts from real failures; pass prove_command (e.g. "node --test {file}") to have findings reproduced by a test. Trust REPRODUCED first; findings are leads, confirm HIGH ones in the code.',
  '- Something failed or looks odd: `status` shows recent errors; details are in ~/.localize/debug.jsonl (set debug:true with configure for every request and lookup).',
  '- ask_repo answers code questions with file:line citations; open them before relying on the answer.',
].join('\n');

const TOOLS = [
  {
    name: 'offload',
    description: 'Read big output with the LOCAL model instead of reading it yourself: test runs, builds, logs, large files or diffs. '
      + 'It reads files and/or a command\'s output and answers your question. '
      + 'Only the short answer comes back, so large logs, files or diffs never enter your context. '
      + 'Good for: summarising a huge test log, finding where something is defined across big files, extracting numbers.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'The question to answer from the material.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Paths relative to the git root (or cwd outside a repo), or absolute paths inside the allow_dirs config.' },
        command: { type: 'string', description: 'Shell command whose stdout+stderr is the material (e.g. a test run).' },
        model: { type: 'string', description: 'Override the configured model for this call.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'research',
    description: 'Web lookup with the LOCAL model, instead of WebSearch/WebFetch: docs, current versions, facts from pages. '
      + 'Answers a question from the live web WITHOUT the pages entering your context. '
      + 'Searches SearXNG (or reads the "urls" you give), downloads the pages in full, has the LOCAL model answer '
      + 'with inline [n] citations, and returns only that answer plus the source list. '
      + 'Use it when the details on the pages matter. Slow by design: expect tens of seconds to minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The research question, in full.' },
        query: { type: 'string', description: 'Search query if it should differ from the question.' },
        urls: { type: 'array', items: { type: 'string' }, description: 'Read these pages instead of searching (no search_url needed).' },
        max_sources: { type: 'integer', minimum: 1, maximum: 10, description: 'Pages to read when searching (default from config).' },
        model: { type: 'string', description: 'Override the configured model for this call.' },
      },
      required: ['question'],
    },
  },
  {
    name: 'delegate',
    description: 'Implement a small function, helper or file with the LOCAL model: write the test first, then call this. '
      + 'The local model writes ONE file until YOUR test command passes, in an isolated git worktree. '
      + 'Returns only a PASS/FAIL verdict. Write the test first; the worker never sees test source, only parsed failures. '
      + 'Independent delegates can run in parallel. Read the diff before relying on the result.',
    inputSchema: {
      type: 'object',
      properties: {
        spec: { type: 'string', description: 'What the file must do. Resolve every ambiguity here.' },
        target_file: { type: 'string', description: 'File to create or modify: relative to the session dir, or absolute (its git repo is then used).' },
        test_command: { type: 'string', description: 'Shell command run in the worktree; exit 0 = pass.' },
        properties: {
          anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Invariants that must hold for every input, ideally one per gating test.',
        },
        context: { type: 'string', description: 'Exact API surface the file may use, verbatim (names, signatures, return shapes).' },
        test_files: { type: 'array', items: { type: 'string' }, description: 'Test files; the target may not be one of them.' },
        max_attempts: { type: 'integer', minimum: 1, maximum: 10, description: 'Generate/test rounds (default from config).' },
        model: { type: 'string', description: 'Override the configured model for this call.' },
        show_code: { type: 'boolean', description: 'Also return the code (default false: costs tokens).' },
        apply: { type: 'boolean', description: 'Copy the passing file into the checkout (default true).' },
      },
      required: ['spec', 'target_file', 'test_command'],
    },
  },
  {
    name: 'review',
    description: 'Thorough code review by the LOCAL model, using a fixed step-by-step protocol (scope, checklist inspection, evidence-backed findings, self-refutation). '
      + 'Give a free-text goal (bugs, speed, security, readability...): the checklist is planned for it and the code, and findings need evidence. '
      + 'Reviews your uncommitted changes (git diff vs HEAD), a branch (base:"main"), or whole files. Big diffs are split to fit the model. '
      + 'Use the strongest model for this (call models first). Findings are leads: confirm HIGH ones in the code. Slow: run it in a background subagent, not inline.',
    inputSchema: {
      type: 'object',
      properties: {
        base: { type: 'string', description: 'Git ref to diff against (default HEAD = uncommitted changes). E.g. "main".' },
        files: { type: 'array', items: { type: 'string' }, description: 'Review these whole files instead of a diff.' },
        goal: { type: 'string', description: 'What the review is for, in your own words, e.g. "find speed and memory improvements in the hot paths" or "check the auth change for security holes". Default: correctness bugs and security. The checklist is planned from the goal and the code.' },
        depth: { type: 'string', enum: ['auto', 'quick', 'standard', 'thorough', 'exhaustive'], description: 'How hard to review. auto (default) picks from size and risk. quick: 1 call, default checklist, for a few lines or a sanity check. standard: planned checklist, 1 call, for a normal change (<300 lines). thorough: one parallel pass per checklist item + verifier + lookup tools, for big, risky or pre-merge code (security, concurrency, money, data). exhaustive: thorough + xhigh effort + 16 lookups + a missed-issues sweep, only when asked or the stakes are high. Each level is several times slower than the last.' },
        lookup: { type: 'boolean', description: 'Let the model call read_file, grep and list_files (read-only) to follow callers and definitions. Default: on for thorough and exhaustive, off below.' },
        lenses: { type: 'array', items: { type: 'string' }, description: 'Optional: your own checklist items (skips planning), e.g. ["N+1 queries", "unbounded caches"].' },
        focus: { type: 'string', description: 'Optional extra concern, e.g. "auth and concurrency".' },
        min_confidence: { type: 'integer', minimum: 0, maximum: 100, description: 'Findings the model scores below this are hidden (listed by title only). Default 70; 0 shows all.' },
        checks: { type: 'array', items: { type: 'string' }, description: 'Shell commands run FIRST (e.g. ["npm test", "npm run lint"]); their failures are given to the reviewer as facts. Strongly recommended: a review that starts from real test and lint output is far more useful.' },
        prove_command: { type: 'string', description: 'Turns on proof: for the top HIGH/MEDIUM findings the model writes a repro test, run with this command ({file} = the test path, e.g. "node --test {file}", "pytest {file}"), in throwaway worktrees. Each finding is then marked REPRODUCED (and whether the base fails too: pre-existing) or NOT REPRODUCED. The command runs model-written test code, like delegate does.' },
        prove_ext: { type: 'string', description: 'File extension for repro tests (default mjs; e.g. "py", "test.ts").' },
        model: { type: 'string', description: 'Model id from the models tool.' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'], description: 'Reasoning effort, if the model supports it.' },
      },
    },
  },
  {
    name: 'models',
    description: 'List the models available on the configured backend(s): id, context size, loaded state, size, and the user\'s notes on when to use each. '
      + 'Call before review/research/delegate to choose the model that fits the task, then pass its id as "model".',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'status',
    description: 'What the local model calls are doing right now: per running call the model, elapsed time, tokens streamed, the tail of its thinking and answer, '
      + 'and how long since the last token. Call it in parallel with a long review/research/delegate, or from another agent, and judge yourself whether it is working.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'ask_repo',
    description: 'Ask a question about the codebase and let the LOCAL model find the answer: it searches and reads files itself (grep, read_file, list_files, read-only) and answers with file:line citations, '
      + 'so the files never enter your context. Good for "where is X handled", "how does Y flow", "what calls Z". Slow-ish: run it in the background. Open the cited lines before relying on them.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The question about the code, in full, with the names you know.' },
        steps: { type: 'integer', minimum: 1, maximum: 40, description: 'Max lookup rounds (default 16).' },
        model: { type: 'string', description: 'Model id from the models tool (default: review model).' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'], description: 'Reasoning effort, if the model supports it.' },
      },
      required: ['question'],
    },
  },
  {
    name: 'cancel',
    description: 'Stop running local-model calls: aborts their requests so the GPU is free again. No arguments: all running calls (except status/models/configure). '
      + '"id" (the job number shown by status): just that one. Use it when status shows a call is wrong, stuck or no longer needed.',
    inputSchema: { type: 'object', properties: { id: { type: 'integer', description: 'Job number from status.' } } },
  },
  {
    name: 'configure',
    description: 'Set up or change localize (backend URL, models, search, which tools to use automatically via auto_use). No arguments: effective config, where each value comes from, '
      + 'config file paths, detected backend API, reachability and the backend\'s model list. '
      + 'With {set, scope}: merge keys into the user or project config file (null removes a key). '
      + 'Changes apply on the next call without a restart. Call this first on a new machine.',
    inputSchema: {
      type: 'object',
      properties: {
        set: {
          type: 'object',
          description: `Keys to change. Valid keys: ${CONFIG_KEYS.join(', ')}.`,
        },
        scope: { type: 'string', enum: ['user', 'project'], description: 'Which file to write (default user).' },
        compact: { type: 'boolean', description: 'Short report: models, endpoint health and resolved models only.' },
      },
    },
  },
];

const HANDLERS = { offload, research, delegate, review, models, status, configure, cancel, ask_repo };

function projectDir() {
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

// Heartbeat while a tool runs. Clients that reset their timeout on progress
// (and Claude Code's idle timeout) then never cut off a long delegate/research.
const PROGRESS_INTERVAL_MS = 15000;

// Sends notifications/progress for the client's progressToken, if it sent one.
function progressReporter(token) {
  if (token === undefined || token === null) return { report: undefined, stop() {} };
  let progress = 0;
  let last = 'working';
  let stopped = false;
  const report = (message) => {
    if (stopped) return;
    if (message) last = message;
    send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: ++progress, message: last } });
  };
  const timer = setInterval(report, PROGRESS_INTERVAL_MS);
  timer.unref();
  return { report, stop() { stopped = true; clearInterval(timer); } };
}

async function callTool(params) {
  const handler = HANDLERS[params?.name];
  if (!handler) {
    return { content: [{ type: 'text', text: `Unknown tool "${params?.name}"` }], isError: true };
  }
  const progress = progressReporter(params._meta?.progressToken);
  try {
    const t0 = Date.now();
    const text = await runJob(params.name, async () => {
      dlog('tool.call', { tool: params.name, args: params.arguments });
      try {
        const out = await handler(params.arguments || {}, { cwd: projectDir(), progress: progress.report });
        dlog('tool.done', { tool: params.name, ms: Date.now() - t0, chars: out.length });
        return out;
      } catch (err) {
        dlog('tool.error', { tool: params.name, ms: Date.now() - t0, message: err.message, stack: String(err.stack).split('\n').slice(0, 6).join(' | '), args: params.arguments }, { force: !/Cancelled by/.test(err.message) });
        throw err;
      }
    });
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
  } finally {
    progress.stop();
  }
}

async function handle(msg) {
  const { method, params } = msg;
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'localize', version: VERSION },
        instructions: INSTRUCTIONS,
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call':
      return callTool(params);
    default: {
      const err = new Error(`Method not found: ${method}`);
      err.code = -32601;
      throw err;
    }
  }
}

function onLine(line) {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  // Notifications have no id and get no response.
  if (msg === null || typeof msg !== 'object' || msg.id === undefined || msg.id === null) return;
  // Not awaited: each request runs concurrently with the ones after it.
  handle(msg).then(
    (result) => send({ jsonrpc: '2.0', id: msg.id, result }),
    (err) => send({ jsonrpc: '2.0', id: msg.id, error: { code: Number.isInteger(err.code) ? err.code : -32603, message: err.message } }),
  );
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', onLine);
