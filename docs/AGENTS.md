# Purpose

Project documentation, design blueprints, and official Plex media preparation references.

## Ownership

Project Maintainers.

## Local Contracts

- All authored project documentation must be written in English (`'en'`).
- Official Plex reference articles under [plex/](plex/) are preserved verbatim as source-of-truth specifications.

## Key Files

- [designs/plex-video-organizer.md](designs/plex-video-organizer.md): Approved architecture and implementation blueprint.
- [designs/eta-predictor.md](designs/eta-predictor.md): Approved unified stage-aware `EtaPredictor` design document.
- [designs/mkv-remux-hardening.md](designs/mkv-remux-hardening.md): Approved MKV remux hardening specification for AVI, MP4, and front-loaded Matroska Cues.
- [designs/subtitle-sync-verification.md](designs/subtitle-sync-verification.md): Proposed deterministic subtitle-sync verification, auto-repair, and Bloomberg-style UI design.
- [opensubtitles-api.md](opensubtitles-api.md): OpenSubtitles REST API v1 authentication, headers, quotas, and `.env` configuration guide.

## Work Guidance

- Keep [designs/plex-video-organizer.md](designs/plex-video-organizer.md) aligned with implemented Plex naming and subtitle rules.

## Verification

- Run `npm run auditor:lint` after editing documentation.
