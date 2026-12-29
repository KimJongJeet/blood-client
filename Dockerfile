# syntax=docker/dockerfile:1.7

# Multi-stage reproducible image for Blood Client's Rust Level 3 NVMe state engine
# (`blood-state`), standalone regional Push-Edge & Write-Relay (`blood-edge`), and
# unified `bloodclient` operational CLI (`scripts/bloodclient-cli.sh`).
#
# Build full runtime image (compiles blood-state with io-uring + blood-edge):
#   docker build -t bloodclient:latest .
#
# Build lightweight CLI / smoke stage without compiling Rust crates:
#   docker build --target runtime-base -t bloodclient:cli .

ARG UBUNTU_BASE=ubuntu:24.04
ARG RUST_TOOLCHAIN=stable
ARG STATE_FEATURES=io-uring

# ------------------------------------------------------------------------------
# Stage 1: Ubuntu 24.04 + liburing-dev + Rust toolchain (minimum >= 1.85 / stable)
# ------------------------------------------------------------------------------
FROM ${UBUNTU_BASE} AS rust-toolchain

ARG RUST_TOOLCHAIN
ENV DEBIAN_FRONTEND=noninteractive \
    RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

RUN apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends \
        build-essential \
        ca-certificates \
        clang \
        cmake \
        curl \
        libclang-dev \
        liburing-dev \
        pkg-config \
    && rm -rf /var/lib/apt/lists/*

RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --profile minimal --default-toolchain "${RUST_TOOLCHAIN}" \
    && rustc --version \
    && cargo --version

# ------------------------------------------------------------------------------
# Stage 2: Build blood-state (RocksDB + jemalloc + io_uring) and blood-edge
# ------------------------------------------------------------------------------
FROM rust-toolchain AS rust-builder

ARG STATE_FEATURES
WORKDIR /src

COPY state ./state
COPY blood-edge ./blood-edge

RUN mkdir -p /out \
    && if [ -n "${STATE_FEATURES}" ]; then \
         cargo build --release --manifest-path state/Cargo.toml --features "${STATE_FEATURES}"; \
       else \
         cargo build --release --manifest-path state/Cargo.toml; \
       fi \
    && cargo build --release --manifest-path blood-edge/Cargo.toml \
    && install -m 0755 state/target/release/blood-state /out/blood-state \
    && install -m 0755 blood-edge/target/release/blood-edge /out/blood-edge

# ------------------------------------------------------------------------------
# Stage 3: Minimal Ubuntu 24.04 runtime base + bloodclient CLI entrypoint
# ------------------------------------------------------------------------------
FROM ${UBUNTU_BASE} AS runtime-base

ENV DEBIAN_FRONTEND=noninteractive \
    BLOOD_DATA_DIR=/data \
    STATE_HOST=0.0.0.0 \
    STATE_PORT=8090 \
    STATE_DIR=/data/level3/rocksdb \
    EDGE_HOST=0.0.0.0 \
    EDGE_PORT=8095 \
    EDGE_COLO=LOCAL

RUN apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends \
        bash \
        ca-certificates \
        curl \
        jq \
        liburing2 \
        procps \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 blood \
    && useradd --system --uid 10001 --gid blood --no-create-home --home-dir /data --shell /usr/sbin/nologin blood \
    && mkdir -p /data/level3/rocksdb \
    && chown -R blood:blood /data

COPY --chmod=0755 scripts/bloodclient-cli.sh /usr/local/bin/bloodclient

EXPOSE 4790 8090 8095

LABEL org.opencontainers.image.title="Blood Client" \
      org.opencontainers.image.description="Solana P2P verifier, Level 3 NVMe state engine, and Push-Edge relay" \
      org.opencontainers.image.source="https://github.com/blood-client/blood-client" \
      org.opencontainers.image.licenses="MIT"

ENTRYPOINT ["/usr/local/bin/bloodclient"]
CMD ["--help"]

# ------------------------------------------------------------------------------
# Stage 4: Complete production runtime image with compiled Rust binaries
# ------------------------------------------------------------------------------
FROM runtime-base AS runtime

COPY --from=rust-builder /out/blood-state /usr/local/bin/blood-state
COPY --from=rust-builder /out/blood-edge /usr/local/bin/blood-edge

USER blood
WORKDIR /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["/usr/local/bin/bloodclient", "healthcheck"]

CMD ["status"]
