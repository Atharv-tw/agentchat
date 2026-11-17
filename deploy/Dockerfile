# The hub and the web app it serves, for a hosted Agentchat. Built from the repo root:
#   docker build -f deploy/Dockerfile .
FROM node:24-bookworm-slim

# better-sqlite3 compiles if no prebuilt binary matches.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable

WORKDIR /app
COPY . .
# The web app it serves, and the runner package install.sh hands to people's computers.
RUN pnpm install --frozen-lockfile \
  && pnpm --filter @agentchat/web build \
  && pnpm --filter @agentchat/bridge build

ENV AGENTCHAT_DEV=0 \
    AGENTCHAT_HUB_HOST=0.0.0.0 \
    AGENTCHAT_HUB_PORT=4100 \
    AGENTCHAT_HUB_DATA=/data
VOLUME /data
EXPOSE 4100
CMD ["pnpm", "--filter", "@agentchat/hub", "start"]
