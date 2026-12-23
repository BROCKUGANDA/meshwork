# syntax=docker/dockerfile:1.7
# MESHWORK control plane image: Vite-built SPA served by the Express/tsx server.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM deps AS build
WORKDIR /app
COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app

# Production dependencies include tsx and vite (required at runtime by server.ts / SSR-adjacent modules).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY tsconfig.json server.ts ./
COPY src ./src

RUN groupadd --system --gid 10001 meshwork \
    && useradd --system --uid 10001 --gid meshwork --create-home meshwork \
    && chown -R meshwork:meshwork /app
USER meshwork

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/v1/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["./node_modules/.bin/tsx", "server.ts"]
