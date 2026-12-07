// Client of the EXISTING managed daemon, never another app-server or writer.
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { Duplex } from 'node:stream';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

const require = createRequire(import.meta.url);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (code, notSubmitted = true) => Object.assign(new Error(code), { notSubmitted });
const canonical = value => path.resolve(value).replaceAll('\\', '/').toLowerCase();

export function managedPaths(runtime, target) {
  if (target?.transport !== 'codex_app_server' || !path.isAbsolute(runtime.codex_home))
    throw fail('app_server_invalid_target');
  const executable = target.daemon_exe;
  const packageRoot = canonical(path.join(runtime.codex_home, 'packages', 'app-server-daemon')) + '/';
  if (typeof executable !== 'string' || !path.isAbsolute(executable)
      || !canonical(executable).startsWith(packageRoot)
      || path.basename(executable).toLowerCase() !== 'codex.exe')
    throw fail('app_server_invalid_executable');
  return {
    executable,
    socket: path.join(runtime.codex_home, 'app-server-control', 'app-server-control.sock'),
    // This is an existing application dependency, not a new global install.
    wsModule: path.resolve(path.dirname(runtime.orca_cli_exe), '..', 'node_modules', 'ws'),
  };
}

export async function connectManaged(runtime, target, options = {}) {
  const paths = managedPaths(runtime, target);
  const WebSocket = options.WebSocket ?? require(paths.wsModule);
  const spawnProxy = options.spawnProxy ?? spawn;
  const timeoutMs = options.timeoutMs ?? 10000;
  // Windows AF_UNIX endpoints are reparse points: Node existsSync can return
  // false for a live socket. The official proxy validates/connects the endpoint.
  const child = spawnProxy(paths.executable, ['app-server', 'proxy', '--sock', paths.socket], {
    windowsHide: true, env: { ...process.env, CODEX_HOME: runtime.codex_home },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  options.children?.add(child);
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  // The URL is used for the HTTP handshake only. createConnection always uses
  // the existing daemon's proxy pipes; no TCP connection/listener is created.
  const ws = new WebSocket('ws://localhost/', {
    createConnection: () => stream, handshakeTimeout: timeoutMs,
    maxPayload: 4 * 1024 * 1024, perMessageDeflate: false,
  });
  let nextId = 0, closed = false, opened = false;
  const pending = new Map();
  let openResolve, openReject;
  const ready = new Promise((resolve, reject) => { openResolve = resolve; openReject = reject; });
  const openTimer = setTimeout(() => stop('app_server_connect_timeout'), timeoutMs);
  function stop(code = 'app_server_closed') {
    if (closed) return;
    closed = true; clearTimeout(openTimer);
    if (!opened) openReject(fail(code));
    for (const p of pending.values()) {
      clearTimeout(p.timer); p.reject(fail(code, !p.mutating));
    }
    pending.clear();
    ws.terminate(); stream.destroy();
    if (child.exitCode == null) child.kill(); // only our short-lived proxy
    options.children?.delete(child);
  }
  child.stderr.on('data', () => {}); // never expose runtime stderr or credentials
  child.on('error', () => stop('app_server_proxy_error'));
  child.on('exit', () => stop('app_server_proxy_exit'));
  stream.on('error', () => stop('app_server_pipe_error'));
  ws.on('error', () => stop('app_server_socket_error'));
  ws.on('close', () => stop());
  ws.on('open', () => { opened = true; clearTimeout(openTimer); openResolve(); });
  ws.on('message', data => {
    let message;
    try { message = JSON.parse(data.toString()); }
    catch { stop('app_server_invalid_json'); return; }
    const p = pending.get(message.id);
    if (!p) return; // notifications/private output are consumed by rollout watcher
    pending.delete(message.id); clearTimeout(p.timer);
    if (message.error) {
      // Only protocol validation/precondition or documented overload rejections
      // prove a write was not accepted. Internal/unknown errors may have effects.
      const definitelyRejected = [-32600, -32601, -32602, -32001].includes(message.error.code);
      const error = fail('app_server_rpc_rejected', !p.mutating || definitelyRejected);
      error.rpcCode = message.error.code; p.reject(error);
    } else if ('result' in message) p.resolve(message.result);
    else p.reject(fail('app_server_invalid_response', !p.mutating));
  });
  async function call(method, params, mutating = false) {
    await ready;
    if (closed) throw fail('app_server_closed');
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id); reject(fail('app_server_request_timeout', !mutating));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, mutating });
      try { ws.send(JSON.stringify({ id, method, params })); }
      catch { pending.delete(id); clearTimeout(timer); reject(fail('app_server_write_uncertain', !mutating)); }
    });
  }
  try {
    await call('initialize', { clientInfo: { name: 'feishu_codex_bridge', version: '1.0.0' },
      capabilities: { experimentalApi: true } });
    ws.send(JSON.stringify({ method: 'initialized' }));
    return { call, get closed() { return closed; }, close: () => stop() };
  } catch (error) { stop(); throw error; }
}

