#!/usr/bin/env node
/**
 * deepaigate - DeepAI Code as a self-contained OpenAI-compatible API.
 *
 * One file, zero dependencies, Node >= 20.3. It replaces the whole repo-local
 * gateway + shim + probe tooling with a single drop-in you can `scp` to a box
 * that has never seen the DeepAI Code app.
 *
 * What it provides
 *   GET  /healthz                 health + signed-in + account balance/allowance
 *   GET  /v1/models               catalog with billing metadata (premier, theos_per_request)
 *   GET  /v1/models/:id           one model, same shape as the list entry
 *   GET  /v1/billing              balance, allowance, and the free/paid split
 *   POST /v1/chat/completions     forwarded to the lane, SSE passed through byte-for-byte
 *   POST /v1/responses            forwarded (the lane only serves Responses models here)
 *
 * What the lane requires (measured, see selftest)
 *   - the account `api-key` header: the only credential
 *   - `X-DeepAI-Code-Theos: <lane version>` (9 for app 0.3.59); validated before auth
 *   Everything else - app install, DAS1 store, machine digest, instance header,
 *   /theos check-in, attested proof - is optional. This file still sends the
 *   check-in (it is how balance is read) and the machine digest (portable:
 *   Windows SMBIOS/MachineGuid, macOS IOPlatformUUID, Linux /etc/machine-id).
 *
 * Commands
 *   deepaigate                       same as start
 *   deepaigate run [flags]           foreground; use this under systemd/docker
 *   deepaigate start [flags]         detached; waits for health, then returns
 *   deepaigate stop                  stop the process that owns the pid file
 *   deepaigate status                health + balance; exit 1 when down
 *   deepaigate models [--json]       catalog table (works without a running server)
 *   deepaigate billing [--json]      balance + free/paid split
 *   deepaigate selftest              prove what the lane actually requires
 *   deepaigate config                emit env/clients/systemd/dockerfile
 *   deepaigate key [--force]         print the account key, for bootstrapping
 *   deepaigate init [--file f]       write a locked .env from the app's store, verify it,
 *                                    print only a fingerprint - the credential is never echoed
 *   deepaigate lock [--file f]       re-apply 600/ACL to the .env (after scp, say)
 *
 * Credentials may come from a .env: --env-file <path>, $DEEPAI_ENV_FILE, or the first of
 * ./.env, <script dir>/.env, <state dir>/.env. Real environment variables always win.
 *
 * Flags (all commands that talk to the lane accept them)
 *   --port 8787            --host 127.0.0.1       bind address
 *   --token <secret>       require this bearer token (DEEPAI_GATEWAY_TOKEN)
 *   --key <api-key>        account key (DEEPAI_API_KEY, else the app's store)
 *   --base <url>           lane origin           --lane 9     --app-version 0.3.59
 *   --state-dir <dir>      pid + log + secret store location
 *   --log <file>           append request log     --no-log      silence it
 *   --no-check-in          skip /theos (no balance in /healthz)
 *   --default-model <id>   served when the harness names no model or an unknown one
 *   --strict-model         reject unknown ids instead of remapping to the default
 *   --no-cors              drop the permissive CORS headers (on by default for browser clients)
 *   --machine-digest <h>   pin X-DeepAI-Code-Machine (DEEPAI_MACHINE_DIGEST)
 *   --machine-uuid <u>     derive the digest from this id instead of this machine
 *
 * NOTE: DeepAI's app bundle states the lane is for the DeepAI Code app (ToS
 * section 4). This is a personal-use bridge for your own account: do not
 * redistribute it, and do not expose the port without --token + TLS.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ARGV = process.argv.slice(2);

/* ---------- arguments ---------- */

const COMMANDS = new Set(['run', 'start', 'stop', 'status', 'models', 'billing', 'selftest', 'config', 'key', 'init', 'lock', 'help']);
const first = ARGV[0];
const COMMAND = first && COMMANDS.has(first) ? first : 'start';
const REST = first && COMMANDS.has(first) ? ARGV.slice(1) : ARGV;
const DETACHED_CHILD = REST.includes('--detached-child');

function flag(name) {
  const i = REST.indexOf('--' + name);
  if (i === -1) return undefined;
  const next = REST[i + 1];
  return next === undefined || next.startsWith('--') ? true : next;
}
const has = (name) => flag(name) === true;
const env = process.env;

function stateDir() {
  return String(flag('state-dir') ?? env.DEEPAI_CODE_HOME ?? env.T3CODE_HOME ?? path.join(os.homedir(), '.deepai-code'));
}
function intFlag(name, fallback) {
  const raw = flag(name) ?? env[`DEEPAI_GATEWAY_${name.toUpperCase()}`];
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/* ---------- .env ---------- */
/* Loaded before the constants below, so DEEPAI_API_KEY / DEEPAI_GATEWAY_TOKEN can
 * come from a file. Real environment variables always win over the file; the file
 * is never read from anywhere the user did not point at. */

const ENV_FROM_FILE = new Map();

function parseEnv(text) {
  const out = new Map();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out.set(name, value);
  }
  return out;
}

function envCandidates() {
  const explicit = flag('env-file') ?? env.DEEPAI_ENV_FILE;
  if (typeof explicit === 'string' && explicit !== 'true') return [path.resolve(explicit)];
  return [path.join(process.cwd(), '.env'), path.join(path.dirname(SELF), '.env'), path.join(stateDir(), '.env')];
}

