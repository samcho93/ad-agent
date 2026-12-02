// samstudy-claude v1 — SamStudy 에이전트 공통 Claude CLI 연결 (Node ESM)
// 원본: https://github.com/samcho93/SamStudy/tree/main/tools/samstudy-claude — 각 에이전트 저장소에는 복사해서 넣고, 고칠 때는 원본을 고쳐 다시 복사
//  - SamStudy 데스크톱 앱이 켠 에이전트(환경 변수 SAMSTUDY_CLAUDE_URL · SAMSTUDY_CLAUDE_TOKEN)는 앱의 Claude 게이트웨이를 거쳐 claude 를 실행
//  - 혼자 실행하면 이 PC 의 claude 를 같은 규칙으로 찾아 직접 실행 (CLAUDE_BIN · CLAUDE_CLI → ~/.local/bin → %APPDATA%\npm → PATH)
//  - 어느 쪽이든 결과는 같은 모양: 인자 · 표준 입력 · 표준 출력(stream-json 등 그대로) · 종료 코드
// API
//  spawnClaude(args, { cwd, env })          → child_process.spawn 과 같은 모양 (stdin · stdout · stderr · kill() · 'exit' · 'close' · 'error')
//  runClaude(args, { input, cwd, env, timeout }) → Promise<{ code, stdout, stderr }>
//  claudeInfo()                             → Promise<{ ok, via: 'samstudy'|'local', path, version }>
//  claudeInfoSync()                         → { ok, via, path, version } (버전은 앱이 알려 준 값 또는 claude --version)
//  findClaude()                             → { exe, pre, shell } | null   (직접 실행할 때 쓰는 실행 파일)
import { spawn, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WIN = process.platform === 'win32';
const gateway = () => process.env.SAMSTUDY_CLAUDE_URL && process.env.SAMSTUDY_CLAUDE_TOKEN ? new URL(process.env.SAMSTUDY_CLAUDE_URL) : null;

/* 이 PC 의 claude 실행 파일 — npm 이 만든 claude.cmd 는 그 뒤의 실제 실행 파일(또는 .js)을 찾아 인자 따옴표 문제를 피함 */
export function findClaude() {
  for (const v of [process.env.CLAUDE_BIN, process.env.CLAUDE_CLI]) if (v && fs.existsSync(v)) return resolveShim(v);
  const home = os.homedir();
  const dirs = [path.join(home, '.local', 'bin'), ...(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean)];
  if (WIN && process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
  if (!WIN) dirs.push('/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.claude', 'local'));
  for (const d of dirs) for (const n of WIN ? ['claude.exe', 'claude.cmd'] : ['claude']) {
    const p = path.join(d, n);
    if (fs.existsSync(p)) return resolveShim(p);
  }
  return null;
}
function resolveShim(p) {
  if (WIN && /\.cmd$/i.test(p)) {
    try {
      const m = fs.readFileSync(p, 'utf8').match(/"%(?:~)?dp0%\\([^"]+\.(?:exe|js))"/i);
      if (m) {
        const target = path.join(path.dirname(p), m[1]);
        if (fs.existsSync(target)) return /\.js$/i.test(target) ? { exe: process.execPath, pre: [target], shell: false } : { exe: target, pre: [], shell: false };
      }
    } catch { /* 그대로 */ }
    return { exe: p, pre: [], shell: true };
  }
  return { exe: p, pre: [], shell: false };
}
const quote = (a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : '"' + String(a).replace(/"/g, '\\"') + '"');

/* 직접 실행 */
function spawnLocal(args, opts) {
  const c = findClaude();
  if (!c) {
    const p = new EventEmitter();
    p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough();
    p.kill = () => false;
    process.nextTick(() => {
      const e = Object.assign(new Error('claude CLI 를 찾지 못했습니다. Claude Code 를 설치하고 터미널에서 claude 를 한 번 실행해 로그인하세요.'), { code: 'ENOENT' });
      p.emit('error', e); p.stdout.end(); p.stderr.end(); p.emit('close', -2, null);
    });
    return p;
  }
  const all = [...c.pre, ...args];
  return c.shell
    ? spawn([quote(c.exe), ...all.map(quote)].join(' '), { cwd: opts.cwd, env: opts.env || process.env, windowsHide: true, shell: true })
    : spawn(c.exe, all, { cwd: opts.cwd, env: opts.env || process.env, windowsHide: true });
}

/* SamStudy 게이트웨이로 실행 — 요청 본문: 첫 줄 JSON { args, cwd, env } + 이어서 표준 입력, 응답: 한 줄씩 JSON { o | e | x | err } */
function spawnGateway(args, opts, g) {
  const p = new EventEmitter();
  p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough();
  p.exitCode = null; p.signalCode = null; p.killed = false; p.pid = undefined;
  let done = false;
  const finish = (code, signal) => {
    if (done) return; done = true;
    p.exitCode = code; p.signalCode = signal;
    p.stdout.end(); p.stderr.end();
    p.emit('exit', code, signal);
    setImmediate(() => p.emit('close', code, signal));
  };
  const env = {};
  if (opts.env) for (const [k, v] of Object.entries(opts.env)) if (process.env[k] !== v && typeof v === 'string') env[k] = v;   // 바꾼 값만 보냄
  const req = http.request({ hostname: g.hostname, port: g.port, path: '/v1/run', method: 'POST',
    headers: { 'Content-Type': 'application/x-ndjson', Authorization: 'Bearer ' + process.env.SAMSTUDY_CLAUDE_TOKEN } });
  req.on('error', (e) => { if (!done) { p.emit('error', e); finish(-1, null); } });
  req.on('response', (res) => {
    if (res.statusCode !== 200) {
      let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => { p.emit('error', new Error(`SamStudy Claude 게이트웨이 오류 (${res.statusCode}) ${t}`)); finish(-1, null); });
      return;
    }
    const dec = new StringDecoder('utf8'); let buf = '';
    res.on('data', (d) => {
      buf += dec.write(d);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line) continue;
        let f; try { f = JSON.parse(line); } catch { continue; }
        if (f.o != null) p.stdout.write(f.o);
        else if (f.e != null) p.stderr.write(f.e);
        else if (f.err) { const e = Object.assign(new Error(f.err), { code: f.code || 'EGATEWAY' }); p.emit('error', e); }
        else if ('x' in f) finish(f.x, f.signal || null);
      }
    });
    res.on('end', () => finish(p.killed ? null : -1, p.killed ? 'SIGTERM' : null));
    res.on('error', () => finish(-1, null));
  });
  req.write(JSON.stringify({ args: args.map((x) => `${x}`), cwd: opts.cwd || process.cwd(), env }) + '\n');   // child_process.spawn 처럼 인자는 문자열로
  p.stdin.on('data', (d) => req.write(d));
  p.stdin.on('finish', () => req.end());
  p.kill = () => { if (done) return false; p.killed = true; req.destroy(); finish(null, 'SIGTERM'); return true; };
  return p;
}

