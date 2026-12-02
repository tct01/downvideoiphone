import { abortableSleep, createTimeoutSignal } from '../_shared/abort.js';
import type { Provider } from '../_shared/provider.js';
import type { Media, VideoData } from '../_shared/types.js';

/**
 * Provider: Snap-Video (api.snap-video.com)
 *
 * Có 2 luồng response:
 * - Luồng A (Facebook, v.v.): direct_link có sẵn → dùng ngay
 * - Luồng B (TikTok, Douyin, YouTube): direct_link rỗng hoặc cần mux → render job:
 *     POST /api/mux/start → poll GET /api/mux/status/{job_id} → download URL
 *
 * Lưu ý:
 * - Không có x-vip-token thì định dạng >1080p (2K/4K) trên YouTube trả 403 REQUIRE_VIP.
 * - Ưu tiên format free <=1080p và tự hạ cấp xuống format kế tiếp nếu dính 403.
 */

type SnapVideoFormat = {
  format_id: string;
  resolution?: string;
  label?: string;
  direct_link?: string;
  size_bytes?: number | null;
  ext?: string;
  is_vip?: boolean;
  vip?: boolean;
};

type SnapInfoResponse = {
  title?: string;
  thumbnail_url?: string;
  duration?: string | null;
  videos?: SnapVideoFormat[];
};

const SNAP_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
  Origin: 'https://snap-video.com',
  Referer: 'https://snap-video.com/',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
};

const MAX_FREE_RESOLUTION = 1080;

/** Tính chiều cao/chất lượng chuẩn (3840x2160 -> 2160, 1920x1080 hoặc 1080x1920 -> 1080). */
function formatScore(f: SnapVideoFormat): number {
  if (f.resolution) {
    const dim = f.resolution.match(/(\d{3,4})\s*[x×]\s*(\d{3,4})/i);
    if (dim) return Math.min(Number(dim[1]), Number(dim[2]));
    const nums = f.resolution.match(/(\d+)/g);
    if (nums) return Math.max(...nums.map(Number));
  }
  const lbl = (f.label ?? '').toUpperCase();
  if (lbl.includes('4K') || lbl.includes('2160')) return 2160;
  if (lbl.includes('2K') || lbl.includes('1440')) return 1440;
  if (lbl.includes('FHD') || lbl.includes('1080')) return 1080;
  if (lbl.includes('HD') || lbl.includes('720')) return 720;
  if (lbl.includes('SD') || lbl.includes('480')) return 480;
  return 0;
}

function isLikelyVipFormat(f: SnapVideoFormat): boolean {
  return Boolean(f.is_vip || f.vip || formatScore(f) > MAX_FREE_RESOLUTION);
}

class SnapVipError extends Error {
  constructor() {
    super('snap_start:403');
    this.name = 'SnapVipError';
  }
}

/** Gọi render job và poll status cho đến khi hoàn tất */
async function renderAndPoll(
  link: string,
  format: SnapVideoFormat,
  title: string,
  signal?: AbortSignal,
): Promise<string> {
  const startRes = await fetch('https://api.snap-video.com/api/mux/start', {
    method: 'POST',
    headers: { ...SNAP_HEADERS, 'x-vip-token': '' },
    body: JSON.stringify({
      url: link,
      format_id: format.format_id,
      title,
    }),
    signal: createTimeoutSignal(10_000, signal),
  });

  if (startRes.status === 403) throw new SnapVipError();
  if (!startRes.ok) throw new Error(`snap_start:${startRes.status}`);

  const startPayload = (await startRes.json()) as {
    job_id?: string;
    status?: string;
  };
  const jobId = startPayload.job_id;
  if (!jobId) throw new Error('no_job_id');

  // Poll nhanh hơn ở nhịp đầu (800ms) rồi 1100ms, tối đa ~16 giây
  for (let i = 0; i < 14; i++) {
    await abortableSleep(i === 0 ? 800 : 1100, signal);

    const statusRes = await fetch(
      `https://api.snap-video.com/api/mux/status/${jobId}`,
      {
        method: 'GET',
        headers: {
          Origin: 'https://snap-video.com',
          Referer: 'https://snap-video.com/',
        },
        signal: createTimeoutSignal(6_000, signal),
      }
    );

    if (!statusRes.ok) continue;

    const statusPayload = (await statusRes.json()) as {
      status?: string;
      url?: string;
      error?: string;
    };

    if (statusPayload.status === 'completed' && statusPayload.url) {
      return `https://api.snap-video.com${statusPayload.url}?token=`;
    }

    if (statusPayload.status === 'error') {
      throw new Error(statusPayload.error || 'render_failed');
    }
  }

  throw new Error('render_timeout');
}