export async function inspectManagedTarget(client, binding) {
  if (!UUID.test(binding.codex_thread_id ?? '') || !path.isAbsolute(binding.cwd ?? ''))
    throw fail('app_server_invalid_binding');
  const threadId = binding.codex_thread_id;
  let cursor, found = false;
  const seen = new Set();
  for (let page = 0; page < 100; page++) {
    const loaded = await client.call('thread/loaded/list', { limit: 100, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(loaded.data)) throw fail('app_server_invalid_loaded_list');
    if (loaded.data.includes(threadId)) { found = true; break; }
    cursor = loaded.nextCursor;
    if (!cursor) break;
    if (typeof cursor !== 'string' || seen.has(cursor)) throw fail('app_server_repeated_cursor');
    seen.add(cursor);
  }
  if (!found) throw fail('app_server_thread_not_loaded'); // never resume/claim it here
  const result = await client.call('thread/read', { threadId, includeTurns: false });
  const thread = result.thread;
  if (thread?.id !== threadId || typeof thread.cwd !== 'string'
      || canonical(thread.cwd) !== canonical(binding.cwd)) throw fail('app_server_binding_mismatch');
  if (!['active', 'idle'].includes(thread.status?.type)) throw fail('app_server_thread_unavailable');
  if (thread.status.type === 'idle') return { threadId, mode: 'start' };
  const turns = await client.call('thread/turns/list', {
    threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
  });
  const turn = turns.data?.[0];
  if (turn?.status !== 'inProgress' || !UUID.test(turn.id ?? ''))
    throw fail('app_server_active_turn_changed');
  return { threadId, mode: 'steer', expectedTurnId: turn.id };
}

export async function preflightManaged(runtime, binding, target, options = {}) {
  const client = await (options.connect ?? connectManaged)(runtime, target, options);
  try { return await inspectManagedTarget(client, binding); }
  finally { client.close(); }
}

// Keep the resolver's native probe initialized, not its answer. Every request
// still discovers the current writer lock and verifies the live process.
export class WindowsWriterResolver {
  constructor({ script, home, rpcScript, children, run = spawn, timeoutMs = 8000, idleMs = 300000 }) {
    Object.assign(this, { script, home, rpcScript, children, run, timeoutMs, idleMs });
    this.tail = Promise.resolve();
    this.session = null;
    this.closed = false;
  }

  start() {
    const child = this.run('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.script,
      '-RequestsFromStdin', '-CodexHome', this.home, '-RpcScript', this.rpcScript,
    ], { cwd: path.dirname(this.script), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const session = { child, buffer: '', decoder: new StringDecoder('utf8'), pending: null };
    this.children?.add(child);
    this.session = session;
    const ended = () => this.stop(session, 'writer_resolver_exit');
    child.on('error', ended);
    child.on('close', ended);
    child.stdout.on('error', ended);
    child.stdin.on('error', ended);
    child.stderr.on('data', () => {});
    child.stdout.on('data', data => this.receive(session, data));
    return session;
  }

  stop(session, code) {
    if (!session || this.session !== session) return;
    this.session = null;
    clearTimeout(session.timer);
    if (session.pending) {
      clearTimeout(session.pending.timer);
      session.pending.reject(fail(code));
      session.pending = null;
    }
    session.child.stdin.destroy();
    if (session.child.exitCode == null) session.child.kill();
    this.children?.delete(session.child);
  }

  receive(session, data) {
    if (this.session !== session) return;
    session.buffer += session.decoder.write(data);
    if (!session.pending || session.buffer.length > 16384)
      return this.stop(session, 'writer_resolver_invalid_response');
    const line = session.buffer.indexOf('\n');
    if (line < 0) return;
    let value;
    try { value = JSON.parse(session.buffer.slice(0, line).trim().replace(/^\uFEFF/, '')); }
    catch { return this.stop(session, 'writer_resolver_invalid_response'); }
    const pending = session.pending;
    if (session.buffer.slice(line + 1).trim() || value?.thread_id !== pending.threadId ||
        typeof value.ok !== 'boolean' || (value.ok && typeof value.active_writer !== 'boolean'))
      return this.stop(session, 'writer_resolver_invalid_response');
    session.pending = null;
    session.buffer = '';
    clearTimeout(pending.timer);
    session.timer = setTimeout(() => this.stop(session, 'writer_resolver_idle'), this.idleMs);
    session.timer.unref();
    pending.resolve(value);
  }

  resolve(threadId) {
    if (!UUID.test(threadId ?? '')) return Promise.reject(fail('writer_resolver_invalid_thread'));
    const operation = this.tail.then(() => {
      if (this.closed) throw fail('writer_resolver_closed');
      const session = this.session ?? this.start();
      clearTimeout(session.timer);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => this.stop(session, 'writer_resolver_timeout'), this.timeoutMs);
        session.pending = { threadId, resolve, reject, timer };
        session.child.stdin.write(`${threadId}\n`, error => {
          if (error) this.stop(session, 'writer_resolver_input_error');
        });
      });
    });
    this.tail = operation.catch(() => {});
    return operation;
  }

  close() {
    this.closed = true;
    this.stop(this.session, 'writer_resolver_closed');
  }
}

