# One image for every Node process (services, workers, simulators, seed, runner).
# Each compose service picks its entry point with `command`, so the build happens once.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY packages/platform/package.json packages/platform/
COPY packages/contracts/package.json packages/contracts/
COPY packages/domain/package.json packages/domain/
RUN npm ci

FROM deps AS app
COPY . .
RUN npx vite build --config web/vite.config.ts
ENV NODE_ENV=production
# tsx runs the TypeScript sources directly: no separate compile step to drift from the code.
CMD ["node", "--import", "tsx", "services/ops/src/main.ts"]

FROM nginx:1.27-alpine AS web
COPY --from=app /app/web/dist /usr/share/nginx/html
COPY infra/nginx/nginx.conf /etc/nginx/conf.d/default.conf
