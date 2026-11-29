FROM node:22-alpine

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.34.9 --activate

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY dialects ./dialects
COPY skills ./skills
COPY packages ./packages

RUN pnpm install --no-frozen-lockfile && pnpm -r build

ENV NODE_ENV=production

CMD ["node", "packages/cli/dist/index.js", "mcp"]
