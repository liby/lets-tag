# Build from the repository root: docker build -f server/Dockerfile .
FROM node:24-slim
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY shared/package.json shared/
COPY server/package.json server/
RUN pnpm install --frozen-lockfile --prod --filter @lets-tag/server...
COPY shared/src shared/src
COPY server/src server/src
COPY server/drizzle server/drizzle
COPY glossary/glossary.json glossary/glossary.json
COPY glossary/words.json glossary/words.json
WORKDIR /app/server
ENV NODE_ENV=production
USER node
CMD ["node", "src/main.ts"]
