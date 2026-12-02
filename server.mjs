import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { GET as getVideo } from './api/video.ts';
import { GET as getMedia } from './api/media.ts';

/** Read .env file and merge into process.env (does not override existing vars). */
function loadDotenv(dir) {
  const envPath = join(dir, '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotenv(process.cwd());

const root = join(fileURLToPath(new URL('.', import.meta.url)), 'dist');
const port = Number(process.env.PORT || 5173);
const host = process.env.HOST?.trim() || '127.0.0.1';
const mimeTypes = { '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.xml': 'application/xml; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json', '.webp': 'image/webp', '.png': 'image/png', '.ico': 'image/x-icon' };

async function sendWebResponse(response, res) {
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  if (!response.body) {
    res.end();
    return;
  }
  Readable.fromWeb(response.body).pipe(res);
}

function createWebRequest(req) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((item) => headers.append(name, item));
    else if (value != null) headers.set(name, value);
  }
  return new Request(`http://${req.headers.host || `127.0.0.1:${port}`}${req.url || '/'}`, {
    method: req.method || 'GET',
    headers,
  });
}

const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).pathname;
    if (pathname === '/api/video') {
      await sendWebResponse(await getVideo(createWebRequest(req)), res);
      return;
    }
    if (pathname === '/api/media') {
      await sendWebResponse(await getMedia(createWebRequest(req)), res);
      return;
    }

    const safePath = normalize(pathname === '/' ? '/index.html' : pathname).replace(/^([/\\])+/, '');
    const filePath = join(root, safePath);
    const fallback = join(root, 'index.html');
    const target = filePath.startsWith(root) && existsSync(filePath) && statSync(filePath).isFile() ? filePath : fallback;
    const extension = extname(target).toLowerCase();
    const isNoCacheFile = extension === '.html' || pathname === '/sw.js' || pathname === '/registerSW.js' || pathname === '/manifest.webmanifest';
    res.writeHead(200, {
      'Content-Type': mimeTypes[extension] || 'application/octet-stream',
      'Cache-Control': isNoCacheFile ? 'public, max-age=0, must-revalidate' : 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
    createReadStream(target).pipe(res);
  } catch {
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Lỗi máy chủ cục bộ.' }));
  }
});

// Giữ keep-alive lâu hơn Nginx upstream keepalive để tái sử dụng kết nối TCP, tránh lỗi 502.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 310_000;

server.listen(port, host, () => console.log(`ClipSave server listening at http://${host}:${port}`));
