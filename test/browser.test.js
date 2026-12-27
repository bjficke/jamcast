'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const WebSocketImpl = globalThis.WebSocket || require('ws');
const ROOT = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  const fromEnv = process.env.CHROME_PATH || process.env.BROWSER_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/opt/google/chrome/chrome',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
          ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || '';
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startServer() {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js', '--port', String(port)], {
    cwd: ROOT,
    env: { ...process.env, HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const append = (chunk) => {
    if (output.length < 12000) output += chunk.toString();
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  let exit = null;
  child.on('exit', (code, signal) => {
    exit = { code, signal };
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (exit) {
      throw new Error(`Server exited early: ${JSON.stringify(exit)}\n${output}`);
    }
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return { child, base, output: () => output };
    } catch (error) {
      // The server is still starting.
    }
    await sleep(100);
  }
  child.kill();
  throw new Error(`Server did not start in time.\n${output}`);
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    sleep(3000),
  ]);
  if (child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch (error) {
      // The process may already be gone.
    }
  }
}

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 0;
    this.pending = new Map();
    this.handlers = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocketImpl(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(new Error('CDP socket error.')));
      ws.addEventListener('message', (event) => this.handleMessage(event));
    });
  }

  on(method, handler) {
    const list = this.handlers.get(method) || [];
    list.push(handler);
    this.handlers.set(method, list);
  }

  handleMessage(event) {
    let message;
    try {
      const raw =
        typeof event.data === 'string'
          ? event.data
          : Buffer.from(event.data).toString('utf8');
      message = JSON.parse(raw);
    } catch (error) {
      return;
    }
    if (message.id) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(new Error(message.error.message || 'CDP command failed.'));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    const list = this.handlers.get(message.method) || [];
    for (const handler of list) handler(message.params || {});
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch (error) {
      // The socket may already be closed.
    }
  }
}

async function waitForCdp(port) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return;
    } catch (error) {
      // The browser is still starting.
    }
    await sleep(100);
  }
  throw new Error('Browser DevTools endpoint did not start in time.');
}

async function openPage(debugPort, url, { preScript = '', errors = [] } = {}) {
  const response = await fetch(
    `http://127.0.0.1:${debugPort}/json/new?about:blank`,
    { method: 'PUT' }
  );
  if (!response.ok) throw new Error('Could not open a browser tab.');
  const target = await response.json();
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  cdp.on('Runtime.exceptionThrown', (params) => {
    const details = params.exceptionDetails || {};
    const description =
      (details.exception && details.exception.description) || details.text || 'Unknown error';
    errors.push(description);
  });
  cdp.on('Runtime.consoleAPICalled', (params) => {
    if (params.type !== 'error') return;
    const text = (params.args || [])
      .map((arg) => arg.value || arg.description || '')
      .join(' ');
    errors.push(text || 'console.error');
  });
  if (preScript) {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: preScript });
  }
  await cdp.send('Page.navigate', { url });
  return cdp;
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    const details = result.exceptionDetails;
    throw new Error(
      (details.exception && details.exception.description) || details.text || 'Evaluation failed.'
    );
  }
  return result.result.value;
}

