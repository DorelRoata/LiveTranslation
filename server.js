import { createReadStream, existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCertificate } from '@vitejs/plugin-basic-ssl';
import { attachGeminiProxy, attachLocalRelay, getConfigDir, getNetworkIP, handleRuntimeApi, isObsAllowedPath } from './server-support.js';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(rootDir, 'dist');
const port = Number.parseInt(process.env.PORT || '5173', 10);
const obsPort = Number.parseInt(process.env.OBS_PORT || '5174', 10);
const host = process.env.HOST || '0.0.0.0';
process.env.LIVE_TRANSLATE_OBS_PORT = String(obsPort);

const contentTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.tflite': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp'
};

if (!existsSync(path.join(distDir, 'index.html'))) {
  console.error('The production build is missing. Run "npm run build" before starting LiveTranslation.');
  process.exit(1);
}

const certificate = await getCertificate(
  path.join(getConfigDir(), 'certificate'),
  'LiveTranslation',
  ['localhost', getNetworkIP()],
  365
);

async function serveStaticFile(req, res, requestedPath) {
  const filePath = path.resolve(distDir, requestedPath);
  if (filePath !== distDir && !filePath.startsWith(`${distDir}${path.sep}`)) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  const fileStat = await stat(filePath);
  if (!fileStat.isFile()) throw Object.assign(new Error('Not found'), { code: 'ENOENT' });
  res.statusCode = 200;
  const extension = path.extname(filePath).toLowerCase();
  res.setHeader('Content-Type', contentTypes[extension] || 'application/octet-stream');
  if (extension === '.html') res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(filePath).pipe(res);
}

function sendRequestError(error, res) {
  if (error.code !== 'ENOENT') console.error('Request failed:', error.message);
  if (!res.headersSent) res.writeHead(404);
  res.end('Not found');
}

const server = https.createServer({ key: certificate, cert: certificate }, async (req, res) => {
  try {
    if (await handleRuntimeApi(req, res)) return;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end('Method not allowed');
      return;
    }

    const url = new URL(req.url, 'https://localhost');
    const requestedPath = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    await serveStaticFile(req, res, requestedPath);
  } catch (error) {
    sendRequestError(error, res);
  }
});

const enableObs = process.env.DISABLE_OBS !== 'true' && obsPort > 0;
process.env.LIVE_TRANSLATE_OBS_PORT = enableObs ? String(obsPort) : '';

const relay = attachLocalRelay(server);
attachGeminiProxy(server);

let obsServer = null;
if (enableObs) {
  obsServer = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end('Method not allowed');
        return;
      }
      const url = new URL(req.url, 'http://localhost');
      const requestedPath = url.pathname === '/' ? 'subtitles.html' : decodeURIComponent(url.pathname.slice(1));
      if (!isObsAllowedPath(requestedPath, distDir)) {
        res.writeHead(404).end('Not found');
        return;
      }
      await serveStaticFile(req, res, requestedPath);
    } catch (error) {
      sendRequestError(error, res);
    }
  });

  attachLocalRelay(obsServer, relay);
  obsServer.on('error', handleServerError('OBS overlay server', obsPort));
  obsServer.listen(obsPort, host, () => {
    const networkIP = getNetworkIP();
    console.log(`OBS overlay: http://${networkIP}:${obsPort}/?obs=true`);
  });
}

let shuttingDown = false;
async function gracefulShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExit = setTimeout(() => process.exit(0), 2000);
  forceExit.unref?.();
  try {
    await relay.transcripts?.flush?.();
  } catch {
    // Best-effort flush on shutdown.
  }
  server.close();
  obsServer?.close();
  process.exit(0);
}
process.on('SIGINT', () => { void gracefulShutdown(); });
process.on('SIGTERM', () => { void gracefulShutdown(); });

function handleServerError(label, listenPort) {
  return error => {
    if (error.code === 'EADDRINUSE') {
      console.error(`${label} port ${listenPort} is already in use. Stop the other service, then try again.`);
    } else {
      console.error(`${label} failed:`, error.message);
    }
    process.exit(1);
  };
}

server.on('error', handleServerError('LiveTranslation server', port));
server.listen(port, host, () => {
  const networkIP = getNetworkIP();
  console.log(`LiveTranslation is running at https://localhost:${port}`);
  if (networkIP !== 'localhost') console.log(`Projector access: https://${networkIP}:${port}/subtitles.html`);
});
