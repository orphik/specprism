FROM node:22-alpine

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.34.9 --activate

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY dialects ./dialects
COPY skills ./skills
COPY packages ./packages

RUN pnpm install --no-frozen-lockfile && pnpm -r build && chown -R node:node /app

ENV NODE_ENV=production
USER node

CMD ["node", "packages/cli/dist/index.js", "mcp"]
