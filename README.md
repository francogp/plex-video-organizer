# Plex Video Organizer

A self-hosted, Dockerized NAS media organizer that scans staging video folders, enriches metadata via OMDb/TVDb, inspects audio and subtitle tracks with `ffprobe`, remuxes streams losslessly with `ffmpeg`, and outputs Plex-compliant Movies and TV Shows libraries.

## Features

- **Plex Naming Compliance**: Formats Movies and TV Shows (`Standard`, `Specials` / `Season 00`, `Multi-Episode`, `Date-Based`, `{edition-...}`, `{imdb-...}`, `{tvdb-...}`, `{tmdb-...}`, and split parts `- ptN`), deduplicating repeated trailing years via `formatTitleWithYear`.
- **Subtitle & Audio Track Management**: Inspects internal audio/subtitle streams and sidecar subtitles (`.srt`, `.ass`, `.ssa`, `.sub`, `.idx`, `.vtt`), normalizes encodings to UTF-8, resolves language codes (ISO 639-2), orders and filters audio/subtitle tracks via SQLite-persisted `Subtitle Language Order` and `Audio Language Order` (defaulting audio to `spa, eng, zho, jpn, und` with LatAm Spanish preference), displays the resolved default audio track badge in the `AUDIO` column, offers a bulk `Force Audio Order` action (`POST /api/queue/force-audio-order`) for selected rows, splits queue inspection into dedicated `AUDIO` and `SUBTITLES` columns, blocks queue processing and auto-resume when an included audio track remains `und` until assigned in `Track Inspector`, supports bulk `Edit Tracks` across selected rows or series, displays compact grouped subtitle counts (`48× und`), dynamic `<EXT> → MKV` badges in `SOURCE` for non-MKV containers, a quick `Remove und (N)` action in `Track Inspector`, and `keep-and-add`, `selected-only`, or `replace` merge modes.
- **Deterministic 4-Tier Subtitle-Sync Verification & Repair**: Verifies active Spanish `.spa.srt` alignment against a 4-tier cascade (`embedded_text` with native SRT/ASS/SSA extraction → `embedded_pgs` → `direct_audio_fc` → `external_eng_fallback`) across 5 dialogue-anchored windows (`Start`, `25%`, `50%`, `75%`, `End`), renders a GPU-animated 5-bar sync visualizer in both the queue table (`compact`) and `Subtitles & Sync Inspector` (`detailed`), caches results in SQLite (`subtitle_sync_cache`, `SUBTITLE_SYNC_ALGO_VERSION = 6`), reuses `probe_cache`, `audio_cache`, `subtitle_sync_cache`, overrides, and `hash:` sync flags across folder moves/renames via fast SHA-256 content fingerprinting (`fileFingerprint.ts`), gates `Process Queue` fail-closed on broken/desynced subtitles (while allowing non-blocking `No ref · Unverified`, `reviewWarning` notices, and user-ignored warnings), and supports one-click `Repair` (re-deriving from pristine backups in `CONFIG_DIR/subtitle-backups/` or writing `:ro` shadow copies in `CONFIG_DIR/subtitles/`) plus `Find best` candidate search.
- **Scanner Directives**: Honors `.plexignore` exclusion rules and `.plexmatch` series/episode hints.
- **Lossless Video & Flexible Audio Remuxing**: Uses `ffmpeg` lossless video stream copy (`-c:v copy`) into MKV by default (`Copy (original)` audio), with optional per-track Peak Gain or 2-pass EBU R128 Loudnorm normalization (`-16 LUFS`) and parallel queue processing (`2` concurrent workers).
- **Pre-Flight Conflict Resolution**: Detects existing destination files, sibling-library root collisions (via `{tvdb-...}`, `{imdb-...}`, `{tmdb-...}`, or normalized title), and intra-batch collisions before writing, allowing per-row or batch `overwrite` / `ignore` decisions with side-by-side comparison.
- **Resilient Job Execution & Crash Recovery**: Retries transient per-item failures up to 3 attempts (`[Attempt N/3]`), refunds in-flight attempts on `SIGTERM`/`SIGINT`, and reconciles and auto-resumes interrupted `active_run` jobs on startup; metadata search requires an exact normalized on-disk folder title match before marking `💾` library presence (`findCandidateMountMatch`), groups entities by shared IDs via Union-Find, and prioritizes existing library title + provider over alternate titles (defaulting to IMDb for movies and TVDB for TV when absent from the library).
- **Real-Time Web UI (Organizer, Verifier & Subtitles)**: Vue 3 + Pinia dashboard with three tabs — **Organizer** (live SSE progress with bounded slot-card tasks, monotonic non-shrinking container height, continuous `<progress>` bars including `EXDEV` backup copy progress, FFmpeg Pass 1/2 tracking, queue/stage-aware per-host ETA prediction with `Calibrating...` / `ETA Xh Ym (HH:mm)` local finish clock times, `finalize_io` tracking, and interactive `ETA Plan` simulation modal via `GET /api/eta/simulation`, graceful `Stop After Current` job draining, per-task ephemeral `Skip` during input scans, cancelable `Cancel Subtitles` auto-download control, FFmpeg stall watchdog, clickable `IMDb`/`TVDB`/`TMDB` match links and disk-presence `💾` mount badges with tooltips in both the queue selector and `MetadataSearchModal`, TV series unification by `tvdbId` with persistent candidate history, full-provider manual Spanish subtitle discovery via `SubtitlePickerModal` with `SubtitleProviderDock` per-server result filters and TVDB `imdbId` resolution, real-time `480p` (`fast_bilinear` + optional `Fast Mode` `?fast=1`) H.264 + `AAC` in-browser WebVTT preview with timeline seek, persistent `ErrorToast` notifications and SQLite-backed `Server Logs` with `All` / `Errors` filtering, SQLite-persisted conflict resolutions, virtualized tables with `Run` switch toggle and `+ Edition` inline input, `Movie` / `Series` classification, automatic `Animated Movies` / `Animated Series` reclassification, audio Loudnorm/Peak analysis, and batch editing), **Verifier** (full-library Plex naming compliance audit, SQLite-cached tag recalculation, empty directory deletion, and bottom-up rename fixer), and **Subtitles** (live provider quota and burst-cooldown dashboard with official logos, live countdowns, `Refresh Quotas`, and SQLite-persisted failover priority ordering).
- **Concurrent Scan, Dual TV Metadata & Per-Scan Audio Cancellation**: Runs `Analyzing audio` in parallel with `Fetching metadata` (dual `TVDB + TVmaze` search plus isolated secondary `TVmaze` / `OMDb` enrichment on initial scans while keeping `TVDB` `#1` for new series) → `Fetching Spanish subtitles` with dual `<OverallProgressBar>` indicators and non-destructive per-scan `Cancel Audio Analysis` (`POST /api/scan/cancel-audio`) that lets metadata/subtitles finish cleanly while retrying uncached audio on the next scan.

