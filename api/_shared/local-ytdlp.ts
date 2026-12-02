import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const LOCAL_MUX_HOST = 'ytdlp.clipsave.internal';
const MUX_CACHE_DIR = join(tmpdir(), 'clipsave-mux');
const MUX_TTL_MS = 15 * 60_000;
const MUX_MAX_CACHE_BYTES = 1_024 * 1_024 * 1_024; // 1 GB
const FORMAT_SELECTOR_RE = /^[a-zA-Z0-9+_./[\]=,-]{1,96}$/;

let ytDlpCheckPromise: Promise<boolean> | null = null;
let ffmpegCheckPromise: Promise<boolean> | null = null;
const inFlightMux = new Map<string, Promise<string>>();

export function getYtDlpBin(): string {
  return process.env.YTDLP_BIN?.trim() || 'yt-dlp';
}

export function getFfmpegBin(): string {
  return process.env.FFMPEG_BIN?.trim() || 'ffmpeg';
}

export function isLocalYtDlpEnabled(): boolean {
  if (process.env.VERCEL === '1') return false;
  if (process.env.YTDLP_ENABLED === '0' || process.env.YTDLP_ENABLED === 'false') return false;
  return true;
}

async function probeBinary(bin: string, arg: string): Promise<boolean> {
  try {
    await execFileAsync(bin, [arg], { timeout: 2_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export function isYtDlpAvailable(): Promise<boolean> {
  if (!isLocalYtDlpEnabled()) return Promise.resolve(false);
  if (!ytDlpCheckPromise) {
    ytDlpCheckPromise = probeBinary(getYtDlpBin(), '--version');
  }
  return ytDlpCheckPromise;
}

export function isFfmpegAvailable(): Promise<boolean> {
  if (!isLocalYtDlpEnabled()) return Promise.resolve(false);
  if (!ffmpegCheckPromise) {
    ffmpegCheckPromise = probeBinary(getFfmpegBin(), '-version');
  }
  return ffmpegCheckPromise;
}

export function resetLocalToolCache(): void {
  ytDlpCheckPromise = null;
  ffmpegCheckPromise = null;
}

export function createYtDlpMuxUrl(sourceUrl: string, formatSelector: string): string {
  const url = new URL(`https://${LOCAL_MUX_HOST}/mux`);
  url.searchParams.set('url', sourceUrl);
  url.searchParams.set('format', formatSelector);
  return url.toString();
}

export function isYtDlpMuxUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname === LOCAL_MUX_HOST && parsed.pathname === '/mux';
  } catch {
    return false;
  }
}

export function parseYtDlpMuxUrl(value: string): { sourceUrl: string; formatSelector: string } | null {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.hostname !== LOCAL_MUX_HOST || parsed.pathname !== '/mux') {
      return null;
    }
    const sourceUrl = parsed.searchParams.get('url')?.trim() ?? '';
    const formatSelector = parsed.searchParams.get('format')?.trim() ?? '';
    if (!sourceUrl || !FORMAT_SELECTOR_RE.test(formatSelector)) return null;
    const sourceParsed = new URL(sourceUrl);
    if ((sourceParsed.protocol !== 'https:' && sourceParsed.protocol !== 'http:') || sourceParsed.username || sourceParsed.password) {
      return null;
    }
    return { sourceUrl: sourceParsed.toString(), formatSelector };
  } catch {
    return null;
  }
}