function loadEnvFile() {
  for (const candidate of envCandidates()) {
    let text;
    try { text = fs.readFileSync(candidate, 'utf8'); } catch { continue; }
    const parsed = parseEnv(text);
    for (const [name, value] of parsed) {
      if (process.env[name] === undefined) {
        process.env[name] = value;
        ENV_FROM_FILE.set(name, candidate);
      }
    }
    ENV_FILE_PATH = candidate;
    // Self-enforcing lock: every run re-asserts the mode, so a copy that loosened it
    // (rsync, scp, a careless editor) is tightened the moment the gateway starts.
    if (process.platform !== 'win32') {
      try {
        const mode = fs.statSync(candidate).mode & 0o777;
        if ((mode & 0o077) !== 0) {
          fs.chmodSync(candidate, 0o600);
          process.stderr.write(`deepaigate: ${candidate} was mode ${mode.toString(8)}; tightened to 600
`);
        }
      } catch { /* read-only mount: nothing to enforce */ }
    }
    return candidate;
  }
  return null;
}

let ENV_FILE_PATH = null;
loadEnvFile();

const PORT = intFlag('port', 8787);
const HOST = String(flag('host') ?? env.DEEPAI_GATEWAY_HOST ?? '127.0.0.1');
const GATEWAY_TOKEN = String(flag('token') ?? env.DEEPAI_GATEWAY_TOKEN ?? '');
const LANE_BASE = String(flag('base') ?? env.DEEPAI_MODEL_BASE ?? 'https://api2.deepai.org/deepai_code').replace(/\/+$/, '');
const LANE = String(flag('lane') ?? env.DEEPAI_LANE_VERSION ?? '9');
const VERSION = String(flag('app-version') ?? env.DEEPAI_APP_VERSION ?? '0.3.59');
const CHECK_IN = !has('no-check-in');
const STRICT_MODEL = has('strict-model');
const CORS = !has('no-cors');
const MAX_BODY = 32 * 1024 * 1024;
const INSTANCE = crypto.randomBytes(16).toString('hex');
const BASE_URL = `http://${HOST}:${PORT}`;
const PID_FILE = path.join(stateDir(), 'gateway.pid');
const LOG_FILE = String(flag('log') ?? env.DEEPAI_GATEWAY_LOG ?? path.join(stateDir(), 'logs', 'gateway.log'));
// File logging is opt-in (--log <path> or DEEPAI_GATEWAY_LOG): a detached start already
// redirects stdio into LOG_FILE, and writing the same line twice produced duplicates.
const LOG_ON = !has('no-log') && env.DEEPAI_GATEWAY_LOG !== '0' && Boolean(flag('log') || env.DEEPAI_GATEWAY_LOG);

/* ---------- logging ---------- */

let logFd = null;
function logFile() {
  if (!LOG_ON || logFd !== null) return logFd;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    logFd = fs.openSync(LOG_FILE, 'a');
  } catch {
    logFd = null;
  }
  return logFd;
}
function log(...parts) {
  const line = new Date().toISOString().slice(11, 19) + ' ' + parts.join(' ');
  process.stderr.write(line + '\n');
  const fd = logFile();
  if (fd !== null) { try { fs.writeSync(fd, line + '\n'); } catch { /* ignore */ } }
}
const say = (...parts) => process.stdout.write(parts.join(' ') + '\n');

/* ---------- credentials ---------- */

const KEY_SOURCE = { from: null, key: null };

function openDas1(bytes) {
  const key = crypto.createHash('sha256').update('deepai-code saved secret v1').digest();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(4, 16));
  decipher.setAuthTag(bytes.subarray(16, 32));
  return Buffer.concat([decipher.update(bytes.subarray(32)), decipher.final()]).toString('utf8');
}

function readStoredKey() {
  const file = path.join(stateDir(), 'userdata', 'secrets', 'deepai-account.bin');
  const raw = fs.readFileSync(file);
  const plain = raw.subarray(0, 4).toString('latin1') === 'DAS1' ? openDas1(raw) : raw.toString('utf8');
  const account = JSON.parse(plain);
  return typeof account.apiKey === 'string' && account.apiKey.length > 0 ? account.apiKey : null;
}

function resolveKey() {
  if (KEY_SOURCE.from) return KEY_SOURCE.key;
  const direct = flag('key') ?? env.DEEPAI_API_KEY;
  if (typeof direct === 'string' && direct.length > 0 && direct !== 'true') {
    KEY_SOURCE.key = direct;
    KEY_SOURCE.from = flag('key') ? '--key'
      : ENV_FROM_FILE.has('DEEPAI_API_KEY') ? `env file ${ENV_FROM_FILE.get('DEEPAI_API_KEY')}`
      : 'DEEPAI_API_KEY';
    return KEY_SOURCE.key;
  }
  try {
    const stored = readStoredKey();
    if (stored) { KEY_SOURCE.key = stored; KEY_SOURCE.from = 'app secret store'; return stored; }
  } catch { /* no store on this box */ }
  KEY_SOURCE.key = null;
  KEY_SOURCE.from = null;
  return null;
}

/* ---------- lane headers ---------- */

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const PLACEHOLDERS = new Set(['00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff', '03000200-0400-0500-0006-000700080009']);

function run(file, args) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { encoding: 'utf8', timeout: 10000, windowsHide: true }, (error, stdout) => resolve(error ? '' : stdout));
    } catch { resolve(''); }
  });
}
function pickUuid(text) {
  const value = UUID_RE.exec(text ?? '')?.[0]?.toLowerCase();
  return value && !PLACEHOLDERS.has(value) ? value : null;
}