## Requirements

- **Production (Docker)**: Docker Engine and Docker Compose v2.
- **Local Development**: Node.js `>= 26.0.0`, `ffmpeg`, and `ffprobe` available in `PATH`.
- **Network & Security Scope (LAN Only)**: Designed strictly for trusted local area networks (LAN). The web console and `/api/*` endpoints do not enforce HTTP authentication (`X-Client-Id` is only an optimistic collaborative lock) — never expose `APP_PORT` directly to the public Internet without an authenticating reverse proxy.

## Configuration (`.env`)

Copy `.env.example` to `.env` and adjust the values for your environment:

```bash
cp .env.example .env
```

### Environment Variables

| Variable                        | Default / Requirement            | Description                                                                                                                                                                       |
| :------------------------------ | :------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_PORT`                      | `3000`                           | HTTP port exposed by the backend server and Docker container.                                                                                                                     |
| `DEV_CLIENT_PORT`               | `5173`                           | Vite development server port (used by `npm run dev`).                                                                                                                             |
| `PUID`                          | `1000`                           | Host user ID mapped inside the Docker container (`"${PUID}:${PGID}"`). On Windows (Docker Desktop), set `0` so NTFS bind mounts inherit your Windows user ownership.              |
| `PGID`                          | `1000`                           | Host group ID mapped inside the Docker container (`"${PUID}:${PGID}"`). On Windows (Docker Desktop), set `0` to avoid Administrator prompts when deleting files.                  |
| `CONFIG_DIR`                    | **Required in `.env`**           | Writable host path mounted to `/config` in Docker (`plex-video-organizer.sqlite`).                                                                                                |
| `MEDIA_ROOT`                    | **Required in `.env`**           | Shared host media root mounted once to `/data` in Docker so input, backup, and outputs share one filesystem for atomic `fs.rename()` without `EXDEV` copies.                      |
| `INPUT_SUBDIR`                  | `input`                          | Relative subdirectory under `MEDIA_ROOT` for staging media (`INPUT_DIR=/data/${INPUT_SUBDIR}`).                                                                                   |
| `BACKUP_SUBDIR`                 | `backup`                         | Relative subdirectory under `MEDIA_ROOT` for 7-day retention backups (`BACKUP_DIR=/data/${BACKUP_SUBDIR}`).                                                                       |
| `OUTPUT_MOVIES_SUBDIR`          | `output/movies`                  | Relative subdirectory under `MEDIA_ROOT` for standard movies.                                                                                                                     |
| `OUTPUT_ANIMATED_MOVIES_SUBDIR` | `output/animated-movies`         | Relative subdirectory under `MEDIA_ROOT` for animated movies.                                                                                                                     |
| `OUTPUT_TV_SHOWS_SUBDIR`        | `output/tv-shows`                | Relative subdirectory under `MEDIA_ROOT` for standard TV shows.                                                                                                                   |
| `OUTPUT_ANIMATED_SERIES_SUBDIR` | `output/animated-series`         | Relative subdirectory under `MEDIA_ROOT` for animated series.                                                                                                                     |
| `OMDB_API_KEY`                  | `""`                             | Optional OMDb API key for movie/series lookup.                                                                                                                                    |
| `TVDB_API_KEY`                  | `""`                             | Optional TVDb v4 API key for series and episode lookup (IMDb Suggestions and TVmaze work without keys).                                                                           |
| `OPENSUBTITLES_API_KEY`         | `""`                             | Optional OpenSubtitles REST API key for automated Spanish subtitle search/download.                                                                                               |
| `OPENSUBTITLES_USERNAME`        | `""`                             | Optional OpenSubtitles account username paired with `OPENSUBTITLES_API_KEY` / `OPENSUBTITLES_PASSWORD`.                                                                           |
| `OPENSUBTITLES_PASSWORD`        | `""`                             | Optional OpenSubtitles account password.                                                                                                                                          |
| `SUBDL_API_KEY`                 | `""`                             | Optional SubDL API key for additional subtitle discovery.                                                                                                                         |
| `SERVER_ID`                     | `""`                             | Optional host identifier partitioning SQLite ETA baselines (`eta_samples`) and temp files across NAS and local dev machines (falls back to a deterministic hardware fingerprint). |
| `TZ`                            | `America/Argentina/Buenos_Aires` | Container timezone used for local log timestamps and API quota reset clock formatting (`Dockerfile` and `docker-compose.yml`).                                                    |

### NAS & Host File Permissions (`PUID` / `PGID`)

The container runs as `"${PUID}:${PGID}"`. If these values do not match the owner or group with write access on your mounted host/NAS folders, operations such as moving files or renaming folders in **Verifier** will fail with `EACCES: permission denied`.

| Platform / NAS                 | Recommended `PUID` | Recommended `PGID` | Notes                                                                                                                                                                                                                                                                     |
| :----------------------------- | :----------------- | :----------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Windows (Docker Desktop)**   | `0`                | `0`                | NTFS bind mounts inherit your Windows user ownership; `0:0` avoids `EACCES` and Administrator deletion prompts. (If files live inside WSL2 ext4, match your WSL user via `id -u` / `id -g`, usually `1000:1000`.)                                                         |
| **Linux (Desktop / Server)**   | `1000`             | `1000`             | Run `id -u` and `id -g` as the user that owns your media/staging directories.                                                                                                                                                                                             |
| **QNAP NAS (QTS / QuTS hero)** | `1000` (or `0`)    | `100` (or `0`)     | Run `id <username>` over SSH. Regular QNAP users are typically `1000` (or `500`+ on older QTS) with primary group `100` (`everyone`). `0:0` maps to `admin`. Ensure the shared folder grants Read/Write access (and check Advanced Folder Permissions / ACLs if enabled). |
| **Synology NAS (DSM)**         | `1026`             | `100`              | Run `id <username>` over SSH; `1026` is typically the first created user and `100` is the `users` group.                                                                                                                                                                  |
| **Unraid**                     | `99`               | `100`              | Standard Unraid share permissions (`nobody:users`).                                                                                                                                                                                                                       |
| **TrueNAS SCALE**              | `568`              | `568`              | Default `apps:apps` user/group, or match the UID/GID owning your media dataset.                                                                                                                                                                                           |

### Example NAS `.env` (Single Shared `MEDIA_ROOT` for Atomic Moves)

```dotenv
APP_PORT=3000
DEV_CLIENT_PORT=5173
PUID=1000
PGID=1000

