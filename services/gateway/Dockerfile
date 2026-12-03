# NEXUS job surface (ADR-032). Node 20 only, no dependencies: server.mjs + jobs.mjs.
FROM node:20-alpine
WORKDIR /app
COPY server.mjs jobs.mjs goal_router.mjs input_fetch.mjs plan.mjs ./
ENV NEXUS_JOBS_HOST=0.0.0.0 NEXUS_JOBS_PORT=18090
EXPOSE 18090
CMD ["node", "server.mjs"]
