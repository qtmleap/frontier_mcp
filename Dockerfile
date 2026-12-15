FROM oven/bun:1.4.5-slim
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY providers.ts image.ts review.ts server.ts ./
# Owned by bun so an optional named volume at /data/images is writable (see compose.yaml).
RUN mkdir -p /data/images && chown bun:bun /data/images
USER bun
ENV MODEL_MCP_HOST=0.0.0.0 MODEL_MCP_PORT=8876
EXPOSE 8876
ENTRYPOINT ["bun", "--no-env-file", "server.ts"]