CONFIG_DIR=/mnt/user/appdata/plex-video-organizer
MEDIA_ROOT=/mnt/user/data
INPUT_SUBDIR=staging
BACKUP_SUBDIR=staging-backup
OUTPUT_MOVIES_SUBDIR=media/Movies
OUTPUT_ANIMATED_MOVIES_SUBDIR=media/Animated Movies
OUTPUT_TV_SHOWS_SUBDIR=media/TV Shows
OUTPUT_ANIMATED_SERIES_SUBDIR=media/Animated Series

OMDB_API_KEY=your_omdb_key
TVDB_API_KEY=your_tvdb_key
SERVER_ID=nas-main
```

## Running with Docker Compose

### Option A: Prebuilt Image (Arcane, Container Station, Portainer — No Git Required)

GitHub Actions builds and publishes a single multi-architecture image (`linux/amd64`, `linux/arm64`) **on release tags `v*`** (never on untagged commits to `main`):

- `ghcr.io/francogp/plex-video-organizer:latest` — hardened rootless Node.js 26 runtime (`read_only: true`, `cap_drop: [ALL]`) with static `ffmpeg` + `ffprobe` (`mwader/static-ffmpeg:latest`) bundled directly inside the image.

#### Complete `compose.yaml`

```yaml
name: plex-video-organizer
services:
  plex-video-organizer:
    image: ghcr.io/francogp/plex-video-organizer:latest
    container_name: plex-video-organizer
    user: '${PUID:-1000}:${PGID:-1000}'
    read_only: true
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=256m,mode=1777
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    restart: unless-stopped
    ports:
      - '${APP_PORT:-3000}:${APP_PORT:-3000}'
    environment:
      APP_PORT: '${APP_PORT:-3000}'
      SERVER_ID: '${SERVER_ID:-}'
      OMDB_API_KEY: '${OMDB_API_KEY:-}'
      TVDB_API_KEY: '${TVDB_API_KEY:-}'
      OPENSUBTITLES_API_KEY: '${OPENSUBTITLES_API_KEY:-}'
      OPENSUBTITLES_USERNAME: '${OPENSUBTITLES_USERNAME:-}'
      OPENSUBTITLES_PASSWORD: '${OPENSUBTITLES_PASSWORD:-}'
      SUBDL_API_KEY: '${SUBDL_API_KEY:-}'
      HOST_CONFIG_DIR: '${CONFIG_DIR}'
      HOST_MEDIA_ROOT: '${MEDIA_ROOT}'
      CONFIG_DIR: /config
      INPUT_DIR: '/data/${INPUT_SUBDIR:-input}'
      BACKUP_DIR: '/data/${BACKUP_SUBDIR:-backup}'
      OUTPUT_MOVIES_DIR: '/data/${OUTPUT_MOVIES_SUBDIR:-output/movies}'
      OUTPUT_ANIMATED_MOVIES_DIR: '/data/${OUTPUT_ANIMATED_MOVIES_SUBDIR:-output/animated-movies}'
      OUTPUT_TV_SHOWS_DIR: '/data/${OUTPUT_TV_SHOWS_SUBDIR:-output/tv-shows}'
      OUTPUT_ANIMATED_SERIES_DIR: '/data/${OUTPUT_ANIMATED_SERIES_SUBDIR:-output/animated-series}'
    volumes:
      - '${CONFIG_DIR:?Set CONFIG_DIR in .env to a writable host directory}:/config'
      - '${MEDIA_ROOT:?Set MEDIA_ROOT in .env to your shared media root directory}:/data'
    healthcheck:
      test:
        [
          'CMD',
          'node',
          '-e',
          "fetch('http://127.0.0.1:' + (process.env.APP_PORT || '3000') + '/api/state').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
        ]
      interval: 5s
      timeout: 3s
      retries: 12
      start_period: 5s