function readManagedPidRecord(filename) {
  const text = fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, '');
  const record = JSON.parse(text);
  if (typeof record?.processStartTime !== 'number') return record;
  // FILETIME can exceed 2^53. Preserve the exact integer token even on Node
  // versions whose JSON.parse reviver does not expose the source text.
  const matches = [...text.matchAll(/(?:^|[,{])\s*"processStartTime"\s*:\s*([1-9]\d{0,19})(?=\s*[,}])/g)];
  return { ...record, processStartTime: matches.length === 1 && Number(matches[0][1]) === record.processStartTime
    ? matches[0][1] : null };
}

// The Windows resolver checks the thread writer lock and the actual process on
// each dispatch. This recheck guards the gap between that probe and the write.
// The daemon's PID file alone is never used to discover a writable target.
function verifyManagedProcess(runtime, binding, target, readRecord) {
  const { executable } = managedPaths(runtime, target);
  if (target.active_writer !== true || target.thread_id !== binding.codex_thread_id ||
      !Number.isSafeInteger(target.writer_pid) || target.writer_pid <= 0 ||
      typeof target.writer_started_at !== 'string' || !/^[1-9]\d{0,19}$/.test(target.writer_started_at))
    throw fail('app_server_invalid_process_identity');
  let record;
  try { record = readRecord(path.join(runtime.codex_home, 'app-server-daemon', 'daemon.pid')); }
  catch { throw fail('app_server_process_identity_unavailable'); }
  if (record?.pid !== target.writer_pid || String(record.processStartTime) !== target.writer_started_at)
    throw fail('app_server_process_changed');
  return JSON.stringify([
    binding.bot, binding.codex_thread_id, canonical(binding.cwd), canonical(runtime.codex_home),
    canonical(runtime.orca_cli_exe), canonical(executable), target.writer_pid, target.writer_started_at,
  ]);
}

export class ManagedProxyPool {
  constructor({ idleMs = 30000, readRecord = readManagedPidRecord } = {}) {
    if (!Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > 300000) throw Error('app_server_invalid_idle_timeout');
    this.idleMs = idleMs;
    this.readRecord = readRecord;
    this.tail = Promise.resolve();
    this.entry = null;
    this.closed = false;
  }

  discard() {
    clearTimeout(this.timer);
    const entry = this.entry;
    this.entry = null;
    entry?.client.close();
  }

  close() {
    this.closed = true;
    this.discard();
  }

  use(runtime, binding, target, options, action) {
    const operation = this.tail.then(async () => {
      if (this.closed) throw fail('app_server_pool_closed');
      clearTimeout(this.timer);
      try {
        const verify = () => {
          if (this.closed) throw fail('app_server_pool_closed');
          return verifyManagedProcess(runtime, binding, target, this.readRecord);
        };
        const scope = verify();
        if (this.entry && (this.entry.scope !== scope || this.entry.client.closed)) this.discard();
        if (!this.entry) {
          const client = await openForSubmission(runtime, target, options);
          if (this.closed) {
            client.close();
            throw fail('app_server_pool_closed');
          }
          this.entry = { scope, client };
        }
        const result = await action(this.entry.client, verify);
        if (this.entry) {
          this.timer = setTimeout(() => this.discard(), this.idleMs);
          this.timer.unref();
        }
        return result;
      } catch (error) {
        // The durable inbox determines whether a later attempt is safe. A
        // stale or disconnected client never retries a mutation internally.
        this.discard();
        throw error;
      }
    });
    this.tail = operation.catch(() => {});
    return operation;
  }
}

async function openForSubmission(runtime, target, options) {
  try { return await (options.connect ?? connectManaged)(runtime, target, options); }
  catch { throw fail('app_server_preconnect_failed'); }
}

export async function submitManagedPrompt(runtime, binding, target, prompt, messageId, options = {}) {
  if (typeof prompt !== 'string' || !prompt.trim()
      || Buffer.byteLength(prompt) > 2 * 1024 * 1024
      || !/^om_[A-Za-z0-9_-]+$/.test(messageId ?? '')) throw fail('app_server_invalid_prompt');
  const submit = async (client, verifyProcess = () => {}) => {
    const state = await inspectManagedTarget(client, binding);
    verifyProcess();
    // This stable identifier helps correlation; it is NOT assumed to make
    // turn/start idempotent. An uncertain response must never be reinjected.
    const clientUserMessageId = createHash('sha256').update(`${binding.bot}\0${messageId}`).digest('hex');
    const params = { threadId: state.threadId, input: [{ type: 'text', text: prompt }], clientUserMessageId };
    if (state.mode === 'steer') params.expectedTurnId = state.expectedTurnId;
    const result = await client.call(`turn/${state.mode}`, params, true);
    const turnId = state.mode === 'steer' ? result?.turnId : result?.turn?.id;
    if (!UUID.test(turnId ?? '') || (state.mode === 'steer' && turnId !== state.expectedTurnId))
      throw fail('app_server_acceptance_uncertain', false);
    return { mode: state.mode, turnId };
  };
  if (options.pool) return options.pool.use(runtime, binding, target, options, submit);
  const client = await openForSubmission(runtime, target, options);
  try { return await submit(client); }
  finally { client.close(); }
}