async function detectMachineId() {
  const pinned = flag('machine-digest') ?? env.DEEPAI_MACHINE_DIGEST;
  if (typeof pinned === 'string' && pinned !== 'true') return pinned;
  const override = flag('machine-uuid') ?? env.DEEPAI_MACHINE_UUID;
  let raw = typeof override === 'string' && override !== 'true' ? pickUuid(override) : null;
  if (!raw && process.platform === 'win32') {
    raw = pickUuid(await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_ComputerSystemProduct).UUID']));
    if (!raw) raw = pickUuid(/MachineGuid\s+REG_SZ\s+(\S+)/.exec(await run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']))?.[1] ?? '');
  } else if (!raw && process.platform === 'darwin') {
    raw = pickUuid(/"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(await run('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']))?.[1] ?? '');
  } else if (!raw) {
    for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        const id = fs.readFileSync(file, 'utf8').trim().toLowerCase();
        if (/^[0-9a-f]{32}$/.test(id) && !/^0+$/.test(id)) { raw = id; break; }
      } catch { /* next */ }
    }
  }
  return raw ? crypto.createHash('sha256').update(raw).digest('hex') : null;
}

let machinePromise;
function machineHeaders() {
  machinePromise ??= detectMachineId();
  return machinePromise.then((digest) => (digest ? { 'X-DeepAI-Code-Machine': digest } : {}));
}

const laneHeaders = () => ({ 'X-DeepAI-Code-Theos': LANE, 'X-DeepAI-Code-Instance': INSTANCE });

async function laneFetch(route, { method = 'GET', headers = {}, body, timeout = 120000 } = {}) {
  const key = resolveKey();
  if (!key) throw Object.assign(new Error('no DeepAI account key: set DEEPAI_API_KEY, pass --key, or run `deepaigate key` on a machine that has the app'), { code: 'no_account' });
  const response = await fetch(`${LANE_BASE}${route}`, {
    method,
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...laneHeaders(), ...(await machineHeaders()), 'api-key': key, ...headers },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  });
  return response;
}

/* ---------- check-in ---------- */

let checkIn = null;
let checkInPending = null;

async function ensureCheckIn(force = false) {
  if (!CHECK_IN) return;
  if (!force && checkIn && Date.now() - checkIn.at < (checkIn.seconds * 1000) / 2) return;
  // Single-flight: a request arriving while the first check-in is still in the air must
  // not open a second one (each returns a fresh nonce and the last one wins).
  if (checkInPending) return checkInPending;
  checkInPending = doCheckIn().finally(() => { checkInPending = null; });
  return checkInPending;
}

async function doCheckIn() {
  const headers = { 'X-DeepAI-Code-Beacon': `v=${VERSION};up=${Math.floor(process.uptime())};pi=1;focus=1` };
  if (checkIn?.nonce) headers['X-DeepAI-Code-Check-In'] = checkIn.nonce;
  const response = await laneFetch('/theos', { headers, timeout: 15000 });
  const payload = await response.json().catch(() => null);
  const next = payload?.check_in;
  if (next && typeof next.nonce === 'string' && typeof next.seconds === 'number' && next.seconds > 0) {
    const { nonce: _nonce, check_in: inner, ...publicInfo } = payload;
    checkIn = { nonce: next.nonce, seconds: next.seconds, at: Date.now(), info: { ...publicInfo, check_in: { seconds: inner.seconds } } };
    log('check-in ok, renew in', Math.round(next.seconds / 2) + 's');
  } else if (!response.ok) {
    log('check-in failed', response.status, payload?.error?.code ?? payload?.error?.message ?? '');
  }
}

/* ---------- catalog ---------- */

let catalog = null;

async function models(force = false) {
  if (!force && catalog && Date.now() - catalog.at < 5 * 60 * 1000) return catalog.list;
  const response = await laneFetch('/models', { timeout: 30000 });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw Object.assign(new Error(`catalog ${response.status} ${detail?.error?.code ?? ''}`.trim()), { status: response.status });
  }
  const payload = await response.json();
  const list = Array.isArray(payload?.models) ? payload.models : [];
  catalog = { at: Date.now(), list };
  return list;
}

function modelJson(model) {
  return {
    id: model.id,
    object: 'model',
    created: 0,
    owned_by: 'deepai',
    name: model.name ?? model.id,
    context_window: model.contextWindow,
    max_tokens: model.maxTokens,
    reasoning: Boolean(model.reasoning),
    input: model.input ?? ['text'],
    premier: Boolean(model.premier),
    theos_per_request: model.theosPerRequest ?? null,
    api: model.api ?? null,
  };
}

/* ---------- http helpers ---------- */

