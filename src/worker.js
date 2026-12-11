// Config, backend client, offload, research, delegate and the failure extractor.
// Node >= 18 standard library only.

import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import dns from 'node:dns';
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export const DEFAULTS = Object.freeze({
  base_url: 'http://localhost:11434',
  api: 'auto',
  api_key: '',
  headers: {},
  model: '',
  offload_model: '',
  delegate_model: '',
  research_model: '',
  review_model: '',
  answer_tokens: 8192,
  allow_dirs: [],
  endpoints: [],
  model_notes: {},
  search_url: '',
  research_sources: 3,
  page_timeout_ms: 30000,
  allow_private_urls: false,
  num_ctx: 32768,
  max_tokens: 8192,
  keep_alive: '',
  concurrency: 4,
  review_parallel: 2,
  timeout_ms: 600000,
  test_timeout_ms: 600000,
  max_attempts: 3,
  link_dirs: ['node_modules', '.venv', 'venv', 'vendor'],
  log_path: '~/.localize/runs.jsonl',
  debug: false,
  debug_log: '~/.localize/debug.jsonl',
  auto_use: ['offload', 'research'],
});

const MAX_ATTEMPTS_CAP = 10;

const KEY_TYPES = {
  base_url: 'string',
  api: 'api',
  api_key: 'string',
  headers: 'headers',
  model: 'string',
  offload_model: 'string',
  delegate_model: 'string',
  research_model: 'string',
  review_model: 'string',
  answer_tokens: 'int',
  allow_dirs: 'string[]',
  endpoints: 'string[]',
  model_notes: 'notes',
  search_url: 'string',
  research_sources: 'int',
  page_timeout_ms: 'int',
  allow_private_urls: 'bool',
  num_ctx: 'int',
  max_tokens: 'int',
  keep_alive: 'duration',
  concurrency: 'int',
  review_parallel: 'int',
  timeout_ms: 'int',
  test_timeout_ms: 'int',
  max_attempts: 'attempts',
  link_dirs: 'string[]',
  log_path: 'string',
  debug: 'bool',
  debug_log: 'string',
  auto_use: 'tools',
};

export const CONFIG_KEYS = Object.keys(DEFAULTS);

// Tools Claude may be told to use on its own (auto_use). configure is always available.
export const AUTO_TOOLS = ['offload', 'research', 'delegate'];

// Returns an error message, or null if the value is valid for the key.
export function validateValue(key, value) {
  const type = KEY_TYPES[key];
  if (!type) return `unknown key "${key}". Valid keys: ${CONFIG_KEYS.join(', ')}`;
  switch (type) {
    case 'string':
      return typeof value === 'string' ? null : `${key} must be a string`;
    case 'api':
      return ['auto', 'ollama', 'openai'].includes(value) ? null : `${key} must be "auto", "ollama" or "openai"`;
    case 'int':
      return Number.isInteger(value) && value > 0 ? null : `${key} must be a positive integer`;
    case 'attempts':
      return Number.isInteger(value) && value >= 1 && value <= MAX_ATTEMPTS_CAP
        ? null
        : `${key} must be an integer from 1 to ${MAX_ATTEMPTS_CAP}`;
    case 'string[]':
      return Array.isArray(value) && value.every((v) => typeof v === 'string')
        ? null
        : `${key} must be an array of strings`;
    case 'bool':
      return typeof value === 'boolean' ? null : `${key} must be true or false`;
    case 'tools':
      return Array.isArray(value) && value.every((v) => AUTO_TOOLS.includes(v))
        ? null
        : `${key} must be an array of tool names from: ${AUTO_TOOLS.join(', ')}`;
    case 'duration':
      // Ollama's keep_alive: seconds as a number (negative = forever), a Go duration
      // string like "30m", or "" to leave the server default.
      return Number.isInteger(value) || value === '' || (typeof value === 'string' && GO_DURATION.test(value))
        ? null
        : `${key} must be an integer number of seconds, a duration like "30m", or ""`;
    case 'notes':
      return value && typeof value === 'object' && !Array.isArray(value)
        && Object.values(value).every((v) => typeof v === 'string')
        ? null
        : `${key} must be an object of {"model-id": "when to use it"} strings`;
    case 'headers':
      return value && typeof value === 'object' && !Array.isArray(value)
        && Object.entries(value).every(([k, v]) => HEADER_NAME.test(k) && typeof v === 'string')
        ? null
        : `${key} must be an object of {"Header-Name": "value"} strings`;
  }
  return null;
}

const GO_DURATION = /^-?(\d+(\.\d+)?(ns|us|µs|ms|s|m|h))+$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

// Env values are strings; returns the typed value, undefined to ignore an empty
// value, or the raw string so validation reports it.
function parseEnvValue(key, raw) {
  const type = KEY_TYPES[key];
  const t = raw.trim();
  switch (type) {
    case 'int':
    case 'attempts':
      if (t === '') return undefined;
      return /^\d+$/.test(t) ? Number(t) : raw;
    case 'bool':
      if (t === '') return undefined;
      if (/^(true|1|yes|on)$/i.test(t)) return true;
      if (/^(false|0|no|off)$/i.test(t)) return false;
      return raw;
    case 'duration':
      return /^-?\d+$/.test(t) ? Number(t) : t;
    case 'headers':
    case 'notes':
      if (t === '') return {};
      try { return JSON.parse(t); } catch { return raw; }
    case 'string[]':
    case 'tools':
      if (t.startsWith('[')) {
        try { return JSON.parse(t); } catch { return raw; }
      }
      return t === '' ? [] : t.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return raw;
}

function homeDir(env) {
  return env.HOME || os.homedir();
}

export function userConfigPath(env = process.env) {
  const base = env.XDG_CONFIG_HOME || path.join(homeDir(env), '.config');
  return withLegacy(path.join(base, 'localize', 'config.json'), path.join(base, 'local-llm-worker', 'config.json'));
}

export function projectConfigPath(root) {
  return withLegacy(path.join(root, '.localize.json'), path.join(root, '.local-llm-worker.json'));
}

// Renamed from local-llm-worker: keep reading (and writing) an existing old-name file.
function withLegacy(current, legacy) {
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

function expandHome(p, env) {
  if (p === '~') return homeDir(env);
  if (p.startsWith('~/')) return path.join(homeDir(env), p.slice(2));
  return p;
}

async function readJsonFile(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (text.trim() === '') return {};
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON in ${file}: ${err.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${file} must contain a JSON object`);
  }
  return data;
}

// Git root of cwd, or null if cwd is not inside a work tree. Native separators
// (git prints C:/x on Windows).
export async function gitRoot(cwd) {
  const r = await run('git', ['rev-parse', '--show-toplevel'], { cwd });
  if (r.code !== 0) return null;
  const root = r.stdout.trim();
  return root ? path.resolve(root) : null;
}

// Reads all layers. Called on every tool call, so edits apply without a restart.
export async function loadConfig(ctx = {}) {
  const env = ctx.env || process.env;
  const cwd = ctx.cwd || process.cwd();
  const root = (await gitRoot(cwd)) || cwd;
  const files = { user: userConfigPath(env), project: projectConfigPath(root) };

  const config = { ...DEFAULTS, link_dirs: [...DEFAULTS.link_dirs], auto_use: [...DEFAULTS.auto_use], endpoints: [], allow_dirs: [], headers: {}, model_notes: {} };
  const sources = Object.fromEntries(CONFIG_KEYS.map((k) => [k, 'default']));
  const warnings = [];

  for (const layer of ['user', 'project']) {
    const data = await readJsonFile(files[layer]);
    if (!data) continue;
    for (const [key, value] of Object.entries(data)) {
      const err = validateValue(key, value);
      if (err) {
        warnings.push(`${files[layer]}: ignored ${err}`);
        continue;
      }
      config[key] = value;
      sources[key] = layer;
    }
  }

  for (const key of CONFIG_KEYS) {
    const name = `LLW_${key.toUpperCase()}`;
    if (env[name] === undefined) continue;
    const value = parseEnvValue(key, env[name]);
    if (value === undefined) continue;
    const err = validateValue(key, value);
    if (err) {
      warnings.push(`${name}: ignored ${err}`);
      continue;
    }
    config[key] = value;
    sources[key] = `env ${name}`;
  }

  // The plugin's keychain-backed api_key (userConfig), passed in by .mcp.json. It only
  // fills a key no other layer set; an unset option may arrive empty or unexpanded.
  const pluginKey = env.LLW_PLUGIN_API_KEY;
  if (!config.api_key && pluginKey && !pluginKey.startsWith('${')) {
    config.api_key = pluginKey;
    sources.api_key = 'plugin settings (keychain)';
  }

  config.base_url = normalizeBaseUrl(config.base_url);
  config.endpoints = config.endpoints.map(normalizeBaseUrl);
  config.allow_dirs = config.allow_dirs.map((d) => expandHome(d, env));
  config.search_url = config.search_url.replace(/\/+$/, '');
  config.log_path = config.log_path ? expandHome(config.log_path, env) : '';
  config.debug_log = config.debug_log ? expandHome(config.debug_log, env) : '';
  dbg.on = config.debug === true; dbg.file = config.debug_log;
  return { config, sources, files, warnings, root };
}

export function normalizeBaseUrl(url) {
  let u = String(url).trim().replace(/\/+$/, '');
  if (u.endsWith('/v1')) u = u.slice(0, -3).replace(/\/+$/, '');
  return u;
}

// Merges `set` into the user or project file. A null value removes the key.
export async function writeConfig(set, scope, ctx = {}) {
  if (!set || typeof set !== 'object' || Array.isArray(set)) {
    throw new Error('"set" must be an object of {key: value}');
  }
  if (scope !== 'user' && scope !== 'project') {
    throw new Error('"scope" must be "user" or "project"');
  }
  for (const [key, value] of Object.entries(set)) {
    if (!KEY_TYPES[key]) throw new Error(`Unknown key "${key}". Valid keys: ${CONFIG_KEYS.join(', ')}`);
    if (value === null) continue;
    const err = validateValue(key, value);
    if (err) throw new Error(err);
  }
  const { files } = await loadConfig(ctx);
  const file = files[scope];
  const data = (await readJsonFile(file)) || {};
  for (const [key, value] of Object.entries(set)) {
    if (value === null) delete data[key];
    else data[key] = value;
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n');
  await fs.rename(tmp, file);
  return file;
}

// ---------------------------------------------------------------------------
// Processes (always async: execSync would block every other request)
// ---------------------------------------------------------------------------

const MAX_OUTPUT_CHARS = 32 * 1024 * 1024;

export function run(cmd, args, { cwd, timeout, env } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout, stderr: err.message });
      return;
    }
    const timer = timeout ? setTimeout(() => child.kill('SIGKILL'), timeout) : null;
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + err.message });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

// How to run a shell command line on this platform. POSIX: sh in its own
// process group, so a timeout can kill the whole tree. Windows: cmd.exe the way
// Node's `shell: true` calls it; the tree is killed with taskkill instead.
export function shellCommand(command, platform = process.platform) {
  if (platform === 'win32') {
    return {
      file: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${command}"`],
      options: { windowsVerbatimArguments: true, windowsHide: true, detached: false },
    };
  }
  return { file: '/bin/sh', args: ['-c', command], options: { detached: true } };
}

export function linkType(platform = process.platform) {
  // Junctions need no symlink privilege on Windows; the type is ignored elsewhere.
  return platform === 'win32' ? 'junction' : 'dir';
}

function killTree(child, platform = process.platform) {
  if (platform === 'win32') {
    const k = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    k.on('error', () => child.kill('SIGKILL'));
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
}

// A killed tree whose escaped descendant still holds the pipes would never
// emit 'close'; stop waiting this long after the kill.
const KILL_GRACE_MS = 5000;

// Runs a shell command line, interleaving stdout and stderr. Kills the whole
// process tree on timeout.
export function runShell(command, { cwd, timeout } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    // Set when we run inside `node --test`; it would switch a nested
    // `node --test` to the binary child protocol instead of TAP.
    delete env.NODE_TEST_CONTEXT;
    let output = '';
    let timedOut = false;
    let done = false;
    let grace = null;
    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      resolve(result);
    };
    const { file, args, options } = shellCommand(command);
    let child;
    try {
      child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], ...options });
    } catch (err) {
      resolve({ code: -1, output: err.message, timedOut });
      return;
    }
    const onData = (d) => { if (output.length < MAX_OUTPUT_CHARS) output += d; };
    child.stdout.setEncoding('utf8').on('data', onData);
    child.stderr.setEncoding('utf8').on('data', onData);
    const timer = timeout
      ? setTimeout(() => {
        timedOut = true;
        killTree(child);
        grace = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish({ code: -1, output, timedOut });
        }, KILL_GRACE_MS);
      }, timeout)
      : null;
    child.on('error', (err) => finish({ code: -1, output: output + err.message, timedOut }));
    child.on('close', (code) => finish({ code: code ?? -1, output, timedOut }));
  });
}

async function git(args, cwd) {
  const r = await run('git', args, { cwd });
  if (r.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
  }
  return r.stdout;
}

// ---------------------------------------------------------------------------
// Backend client
// ---------------------------------------------------------------------------

function authHeaders(config) {
  const h = { 'content-type': 'application/json', ...(config.headers || {}) };
  if (config.api_key) h.authorization = `Bearer ${config.api_key}`;
  return h;
}

// Secrets never leave in an error message, even if a gateway echoes them back.
function redact(text, config) {
  let out = String(text);
  const secrets = [config.api_key, ...Object.values(config.headers || {})].filter((v) => v && v.length >= 4);
  for (const secret of secrets) out = out.split(secret).join('(redacted)');
  return out;
}

async function redacting(config, fn) {
  try {
    return await fn();
  } catch (err) {
    err.message = redact(err.message, config);
    throw err;
  }
}

async function fetchWithTimeout(url, init, ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } catch (err) {
    if (ac.signal.aborted) throw new Error(`timed out after ${ms} ms`);
    throw new Error(err.cause?.message || err.message);
  } finally {
    clearTimeout(timer);
  }
}

const PROBE_TIMEOUT_MS = 5000;
const apiCache = new Map();

