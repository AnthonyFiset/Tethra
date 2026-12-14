# Update service for the tethra-accounts App Service (Linux).
# From the repo root:
#   docker build -f crates/update-service/Dockerfile -t tethra-update-service .
# CI builds this image and does not push it. A human pushes to tethraacr.

FROM rust:1-bookworm AS builder
WORKDIR /src
COPY . .
RUN cargo build -p tethra-update-service --locked --release \
    && strip target/release/tethra-update-service

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --shell /usr/sbin/nologin tethra
COPY --from=builder /src/target/release/tethra-update-service /usr/local/bin/tethra-update-service
USER tethra
# App Service reads WEBSITES_PORT. The process listens on PORT, then WEBSITES_PORT.
ENV PORT=8080
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/tethra-update-service"]