```

#### Complete `.env` Example (NAS / Arcane)

```dotenv
APP_PORT=3000
PUID=1000
PGID=100

# Shared host media root (QNAP /share/Multimedia -> /data in Docker)
# Keeps INPUT, BACKUP, and OUTPUT on one mount so fs.rename() is atomic without EXDEV copies.
CONFIG_DIR=/share/Container/plex-video-organizer/config
MEDIA_ROOT=/share/Multimedia
INPUT_SUBDIR=ACOMODAR
BACKUP_SUBDIR=ACOMODAR [backup]
OUTPUT_MOVIES_SUBDIR=Movies/Regular
OUTPUT_ANIMATED_MOVIES_SUBDIR=Movies/Animation
OUTPUT_TV_SHOWS_SUBDIR=TV Shows/Regular
OUTPUT_ANIMATED_SERIES_SUBDIR=TV Shows/Animation

# Optional Metadata API Keys (IMDb Suggestions and TVmaze work without keys)
OMDB_API_KEY=
TVDB_API_KEY=

# Optional Subtitle API Keys (keyless Stremio/Gestdown/YIFY work without keys)
OPENSUBTITLES_API_KEY=
OPENSUBTITLES_USERNAME=
OPENSUBTITLES_PASSWORD=
SUBDL_API_KEY=