// Resolves "auto" by probing GET /api/version: answers → ollama, else openai.
export async function detectApi(config) {
  if (config.api && config.api !== 'auto') return config.api;
  const cached = apiCache.get(config.base_url);
  if (cached) return cached;
  let res;
  try {
    res = await fetchWithTimeout(`${config.base_url}/api/version`, { headers: authHeaders(config) }, PROBE_TIMEOUT_MS);
  } catch {
    return 'openai'; // unreachable: don't cache, the real request reports the error
  }
  let api = 'openai';
  if (res.ok) {
    try {
      const body = await res.json();
      if (body && typeof body.version === 'string') api = 'ollama';
    } catch { /* not ollama */ }
  }
  apiCache.set(config.base_url, api);
  return api;
}

export function listModels(config, api) {
  return redacting(config, () => listModelsRaw(config, api));
}

async function listModelsRaw(config, api) {
  const url = api === 'ollama' ? `${config.base_url}/api/tags` : `${config.base_url}/v1/models`;
  let res;
  try {
    res = await fetchWithTimeout(url, { headers: authHeaders(config) }, Math.min(config.timeout_ms, 30000));
  } catch (err) {
    throw new Error(`Cannot reach backend at GET ${url}: ${err.message}`);
  }
  if (!res.ok) {
    throw new Error(`GET ${url} returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const body = await res.json();
  if (api === 'ollama') return (body.models || []).map((m) => m.name || m.model).filter(Boolean);
  return (body.data || []).map((m) => m.id).filter(Boolean);
}

// Explicit override → per-tool model → model → the backend's only model.
export async function resolveModel(config, api, tool, override) {
  const explicit = override || config[`${tool}_model`] || config.model;
  if (explicit) return explicit;
  const models = await listModels(config, api);
  if (models.length === 1) return models[0];
  if (models.length === 0) {
    throw new Error(`No model configured and the backend at ${config.base_url} lists no models. `
      + 'Pull or load a model, then call configure with {set:{model:"<name>"}}.');
  }
  throw new Error(`No model configured and the backend at ${config.base_url} lists ${models.length} models: `
    + `${models.join(', ')}. Call configure with {set:{model:"<name>"}} (or offload_model / delegate_model) to pick one.`);
}

// Picks the model for a tool and points config.base_url at the endpoint serving it
// (base_url first, then config.endpoints). Mutates config; returns {api, model}.
export async function pickBackend(config, tool, override) {
  const explicit = override || config[`${tool}_model`] || config.model;
  if (explicit && config.endpoints.length) {
    for (const url of [config.base_url, ...config.endpoints]) {
      const probe = { ...config, base_url: url };
      try {
        const api = await detectApi(probe);
        if ((await listModels(probe, api)).includes(explicit)) { config.base_url = url; return { api, model: explicit }; }
      } catch { /* endpoint down: try the next */ }
    }
  }
  const api = await detectApi(config);
  return { api, model: await resolveModel(config, api, tool, override) };
}

// Per-process limit on in-flight LLM requests. Read from config on each
// acquire so a changed value applies immediately.
let inFlight = 0;
const waiters = [];

async function acquireSlot(limit) {
  while (inFlight >= limit) await new Promise((r) => waiters.push(r));
  inFlight++;
}

function releaseSlot() {
  inFlight--;
  const next = waiters.shift();
  if (next) next();
}

export function stripThink(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^[\s\S]*?<\/think>/i, '') // opening tag consumed by a chat template
    .replace(/^\s*<think>[\s\S]*$/i, '') // opened but never closed: all reasoning, no answer
    .trim();
}

// One non-streaming chat request. Returns {content, in_tok, out_tok, truncated, warning}.
export function chat(opts) {
  return redacting(opts.config, () => chatRaw(opts));
}

// A job is one tool call. Its model requests register in job.runs, so cancel can stop them.
const jobStore = new AsyncLocalStorage();
const jobs = new Map();
let jobSeq = 0;

// Progress text for the status tool, e.g. "3/9 lens passes done".
export function jobNote(text) { const j = jobStore.getStore(); if (j) j.note = text; }

export function runJob(tool, fn) {
  const job = { id: ++jobSeq, tool, started: Date.now(), cancelled: false, runs: new Set() };
  jobs.set(job.id, job);
  return jobStore.run(job, async () => {
    try { return await fn(job); } finally { jobs.delete(job.id); }
  });
}

const CANCELLED = 'Cancelled by the cancel tool';
const checkCancel = () => { if (jobStore.getStore()?.cancelled) throw new Error(CANCELLED); };

// Live registry of model requests, read by the status tool.
const activeRuns = new Map();
const recentRuns = [];
let runSeq = 0;
const TAIL = 800;

// One streamed line (SSE "data: {...}" or NDJSON) -> {content, thinking, stop, inTok, outTok, seen}.
function deltaOf(obj, ollama) {
  if (ollama) {
    const m = obj?.message || {};
    return {
      content: typeof m.content === 'string' ? m.content : '', thinking: typeof m.thinking === 'string' ? m.thinking : '',
      stop: obj?.done_reason || (obj?.done ? 'stop' : undefined),
      inTok: obj?.prompt_eval_count, outTok: obj?.eval_count, tools: m.tool_calls, seen: typeof m.content === 'string' || !!m.tool_calls,
    };
  }
  const c = obj?.choices?.[0] || {};
  const d = c.delta || c.message || {};
  const think = d.reasoning_content ?? d.reasoning;
  return {
    content: typeof d.content === 'string' ? d.content : '', thinking: typeof think === 'string' ? think : '',
    stop: c.finish_reason || undefined, inTok: obj?.usage?.prompt_tokens, outTok: obj?.usage?.completion_tokens,
    tools: d.tool_calls, seen: typeof d.content === 'string' || typeof think === 'string' || !!c.finish_reason || !!d.tool_calls,
  };
}

function* jsonLines(text) {
  for (let line of text.split('\n')) {
    line = line.trim();
    if (line.startsWith('data:')) line = line.slice(5).trim();
    if (!line || line === '[DONE]' || !line.startsWith('{')) continue;
    try { yield JSON.parse(line); } catch { /* partial or non-JSON line */ }
  }
}

// Whole response body (one JSON object, SSE or NDJSON) -> merged result.
function assemble(body, ollama) {
  let objs;
  try { objs = [JSON.parse(body)]; } catch { objs = [...jsonLines(body)]; }
  const r = { content: '', thinking: '', stop: undefined, inTok: 0, outTok: 0, seen: false, parsed: objs.length, tool_calls: [] };
  const acc = [];
  for (const o of objs) {
    const d = deltaOf(o, ollama);
    for (const [i, tc] of (Array.isArray(d.tools) ? d.tools : []).entries()) {
      const slot = ollama ? acc.length : (tc.index ?? i);
      const a = (acc[slot] ||= { id: '', name: '', args: '' });
      a.id ||= tc.id || '';
      if (tc.function?.name && !a.name) a.name = tc.function.name;
      const raw = tc.function?.arguments;
      a.args += typeof raw === 'string' ? raw : raw ? JSON.stringify(raw) : '';
    }
    r.content += d.content; r.thinking += d.thinking; r.seen ||= d.seen;
    r.stop = d.stop || r.stop; r.inTok = d.inTok || r.inTok; r.outTok = d.outTok || r.outTok;
  }
  r.tool_calls = acc.filter((a) => a?.name).map((a, i) => {
    let args = {};
    try { args = a.args ? JSON.parse(a.args) : {}; } catch { /* bad arguments: the tool reports it */ }
    return { id: a.id || `call_${i}`, name: a.name, args };
  });
  return r;
}

async function chatRaw({ config, api, model, messages, temperature, tool = 'chat', effort, tools }) {
  checkCancel();
  const job = jobStore.getStore();
  const ollama = api === 'ollama';
  const url = ollama ? `${config.base_url}/api/chat` : `${config.base_url}/v1/chat/completions`;
  // Streamed, so the status tool can show progress. An explicit output limit on both APIs:
  // some servers default to a short one and would cut code off silently.
  const body = ollama
    ? { model, messages, stream: true, options: { temperature, num_ctx: config.num_ctx, num_predict: config.max_tokens } }
    : { model, messages, temperature, max_tokens: config.max_tokens, stream: true, stream_options: { include_usage: true } };
  if (ollama && config.keep_alive !== '' && config.keep_alive !== undefined) body.keep_alive = config.keep_alive;
  if (tools?.length) body.tools = tools;
  if (effort) { if (ollama) body.think = effort; else body.reasoning_effort = effort; }

  const run = { id: ++runSeq, tool, model, base_url: config.base_url, started: Date.now(), job: job?.id, state: 'queued', limit: config.concurrency, lastTokenAt: 0, tokens: 0, thinking: '', answer: '' };
  activeRuns.set(run.id, run);
  job?.runs.add(run);
  dlog('chat.start', { run: run.id, tool, model, url, msgs: messages.length, chars: messages.reduce((n, m) => n + (m.content?.length || 0), 0), tools: tools?.length || 0, effort, max_tokens: config.max_tokens });
  const finishRun = (state) => {
    run.state = state; run.ended = Date.now(); activeRuns.delete(run.id); job?.runs.delete(run);
    recentRuns.unshift(run); recentRuns.length = Math.min(recentRuns.length, 5);
  };

  let pending = '';
  const onChunk = (buf) => {
    pending += buf.toString('utf8');
    const cut = pending.lastIndexOf('\n');
    if (cut < 0) return;
    const ready = pending.slice(0, cut);
    pending = pending.slice(cut + 1);
    for (const o of jsonLines(ready)) {
      const d = deltaOf(o, ollama);
      if (!d.content && !d.thinking) continue;
      run.tokens++; run.lastTokenAt = Date.now();
      run.state = d.content ? 'answering' : 'thinking';
      run.thinking = (run.thinking + d.thinking).slice(-TAIL);
      run.answer = (run.answer + d.content).slice(-TAIL);
    }
  };

  let data;
  try {
    await acquireSlot(config.concurrency);
    run.state = 'prefill';
    run.promptTok = messages.reduce((n, m) => n + estimateTokens(m.content || ''), 0);
    run.sent = Date.now();
    try {
      checkCancel();
      let text;
      try {
        // Timer starts only now, after a slot was acquired. It covers the body too.
        text = await fetchText(url, { method: 'POST', headers: authHeaders(config), body: JSON.stringify(body), onChunk, onReq: (req) => { run.cancel = () => req.destroy(new Error('cancelled')); } }, config.timeout_ms);
      } catch (err) {
        if (job?.cancelled) throw new Error(CANCELLED);
        throw new Error(`Backend request failed: POST ${url} (model "${model}"): ${err.message}`);
      }
      if (!text.ok) {
        let hint = '';
        if (text.status === 400 && /max_tokens|context length|maximum context|too long/i.test(text.body)) {
          hint = ` (if the prompt plus max_tokens ${config.max_tokens} exceeds the model's context, lower max_tokens)`;
        }
        throw new Error(`Backend error: POST ${url} (model "${model}") returned HTTP ${text.status}: ${text.body.slice(0, 500)}${hint}`);
      }
      data = assemble(text.body, ollama);
      if (!data.parsed) throw new Error(`Backend error: POST ${url} (model "${model}") returned non-JSON: ${text.body.slice(0, 300)}`);
      if (!data.seen && !data.content && !data.thinking) {
        throw new Error(`Backend error: POST ${url} (model "${model}") returned no message content: ${text.body.slice(0, 300)}`);
      }
    } finally {
      releaseSlot();
    }
  } catch (err) {
    dlog('chat.error', { run: run.id, tool, model, url, state: run.state, ms: Date.now() - run.started, tokens: run.tokens, message: err.message, answer_tail: run.answer.slice(-200), thinking_tail: run.thinking.slice(-200) }, { force: !/Cancelled by/.test(err.message) });
    finishRun('failed');
    throw err;
  }
  finishRun(data.tool_calls?.length ? `done (asked for ${data.tool_calls.map((c) => c.name).join(', ')}; the pass continues in a new call)` : 'done');

  const content = data.content;
  const inTok = data.inTok;
  const outTok = data.outTok || run.tokens;
  const stop = data.stop;
  const warnings = [];
  // Some backends (Ollama) silently drop part of a prompt that doesn't fit next to
  // max_tokens. Compare what was read with a rough estimate of what was sent.
  const sentTok = messages.reduce((n, m) => n + estimateTokens(m.content), 0);
  if (sentTok > 2000 && inTok > 0 && inTok < 0.7 * sentTok) {
    warnings.push(`Warning: about ${sentTok} tokens were sent but the model read only ${inTok}; `
      + 'the backend truncated the input, so the answer may miss it. Send less material, or raise num_ctx.');
  } else if (ollama && inTok >= 0.95 * config.num_ctx) {
    warnings.push(`Warning: the prompt used ${inTok} of num_ctx ${config.num_ctx} tokens; `
      + 'input was probably truncated. Raise num_ctx or send less material.');
  }
  const truncated = stop === 'length';
  dlog('chat.end', { run: run.id, tool, ms: Date.now() - run.started, in_tok: inTok, out_tok: outTok, stop, truncated, tool_calls: data.tool_calls?.map((c) => c.name), answer_head: content.slice(0, 200), thinking_chars: data.thinking?.length || 0, warning: warnings.join(' | ') });
  if (truncated) {
    const key = config.capKey || 'max_tokens';
    warnings.push(`Warning: the model's output was cut off at ${key} (${config.max_tokens}). `
      + `Raise ${key} with configure${key === 'answer_tokens' ? ' (thinking models spend it on reasoning before the answer)' : ''}, or ask for less.`);
  }
  return { content: stripThink(content), in_tok: inTok, out_tok: outTok, truncated, warning: warnings.join('\n'), tool_calls: data.tool_calls };
}

