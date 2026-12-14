# Resonance — prototype v2.2

A **Tinder-style art-matching** prototype. Visual artists upload cover art, music
artists upload tracks. Everyone swipes through each other's media — right to like,
left to pass. **A match happens when two artists mutually like each other's art.**

> **v2.2** adds an **Artist Similarity graph** page and a larger seeded roster:
> 1. **New "Graph" page** — a D3 force-directed graph where every node is an
>    artist and every edge encodes genre similarity. Two artists are linked when
>    they share at least one genre tag; edge thickness = number of shared genres.
>    Nodes are coloured by primary genre, sized by degree, draggable, and tap to
>    open the artist's profile. Powered by a new `GET /api/graph` endpoint and the
>    bundled `public/vendor/d3.js` (lazy-loaded only when the page opens).
> 2. **17 seeded artists with genre tags** (up from 5) — a `genres` column on
>    `artists` drives the graph. The roster forms meaningful clusters: a synthwave
>    trio, a lo-fi quartet, an ambient/ink quintet, an ink/minimal trio, plus
>    niche voices. Each artist also has 1–3 seeded media (35 total, up from 9) so
>    profiles and the swipe deck aren't empty. Genres are editable from My Profile.

> **v2.1** fixes two bugs from v2 and rebuilds the UI/UX to a 7-page spec:
> 1. **Matching swap bug fixed** — when you liked someone's media and matched, the
>    download used to give you your own media back. Now `media_a` always belongs to
>    `artist_a` and `media_b` always belongs to `artist_b`, so "their art" (the one
>    you liked) is what downloads.
> 2. **Heavy-upload crash fixed** — long audio tracks used to freeze the tab because
>    the synchronous lamejs loop blocked the main thread (browser offered to kill it).
>    The encode loop now yields to the event loop every 128 blocks, intermediate PCM
>    buffers are released promptly, the 48 kHz resample step is skipped when the
>    source is already 48 kHz stereo, and absurd inputs are rejected with a clear
>    message instead of an OOM. Upload retries are 4 attempts with exponential
>    backoff, and a Cancel button is shown during work.
> 3. **UI/UX rebuilt** per a 7-page spec: Home, Explore (swipe deck with Images /
>    Music / Both filter), Upload (with category + live preview), Matches, My Profile
>    (editable), Other Artist's Profile (read-only), Music Playback Overlay (generic
>    note symbol, no cover), and Visual Art Overlay (full image + description +
>    category). A bottom nav bar connects them. All new pages are visual + navigation
>    only — no new backend logic beyond small profile-field endpoints.

**v2 changes the compression architecture.** In v1, the browser uploaded the full
original file and the server compressed it with Sharp + FFmpeg. In v2, **compression
happens in the browser** before upload:

- **Images** → AVIF (primary) + WebP + JPEG, via the `@jsquash` WASM encoders
  (loaded lazily from a CDN, then cached by the browser).
- **Audio** → MP3 at 128 kbps, via `lamejs` (bundled in `public/vendor/lame.min.js`,
  no CDN).

Only the small compressed rendition crosses the network. The big original never
leaves the device. This is what makes the app usable on a **low or inconsistent
network**: a 5 MB phone photo becomes a ~150 KB AVIF before any bytes hit the wire;
a 14 MB MP3 becomes a ~4 MB MP3. Upload retries automatically on failure.

> **Why MP3 and not Opus/AAC?** Browsers can't encode AAC or OGG/Opus directly
> (only decode them). `lamejs` is a pure-JS MP3 encoder that runs faster than
> real-time and produces a file every browser can play — so a single rendition
> replaces the v1 Opus+AAC pair, and there's no Safari fallback to manage.

---

## What's in this prototype (and what's not)

| Included (as requested) | Deliberately out of scope |
|---|---|
| Main menu → Explore Images / Explore Songs / Add Media / Matches | User login & account management |
| Swipe-right = like, swipe-left = dislike (mouse, touch, buttons) | CLIP / semantic matching |
| Add-media form: file + title + description + tags | Adaptive HLS ladders, CMAF packaging |
| **Client-side** compression on upload (jsquash AVIF/WebP/JPEG; lamejs MP3) | Server-side transcoding (Sharp/FFmpeg) |
| Upload with progress + automatic retry (low-network resilience) | Queue workers, Redis/BullMQ |
| Match on mutual like (auto-match for testing) | Object storage / CDN (files are local) |
| Match modal + Matches page with **Download** button | PWA / Service Worker / offline cache |
| SQLite database, pre-seeded with sample artists + media | Multi-repo monorepo |

---

## Requirements

- **Node.js 18+** (developed on Node 24)
- **A modern browser**: Chrome, Edge, Firefox, or Safari 16.4+ (needs
  `createImageBitmap`, `AudioContext`, and `MediaRecorder` is NOT required — we use
  `lamejs` for audio, not real-time `MediaRecorder`).
