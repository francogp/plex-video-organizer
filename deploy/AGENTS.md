# Purpose

Docker production deployment helpers.

## Ownership

Project Maintainers and DevOps Agents.

## Local Contracts

- Scripts must remain idempotent, use `set -euo pipefail`, and never embed hardcoded secrets or external project names.
- Multi-stage `Dockerfile` `builder` must run on `$BUILDPLATFORM`, install `git` and `npm@latest` (`>= 12.2.2`), run `npm ci` with `npm_config_allow_git=all` (while `.dockerignore` excludes `**/.npmrc` from the build context), copy `public/` so `favicon.svg` ships inside `/app/dist`, and rewrite `ssh://git@github.com/` to `https://github.com/` so `npm ci` can resolve public Git devDependencies like `@francogp/auditor` in CI without SSH keys.
- Multi-stage `Dockerfile` bundles static `ffmpeg` + `ffprobe` from `mwader/static-ffmpeg@sha256:904fc99df4663cbf4be7c4a3fdc15eb724e39a77ea83ff39773687fc829c6482` (`latest` digest, with `ARG FFMPEG_IMAGE` resolved dynamically in CI releases) and the `/usr/local/bin/node` binary from `node:26.13.1-alpine3.24` into a minimal `alpine:3.24` `runtime` stage (`USER 1000:1000`, `HOME=/tmp`, `read_only: true` compatible, copying `package.json`, `dist/`, `src/domain/`, `src/server/`, and the required backend runtime packages from `node_modules`).
- **Docker Runtime Dependency Synchronization**: Whenever adding, updating, or modifying npm dependencies imported by `src/server/**` or `src/domain/**`, update the `COPY --from=builder /app/node_modules/<pkg>` directives in the `Dockerfile` `runtime` stage to include every direct and transitive package (verified automatically by `tests/server/dockerfileRuntimeDeps.test.ts`).
- When `Dockerfile` copies `/usr/local/bin/node` from `node:26.13.1-alpine3.24` into a bare `alpine:3.24` `runtime` stage, `apk add` MUST include `libatomic`, `libstdc++`, and `libgcc` (required by `ldd /usr/local/bin/node` and enforced by `tests/server/dockerfileRuntimeDeps.test.ts`).
- `docker-compose.yml` requires explicit `.env` mount roots (`CONFIG_DIR` and shared `MEDIA_ROOT` via `:?` fail-fast interpolation, mapping `INPUT_DIR`, `BACKUP_DIR`, and `OUTPUT_*_DIR` to `/data/${*_SUBDIR:-...}` for atomic same-device `fs.rename()`) so containers never silently bind unconfigured host paths under root ownership.

## Work Guidance

- Keep shared Docker and environment bootstrap logic in `deploy-common.sh` for use by root `deploy-install.sh` and `deploy-update.sh`.

## Verification

- Validate shell scripts and DOX integrity with `npm run auditor:lint`.

## Child DOX Index

- [deploy-common.sh](deploy-common.sh): Shared Docker, `.env`, and Compose lifecycle helpers.