// POST/GET with one timeout over headers and body. Uses node:http, not fetch:
// fetch (undici) aborts any response whose headers take over 300 s, and a
// non-streamed answer from a slow, thinking or queued model sends its headers
// only when it is done. Here only our own timeout applies. A reset mid-body is
// a request failure. Returns {ok, status, body}.
function fetchText(url, { method = 'GET', headers = {}, body, onChunk, onReq } = {}, ms) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new Error(`invalid URL ${url}`)); }
    const lib = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
    if (!lib) return reject(new Error(`unsupported protocol ${u.protocol}`));
    const payload = body === undefined ? undefined : Buffer.from(body);
    const req = lib.request(u, {
      method,
      headers: payload ? { ...headers, 'content-length': payload.length } : headers,
    });
    onReq?.(req);
    let done = false;
    const finish = (fn, arg) => { if (!done) { done = true; clearTimeout(timer); fn(arg); } };
    const timer = setTimeout(() => {
      req.destroy();
      finish(reject, new Error(`timed out after ${ms} ms`));
    }, ms);
    req.on('error', (err) => finish(reject, new Error(err.message || err.code || 'request failed')));
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => { chunks.push(c); onChunk?.(c); });
      res.on('error', (err) => finish(reject, new Error(err.message || 'response error')));
      res.on('close', () => {
        if (!res.complete) return finish(reject, new Error('connection closed mid-response'));
        finish(resolve, {
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.end(payload);
  });
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

// Debug log (JSONL, one event per line). Errors are always written; everything else only when
// config.debug is true. Read it with: tail -f ~/.localize/debug.jsonl | jq -c .
const dbg = { on: false, file: '' };
const recentErrors = [];
const DEBUG_MAX_BYTES = 5 * 1024 * 1024;
const clip = (v, n = 400) => {
  if (typeof v === 'string') return v.length > n ? `${v.slice(0, n)}…(${v.length} chars)` : v;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => clip(x, n));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /key|token|secret|auth/i.test(k) && typeof x === 'string' ? '[redacted]' : clip(x, n)]));
  return v;
};

export function dlog(ev, data = {}, { force = false } = {}) {
  if (force) {
    recentErrors.unshift({ ts: Date.now(), ev, ...data });
    recentErrors.length = Math.min(recentErrors.length, 5);
  }
  if (!dbg.file || !(dbg.on || force)) return;
  try {
    mkdirSync(path.dirname(dbg.file), { recursive: true });
    try { if (statSync(dbg.file).size > DEBUG_MAX_BYTES) renameSync(dbg.file, `${dbg.file}.1`); } catch { /* no file yet */ }
    appendFileSync(dbg.file, `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, job: jobStore.getStore()?.id, ev, ...clip(data) })}\n`);
  } catch { /* logging must never break a call */ }
}

async function logRun(config, entry) {
  if (!config.log_path) return;
  try {
    await fs.mkdir(path.dirname(config.log_path), { recursive: true });
    await fs.appendFile(config.log_path, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch (err) {
    process.stderr.write(`localize: cannot write log ${config.log_path}: ${err.message}\n`);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Resolves rel inside root; throws if it escapes.
export function jail(root, rel) {
  if (typeof rel !== 'string' || rel === '') throw new Error('Path must be a non-empty string');
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error(`Path "${rel}" resolves outside the project root ${root}`);
  }
  return abs;
}

// Like jail, but also follows symlinks: a link inside the root that points out
// of it is refused. Works for paths that do not exist yet.
// Read access: the project root, or a directory listed in allow_dirs (never for writes).
async function resolveReadable(root, rel, config) {
  try {
    return await jailReal(root, rel);
  } catch (err) {
    const real = await fs.realpath(path.resolve(root, expandHome(String(rel), process.env))).catch(() => null);
    for (const dir of config.allow_dirs || []) {
      const base = await realpathOr(dir);
      if (real && (real === base || real.startsWith(base + path.sep))) return real;
    }
    const dirs = config.allow_dirs?.length ? ` or absolute inside: ${config.allow_dirs.join(', ')}` : '';
    throw new Error(`${err.message}. Readable: paths under ${root}${dirs}. Use an absolute path for allowed directories; add more with configure allow_dirs.`);
  }
}

export async function jailReal(root, rel) {
  const abs = jail(root, rel);
  const realRoot = await realpathOr(root);
  let existing = abs;
  let real;
  for (;;) {
    try {
      real = await fs.realpath(existing);
      break;
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
      const up = path.dirname(existing);
      if (up === existing) { real = existing; break; }
      existing = up;
    }
  }
  const resolved = path.join(real, path.relative(existing, abs));
  const inside = (a, b) => (process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase() || a.toLowerCase().startsWith(b.toLowerCase() + path.sep)
    : a === b || a.startsWith(b + path.sep));
  if (!inside(resolved, realRoot)) {
    throw new Error(`Path "${rel}" resolves outside the project root ${root} (through a symlink)`);
  }
  return abs;
}

// Decodes bytes as text: the charset if given, else UTF-8, falling back to
// Windows-1252 for bytes that are not valid UTF-8.
const CP1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';
const LATIN = /^(iso-?8859-?1|iso_8859-1|latin-?1|l1|cp1252|windows-1252|x-cp1252|us-ascii|ascii|cp819|ibm819)$/i;

function decodeCp1252(bytes) {
  let out = '';
  for (const b of bytes) out += b >= 0x80 && b <= 0x9f ? CP1252[b - 0x80] : String.fromCharCode(b);
  return out;
}

export function decodeText(bytes, charset) {
  // WHATWG treats all the Latin-1 labels as Windows-1252; Node's TextDecoder
  // does not map 0x80-0x9f, so do it here.
  if (charset && LATIN.test(charset)) return decodeCp1252(bytes);
  if (charset && !/^utf-?8$/i.test(charset)) {
    try { return new TextDecoder(charset).decode(bytes); } catch { /* unknown label: sniff */ }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return decodeCp1252(bytes);
  }
}

async function exists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function hashFile(p) {
  try {
    return createHash('sha256').update(await fs.readFile(p)).digest('hex');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

const toPosix = (p) => p.split(path.sep).join('/');

function seconds(ms) {
  return (ms / 1000).toFixed(1);
}

// offload/research answers are capped (answer_tokens) so the reply doesn't eat the context the
// material needs. Thinking models spend this budget on reasoning first: raise answer_tokens for them.
export function answerConfig(config) {
  return { ...config, max_tokens: Math.min(config.max_tokens, config.answer_tokens), capKey: config.answer_tokens < config.max_tokens ? 'answer_tokens' : 'max_tokens' };
}

// Rough token count. Common tokenizers (Qwen, Llama 3) split numbers into single
// digits, so a timestamped log runs ~1.8 chars/token while prose runs ~3.5-4. A fixed
// ratio can't serve both: at 3 chars/token, a 74k-char log was really 41k tokens and
// Ollama silently kept only half of the prompt.
export function estimateTokens(text) {
  const digits = (String(text).match(/\d/g) || []).length;
  return Math.ceil(digits + (text.length - digits) / 3.5);
}

// Characters of `text` that fit next to the reply: num_ctx minus max_tokens and room
// for the prompt frame, with a 10 % margin for estimation error.
export function inputCharBudget(config, text) {
  const tokens = Math.max(0, (config.num_ctx - config.max_tokens - 1024) * 0.9);
  const charsPerToken = text.length ? text.length / Math.max(1, estimateTokens(text)) : 3.5;
  return Math.max(1000, Math.floor(tokens * charsPerToken));
}

function cutMiddle(text, budget) {
  if (text.length <= budget) return { text, cut: 0, total: text.length };
  const half = Math.floor(budget / 2);
  const cut = text.length - 2 * half;
  return {
    text: `${text.slice(0, half)}\n\n[... ${cut} characters omitted from the middle ...]\n\n${text.slice(-half)}`,
    cut,
    total: text.length,
  };
}

// Longest fenced block if there are fences, else the raw text.
export function extractCode(text) {
  const blocks = [];
  const re = /```[^\n`]*\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(text))) blocks.push(m[1]);
  let code = blocks.length ? blocks.reduce((a, b) => (b.length > a.length ? b : a)) : text.trim();
  if (!code.endsWith('\n')) code += '\n';
  return code;
}

// ---------------------------------------------------------------------------
// Failure extractor
// ---------------------------------------------------------------------------

const FAILURE_CAP = 1500;
const TAP_DROP = /^(---|duration_ms:|type:|location:|failureType:)/;
const TAP_SUMMARY = /^#\s*(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/;
const GENERIC_MATCH = /FAIL|FAILED|Error|assert|Expected|Received|Traceback|panicked|^E /;

function capText(text, cap) {
  return text.length <= cap ? text : `${text.slice(0, cap)}\n[... truncated]`;
}

function indentOf(line) {
  return line.length - line.trimStart().length;
}

function extractTap(lines) {
  const entries = [];
  let crashed = false;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)not ok \d+(?: -)?\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const body = [];
    let skipIndent = -1;
    let subtestsOnly = false;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      const t = line.trim();
      if (t === '...' || /^\s*(not )?ok \d+/.test(line) || /^\s*# Subtest:/.test(line)) break;
      if (skipIndent >= 0) {
        if (t === '' || indentOf(line) > skipIndent) continue;
        skipIndent = -1;
      }
      if (/^stack:/.test(t)) { skipIndent = indentOf(line); continue; }
      if (/^failureType:\s*'?subtestsFailed/.test(t)) subtestsOnly = true;
      if (/^exitCode:/.test(t)) crashed = true;
      if (TAP_DROP.test(t)) continue;
      if (t === '') continue;
      body.push(line.slice(Math.min(indentOf(line), m[1].length + 2)));
    }
    // A suite failing only because a child failed adds nothing.
    if (!subtestsOnly) entries.push([`FAILED: ${m[2]}`, ...body].join('\n'));
  }
  if (!entries.length) return '';
  let out = entries.join('\n\n');
  if (crashed) {
    // The file never ran its tests; the reason is in the diagnostics.
    const diag = lines
      .filter((l) => /^\s*#/.test(l) && !/^\s*# Subtest:/.test(l) && !TAP_SUMMARY.test(l.trim()))
      .map((l) => l.replace(/^\s*# ?/, ''));
    if (diag.length) out = `${diag.join('\n')}\n\n${out}`;
  }
  return out;
}

function extractGeneric(lines) {
  const keep = new Set();
  lines.forEach((line, i) => {
    if (!GENERIC_MATCH.test(line)) return;
    for (let k = Math.max(0, i - 2); k <= Math.min(lines.length - 1, i + 2); k++) keep.add(k);
  });
  if (!keep.size) return '';
  const out = [];
  const seen = new Set();
  let prev = -2;
  for (const i of [...keep].sort((a, b) => a - b)) {
    const line = lines[i];
    if (line.trim() !== '' && seen.has(line)) continue;
    seen.add(line);
    if (prev >= 0 && i !== prev + 1) out.push('...');
    out.push(line);
    prev = i;
  }
  return out.join('\n').trim();
}

export function extractFailures(output) {
  const text = String(output || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const parsed = extractTap(lines) || extractGeneric(lines) || text.trim();
  return capText(parsed || '(test command failed with no output)', FAILURE_CAP);
}

// ---------------------------------------------------------------------------
// Tool: configure
// ---------------------------------------------------------------------------

export async function configure(args = {}, ctx = {}) {
  if (args.set !== undefined) {
    await writeConfig(args.set, args.scope || 'user', ctx);
  }
  const { config, sources, files, warnings } = await loadConfig(ctx);
  const api = await detectApi(config);
  let reachable = false;
  let models = [];
  let modelsError;
  try {
    models = await listModels(config, api);
    reachable = true;
  } catch (err) {
    modelsError = err.message;
  }
  const endpoints = [];
  for (const url of config.endpoints) {
    try { endpoints.push({ url, up: true, models: (await modelInfo(config, url)).map((m) => m.id) }); } catch (err) { endpoints.push({ url, up: false, error: err.message }); }
  }
  const resolved = {};
  for (const tool of ['offload', 'delegate', 'research', 'review']) {
    const explicit = config[`${tool}_model`] || config.model;
    if (explicit) resolved[tool] = explicit;
    else if (models.length === 1) resolved[tool] = models[0];
    else resolved[tool] = null;
  }
  const effective = { ...config };
  if (effective.api_key) effective.api_key = '(set)';
  effective.headers = Object.fromEntries(Object.keys(config.headers).map((k) => [k, '(set)']));
  const report = {
    effective,
    sources,
    files,
    api: config.api !== 'auto' ? api : reachable ? `${api} (auto-detected)` : 'unknown (backend unreachable)',
    reachable,
    models,
    endpoints: endpoints.length ? endpoints : undefined,
    models_error: modelsError,
    resolved_models: resolved,
    warnings: warnings.length ? warnings : undefined,
    how_to_change: 'configure {"set": {"key": value}, "scope": "user"|"project"}; a null value removes the key. '
      + 'Applies on the next call, no restart. Env vars LLW_<KEY> override both files.',
  };
  if (args.compact) { delete report.effective; delete report.sources; delete report.files; delete report.how_to_change; }
  return JSON.stringify(report, null, 2);
}

// ---------------------------------------------------------------------------
// Tool: offload
// ---------------------------------------------------------------------------

const OFFLOAD_SYSTEM = 'You answer questions about the material provided by the user. '
  + 'Answer ONLY from that material. Quote exact lines, numbers and paths when they matter. '
  + 'Be concise. If the material does not answer the question, say so plainly. '
  + 'If it is only fragments (grep lines, snippets) and the question needs code or context that is not shown, say what is missing; never fill gaps from guesses.';

export async function offload(args = {}, ctx = {}) {
  const started = Date.now();
  if (typeof args.task !== 'string' || !args.task.trim()) throw new Error('"task" is required');
  const files = args.files ?? [];
  if (!Array.isArray(files)) throw new Error('"files" must be an array of paths');
  if (!files.length && !args.command) throw new Error('Give "files" and/or "command" as the material to read');

  const config = answerConfig((await loadConfig(ctx)).config);
  const cwd = ctx.cwd || process.cwd();
  const root = (await gitRoot(cwd)) || cwd;

  const parts = [];
  for (const rel of files) {
    const abs = await resolveReadable(root, rel, config);
    let bytes;
    try {
      bytes = await fs.readFile(abs);
    } catch (err) {
      throw new Error(`Cannot read "${rel}": ${err.message}`);
    }
    if (bytes.subarray(0, 8192).includes(0)) {
      throw new Error(`"${rel}" looks like a binary file; offload reads text (pass a command that renders it, e.g. a hex dump)`);
    }
    const content = bytes.length ? decodeText(bytes) : '(empty file)';
    parts.push(`### File: ${toPosix(path.relative(root, abs))}\n${content}`);
  }
  if (args.command) {
    ctx.progress?.('running command');
    const r = await runShell(args.command, { cwd: root, timeout: config.test_timeout_ms });
    const status = r.timedOut ? `timed out after ${config.test_timeout_ms} ms` : `exit code ${r.code}`;
    parts.push(`### Output of \`${args.command}\` (${status})\n${r.output}`);
  }

  const joined = parts.join('\n\n');
  const budget = inputCharBudget(config, joined);
  const { text: material, cut, total } = cutMiddle(joined, budget);
  const cutNote = cut
    ? `Note: the material was ${total} characters, over the ${budget}-character budget; `
      + `${cut} characters were omitted from the middle (head and tail kept).`
    : '';

  const { api, model } = await pickBackend(config, 'offload', args.model);
  ctx.progress?.(`${model} is reading the material`);
  let res;
  let ok = false;
  try {
    res = await chat({
      config,
      api,
      model,
      tool: 'offload',
      temperature: 0.1,
      messages: [
        { role: 'system', content: OFFLOAD_SYSTEM },
        // The question goes before AND after the material, so a cut at either end can't lose it.
        { role: 'user', content: `## Question\n${args.task}\n\n${cutNote ? `${cutNote}\n\n` : ''}## Material\n${material}\n\n## Question (repeated)\n${args.task}` },
      ],
    });
    ok = true;
  } finally {
    await logRun(config, {
      tool: 'offload', model, api, ok, attempts: 1,
      in_tok: res?.in_tok || 0, out_tok: res?.out_tok || 0, ms: Date.now() - started,
    });
  }

  const lines = [res.content || '(empty answer)', ''];
  if (cutNote) lines.push(cutNote);
  if (res.warning) lines.push(res.warning);
  lines.push(`— ${model} · ${seconds(Date.now() - started)}s · ${res.in_tok} input tokens read locally`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Tool: research
// ---------------------------------------------------------------------------

const RESEARCH_SYSTEM = `You are a research assistant. Follow this protocol exactly, in order.
Use ONLY the supplied sources. Never use outside knowledge.

STEP 1 - DECOMPOSE: split the question into 1-4 sub-questions, one line each.
STEP 2 - EVIDENCE: for each sub-question, quote the exact sentence(s) from the sources that answer it, with the source number like [2]. Quote figures, versions and dates verbatim. If no source answers it, write "NO EVIDENCE".
STEP 3 - GRADE: note for each source used: official/primary (docs, spec, vendor, paper) or secondary (blog, forum), and its date if shown. Prefer primary and newer sources.
STEP 4 - CONFLICTS: list any claims where sources disagree, and say which source you trust and why. Write "none" if there are none.
STEP 5 - ANSWER: answer the question in plain words. Every claim ends with its [n] citation. No claim without a quote from STEP 2.
STEP 6 - VERIFY: re-read your answer. Delete any claim you cannot match to a quote.
STEP 7 - CONFIDENCE: high / medium / low, and list what the sources did NOT establish.

Output only STEP 5, STEP 4 (if conflicts), STEP 7, and a "Quotes" list from STEP 2. Do not show steps 1, 3 and 6.`;

const MAX_RESEARCH_SOURCES = 10;
const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const MIN_PAGE_CHARS = 200;
const SEARXNG_HINT = 'Point search_url at a SearXNG instance with JSON output enabled '
  + '(docker image searxng/searxng; add "json" under search.formats in its settings.yml), '
  + 'e.g. configure {"set":{"search_url":"http://localhost:8888"}}. '
  + 'Or pass "urls" to read specific pages without searching.';

async function searxSearch(config, query) {
  const url = `${config.search_url}/search?${new URLSearchParams({ q: query, format: 'json' })}`;
  let res;
  try {
    res = await fetchWithTimeout(url, { headers: { accept: 'application/json' } }, config.page_timeout_ms);
  } catch (err) {
    throw new Error(`Cannot reach SearXNG at ${config.search_url}: ${err.message}. ${SEARXNG_HINT}`);
  }
  if (res.status === 403) {
    throw new Error(`SearXNG at ${config.search_url} returned HTTP 403: its JSON output is disabled. `
      + 'Add "json" under search.formats in its settings.yml.');
  }
  if (!res.ok) throw new Error(`SearXNG at ${config.search_url} returned HTTP ${res.status}`);
  let body;
  try {
    body = JSON.parse(await res.text());
  } catch (err) {
    throw new Error(`SearXNG at ${config.search_url} returned invalid JSON (${err.message}). ${SEARXNG_HINT}`);
  }
  if (!body || !Array.isArray(body.results)) {
    throw new Error(`SearXNG at ${config.search_url} returned JSON without a "results" list`);
  }
  const seen = new Set();
  return (body.results || [])
    .filter((r) => typeof r.url === 'string' && /^https?:\/\//i.test(r.url) && !seen.has(r.url) && seen.add(r.url))
    .map((r) => ({ url: r.url, title: r.title || r.url }));
}

// Page URLs come from search results or the caller, so by default they may not
// reach loopback, link-local or private networks (the search endpoint itself is
// configured by the user and exempt).
const BLOCKED_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
];
const BLOCKED_V6 = [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]];
const blockList = new net.BlockList();
for (const [a, n] of BLOCKED_V4) blockList.addSubnet(a, n, 'ipv4');
for (const [a, n] of BLOCKED_V6) blockList.addSubnet(a, n, 'ipv6');

export function isPrivateAddress(address) {
  let a = String(address).replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const mapped = /^::ffff:(.+)$/i.exec(a);
  if (mapped) {
    // IPv4-mapped IPv6, dotted (::ffff:127.0.0.1) or hex (::ffff:7f00:1).
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(mapped[1]);
    a = hex
      ? [parseInt(hex[1], 16) >> 8, parseInt(hex[1], 16) & 255, parseInt(hex[2], 16) >> 8, parseInt(hex[2], 16) & 255].join('.')
      : mapped[1];
  }
  const family = net.isIP(a);
  if (family === 4) return blockList.check(a, 'ipv4');
  if (family === 6) return blockList.check(a, 'ipv6');
  return true; // not an address at all: refuse
}

function lookupAll(host, lookup) {
  return new Promise((resolve, reject) => {
    lookup(host, { all: true, verbatim: true }, (err, addrs) => (err ? reject(err) : resolve(addrs)));
  });
}

// Returns a refusal reason, or null if the URL may be fetched.
async function refusePageUrl(url, policy) {
  if (!/^https?:$/.test(url.protocol)) return `unsupported protocol ${url.protocol}`;
  if (policy.allowPrivate) return null;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addrs;
  if (net.isIP(host)) {
    addrs = [{ address: host }];
  } else {
    try {
      addrs = await lookupAll(host, policy.lookup || dns.lookup);
    } catch (err) {
      return `cannot resolve ${host}: ${err.code || err.message}`;
    }
  }
  const bad = addrs.find((a) => isPrivateAddress(a.address));
  return bad
    ? `refused: ${host} resolves to private address ${bad.address} (set allow_private_urls to allow)`
    : null;
}

const MAX_REDIRECTS = 5;

async function fetchPage(url, ms, policy = {}) {
  try {
    // One signal covers every hop, headers and body: a stalled body must not hang the call.
    const signal = AbortSignal.timeout(ms);
    let current = new URL(url);
    let res;
    for (let hop = 0; ; hop++) {
      const refused = await refusePageUrl(current, policy);
      if (refused) return { ok: false, reason: hop ? `redirect to ${current.href} ${refused}` : refused };
      // Redirects are followed by hand so every hop passes the check above.
      res = await fetch(current, {
        signal,
        redirect: 'manual',
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; localize)',
          accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
        },
      });
      if (![301, 302, 303, 307, 308].includes(res.status)) break;
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!location) return { ok: false, reason: `HTTP ${res.status} without a Location header` };
      if (hop >= MAX_REDIRECTS) return { ok: false, reason: `more than ${MAX_REDIRECTS} redirects` };
      current = new URL(location, current);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: `HTTP ${res.status}` };
    }
    const type = (res.headers.get('content-type') || '').toLowerCase();
    const html = type.includes('html');
    if (!html && type && !/^text\/|json|xml|markdown/.test(type)) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: `unsupported content-type ${type.split(';')[0]}` };
    }
    const bytes = await readCapped(res, MAX_PAGE_BYTES);
    const raw = decodeBody(bytes, type, html);
    const text = html ? htmlToText(raw) : raw.trim();
    if (text.length < MIN_PAGE_CHARS) return { ok: false, reason: 'no readable text (JavaScript-rendered page?)' };
    return { ok: true, text, title: html ? htmlTitle(raw) : '' };
  } catch (err) {
    const reason = err.name === 'TimeoutError' ? `timed out after ${ms} ms` : (err.cause?.message || err.message);
    return { ok: false, reason };
  }
}

