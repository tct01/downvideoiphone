import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getProviderCircuitState,
  resetProviderHealth,
  tryProviders,
  type Provider,
} from '../api/_shared/provider.js';
import { gendownloadProvider } from '../api/_providers/gendownload.js';
import { snapVideoProvider } from '../api/_providers/snap-video.js';
import { tikwmProvider } from '../api/_providers/tikwm.js';
import { buildMediasFromYtDlpInfo } from '../api/_providers/ytdlp.js';
import { createYtDlpMuxUrl, parseYtDlpMuxUrl } from '../api/_shared/local-ytdlp.js';

test('falls back immediately when a provider returns no media', async () => {
  let firstCalls = 0;
  const empty: Provider = {
    name: 'empty',
    timeoutMs: 1_000,
    async fetch() {
      firstCalls += 1;
      return { medias: [] };
    },
  };
  const fallback: Provider = {
    name: 'fallback',
    timeoutMs: 1_000,
    async fetch() {
      return { medias: [{ url: 'https://cdn.example/video.mp4', format: 'mp4' }] };
    },
  };

  await tryProviders([empty, fallback], 'https://example.com/video');
  assert.equal(firstCalls, 1);
});

test('GenDownload preserves Google Video URLs and supplies media metadata', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    title: 'Video',
    formats: [{
      label: '1080p',
      type: 'video',
      ext: 'mp4',
      url: 'https://redirector.googlevideo.com/videoplayback?id=example',
    }],
  }));

  const result = await gendownloadProvider.fetch('https://youtube.com/watch?v=example');
  assert.equal(result.medias.length, 1);
  assert.equal(result.medias[0]?.kind, 'video');
  assert.equal(result.medias[0]?.format, 'mp4');
  assert.equal(result.medias[0]?.mimeType, 'video/mp4');
});

test('Snap Video marks extension-less render output as MP4', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    title: 'Douyin video',
    videos: [{ format_id: 'best', label: 'HD', direct_link: 'https://cdn.example/download/123' }],
  }));

  const result = await snapVideoProvider.fetch('https://v.douyin.com/example');
  assert.equal(result.medias[0]?.kind, 'video');
  assert.equal(result.medias[0]?.format, 'mp4');
  assert.equal(result.medias[0]?.mimeType, 'video/mp4');
});

test('TikWM maps every TikTok carousel image and keeps the soundtrack', async (t) => {
  let requestBody = '';
  t.mock.method(globalThis, 'fetch', async (_input, init) => {
    requestBody = String(init?.body ?? '');
    return Response.json({
      code: 0,
      msg: 'success',
      data: {
        title: 'TikTok photo post',
        images: [
          'https://p16-sign.tiktokcdn.com/photo-one',
          { url: 'https://p16-sign.tiktokcdn.com/photo-two' },
        ],
        music: 'https://sf16.tiktokcdn.com/music.mp3',
      },
    });
  });

  const result = await tikwmProvider.fetch('https://www.tiktok.com/@user/photo/123');

  assert.match(requestBody, /(?:^|&)hd=1(?:&|$)/);
  assert.match(requestBody, /(?:^|&)url=https%3A%2F%2Fwww\.tiktok\.com/);
  assert.equal(result.imageUrl, 'https://p16-sign.tiktokcdn.com/photo-one');
  assert.deepEqual(result.medias.map((media) => media.kind), ['image', 'image', 'audio']);
  assert.deepEqual(result.medias.slice(0, 2).map((media) => media.label), ['Ảnh 1', 'Ảnh 2']);
  assert.equal(result.medias[0]?.mimeType, 'image/jpeg');
});

test('TikWM prioritizes HD, no-watermark and watermark TikTok video variants', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    code: 0,
    data: {
      title: 'TikTok video',
      cover: 'https://p16.tiktokcdn.com/cover.jpg',
      hdplay: 'https://v16.tiktokcdn.com/hd.mp4',
      play: 'https://v16.tiktokcdn.com/regular.mp4',
      wmplay: 'https://v16.tiktokcdn.com/watermark.mp4',
      hdsize: 12_000_000,
      size: 8_000_000,
      wmsize: 9_000_000,
    },
  }));

  const result = await tikwmProvider.fetch('https://vm.tiktok.com/example');

  assert.deepEqual(result.medias.map((media) => media.label), [
    'HD · Không watermark',
    'Không watermark',
    'Có watermark',
  ]);
  assert.equal(result.medias[0]?.fileSize, 12_000_000);
  assert.equal(result.medias[0]?.kind, 'video');
  assert.equal(result.medias[0]?.mimeType, 'video/mp4');
});