function toSnapMedia(format: SnapVideoFormat, downloadUrl: string): Media {
  const isWebm = (format.ext ?? '').toLowerCase().includes('webm');
  const score = formatScore(format);
  return {
    url: downloadUrl,
    label: format.label || format.resolution || (score > 0 ? `${score}p` : 'HD'),
    format: isWebm ? 'webm' : 'mp4',
    fileSize: format.size_bytes || null,
    sizeStr: format.size_bytes
      ? `${(format.size_bytes / 1_048_576).toFixed(1)} MB`
      : null,
    kind: 'video',
    mimeType: isWebm ? 'video/webm' : 'video/mp4',
    quality: score > 0 ? score : null,
    hasAudio: true,
  };
}

export const snapVideoProvider: Provider = {
  name: 'snap-video',
  timeoutMs: 28_000,

  async fetch(link: string, signal?: AbortSignal): Promise<VideoData> {
    const providerSignal = createTimeoutSignal(this.timeoutMs, signal);

    const infoRes = await fetch('https://api.snap-video.com/api/get-info', {
      method: 'POST',
      headers: SNAP_HEADERS,
      body: JSON.stringify({ url: link }),
      signal: createTimeoutSignal(12_000, providerSignal),
    });

    if (!infoRes.ok) throw new Error(`snap_info:${infoRes.status}`);

    const info = (await infoRes.json()) as SnapInfoResponse;
    const videos = info.videos ?? [];
    if (videos.length === 0) throw new Error('no_media');

    const sortByBest = (a: SnapVideoFormat, b: SnapVideoFormat) => {
      const scoreDiff = formatScore(b) - formatScore(a);
      if (scoreDiff !== 0) return scoreDiff;
      return (b.size_bytes ?? 0) - (a.size_bytes ?? 0);
    };

    const freeFormats = videos.filter((v) => !isLikelyVipFormat(v)).sort(sortByBest);
    const vipFormats = videos.filter((v) => isLikelyVipFormat(v)).sort(sortByBest);
    const orderedCandidates = freeFormats.length > 0 ? [...freeFormats, ...vipFormats] : vipFormats;
    const isYouTube = link.includes('youtube.com') || link.includes('youtu.be');

    // Luồng A: Nếu không phải YouTube và có direct_link sẵn, trả về danh sách format luôn
    if (!isYouTube) {
      const directMedias = orderedCandidates
        .filter((candidate) => (candidate.direct_link ?? '').trim().length > 0)
        .map((candidate) => toSnapMedia(candidate, (candidate.direct_link ?? '').trim()));
      if (directMedias.length > 0) {
        return {
          title: info.title,
          imageUrl: info.thumbnail_url,
          duration: info.duration,
          medias: directMedias,
        };
      }
    }

    // Luồng B: Render job — thử các format free <=1080p trước, gặp 403 VIP tự hạ bậc
    const maxAttempts = Math.min(orderedCandidates.length, 3);
    let lastError: Error | null = null;
    for (let i = 0; i < maxAttempts; i++) {
      const candidate = orderedCandidates[i];
      try {
        const downloadUrl = await renderAndPoll(link, candidate, info.title ?? 'Video', providerSignal);
        return {
          title: info.title,
          imageUrl: info.thumbnail_url,
          duration: info.duration,
          medias: [toSnapMedia(candidate, downloadUrl)],
        };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (err instanceof SnapVipError) continue;
        throw lastError;
      }
    }

    throw lastError ?? new Error('snap_render_failed');
  },
};