- **No FFmpeg, no Sharp, no native image libraries on your machine.** The server is
  pure JavaScript (`express` + `multer` + `better-sqlite3`). Sample media are
  pre-compressed and bundled in `samples/`.

Check quickly:

```bash
node --version
```

That's the only requirement check.

---

## How to run

From the `resonance-app-v2/` directory:

```bash
# 1. install dependencies (one time)
npm install

# 2. initialise the database (one time)
npm run init-db

# 3. (recommended) seed sample media so the decks aren't empty on first run.
#    Copies the bundled AVIF/WebP/JPEG/MP3 samples into data/files/ — no
#    compression happens here, the files are already encoded.
npm run seed

# 4. start the server
npm start
```

Then open **http://localhost:3000** in your browser.

First time you upload an image, the page fetches the `@jsquash` WASM encoders from
`cdn.jsdelivr.net` (~hundreds of KB, then browser-cached). Audio uploads need no
network beyond the upload itself — `lame.min.js` is bundled.

---

## Architecture

```
┌─────────────────────────────┐         ┌─────────────────────────────┐
│  Browser (public/index.html │         │  Server (src/server.js)     │
│  + public/js/compressor.js) │         │                             │
│                             │         │                             │
│  pick file                  │         │                             │
│       │                     │         │                             │
│       ▼                     │         │                             │
│  compress in-browser        │         │                             │
│  (jsquash WASM / lamejs)    │         │                             │
│       │                     │         │                             │
│       ▼                     │         │                             │
│  small rendition only ──────┼──HTTP──▶│  multer writes renditions   │
│  (with progress + retry)    │         │  to data/files/             │
│                             │         │       │                     │
│                             │         │       ▼                     │
│                             │         │  SQLite row (src/db.js)     │
│                             │         │                             │
│  <img>/<audio> fetches ◀────┼──HTTP───│  /api/file/:key (streaming, │
│  rendition by key           │         │  byte-range, 24h cache)     │
└─────────────────────────────┘         └─────────────────────────────┘
```

### Why this is better for low / inconsistent networks

1. **The big original never leaves the device.** A 5 MB phone photo is reduced to
   ~150 KB AVIF *before* any upload starts. On a 1 Mbps connection that's the
   difference between a ~40 s upload and a ~1.2 s upload.
2. **Automatic retry.** The upload step retries up to 3 times with a 2 s back-off.
   Because only the small rendition is uploaded, a retry is cheap.
3. **Byte-range serving + 24 h cache.** `GET /api/file/:key` advertises
   `Accept-Ranges: bytes` (so audio seeking works without re-downloading) and
   `Cache-Control: public, max-age=86400` (so a swiped card isn't re-fetched if
   you see it again).
4. **One card at a time.** The deck endpoint returns `LIMIT 1`, so the browser
   never prefetches media you might not swipe on.
5. **`preload="metadata"` on audio.** Audio `<audio>` tags fetch only headers
   until you press play.

### Known limitations on truly terrible networks

- **First image upload needs the CDN.** The `@jsquash` WASM modules load from
  `cdn.jsdelivr.net` on first use. After that the browser caches them. On a
  completely offline first run, image compression won't work until you're online
  once. (Audio always works — `lame.min.js` is bundled.) A Service Worker that
  pre-caches the WASM would fix this; it's out of scope for the prototype.
- **Single audio rendition.** One MP3 per track — no adaptive bitrate ladder. If
  128 kbps exceeds available bandwidth, the player buffers.
- **`better-sqlite3` is a native module.** `npm install` compiles it (prebuilt
  binaries exist for Windows/macOS; Linux may need `build-essential` + `python3`).
  If you want *zero* native dependencies, swap `better-sqlite3` for `sql.js`
  (pure WASM SQLite) — the rest of the code is unaffected.

---

## Compression details

### Images (`public/js/compressor.js` → `compressImage`)

| Rendition | Codec | Settings | Role |
|---|---|---|---|
| AVIF | AV1 in HEIF (via `@jsquash/avif` WASM) | quality 55, effort 2, 4:2:0 chroma | Primary — smallest, modern browsers |
| WebP | VP8 (via `@jsquash/webp` WASM) | quality 78 | Fallback — older browsers |
| JPEG | baseline (via `@jsquash/jpeg` WASM) | quality 82, progressive | Last-resort + social preview |

All three are resized to **1024 px wide** (aspect preserved, never enlarged) via a
`<canvas>` before encoding. The `<img>` tag in the deck points at AVIF with an
`onerror` chain that falls back to WebP then JPEG.

### Audio (`public/js/compressor.js` → `compressAudio`)

