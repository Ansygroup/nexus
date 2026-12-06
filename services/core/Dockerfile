# NEXUS core: multi-stage build. Migrations and config are compiled into the binary
# (include_str!), so the runtime image needs nothing but the binary.
FROM rust:1-slim-bookworm AS build
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY migrations ./migrations
COPY config ./config
RUN cargo build --release --locked

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/target/release/nexus-core /usr/local/bin/nexus-core
ENV NEXUS_BIND=0.0.0.0:8080
EXPOSE 8080
# Required env: NEXUS_DB_URL. Optional: NEXUS_APPLY_MIGRATIONS=1, NEXUS_SETTLE_INTERVAL_MS, NEXUS_RL_WRITES.
# NEXUS_ROOT_TOKEN is local dev only and needs NEXUS_ALLOW_ROOT_TOKEN=1 (ADR-041 step 3); deployments mint
# their first admin token with `nexus-core mint-admin-token`. Real payments stay hard-locked OFF (G-LEGAL).
CMD ["nexus-core"]
