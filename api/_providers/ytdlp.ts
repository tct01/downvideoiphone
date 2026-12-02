import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  createYtDlpMuxUrl,
  getYtDlpBin,
  isFfmpegAvailable,
  isYtDlpAvailable,
} from '../_shared/local-ytdlp.js';
import type { Provider } from '../_shared/provider.js';
import type { Media, VideoData } from '../_shared/types.js';

const execFileAsync = promisify(execFile);

type YtDlpFormat = {
  format_id?: string;
  url?: string;
  ext?: string;
  vcodec?: string;
  acodec?: string;
  height?: number | null;
  width?: number | null;
  fps?: number | null;
  tbr?: number | null;
  abr?: number | null;
  filesize?: number | null;
  filesize_approx?: number | null;
  protocol?: string;
};

type YtDlpInfo = {
  title?: string;
  thumbnail?: string;
  duration?: number | null;
  formats?: YtDlpFormat[];
  url?: string;
  ext?: string;
  height?: number | null;
};

function isDirectHttpProtocol(protocol?: string): boolean {
  const normalized = (protocol ?? 'https').toLowerCase();
  return normalized === 'https' || normalized === 'http';
}

function isTikTokPhotoLink(link: string): boolean {
  try {
    const parsed = new URL(link);
    const host = parsed.hostname.toLowerCase();
    return (host === 'tiktok.com' || host.endsWith('.tiktok.com')) && parsed.pathname.includes('/photo/');
  } catch {
    return false;
  }
}

function formatSizeStr(bytes: number | null): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

function formatResolutionLabel(height: number): string {
  if (height >= 2160) return '4K · MP4';
  if (height >= 1440) return '2K · MP4';
  return `${height}p · MP4`;
}

function isH264Codec(vcodec?: string): boolean {
  const codec = (vcodec ?? '').toLowerCase();
  return codec.startsWith('avc1') || codec.startsWith('h264');
}

function pickBestAudioFormat(formats: YtDlpFormat[]): YtDlpFormat | null {
  const candidates = formats.filter(
    (f) => f.format_id && f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'),
  );
  if (candidates.length === 0) return null;
  return candidates.sort((a, b) => {
    const aM4a = a.ext === 'm4a' || (a.acodec ?? '').startsWith('mp4a') ? 1 : 0;
    const bM4a = b.ext === 'm4a' || (b.acodec ?? '').startsWith('mp4a') ? 1 : 0;
    if (aM4a !== bM4a) return bM4a - aM4a;
    return (b.abr ?? b.tbr ?? 0) - (a.abr ?? a.tbr ?? 0);
  })[0];
}

function formatByteSize(f: YtDlpFormat): number | null {
  const size = f.filesize ?? f.filesize_approx ?? null;
  return size && Number.isFinite(size) && size > 0 ? Math.round(size) : null;
}

function effectiveHeight(f: YtDlpFormat): number {
  if (f.height && f.width) return Math.min(f.height, f.width);
  return f.height ?? 0;
}

