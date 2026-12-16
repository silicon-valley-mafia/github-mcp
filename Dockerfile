# Self-hosted HTTP mode of the custom GitHub MCP (docs/HOSTING.md) as a container image.
# No npm packages: the runner is plain Node. The image holds no secrets - pass them at run time:
#
#   docker build -t github-mcp .
#   docker run -d --name github-mcp --init -p 127.0.0.1:8080:8080 \
#     -e MCP_GH_PAT=... -e MCP_KEY=... -e ALLOWED_OWNERS=you -v github-mcp-data:/data github-mcp
#
# Then put HTTPS in front (Caddy / nginx / your platform) and point the client at https://<host>/mcp.
# BASE_IMAGE: the default is Docker Hub's official image. The same official image is mirrored at
# public.ecr.aws/docker/library/node:22-slim (used by CI when Docker Hub refuses with 429).
ARG BASE_IMAGE=node:22-slim
FROM ${BASE_IMAGE}

# git: git sessions, git_branch_transfer and big-file pushes. (gh is not included; gh_run then says it is missing.)
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY worker/package.json worker/package.json
COPY worker/src worker/src
COPY runner runner

# Listen on all interfaces INSIDE the container (publish the port to 127.0.0.1 / the proxy only).
# Data (file audit log) in /data; scratch and uploads in the container's /tmp.
ENV NODE_ENV=production \
    MCP_HTTP_HOST=0.0.0.0 \
    MCP_HTTP_PORT=8080 \
    MCP_DATA_DIR=/data
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.MCP_HTTP_PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "runner/local.mjs"]
