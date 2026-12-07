import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { PassThrough, Duplex } from 'node:stream';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { managedPaths, connectManaged, inspectManagedTarget, ManagedProxyPool, preflightManaged,
  submitManagedPrompt, WindowsWriterResolver } from './codex-bridge-app-server.mjs';

const threadId = '10000000-0000-4000-8000-000000000001';
const turnId = '20000000-0000-4000-8000-000000000001';
const binding = { bot: 'test', codex_thread_id: threadId, cwd: path.join(os.tmpdir(), 'bound-workspace') };
const runtime = { codex_home: path.join(os.tmpdir(), 'codex-home'),
  orca_cli_exe: path.join(os.tmpdir(), 'orca/resources/bin/orca.exe') };
const target = { transport: 'codex_app_server',
  daemon_exe: path.join(runtime.codex_home, 'packages/app-server-daemon/releases/test/bin/codex.exe') };
const liveTarget = { ...target, active_writer: true, thread_id: threadId, writer_pid: 321,
  writer_started_at: '134094412005566777' };
const sameProcess = () => ({ pid: liveTarget.writer_pid, processStartTime: liveTarget.writer_started_at });
function clientFixture(options = {}) {
  const calls = []; let closed = 0;
  const client = { close() { closed++; }, async call(method, params, mutating) {
    calls.push({ method, params, mutating });
    if (options.call) return options.call(method, params, mutating);
    if (method === 'thread/loaded/list') return { data: options.loaded ?? [threadId] };
    if (method === 'thread/read') return { thread: { id: threadId, cwd: binding.cwd,
      status: { type: options.state ?? 'idle' }, ...options.thread } };
    if (method === 'thread/turns/list') return { data: [{ id: turnId, status: 'inProgress', ...options.turn }] };
    if (method.startsWith('turn/')) {
      if (options.submitError) throw options.submitError;
      return options.result ?? (method === 'turn/steer' ? { turnId } : { turn: { id: turnId } });
    }
    throw Error('unexpected request');
  } };
  return { client, calls, connect: async () => client, get closed() { return closed; } };
}

test('managed executable must be contained in the original CODEX_HOME package', () => {
  assert.equal(managedPaths(runtime, target).executable, target.daemon_exe);
  for (const executable of ['codex.exe', path.join(os.tmpdir(), 'rogue/codex.exe'),
    path.join(runtime.codex_home, 'packages/app-server-daemon-rogue/codex.exe')])
    assert.throws(() => managedPaths(runtime, { ...target, daemon_exe: executable }), /invalid_executable/);
  assert.throws(() => managedPaths(runtime, { ...target, transport: 'pty' }), /invalid_target/);
});

test('idle target starts one turn without permissions, model or workspace overrides', async () => {
  const f = clientFixture();
  const result = await submitManagedPrompt(runtime, binding, target, '中文消息', 'om_test', f);
  assert.deepEqual(result, { mode: 'start', turnId });
  const writes = f.calls.filter(c => c.mutating);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, 'turn/start');
  assert.deepEqual(Object.keys(writes[0].params).sort(), ['clientUserMessageId', 'input', 'threadId']);
  assert.equal(writes[0].params.input[0].text, '中文消息');
  assert.equal(f.closed, 1);
});

