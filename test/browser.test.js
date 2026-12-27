'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const WebSocketImpl = globalThis.WebSocket || require('ws');
const ROOT = path.resolve(__dirname, '..');
const HOST_NAME = 'Browser Test';
const GUEST_NAME = 'Guest Test';
const PASSCODE = '1234';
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
      if (response.ok) return { child, base };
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

function launchBrowser(browserPath, debugPort, userDataDir) {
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
  return spawn(browserPath, args, { stdio: 'ignore' });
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

async function setInput(cdp, id, value) {
  await evaluate(
    cdp,
    `(() => {
      const input = document.getElementById(${JSON.stringify(id)});
      input.value = ${JSON.stringify(value)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`
  );
}

async function click(cdp, id) {
  await evaluate(cdp, `document.getElementById(${JSON.stringify(id)}).click()`);
}

async function waitForText(cdp, id, text, description) {
  await waitFor(
    cdp,
    `document.getElementById(${JSON.stringify(id)}).textContent === ${JSON.stringify(text)}`,
    description
  );
}

function rowHas(name) {
  return `[...document.querySelectorAll('.performer-row')].some((row) => row.textContent.includes(${JSON.stringify(name)}))`;
}

function rowExpression(name, body) {
  return `(() => {
    const row = [...document.querySelectorAll('.performer-row')].find((item) => item.textContent.includes(${JSON.stringify(name)}));
    ${body}
  })()`;
}

async function main() {
  const browserPath = findBrowser();
  assert.ok(
    browserPath,
    'No Chrome or Edge browser found. Set CHROME_PATH to a Chrome or Edge executable.'
  );

  let server;
  let browser;
  let hostTab;
  let guestTab;
  let userDataDir;
  const errors = [];
  const debugPort = await freePort();

  try {
    server = await startServer();
    const roomResponse = await fetch(`${server.base}/api/rooms`, { method: 'POST' });
    assert.strictEqual(roomResponse.status, 201);
    const { code, hostKey } = await roomResponse.json();

    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jamcast-browser-'));
    browser = launchBrowser(browserPath, debugPort, userDataDir);
    await waitForCdp(debugPort);

    const hostKeyScript = `try { sessionStorage.setItem(${JSON.stringify(
      `jamcast.host.${code}`
    )}, ${JSON.stringify(hostKey)}); } catch (error) {}`;
    hostTab = await openPage(debugPort, `${server.base}/room.html?room=${code}`, {
      preScript: hostKeyScript,
      errors,
    });

    await waitFor(hostTab, `document.readyState !== 'loading'`, 'page load', 20000);
    await waitFor(
      hostTab,
      `document.getElementById('join-btn') && !document.getElementById('join-btn').disabled`,
      'lobby ready',
      20000
    );
    await waitForText(hostTab, 'check-server-status', 'Reachable', 'server check');
    await waitForText(hostTab, 'check-relay-status', 'Direct only', 'media path check');

    await click(hostTab, 'check-start-btn');
    await waitFor(
      hostTab,
      `document.getElementById('check-preview-wrap').dataset.state === 'live' && document.getElementById('check-preview').videoWidth > 0`,
      'camera preview'
    );
    await waitFor(
      hostTab,
      `/Listening|picking up/.test(document.getElementById('check-mic-status').textContent)`,
      'microphone meter'
    );

    await setInput(hostTab, 'name-input', HOST_NAME);
    await click(hostTab, 'join-btn');
    await waitFor(hostTab, `document.getElementById('lobby').hidden === true`, 'join');
    await waitForText(hostTab, 'status-text', 'In room', 'in-room status');
    await waitFor(hostTab, `document.querySelector('.tile--local video') !== null`, 'local video tile');
    await waitFor(hostTab, `document.getElementById('host-card').hidden === false`, 'host controls');

    await click(hostTab, 'settings-btn');
    await waitFor(hostTab, `document.getElementById('settings-popover').hidden === false`, 'settings open');
    await waitFor(hostTab, `document.getElementById('instrument-select').options.length > 1`, 'instrument device list');
    await evaluate(
      hostTab,
      `(() => {
        const select = document.getElementById('instrument-select');
        const option = [...select.options].find((item) => item.value);
        if (!option) return false;
        select.value = option.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`
    );
    await waitForText(hostTab, 'toast', 'Instrument input changed.', 'instrument input on');
    await evaluate(
      hostTab,
      `(() => {
        const select = document.getElementById('instrument-select');
        select.value = '';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`
    );
    await waitForText(hostTab, 'toast', 'Instrument input off.', 'instrument input off');
    await click(hostTab, 'settings-close');

    await setInput(hostTab, 'host-passcode', PASSCODE);
    await click(hostTab, 'host-lock-btn');
    await waitForText(hostTab, 'host-lock-state', 'Locked', 'locked state');
    await waitFor(
      hostTab,
      `document.getElementById('stage-url').value.includes(${JSON.stringify(
        `pass=${PASSCODE}`
      )})`,
      'stage link passcode'
    );

    guestTab = await openPage(debugPort, `${server.base}/room.html?room=${code}`, {
      errors,
    });
    await waitFor(guestTab, `document.readyState !== 'loading'`, 'guest page load', 20000);
    await waitFor(
      guestTab,
      `document.getElementById('join-btn') && !document.getElementById('join-btn').disabled`,
      'guest lobby ready',
      20000
    );

    await setInput(guestTab, 'name-input', GUEST_NAME);
    await click(guestTab, 'join-btn');
    await waitFor(
      guestTab,
      `document.getElementById('lobby-error').textContent.includes('locked')`,
      'passcode requirement'
    );
    await waitFor(guestTab, `!document.getElementById('join-btn').disabled`, 'guest join retry');
    await setInput(guestTab, 'passcode-input', PASSCODE);
    await click(guestTab, 'join-btn');
    await waitFor(guestTab, `document.getElementById('lobby').hidden === true`, 'guest join');
    await waitForText(guestTab, 'status-text', 'In room', 'guest in-room status');

    await click(guestTab, 'settings-btn');
    await waitFor(
      guestTab,
      `document.getElementById('instrument-select').options.length > 1`,
      'guest instrument device list'
    );
    await evaluate(
      guestTab,
      `(() => {
        const select = document.getElementById('instrument-select');
        const option = [...select.options].find((item) => item.value);
        if (!option) return false;
        select.value = option.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`
    );
    await waitForText(guestTab, 'toast', 'Instrument input changed.', 'guest instrument input on');
    await click(guestTab, 'settings-close');

    await waitFor(hostTab, rowHas(GUEST_NAME), 'host sees guest');
    await waitFor(
      guestTab,
      rowExpression(HOST_NAME, `return Boolean(row && row.querySelector('input.peer-volume'));`),
      'guest volume slider'
    );

    await waitFor(
      hostTab,
      rowExpression(
        GUEST_NAME,
        `const slider = row && row.querySelector('input.peer-volume');
        const videos = [...document.querySelectorAll('.tile:not(.tile--local) video')];
        if (!slider || videos.length === 0) return false;
        slider.value = '35';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        return videos.every((video) => Math.abs(video.volume - 0.35) < 0.001);`
      ),
      'guest volume slider control'
    );

    await waitFor(
      hostTab,
      rowExpression(
        GUEST_NAME,
        `const button = row && row.querySelector('button[data-host-action="mute"]');
        if (!button || button.disabled) return false;
        button.click();
        return true;`
      ),
      'host mute action'
    );
    await waitForText(guestTab, 'mic-label', 'Unmute', 'guest muted mic label');
    await waitForText(
      guestTab,
      'toast',
      'The host muted your microphone and instrument input.',
      'guest muted notice'
    );
    await waitFor(
      hostTab,
      rowExpression(
        GUEST_NAME,
        `const button = row && row.querySelector('button[data-host-action="mute"]');
        return Boolean(button && button.disabled && button.textContent === 'Muted');`
      ),
      'host sees guest muted'
    );

    await waitFor(
      hostTab,
      rowExpression(
        GUEST_NAME,
        `const button = row && row.querySelector('button[data-host-action="remove"]');
        if (!button) return false;
        button.click();
        return true;`
      ),
      'host remove action'
    );
    await waitFor(
      guestTab,
      `document.getElementById('lobby').hidden === false && document.querySelector('.lobby-message h1')?.textContent === 'You were removed from the room.'`,
      'guest removal message'
    );
    await waitFor(hostTab, `!${rowHas(GUEST_NAME)}`, 'guest removed from host list');

    await click(hostTab, 'host-unlock-btn');
    await waitFor(
      hostTab,
      `document.getElementById('host-lock-state').textContent === 'Open' && !document.getElementById('stage-url').value.includes('pass=')`,
      'unlocked state'
    );

    await setInput(hostTab, 'mic-gain-input', '150');
    await waitForText(hostTab, 'mic-gain-value', '150%', 'mic gain label');
    await setInput(hostTab, 'mic-gain-input', '100');
    await waitForText(hostTab, 'mic-gain-value', '100%', 'mic gain reset');

    await sleep(300);
    assert.deepEqual(errors, [], `Browser errors:\n${errors.join('\n')}`);
    console.log(
      'Browser smoke test passed: room checks, preview, host join, instrument input, lock, guest passcode join, volume slider, host mute/remove, microphone gain.'
    );
  } catch (error) {
    if (errors.length > 0) {
      error.message += `\nBrowser errors:\n${errors.join('\n')}`;
    }
    throw error;
  } finally {
    if (guestTab) guestTab.close();
    if (hostTab) hostTab.close();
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
