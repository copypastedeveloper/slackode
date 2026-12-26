# Build stage
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
# Strict production audit gate with an explicit allowlist (scripts/audit-check.mjs):
# fails on ANY prod advisory except knowingly-accepted GHSA ids documented there
# (currently only sharp<0.35 via @huggingface/transformers, which has no in-range fix).
COPY scripts/audit-check.mjs scripts/audit-check.mjs
RUN node scripts/audit-check.mjs
COPY tsconfig.json ./
COPY src/ src/
RUN npm run build

# Runtime stage
FROM node:22-slim
RUN apt-get update && apt-get install -y curl git ripgrep python3 python3-pip python3-venv && rm -rf /var/lib/apt/lists/* \
    && curl -LsSf https://astral.sh/uv/install.sh | env INSTALLER_NO_MODIFY_PATH=1 sh \
    && mv /root/.local/bin/uv /usr/local/bin/uv \
    && mv /root/.local/bin/uvx /usr/local/bin/uvx \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
       -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
       > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y gh && rm -rf /var/lib/apt/lists/*
# Pin opencode-ai to a version whose server streams SSE correctly to the Node SDK.
# IMPORTANT: keep this in lockstep with @opencode-ai/sdk in package.json.
# 1.14.23–1.14.51 shipped a server-proxy that closes the SSE stream after the first
# event under Node's undici fetch (curl is unaffected), causing 100% empty answers.
# Fixed by 1.15.x. Bump deliberately: test with `OPENCODE_PIN=<ver> npm run dev:local`
# before changing this.
RUN npm install -g opencode-ai@1.15.13

# Optional command snapshots use a dedicated daemon or a pool of Docker contexts.
COPY --from=docker:29-cli /usr/local/bin/docker /usr/local/bin/docker

# Create non-root user
RUN useradd -m -s /bin/bash appuser

WORKDIR /app
COPY harness/requirements.txt ./harness/requirements.txt
RUN uv venv --python /usr/bin/python3 /opt/harness && uv pip install --python /opt/harness/bin/python -r harness/requirements.txt
ENV HARNESS_PYTHON=/opt/harness/bin/python
COPY --from=build /app/node_modules ./node_modules
# The entrypoint clones /app/repo-local. Keep dependencies in their original
# layer and make only the checkout parent and data directories writable.
RUN chown appuser:appuser /app
USER appuser
RUN mkdir -p /app/repo /app/repos /app/knowledge /app/opencode-data /home/appuser/.local/share/opencode

# opencode's SQLite DB runs on local disk; EFS holds periodic snapshots (src/opencode-db-sync.ts)
ENV OPENCODE_DB_LOCAL=/app/opencode-data/opencode.db

# Pre-download the embedding model so there's no first-use latency
ENV HF_CACHE_DIR=/home/appuser/.local/share/opencode/huggingface
RUN node --input-type=module -e "import{pipeline,env}from'@huggingface/transformers';env.cacheDir=process.env.HF_CACHE_DIR;await pipeline('feature-extraction','Xenova/all-MiniLM-L6-v2');console.log('Model cached')"

COPY package.json opencode.json tools.json ./
COPY --chmod=755 entrypoint.sh ./
COPY .opencode/ .opencode/
COPY harness/*.py ./harness/
COPY --from=build /app/dist ./dist
CMD ["./entrypoint.sh"]
