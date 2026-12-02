import { isYtDlpMuxUrl } from './local-ytdlp.js';
import { normalizeVideoData } from './normalize.js';
import { pickBestMp4 } from './pick-best.js';
import { probeMediaUrl } from './remote-media.js';
import type { VideoData } from './types.js';

/**
 * Interface mà mọi media provider phải implement.
 *
 * Mỗi provider chịu trách nhiệm:
 * 1. Gọi API bên thứ 3 (hoặc yt-dlp cục bộ trên VPS)
 * 2. Parse response (mỗi bên có schema khác nhau)
 * 3. Chuẩn hóa kết quả về kiểu `VideoData` chung
 */
export interface Provider {
  /** Tên ngắn để log/debug — VD: 'ytdlp', 'seekin', 'gendownload', 'snap-video', 'tikwm' */
  name: string;

  /** Timeout (ms) cho toàn bộ quá trình fetch của provider này */
  timeoutMs: number;

  /** Gọi API và trả về VideoData đã chuẩn hóa. Throw nếu thất bại. */
  fetch(link: string, signal?: AbortSignal): Promise<VideoData>;
}

export interface TryProvidersOptions {
  /** Số lượng provider chạy ở wave đầu tiên (mặc định 1 = tuần tự). */
  raceCount?: number;
  /**
   * Độ trễ trước khi kích hoạt provider kế tiếp trong wave đầu (ms).
   * - 0: chạy song song ngay lập tức (parallel race)
   * - >0: hedged request — chỉ gọi thêm nếu primary chậm hơn ngưỡng này hoặc lỗi sớm
   */
  hedgeDelayMs?: number;
  /**
   * Nếu kết quả đầu tiên trong wave đạt chất lượng dưới ngưỡng `targetQuality`,
   * chờ thêm tối đa khoảng thời gian này (ms) để peer đang chạy xong xem có bản nét hơn không.
   */
  qualityWaitMs?: number;
  /** Ngưỡng độ phân giải (vd 1080) để thắng ngay không cần đợi peer. */
  targetQuality?: number;
  /** Bật probe byte đầu tiên trên URL trả về (mặc định tắt để tránh cộng 1–6s độ trễ). */
  probeFirstMedia?: boolean;
  /** Bật circuit breaker tự tạm hạ bậc provider lỗi liên tiếp (mặc định true). */
  useCircuitBreaker?: boolean;
}

type CircuitState = {
  consecutiveFailures: number;
  openUntil: number;
};

const CIRCUIT_FAILURE_THRESHOLD = 2;
const CIRCUIT_OPEN_MS = 90_000;
const SKIP_CIRCUIT_ERRORS = new Set([
  'tikwm_unsupported',
  'ytdlp_unavailable',
  'ytdlp_unsupported',
]);

const circuitStates = new Map<string, CircuitState>();

function isCircuitOpen(name: string, now = Date.now()): boolean {
  const state = circuitStates.get(name);
  return Boolean(state && state.openUntil > now);
}

function recordProviderSuccess(name: string): void {
  circuitStates.delete(name);
}

function recordProviderFailure(name: string, error: unknown, now = Date.now()): void {
  const message = error instanceof Error ? error.message : String(error);
  if (SKIP_CIRCUIT_ERRORS.has(message)) return;
  const prev = circuitStates.get(name) ?? { consecutiveFailures: 0, openUntil: 0 };
  const consecutiveFailures = prev.consecutiveFailures + 1;
  const openUntil = consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD ? now + CIRCUIT_OPEN_MS : 0;
  circuitStates.set(name, { consecutiveFailures, openUntil });
}

export function orderProvidersByHealth(providers: Provider[], now = Date.now()): Provider[] {
  const healthy: Provider[] = [];
  const degraded: Provider[] = [];
  for (const provider of providers) {
    if (isCircuitOpen(provider.name, now)) degraded.push(provider);
    else healthy.push(provider);
  }
  return [...healthy, ...degraded];
}

export function resetProviderHealth(): void {
  circuitStates.clear();
}

export function getProviderCircuitState(name: string): CircuitState | null {
  return circuitStates.get(name) ?? null;
}