SERVER_ID=nas-main
```

#### Deploying & Updating with Arcane

1. Open **Arcane** in your browser and create a new **Project / Stack** (for example `plex-video-organizer`).
2. Paste the **`compose.yaml`** above into the Compose editor.
3. Paste the **`.env`** variables above into the **Environment (`.env`)** section, adjusting `PUID`, `PGID`, and your host folder paths.
4. Click **Deploy / Up**. Open `http://<NAS-LAN-IP>:3000` in your browser.
5. **To update later**: click **Pull** (or **Update / Redeploy**) in Arcane to fetch the latest `ghcr.io/francogp/plex-video-organizer:latest` image and redeploy the container.

> **Private vs. Public GHCR Package**: When the GitHub packages are **Public**, Arcane and Docker pull them without authentication. If you keep the packages **Private**, create a GitHub Personal Access Token with `read:packages` and add `ghcr.io` credentials once under **Arcane -> Settings -> Registries** (or run `docker login ghcr.io` on the host).

### Option B: Build from Source (Local Clone)

```bash
cp .env.example .env
# Edit .env with your host paths and API keys
docker compose up -d --build
```

Open `http://localhost:3000` (or your configured `APP_PORT`) in a browser.

## Production Deployment Scripts (Linux)

For Linux hosts or NAS servers, the repository includes idempotent deployment scripts:

- **First-time install** (installs Docker if missing, enables `docker` service, creates `.env` from `.env.example`, validates Compose config, builds and starts the stack):

  ```bash
  sudo ./deploy-install.sh
  ```

- **Update an existing deployment** (fetches `origin/<branch>`, resets working tree cleanly, preserves `.env` and volumes, rebuilds and restarts containers, verifies `/api/state`):

  ```bash
  ./deploy-update.sh        # defaults to 'main'
  ./deploy-update.sh dev    # optional custom branch
  ```

## QNAP NAS Installation & Permissions Guide (QTS / QuTS hero)

For QNAP NAS devices, the recommended approach is running the stack with **Container Station** (Docker Compose) over SSH so you have full control over volume mounts and `PUID`/`PGID` ownership.

### 1. Prerequisites on QNAP

1. Install **Container Station** from the QNAP **App Center**.
2. Enable **SSH** in **Control Panel -> Network & File Services -> Telnet / SSH**.
3. Connect to the NAS via SSH and verify the real mount path of your shared folders (for example `/share/CACHEDEV1_DATA/...` or `/share/ZFS530_DATA/...` on QuTS hero):

   ```bash
   ls -la /share/
   ```

### 2. Recommended Directory Layout

Keep app configuration on your Container/SSD share and keep staging, backup, and Plex media libraries under your main media share (ideally on the same storage pool/volume):

