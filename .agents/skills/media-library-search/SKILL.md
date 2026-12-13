---
name: media-library-search
description: >-
  Search for movies or lists of movies in a Plex media library, NAS over SSH, or local storage folders, reporting which titles already exist and which are missing. Use whenever the user gives a list of movies to check against a NAS or media drive, asks whether specific films are already downloaded, or needs reliable matching across translated, romanized, or alternate-year titles using canonical IMDb IDs.
---

# Media Library Search

Search movie libraries accurately without falling into false negatives (translated/romanized titles or alternate years) or false positives (TV episodes or similarly named films).

## Why IMDb-ID-First Matching Matters

Naive `Title (Year)` substring matching fails in two ways on real media libraries:

- **False negatives:** Anime or international films are often stored under romanized or original titles (for example `Papurika (2006) {imdb-tt0851578}` for *Paprika*), or with a slightly different release year.
- **False positives:** Searching bare titles across an entire NAS hits TV episodes (`Stargate SG-1 - S06E20 - Memento`), similarly named movies (`The Gamers` vs. `The Game`, `Moon Crash` vs. `Moon`), or sequels (`Blade Runner 2049` vs. `Blade Runner`).

In Plex-organized libraries that include `{imdb-ttXXXXXXX}` folder tags, matching by **canonical IMDb ID** is immune to language, punctuation, and year differences.

## Step 1: Discover Library Roots and Volumes (Prefer SSH for NAS)

When the library lives on a NAS, inspect shares and mounted filesystems directly over SSH (`ssh -o BatchMode=yes <nas-host>`) instead of traversing SMB from the client:

```bash
ssh -o BatchMode=yes <nas-host> 'df -h && ls -1 /share/'
ssh -o BatchMode=yes <nas-host> 'ls -la /share/Media/Movies/'
```

- Check **all** movie category subfolders (`Regular`, `Animation`, `Documentary`, etc.) as well as staging/download folders (`<staging-dir>`, `<download-dir>`).
- **PowerShell 5.1 SSH pitfall:** Never nest double quotes inside inline `ssh` commands from PowerShell (PowerShell strips inner `"` before passing arguments to `ssh.exe`). Wrap remote commands in single quotes `'...'` or pipe via `bash -s`.

## Step 2: List Movie Folders Cleanly

List movie directories directly at folder depth rather than scanning every file across TV shows:

```bash
ssh -o BatchMode=yes <nas-host> 'find /share/Media/Movies -mindepth 2 -maxdepth 2 -type d | sort'
```

Separating movie folder listing from TV show folders prevents episode titles from polluting movie search results.

## Step 3: Match by Canonical IMDb ID First (`{imdb-ttXXXXXXX}`)

For every requested movie, resolve its canonical IMDb ID (`ttXXXXXXX`) and match against the full movie folder list:

```powershell
# Example matching array of @(label, imdbId) pairs against captured folder lines
foreach ($m in $imdbList) {
  $hits = @($movieFolders | Where-Object { $_ -match $m[1] })
  if ($hits.Count -gt 0) { "FOUND | $($m[0]) => $($hits[0])" }
  else { "MISS  | $($m[0])" }
}
```

## Step 4: Fallback Check for Untagged Folders

Always check whether any folders in the movie library or staging directories lack an `{imdb-tt...}` tag:

```powershell
$untagged = @($movieFolders | Where-Object { $_ -notmatch 'imdb-tt' })
```

For untagged folders and staging/download directories:

- Match using accent-stripped, punctuation-normalized titles across **original, English, and localized (Spanish/etc.)** variants without requiring `(Year)` to match literally.
- Verify any partial or ambiguous hit (e.g., sequel vs. original) against the exact folder or video filename.

## Step 5: Present Actionable Output

Group the final answer into two clear lists:

1. **Already in Library** — include the exact folder path and quality/audio tags (so the user sees resolution, HDR, or audio language).
2. **Missing** — provide a clean numbered `Title (Year)` list with no extra clutter so the user can copy-paste and search immediately.