function shouldSkipMediaProbe(url: string): boolean {
  return (
    url.includes('googlevideo.com')
    || url.includes('snap-video.com')
    || url.includes('gendownload.com')
    || isYtDlpMuxUrl(url)
  );
}

function isTikTokPhotoUrl(link: string): boolean {
  try {
    const parsed = new URL(link);
    const host = parsed.hostname.toLowerCase();
    return (host === 'tiktok.com' || host.endsWith('.tiktok.com')) && parsed.pathname.includes('/photo/');
  } catch {
    return false;
  }
}

const INSTANT_WIN_SCORE_BASE = 10_000;

/** Chấm điểm VideoData dựa trên chất lượng muxed thực tế (ưu tiên có tiếng, độ phân giải, MP4, bitrate). */
export function scoreVideoData(data: VideoData, link: string): number {
  const normalized = normalizeVideoData(data);
  const images = normalized.medias.filter((media) => media.kind === 'image');
  if (isTikTokPhotoUrl(link) && images.length > 0) {
    return 100_000 + images.length * 100;
  }

  const bestVideo = pickBestMp4(normalized.medias);
  if (bestVideo) {
    const mp4Bonus = bestVideo.format === 'mp4' || bestVideo.mimeType === 'video/mp4' ? 50 : 0;
    const sizeBonus = bestVideo.fileSize ? Math.min(40, bestVideo.fileSize / 2_000_000) : 0;
    return INSTANT_WIN_SCORE_BASE + bestVideo.quality * 10 + mp4Bonus + sizeBonus;
  }

  if (images.length > 0) return 5_000 + images.length * 10;
  return 1_000;
}

/** Gọi provider một lần duy nhất. */
async function fetchProvider(
  provider: Provider,
  link: string,
  signal?: AbortSignal,
  probeFirstMedia = false,
): Promise<VideoData> {
  const result = await provider.fetch(link, signal);
  if (!result.medias || result.medias.length === 0) throw new Error('no_media');

  if (probeFirstMedia) {
    const firstMedia = result.medias[0];
    if (firstMedia?.url && !shouldSkipMediaProbe(firstMedia.url)) {
      const status = await probeMediaUrl(firstMedia.url);
      if (status === 'unavailable') {
        throw new Error('media_link_broken');
      }
    }
  }

  return result;
}