function json(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  response.end(text);
}
function failure(response, status, message, code = 'gateway_error') {
  json(response, status, { error: { message, type: code, code } });
}
async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('Request body too large.'), { status: 413, code: 'too_large' });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function authorized(request) {
  if (!GATEWAY_TOKEN) return true;
  const given = (request.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim() || String(request.headers['x-api-key'] ?? '');
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(GATEWAY_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

/* Reports which upstream model actually answered, without touching the bytes. */
function servedTap(onName) {
  let head = '';
  let reported = false;
  const report = (name) => { if (!reported) { reported = true; onName(name); } };
  return new Transform({
    transform(chunk, _encoding, callback) {
      if (!reported) {
        head += chunk.toString('latin1');
        const match = /"model"\s*:\s*"([^"\\]{1,160})"/.exec(head);
        if (match) report(match[1]);
        else if (head.length > 16384) report(null);
      }
      this.push(chunk);
      callback();
    },
    flush(callback) { report(null); callback(); },
  });
}

/* ---------- relay ---------- */

async function relay(request, response, upstreamPath) {
  const started = Date.now();
  const raw = await readBody(request);
  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return failure(response, 400, 'Body must be JSON.', 'invalid_json');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failure(response, 400, 'Body must be a JSON object.', 'invalid_json');
  if (payload.stream === undefined) payload.stream = false; // the lane streams by default

  await ensureCheckIn().catch((error) => log('check-in error', error.message));

  let list = [];
  try { list = await models(); } catch { /* fall through to the default model */ }
  if (!payload.model || typeof payload.model !== 'string') {
    const fallback = flag('default-model') ?? env.DEEPAI_DEFAULT_MODEL ?? list[0]?.id;
    if (!fallback) return failure(response, 400, 'No model given and the catalog is empty.', 'model_required');
    payload.model = fallback;
  } else if (list.length > 0 && !list.some((entry) => entry.id === payload.model)) {
    const known = list[0]?.id;
    if (STRICT_MODEL) return failure(response, 404, `Model '${payload.model}' is not in the catalog.`, 'model_not_found');
    if (known) {
      log('unknown model', payload.model, '-> default', known);
      payload.model = known;
    }
  }

  const headers = {};
  const affinity = request.headers['x-session-affinity'];
  if (typeof affinity === 'string' && /^[A-Za-z0-9._:-]{1,256}$/.test(affinity)) headers['X-Session-Affinity'] = affinity;

  const controller = new AbortController();
  response.on('close', () => { if (!response.writableEnded) controller.abort(); });

  let upstream;
  try {
    upstream = await laneFetch(upstreamPath, {
      method: 'POST',
      headers,
      body: payload,
      timeout: 600000,
    });
  } catch (error) {
    log('lane error', error?.message ?? error);
    return failure(response, error?.status ?? 502, `Upstream unreachable: ${error?.message ?? error}`, 'upstream_error');
  }

  const type = upstream.headers.get('content-type') ?? 'application/json';
  response.writeHead(upstream.status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  let served = null;
  const announce = () => log('POST', '/v1' + upstreamPath, 'model=' + payload.model, 'served=' + (served ?? '?'), 'stream=' + (payload.stream ? 1 : 0), '->', upstream.status, (Date.now() - started) + 'ms');
  if (!upstream.body) { announce(); return response.end(); }
  const stream = Readable.fromWeb(upstream.body);
  const tap = servedTap((name) => { served = name; });
  let announced = false;
  const once = () => { if (!announced) { announced = true; announce(); } };
  stream.on('error', () => response.destroy());
  response.on('close', () => { stream.destroy(); tap.destroy(); once(); });
  response.on('finish', once);
  stream.pipe(tap).pipe(response);
}

/* ---------- server ---------- */

const started = Date.now();
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const route = url.pathname.replace(/(.)\/+$/, '$1');
  // Secure mode is not merely "omit response headers": reject browser-origin
  // requests outright so a page cannot blind-POST to the credentialed localhost
  // service (no-cors fetch) and spend the account without being able to read a reply.
  if (!CORS && request.headers.origin) {
    response.setHeader('Cache-Control', 'no-store');
    return failure(response, 403, 'Browser-origin requests are disabled (gateway started with --no-cors).', 'browser_origin_forbidden');
  }
  if (CORS) {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,X-Session-Affinity,X-Api-Key');
    response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  }
  if (request.method === 'OPTIONS') { response.writeHead(204); return response.end(); }

  try {
    if (route === '/healthz' || route === '/health') {
      const key = resolveKey();
      // With a gateway token set, the account details stay behind it; a probe still gets liveness.
      if (GATEWAY_TOKEN && !authorized(request)) {
        return json(response, 200, { ok: true, signedIn: Boolean(key), gatewayAuth: true, uptime: Math.floor((Date.now() - started) / 1000) });
      }
      let count = catalog?.list?.length ?? null;
      if (key && count === null) count = await models().then((l) => l.length).catch(() => null);
      return json(response, 200, {
        ok: true,
        signedIn: Boolean(key),
        keySource: KEY_SOURCE.from,
        version: VERSION,
        lane: Number(LANE),
        endpoint: LANE_BASE,
        checkedIn: Boolean(checkIn),
        checkIn: checkIn?.info ?? null,
        models: count,
        gatewayAuth: Boolean(GATEWAY_TOKEN),
        cors: CORS,
        strictModel: STRICT_MODEL,
        uptime: Math.floor((Date.now() - started) / 1000),
      });
    }
    if (!authorized(request)) return failure(response, 401, 'Invalid gateway token.', 'unauthorized');
    if (!resolveKey()) return failure(response, 503, 'No DeepAI account found. Set DEEPAI_API_KEY or --key (`deepaigate key` prints it from an app install).', 'no_account');

    if (request.method === 'GET' && (route === '/v1/models' || route === '/models')) {
      const list = await models(url.searchParams.get('refresh') === '1');
      return json(response, 200, { object: 'list', data: list.map(modelJson) });
    }
    const single = /^\/(?:v1\/)?models\/([^/]+)$/.exec(route);
    if (request.method === 'GET' && single) {
      const id = decodeURIComponent(single[1]);
      const model = (await models()).find((entry) => entry.id === id);
      if (!model) return failure(response, 404, `No such model '${id}'.`, 'model_not_found');
      return json(response, 200, modelJson(model));
    }
    if (request.method === 'GET' && (route === '/v1/billing' || route === '/billing')) {
      await ensureCheckIn(true).catch((error) => log('check-in error', error.message));
      const list = await models().catch(() => []);
      const free = [];
      const paid = [];
      for (const model of list.map(modelJson)) {
        (String(model.theos_per_request) === '0' ? free : paid).push({ id: model.id, theos_per_request: model.theos_per_request });
      }
      return json(response, 200, {
        balance: checkIn?.info?.balance ?? null,
        granted: checkIn?.info?.granted ?? null,
        purchased: checkIn?.info?.purchased ?? null,
        refresh_at: checkIn?.info?.refresh_at ?? null,
        banking: checkIn?.info?.banking ?? null,
        free,
        paid,
      });
    }
    if (request.method === 'POST' && (route === '/v1/chat/completions' || route === '/chat/completions')) return await relay(request, response, '/chat/completions');
    if (request.method === 'POST' && (route === '/v1/responses' || route === '/responses')) return await relay(request, response, '/responses');
    if (request.method === 'POST' && route === '/v1/embeddings') return failure(response, 501, 'The lane does not expose embeddings.', 'not_implemented');

    return failure(response, 404, 'Unknown endpoint.', 'not_found');
  } catch (error) {
    if (response.headersSent) return response.destroy();
    log('handler error', error?.message ?? error);
    return failure(response, error?.status ?? 500, String(error?.message ?? error), error?.code ?? 'gateway_error');
  }
});