async function cleanupMuxCache(): Promise<void> {
  try {
    const entries = await fs.readdir(MUX_CACHE_DIR);
    const now = Date.now();
    const files: Array<{ path: string; mtimeMs: number; size: number }> = [];

    for (const name of entries) {
      const fullPath = join(MUX_CACHE_DIR, name);
      try {
        const stat = await fs.stat(fullPath);
        if (!stat.isFile()) continue;
        if (now - stat.mtimeMs > MUX_TTL_MS) {
          await fs.unlink(fullPath).catch(() => {});
          continue;
        }
        files.push({ path: fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // ignore raced files
      }
    }

    let totalBytes = files.reduce((sum, item) => sum + item.size, 0);
    if (totalBytes > MUX_MAX_CACHE_BYTES) {
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const file of files) {
        if (totalBytes <= MUX_MAX_CACHE_BYTES * 0.75) break;
        await fs.unlink(file.path).catch(() => {});
        totalBytes -= file.size;
      }
    }
  } catch {
    // Cache directory may not exist yet.
  }
}

async function ensureMuxedFile(sourceUrl: string, formatSelector: string): Promise<string> {
  await fs.mkdir(MUX_CACHE_DIR, { recursive: true });
  const key = createHash('sha256').update(`${sourceUrl}\n${formatSelector}`).digest('hex');
  const finalPath = join(MUX_CACHE_DIR, `${key}.mp4`);

  try {
    const stat = await fs.stat(finalPath);
    if (stat.isFile() && stat.size > 0 && Date.now() - stat.mtimeMs < MUX_TTL_MS) {
      return finalPath;
    }
  } catch {
    // Not cached yet
  }

  const existing = inFlightMux.get(key);
  if (existing) return existing;

  const task = (async () => {
    void cleanupMuxCache();
    const tempBase = join(MUX_CACHE_DIR, `${key}.${process.pid}.${Date.now()}.part`);
    const expectedTempFile = `${tempBase}.mp4`;
    const args = [
      '--quiet',
      '--no-progress',
      '--no-playlist',
      '--no-warnings',
      '--socket-timeout', '15',
      '--concurrent-fragments', '4',
      '-f', formatSelector,
      '--merge-output-format', 'mp4',
      '--remux-video', 'mp4',
      '--postprocessor-args', 'ffmpeg:-movflags +faststart',
      '-o', expectedTempFile,
      '--',
      sourceUrl,
    ];

    try {
      await execFileAsync(getYtDlpBin(), args, {
        timeout: 240_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
      await fs.rename(expectedTempFile, finalPath);
      return finalPath;
    } catch (error) {
      await fs.unlink(expectedTempFile).catch(() => {});
      throw error;
    }
  })().finally(() => {
    inFlightMux.delete(key);
  });

  inFlightMux.set(key, task);
  return task;
}

function parseByteRange(rangeHeader: string, totalSize: number): { start: number; end: number } | 'invalid' {
  const match = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!match) return 'invalid';
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return 'invalid';

  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
      return 'invalid';
    }
    end = Math.min(end, totalSize - 1);
  }
  return { start, end };
}

/** Remux bằng yt-dlp + ffmpeg trên VPS rồi stream trả về với đầy đủ HTTP 206 Range support. */
export async function serveYtDlpMuxedMedia(
  muxUrl: string,
  rangeHeader: string | null,
  inline: boolean,
): Promise<Response> {
  const parsed = parseYtDlpMuxUrl(muxUrl);
  if (!parsed) {
    return Response.json({ error: 'URL media không hợp lệ hoặc không được hỗ trợ.' }, { status: 400 });
  }
  if (!(await isYtDlpAvailable()) || !(await isFfmpegAvailable())) {
    return Response.json({ error: 'Không thể tải media. Vui lòng thử lại.' }, { status: 503 });
  }

  const filePath = await ensureMuxedFile(parsed.sourceUrl, parsed.formatSelector);
  const stat = await fs.stat(filePath);
  const totalSize = stat.size;

  const baseHeaders: Record<string, string> = {
    'Content-Type': 'video/mp4',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="clipsave-media.mp4"`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  };

  if (rangeHeader) {
    const parsedRange = parseByteRange(rangeHeader, totalSize);
    if (parsedRange === 'invalid') {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${totalSize}` },
      });
    }
    const { start, end } = parsedRange;
    const chunkSize = end - start + 1;
    const stream = Readable.toWeb(createReadStream(filePath, { start, end })) as ReadableStream;
    return new Response(stream, {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': String(chunkSize),
      },
    });
  }

  const stream = Readable.toWeb(createReadStream(filePath)) as ReadableStream;
  return new Response(stream, {
    status: 200,
    headers: {
      ...baseHeaders,
      'Content-Length': String(totalSize),
    },
  });
}
