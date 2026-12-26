# Disposable command environment. Build with the harness directory as the context.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash coreutils findutils grep ripgrep tar python3 \
    && rm -rf /var/lib/apt/lists/*
USER node
WORKDIR /tmp
