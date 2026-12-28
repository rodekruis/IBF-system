const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHmac } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');

async function waitFor(check) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for webhook');
}

test('Node 24 webhook accepts events and handles invalid requests', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibf-webhook-node24-'));
  const repo = path.join(dir, 'repo');
  const logs = path.join(dir, 'logs');
  const tools = path.join(repo, 'tools');
  fs.mkdirSync(tools, { recursive: true });
  fs.mkdirSync(logs);
  fs.symlinkSync(
    path.join(root, 'node_modules'),
    path.join(dir, 'node_modules'),
    'dir',
  );
  const original = fs.readFileSync(path.join(root, 'tools/webhook.js'), 'utf8');
  const logSetting = 'const logDirectory = "/var/tmp/";';
  assert.ok(original.includes(logSetting));
  fs.writeFileSync(
    path.join(dir, 'webhook.js'),
    original.replace(
      logSetting,
      `const logDirectory = ${JSON.stringify(`${logs}/`)};`,
    ),
  );
  fs.writeFileSync(
    path.join(tools, 'deploy.sh'),
    '#!/bin/bash\nsleep 0.1\nprintf "deployment-finished\\n"\n',
  );

  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));

  const secret = 'local-webhook-test';
  const child = spawn(process.execPath, [path.join(dir, 'webhook.js')], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      NODE_PORT: String(port),
      IBF_SYSTEM_REPO: repo,
      GITHUB_WEBHOOK_SECRET: secret,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', (chunk) => {
    errors += chunk;
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const url = `http://127.0.0.1:${port}/`;
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(errors);
    try {
      return (await fetch(url)).status === 404;
    } catch {
      return false;
    }
  });

  async function send(event, payload, valid = true) {
    const body = JSON.stringify(payload);
    const signature = createHmac('sha1', valid ? secret : 'incorrect')
      .update(body)
      .digest('hex');
    return fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-github-delivery': 'test-delivery',
        'x-hub-signature': `sha1=${signature}`,
      },
      body,
    });
  }

  assert.equal((await send('ping', {}, false)).status, 400);
  assert.equal((await send('ping', {})).status, 200);
  assert.equal((await send('create', { ref_type: 'tag' })).status, 200);
  await waitFor(() =>
    fs
      .readdirSync(logs)
      .some(
        (name) =>
          name.endsWith('.stdout.log') &&
          fs
            .readFileSync(path.join(logs, name), 'utf8')
            .includes('deployment-finished'),
      ),
  );
});