/* ---------- process commands ---------- */

function readPid() {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function health(timeoutMs = 1500) {
  try {
    const response = await fetch(`${BASE_URL}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: GATEWAY_TOKEN ? { Authorization: `Bearer ${GATEWAY_TOKEN}` } : {},
    });
    if (!response.ok) return null;
    return await response.json();
  } catch { return null; }
}

async function waitHealthy(ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const body = await health(900);
    if (body?.ok) return body;
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

function passFlags() {
  const out = [];
  for (let i = 0; i < REST.length; i++) {
    const arg = REST[i];
    if (!arg.startsWith('--')) continue;
    const name = arg.slice(2);
    if (name === 'detached-child') continue;
    out.push(arg);
    const next = REST[i + 1];
    if (next !== undefined && !next.startsWith('--')) { out.push(next); i++; }
  }
  return out;
}

async function cmdRun() {
  if (!resolveKey()) {
    log('no account key: set DEEPAI_API_KEY, pass --key, or copy one with `deepaigate key`');
    process.exitCode = 1;
    return;
  }
  const listening = await new Promise((resolve) => {
    server.once('error', (error) => resolve(error));
    server.listen(PORT, HOST, () => resolve(null));
  });
  if (listening) {
    log('listen failed', listening.code ?? '', listening.message);
    process.stderr.write(`deepaigate: cannot listen on ${HOST}:${PORT}: ${listening.message}\n`);
    process.exitCode = 1;
    return;
  }
  const url = `${BASE_URL}/v1`;
  say(`deepaigate up: ${url} (pid ${process.pid}, signed in via ${KEY_SOURCE.from})`);
  say(`log: ${LOG_ON ? LOG_FILE : 'stderr'}`);
  log('listening', url, 'lane', LANE, 'version', VERSION, 'strict', STRICT_MODEL);
  try { fs.mkdirSync(stateDir(), { recursive: true }); fs.writeFileSync(PID_FILE, String(process.pid)); } catch { /* read-only box */ }
  await ensureCheckIn(true).catch((error) => log('check-in error', error.message));
  try { const list = await models(true); log('models:', list.length); }
  catch (error) { log('catalog error', error.message); }

  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    log('shutting down', signal);
    if (readPid() === process.pid) { try { fs.unlinkSync(PID_FILE); } catch { /* ignore */ } }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => shutdown(signal));
}

async function cmdStart() {
  const current = await health();
  if (current?.ok) { say(`already running: ${BASE_URL}/v1 (pid ${readPid() ?? '?'})`); return; }
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  } catch { /* ignore */ }
  const fd = has('no-log') ? 'ignore' : fs.openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, [SELF, 'run', ...passFlags(), '--detached-child'], {
    detached: true,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    env: { ...process.env, ...(KEY_SOURCE.key ? { DEEPAI_API_KEY: KEY_SOURCE.key } : {}) },
  });
  child.on('error', () => {});
  child.unref();
  const body = await waitHealthy(30000);
  if (!body) {
    say(`start failed: no healthy gateway on ${BASE_URL} after 30s`);
    say(`check the log: ${LOG_FILE}`);
    process.exitCode = 1;
    return;
  }
  say(`deepaigate up: ${BASE_URL}/v1 (pid ${readPid() ?? child.pid}, signed in: ${body.signedIn}${body.checkIn?.balance ? `, theos ${body.checkIn.balance}/${body.checkIn.granted}` : ''})`);
  say(`log: ${has('no-log') ? '(off)' : LOG_FILE}`);
}

function processCommandLine(pid) {
  try {
    if (process.platform === 'linux') {
      return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
    }
    if (process.platform === 'darwin') {
      const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 });
      return r.status === 0 ? String(r.stdout || '').trim() : '';
    }
    if (process.platform === 'win32') {
      const r = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${Math.floor(pid)}" | Select-Object -ExpandProperty CommandLine)`,
      ], { encoding: 'utf8', timeout: 10000, windowsHide: true });
      return r.status === 0 ? String(r.stdout || '').trim() : '';
    }
  } catch { /* fail closed below */ }
  return '';
}

function cmdStop() {
  const pid = readPid();
  if (!pid) { say('no gateway pid recorded'); process.exitCode = 1; return; }
  if (!alive(pid)) {
    try { fs.unlinkSync(PID_FILE); } catch { /* ignore */ }
    say(`pid ${pid} is not running (stale pid file cleared)`);
    return;
  }
  // A pid file can survive a crash/reboot while the OS recycles the pid for an
  // unrelated process. Never signal it until its command line proves it is this
  // gateway script; if identity cannot be read, fail closed and leave the file.
  const commandLine = processCommandLine(pid);
  if (!commandLine) {
    say(`pid ${pid} is running but its command line could not be verified; refusing to stop it (pid file left: ${PID_FILE})`);
    process.exitCode = 1;
    return;
  }
  const marker = path.basename(SELF).toLowerCase();
  if (!commandLine.toLowerCase().includes(marker)) {
    try { fs.unlinkSync(PID_FILE); } catch { /* ignore */ }
    say(`pid ${pid} is not this gateway; refused to stop an unrelated process (stale pid file cleared)`);
    process.exitCode = 1;
    return;
  }
  try { process.kill(pid, 'SIGTERM'); } catch (error) { say(`could not stop pid ${pid}: ${error.message}`); process.exitCode = 1; return; }
  // Windows turns SIGTERM into TerminateProcess, so the child never runs its cleanup: clear the file here.
  try { fs.unlinkSync(PID_FILE); } catch { /* already gone */ }
  say(`stopped pid ${pid}`);
}