// Reads at most cap bytes and drops the rest unread.
async function readCapped(res, cap) {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  while (size < cap) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  if (size >= cap) await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).subarray(0, cap);
}

// Charset from the Content-Type header, else from an HTML <meta>, else UTF-8.
function decodeBody(bytes, type, html) {
  let charset = /charset=["']?([\w.:-]+)/i.exec(type)?.[1];
  if (!charset && html) {
    charset = /<meta[^>]+charset=["']?([\w.:-]+)/i.exec(bytes.subarray(0, 4096).toString('latin1'))?.[1];
  }
  return decodeText(bytes, charset);
}

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', laquo: '«', raquo: '»', middot: '·', bull: '•',
  copy: '©', reg: '®', trade: '™', times: '×', deg: '°', euro: '€',
};

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
    const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    try { return String.fromCodePoint(n); } catch { return m; }
  });
}

function htmlTitle(html) {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : '';
}

// ponytail: regex HTML-to-text, no DOM (zero dependencies). Fine for articles and docs;
// complex tables and JS-rendered pages come out rough. Swap in a real parser if answers suffer.
export function htmlToText(html) {
  let s = String(html).replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<(script|style|noscript|svg|template|iframe|head|nav|footer|aside|form|button)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  // Prefer the page's own main content when it marks it.
  const lower = s.toLowerCase();
  for (const tag of ['main', 'article']) {
    const open = lower.search(new RegExp(`<${tag}\\b`));
    const close = lower.lastIndexOf(`</${tag}`);
    if (open < 0 || close <= open) continue;
    const inner = s.slice(open, close);
    if (inner.replace(/<[^>]+>/g, '').trim().length > 500) { s = inner; break; }
  }
  s = s.replace(/<h([1-6])\b[^>]*>/gi, (m, n) => `\n\n${'#'.repeat(Number(n))} `);
  s = s.replace(/<li\b[^>]*>/gi, '\n- ');
  s = s.replace(/<(br|hr)\b[^>]*>/gi, '\n');
  s = s.replace(/<\/t[dh]\s*>/gi, ' | ');
  s = s.replace(/<\/?(p|div|section|article|main|header|ul|ol|table|thead|tbody|tr|blockquote|pre|h[1-6]|dl|dt|dd|figure|figcaption)\b[^>]*>/gi, '\n');
  s = decodeEntities(s.replace(/<[^>]+>/g, ''));
  return s.split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function research(args = {}, ctx = {}) {
  const started = Date.now();
  const { question } = args;
  if (typeof question !== 'string' || !question.trim()) throw new Error('"question" is required');
  const urls = args.urls ?? [];
  if (!Array.isArray(urls) || urls.some((u) => typeof u !== 'string' || !/^https?:\/\//i.test(u))) {
    throw new Error('"urls" must be an array of http(s) URLs');
  }

  const config = answerConfig((await loadConfig(ctx)).config);
  let candidates;
  let limit;
  if (urls.length) {
    candidates = [...new Set(urls)].map((url) => ({ url, title: url }));
    limit = Math.min(candidates.length, MAX_RESEARCH_SOURCES);
  } else {
    if (!config.search_url) throw new Error(`No search_url configured. ${SEARXNG_HINT}`);
    const query = typeof args.query === 'string' && args.query.trim() ? args.query : question;
    ctx.progress?.(`searching for "${query}"`);
    candidates = await searxSearch(config, query);
    if (!candidates.length) throw new Error(`SearXNG returned no results for "${query}"`);
    const want = Number.isInteger(args.max_sources) ? args.max_sources : config.research_sources;
    limit = Math.min(Math.max(want, 1), MAX_RESEARCH_SOURCES);
  }

  // Fetch in parallel batches; walk further down the results when pages fail.
  const sources = [];
  const failed = [];
  const policy = { allowPrivate: config.allow_private_urls, lookup: ctx.lookup };
  for (let i = 0; i < candidates.length && sources.length < limit; i += limit) {
    const batch = candidates.slice(i, i + limit);
    ctx.progress?.(`reading ${batch.length} page${batch.length === 1 ? '' : 's'}`);
    const pages = await Promise.all(batch.map((c) => fetchPage(c.url, config.page_timeout_ms, policy)));
    batch.forEach((c, k) => {
      const p = pages[k];
      if (!p.ok) failed.push(`${c.url}: ${p.reason}`);
      else if (sources.length < limit) sources.push({ url: c.url, title: p.title || c.title, text: p.text });
    });
  }
  if (!sources.length) {
    throw new Error(`Could not read any page:\n${failed.slice(0, 5).map((f) => `- ${f}`).join('\n')}`);
  }

  // Share the context budget evenly; keep each page's head, where the substance usually is.
  const share = Math.floor(inputCharBudget(config, sources.map((s) => s.text).join('')) / sources.length);
  for (const s of sources) {
    s.chars = s.text.length;
    if (s.text.length > share) s.text = `${s.text.slice(0, share)}\n[... truncated]`;
  }
  const corpus = sources
    .map((s, n) => `### SOURCE [${n + 1}] ${s.title}\nURL: ${s.url}\n\n${s.text}`)
    .join('\n\n---\n\n');

  const { api, model } = await pickBackend(config, 'research', args.model);
  ctx.progress?.(`${model} is answering from ${sources.length} page${sources.length === 1 ? '' : 's'}`);
  let res;
  let ok = false;
  try {
    res = await chat({
      config,
      api,
      model,
      tool: 'research',
      temperature: 0.1,
      messages: [
        { role: 'system', content: RESEARCH_SYSTEM },
        { role: 'user', content: `# Question\n${question}\n\n# Sources (full page text)\n\n${corpus}\n\n# Question (repeated)\n${question}` },
      ],
    });
    ok = true;
  } finally {
    await logRun(config, {
      tool: 'research', model, api, ok, attempts: 1,
      in_tok: res?.in_tok || 0, out_tok: res?.out_tok || 0, ms: Date.now() - started,
    });
  }

  const lines = [res.content || '(empty answer)', '', 'Sources (read in full locally):'];
  sources.forEach((s, n) => {
    lines.push(`[${n + 1}] ${s.title} — ${s.url} (${s.chars} chars${s.chars > share ? ', truncated' : ''})`);
  });
  if (failed.length) {
    lines.push(`Unreadable, skipped: ${failed.length}`);
    for (const f of failed.slice(0, 3)) lines.push(`- ${f}`);
  }
  if (res.warning) lines.push(res.warning);
  lines.push(`— ${model} · ${seconds(Date.now() - started)}s · ${res.in_tok} input tokens read locally`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Tool: delegate
// ---------------------------------------------------------------------------

const DELEGATE_SYSTEM = 'You are a senior engineer. Implement exactly what the specification asks. '
  + 'Use ONLY the APIs given to you — never invent a function, table or column name. '
  + 'If the spec is missing something you need, write a TODO comment naming what is missing rather than guessing. '
  + 'Output a complete runnable file as code and nothing else.';

// Worktree add/remove touch shared git metadata; serialize just those steps
// per repository. LLM requests and test runs stay parallel.
const repoLocks = new Map();

function withRepoLock(root, fn) {
  const prev = repoLocks.get(root) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  repoLocks.set(root, tail);
  tail.then(() => { if (repoLocks.get(root) === tail) repoLocks.delete(root); });
  return next;
}

function splitZ(out) {
  return out.split('\0').filter(Boolean);
}

// Worktree dirs this process is using right now.
const activeWorktrees = new Set();
const WORKTREE_PREFIX = 'llw-';
const STALE_WORKTREE_MS = 24 * 3600 * 1000;
const MIRROR_MAX_BYTES = 10 * 1024 * 1024;

async function realpathOr(p) {
  try { return await fs.realpath(p); } catch { return path.resolve(p); }
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// A server that died mid-delegate leaves llw-* worktrees behind. Drop the ones
// whose directory is gone, and the ones older than a day that this process is
// not using. Called under the repo lock.
async function cleanupWorktrees(root) {
  await run('git', ['worktree', 'prune'], { cwd: root });
  const r = await run('git', ['worktree', 'list', '--porcelain'], { cwd: root });
  if (r.code !== 0) return;
  const tmp = await realpathOr(os.tmpdir());
  const dirs = r.stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => path.resolve(l.slice(9)));
  for (const dir of dirs.slice(1)) { // the first entry is the main worktree
    if (!path.basename(dir).startsWith(WORKTREE_PREFIX)) continue;
    if (!samePath(await realpathOr(path.dirname(dir)), tmp)) continue;
    if ([...activeWorktrees].some((a) => samePath(a, dir))) continue;
    let st = null;
    try { st = await fs.stat(dir); } catch { /* gone */ }
    if (st && Date.now() - st.mtimeMs < STALE_WORKTREE_MS) continue;
    const rm = await run('git', ['worktree', 'remove', '--force', dir], { cwd: root });
    if (rm.code !== 0) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      await run('git', ['worktree', 'prune'], { cwd: root });
    }
  }
}

// opts.ref: commit to check out (default HEAD). opts.clean: only that commit, none of the uncommitted changes.
async function createWorktree(root, linkDirs, opts = {}) {
  // Real path: on macOS the tmpdir is a symlink, and git reports real paths.
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), WORKTREE_PREFIX)));
  activeWorktrees.add(dir);
  try {
    await withRepoLock(root, async () => {
      await cleanupWorktrees(root);
      await git(['worktree', 'add', '--detach', dir, opts.ref || 'HEAD'], root);
    });
  } catch (err) {
    activeWorktrees.delete(dir);
    await fs.rm(dir, { recursive: true, force: true });
    throw err;
  }
  const wt = { dir, links: [], skippedLarge: 0, clean: !!opts.clean };
  try {
    await populateWorktree(root, wt, linkDirs);
  } catch (err) {
    await removeWorktree(root, wt).catch(() => {});
    throw err;
  }
  return wt;
}

