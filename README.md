# AIO Hindi Mux

Self-hosted **4K Dolby Vision / HDR10 + strict Hindi audio** real-time HLS muxing addon for Stremio, Nuvio, and compatible players (Google TV Streamer 4K, Android TV, Apple TV, etc.).

Pair the best available **4K Remux / DV / HDR10** video stream with a verified **Hindi audio** donor on the fly — with automatic frame/audio lip-sync, zero re-encoding of video, and instant repeat playback.

---

## Key Features

### Hindi-Focused Selection & Caching
- **Strict 4K-Only Mode (`MUX_REQUIRE_4K=1`):** Never falls back to 1080p cards when no 4K (`2160p`/`UHD`) video source is available.
- **Skip Native 4K Hindi (`MUX_SKIP_NATIVE_4K=1`):** Automatically skips emitting a duplicate mux card when the winning 4K release already contains native Hindi audio — ideal when used alongside a dedicated Hindi catalog/addon.
- **Persistent Confirmed-Pair Cache (`MUX_PERSIST_PAIRS=1`):** Saves confirmed 4K + Hindi pairs to disk (`data/mux-hls-cache/confirmed-pairs.json`) so reopening a movie or episode serves the stream in `~100 ms` without re-scraping or re-probing debrid. Self-heals automatically if a cached pair fails to open.
- **Hindi Audio Donor Tiering & Pairing Guards:** Prioritizes clean Hindi audio donors (e.g. `RemuxDoc`, `TombDoc`) over low-bitrate re-encodes, and automatically rejects `.m2ts`, Cyrillic / unrelated localized dubs, and unsupported bare Dolby Vision Profile 5 (`dv_profile5_no_hdr`) streams without HDR fallback.
- **Debrid Library Protection:** Preserves torrents that already existed in your debrid library before probing (`addedAt` check) while cleanly removing temporary probe additions, with automatic retry on transient `404`/`5xx` upstream errors.

### Bulletproof A/V Auto-Sync Engine
- **Visual-First Frame + Parallel Dub Sync:** On duration-gap pairs (`> 1s`), immediately runs 2-pass coarse→fine normalized grayscale frame correlation (`-skip_frame noref`, HDR/SDR invariant, `-map 0:v:0`) in parallel with internal dub-track alignment (`hin` vs `eng`/`kor`), with a first-play late-check deadline guard (`lateCheckDeadlineMs`) so even 80+ GB 4K BDRemuxes lock onto frame-accurate lip-sync on the very first click without being starved by slow cross-file audio probes.
- **Small-Gap & Audio-Only Reference-Audio Sync:** On `<= 1s` duration-gap pairs (and as fallback for audio-only donors), matches shared original-language tracks (`eng`/`kor`, prioritizing `Original` over `Dub` track titles) with compact 5s windows to catch subtle intro/outro offsets.
- **HEVC 10-bit B-Pyramid Visual Sync Fix (`-skip_frame noref`):** Uses `-skip_frame noref` instead of `-skip_frame bidir` on coarse visual sync passes so `x265` 10-bit HEVC donors decode cleanly without reference-picture corruption or false `incompatible` rejections.
- **Negative-Offset Audio Continuity Fix:** Properly bounds FFmpeg `-to` with `-copyts` + `-itsoffset` so releases with extra UHD studio intros (negative offsets like `-24s`) never drop audio packets at the end of background or seeked segment windows.
- **PAL / NTSC Audio Tempo Fallback:** Last-resort `atempo` alignment for 25 fps PAL Hindi dubs paired with 23.976 fps 4K video.
- **Configurable Deep Buffer & ARM64 Friendly:** Supports up to `3600s` background HLS buffering (`MUX_HLS_BACKGROUND_SECONDS`), readrate pacing, and runs smoothly 24/7 on low-power ARM64 devices, Raspberry Pi, mini PCs, macOS, or Linux Docker hosts.

---

## Quick Start (Docker Compose)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/preetknight/aio-hindi-mux.git
   cd aio-hindi-mux
   ```

2. **Create your `.env` file from the sample:**
   ```bash
   cp .env.sample .env
   ```
   Set a strong `SECRET_KEY` (64 hex chars: `openssl rand -hex 32`) and review the **AIO Hindi Mux** environment variables at the bottom of `.env`:
   ```env
   # Hindi-focused mux rules
   MUX_REQUIRE_4K=1
   MUX_SKIP_NATIVE_4K=1
   MUX_PERSIST_PAIRS=1
   MUX_SELECTION_REUSE_TTL_MS=7200000

   # HLS buffering & auto-sync tuning
   MUX_HLS_SYNC_WAIT_MS=22000
   MUX_HLS_BACKGROUND_SECONDS=1800
   MUX_HLS_BACKGROUND_READRATE=2.5
   MUX_HLS_IDLE_CLOSE_MS=120000
   MUX_HLS_CACHE_MAX_BYTES=21474836480
   ```

3. **Build and start:**
   ```bash
   docker compose up -d --build
   ```

4. **Configure your addon:**
   Open `http://<your-server-ip>:3000/configure` in your browser, add your scrapers + debrid service (e.g. TorBox), enable **Stream Merge** with target language **Hindi**, and install the generated `manifest.json` URL in Stremio or Nuvio.

---

## Running Locally (Node.js 24+ & pnpm)

Requirements: **Node.js `>= 24`**, **pnpm `>= 11`**, and **`ffmpeg` / `ffprobe`** in your `PATH`.

```bash
pnpm install --frozen-lockfile
pnpm --filter @aiostreams/core build
pnpm --filter @aiostreams/server build
pnpm --filter @aiostreams/frontend build
pnpm run start
```

---

## Environment Variables Reference (Hindi Mux)

| Variable | Recommended | Description |
| :--- | :--- | :--- |
| `MUX_REQUIRE_4K` | `1` | Skip emitting a card if no eligible 4K (`2160p`/`UHD`) video candidate exists. |
| `MUX_SKIP_NATIVE_4K` | `1` | Skip emitting a card when the winning 4K video already includes native Hindi audio. |
| `MUX_PERSIST_PAIRS` | `1` | Persist confirmed 4K + Hindi pairs to disk for instant repeat opening. |
| `MUX_SELECTION_REUSE_TTL_MS` | `7200000` | In-memory selection reuse window in milliseconds (default `2h`). |
| `MUX_HLS_SYNC_WAIT_MS` | `22000` | Max wait on first open for A/V auto-sync confirmation before starting playback. |
| `MUX_HLS_BACKGROUND_SECONDS` | `1800` | Background HLS prefetch horizon in seconds (up to `3600`). |
| `MUX_HLS_BACKGROUND_READRATE` | `2.5` | Background FFmpeg readrate multiplier for steady, low-CPU buffering. |
| `MUX_HLS_CACHE_MAX_BYTES` | `21474836480` | Max disk cache for HLS segments (e.g. `20 GiB`). |
| `MUX_HLS_IDLE_CLOSE_MS` | `120000` | Close idle HLS session after inactivity (ms). |

---

## License & Attribution

Licensed under **AGPL-3.0-only** — see [LICENSE](./LICENSE).

Built on top of the open-source work by [CRaulD/AIOStreams-AIOMux](https://github.com/CRaulD/AIOStreams-AIOMux) and upstream [Viren070/AIOStreams](https://github.com/Viren070/AIOStreams), with custom Hindi muxing, persistent pair caching, debrid library safety, and A/V auto-sync improvements.
