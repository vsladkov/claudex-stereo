import assert from 'node:assert/strict';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';

import { AcpError, openAgyAcp } from '../plugins/stereo/src/transport/agy-acp.ts';
import type { AcpParams, OpenAgyAcpOptions } from '../plugins/stereo/src/transport/agy-acp.ts';
import { makeTempDir, processIsAlive, waitFor, writeExecutable } from './helpers.ts';

// The protocol transport on a scripted server: requests and answers in both
// directions, and every way the server can go away with a request open. The
// script takes its mode as the word after `acp`.

const SERVER = String.raw`#!/usr/bin/env node
const { spawn } = require("node:child_process");
const readline = require("node:readline");
const mode = process.argv[3];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const holder = (detached) => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    detached,
    stdio: ["ignore", "inherit", "inherit"],
  });
  child.unref();
  send({ method: "holder", params: { pid: child.pid } });
};
const waiting = new Map();
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === undefined) {
    waiting.get(message.id)(message);
    return;
  }
  const { id, method, params } = message;
  if (method === "ping") {
    send({ id, result: { pong: params.n } });
  } else if (method === "fail") {
    send({ id, error: { code: -32002, message: "Session not found: x" } });
  } else if (method === "notify") {
    process.stdout.write("not json\n");
    send({ method: "session/update", params: { n: 1 } });
    send({ id, result: {} });
  } else if (method === "ask") {
    waiting.set(900, (reply) => send({ id, result: { reply: reply.result || reply.error } }));
    send({ id: 900, method: params.method, params: { q: 1 } });
  } else if (method === "leave") {
    holder(mode === "escaped-holder");
    process.stderr.write("going away\n");
    setTimeout(() => process.exit(mode === "crash" ? 3 : 0), 50);
  }
  // "hang" is never answered.
}).on("close", () => {
  if (mode !== "deaf") {
    process.exit(0);
  }
  // Ignores the end of its input.
  setInterval(() => {}, 1000);
});
`;

function killIfAlive(pid: number): void {
  if (pid > 0 && processIsAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

function open(mode: string, options: Partial<OpenAgyAcpOptions> = {}) {
  const dir = makeTempDir();
  // A script path runs under this Node on every platform.
  const binary = path.join(dir, 'server.cjs');
  writeExecutable(binary, SERVER);
  return openAgyAcp({ binary, args: [mode], cwd: dir, env: process.env, ...options });
}

// The tests below the first end servers with POSIX signals and process groups.
const skip = process.platform === 'win32';

test('requests are answered by id, in both directions, and notifications are delivered', async () => {
  const notifications: Array<[string, AcpParams]> = [];
  const pids: number[] = [];
  let lines = 0;
  const server = open('serve', {
    onNotification: (method, params) => notifications.push([method, params]),
    onRequest: (method, params) => {
      if (method !== 'session/request_permission') {
        throw new Error(`unsupported request ${method}`);
      }
      return { answered: params.q };
    },
    onSpawn: (pid) => pids.push(pid),
    onActivity: () => {
      lines += 1;
    },
  });
  const [first, second] = await Promise.all([
    server.request('ping', { n: 1 }),
    server.request('ping', { n: 2 }),
  ]);
  assert.deepEqual([first, second], [{ pong: 1 }, { pong: 2 }]);

  // An error answer rejects with its message and code.
  await assert.rejects(server.request('fail', {}), (error: unknown) => {
    assert.ok(error instanceof AcpError);
    assert.equal(error.message, 'Session not found: x');
    assert.equal(error.code, -32002);
    return true;
  });
  // A line that is not JSON is skipped; the notification after it arrives.
  await server.request('notify', {});
  assert.deepEqual(notifications, [['session/update', { n: 1 }]]);
  // The server's own request gets the handler's result, or an error when the
  // handler refuses the method.
  assert.deepEqual(await server.request('ask', { method: 'session/request_permission' }), {
    reply: { answered: 1 },
  });
  assert.deepEqual(await server.request('ask', { method: 'fs/write_text_file' }), {
    reply: { code: -32000, message: 'unsupported request fs/write_text_file' },
  });
  assert.equal(pids.length, 1);
  assert.ok(lines >= 6);
  assert.equal(server.exit(), null);

  await server.close();
  assert.deepEqual(server.exit(), { code: 0, signal: null, error: null });
  assert.equal(server.callbackError(), null);
  assert.equal(processIsAlive(pids[0] as number), false);
  await assert.rejects(
    server.request('ping', { n: 3 }),
    /^AcpError: Antigravity exited with code 0$/,
  );
});

test(
  'a server that goes away fails every open request and says how it went',
  { skip },
  async () => {
    const crashed = open('crash', { onNotification: () => {} });
    const open1 = crashed.request('hang', {});
    await assert.rejects(
      crashed.request('leave', {}),
      /^AcpError: Antigravity exited with code 3 before answering$/,
    );
    await assert.rejects(open1, /^AcpError: Antigravity exited with code 3 before answering$/);
    assert.match(crashed.stderr(), /going away/);
    await crashed.close();

    // A server that ignores the end of its input is killed after the grace.
    const deaf = open('deaf', { closeGraceMs: 200 });
    await deaf.request('ping', { n: 1 });
    const started = Date.now();
    await deaf.close();
    assert.equal(deaf.exit()?.signal, 'SIGKILL');
    assert.ok(Date.now() - started < 5000);

    // kill() stops it at once, with a request open.
    const hung = open('serve');
    const never = hung.request('hang', {});
    hung.kill();
    await assert.rejects(never, /^AcpError: Antigravity exited with SIGKILL before answering$/);

    const missing = openAgyAcp({
      binary: path.join(makeTempDir(), 'no-such-agy'),
      args: [],
      cwd: makeTempDir(),
      env: process.env,
    });
    await assert.rejects(missing.request('ping', {}), /^AcpError: Antigravity could not start /);
    await missing.close();
  },
);

test('a process left holding the pipes cannot keep an exited server open', { skip }, async (t) => {
  // In the server's group: the exit-time group kill ends it, whatever the drain.
  let holderPid = 0;
  const grouped = open('holder', {
    exitDrainMs: 120_000,
    onNotification: (_method, params) => {
      holderPid = params.pid as number;
    },
  });
  let started = Date.now();
  await assert.rejects(grouped.request('leave', {}), /exited with code 0 before answering$/);
  await grouped.close();
  assert.ok(Date.now() - started < 8000, 'settled without waiting for the holder');
  await waitFor(() => !processIsAlive(holderPid), { timeoutMs: 5000 });

  // In a session of its own: the group kill cannot reach it, and the
  // transport stops waiting for the pipes shortly after the server is gone.
  let escapedPid = 0;
  const escaped = open('escaped-holder', {
    exitDrainMs: 300,
    onNotification: (_method, params) => {
      escapedPid = params.pid as number;
    },
  });
  t.after(() => killIfAlive(escapedPid));
  started = Date.now();
  await assert.rejects(escaped.request('leave', {}), /exited with code 0 before answering$/);
  await escaped.close();
  assert.deepEqual(escaped.exit(), { code: 0, signal: null, error: null });
  assert.ok(Date.now() - started < 8000, 'settled after the exit drain');
  assert.equal(processIsAlive(escapedPid), true, 'the holder is not ours to stop');
});
