# Build from the repository root: docker build -f apps/web/Dockerfile .
FROM node:22.22-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages ./packages
COPY apps/web ./apps/web
# Only the web app's workspaces are needed; scripts are skipped so no postinstall runs.
RUN npm ci --ignore-scripts --workspace @litho-vault/web --include-workspace-root
ARG VITE_CHAIN_ID=9005
ARG VITE_RPC_URL=https://rpc-mainnet.litho.ai
ARG VITE_EXPLORER_URL=https://lithoscan.ai
ARG VITE_FACTORY
ARG VITE_LENS
ARG VITE_AI_GUARD
ARG VITE_RECOVERY_GUARD
ARG VITE_FREEZE_GUARD
ARG VITE_DEPLOY_BLOCK
ARG VITE_INDEXER_URL
ARG VITE_WALLETCONNECT_PROJECT_ID
ARG VITE_KNOWN_TOKENS
ARG VITE_KNOWN_CONTRACTS
# The address users open; https enables upgrade-insecure-requests and HSTS.
ARG VITE_PUBLIC_URL
ENV VITE_CHAIN_ID=$VITE_CHAIN_ID VITE_RPC_URL=$VITE_RPC_URL VITE_EXPLORER_URL=$VITE_EXPLORER_URL VITE_FACTORY=$VITE_FACTORY \
    VITE_LENS=$VITE_LENS VITE_AI_GUARD=$VITE_AI_GUARD VITE_RECOVERY_GUARD=$VITE_RECOVERY_GUARD VITE_FREEZE_GUARD=$VITE_FREEZE_GUARD VITE_DEPLOY_BLOCK=$VITE_DEPLOY_BLOCK \
    VITE_INDEXER_URL=$VITE_INDEXER_URL VITE_WALLETCONNECT_PROJECT_ID=$VITE_WALLETCONNECT_PROJECT_ID VITE_KNOWN_TOKENS=$VITE_KNOWN_TOKENS VITE_KNOWN_CONTRACTS=$VITE_KNOWN_CONTRACTS VITE_PUBLIC_URL=$VITE_PUBLIC_URL
RUN npm run build -w @litho-vault/web

FROM nginxinc/nginx-unprivileged:1.29-alpine
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
COPY --from=build /repo/apps/web/dist/security-headers.conf /etc/nginx/security-headers.conf
EXPOSE 8080
