/**
 * /api/video — Endpoint phân tích link media
 *
 * Điều phối provider theo chiến lược tốc độ + chất lượng cao nhất:
 * - Cache RAM 3 phút theo URL chuẩn hóa (bỏ qua bằng ?refresh=1)
 * - Circuit breaker tự hạ bậc provider lỗi liên tiếp
 * - Parallel / Hedged race ở wave đầu, chọn bản muxed nét nhất và abort nhánh thừa
 * - Tự động kích hoạt provider yt-dlp + ffmpeg cục bộ khi chạy trên VPS có cài sẵn
 */
export const maxDuration = 60;

import { seekinProvider } from './_providers/seekin.js';
import { gendownloadProvider } from './_providers/gendownload.js';
import { snapVideoProvider } from './_providers/snap-video.js';
import { tikwmProvider } from './_providers/tikwm.js';
import { ytdlpProvider } from './_providers/ytdlp.js';
import { isYtDlpAvailable } from './_shared/local-ytdlp.js';
import { tryProviders } from './_shared/provider.js';
import { pickBestMp4 } from './_shared/pick-best.js';
import { normalizeVideoData } from './_shared/normalize.js';
import { signMediaUrl } from './_shared/media-token.js';
import { verifyClientSignature } from './_shared/client-signature.js';
import type { Provider, TryProvidersOptions } from './_shared/provider.js';
import type { NormalizedVideoData } from './_shared/types.js';

/** Danh sách providers mặc định cho nền tảng đa phương tiện */
const PROVIDERS: Provider[] = [
  seekinProvider,
  snapVideoProvider,
  gendownloadProvider,
];

const VIDEO_CACHE_TTL_MS = 3 * 60_000;
const VIDEO_CACHE_MAX_ENTRIES = 200;
const videoResultCache = new Map<string, { data: NormalizedVideoData; expiresAt: number }>();

function getCachedVideoData(link: string, now = Date.now()): NormalizedVideoData | null {
  const entry = videoResultCache.get(link);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    videoResultCache.delete(link);
    return null;
  }
  return entry.data;
}

function setCachedVideoData(link: string, data: NormalizedVideoData, now = Date.now()): void {
  if (videoResultCache.size >= VIDEO_CACHE_MAX_ENTRIES) {
    const oldestKey = videoResultCache.keys().next().value;
    if (oldestKey) videoResultCache.delete(oldestKey);
  }
  videoResultCache.set(link, { data, expiresAt: now + VIDEO_CACHE_TTL_MS });
}

export function clearVideoResultCache(): void {
  videoResultCache.clear();
}

function classifyLink(link: string): 'youtube' | 'tiktok-photo' | 'tiktok-video' | 'other' {
  try {
    const parsed = new URL(link);
    const host = parsed.hostname.toLowerCase();
    if (host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com')) {
      return 'youtube';
    }
    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
      return parsed.pathname.includes('/photo/') ? 'tiktok-photo' : 'tiktok-video';
    }
  } catch {
    // Provider sẽ tự báo lỗi URL không hợp lệ.
  }
  return 'other';
}

export function providersForLink(link: string, options: { hasLocalYtDlp?: boolean } = {}): Provider[] {
  const kind = classifyLink(link);
  const withYtDlp = (list: Provider[]) => (options.hasLocalYtDlp ? [ytdlpProvider, ...list] : list);

  if (kind === 'youtube') {
    return withYtDlp([gendownloadProvider, snapVideoProvider, seekinProvider]);
  }
  if (kind === 'tiktok-photo') {
    return [tikwmProvider, seekinProvider, snapVideoProvider, gendownloadProvider];
  }
  if (kind === 'tiktok-video') {
    return [tikwmProvider, seekinProvider, snapVideoProvider, gendownloadProvider];
  }
  return withYtDlp(PROVIDERS);
}

