FROM node:26-bookworm-slim AS workspace
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global corepack@0.36.0 && corepack enable pnpm
WORKDIR /workspace
COPY package.json ./
RUN pnpm --version