async function cmdStatus() {
  const body = await health();
  const pid = readPid();
  if (!body?.ok) {
    const dead = pid && !alive(pid);
    if (dead) { try { fs.unlinkSync(PID_FILE); } catch { /* ignore */ } }
    say(`down: ${BASE_URL}/v1${pid ? ` (pid ${pid} recorded${dead ? ', dead - cleared' : ', but not answering'})` : ''}`);
    process.exitCode = 1;
    return;
  }
  const bits = [`up: ${BASE_URL}/v1`, `pid ${pid ?? '?'}`, `signedIn=${body.signedIn}`];
  if (body.lane !== undefined) bits.push(`lane=${body.lane}`, `models=${body.models ?? '?'}`);
  if (body.gatewayAuth && body.lane === undefined) bits.push('(pass --token for account details)');
  if (body.checkIn?.balance) bits.push(`theos=${body.checkIn.balance}/${body.checkIn.granted}`, `refill=${body.checkIn.refresh_at}`);
  if (body.gatewayAuth) bits.push('token=on');
  say(bits.filter(Boolean).join(' '));
}

async function cmdModels() {
  const list = await models(has('refresh'));
  const rows = list.map(modelJson);
  if (has('json')) return say(JSON.stringify({ object: 'list', data: rows }, null, 2));
  const cost = (m) => (String(m.theos_per_request) === '0' ? 0 : Number(m.theos_per_request) || 0);
  rows.sort((a, b) => cost(a) - cost(b) || a.id.localeCompare(b.id));
  const width = Math.max(...rows.map((row) => row.id.length));
  say(`${rows.length} models on ${LANE_BASE}\n`);
  for (const row of rows) {
    const tag = String(row.theos_per_request) === '0' ? 'free' : `${row.theos_per_request} theos`;
    say(`  ${row.id.padEnd(width)}  ${tag.padEnd(9)}  ${String(row.context_window).padStart(7)} ctx  ${row.premier ? 'premier' : 'standard'}  ${row.name}`);
  }
  const free = rows.filter((row) => String(row.theos_per_request) === '0').length;
  say(`\n  ${free} free, ${rows.length - free} metered`);
}

async function cmdBilling() {
  await ensureCheckIn(true);
  const list = await models();
  const split = { free: [], paid: [] };
  for (const model of list.map(modelJson)) {
    (String(model.theos_per_request) === '0' ? split.free : split.paid).push({ id: model.id, theos_per_request: model.theos_per_request });
  }
  const body = {
    balance: checkIn?.info?.balance ?? null,
    granted: checkIn?.info?.granted ?? null,
    purchased: checkIn?.info?.purchased ?? null,
    refresh_at: checkIn?.info?.refresh_at ?? null,
    free: split.free,
    paid: split.paid,
  };
  if (has('json')) return say(JSON.stringify(body, null, 2));
  say(`balance ${body.balance ?? '?'} / granted ${body.granted ?? '?'}   refill ${body.refresh_at ?? '?'}`);
  say(`free (${split.free.length}): ${split.free.map((m) => m.id).join(', ')}`);
  say(`metered (${split.paid.length}): ${split.paid.map((m) => `${m.id}@${m.theos_per_request}`).join(', ')}`);
}

async function cmdSelftest() {
  const key = resolveKey();
  const probes = [];
  const probe = async (label, route, headers, body) => {
    try {
      const response = await fetch(`${LANE_BASE}${route}`, {
        method: body ? 'POST' : 'GET',
        headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(120000),
      });
      const text = await response.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* not json */ }
      const detail = parsed?.error
        ? `${parsed.error.code ?? parsed.error.type ?? ''} ${String(parsed.error.message ?? '').slice(0, 80)}`.trim()
        : parsed?.model ? `model=${parsed.model}`
        : Array.isArray(parsed?.models) ? `models=${parsed.models.length}`
        : parsed?.balance !== undefined ? `balance=${parsed.balance} granted=${parsed.granted}`
        : text.slice(0, 80).replace(/\s+/g, ' ');
      probes.push([response.status, label, detail]);
    } catch (error) {
      probes.push(['ERR', label, error.message]);
    }
  };
  const chat = { model: 'muse-ember', stream: false, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] };
  const lane = { 'X-DeepAI-Code-Theos': LANE };
  const authed = key ? { 'api-key': key } : {};
  await probe('models: no headers at all', '/models', {});
  await probe('models: api-key only', '/models', authed);
  await probe(`models: api-key + lane ${LANE}`, '/models', { ...authed, ...lane });
  await probe(`models: lane ${LANE}, no api-key`, '/models', { ...lane });
  await probe(`chat: api-key + lane ${LANE}`, '/chat/completions', { ...authed, ...lane }, chat);
  await probe('chat: bogus api-key', '/chat/completions', { 'api-key': 'not-a-real-key', ...lane }, chat);
  await probe(`theos: api-key + lane ${LANE}`, '/theos', { ...authed, ...lane, 'X-DeepAI-Code-Beacon': `v=${VERSION};up=1;pi=1;focus=1` });

  const widest = (rows, pick) => Math.max(...rows.map(pick));
  const statusWidth = widest(probes, (row) => String(row[0]).length);
  const labelWidth = widest(probes, (row) => row[1].length);
  say(`lane probe against ${LANE_BASE}`);
  say('');
  for (const [status, label, detail] of probes) say(`  ${String(status).padStart(statusWidth)}  ${label.padEnd(labelWidth)}  ${detail}`);
  const works = probes.find((row) => row[1].startsWith('models: api-key + lane') && row[0] === 200);
  if (works) say(`\n  OK: api-key + lane ${LANE} is the whole requirement; everything else is optional`);
  else { say(`\n  FAILED: the lane rejected api-key + lane ${LANE} - check the lane constant and the key`); process.exitCode = 1; }
}

