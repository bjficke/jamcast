'use strict';

const { spawn } = require('node:child_process');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_PORT = 3000;
const DEFAULT_HOST = '0.0.0.0';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readArgument(flag, argv = process.argv.slice(2)) {
  const index = argv.indexOf(flag);
  if (index !== -1 && argv[index + 1] !== undefined) return argv[index + 1];
  const prefix = `${flag}=`;
  const inline = argv.find((value) => value.startsWith(prefix));
  return inline ? inline.slice(prefix.length) : undefined;
}

function parsePort(value) {
  if (value === undefined) return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port >= 0 && port < 65536 ? port : null;
}

function randomPort(host) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, host, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function isPortFree(host, port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

async function choosePort(host, preferred, explicit) {
  if (preferred === 0) return randomPort(host);
  if (explicit) return preferred;
  if (await isPortFree(host, preferred)) return preferred;
  for (let port = preferred + 1; port <= preferred + 10 && port < 65536; port += 1) {
    if (await isPortFree(host, port)) return port;
  }
  return randomPort(host);
}

function localUrlFor(host, port) {
  if (!host || host === '0.0.0.0' || host === '::') return `http://localhost:${port}`;
  const shownHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${shownHost}:${port}`;
}

function networkUrlsFor(host, port) {
  if (LOOPBACK_HOSTS.has(host)) return [];
  if (host !== '0.0.0.0' && host !== '::') return [localUrlFor(host, port)];
  const urls = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        urls.push(`http://${entry.address}:${port}`);
      }
    }
  }
  return urls;
}

function openBrowser(url) {
  const options = { stdio: 'ignore', detached: true };
  let command;
  let args;
  if (process.platform === 'win32') {
    command = 'cmd.exe';
    args = ['/c', 'start', '', url];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  const opener = spawn(command, args, options);
  opener.on('error', () => {});
  opener.unref();
}

async function waitForServer(baseUrl, child) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return false;
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return true;
    } catch (error) {
      // The server is still starting.
    }
    await sleep(150);
  }
  return false;
}

function printUsage() {
  console.log(`Usage: node host.js [options]

Options:
  --port <number>   Port to use. Default: ${DEFAULT_PORT} (or the next free port).
  --host <address>  Address to bind. Default: ${DEFAULT_HOST} (all network interfaces).
  --no-open         Do not open the browser.
  --help            Show this help.

Examples:
  npm run host
  node host.js --port 4000
  node host.js --host 127.0.0.1 --no-open`);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printUsage();
    return;
  }

  const hasPortArgument = argv.some(
    (value) => value === '--port' || value.startsWith('--port=')
  );
  const portValue = readArgument('--port', argv);
  if (hasPortArgument && portValue === undefined) {
    console.error('Add a port number after --port.');
    process.exitCode = 1;
    return;
  }
  const requestedPort = parsePort(portValue);
  if (requestedPort === null) {
    console.error('The port must be a number from 0 to 65535.');
    process.exitCode = 1;
    return;
  }

  const host = readArgument('--host', argv) || process.env.HOST || DEFAULT_HOST;
  const port = await choosePort(host, requestedPort ?? DEFAULT_PORT, hasPortArgument);
  const localUrl = localUrlFor(host, port);
  const shouldOpen =
    !argv.includes('--no-open') && process.env.JAMCAST_NO_OPEN !== '1';

  const server = spawn(
    process.execPath,
    [path.join(__dirname, 'server.js'), '--host', host, '--port', String(port)],
    { cwd: __dirname, stdio: 'inherit' }
  );

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (server.exitCode === null) server.kill();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  server.on('exit', (code) => {
    process.exitCode = code ?? 0;
  });

  if (!(await waitForServer(localUrl, server))) {
    if (server.exitCode === null) server.kill();
    console.error('JamCast server did not start. Check the messages above.');
    if (!server.exitCode) process.exitCode = 1;
    return;
  }

  console.log('');
  console.log(`JamCast host is ready at ${localUrl}`);
  const networkUrls = networkUrlsFor(host, port);
  if (networkUrls.length > 0) {
    console.log('Other devices on the same network can open:');
    for (const url of networkUrls) console.log(`  ${url}`);
  }
  if (host === '0.0.0.0' || host === '::') {
    console.log('');
    console.log('Browsers allow camera and microphone access only on localhost or HTTPS.');
    console.log(
      'For players in other homes, use Render or an HTTPS tunnel in front of this server.'
    );
  }
  console.log('Press Ctrl+C to stop the server.');

  if (shouldOpen) openBrowser(localUrl);
}

main().catch((error) => {
  console.error(error && error.message ? error.message : error);
  process.exitCode = 1;
});
