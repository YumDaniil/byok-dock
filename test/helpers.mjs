import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDockServer } from '../src/server.mjs';

export const BIN_PATH = fileURLToPath(new URL('../bin/byokdock.mjs', import.meta.url));

export const MOCK_KEY = 'sk-mock-0123456789abcdef';
export const MOCK_SSE_CHUNKS = [
  'data: {"id":"chatcmpl-mock","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n',
  'data: {"id":"chatcmpl-mock","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"lo"}}]}\n\n',
  'data: {"id":"chatcmpl-mock","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
  'data: [DONE]\n\n',
];
export const MOCK_SSE_FULL = MOCK_SSE_CHUNKS.join('');

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function makeTempHome(prefix = 'byokdock-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

export function readRequest(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function getClosedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * Мок OpenAI-совместимого провайдера на 127.0.0.1.
 * Особая модель в теле запроса включает режим:
 *   slow*         — долго не отвечает (для таймаута/отмены);
 *   http-429      — JSON-ошибка 429, в тексте которой есть ключ (проверка редакции);
 *   html-500      — не-JSON ошибка 500;
 *   network-error — обрыв соединения.
 */
export async function startMockProvider({
  key = MOCK_KEY,
  extraKeys = [],
  models = ['alpha', 'beta'],
  modelNames = {},
  modelsDelayMs = 0,
  modelsError = false,
  streamDelayMs = 50,
  slowMs = 1500,
} = {}) {
  const acceptedKeys = new Set([key, ...extraKeys]);
  const authOk = (req) => acceptedKeys.has(String(req.headers.authorization || '').replace(/^Bearer /, ''));
  const timers = new Set();
  const schedule = (fn, ms) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
    return timer;
  };
  const state = {
    key,
    modelCalls: 0,
    modelAuths: [],
    chatRequests: [],
    aborted: 0,
    streamFinished: false,
    slowFinished: false,
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (pathname === '/v1/models' && req.method === 'GET') {
      state.modelCalls += 1;
      state.modelAuths.push(req.headers.authorization || null);
      if (!authOk(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad provider key', type: 'authentication_error' } }));
        return;
      }
      if (modelsDelayMs > 0) {
        await sleep(modelsDelayMs).catch(() => {});
        if (res.destroyed) return;
      }
      if (modelsError) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'models failed' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: models.map((id) => ({
          id,
          object: 'model',
          owned_by: 'mock',
          ...(typeof modelNames[id] === 'string' && modelNames[id] ? { name: modelNames[id] } : {}),
        })),
      }));
      return;
    }

    if (pathname === '/v1/chat/completions' && req.method === 'POST') {
      const raw = await readRequest(req);
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      state.chatRequests.push({ headers: req.headers, body, raw });
      if (!authOk(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad provider key', type: 'authentication_error' } }));
        return;
      }
      const model = typeof body?.model === 'string' ? body.model : '';

      if (model.includes('network-error')) {
        req.socket.destroy();
        return;
      }
      if (model.includes('http-500')) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `upstream failed for key ${key}`, type: 'server_error' } }));
        return;
      }
      if (model.includes('http-429')) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `rate limited for key ${key}`, type: 'rate_limit_error' } }));
        return;
      }
      if (model.includes('html-500')) {
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end(`<html><body>upstream failure ${key}</body></html>`);
        return;
      }

      if (model.includes('slow')) {
        let timer = null;
        res.on('close', () => {
          if (timer) {
            clearTimeout(timer);
            timers.delete(timer);
          }
          if (!res.writableEnded) state.aborted += 1;
        });
        if (body?.stream === true) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          res.write('data: {"id":"slow","choices":[{"index":0,"delta":{"content":"first"}}]}\n\n');
        }
        timer = schedule(() => {
          if (res.destroyed || res.writableEnded) return;
          state.slowFinished = true;
          if (body?.stream === true) {
            res.write('data: {"id":"slow","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
            res.end('data: [DONE]\n\n');
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'slow', object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: 'slow done' }, finish_reason: 'stop' }] }));
          }
        }, slowMs);
        return;
      }

      if (body?.stream === true) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        if (model.includes('stream-usage')) {
          const chunks = [
            'data: {"id":"chatcmpl-mock","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n',
            'data: {"id":"chatcmpl-mock","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"lo"}}]}\n\n',
            'data: {"id":"chatcmpl-mock","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
            'data: {"id":"chatcmpl-mock","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18}}\n\n',
            'data: [DONE]\n\n',
          ];
          for (let i = 0; i < chunks.length; i += 1) {
            if (i > 0) await sleep(streamDelayMs);
            if (res.destroyed) return;
            res.write(chunks[i]);
          }
          res.end();
          state.streamFinished = true;
          return;
        }
        for (let i = 0; i < MOCK_SSE_CHUNKS.length; i += 1) {
          if (i > 0) await sleep(streamDelayMs);
          if (res.destroyed) return;
          res.write(MOCK_SSE_CHUNKS[i]);
        }
        res.end();
        state.streamFinished = true;
        return;
      }

      if (model.includes('no-usage')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-nousage',
            object: 'chat.completion',
            model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'Ответ без usage' }, finish_reason: 'stop' }],
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'Привет из мока' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}/v1`,
    state,
    key,
    async close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export async function startGateway(options) {
  const server = createDockServer(options);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export async function requestJson(url, { method = 'GET', token, body, rawBody, headers = {} } = {}) {
  const finalHeaders = { ...headers };
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    if (!finalHeaders['Content-Type']) finalHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  } else if (rawBody !== undefined) {
    if (!finalHeaders['Content-Type']) finalHeaders['Content-Type'] = 'application/json';
    payload = rawBody;
  }
  const response = await fetch(url, { method, headers: finalHeaders, body: payload });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

export function parseLogLines(text) {
  const entries = [];
  for (const line of String(text).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // ignore non-JSON lines
    }
  }
  return entries;
}

/** Запуск CLI как отдельного процесса (без shell, аргументы массивом). */
export function runCli(args, { env = {}, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI не завершился за ${timeoutMs} мс: ${args.join(' ')}`));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