test('busy target steers the verified active turn; large Unicode text remains exact', async () => {
  const f = clientFixture({ state: 'active' });
  const prompt = '中文、换行\n'.repeat(15000);
  const result = await submitManagedPrompt(runtime, binding, target, prompt, 'om_test', f);
  assert.equal(result.mode, 'steer');
  const write = f.calls.find(c => c.mutating);
  assert.equal(write.params.expectedTurnId, turnId);
  assert.equal(write.params.input[0].text, prompt);
  assert.deepEqual(f.calls.find(c => c.method === 'thread/turns/list').params,
    { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
  assert.equal(f.closed, 1);
});

for (const [label, options, error] of [
  ['unloaded', { loaded: [] }, 'thread_not_loaded'],
  ['different thread', { thread: { id: turnId } }, 'binding_mismatch'],
  ['different workspace', { thread: { cwd: path.join(os.tmpdir(), 'other') } }, 'binding_mismatch'],
  ['unavailable', { state: 'systemError' }, 'thread_unavailable'],
  ['ended turn', { state: 'active', turn: { status: 'completed' } }, 'active_turn_changed'],
]) test(`${label} fails closed without creating a writer or task`, async () => {
  const f = clientFixture(options);
  await assert.rejects(submitManagedPrompt(runtime, binding, target, 'hello', 'om_test', f),
    e => e.message.endsWith(error) && e.notSubmitted === true);
  assert.equal(f.calls.some(c => c.mutating), false);
  assert.equal(f.closed, 1);
});

test('loaded-list pagination and malformed cursor are bounded', async () => {
  let n = 0;
  const f = clientFixture({ call(method) {
    if (method === 'thread/loaded/list') return ++n === 1 ? { data: [], nextCursor: 'next' } : { data: [threadId] };
    if (method === 'thread/read') return { thread: { id: threadId, cwd: binding.cwd, status: { type: 'idle' } } };
  } });
  assert.equal((await inspectManagedTarget(f.client, binding)).mode, 'start');
  assert.equal(n, 2);
  const repeated = clientFixture({ call: () => ({ data: [], nextCursor: 'repeat' }) });
  await assert.rejects(inspectManagedTarget(repeated.client, binding), /repeated_cursor/);
});

test('preflight is strictly read-only and always closes', async () => {
  const f = clientFixture({ state: 'active' });
  assert.equal((await preflightManaged(runtime, binding, target, f)).expectedTurnId, turnId);
  assert.equal(f.calls.some(c => c.mutating), false); assert.equal(f.closed, 1);
});

test('stable message correlation, but no retry after uncertain response', async () => {
  const a = clientFixture(), b = clientFixture();
  await submitManagedPrompt(runtime, binding, target, 'a', 'om_same', a);
  await submitManagedPrompt(runtime, binding, target, 'a', 'om_same', b);
  assert.equal(a.calls.at(-1).params.clientUserMessageId, b.calls.at(-1).params.clientUserMessageId);
  const f = clientFixture({ submitError: Object.assign(Error('timeout'), { notSubmitted: false }) });
  await assert.rejects(submitManagedPrompt(runtime, binding, target, 'a', 'om_same', f), e => e.notSubmitted === false);
  assert.equal(f.calls.filter(c => c.mutating).length, 1);
  assert.equal(f.closed, 1);
});

test('missing acceptance id is uncertain; failed connection is safely not submitted', async () => {
  const f = clientFixture({ result: {} });
  await assert.rejects(submitManagedPrompt(runtime, binding, target, 'a', 'om_test', f),
    e => e.message === 'app_server_acceptance_uncertain' && e.notSubmitted === false);
  await assert.rejects(submitManagedPrompt(runtime, binding, target, 'a', 'om_test', {
    connect: async () => { throw Error('private upstream failure'); },
  }), e => e.message === 'app_server_preconnect_failed' && e.notSubmitted === true);
});

test('two consecutive submissions reuse one proxy and re-read thread and turn state for each write', async t => {
  const pool = new ManagedProxyPool({ readRecord: sameProcess });
  t.after(() => pool.close());
  let starts = 0, connects = 0;
  const fixture = clientFixture({ call(method) {
    if (method === 'thread/loaded/list') return { data: [threadId] };
    if (method === 'thread/read') return { thread: { id: threadId, cwd: binding.cwd,
      status: { type: starts ? 'active' : 'idle' } } };
    if (method === 'thread/turns/list') return { data: [{ id: turnId, status: 'inProgress' }] };
    if (method === 'turn/start') { starts++; return { turn: { id: turnId } }; }
    if (method === 'turn/steer') return { turnId };
    throw Error('unexpected request');
  }});
  const options = { pool, connect: async () => { connects++; return fixture.client; } };
  const [first, second] = await Promise.all([
    submitManagedPrompt(runtime, binding, liveTarget, 'first', 'om_first', options),
    submitManagedPrompt(runtime, binding, liveTarget, 'second', 'om_second', options),
  ]);
  assert.deepEqual([first.mode, second.mode], ['start', 'steer']);
  assert.equal(connects, 1);
  assert.deepEqual(fixture.calls.map(c => c.method), ['thread/loaded/list', 'thread/read',
    'turn/start', 'thread/loaded/list', 'thread/read', 'thread/turns/list', 'turn/steer']);
  assert.equal(fixture.calls.at(-1).params.expectedTurnId, turnId);
  assert.equal(fixture.closed, 0);
  pool.close();
  assert.equal(fixture.closed, 1);
});

test('changed daemon generation invalidates a cached proxy and stale resolver identity cannot write', async t => {
  let record = sameProcess();
  const pool = new ManagedProxyPool({ readRecord: () => record });
  t.after(() => pool.close());
  const fixtures = [clientFixture(), clientFixture()];
  let connections = 0;
  const options = { pool, connect: async () => fixtures[connections++].client };
  await submitManagedPrompt(runtime, binding, liveTarget, 'first', 'om_first', options);
  record = { ...record, processStartTime: '134094412005566778' }; // same PID, distinct generation
  await assert.rejects(submitManagedPrompt(runtime, binding, liveTarget, 'stale', 'om_stale', options),
    error => error.message === 'app_server_process_changed' && error.notSubmitted === true);
  assert.equal(connections, 1);
  assert.equal(fixtures[0].closed, 1);
  await submitManagedPrompt(runtime, binding, { ...liveTarget, writer_started_at: record.processStartTime }, 'second', 'om_second', options);
  assert.equal(connections, 2);
  assert.deepEqual(fixtures.map(f => f.calls.filter(call => call.mutating).length), [1, 1]);
});

test('numeric daemon FILETIME detects a one-tick generation change without rounding', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-pid-record-'));
  const pool = new ManagedProxyPool();
  t.after(() => { pool.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const pidFile = path.join(home, 'app-server-daemon', 'daemon.pid');
  fs.mkdirSync(path.dirname(pidFile));
  const writePid = start => fs.writeFileSync(pidFile, `{"pid":${liveTarget.writer_pid},"processStartTime":${start}}`);
  const fixture = clientFixture();
  const options = { pool, connect: fixture.connect };
  const scopedRuntime = { ...runtime, codex_home: home };
  const scopedTarget = { ...liveTarget, daemon_exe: path.join(home, 'packages/app-server-daemon/codex.exe') };
  writePid(liveTarget.writer_started_at);
  await submitManagedPrompt(scopedRuntime, binding, scopedTarget, 'first', 'om_first', options);
  writePid((BigInt(liveTarget.writer_started_at) + 1n).toString());
  await assert.rejects(submitManagedPrompt(scopedRuntime, binding, scopedTarget, 'stale', 'om_stale', options),
    error => error.message === 'app_server_process_changed' && error.notSubmitted === true);
  assert.equal(fixture.calls.filter(call => call.mutating).length, 1);
});

test('mid-inspection daemon replacement rechecks before any turn write', async t => {
  let record = sameProcess();
  const pool = new ManagedProxyPool({ readRecord: () => record });
  t.after(() => pool.close());
  const fixture = clientFixture({ call(method) {
    if (method === 'thread/loaded/list') return { data: [threadId] };
    record = { ...record, pid: record.pid + 1 };
    return { thread: { id: threadId, cwd: binding.cwd, status: { type: 'idle' } } };
  } });
  await assert.rejects(submitManagedPrompt(runtime, binding, liveTarget, 'first', 'om_first', { pool, connect: fixture.connect }),
    error => error.message === 'app_server_process_changed' && error.notSubmitted === true);
  assert.equal(fixture.calls.some(call => call.mutating), false);
  assert.equal(fixture.closed, 1);
});

test('a pooled timeout discards the pipe without repeating the uncertain mutation', async t => {
  const pool = new ManagedProxyPool({ readRecord: sameProcess });
  t.after(() => pool.close());
  const fixture = clientFixture({ submitError: Object.assign(Error('timeout'), { notSubmitted: false }) });
  let connections = 0;
  const options = { pool, connect: async () => { connections++; return fixture.client; } };
  await assert.rejects(submitManagedPrompt(runtime, binding, liveTarget, 'first', 'om_first', options),
    error => error.notSubmitted === false);
  assert.equal(connections, 1);
  assert.equal(fixture.calls.filter(call => call.mutating).length, 1);
  assert.equal(fixture.closed, 1);
});

test('a pooled proxy releases an abandoned connection when shutdown races its handshake', async () => {
  const pool = new ManagedProxyPool({ readRecord: sameProcess });
  const fixture = clientFixture();
  let open, started;
  const opening = new Promise(resolve => { open = resolve; });
  const connecting = new Promise(resolve => { started = resolve; });
  const pending = submitManagedPrompt(runtime, binding, liveTarget, 'first', 'om_first', {
    pool, connect: () => { started(); return opening; },
  });
  await connecting;
  pool.close();
  open(fixture.client);
  await assert.rejects(pending, error => error.notSubmitted === true);
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.closed, 1);
});

function writerFixture(t, respond, timeouts = {}) {
  const children = new Set(), requests = [], launches = [];
  const resolver = new WindowsWriterResolver({
    script: fileURLToPath(new URL('./resolve-codex-pty.ps1', import.meta.url)),
    home: runtime.codex_home, rpcScript: path.join(os.tmpdir(), 'fixture.mjs'), children,
    ...timeouts,
    run(exe, args, options) {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.kill = () => { child.exitCode = 0; child.emit('close', 0); };
      child.stdin.on('data', data => {
        const id = data.toString().trim();
        requests.push(id);
        const reply = respond(id, launches.length, requests.length);
        if (reply) {
          const line = JSON.stringify(reply) + '\r\n';
          child.stdout.write(line.slice(0, 5));
          child.stdout.write(line.slice(5));
        }
      });
      launches.push({ exe, args, options, child });
      return child;
    },
  });
  t.after(() => resolver.close());
  return { resolver, launches, requests, children };
}

test('resident resolver serializes fresh lock probes for multiple threads on one child', async t => {
  const f = writerFixture(t, (id, _launch, n) => ({ ok: true, active_writer: n !== 1,
    thread_id: id, ...(n !== 1 ? { writer_pid: n } : {}) }));
  const states = await Promise.all([threadId, threadId, turnId].map(id => f.resolver.resolve(id)));
  assert.deepEqual(states.map(s => [s.thread_id, s.writer_pid]), [[threadId,undefined],[threadId,2],[turnId,3]]);
  assert.deepEqual(f.requests, [threadId,threadId,turnId]);
  assert.equal(f.launches.length, 1);
  assert.ok(f.launches[0].args.includes('-RequestsFromStdin'));
  assert.equal(f.launches[0].options.windowsHide, true);
  f.resolver.close();
  assert.equal(f.children.size, 0);
});

test('invalid or timed out resolver response discards its child without replaying a query', async t => {
  const f = writerFixture(t, (id, run) => run === 1 ? { ok: true, active_writer: true, thread_id: turnId }
    : run === 2 ? undefined : { ok: true, active_writer: true, thread_id: id }, { timeoutMs: 30 });
  await assert.rejects(f.resolver.resolve(threadId), /writer_resolver_invalid_response/);
  assert.equal(f.requests.length, 1);
  await assert.rejects(f.resolver.resolve(threadId), /writer_resolver_timeout/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.children.size, 0);
  assert.equal((await f.resolver.resolve(threadId)).thread_id, threadId);
  assert.equal(f.launches.length, 3);
});

const wsPath = process.env.BRIDGE_TEST_WS_MODULE || path.join(process.env.LOCALAPPDATA || '', 'Programs/orca/resources/node_modules/ws');
const wireAvailable = fs.existsSync(path.join(wsPath, 'index.js'));
function wireFixture(t, respond) {
  const WebSocket = createRequire(import.meta.url)(wsPath);
  const httpServer = http.createServer(); // no .listen(): pipes only, no port
  const wsServer = new WebSocket.WebSocketServer({ noServer: true, perMessageDeflate: false });
  httpServer.on('upgrade', (req, socket, head) => wsServer.handleUpgrade(req, socket, head,
    connection => wsServer.emit('connection', connection, req)));
  const writes = [], spawns = [], children = new Set();
  wsServer.on('connection', ws => ws.on('message', data => {
    const request = JSON.parse(data);
    writes.push(request);
    if (request.id == null) return;
    const result = request.method === 'initialize' ? { result: { userAgent: 'fixture' } } : respond(request, ws);
    if (result !== undefined) ws.send(JSON.stringify({ id: request.id, ...result }));
  }));
  const spawnProxy = (exe, args, opts) => {
    spawns.push({ exe, args, opts });
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.exitCode = null;
    const peer = Duplex.from({ readable: child.stdin, writable: child.stdout });
    child.kill = () => { child.exitCode = 0; peer.destroy(); child.emit('exit', 0); };
    peer.on('error', () => {});
    httpServer.emit('connection', peer);
    return child;
  };
  t.after(() => { for (const ws of wsServer.clients) ws.terminate(); wsServer.close(); httpServer.close(); });
  return { options: { WebSocket, spawnProxy, children, timeoutMs: 100 }, writes, spawns, children };
}

test('real WebSocket HTTP Upgrade over proxy pipes; only proxy is spawned', { skip: !wireAvailable }, async t => {
  const f = wireFixture(t, request => ({ result: { echo: request.params.value } }));
  const client = await connectManaged(runtime, target, f.options);
  const value = '中文输入\n'.repeat(20000);
  assert.equal((await client.call('test/echo', { value })).echo, value);
  client.close();
  assert.deepEqual(f.spawns[0].args, ['app-server', 'proxy', '--sock', managedPaths(runtime, target).socket]);
  assert.equal(f.spawns[0].opts.windowsHide, true);
  assert.equal(f.spawns[0].opts.env.CODEX_HOME, runtime.codex_home);
  assert.equal(f.children.size, 0);
  assert.equal(f.writes[0].method, 'initialize');
});

test('wire timeout is safe only before mutating submission; errors stay redacted', { skip: !wireAvailable }, async t => {
  const f = wireFixture(t, request => request.method === 'test/reject'
    ? { error: { code: -32602, message: 'private body that must not escape' } }
    : request.method === 'test/internal' ? { error: { code: -32603, message: 'private internal error' } }
      : request.method === 'test/unknown' ? { error: { code: -99999, message: 'unknown outcome' } } : undefined);
  const client = await connectManaged(runtime, target, f.options);
  await assert.rejects(client.call('test/read', {}), e => e.notSubmitted === true);
  await assert.rejects(client.call('turn/start', {}, true), e => e.notSubmitted === false);
  await assert.rejects(client.call('test/reject', {}, true), e => e.notSubmitted === true
    && e.rpcCode === -32602 && e.message === 'app_server_rpc_rejected');
  await assert.rejects(client.call('test/internal', {}, true), e => e.notSubmitted === false);
  await assert.rejects(client.call('test/unknown', {}, true), e => e.notSubmitted === false);
  client.close(); assert.equal(f.children.size, 0);
});

test('Windows live process generation requires the same image and exact creation time', {
  skip: process.platform !== 'win32',
}, () => {
  const filename = fileURLToPath(new URL('./resolve-codex-pty.ps1', import.meta.url)).replaceAll("'", "''");
  const script = `
    $ErrorActionPreference = 'Stop'
    $tokens = $parseErrors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile('${filename}', [ref]$tokens, [ref]$parseErrors)
    if ($parseErrors.Count) { throw 'resolver_parse_failed' }
    $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and
      $node.Name -eq 'Test-ManagedProcessGeneration' }, $false)
    . ([ScriptBlock]::Create($definition.Extent.Text))
    $process = [Diagnostics.Process]::GetCurrentProcess()
    try {
      $image = $process.MainModule.FileName
      $time = $process.StartTime.ToFileTimeUtc()
      if (-not (Test-ManagedProcessGeneration $PID $time $image)) { throw 'matching_generation_rejected' }
      if (-not (Test-ManagedProcessGeneration $PID $time)) { throw 'timestamp_only_probe_rejected' }
      if (Test-ManagedProcessGeneration $PID ($time + 1)) { throw 'timestamp_only_probe_inexact' }
      if (Test-ManagedProcessGeneration $PID ($time + 1) $image) { throw 'different_generation_accepted' }
      if (Test-ManagedProcessGeneration $PID $time "$image.other") { throw 'different_image_accepted' }
      if (Test-ManagedProcessGeneration ([int]::MaxValue) $time $image) { throw 'missing_process_accepted' }
    } finally { $process.Dispose() }
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { timeout: 10000, windowsHide: true });
});

test('worker routes managed owners before legacy terminal; resolver checks identity', () => {
  const worker = fs.readFileSync(new URL('./codex-bridge-worker.mjs', import.meta.url), 'utf8');
  const resolver = fs.readFileSync(new URL('./resolve-codex-pty.ps1', import.meta.url), 'utf8');
  assert.ok(worker.indexOf('await submitManagedPrompt') < worker.indexOf('const terminalHandle = await resolveOrcaTerminalHandle'));
  for (const token of ['processStartTime', 'ToFileTimeUtc()', '--managed-daemon', 'codex_app_server', '$writerPids.Count -eq 1', 'writer_started_at'])
    assert.ok(resolver.includes(token));
  assert.ok(resolver.indexOf('Win32_Process -Filter "ProcessId = $lockPid"') < resolver.indexOf('$processes = @('));
});