async function populateWorktree(root, wt, linkDirs) {
  const { dir, links } = wt;
  for (const name of linkDirs) {
    let src;
    try { src = jail(root, name); } catch { continue; }
    const dst = path.join(dir, path.relative(root, src));
    if (!(await exists(src)) || (await exists(dst))) continue;
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.symlink(src, dst, linkType());
    links.push(toPosix(path.relative(root, src)));
  }
  if (wt.clean) return;
  const underLink = (rel) => links.some((l) => rel === l || rel.startsWith(l + '/'));

  // Mirror the uncommitted state: Claude's new test is usually not committed.
  // git lists a symlinked directory as one entry and never descends into it.
  const modified = splitZ(await git(['ls-files', '-z', '-m'], root));
  const untracked = new Set(splitZ(await git(['ls-files', '-z', '-o', '--exclude-standard'], root)));
  for (const rel of new Set([...modified, ...untracked])) {
    if (underLink(rel)) continue;
    const src = path.join(root, rel);
    const dst = path.join(dir, rel);
    let st;
    try { st = await fs.lstat(src); } catch { continue; } // deleted; handled below
    if (!st.isFile() && !st.isSymbolicLink()) continue; // e.g. a submodule
    if (st.isFile() && untracked.has(rel) && st.size > MIRROR_MAX_BYTES) {
      wt.skippedLarge++;
      continue;
    }
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.rm(dst, { force: true });
    try {
      if (st.isSymbolicLink()) await fs.symlink(await fs.readlink(src), dst);
      else await fs.copyFile(src, dst);
    } catch (err) {
      // Deleted mid-run, or no symlink privilege (Windows): skip that one file.
      if (!['ENOENT', 'EPERM', 'EACCES'].includes(err.code)) throw err;
    }
  }
  for (const rel of splitZ(await git(['ls-files', '-z', '-d'], root))) {
    await fs.rm(path.join(dir, rel), { force: true });
  }
}

async function removeWorktree(root, wt) {
  for (const l of wt.links) await fs.rm(path.join(wt.dir, l), { force: true });
  await withRepoLock(root, async () => {
    const r = await run('git', ['worktree', 'remove', '--force', wt.dir], { cwd: root });
    if (r.code !== 0) {
      await fs.rm(wt.dir, { recursive: true, force: true });
      await run('git', ['worktree', 'prune'], { cwd: root });
    }
  });
  activeWorktrees.delete(wt.dir);
}

function asList(value) {
  if (value === undefined || value === null || value === '') return '';
  if (Array.isArray(value)) return value.map((v, i) => `${i + 1}. ${v}`).join('\n');
  return String(value);
}

export function buildDelegatePrompt({ target, spec, context, properties, current, failure }) {
  const parts = [`## Target file: ${target}`];
  parts.push(`## Exact APIs available (use these verbatim)\n${context || '(none given: use only the language standard library and what the task names)'}`);
  parts.push(`## Task\n${spec}`);
  const props = asList(properties);
  if (props) parts.push(`## Invariants — these must hold for EVERY possible input\n${props}`);
  if (current !== null && current !== undefined) {
    parts.push(`## Current content of ${target} — modify this; return the COMPLETE new file\n\`\`\`\n${current}\`\`\``);
  }
  if (failure) parts.push(`## Your previous attempt FAILED. Fix it.\n${failure}`);
  return parts.join('\n\n');
}

