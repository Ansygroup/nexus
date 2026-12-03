# NEXUS job surface (ADR-032..035). Node 20 only, no dependencies.
FROM node:20-alpine
WORKDIR /app
# Copy the whole service, not a hand-maintained file list: every earlier break was a module the list forgot.
# tests/ is excluded by .dockerignore, so the image carries exactly what the surface can import.
COPY . ./
ENV NEXUS_JOBS_HOST=0.0.0.0 NEXUS_JOBS_PORT=18090
EXPOSE 18090
CMD ["node", "server.mjs"]