export function raceOptionsForLink(link: string, options: { hasLocalYtDlp?: boolean } = {}): TryProvidersOptions {
  const kind = classifyLink(link);

  if (kind === 'youtube') {
    if (options.hasLocalYtDlp) {
      // Trên VPS có yt-dlp: ưu tiên yt-dlp; nếu chậm >1.8s mới hedge sang gendownload
      return { raceCount: 2, hedgeDelayMs: 1_800, qualityWaitMs: 800, targetQuality: 1080 };
    }
    // Bắn song song gendownload (lên tới 4K) + snap-video (1080p muxed) để không dính cold-stall
    return { raceCount: 2, hedgeDelayMs: 0, qualityWaitMs: 1_200, targetQuality: 1080 };
  }

  if (kind === 'tiktok-photo') {
    // TikWM chuyên carousel ảnh gốc — chỉ hedge nếu TikWM chậm >2.5s
    return { raceCount: 2, hedgeDelayMs: 2_500, qualityWaitMs: 0, targetQuality: 1080 };
  }

  if (kind === 'tiktok-video') {
    // Bắn song song TikWM + Seekin để vừa nhanh (~2.8s) vừa chọn bản bitrate/HD cao nhất
    return { raceCount: 2, hedgeDelayMs: 0, qualityWaitMs: 900, targetQuality: 1080 };
  }

  // Douyin, IG, FB, X, Bilibili, Xiaohongshu...
  return { raceCount: 2, hedgeDelayMs: 1_800, qualityWaitMs: 800, targetQuality: 1080 };
}

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' };

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: NO_STORE_HEADERS });
}

export async function GET(request: Request): Promise<Response> {
  const reqUrl = new URL(request.url);
  const link = reqUrl.searchParams.get('link');
  const forceRefresh = reqUrl.searchParams.get('refresh') === '1';

  if (!link || link.trim().length === 0) {
    return json({ error: 'Thiếu tham số link.' }, 400);
  }

  try {
    const normalizedLink = link.trim();
    const signatureValid = verifyClientSignature(
      normalizedLink,
      request.headers.get('x-clipsave-lang'),
      request.headers.get('x-clipsave-timestamp'),
      request.headers.get('x-clipsave-sign'),
    );
    if (!signatureValid) {
      return json({ error: 'Yêu cầu không hợp lệ hoặc đã hết hạn.' }, 403);
    }

    let normalized = forceRefresh ? null : getCachedVideoData(normalizedLink);
    if (!normalized) {
      const hasLocalYtDlp = await isYtDlpAvailable();
      const providers = providersForLink(normalizedLink, { hasLocalYtDlp });
      const raceOptions = raceOptionsForLink(normalizedLink, { hasLocalYtDlp });
      const rawData = await tryProviders(providers, normalizedLink, raceOptions);
      normalized = normalizeVideoData(rawData);
      if (normalized.medias.length > 0) {
        setCachedVideoData(normalizedLink, normalized);
      }
    }

    const data = {
      ...normalized,
      medias: normalized.medias.map((media) => ({ ...media, ...signMediaUrl(media.url) })),
    };

    // Video vẫn ưu tiên bản tốt nhất; bài carousel dùng ảnh đầu tiên làm media chính.
    const best = pickBestMp4(data.medias ?? [])
      ?? data.medias.find((media) => media.kind === 'image')
      ?? null;
    if (!best) {
      return json({ error: 'Không tìm thấy định dạng media phù hợp.' }, 404);
    }

    // Trả về dữ liệu cần thiết — không tiết lộ tên service bên thứ 3
    return json({
      title: data.title ?? null,
      imageUrl: data.imageUrl ?? null,
      duration: data.duration ?? null,
      media: best,
      medias: data.medias,
    });
  } catch (error) {
    if (error instanceof Error && (error.message.includes('MEDIA_PROXY_SECRET') || error.message.includes('CLIENT_SIGNATURE_KEY'))) {
      return json({ error: 'Máy chủ chưa được cấu hình đầy đủ.' }, 500);
    }
    return json({ error: 'Không tìm thấy nội dung có thể tải từ liên kết này.' }, 404);
  }
}
