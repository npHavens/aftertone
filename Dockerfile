# The Next.js gateway: serves the app and forwards /api to the backend.
# Build from the repository root. .dockerignore lists what the build may see.

# The first two stages run on the machine's own platform: emulating npm for another one, such as
# Cloud Run's amd64 on an Apple silicon Mac, takes many minutes.
FROM --platform=$BUILDPLATFORM node:24.24.0-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM --platform=$BUILDPLATFORM node:24.24.0-bookworm-slim AS dependencies
ARG TARGETARCH
WORKDIR /app
COPY package.json package-lock.json ./
# Next.js and sharp have compiled parts, so fetch the image's platform's. npm calls amd64 x64.
RUN npm ci --omit=dev --os=linux --libc=glibc --cpu="$(echo "$TARGETARCH" | sed s/amd64/x64/)"

FROM node:24.24.0-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
COPY --from=build /app/public ./public
COPY package.json next.config.ts ./
USER node
# Next.js reads PORT, which Cloud Run sets. Running node directly, without npm, lets it receive
# Cloud Run's SIGTERM.
ENV PORT=8080
CMD ["node", "node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0"]
