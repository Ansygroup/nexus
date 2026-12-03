FROM node:22-slim
WORKDIR /app
COPY server.mjs index.html jobs.html ./
ENV PORT=3900
EXPOSE 3900
# Required env: NEXUS_BASE (core URL), NEXUS_ROOT_TOKEN (stays server-side).
CMD ["node", "server.mjs"]