/**
 * Запустить `byokdock serve --port 0` и дождаться строки с адресом.
 * passwordStdin: пароль передаётся одной строкой в stdin (как это делает
 * macOS-приложение), без переменной BYOKDOCK_TEST_PASSWORD.
 * Возвращает порт, строку URL, живые stdout/stderr и функцию остановки.
 */
export function startCliServe({
  home,
  password,
  port = 0,
  extraArgs = [],
  extraEnv = {},
  passwordStdin = false,
  stdinData = undefined,
}) {
  const args = ['serve', '--port', String(port), ...(passwordStdin ? ['--password-stdin'] : []), ...extraArgs];
  const env = {
    ...process.env,
    BYOKDOCK_HOME: home,
    BYOKDOCK_TEST_MODE: '1',
    ...(passwordStdin ? {} : { BYOKDOCK_TEST_PASSWORD: password }),
    ...extraEnv,
  };
  const child = spawn(process.execPath, [BIN_PATH, ...args], {
    env,
    stdio: [passwordStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  if (passwordStdin) {
    child.stdin.on('error', () => {});
    child.stdin.end(stdinData !== undefined ? stdinData : `${password}\n`);
  }
  let stdout = '';
  let stderr = '';
  let settled = false;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`serve не начал слушать за 20 с. stderr: ${stderr}`));
    }, 20_000);
    const check = () => {
      if (settled) return;
      const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
      if (match) {
        settled = true;
        clearTimeout(timer);
        resolve({ port: Number(match[1]), url: `http://127.0.0.1:${match[1]}` });
      }
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      check();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`serve завершился раньше времени (код ${code}, сигнал ${signal}). stderr: ${stderr}`));
    });
  });
  const stop = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 5000);
      child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  return {
    child,
    ready,
    stop,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}
