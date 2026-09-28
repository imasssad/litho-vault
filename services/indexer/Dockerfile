# Build from the repository root: docker build -f services/indexer/Dockerfile .
FROM node:22.22-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages ./packages
COPY services ./services
RUN npm ci --ignore-scripts --workspace @litho-vault/indexer --include-workspace-root
RUN npm run build -w @litho-vault/indexer

# The bundle has no runtime dependencies: only the single file is shipped.
FROM node:22.22-alpine
ENV NODE_ENV=production DB_PATH=/data/index.sqlite
WORKDIR /app
COPY --from=build /repo/services/indexer/dist/main.mjs ./main.mjs
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
CMD ["node", "--disable-warning=ExperimentalWarning", "main.mjs"]
EXPOSE 8080