test('Snap Video prefers <=1080p free formats and downgrades on 403 REQUIRE_VIP', async (t) => {
  const startedFormatIds: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/api/get-info')) {
      return Response.json({
        title: '4K YouTube',
        videos: [
          { format_id: 'yt-4k', resolution: '3840x2160', label: '4K', direct_link: '' },
          { format_id: 'yt-1080', resolution: '1920x1080', label: 'FHD', direct_link: '' },
          { format_id: 'yt-720', resolution: '1280x720', label: 'HD', direct_link: '' },
        ],
      });
    }
    if (url.endsWith('/api/mux/start')) {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { format_id?: string };
      startedFormatIds.push(payload.format_id ?? '');
      if (payload.format_id === 'yt-1080') {
        return Response.json({ detail: 'REQUIRE_VIP' }, { status: 403 });
      }
      return Response.json({ job_id: 'job-720', status: 'processing' });
    }
    if (url.includes('/api/mux/status/job-720')) {
      return Response.json({ status: 'completed', url: '/api/mux/download/job-720' });
    }
    throw new Error(`unexpected url: ${url}`);
  });

  const result = await snapVideoProvider.fetch('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  // 4K (>1080p) bị đẩy xuống sau free formats → thử 1080p trước, dính 403 → hạ xuống 720p thành công
  assert.deepEqual(startedFormatIds, ['yt-1080', 'yt-720']);
  assert.equal(result.medias[0]?.url, 'https://api.snap-video.com/api/mux/download/job-720?token=');
  assert.equal(result.medias[0]?.quality, 720);
});

test('parallel race waits briefly for higher quality and aborts losing peers once target is met', async () => {
  resetProviderHealth();
  let slowAborted = false;

  const fastSd: Provider = {
    name: 'fast-sd',
    timeoutMs: 1_000,
    async fetch() {
      await new Promise((r) => setTimeout(r, 15));
      return { medias: [{ url: 'https://cdn.example/sd.mp4', label: '480p', format: 'mp4', hasAudio: true }] };
    },
  };
  const betterHd: Provider = {
    name: 'better-hd',
    timeoutMs: 1_000,
    async fetch(_link, signal) {
      await new Promise((r) => setTimeout(r, 50));
      if (signal?.aborted) throw new Error('aborted');
      return { medias: [{ url: 'https://cdn.example/hd.mp4', label: '1080p', format: 'mp4', hasAudio: true }] };
    },
  };

  const qualityWin = await tryProviders([fastSd, betterHd], 'https://example.com/v', {
    raceCount: 2,
    hedgeDelayMs: 0,
    qualityWaitMs: 250,
    targetQuality: 1080,
  });
  assert.equal(qualityWin.medias[0]?.url, 'https://cdn.example/hd.mp4');

  const fast1080: Provider = {
    name: 'fast-1080',
    timeoutMs: 1_000,
    async fetch() {
      await new Promise((r) => setTimeout(r, 10));
      return { medias: [{ url: 'https://cdn.example/fast-1080.mp4', label: '1080p', format: 'mp4', hasAudio: true }] };
    },
  };
  const slowPeer: Provider = {
    name: 'slow-peer',
    timeoutMs: 1_000,
    async fetch(_link, signal) {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          slowAborted = true;
          reject(new Error('aborted'));
        }, { once: true });
      });
    },
  };

  const fastWin = await tryProviders([fast1080, slowPeer], 'https://example.com/v2', {
    raceCount: 2,
    hedgeDelayMs: 0,
    qualityWaitMs: 500,
    targetQuality: 1080,
  });
  assert.equal(fastWin.medias[0]?.url, 'https://cdn.example/fast-1080.mp4');
  assert.equal(slowAborted, true);
});