export function spawnClaude(args, opts = {}) {
  const g = gateway();
  return g ? spawnGateway(args, opts, g) : spawnLocal(args, opts);
}

export function runClaude(args, { input, cwd, env, timeout } = {}) {
  return new Promise((resolve) => {
    const p = spawnClaude(args, { cwd, env });
    let out = '', err = '', t = null;
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { err += (err ? '\n' : '') + e.message; });
    p.on('close', (code) => { if (t) clearTimeout(t); resolve({ code, stdout: out, stderr: err }); });
    if (timeout) t = setTimeout(() => p.kill(), timeout);
    if (input != null) p.stdin.end(input); else p.stdin.end();
  });
}

export function claudeInfoSync() {
  if (gateway()) return { ok: process.env.SAMSTUDY_CLAUDE_OK !== '0', via: 'samstudy', path: process.env.SAMSTUDY_CLAUDE_PATH || '', version: process.env.SAMSTUDY_CLAUDE_VERSION || '' };
  const c = findClaude();
  if (!c) return { ok: false, via: 'local', path: '', version: '' };
  let version = '';
  try { version = execFileSync(c.exe, [...c.pre, '--version'], { encoding: 'utf8', timeout: 20000, windowsHide: true, shell: c.shell }).trim(); } catch { /* 확인 안 됨 */ }
  return { ok: true, via: 'local', path: c.pre[0] || c.exe, version };
}

export async function claudeInfo() {
  const g = gateway();
  if (!g) return claudeInfoSync();
  try {
    const r = await fetch(new URL('/v1/info', g), { headers: { Authorization: 'Bearer ' + process.env.SAMSTUDY_CLAUDE_TOKEN }, signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    return { ok: !!j.ok, via: 'samstudy', path: j.path || '', version: j.version || '' };
  } catch { return claudeInfoSync(); }
}