async function waitFor(cdp, expression, description, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(cdp, `Boolean(${expression})`)) return;
    } catch (error) {
      // The page may still be loading.
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function main() {
  const browserPath = findBrowser();
  assert.ok(
    browserPath,
    'No Chrome or Edge browser found. Set CHROME_PATH to a Chrome or Edge executable.'
  );

  let server;
  let browser;
  let cdp;
  let userDataDir;
  const errors = [];
  const debugPort = await freePort();

  try {
    server = await startServer();

    const roomResponse = await fetch(`${server.base}/api/rooms`, { method: 'POST' });
    assert.strictEqual(roomResponse.status, 201);
    const { code, hostKey } = await roomResponse.json();

    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jamcast-browser-'));
    const args = [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-component-update',
      '--metrics-recording-only',
      '--mute-audio',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ];
    if (process.platform === 'linux') {
      args.push('--no-sandbox', '--disable-dev-shm-usage');
    }
    args.push('about:blank');
    browser = spawn(browserPath, args, { stdio: 'ignore' });
    await waitForCdp(debugPort);

    cdp = await openPage(debugPort, `${server.base}/room.html?room=${code}`, {
      preScript: `try { sessionStorage.setItem(${JSON.stringify(
        `jamcast.host.${code}`
      )}, ${JSON.stringify(hostKey)}); } catch (error) {}`,
      errors,
    });

    await waitFor(cdp, `document.readyState !== 'loading'`, 'page load', 20000);
    await waitFor(
      cdp,
      `document.getElementById('join-btn') && !document.getElementById('join-btn').disabled`,
      'lobby ready',
      20000
    );
    await waitFor(
      cdp,
      `document.getElementById('check-server-status').textContent === 'Reachable'`,
      'server check'
    );
    await waitFor(
      cdp,
      `document.getElementById('check-relay-status').textContent === 'Direct only'`,
      'media path check'
    );

    await evaluate(cdp, `document.getElementById('check-start-btn').click(); true`);
    await waitFor(
      cdp,
      `document.getElementById('check-preview-wrap').dataset.state === 'live' && document.getElementById('check-preview').videoWidth > 0`,
      'camera preview',
      15000
    );
    await waitFor(
      cdp,
      `/Listening|picking up/.test(document.getElementById('check-mic-status').textContent)`,
      'microphone meter',
      10000
    );

    await evaluate(
      cdp,
      `(() => {
        const input = document.getElementById('name-input');
        input.value = 'Browser Test';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`
    );
    await evaluate(cdp, `document.getElementById('join-btn').click(); true`);
    await waitFor(cdp, `document.getElementById('lobby').hidden === true`, 'join', 15000);
    await waitFor(
      cdp,
      `document.getElementById('status-text').textContent === 'In room'`,
      'in-room status'
    );
    await waitFor(
      cdp,
      `document.querySelector('.tile--local video') !== null`,
      'local video tile'
    );
    await waitFor(
      cdp,
      `document.getElementById('host-card').hidden === false`,
      'host controls',
      5000
    );

    await evaluate(
      cdp,
      `(() => {
        document.getElementById('host-passcode').value = '1234';
        document.getElementById('host-lock-btn').click();
        return true;
      })()`
    );
    await waitFor(
      cdp,
      `document.getElementById('host-lock-state').textContent === 'Locked'`,
      'locked state'
    );
    await waitFor(
      cdp,
      `document.getElementById('stage-url').value.includes('pass=1234')`,
      'stage link passcode'
    );
    await evaluate(cdp, `document.getElementById('host-unlock-btn').click(); true`);
    await waitFor(
      cdp,
      `document.getElementById('host-lock-state').textContent === 'Open' && !document.getElementById('stage-url').value.includes('pass=')`,
      'unlocked state'
    );

    await evaluate(
      cdp,
      `(() => {
        const input = document.getElementById('mic-gain-input');
        input.value = '150';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`
    );
    await waitFor(
      cdp,
      `document.getElementById('mic-gain-value').textContent === '150%'`,
      'mic gain label'
    );
    await evaluate(
      cdp,
      `(() => {
        const input = document.getElementById('mic-gain-input');
        input.value = '100';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`
    );
    await waitFor(
      cdp,
      `document.getElementById('mic-gain-value').textContent === '100%'`,
      'mic gain reset'
    );

    await sleep(300);
    assert.deepEqual(errors, [], `Browser errors:\n${errors.join('\n')}`);
    console.log(
      'Browser smoke test passed: room checks, preview, join, host lock, microphone gain.'
    );
  } catch (error) {
    if (errors.length > 0) {
      error.message += `\nBrowser errors:\n${errors.join('\n')}`;
    }
    throw error;
  } finally {
    if (cdp) cdp.close();
    if (browser) await stopProcess(browser);
    if (server) await stopProcess(server.child);
    if (userDataDir) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (error) {
        // A leftover temp profile is safe to ignore.
      }
    }
  }
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