test('hedged request skips secondary when primary is fast and opens circuit after repeated failures', async () => {
  resetProviderHealth();
  let secondaryCalls = 0;

  const fastPrimary: Provider = {
    name: 'hedge-primary',
    timeoutMs: 1_000,
    async fetch() {
      await new Promise((r) => setTimeout(r, 10));
      return { medias: [{ url: 'https://cdn.example/primary.mp4', label: '720p', format: 'mp4', hasAudio: true }] };
    },
  };
  const hedgeSecondary: Provider = {
    name: 'hedge-secondary',
    timeoutMs: 1_000,
    async fetch() {
      secondaryCalls += 1;
      return { medias: [{ url: 'https://cdn.example/secondary.mp4', label: '1080p', format: 'mp4', hasAudio: true }] };
    },
  };

  const result = await tryProviders([fastPrimary, hedgeSecondary], 'https://example.com/hedge', {
    raceCount: 2,
    hedgeDelayMs: 150,
    qualityWaitMs: 100,
  });
  assert.equal(result.medias[0]?.url, 'https://cdn.example/primary.mp4');
  assert.equal(secondaryCalls, 0);

  let brokenCalls = 0;
  const broken: Provider = {
    name: 'always-broken',
    timeoutMs: 1_000,
    async fetch() {
      brokenCalls += 1;
      throw new Error('dns_dead');
    },
  };
  const healthy: Provider = {
    name: 'always-healthy',
    timeoutMs: 1_000,
    async fetch() {
      return { medias: [{ url: 'https://cdn.example/ok.mp4', label: '1080p', format: 'mp4', hasAudio: true }] };
    },
  };

  await tryProviders([broken, healthy], 'https://example.com/cb1');
  await tryProviders([broken, healthy], 'https://example.com/cb2');
  assert.equal(brokenCalls, 2);
  assert.ok((getProviderCircuitState('always-broken')?.openUntil ?? 0) > Date.now());

  // Lần thứ 3: circuit breaker đã đẩy broken xuống sau healthy → broken không bị gọi nữa
  await tryProviders([broken, healthy], 'https://example.com/cb3');
  assert.equal(brokenCalls, 2);
  resetProviderHealth();
});

test('probeFirstMedia rejects 404 links instead of swallowing errors, while skipping gendownload', async (t) => {
  resetProviderHealth();
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));

  const deadLinkProvider: Provider = {
    name: 'dead-link',
    timeoutMs: 1_000,
    async fetch() {
      return { medias: [{ url: 'https://cdn.example/dead.mp4', format: 'mp4' }] };
    },
  };
  const gdProvider: Provider = {
    name: 'gd-skip',
    timeoutMs: 1_000,
    async fetch() {
      return { medias: [{ url: 'https://dl.gendownload.com/api/stream?t=abc&i=0', format: 'mp4' }] };
    },
  };

  const winner = await tryProviders([deadLinkProvider, gdProvider], 'https://example.com/probe', {
    probeFirstMedia: true,
    useCircuitBreaker: false,
  });
  assert.equal(winner.medias[0]?.url, 'https://dl.gendownload.com/api/stream?t=abc&i=0');
});

test('ytdlp adapter maps adaptive H.264 + audio into validated internal mux URLs', () => {
  const link = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  const medias = buildMediasFromYtDlpInfo(
    link,
    {
      title: 'Test Video',
      formats: [
        { format_id: '18', url: 'https://rr1.googlevideo.com/360.mp4', ext: 'mp4', vcodec: 'avc1.42001E', acodec: 'mp4a.40.2', height: 360, width: 640, filesize: 4_000_000 },
        { format_id: '137', url: 'https://rr1.googlevideo.com/1080.mp4', ext: 'mp4', vcodec: 'avc1.640028', acodec: 'none', height: 1080, width: 1920, filesize: 24_000_000 },
        { format_id: '248', url: 'https://rr1.googlevideo.com/1080.webm', ext: 'webm', vcodec: 'vp9', acodec: 'none', height: 1080, width: 1920, filesize: 20_000_000 },
        { format_id: '313', url: 'https://rr1.googlevideo.com/4k.webm', ext: 'webm', vcodec: 'vp9', acodec: 'none', height: 2160, width: 3840, filesize: 80_000_000 },
        { format_id: '140', url: 'https://rr1.googlevideo.com/audio.m4a', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, filesize: 3_000_000 },
      ],
    },
    true,
  );

  assert.equal(medias[0]?.label, '4K · MP4');
  assert.equal(medias[0]?.quality, 2160);
  assert.equal(medias[0]?.hasAudio, true);
  assert.equal(parseYtDlpMuxUrl(medias[0]!.url)?.formatSelector, '313+140');

  assert.equal(medias[1]?.label, '1080p · MP4');
  // Ưu tiên H.264 (137) thay vì VP9 (248) ở cùng mức 1080p để iPhone phát mượt 100%
  assert.equal(parseYtDlpMuxUrl(medias[1]!.url)?.formatSelector, '137+140');
  assert.equal(medias[2]?.url, 'https://rr1.googlevideo.com/360.mp4');
  assert.equal(medias[3]?.kind, 'audio');

  assert.equal(parseYtDlpMuxUrl(createYtDlpMuxUrl(link, '137+140'))?.sourceUrl, link);
  assert.equal(parseYtDlpMuxUrl(createYtDlpMuxUrl(link, '137; rm -rf /')), null);
});
