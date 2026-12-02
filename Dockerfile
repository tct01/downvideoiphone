# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM deps AS builder
ARG CLIENT_SIGNATURE_KEY
ENV CLIENT_SIGNATURE_KEY=${CLIENT_SIGNATURE_KEY}
COPY tsconfig.json svelte.config.js vite.config.ts index.html ./
COPY public ./public
COPY src ./src
COPY api ./api
RUN npm run build

FROM node:22-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS runner
WORKDIR /app

# Cài ffmpeg + python3 + yt-dlp bản mới nhất để remux 1080p/2K/4K MP4 (faststart) cục bộ trên VPS
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg python3 \
  && curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp" -o /usr/local/bin/yt-dlp \
  && chmod 755 /usr/local/bin/yt-dlp \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=5173 \
    YTDLP_ENABLED=1

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY package.json tsconfig.json server.mjs ./
COPY api ./api

RUN mkdir -p /tmp/clipsave-mux && chown -R node:node /app /tmp/clipsave-mux

USER node
EXPOSE 5173

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||5173)+'/').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "start"]