export function buildMediasFromYtDlpInfo(
  link: string,
  info: YtDlpInfo,
  canMux: boolean,
): Media[] {
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const bestAudio = pickBestAudioFormat(formats);
  const audioSize = bestAudio ? formatByteSize(bestAudio) : null;

  // 1. Progressive muxed MP4 formats (video + audio sẵn trong 1 file direct HTTPS)
  const directByHeight = new Map<number, YtDlpFormat>();
  for (const f of formats) {
    if (!f.url || !isDirectHttpProtocol(f.protocol)) continue;
    if (!f.vcodec || f.vcodec === 'none' || !f.acodec || f.acodec === 'none') continue;
    if (f.ext && f.ext !== 'mp4' && f.ext !== 'mov') continue;
    const h = effectiveHeight(f);
    const existing = directByHeight.get(h);
    const score = (x: YtDlpFormat) => (isH264Codec(x.vcodec) ? 10_000 : 0) + (x.tbr ?? 0);
    if (!existing || score(f) > score(existing)) {
      directByHeight.set(h, f);
    }
  }

  // 2. Adaptive video-only formats (1080p / 2K / 4K) khi VPS có ffmpeg để remux + faststart
  const muxByHeight = new Map<number, YtDlpFormat>();
  if (canMux && bestAudio?.format_id) {
    for (const f of formats) {
      if (!f.format_id || !f.vcodec || f.vcodec === 'none') continue;
      if (f.acodec && f.acodec !== 'none') continue;
      const h = effectiveHeight(f);
      if (h < 480) continue;
      // Nếu đã có direct muxed ở đúng độ phân giải này và là H.264, ưu tiên direct (0ms mux)
      if (directByHeight.has(h) && isH264Codec(directByHeight.get(h)?.vcodec)) continue;
      const existing = muxByHeight.get(h);
      // Ưu tiên H.264 (avc1) để iPhone Safari & Photos phát mượt 100%, kế đến mp4/tbr cao
      const score = (x: YtDlpFormat) =>
        (isH264Codec(x.vcodec) ? 1_000_000 : 0)
        + (x.ext === 'mp4' ? 100_000 : 0)
        + (x.fps && x.fps >= 50 ? 5_000 : 0)
        + (x.tbr ?? 0);
      if (!existing || score(f) > score(existing)) {
        muxByHeight.set(h, f);
      }
    }
  }

  const medias: Media[] = [];
  const allHeights = [...new Set([...directByHeight.keys(), ...muxByHeight.keys()])]
    .sort((a, b) => b - a);

  for (const h of allHeights) {
    const direct = directByHeight.get(h);
    const adaptive = muxByHeight.get(h);

    if (adaptive && adaptive.format_id && bestAudio?.format_id) {
      const videoSize = formatByteSize(adaptive);
      const totalSize = videoSize ? videoSize + (audioSize ?? 0) : null;
      medias.push({
        url: createYtDlpMuxUrl(link, `${adaptive.format_id}+${bestAudio.format_id}`),
        label: h > 0 ? formatResolutionLabel(h) : 'HD · MP4',
        format: 'mp4',
        fileSize: totalSize,
        sizeStr: formatSizeStr(totalSize),
        kind: 'video',
        mimeType: 'video/mp4',
        quality: h > 0 ? h : null,
        hasAudio: true,
      });
    } else if (direct?.url) {
      const size = formatByteSize(direct);
      medias.push({
        url: direct.url,
        label: h > 0 ? formatResolutionLabel(h) : 'HD · MP4',
        format: direct.ext === 'mov' ? 'mov' : 'mp4',
        fileSize: size,
        sizeStr: formatSizeStr(size),
        kind: 'video',
        mimeType: direct.ext === 'mov' ? 'video/quicktime' : 'video/mp4',
        quality: h > 0 ? h : null,
        hasAudio: true,
      });
    }
  }

  // Fallback khi info chỉ trả về 1 URL top-level
  if (medias.length === 0 && info.url && /^https?:\/\//i.test(info.url)) {
    const h = info.height ?? 0;
    medias.push({
      url: info.url,
      label: h > 0 ? formatResolutionLabel(h) : 'HD · MP4',
      format: info.ext === 'webm' ? 'webm' : 'mp4',
      fileSize: null,
      sizeStr: null,
      kind: 'video',
      mimeType: info.ext === 'webm' ? 'video/webm' : 'video/mp4',
      quality: h > 0 ? h : null,
      hasAudio: true,
    });
  }

  // Thêm tùy chọn audio gốc (M4A/MP3) nếu có direct URL
  if (bestAudio?.url && isDirectHttpProtocol(bestAudio.protocol)) {
    const ext = bestAudio.ext === 'mp3' ? 'mp3' : bestAudio.ext === 'opus' || bestAudio.ext === 'webm' ? 'webm' : 'm4a';
    const size = formatByteSize(bestAudio);
    medias.push({
      url: bestAudio.url,
      label: `Audio · ${ext.toUpperCase()}`,
      format: ext,
      fileSize: size,
      sizeStr: formatSizeStr(size),
      kind: 'audio',
      mimeType: ext === 'mp3' ? 'audio/mpeg' : ext === 'webm' ? 'audio/webm' : 'audio/mp4',
      hasAudio: true,
    });
  }

  return medias;
}

export const ytdlpProvider: Provider = {
  name: 'ytdlp',
  timeoutMs: 15_000,

  async fetch(link: string, signal?: AbortSignal): Promise<VideoData> {
    if (isTikTokPhotoLink(link)) throw new Error('ytdlp_unsupported');
    if (!(await isYtDlpAvailable())) throw new Error('ytdlp_unavailable');

    const parsed = new URL(link);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('ytdlp_invalid_url');
    }

    const canMux = await isFfmpegAvailable();
    const { stdout } = await execFileAsync(
      getYtDlpBin(),
      [
        '--dump-single-json',
        '--no-playlist',
        '--no-warnings',
        '--skip-download',
        '--socket-timeout', '10',
        '--',
        parsed.toString(),
      ],
      {
        timeout: this.timeoutMs,
        maxBuffer: 12 * 1024 * 1024,
        signal,
        windowsHide: true,
      },
    );

    const info = JSON.parse(stdout) as YtDlpInfo;
    const medias = buildMediasFromYtDlpInfo(parsed.toString(), info, canMux);
    if (medias.length === 0) throw new Error('no_media');

    return {
      title: info.title,
      imageUrl: info.thumbnail,
      duration: info.duration != null ? String(Math.round(info.duration)) : null,
      medias,
    };
  },
};