| Rendition | Codec | Settings | Role |
|---|---|---|---|
| MP3 | lamejs (pure JS) | 128 kbps CBR, 48 kHz stereo | Universal — every browser plays it |

Pipeline: `File.arrayBuffer()` → `AudioContext.decodeAudioData` →
`OfflineAudioContext` resample to 48 kHz stereo → `lamejs.Mp3Encoder` in 1152-sample
blocks → `Blob`. Progress is reported per block.

The v1 Opus+AAC pair is dropped: browsers can't encode either, and MP3 at 128 kbps
is universally playable so no Safari fallback is needed.

### File serving (`src/server.js` → `GET /api/file/:key`)

Sets `Content-Type` from extension, `Accept-Ranges: bytes` (seek support),
`Cache-Control: public, max-age=86400` (24 h browser cache), and streams the file.

---

## API surface

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/artists` | List artists (with profile fields: avatar_color, artist_type, location, website, instagram) |
| GET | `/api/artists/:id` | Single artist profile |
| GET | `/api/artists/:id/media` | An artist's uploaded media (for profile pages) |
| POST | `/api/artists` | Create/fetch artist by name |
| PATCH | `/api/artists/:id` | Update profile fields (visual only, no auth) |
| POST | `/api/media` | Upload already-compressed renditions (multipart: `meta` + `avif`/`webp`/`jpeg` or `audio`); `meta.category` is new in v2.1 |
| GET | `/api/media/:id` | Single media with owner profile (for overlays) |
| GET | `/api/deck/:type/:artistId` | Next swipeable media; `type` is `image` \| `audio` \| `both`; owner artist joined |
| GET | `/api/deck/:type/:artistId/count` | Count remaining in deck |
| POST | `/api/swipe` | Record swipe; auto-matches on `like` |
| GET | `/api/matches/:artistId` | List matches (with full artist profiles + media category) |
| GET | `/api/graph` | Artist similarity graph: nodes=artists, links=shared-genre edges, legend, meta (v2.2) |
| GET | `/api/file/:key` | Stream a rendition (byte-range, 24h cache) |
| GET | `/api/media/:id/download` | Download the stored rendition |

---

## Project layout

```
resonance-app-v2/
├── package.json              # express, multer, better-sqlite3 (no sharp, no ffmpeg)
├── README.md
├── src/
│   ├── server.js             # API + static file serving. NO transcoding.
│   ├── db.js                 # SQLite schema (single audio_key + audio_mime)
│   └── seed.js               # copies bundled samples into data/files/
├── public/
│   ├── index.html            # the whole UI (menu, swipe, upload, matches)
│   ├── js/
│   │   └── compressor.js     # client-side AVIF/WebP/JPEG + MP3 encoder
│   └── vendor/
│       ├── lame.min.js       # bundled MP3 encoder (no CDN)
│       └── d3.js             # bundled D3 (v7) for the Similarity Graph page (v2.2)
├── samples/                  # pre-compressed seed media (committed)
│   ├── manifest.json
│   ├── images/               # *.avif, *.webp, *.jpg
│   └── audio/                # *.mp3
└── data/                     # created at runtime
    ├── resonance.db
    └── files/                # uploaded + seeded renditions
```

---

## What changed from v1

| | v1 | v2 |
|---|---|---|
| Image compression | Sharp (server, native) | jsquash WASM (browser) |
| Audio compression | FFmpeg → Opus + AAC (server, native) | lamejs → MP3 (browser, pure JS) |
| Audio renditions | 2 (Opus primary + AAC fallback) | 1 (MP3, universal) |
| What crosses the wire on upload | Full original (5–14 MB) | Small rendition (~150 KB – 4 MB) |
| System dependencies | FFmpeg + Sharp | None (only Node) |
| Upload retry | No | Yes (3 attempts, 2 s back-off) |
| Seed script | Generates + compresses samples at seed time | Copies pre-compressed bundled samples |

---

## Troubleshooting

- **"MP3 encoder (lame.min.js) failed to load"** — the bundled encoder didn't load.
  Check the Network tab for `/vendor/lame.min.js` (should be a 200, ~156 KB). If it
  404s, the file is missing from `public/vendor/`.
- **Image upload stuck on "Loading image encoders (WASM)…"** — first load fetches
  `@jsquash/*` from `cdn.jsdelivr.net`. If you're offline or the CDN is blocked,
  image compression can't start. Audio still works.
- **`npm install` fails on `better-sqlite3`** — on Linux install
  `build-essential` and `python3`; on Windows use the prebuilt binary (automatic).
- **Audio upload is slow for long tracks** — `lamejs` encodes faster than
  real-time but a 10-minute track still takes a few seconds. Progress is shown.
#   r e s o n a n c e - m a t c h i n g - a p p  
 