async function cmdConfig() {
  const emit = String(flag('emit') ?? 'clients');
  const key = resolveKey();
  const auth = GATEWAY_TOKEN || 'deepai';
  const envFile = [
    `DEEPAI_API_KEY=${key ? '<account key, see `deepaigate key`>' : '<account key>'}`,
    `DEEPAI_GATEWAY_PORT=${PORT}`,
    `DEEPAI_GATEWAY_HOST=${HOST}`,
    `DEEPAI_GATEWAY_TOKEN=${GATEWAY_TOKEN || '<set a long random secret>'}`,
    `DEEPAI_LANE_VERSION=${LANE}`,
    `DEEPAI_APP_VERSION=${VERSION}`,
    `DEEPAI_GATEWAY_LOG=${LOG_FILE}`,
  ].join('\n');
  const clients = [
    '# pi (~/.pi/agent/models.json)',
    '"deepai": {',
    `  "baseUrl": "${BASE_URL}/v1",`,
    '  "api": "openai-completions",',
    `  "apiKey": "${auth}",`,
    '  "compat": { "supportsStore": false, "supportsDeveloperRole": false,',
    '              "maxTokensField": "max_tokens", "supportsStrictMode": false,',
    '              "requiresToolResultName": false },',
    '  "models": [ { "id": "muse-ember", "name": "Muse Ember 1.1", "reasoning": true,',
    '                "input": ["text","image"], "contextWindow": 320000, "maxTokens": 131072 } ]',
    '}',
    '',
    '# opencode (opencode.json)',
    '{ "provider": { "deepai": { "npm": "@ai-sdk/openai-compatible",',
    `  "options": { "baseURL": "${BASE_URL}/v1", "apiKey": "${auth}" },`,
    '  "models": { "muse-ember": { "name": "Muse Ember 1.1" } } } },',
    '  "model": "deepai/muse-ember" }',
    '',
    '# curl',
    `curl -s ${BASE_URL}/v1/chat/completions \\`,
    `  -H "Authorization: Bearer ${auth}" -H 'Content-Type: application/json' \\`,
    `  -d '{"model":"muse-ember","messages":[{"role":"user","content":"hi"}]}'`,
    '',
    `# any OpenAI-compatible client: base URL ${BASE_URL}/v1 , key ${auth}`,
    '# Claude Code will NOT work: it speaks Anthropic /v1/messages, which the lane does not expose.',
  ].join('\n');
  const systemd = [
    '[Unit]',
    'Description=deepaigate (DeepAI Code OpenAI-compatible API)',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    'EnvironmentFile=/etc/deepaigate.env',
    `ExecStart=${process.execPath} ${SELF} run --host 127.0.0.1 --port ${PORT}`,
    'Environment=DEEPAI_CODE_HOME=/var/lib/deepaigate',
    'StateDirectory=deepaigate',
    'Restart=always',
    'RestartSec=3',
    'NoNewPrivileges=true',
    'ProtectSystem=strict',
    'ProtectHome=read-only',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
  ].join('\n');
  const docker = [
    'FROM node:22-alpine',
    'WORKDIR /app',
    'COPY deepaigate.mjs /app/deepaigate.mjs',
    `ENV DEEPAI_CODE_HOME=/data DEEPAI_GATEWAY_HOST=0.0.0.0 DEEPAI_GATEWAY_PORT=${PORT}`,
    'VOLUME /data',
    `EXPOSE ${PORT}`,
    '# pass DEEPAI_API_KEY and DEEPAI_GATEWAY_TOKEN at run time; --token is what protects the port',
    'ENTRYPOINT ["node", "/app/deepaigate.mjs", "run", "--host", "0.0.0.0"]',
  ].join('\n');
  if (emit === 'env') return say(envFile);
  if (emit === 'systemd') return say(systemd);
  if (emit === 'docker' || emit === 'dockerfile') return say(docker);
  if (emit === 'all') return say([['# env', envFile], ['# clients', clients], ['# systemd', systemd], ['# dockerfile', docker]].map(([title, body]) => `${title}\n${body}`).join('\n\n'));
  return say(clients);
}

function cmdKey() {
  const key = resolveKey();
  if (!key) {
    process.stderr.write('no key found: set DEEPAI_API_KEY, pass --key, or run this on a machine with a signed-in DeepAI Code app\n');
    process.exitCode = 1;
    return;
  }
  if (!has('force')) process.stderr.write(`# account key from ${KEY_SOURCE.from} - this is a credential, treat it like a password\n`);
  say(key);
}

/* ---------- credential handoff: .env that is never echoed ---------- */

const fingerprint = (secret) => crypto.createHash('sha256').update(secret).digest('hex').slice(0, 12);
const envTarget = () => path.resolve(String(flag('file') ?? flag('env-file') ?? env.DEEPAI_ENV_FILE ?? path.join(path.dirname(SELF), '.env')));