async function runProviderWave(
  wave: Provider[],
  link: string,
  options: Required<Pick<TryProvidersOptions, 'hedgeDelayMs' | 'qualityWaitMs' | 'targetQuality' | 'probeFirstMedia' | 'useCircuitBreaker'>>,
): Promise<VideoData> {
  if (wave.length === 0) throw new Error('Không có provider nào khả dụng.');

  const targetScore = INSTANT_WIN_SCORE_BASE + options.targetQuality * 10;

  return new Promise<VideoData>((resolve, reject) => {
    const controllers: Array<AbortController | null> = Array(wave.length).fill(null);
    let best: { data: VideoData; score: number } | null = null;
    let lastError: Error | null = null;
    let startedCount = 0;
    let settledCount = 0;
    let done = false;
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
    let qualityTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (hedgeTimer) {
        clearTimeout(hedgeTimer);
        hedgeTimer = null;
      }
      if (qualityTimer) {
        clearTimeout(qualityTimer);
        qualityTimer = null;
      }
      for (const controller of controllers) {
        controller?.abort();
      }
    };

    const finishSuccess = (data: VideoData) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(data);
    };

    const finishFailure = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(lastError ?? new Error('Không có provider nào khả dụng.'));
    };

    const scheduleNextHedge = () => {
      if (done || startedCount >= wave.length) return;
      if (options.hedgeDelayMs <= 0) {
        launch(startedCount);
        return;
      }
      hedgeTimer = setTimeout(() => {
        hedgeTimer = null;
        if (!done && !best && startedCount < wave.length) {
          launch(startedCount);
        }
      }, options.hedgeDelayMs);
    };

    const launch = (index: number) => {
      if (done || index >= wave.length || controllers[index]) return;
      startedCount = Math.max(startedCount, index + 1);
      const provider = wave[index];
      const controller = new AbortController();
      controllers[index] = controller;

      // Nếu là parallel wave (hedgeDelayMs === 0), kích hoạt tiếp các phần tử còn lại ngay lập tức
      if (options.hedgeDelayMs <= 0 && startedCount < wave.length) {
        launch(startedCount);
      } else if (options.hedgeDelayMs > 0 && startedCount < wave.length && !hedgeTimer) {
        scheduleNextHedge();
      }

      fetchProvider(provider, link, controller.signal, options.probeFirstMedia)
        .then((data) => {
          settledCount += 1;
          if (options.useCircuitBreaker) recordProviderSuccess(provider.name);
          if (done) return;

          const score = scoreVideoData(data, link);
          if (!best || score > best.score) {
            best = { data, score };
          }

          const hasInFlightPeers = settledCount < startedCount;
          if (score >= targetScore || !hasInFlightPeers || options.qualityWaitMs <= 0) {
            finishSuccess(best.data);
            return;
          }

          // Peer khác vẫn đang chạy và kết quả hiện tại chưa chạm targetQuality:
          // đợi thêm cửa sổ ngắn để lấy bản nét hơn nếu peer sắp về.
          if (!qualityTimer) {
            qualityTimer = setTimeout(() => {
              qualityTimer = null;
              if (!done && best) finishSuccess(best.data);
            }, options.qualityWaitMs);
          }
        })
        .catch((err) => {
          settledCount += 1;
          const abortedByRace = controller.signal.aborted;
          if (!abortedByRace && options.useCircuitBreaker) {
            recordProviderFailure(provider.name, err);
          }
          if (done) return;

          lastError = err instanceof Error ? err : new Error(String(err));

          // Nếu tất cả provider đã bắn đều thất bại và còn provider chờ hedge → bắn ngay lập tức
          if (!best && settledCount === startedCount && startedCount < wave.length) {
            if (hedgeTimer) {
              clearTimeout(hedgeTimer);
              hedgeTimer = null;
            }
            launch(startedCount);
            return;
          }

          if (settledCount === startedCount) {
            if (best) finishSuccess(best.data);
            else if (startedCount === wave.length) finishFailure();
          }
        });
    };

    launch(0);
  });
}

/**
 * Điều phối danh sách providers với hỗ trợ:
 * - Circuit breaker (tạm hạ bậc provider lỗi liên tiếp)
 * - Parallel / Hedged race cho wave đầu + Quality Window chọn bản nét nhất
 * - Tự động hủy (abort) các provider thua cuộc ngay khi có kết quả tốt
 * - Fallback lần lượt sang các provider dự phòng còn lại nếu wave đầu thất bại
 */
export async function tryProviders(
  providers: Provider[],
  link: string,
  options: TryProvidersOptions = {},
): Promise<VideoData> {
  if (providers.length === 0) throw new Error('Không có provider nào khả dụng.');

  const useCircuitBreaker = options.useCircuitBreaker ?? true;
  const ordered = useCircuitBreaker ? orderProvidersByHealth(providers) : [...providers];
  const raceCount = Math.max(1, Math.min(options.raceCount ?? 1, ordered.length));
  const waveOptions = {
    hedgeDelayMs: Math.max(0, options.hedgeDelayMs ?? 0),
    qualityWaitMs: Math.max(0, options.qualityWaitMs ?? 0),
    targetQuality: options.targetQuality ?? 1080,
    probeFirstMedia: options.probeFirstMedia ?? false,
    useCircuitBreaker,
  };

  let lastError: Error | null = null;

  // Wave 1: chạy song song / hedged cho top providers
  const primaryWave = ordered.slice(0, raceCount);
  try {
    return await runProviderWave(primaryWave, link, waveOptions);
  } catch (err) {
    lastError = err instanceof Error ? err : new Error(String(err));
  }

  // Fallback: thử lần lượt các provider dự phòng còn lại
  for (const provider of ordered.slice(raceCount)) {
    try {
      return await runProviderWave([provider], link, {
        ...waveOptions,
        hedgeDelayMs: 0,
        qualityWaitMs: 0,
      });
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw lastError ?? new Error('Không có provider nào khả dụng.');
}