```text
/share/Container/plex-video-organizer/
├── app/                   # Optional git clone (if building locally)
└── config/                # CONFIG_DIR (plex-video-organizer.sqlite)

/share/Multimedia/          # MEDIA_ROOT (single bind mount -> /data for atomic fs.rename)
├── ACOMODAR/              # INPUT_SUBDIR (incoming downloads to organize)
├── ACOMODAR [backup]/     # BACKUP_SUBDIR (7-day retention backups)
├── Movies/
│   ├── Regular/           # OUTPUT_MOVIES_SUBDIR
│   └── Animation/         # OUTPUT_ANIMATED_MOVIES_SUBDIR
└── TV Shows/
    ├── Regular/           # OUTPUT_TV_SHOWS_SUBDIR
    └── Animation/         # OUTPUT_ANIMATED_SERIES_SUBDIR
```

### 3. Configuring User, `PUID` / `PGID`, and Folder Permissions

1. In QTS/QuTS hero, open **Control Panel -> Privilege -> Users** and create a dedicated user (for example `media-organizer`) or select the existing user that owns your Plex media folders.
2. Open **Control Panel -> Privilege -> Shared Folders -> Edit Shared Folder Permission** and grant **Read/Write (RW)** access to that user on both `Container` and `Media` (and apply to subfolders if **Advanced Folder Permissions** or **Windows ACL** is enabled).
3. Over SSH, inspect the exact numeric UID/GID of that user (on QNAP, regular users are typically `1000`+ with primary group `100` `everyone`):

   ```bash
   id media-organizer
   # Example output: uid=1000(media-organizer) gid=100(everyone) groups=100(everyone)
   ```

4. Ensure the app config and staging directories are owned by that UID/GID so `ffmpeg`, file moves, and **Verifier** bottom-up renames never fail with `EACCES`:

   ```bash
   mkdir -p /share/Container/plex-video-organizer/config \
     /share/Media/Staging /share/Media/Backup \
     /share/Media/Movies \
     "/share/Media/Animated Movies" "/share/Media/TV Shows" "/share/Media/Animated Series"

   chown -R 1000:100 /share/Container/plex-video-organizer/config /share/Media/Staging /share/Media/Backup
   ```

### 4. Example QNAP `.env` and Startup

With the prebuilt GHCR image, you do not need `git` on QNAP: paste the `compose.yaml` and `.env` from **Option A** above into **Arcane** or **Container Station -> Applications -> Create**, or create `/share/Container/plex-video-organizer/compose.yaml` and `/share/Container/plex-video-organizer/.env` via SSH:

```dotenv
APP_PORT=3000
PUID=1000
PGID=100

CONFIG_DIR=/share/Container/plex-video-organizer/config
MEDIA_ROOT=/share/Multimedia
INPUT_SUBDIR=ACOMODAR
BACKUP_SUBDIR=ACOMODAR [backup]
OUTPUT_MOVIES_SUBDIR=Movies/Regular
OUTPUT_ANIMATED_MOVIES_SUBDIR=Movies/Animation
OUTPUT_TV_SHOWS_SUBDIR=TV Shows/Regular
OUTPUT_ANIMATED_SERIES_SUBDIR=TV Shows/Animation

OMDB_API_KEY=your_omdb_key
TVDB_API_KEY=your_tvdb_key
SERVER_ID=nas-main
```

Start (or update) the container without building locally:

```bash
cd /share/Container/plex-video-organizer
docker compose pull
docker compose up -d
```

Then open `http://<QNAP-LAN-IP>:3000` in your browser. (You can also manage or inspect the running `plex-video-organizer` stack from **Container Station -> Containers**.)

## Local Development

```bash
npm install
cp .env.example .env
npm run dev
```

`npm run dev` starts both:

- Backend API server (`dev:server`) on `APP_PORT` (`3000` by default) with `--watch`
- Frontend Vite dev server (`dev:client`) on `DEV_CLIENT_PORT` (`5173` by default), proxying `/api` requests to the backend

## Scripts & Verification

- `npm run dev` — Run backend + frontend concurrently for development.
- `npm run start` — Start the production Node.js server (`src/server/index.ts`).
- `npm run test` — Run the Vitest suite.
- `npm run test:coverage` — Run tests with V8 coverage thresholds.
- `npm run test:e2e` — Run Playwright E2E tab-switch performance and SSE simulation tests.
- `npm run build` — Run full pre-build audit, Vite production build, and post-build checks.
- `npm run fmt` — Format source files.
- `npm run auditor:lint` — Run repository static analysis and governance checks.