function readEnvFileIfPresent(file) {
  try { return parseEnv(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

async function lockEnvFile(file) {
  const steps = [];
  // NTFS has no POSIX mode (chmod only clears the read-only bit), so Windows relies on the ACL.
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(file, 0o600);
      steps.push(`mode ${(fs.statSync(file).mode & 0o777).toString(8)}`);
    } catch (error) {
      steps.push(`chmod failed: ${error.message}`);
    }
  }
  if (process.platform === 'win32') {
    const user = env.USERNAME ?? env.USER;
    const acl = await new Promise((resolve) => {
      try {
        execFile('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], { windowsHide: true, timeout: 15000 }, (error, stdout, stderr) => resolve(error ? `${error.message} ${String(stderr).trim()}` : 'acl ok'));
      } catch (error) { resolve(error.message); }
    });
    steps.push(`windows ACL restricted to ${user}: ${String(acl).split(/\r?\n/)[0]}`);
  }
  const stat = fs.statSync(file);
  const worldReadable = process.platform !== 'win32' && (stat.mode & 0o077) !== 0;
  steps.push(`size ${stat.size} bytes`);
  if (worldReadable) steps.push('WARNING: still readable by group/other');
  return steps;
}

async function cmdInit() {
  const file = envTarget();
  const existing = readEnvFileIfPresent(file);
  if (existing) {
    if (existing.has('DEEPAI_API_KEY') && !has('force')) {
      say(`${file} already holds a key - refusing to overwrite (pass --force to rewrite)`);
      say(`fingerprint ${fingerprint(existing.get('DEEPAI_API_KEY'))}, mode enforced by: deepaigate lock --file ${file}`);
      return;
    }
  }
  const key = resolveKey();
  if (!key) {
    say('no account key available: run this where the DeepAI Code app is signed in, or set DEEPAI_API_KEY');
    process.exitCode = 1;
    return;
  }

  const tokenFlag = flag('token');
  let gatewayToken = typeof tokenFlag === 'string' && tokenFlag !== 'true' ? tokenFlag
    : existing?.get('DEEPAI_GATEWAY_TOKEN');
  if (has('token') && typeof tokenFlag === 'boolean') gatewayToken = crypto.randomBytes(24).toString('hex');

  const body = [
    '# deepaigate credentials - written by `deepaigate init`, mode 600.',
    '# Contains a live account credential: never commit it, never cat it, never paste it.',
    `# key fingerprint sha256:${fingerprint(key)}`,
    `DEEPAI_API_KEY=${key}`,
    `DEEPAI_GATEWAY_PORT=${PORT}`,
    `DEEPAI_GATEWAY_HOST=${HOST}`,
    `DEEPAI_GATEWAY_TOKEN=${gatewayToken ?? ''}`,
    `DEEPAI_LANE_VERSION=${LANE}`,
    `DEEPAI_APP_VERSION=${VERSION}`,
  ].join('\n') + '\n';

  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, body);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  const steps = await lockEnvFile(file);

  say(`wrote ${file}`);
  for (const step of steps) say(`  ${step}`);
  say(`  key fingerprint sha256:${fingerprint(key)} (from ${KEY_SOURCE.from})`);
  say(`  gateway token ${gatewayToken ? `set (fingerprint sha256:${fingerprint(gatewayToken)})` : 'EMPTY - the port is unauthenticated'}`);
  if (!has('no-verify')) {
    try {
      const response = await laneFetch('/theos', { headers: { 'X-DeepAI-Code-Beacon': `v=${VERSION};up=1;pi=1;focus=1` }, timeout: 20000 });
      const payload = await response.json().catch(() => null);
      if (response.ok && payload?.balance !== undefined) say(`  verified against the lane: balance ${payload.balance}, granted ${payload.granted}`);
      else say(`  lane rejected the key: ${response.status} ${payload?.error?.code ?? ''} - do not deploy it`);
    } catch (error) {
      say(`  could not verify (offline?): ${error.message}`);
    }
  }
  say('');
  say('hand it over without ever printing it:');
  say(`  scp deepaigate.mjs ${file} user@server:/opt/deepaigate/   # then: chmod 600 ${file}`);
  say(`  on the server: node /opt/deepaigate/deepaigate.mjs lock --file /opt/deepaigate/.env`);
  say(`  then:          DEEPAI_ENV_FILE=/opt/deepaigate/.env node /opt/deepaigate/deepaigate.mjs run --host 127.0.0.1 --port ${PORT}`);
}

async function cmdLock() {
  const file = envTarget();
  if (!fs.existsSync(file)) {
    say(`no such file: ${file}`);
    process.exitCode = 1;
    return;
  }
  const parsed = readEnvFileIfPresent(file) ?? new Map();
  const key = parsed.get('DEEPAI_API_KEY');
  const steps = await lockEnvFile(file);
  say(`locked ${file}`);
  for (const step of steps) say(`  ${step}`);
  say(`  key fingerprint ${key ? `sha256:${fingerprint(key)}` : 'MISSING - the file has no DEEPAI_API_KEY'}`);
  if (!key) process.exitCode = 1;
}

function cmdHelp() {
  say(`deepaigate - DeepAI Code as a self-contained OpenAI-compatible API (Node >= 20.3, no deps)

  deepaigate [start] [flags]      detached start + health wait
  deepaigate run [flags]          foreground (systemd/docker)
  deepaigate stop                 stop the pid in ${PID_FILE}
  deepaigate status               health + balance; exit 1 when down
  deepaigate models [--json]      catalog with billing tags
  deepaigate billing [--json]     balance + free/metered split
  deepaigate selftest             prove the lane's real requirements
  deepaigate config [--emit env|clients|systemd|docker|all]
  deepaigate key [--force]        print the account key (stdout - avoid, use init)
  deepaigate init [--file f]      write a mode-600 .env (never echoed) + verify it
  deepaigate lock [--file f]      re-apply 600/icacls after a copy; prints fingerprint

Flags: --port --host --token --key --base --lane --app-version --state-dir --log
       --no-log --no-check-in --default-model --strict-model --no-cors
       --machine-digest --machine-uuid --env-file <path> --file <path> (init/lock)

Endpoints: /healthz /v1/models /v1/models/:id /v1/billing
           POST /v1/chat/completions  POST /v1/responses`);
}

/* ---------- dispatch ---------- */

async function main() {
  switch (COMMAND) {
    case 'help': return cmdHelp();
    case 'run': return cmdRun();
    case 'start': return cmdStart();
    case 'stop': return cmdStop();
    case 'status': return cmdStatus();
    case 'models': return cmdModels();
    case 'billing': return cmdBilling();
    case 'selftest': return cmdSelftest();
    case 'config': return cmdConfig();
    case 'key': return cmdKey();
    case 'init': return cmdInit();
    case 'lock': return cmdLock();
    default: return cmdHelp();
  }
}

main().catch((error) => {
  process.stderr.write(`deepaigate: ${error?.message ?? error}\n`);
  process.exitCode = 1;
});