export async function delegate(args = {}, ctx = {}) {
  const started = Date.now();
  for (const key of ['spec', 'target_file', 'test_command']) {
    if (typeof args[key] !== 'string' || !args[key].trim()) throw new Error(`"${key}" is required`);
  }
  const testFiles = args.test_files ?? [];
  if (!Array.isArray(testFiles)) throw new Error('"test_files" must be an array of paths');

  // An absolute target_file names its own repo: the session dir can be stale or not a repo.
  let cwd = ctx.cwd || process.cwd();
  if (path.isAbsolute(args.target_file)) {
    cwd = path.dirname(args.target_file);
    while (!(await fs.stat(cwd).catch(() => null)) && path.dirname(cwd) !== cwd) cwd = path.dirname(cwd);
  }
  const root = await gitRoot(cwd);
  if (!root) throw new Error(`delegate needs a git repository; ${cwd} is not inside one (pass target_file as an absolute path inside the repo, or start the session in it)`);
  if ((await run('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root })).code !== 0) {
    throw new Error(`The repository at ${root} has no commits yet; commit once so a worktree can be created`);
  }

  const targetAbs = await jailReal(root, args.target_file);
  if (targetAbs === root) throw new Error('target_file must be a file, not the project root');
  try {
    if ((await fs.stat(targetAbs)).isDirectory()) throw new Error(`target_file "${args.target_file}" is a directory; name a file`);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  for (const t of testFiles) {
    if (jail(root, t) === targetAbs) {
      throw new Error(`target_file "${args.target_file}" is one of the test_files; the worker may not write the test`);
    }
  }
  // Forward slashes on every platform: this path is shown to the model and the caller.
  const targetRel = toPosix(path.relative(root, targetAbs));

  const { config } = await loadConfig({ ...ctx, cwd: root });
  const maxAttempts = Math.min(MAX_ATTEMPTS_CAP, Math.max(1, Number.isInteger(args.max_attempts) ? args.max_attempts : config.max_attempts));
  const { api, model } = await pickBackend(config, 'delegate', args.model);
  const showCode = args.show_code === true;
  const apply = args.apply !== false;

  let wt = null;
  let keep = false;
  let inTok = 0;
  let outTok = 0;
  let attempt = 0;
  let passed = false;
  let code = '';
  let failure = '';
  const warnings = new Set();
  // The target as the caller saw it: any change after this is a conflict,
  // including one applied by a parallel delegate.
  const realHash = await hashFile(targetAbs);
  try {
    ctx.progress?.('creating worktree');
    wt = await createWorktree(root, config.link_dirs);
    const wtTarget = path.join(wt.dir, targetRel);
    let current = null;
    try { current = await fs.readFile(wtTarget, 'utf8'); } catch { /* new file */ }

    for (attempt = 1; attempt <= maxAttempts; attempt++) {
      ctx.progress?.(`attempt ${attempt}/${maxAttempts}: ${model} is writing ${targetRel}`);
      const res = await chat({
        config,
        api,
        model,
        tool: 'delegate',
        temperature: 0.2,
        messages: [
          { role: 'system', content: DELEGATE_SYSTEM },
          {
            role: 'user',
            content: buildDelegatePrompt({
              target: targetRel, spec: args.spec, context: args.context,
              properties: args.properties, current, failure,
            }),
          },
        ],
      });
      inTok += res.in_tok;
      outTok += res.out_tok;
      if (res.warning) warnings.add(res.warning);
      code = extractCode(res.content);
      if (res.truncated) {
        // Cut-off code would only fail the tests with a confusing syntax error.
        failure = `Your output was cut off at max_tokens (${config.max_tokens}) before the file was complete. `
          + 'Return the complete file, shorter: no explanations, only the code.';
        continue;
      }
      await fs.mkdir(path.dirname(wtTarget), { recursive: true });
      await fs.writeFile(wtTarget, code);

      // Test output is parsed; the test source itself never reaches the worker.
      ctx.progress?.(`attempt ${attempt}/${maxAttempts}: running tests`);
      const r = await runShell(args.test_command, { cwd: wt.dir, timeout: config.test_timeout_ms });
      if (r.code === 0 && !r.timedOut) {
        passed = true;
        break;
      }
      failure = r.timedOut
        ? capText(`Test command timed out after ${config.test_timeout_ms} ms (infinite loop or hang?).\n${extractFailures(r.output)}`, FAILURE_CAP)
        : extractFailures(r.output);
    }
    if (attempt > maxAttempts) attempt = maxAttempts;

    let applied = false;
    let note = '';
    if (passed && apply) {
      // Check and write as one step per target, so parallel delegates to the
      // same file cannot both see it unchanged.
      applied = await withRepoLock(`apply:${targetAbs}`, async () => {
        if ((await hashFile(targetAbs)) !== realHash) return false;
        await fs.mkdir(path.dirname(targetAbs), { recursive: true });
        await fs.writeFile(targetAbs, code);
        return true;
      });
      if (!applied) note = `Not applied: ${targetRel} changed in the checkout during the run. The passing file is at ${wtTarget}`;
    } else if (passed) {
      note = `Not applied (apply:false). The passing file is at ${wtTarget}`;
    }
    keep = !passed || !applied;
    if (keep) activeWorktrees.delete(wt.dir); // kept for the user, no longer in use

    const lineCount = code ? code.replace(/\n$/, '').split('\n').length : 0;
    const out = [
      `${passed ? 'PASS' : 'FAIL'} · attempt ${attempt}/${maxAttempts} · ${targetRel} (${lineCount} lines) · applied: ${applied ? 'yes' : 'no'}`,
      `${model} · ${seconds(Date.now() - started)}s · ${outTok} tokens generated locally`,
    ];
    if (note) out.push(note);
    if (wt.skippedLarge) {
      const n = wt.skippedLarge;
      out.push(`Note: ${n} untracked file${n === 1 ? '' : 's'} over ${MIRROR_MAX_BYTES / 1024 / 1024} MB `
        + `${n === 1 ? 'was' : 'were'} not copied into the worktree.`);
    }
    if (!passed) out.push(`Last failure:\n${capText(failure, 800)}`);
    if (keep) out.push(`Worktree kept: ${wt.dir}\nRemove with: git worktree remove --force ${wt.dir}`);
    for (const w of warnings) out.push(w);
    if (showCode) out.push(`\`\`\`\n${code}\`\`\``);
    return out.join('\n');
  } finally {
    if (wt && !keep) {
      try {
        await removeWorktree(root, wt);
      } catch (err) {
        process.stderr.write(`localize: cannot remove worktree ${wt.dir}: ${err.message}\n`);
      }
    }
    await logRun(config, {
      tool: 'delegate', model, api, ok: passed, attempts: attempt,
      in_tok: inTok, out_tok: outTok, ms: Date.now() - started,
    });
  }
}


// ---------------------------------------------------------------------------
// Tool: models
// ---------------------------------------------------------------------------

async function modelInfo(config, url) {
  const probe = { ...config, base_url: url };
  const api = await detectApi(probe);
  const res = await redacting(probe, () => fetchWithTimeout(
    api === 'ollama' ? `${url}/api/tags` : `${url}/v1/models`, { headers: authHeaders(probe) }, 15000));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  if (api === 'ollama') {
    return (body.models || []).map((m) => ({
      id: m.name || m.model, size_gb: m.size ? +(m.size / 1e9).toFixed(1) : undefined, params: m.details?.parameter_size,
    }));
  }
  return (body.data || []).map((m) => ({ id: m.id, loaded: m.status?.value, context: m.context_length }));
}

export async function models(args = {}, ctx = {}) {
  const { config } = await loadConfig(ctx);
  const out = [];
  for (const url of [config.base_url, ...config.endpoints]) {
    try {
      const list = await modelInfo(config, url);
      for (const m of list) out.push({ ...m, endpoint: url, note: config.model_notes[m.id], default_for: ['offload', 'research', 'delegate', 'review'].filter((t) => (config[`${t}_model`] || config.model) === m.id) });
    } catch (err) {
      out.push({ endpoint: url, error: `unreachable: ${err.message}` });
    }
  }
  const listed = new Set(out.map((m) => m.id));
  for (const [id, note] of Object.entries(config.model_notes)) {
    if (!listed.has(id)) out.push({ id, available: false, note: `${note} (not listed by any endpoint: not loaded or its server is down)` });
  }
  return JSON.stringify({
    models: out,
    how_to_choose: 'Pass the id as "model" on offload, research, delegate or review. Pick by task: big context for whole-file reads; '
      + 'the strongest/slowest for review; a fast small one for log reading and simple lookups. '
      + 'Entries with a "note" were described by the user. "loaded: unloaded" means the first call pays a load delay. '
      + 'Add notes: configure {"set":{"model_notes":{"<id>":"when to use"}}}. Check progress of a running call with the status tool.',
  }, null, 2);
}

// ---------------------------------------------------------------------------
// Tool: status
// ---------------------------------------------------------------------------

export async function status() {
  const now = Date.now();
  const queued = [...activeRuns.values()].filter((r) => r.state === 'queued');
  const show = (r) => {
    const silent = r.state === 'done' || r.state === 'failed' ? '' : ` · last token ${r.lastTokenAt ? `${seconds(now - r.lastTokenAt)}s ago` : 'none yet'}`;
    return [
      `#${r.id} ${r.tool}${r.job ? ` (job ${r.job})` : ''} · ${r.model} @ ${r.base_url} · ${r.state === 'queued' ? `queued (place ${queued.indexOf(r) + 1}, ${r.limit} slots)` : r.state === 'prefill' ? `prefill (server reading ~${Math.round(r.promptTok / 100) / 10}k prompt tokens for ${seconds(now - r.sent)}s, no token yet: normal on a big prompt)` : r.state} · ${seconds((r.ended || now) - r.started)}s elapsed · ${r.tokens} tokens streamed${silent}`,
      r.thinking ? `  thinking (tail): ${r.thinking.replace(/\s+/g, ' ').slice(-400)}` : '',
      r.answer ? `  answer (tail): ${r.answer.replace(/\s+/g, ' ').slice(-300)}` : '',
    ].filter(Boolean).join('\n');
  };
  const active = [...activeRuns.values()];
  const lines = [active.length ? `${active.length} running (${waiters.length} queued for a slot):` : 'Nothing running.'];
  lines.push(...active.map(show));
  if (jobs.size) lines.push('', `Jobs (cancel with the cancel tool): ${[...jobs.values()].map((j) => `${j.id}=${j.tool} ${seconds(now - j.started)}s${j.note ? ` [${j.note}]` : ''}`).join(', ')}`);
  if (recentRuns.length) lines.push('', 'Recently finished:', ...recentRuns.map(show));
  if (recentErrors.length) lines.push('', `Recent errors (details: ${dbg.file || 'debug log off'}):`, ...recentErrors.map((e) => `  ${new Date(e.ts).toISOString().slice(11, 19)} ${e.ev}${e.tool ? ` ${e.tool}` : ''}: ${String(e.message || '').slice(0, 200)}`));
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Tool: review
// ---------------------------------------------------------------------------

// Protocol: checklist-based inspection (a fixed checklist per change, as in formal
// code inspections) + evidence-or-drop findings + a refute-your-own-findings pass
// (verification questions, as in chain-of-verification). The skeleton is fixed; the
// checklist ("lenses") is chosen per request: a PLAN call picks lenses from this
// library (and may add its own) to fit the goal and the code; callers can pass their own.
const LENS_LIBRARY = {
  logic: 'wrong condition, off-by-one, inverted check, wrong operator, unreachable code',
  'edge-cases': 'empty, null/undefined, zero, negative, huge input, unicode, duplicates, ordering',
  errors: 'swallowed errors, missing checks, wrong error type, partial failure leaving bad state',
  concurrency: 'races, shared mutable state, async ordering, missing locks or awaits',
  security: 'injection, path traversal, authz gaps, secrets, unsafe deserialization, unvalidated input',
  resources: 'leaks (files, sockets, timers, listeners), unbounded growth, missing cleanup',
  contracts: 'changed signatures, return values or behaviour that callers rely on',
  tests: 'changed behaviour with no test, or a test that cannot fail',
  algorithms: 'nested loops over the same data, linear search where a Map/Set/index works, sort or copy inside a loop, repeated string concatenation',
  'io-cost': 'one query/request/file read per item (N+1), the same resource read twice, independent awaits run in sequence, no batching, blocking I/O in an async path',
  'redundant-work': 'loop-invariant work inside the loop, regex or parser rebuilt per call, JSON round trips, deep copies never mutated',
  memory: 'whole file or result set loaded where streaming works, unbounded cache/array growth, large temporary arrays from chained map/filter',
  caching: 'a pure, repeated, expensive computation with no cache (name the key and when it must be invalidated)',
  parallelism: 'serial work that is safe to run in parallel, or parallel work with no limit',
  readability: 'dead code, duplicated logic, names that mislead, functions doing several jobs',
  'api-design': 'inconsistent naming, leaky abstractions, flags that change behaviour, hard-to-misuse-proof interfaces',
};
const DEFAULT_GOAL = 'find correctness bugs and security problems';
const DEFAULT_LENSES = ['logic', 'edge-cases', 'errors', 'concurrency', 'security', 'resources', 'contracts', 'tests']
  .map((name) => ({ name, look_for: LENS_LIBRARY[name] }));

const FINDINGS_FORMAT = `## Findings
### [HIGH|MEDIUM|LOW] path:line - short title
- Lens: which lens found it
- Code: \`quoted line\`
- Evidence: scenario or cost
- Fix: one concrete change
- Verify: a test or measurement that would prove it (for speed: a benchmark or timing command)
- Status: CONFIRMED|PLAUSIBLE
- Confidence: 0-100 (95+ you traced it end to end or a check output shows it; 80 you traced it in the code shown; 50 it depends on code, data or library behaviour you could not see; under 30 a guess)

(HIGH = wrong result, crash, data loss, security hole, or >10x cost on a hot path. MEDIUM = edge-case bug or 2-10x on a hot path. LOW = maintainability that can cause bugs. HIGH first.)
## Not checked
Code, callers, data sizes or call frequency you could not see; say what you assumed.
If there are no findings write "## Findings" then "None found." Never invent findings to look thorough.`;

// Runs fn over items with at most n in flight; results keep the item order.
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(Math.max(1, n), items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

export function reviewSystem(goal, lenses) {
  // lenses === null: the checklist comes at the END of the user message, so every pass shares one long prefix (the code) and the server's prompt cache reads it once.
  const list = lenses ? lenses.map((l, i) => `  ${i + 1}. ${l.name}: ${l.look_for}`).join('\n') : '  (the checklist for this pass is given at the end of the user message under CHECKLIST)';
  return `You are a senior code reviewer. Follow this protocol exactly, in order. Be precise and skeptical, not polite.
GOAL OF THIS REVIEW: ${goal}
Only report things that serve this goal.

STEP 1 - TRIAGE: for each changed file or function, write one line: what it does and whether it matters for the goal (for speed goals: how often it runs and the size n it works on; for bug goals: what could break). Skip what does not matter.
STEP 2 - INSPECT: check every lens below against every function that matters. Do not skip lenses.
${list}
STEP 3 - FINDINGS: a finding is valid only if it has ALL of: file and line; the exact code quoted; evidence (a concrete input or state -> wrong result for bugs; the cost now, the n where it hurts, and the cost after the fix for efficiency); one concrete fix; why existing code does not already prevent it. No evidence = not a finding. A claim about how an OUTSIDE library, tool or API behaves is never CONFIRMED and gets confidence 50 or less, unless its source or docs are in the material or you read them with a lookup tool: do not rely on what you remember. Drop trivia: style nits, and optimizations under 2x gain.
STEP 4 - REFUTE: for each finding try to prove it wrong: is it already handled elsewhere in the code shown, is n really small, does the fix change behaviour (ordering, errors, side effects)? Delete refuted findings. Mark the rest CONFIRMED (you traced it) or PLAUSIBLE (depends on code or data you cannot see).
STEP 5 - OUTPUT, in exactly this format and nothing else:

${FINDINGS_FORMAT}`;
}

// PLAN call: pick and tailor the lenses for this goal and code. Falls back to the default set.
export function parseLenses(text) {
  const m = String(text).match(/\[[\s\S]*\]/);
  if (!m) return null;
  let arr;
  try { arr = JSON.parse(m[0]); } catch { return null; }
  const lenses = (Array.isArray(arr) ? arr : [])
    .filter((l) => l && typeof l.name === 'string' && typeof l.look_for === 'string' && l.name.trim() && l.look_for.trim())
    .slice(0, 10)
    .map((l) => ({ name: l.name.trim().slice(0, 40), look_for: l.look_for.trim().slice(0, 300) }));
  return lenses.length >= 2 ? lenses : null;
}

// Findings are "### [SEV] path:line - title" blocks between "## Findings" and "## Not checked".
export function parseFindings(text) {
  const t = String(text);
  const cut = t.search(/^## Not checked/m);
  const body = cut < 0 ? t : t.slice(0, cut);
  const tail = cut < 0 ? '' : t.slice(cut);
  const pieces = body.split(/^(?=### \[)/m);
  const head = pieces[0].startsWith('### [') ? '' : pieces.shift();
  const blocks = pieces.map((raw) => {
    const m = raw.match(/^### \[(HIGH|MEDIUM|LOW)\]\s*(.*)/i);
    const c = raw.match(/^- Confidence:\s*(\d+)/m);
    return { raw, sev: m ? m[1].toUpperCase() : '', title: m ? m[2].trim() : raw.split('\n')[0], conf: c ? Math.min(100, Number(c[1])) : null };
  });
  return { head, blocks, tail };
}

export function joinFindings({ head, blocks, tail }) {
  const body = blocks.map((b) => b.raw.replace(/\s+$/, '')).join('\n\n');
  return blocks.length ? `${head}${body}\n\n${tail}`.trim() : `${head.trim() || '## Findings'}\nNone found.${tail ? `\n\n${tail}` : ''}`;
}

// Drops findings below min confidence (a finding without a score is kept). Returns the hidden titles.
export function filterFindings(text, min) {
  const f = parseFindings(text);
  if (!f.blocks.length || !min) return { text, hidden: [] };
  const hidden = f.blocks.filter((b) => b.conf !== null && b.conf < min).map((b) => `${b.title} (${b.conf})`);
  if (!hidden.length) return { text, hidden };
  return { text: joinFindings({ ...f, blocks: f.blocks.filter((b) => b.conf === null || b.conf >= min) }), hidden };
}

// Grep the other uses of what the diff adds: callers are the context a diff alone never shows.
export async function callerContext(root, diff) {
  const names = new Set();
  for (const l of diff.split('\n')) {
    const m = l.match(/^\+\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s+|class\s+|def\s+|func\s+|fn\s+|const\s+|let\s+)([A-Za-z_$][\w$]{3,})/);
    if (m) names.add(m[1]);
  }
  const out = [];
  for (const name of [...names].slice(0, 8)) {
    const r = await run('git', ['grep', '-n', '-w', '-I', '-F', '-e', name, '--', ':!*.lock', ':!*lock.json'], { cwd: root, timeout: 15000 });
    const hits = r.stdout.split('\n').filter(Boolean).slice(0, 6);
    if (hits.length) out.push(`${name}:\n${hits.map((h) => `  ${h.slice(0, 200)}`).join('\n')}`);
  }
  return out.join('\n');
}

// Runs the project's own checks (tests, lint) so the reviewer starts from facts, not guesses.
async function runChecks(root, config, commands) {
  const out = [];
  for (const cmd of commands) {
    const r = await runShell(cmd, { cwd: root, timeout: config.test_timeout_ms });
    const ok = r.code === 0 && !r.timedOut;
    out.push(`$ ${cmd} -> ${r.timedOut ? 'timed out' : ok ? 'passed' : `FAILED (exit ${r.code})`}${ok ? '' : `\n${extractFailures(r.output)}`}`);
  }
  return out.join('\n');
}

async function planLenses({ config, api, model, goal, sample }) {
  const menu = Object.entries(LENS_LIBRARY).map(([k, v]) => `- ${k}: ${v}`).join('\n');
  const res = await chat({
    config: { ...config, max_tokens: Math.min(config.max_tokens, 2048) }, api, model, tool: 'review-plan', temperature: 0.1,
    messages: [
      { role: 'system', content: 'You design code-review checklists. Reply with ONLY a JSON array, no prose.' },
      { role: 'user', content: `Goal of the review: ${goal}\n\nLibrary of checks:\n${menu}\n\n`
        + 'Choose 4 to 8 checks that fit the goal AND the code sample below. Rename or rewrite them for this code (language, framework, domain), '
        + 'and add checks of your own where the library has none. Drop checks that do not serve the goal.\n'
        + 'Reply as: [{"name":"short-name","look_for":"specific things to look for in this code"}]\n\n'
        + `Code sample:\n${sample}` },
    ],
  });
  return parseLenses(res.content);
}


// Read-only lookup tools the reviewing model may call to follow callers and definitions.
const LOOKUP_TOOLS = [
  { type: 'function', function: { name: 'read_file', description: 'Read lines of a file in the project (read-only), with line numbers. Use it to see callers, definitions or code outside the shown diff.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, start: { type: 'integer', description: 'first line (default 1)' }, end: { type: 'integer', description: 'last line (default start+199, max 300 lines)' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'grep', description: 'Search the project with an extended regex. Returns file:line:text (max 60 lines). Use it to find callers and usages.',
    parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string', description: 'file or directory (default: project root)' } }, required: ['pattern'] } } },
  { type: 'function', function: { name: 'list_files', description: 'List the entries of a directory (max 150), directories end with /.',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'directory (default: project root)' } } } } },
];

const lookupNote = (steps, root, dirs = []) => `\n\nLOOKUP TOOLS: paths are relative to the project root ${root}${dirs.length ? `, or absolute inside: ${dirs.join(', ')}` : ''}; anything else is refused. You may call read_file, grep and list_files (read-only) before you report. Use them to check callers, definitions and whether a problem is already handled elsewhere. At most ${steps} calls. Do not report something a lookup would settle without looking.`;

async function runLookup(root, config, name, args = {}) {
  try {
    if (name === 'read_file') {
      const abs = await resolveReadable(root, args.path, config);
      const bytes = await fs.readFile(abs);
      if (bytes.subarray(0, 8192).includes(0)) return 'Error: binary file';
      const lines = decodeText(bytes).split('\n');
      const start = Math.max(1, Number.isInteger(args.start) ? args.start : 1);
      const end = Math.min(lines.length, start + 299, Number.isInteger(args.end) ? args.end : start + 199);
      const body = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
      return `${toPosix(path.relative(root, abs))} lines ${start}-${end} of ${lines.length}\n${body.slice(0, 14000)}`;
    }
    if (name === 'grep') {
      if (typeof args.pattern !== 'string' || !args.pattern || args.pattern.length > 200) return 'Error: pattern must be a string of 1-200 characters';
      const abs = args.path ? await resolveReadable(root, args.path, config) : root;
      const isDir = (await fs.stat(abs)).isDirectory();
      const r = await run('git', ['grep', '--no-index', '--exclude-standard', '-n', '-I', '-E', '-e', args.pattern, '--', isDir ? '.' : path.basename(abs)], { cwd: isDir ? abs : path.dirname(abs), timeout: 20000 });
      const out = r.stdout.split('\n').filter(Boolean);
      if (!out.length) return r.code > 1 ? `Error: ${(r.stderr || 'grep failed').trim().slice(0, 200)}` : 'No matches';
      return out.slice(0, 60).map((l) => (isDir ? `${toPosix(path.relative(root, path.join(abs, l.split(':')[0])))}:${l.split(':').slice(1).join(':')}` : `${toPosix(path.relative(root, abs))}:${l}`)).join('\n') + (out.length > 60 ? `\n[... ${out.length - 60} more matches]` : '');
    }
    if (name === 'list_files') {
      const abs = args.path ? await resolveReadable(root, args.path, config) : root;
      const ents = (await fs.readdir(abs, { withFileTypes: true })).filter((e) => e.name !== '.git' && e.name !== 'node_modules');
      return ents.slice(0, 150).map((e) => e.name + (e.isDirectory() ? '/' : '')).join('\n') + (ents.length > 150 ? `\n[... ${ents.length - 150} more]` : '');
    }
    return `Error: unknown tool "${name}"`;
  } catch (err) {
    return `Error: ${err.message}`;
  }
}

// chat with tool calling: runs lookups until the model answers (at most LOOKUP_STEPS rounds).
// Without tools it is one plain chat call. Returns the final chat result with summed tokens.
const UNPARSED_CALL = /<tool_call>|<function=|"name"\s*:\s*"(?:read_file|grep|list_files)"/;

export async function agentChat(opts, lookup) {
  if (!lookup) return chat(opts);
  const messages = [...opts.messages];
  const total = { in_tok: 0, out_tok: 0 };
  const warnings = new Set();
  let nudges = 0;
  for (let step = 0; ; step++) {
    const last = step >= (lookup.steps || 8);
    if (last) messages.push({ role: 'user', content: 'Lookup budget used up. Write the final answer now, in the required format.' });
    const res = await chat({ ...opts, messages, tools: last ? undefined : LOOKUP_TOOLS });
    total.in_tok += res.in_tok; total.out_tok += res.out_tok;
    if (res.warning) warnings.add(res.warning);
    // Some servers fail to parse a model's tool call and hand it back as plain text: that is not an answer.
    if (!res.tool_calls.length && !last && nudges < 2 && UNPARSED_CALL.test(res.content || '')) {
      nudges++;
      dlog('chat.unparsed_tool_call', { nudge: nudges, content_head: res.content.slice(0, 300) }, { force: true });
      messages.push({ role: 'assistant', content: res.content }, { role: 'user', content: 'That tool call was not understood by the server. Call the tool again through the tool-calling interface (not as text), or, if you have what you need, write the final answer in the required format.' });
      continue;
    }
    if (!res.tool_calls.length || last) return { ...res, ...total, warning: [...warnings].join('\n') };
    const ollama = opts.api === 'ollama';
    messages.push({
      role: 'assistant', content: res.content || '',
      tool_calls: res.tool_calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: ollama ? c.args : JSON.stringify(c.args) } })),
    });
    for (const c of res.tool_calls) {
      opts.onLookup?.(c);
      const result = await runLookup(lookup.root, lookup.config, c.name, c.args);
      dlog('lookup', { name: c.name, args: c.args, refused_or_error: /^Error:/.test(result), result_chars: result.length, result_head: result.slice(0, 200) }, { force: /^Error:/.test(result) });
      messages.push({ role: 'tool', tool_call_id: c.id, name: c.name, content: result });
    }
  }
}

const PROVE_SYSTEM = `You write ONE minimal automated test that PROVES a reported bug. The test must FAIL if the bug is real and PASS if the code is correct.
Rules: import and call the real code (path given; the test file sits in the repository root, so import with "./path"); no mocks of the code under test; assert the exact value the correct code must produce; no network; keep it short. Use the framework the test command implies.
Output ONLY the complete test file as one code block.`;
const BROKEN_REPRO = /SyntaxError|Cannot find module|ERR_MODULE_NOT_FOUND|ModuleNotFoundError|ImportError|ERR_REQUIRE_ESM/;

// Runs one repro per finding: fails on the changed tree = reproduced; also fails on the base = pre-existing.
// Returns a line to append to the finding. ponytail: the repro runs with the caller's own test command in a throwaway worktree, like delegate; no sandbox beyond that.
async function proveFinding({ config, api, model, root, block, command, ext, n, wtNew, wtBase }) {
  const pathMatch = block.title.match(/^([^\s:]+\.\w+)/);
  let source = '';
  if (pathMatch) { try { source = await fs.readFile(jail(root, pathMatch[1]), 'utf8'); } catch { /* new or unreadable file */ } }
  const rel = `localize-repro-${n}.${ext}`;
  let failure = ''; let code = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await chat({
      config, api, model, tool: 'review-prove', temperature: 0.2,
      messages: [
        { role: 'system', content: PROVE_SYSTEM },
        { role: 'user', content: `# Finding\n${block.raw}\n\n# Test file to write: ${rel}\n# Test command: ${command.replaceAll('{file}', rel)}\n${source ? `\n# Source of ${pathMatch[1]}\n${cutMiddle(source, 12000).text}\n` : ''}${failure ? `\n# Your previous test file\n${code}\n\n# It could not run:\n${failure}\nFix the test file.\n` : ''}\nWrite the test file now.` },
      ],
    });
    if (res.truncated) { failure = 'Output cut off; write a shorter test.'; continue; }
    code = extractCode(res.content);
    await fs.writeFile(path.join(wtNew.dir, rel), code);
    const r = await runShell(command.replaceAll('{file}', rel), { cwd: wtNew.dir, timeout: config.test_timeout_ms });
    const out = extractFailures(r.output);
    if (r.code === 0 && !r.timedOut) return '- Proof: NOT REPRODUCED (a test written for this claim passed; the claim may still be real, the test may be wrong)';
    if (r.timedOut) return `- Proof: INCONCLUSIVE (the repro timed out after ${config.test_timeout_ms} ms)`;
    if (BROKEN_REPRO.test(r.output)) { failure = capText(out, 600); continue; }
    let where = 'fails on the current code';
    if (wtBase) {
      await fs.writeFile(path.join(wtBase.dir, rel), code);
      const b = await runShell(command.replaceAll('{file}', rel), { cwd: wtBase.dir, timeout: config.test_timeout_ms });
      where = b.code === 0 && !b.timedOut ? 'fails on the current code, passes on the base: caused by this change' : 'fails on the base too: PRE-EXISTING, not caused by this change';
    }
    return `- Proof: REPRODUCED (${where})\n  \`\`\`\n  ${capText(out, 500).replace(/\n/g, '\n  ')}\n  \`\`\``;
  }
  return `- Proof: REPRO BROKEN (no runnable test after 3 tries: ${capText(failure, 200).replace(/\s+/g, ' ')})`;
}

const VERIFY_SYSTEM = (goal) => `You are the verifier of a code review. Goal of the review: ${goal}
Below are the code and CANDIDATE findings from several reviewers, each reviewer covering one lens. Reviewers over-claim. Follow this protocol exactly:
STEP 1 - LOCATE: for each candidate, find the quoted code. If it does not exist as quoted, drop the candidate.
STEP 2 - REFUTE: try to prove it wrong: is it handled elsewhere (use the lookup tools), is the scenario impossible, is n really small, does the fix change behaviour? Drop refuted candidates.
STEP 3 - MERGE: candidates with the same root cause become one finding; keep the strongest evidence.
STEP 4 - RANK: HIGH first. Mark CONFIRMED only if you traced it yourself.
STEP 5 - OUTPUT in exactly the format below. Never add findings that no reviewer reported.
${FINDINGS_FORMAT}`;

// Review depth levels. `auto` picks one from the size and risk of the material.
export const DEPTHS = {
  quick: { plan: false, perLens: false, verify: false, lookup: false, gap: false, steps: 0 },
  standard: { plan: true, perLens: false, verify: false, lookup: false, gap: false, steps: 0 },
  thorough: { plan: true, perLens: true, verify: true, lookup: true, gap: false, steps: 8 },
  exhaustive: { plan: true, perLens: true, verify: true, lookup: true, gap: true, steps: 16, effort: 'xhigh' },
};
const DEPTH_ALIAS = { normal: 'standard', deep: 'thorough' };
const RISKY = /\b(auth\w*|secur\w*|crypto\w*|password|token|secret|payment|sql|inject\w*|exec|spawn|eval|lock|concurren\w*|race|migrat\w*|audit|careful\w*)\b/i;

// Pure: the size/risk rule behind depth:"auto". Auto never picks exhaustive unless the goal says so.
export function pickDepth({ lines, goal, material }) {
  const why = [`${lines} changed lines`];
  let level = lines < 40 ? 0 : lines < 300 ? 1 : 2;
  if (RISKY.test(goal) || RISKY.test(material.slice(0, 20000))) { level = Math.min(2, level + 1); why.push('risky area or goal'); }
  if (/\b(exhaustive|every|as thorough as possible|leave nothing)\b/i.test(goal)) { level = 3; why.push('goal asks for exhaustive'); }
  return { name: ['quick', 'standard', 'thorough', 'exhaustive'][level], why: why.join(', ') };
}

function splitDiff(diff) {
  return diff.split(/^(?=diff --git )/m).filter(Boolean);
}

export async function review(args = {}, ctx = {}) {
  const started = Date.now();
  const files = args.files ?? [];
  if (!Array.isArray(files)) throw new Error('"files" must be an array of paths');
  if (args.goal !== undefined && (typeof args.goal !== 'string' || !args.goal.trim())) throw new Error('"goal" must be a non-empty string');
  if (args.lenses !== undefined && !Array.isArray(args.lenses)) throw new Error('"lenses" must be an array of strings or {name, look_for} objects');
  if (args.base !== undefined && (typeof args.base !== 'string' || !args.base || args.base.startsWith('-'))) throw new Error('"base" must be a git ref like "main" or "HEAD~3"');
  if (args.min_confidence !== undefined && !(Number.isInteger(args.min_confidence) && args.min_confidence >= 0 && args.min_confidence <= 100)) throw new Error('"min_confidence" must be an integer 0-100');
  if (args.checks !== undefined && !(Array.isArray(args.checks) && args.checks.every((c) => typeof c === 'string' && c.trim()))) throw new Error('"checks" must be an array of shell commands, e.g. ["npm test"]');
  if (args.prove_command !== undefined && !(typeof args.prove_command === 'string' && args.prove_command.includes('{file}'))) throw new Error('"prove_command" must contain {file}, e.g. "node --test {file}"');
  const minConf = args.min_confidence ?? 70;
  const goal = args.goal?.trim() || DEFAULT_GOAL;
  const wanted = DEPTH_ALIAS[args.depth] || args.depth || 'auto';
  if (wanted !== 'auto' && !DEPTHS[wanted]) throw new Error('"depth" must be "auto", "quick", "standard", "thorough" or "exhaustive"');

  const loaded = await loadConfig(ctx);
  const config = { ...loaded.config, max_tokens: Math.max(loaded.config.max_tokens, 16384) };
  const root = loaded.root;

  // Material: the diff (with 20 lines of context) or whole files.
  const units = [];
  let callers = '';
  if (files.length) {
    for (const rel of files) {
      const abs = await resolveReadable(root, rel, config);
      const bytes = await fs.readFile(abs).catch((err) => { throw new Error(`Cannot read "${rel}": ${err.message}`); });
      if (bytes.subarray(0, 8192).includes(0)) throw new Error(`"${rel}" looks like a binary file`);
      const numbered = decodeText(bytes).split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n');
      units.push(`### File: ${toPosix(path.relative(root, abs))} (line numbers prefixed)\n${numbered}`);
    }
  } else {
    const diff = await git(['diff', '-U20', args.base || 'HEAD'], root);
    if (!diff.trim()) throw new Error(`No changes to review (git diff ${args.base || 'HEAD'} is empty). Pass "base" (e.g. "main") to review a branch, or "files".`);
    units.push(...splitDiff(diff));
    callers = await callerContext(root, diff);
  }

  const { api, model } = await pickBackend(config, 'review', args.model);
  try {
    const info = (await modelInfo(config, config.base_url)).find((m) => m.id === model);
    if (info?.context && config.num_ctx === DEFAULTS.num_ctx) config.num_ctx = info.context;
  } catch { /* context unknown: keep num_ctx */ }

  // Facts the reviewer starts from: the project's own check output, and where the changed names are used.
  let extra = '';
  if (args.checks?.length) { ctx.progress?.('running the project checks'); extra += `\n\n# Facts: output of the project's own checks (a failure here is real, explain or build on it, do not contradict it)\n${await runChecks(root, config, args.checks)}`; }
  if (callers) extra += `\n\n# Other uses of the names this change adds (grep -w, first hits): check each caller still works with the change\n${callers}`;

  const material = units.join('\n');
  const lines = files.length ? material.split('\n').length : material.split('\n').filter((l) => /^[+-](?![+-]{2})/.test(l)).length;
  const picked = wanted === 'auto' ? pickDepth({ lines, goal, material }) : { name: wanted, why: 'requested' };
  const level = DEPTHS[picked.name];
  const deep = level.perLens;
  const effort = args.effort || level.effort;

  // Lenses: the caller's, else planned for this goal and code, else the default bug set.
  let lenses = args.lenses?.length
    ? args.lenses.map((l) => (typeof l === 'string' ? { name: l.slice(0, 40), look_for: l } : { name: String(l.name || 'custom'), look_for: String(l.look_for || l.name) }))
    : null;
  let planned = 'given';
  if (!lenses && level.plan) {
    ctx.progress?.(`${model} is planning the checklist`);
    try { lenses = await planLenses({ config, api, model, goal, sample: units.join('\n').slice(0, 6000) }); } catch { lenses = null; }
    planned = lenses ? 'planned' : 'default';
  }
  lenses ||= DEFAULT_LENSES;
  const system = reviewSystem(goal, lenses);
  dlog('review.plan', { goal, depth: picked.name, why: picked.why, lenses: lenses.map((l) => l.name), planned, model, lines, extra_chars: extra.length });
  // Lookup tools (read_file, grep, list_files) default on for deep reviews.
  const lookup = (args.lookup ?? level.lookup) ? { root, config, steps: level.steps || 8 } : null;

  // Group units so each group fits the model's context (minus the protocol).
  const budget = inputCharBudget(config, units.join('\n')) - system.length - extra.length;
  const groups = [];
  let cur = '';
  for (const u of units) {
    // ponytail: a single file bigger than the budget is cut in the middle; split per hunk if that bites
    const piece = u.length > budget ? cutMiddle(u, Math.max(1000, budget)).text : u;
    if (cur && cur.length + piece.length > budget) { groups.push(cur); cur = ''; }
    cur += `${piece}\n`;
  }
  if (cur) groups.push(cur);

  const focus = (args.focus ? `\n\nExtra focus from the requester: ${args.focus}` : '') + extra;
  const parts = [];
  let inTok = 0;
  let outTok = 0;
  const warnings = new Set();
  const hidden = [];
  let proven = 0;
  let ok = false;
  try {
    const note = lookup ? lookupNote(lookup.steps, root, config.allow_dirs) : '';
    const ask = (sys, group, i, lens) => agentChat({
      config, api, model, tool: 'review', temperature: 0.1, effort,
      messages: [
        { role: 'system', content: sys + note },
        { role: 'user', content: `# Code to review${groups.length > 1 ? ` (part ${i + 1} of ${groups.length})` : ''}\n${group}${focus}${lens ? `\n\n# CHECKLIST for this pass (one lens)\n  1. ${lens.name}: ${lens.look_for}` : ''}\n\nNow run the protocol, every step in order.` },
      ],
      onLookup: (c) => ctx.progress?.(`${model}: ${c.name} ${JSON.stringify(c.args).slice(0, 80)}`),
    }, lookup);
    const tally = (res) => { inTok += res.in_tok; outTok += res.out_tok; if (res.warning) warnings.add(res.warning); };
    for (const [i, group] of groups.entries()) {
      const label = groups.length > 1 ? `# Part ${i + 1}/${groups.length}\n` : '';
      if (!deep) {
        ctx.progress?.(`${model} is reviewing part ${i + 1}/${groups.length}`);
        const res = await ask(system, group, i);
        tally(res);
        parts.push(label + (res.content || '(empty answer)'));
        continue;
      }
      // Deep: one focused pass per lens, in parallel, then one verifier pass over all candidates.
      ctx.progress?.(`${model} is running ${lenses.length} focused passes in parallel (part ${i + 1}/${groups.length})`);
      let finished = 0;
      // A few passes at a time: passes on a server with a prompt cache reuse the shared prefix, and too many at once evict each other.
      const passes = await pool(lenses, config.review_parallel, async (l) => {
        const res = await ask(reviewSystem(goal, null), group, i, l);
        tally(res);
        jobNote(`part ${i + 1}/${groups.length}: ${++finished}/${lenses.length} lens passes done`);
        dlog('review.pass', { lens: l.name, out_tok: res.out_tok, has_findings_section: /## Findings/i.test(res.content || ''), head: (res.content || '').slice(0, 200) });
        return { lens: l.name, text: res.content };
      });
      // A pass that returned nothing did not run: say so instead of reading it as "no findings".
      const empty = passes.filter((x) => !/## Findings/i.test(x.text || '')).map((x) => x.lens);
      if (empty.length) warnings.add(`Warning: ${empty.length} of ${lenses.length} lens passes returned no findings section (empty or cut off) and did NOT run (${empty.join(', ')}). Rerun those lenses with review lenses:[...], or raise answer_tokens/max_tokens if the model ran out while thinking.`);
      const candidates = passes.filter((x) => x.text && !/^\s*## Findings\s*None found\.?\s*$/i.test(x.text.split('## Not checked')[0]));
      if (!candidates.length) { parts.push(`${label}## Findings\nNone found. (${lenses.length} focused passes, no candidates.)`); continue; }
      ctx.progress?.(`${model} is verifying ${candidates.length} candidate reports`);
      const cand = candidates.map((x) => `### Reviewer: ${x.lens}\n${x.text}`).join('\n\n');
      const res = await agentChat({
        config, api, model, tool: 'review-verify', temperature: 0.1, effort,
        messages: [
          { role: 'system', content: VERIFY_SYSTEM(goal) + note },
          { role: 'user', content: `# Code\n${group}\n\n# Candidate findings\n${cand}\n\nNow run the protocol, every step in order.` },
        ],
        onLookup: (c) => ctx.progress?.(`${model} (verify): ${c.name} ${JSON.stringify(c.args).slice(0, 80)}`),
      }, lookup);
      tally(res);
      let verified = res.content || '(empty answer)';
      if (level.gap) {
        // Exhaustive: a "what did we miss" sweep, verified again, appended.
        ctx.progress?.(`${model} is sweeping for missed issues`);
        const gap = await agentChat({
          config, api, model, tool: 'review-gap', temperature: 0.2, effort,
          messages: [
            { role: 'system', content: reviewSystem(goal, [{ name: 'missed-issues', look_for: 'anything serving the goal that the findings below do NOT already cover: other functions, other files, interactions between changes, assumptions that are never checked' }]) + note },
            { role: 'user', content: `# Code to review\n${group}\n\n# Already found (do not repeat)\n${verified}\n\nNow run the protocol, every step in order.` },
          ],
          onLookup: (c) => ctx.progress?.(`${model} (gap): ${c.name} ${JSON.stringify(c.args).slice(0, 80)}`),
        }, lookup);
        tally(gap);
        if (gap.content && !/^\s*## Findings\s*None found/i.test(gap.content)) {
          const second = await agentChat({
            config, api, model, tool: 'review-verify', temperature: 0.1, effort,
            messages: [
              { role: 'system', content: VERIFY_SYSTEM(goal) + note },
              { role: 'user', content: `# Code\n${group}\n\n# Candidate findings\n### Reviewer: missed-issues\n${gap.content}\n\nNow run the protocol, every step in order.` },
            ],
          }, lookup);
          tally(second);
          if (second.content && !/^\s*## Findings\s*None found/i.test(second.content)) verified += `\n\n## Additional findings (second sweep)\n${second.content.replace(/^\s*## Findings\s*/i, '')}`;
        }
      }
      parts.push(label + verified);
    }
    // Confidence filter: low-confidence findings are listed by title only, so recall is not lost silently.
    for (let i = 0; i < parts.length; i++) {
      const f = filterFindings(parts[i], minConf);
      parts[i] = f.text;
      hidden.push(...f.hidden);
      dlog('review.filter', { part: i, min: minConf, hidden: f.hidden });
    }
    // Proof: write and run a repro for the top findings.
    if (args.prove_command) {
      const ext = args.prove_ext || 'mjs';
      const targets = [];
      for (const [pi, part] of parts.entries()) {
        const f = parseFindings(part);
        f.blocks.forEach((b, bi) => { if (b.sev === 'HIGH' || b.sev === 'MEDIUM') targets.push({ pi, bi, f, b }); });
      }
      const chosen = targets.slice(0, 5);
      if (chosen.length) {
        ctx.progress?.(`${model} is writing repro tests for ${chosen.length} findings`);
        let wtNew; let wtBase;
        try {
          wtNew = await createWorktree(root, config.link_dirs);
          if (!files.length) wtBase = await createWorktree(root, config.link_dirs, { clean: true, ref: args.base || 'HEAD' });
          const proofs = await Promise.all(chosen.map((t, n) => proveFinding({ config, api, model, root, block: t.b, command: args.prove_command, ext, n, wtNew, wtBase })
            .catch((err) => `- Proof: INCONCLUSIVE (${err.message.slice(0, 150)})`)));
          dlog('review.prove', { findings: chosen.map((t, n) => ({ title: t.b.title, proof: proofs[n].split('\n')[0] })) });
          chosen.forEach((t, n) => { t.b.raw = `${t.b.raw.replace(/\s+$/, '')}\n${proofs[n]}\n`; });
          for (const pi of new Set(chosen.map((t) => t.pi))) parts[pi] = joinFindings(chosen.find((t) => t.pi === pi).f);
          proven = chosen.length;
        } finally {
          for (const wt of [wtNew, wtBase]) if (wt) await removeWorktree(root, wt).catch(() => {});
        }
      }
    }
    ok = true;
  } finally {
    await logRun(config, { tool: 'review', model, api, ok, attempts: 1, in_tok: inTok, out_tok: outTok, ms: Date.now() - started });
  }
  return [...parts, ...warnings,
    hidden.length ? `Hidden (confidence under ${minConf}): ${hidden.join('; ')}. Pass min_confidence:0 to show them.` : '',
    `Goal: ${goal}\nLenses (${planned}): ${lenses.map((l) => l.name).join(', ')}\nDepth: ${picked.name} (${picked.why})${lookup ? ' · lookup tools on' : ''}${args.checks?.length ? ` · ${args.checks.length} checks run` : ''}${proven ? ` · ${proven} repro tests` : ''}`,
    `— ${model} · ${seconds(Date.now() - started)}s · ${groups.length} part${groups.length === 1 ? '' : 's'} · ${inTok} input tokens read locally. `
    + 'Local-model findings are leads: confirm each HIGH finding in the code; for speed claims, measure before and after.'].filter(Boolean).join('\n\n');
}

// ---------------------------------------------------------------------------
// Tool: cancel
// ---------------------------------------------------------------------------

const QUICK_TOOLS = new Set(['status', 'models', 'configure', 'cancel']);

// Stops running tool calls: aborts their model requests and makes loops stop at the next step.
// A test command already running in delegate finishes (it is bounded by test_timeout_ms).
export async function cancel(args = {}) {
  if (args.id !== undefined && !Number.isInteger(args.id)) throw new Error('"id" must be a job number from the status tool');
  const me = jobStore.getStore()?.id;
  const targets = [...jobs.values()].filter((j) => j.id !== me && (args.id === undefined ? !QUICK_TOOLS.has(j.tool) : j.id === args.id));
  if (!targets.length) return args.id === undefined ? 'Nothing is running.' : `No running job ${args.id}. Call status for the job numbers.`;
  for (const j of targets) {
    dlog('cancel', { target: j.id, tool: j.tool, runs: j.runs.size });
    j.cancelled = true;
    for (const r of j.runs) r.cancel?.();
  }
  return `Cancelled ${targets.length === 1 ? 'job' : 'jobs'}: ${targets.map((j) => `${j.id} (${j.tool}, ${seconds(Date.now() - j.started)}s)`).join(', ')}. `
    + 'Their model requests are aborted; each call returns an error "Cancelled by the cancel tool".';
}

// ---------------------------------------------------------------------------
// Tool: ask_repo
// ---------------------------------------------------------------------------

const ASK_REPO_SYSTEM = `You answer a question about a code repository. You have read-only tools: list_files, grep, read_file. Follow this protocol exactly.
1. Restate the question in one line and name what you must find (functions, files, config, flows).
2. Search: grep for the key names, then list_files where the layout is unclear. Several searches with different words beat one.
3. Read: read_file the relevant code. Read the real lines, never answer from a grep line alone when the logic matters.
4. Follow the trail: callers, callees, config, where a value is set. Stop when the question is answered.
5. Answer: lead with the direct answer, then the evidence. EVERY claim cites file:line (e.g. src/a.js:42). Quote short code only when it carries the point.
6. Say plainly what you could not find or did not verify. Never fill a gap from general knowledge or guesses: "not found in the repo" is a valid answer.`;

export async function ask_repo(args = {}, ctx = {}) {
  const started = Date.now();
  if (typeof args.question !== 'string' || !args.question.trim()) throw new Error('"question" is required');
  if (args.steps !== undefined && !(Number.isInteger(args.steps) && args.steps >= 1 && args.steps <= 40)) throw new Error('"steps" must be an integer 1-40');
  const loaded = await loadConfig(ctx);
  const config = answerConfig(loaded.config);
  const root = loaded.root;
  const steps = args.steps || 16;
  const { api, model } = await pickBackend(config, 'review', args.model);
  let tally = null;
  let calls = 0;
  let ok = false;
  try {
    ctx.progress?.(`${model} is searching the repo`);
    const res = await agentChat({
      config, api, model, tool: 'ask_repo', temperature: 0.1, effort: args.effort,
      messages: [
        { role: 'system', content: ASK_REPO_SYSTEM + lookupNote(steps, root, config.allow_dirs) },
        { role: 'user', content: `# Question\n${args.question}\n\nRun the protocol. Cite file:line for every claim.` },
      ],
      onLookup: (c) => { calls++; ctx.progress?.(`${model}: ${c.name} ${JSON.stringify(c.args).slice(0, 80)}`); },
    }, { root, config, steps });
    tally = res;
    ok = true;
    return [res.content || '(empty answer)', res.warning,
      `— ${model} · ${seconds(Date.now() - started)}s · ${calls} lookups · ${res.in_tok} input tokens read locally. Citations are leads: open the cited lines before relying on them.`].filter(Boolean).join('\n\n');
  } finally {
    await logRun(config, { tool: 'ask_repo', model, api, ok, attempts: 1, in_tok: tally?.in_tok || 0, out_tok: tally?.out_tok || 0, ms: Date.now() - started });
  }
}
