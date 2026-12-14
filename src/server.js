// src/server.js — Express server for the Resonance prototype (v2).
//
// v2 architecture: COMPRESSION HAPPENS IN THE BROWSER. The frontend (public/js/
// compressor.js) encodes images to AVIF+WebP+JPEG via jsquash (WASM) and audio to
// MP3 via lamejs, then uploads the small renditions in a single multipart request.
// The server does NO transcoding — it just writes the bytes to disk and records the
// row. This is what makes the app usable on a low/inconsistent network: the big
// original never crosses the wire.
//
// Workflow implemented here (per the user's corrected spec):
//   1. Main menu -> choose Explore Images / Explore Songs / Add Media / Matches
//   2. Explore = Tinder-style swipe deck: like (swipe right) or dislike (swipe left)
//   3. Add Media = upload form. Browser compresses -> server stores.
//   4. Match = when two artists mutually like each other's art. For testing, every
//      LIKE also immediately auto-creates a reciprocal like + match so the flow is
//      demonstrable with a single user.
//   5. Download = the matched media appears with a download button (serves the stored
//      rendition; since the original is also a rendition, this is the same file).

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { getDb, initDb, seedIfEmpty } = require('./db');

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';

initDb();
seedIfEmpty();
const db = getDb();

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ---- static frontend ----
app.use(express.static(path.join(__dirname, '..', 'public')));

const FILES_DIR = path.join(__dirname, '..', 'data', 'files');
function ensureFilesDir() {
  if (!fs.existsSync(FILES_DIR)) fs.mkdirSync(FILES_DIR, { recursive: true });
}

// ---- uploads (multer, in-memory) ----
// The browser sends up to 4 fields: avif, webp, jpeg (for an image) or audio (for a
// track), plus a small "original" blob (a copy of the primary rendition we expose via
// the Download button). All are already compressed client-side.
// Per-file cap is generous (100 MB) because a long MP3 rendition (e.g. a 60-min track
// at 128 kbps ≈ 57 MB) is legitimate; the client-side compressor enforces its own
// source-size cap upstream.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100 MB per file
});

// =========================================================================
// API: artists
// =========================================================================

// List all artists (for a "switch artist" picker + browse in the UI).
app.get('/api/artists', (req, res) => {
  const rows = db.prepare(`
    SELECT id, name, bio, avatar_color, artist_type, location, website, instagram, genres
    FROM artists ORDER BY id
  `).all();
  res.json(rows.map(artistRowToApi));
});

// A single artist's profile (used by the user-profile and other-artist-profile pages).
app.get('/api/artists/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const row = db.prepare(`
    SELECT id, name, bio, avatar_color, artist_type, location, website, instagram, genres
    FROM artists WHERE id = ?
  `).get(id);
  if (!row) return res.status(404).json({ error: 'artist not found' });
  res.json(artistRowToApi(row));
});

// An artist's uploaded media (for the profile pages' media list).
app.get('/api/artists/:id/media', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const rows = db.prepare(`
    SELECT * FROM media WHERE artist_id = ? AND status = 'ready'
    ORDER BY created_at DESC
  `).all(id);
  res.json(rows.map(mediaRowToApi));
});

// Create or fetch an artist by name (used by the "who are you?" prompt on first load).
app.post('/api/artists', (req, res) => {
  const name = (req.body?.name || '').toString().trim();
  if (!name) return res.status(400).json({ error: 'name required' });
  let row = db.prepare('SELECT id, name, bio, avatar_color, artist_type, location, website, instagram, genres FROM artists WHERE name = ?').get(name);
  if (!row) {
    const palette = ['#5fb09a','#ff2e88','#3a6ea5','#e0b878','#6fae8e','#c97b3f','#9b6ee0'];
    const info = db.prepare('INSERT INTO artists (name, bio, avatar_color, artist_type) VALUES (?, ?, ?, ?)')
      .run(name, '', palette[Math.floor(Math.random()*palette.length)], 'both');
    row = db.prepare('SELECT id, name, bio, avatar_color, artist_type, location, website, instagram, genres FROM artists WHERE id = ?').get(info.lastInsertRowid);
  }
  res.json(artistRowToApi(row));
});

// Update the current artist's profile (visual only — no auth). Used by the profile
// "Edit" button. Only allows the visual/profile fields, not id or created_at.
app.patch('/api/artists/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const allowed = ['name', 'bio', 'avatar_color', 'artist_type', 'location', 'website', 'instagram', 'genres'];
  const sets = [];
  const vals = [];
  for (const k of allowed) {
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, k)) {
      sets.push(`${k} = ?`);
      vals.push(req.body[k]);
    }
  }
  if (!sets.length) return res.status(400).json({ error: 'no updatable fields' });
  vals.push(id);
  const info = db.prepare(`UPDATE artists SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  if (info.changes === 0) return res.status(404).json({ error: 'artist not found' });
  const row = db.prepare('SELECT id, name, bio, avatar_color, artist_type, location, website, instagram, genres FROM artists WHERE id = ?').get(id);
  res.json(artistRowToApi(row));
});

// =========================================================================
// API: upload (server stores already-compressed renditions)
// =========================================================================

function safeKey(originalName, suffix, ext) {
  const base = path.parse(originalName).name.replace(/[^a-z0-9_-]+/gi, '_').slice(0, 40);
  const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  return `${base}_${suffix}_${stamp}.${ext}`;
}

function writeRendition(file, suffix, ext) {
  if (!file) return null;
  const key = safeKey(file.originalname || `upload_${Date.now()}`, suffix, ext);
  fs.writeFileSync(path.join(FILES_DIR, key), file.buffer);
  return key;
}

app.post('/api/media', upload.fields([
  { name: 'avif', maxCount: 1 },
  { name: 'webp', maxCount: 1 },
  { name: 'jpeg', maxCount: 1 },
  { name: 'audio', maxCount: 1 },
  { name: 'original', maxCount: 1 },
  { name: 'meta', maxCount: 1 },
]), (req, res) => {
  try {
    ensureFilesDir();

    // Metadata may come as a JSON blob in the `meta` file field (browser FormData
    // with a Blob), as a plain text field (some clients send it without a filename),
    // or as separate body fields. Handle all three.
    let meta = {};
    if (req.files?.meta?.[0]) {
      try { meta = JSON.parse(req.files.meta[0].buffer.toString('utf8')); } catch (_) {}
    } else if (typeof req.body.meta === 'string' && req.body.meta.trim()) {
      try { meta = JSON.parse(req.body.meta); } catch (_) {}
    }
    const artistId = parseInt(meta.artist_id || req.body.artist_id, 10);
    const title = (meta.title || req.body.title || '').toString().trim();
    const description = (meta.description || req.body.description || '').toString().trim();
    const tags = (meta.tags || req.body.tags || '').toString().trim();
    const category = (meta.category || req.body.category || '').toString().trim(); // v2.1: genre/medium
    const type = (meta.type || req.body.type || '').toString(); // 'image' | 'audio'

    if (!artistId) return res.status(400).json({ error: 'artist_id required' });
    if (!title) return res.status(400).json({ error: 'title required' });
    if (!['image', 'audio'].includes(type)) return res.status(400).json({ error: 'type must be image|audio' });

    const artist = db.prepare('SELECT id FROM artists WHERE id = ?').get(artistId);
    if (!artist) return res.status(400).json({ error: 'unknown artist' });

    // Validate that the right rendition fields are present for the declared type.
    if (type === 'image') {
      if (!req.files?.jpeg?.[0]) return res.status(400).json({ error: 'missing jpeg rendition' });
    } else {
      if (!req.files?.audio?.[0]) return res.status(400).json({ error: 'missing audio rendition' });
    }

    // Write renditions to disk.
    let avifKey = null, webpKey = null, jpegKey = null, audioKey = null, audioMime = null;
    let originalKey = null, origMime = 'application/octet-stream';
    let width = null, height = null, durationSec = null;

    if (type === 'image') {
      avifKey = writeRendition(req.files.avif?.[0], 'avif', 'avif');
      webpKey = writeRendition(req.files.webp?.[0], 'webp', 'webp');
      jpegKey = writeRendition(req.files.jpeg?.[0], 'jpeg', 'jpg');
      // The "original" the download button serves is the JPEG rendition (universal).
      // If the browser also sent a separate `original` blob, prefer that.
      if (req.files?.original?.[0]) {
        originalKey = writeRendition(req.files.original[0], 'orig', path.extname(req.files.original[0].originalname).replace(/^\./, '') || 'jpg');
        origMime = req.files.original[0].mimetype || 'image/jpeg';
      } else {
        originalKey = jpegKey;
        origMime = 'image/jpeg';
      }
      width = meta.width ? parseInt(meta.width, 10) : null;
      height = meta.height ? parseInt(meta.height, 10) : null;
    } else {
      audioKey = writeRendition(req.files.audio?.[0], 'mp3', 'mp3');
      audioMime = req.files.audio?.[0]?.mimetype || 'audio/mpeg';
      // The download button serves the MP3 itself.
      originalKey = audioKey;
      origMime = audioMime;
      durationSec = meta.duration_sec ? parseFloat(meta.duration_sec) : null;
    }

    const info = db.prepare(`
      INSERT INTO media
        (artist_id, type, title, description, tags, category,
         original_key, avif_key, webp_key, jpeg_key, audio_key, audio_mime,
         duration_sec, width, height, mime_type, status)
      VALUES
        (@artist_id, @type, @title, @description, @tags, @category,
         @original_key, @avif_key, @webp_key, @jpeg_key, @audio_key, @audio_mime,
         @duration_sec, @width, @height, @mime_type, @status)
    `).run({
      artist_id: artistId,
      type,
      title,
      description,
      tags,
      category,
      original_key: originalKey,
      avif_key: avifKey,
      webp_key: webpKey,
      jpeg_key: jpegKey,
      audio_key: audioKey,
      audio_mime: audioMime,
      duration_sec: durationSec,
      width,
      height,
      mime_type: origMime,
      status: 'ready',
    });

    const media = db.prepare('SELECT * FROM media WHERE id = ?').get(info.lastInsertRowid);
    res.status(201).json(mediaRowToApi(media));
  } catch (err) {
    console.error('upload failed:', err);
    res.status(500).json({ error: 'upload failed', detail: err.message });
  }
});

// =========================================================================
// API: list / deck (the swipeable media for the current artist)
// =========================================================================

// Next media to show in the deck: not owned by the swiper, not already swiped.
// `type` is 'image' | 'audio' | 'both' (v2.1 deck filter). The owner artist is joined
// so the swipe card can show name / avatar / type badge / bio per the spec.
app.get('/api/deck/:type/:artistId', (req, res) => {
  const type = req.params.type; // 'image' | 'audio' | 'both'
  const artistId = parseInt(req.params.artistId, 10);
  if (!['image', 'audio', 'both'].includes(type)) return res.status(400).json({ error: 'bad type' });

  const typeClause = type === 'both' ? "AND m.type IN ('image','audio')" : 'AND m.type = ?';
  const params = type === 'both' ? [artistId, artistId] : [type, artistId, artistId];

  const row = db.prepare(`
    SELECT m.*, a.name AS owner_name, a.bio AS owner_bio, a.avatar_color AS owner_avatar_color,
           a.artist_type AS owner_artist_type, a.location AS owner_location
    FROM media m
    JOIN artists a ON a.id = m.artist_id
    WHERE m.status = 'ready'
      ${typeClause}
      AND m.artist_id <> ?
      AND m.id NOT IN (SELECT media_id FROM swipes WHERE swiper_id = ?)
    ORDER BY m.created_at DESC
    LIMIT 1
  `).get(...params);

  if (!row) return res.json(null);
  const owner = {
    id: row.artist_id,
    name: row.owner_name,
    bio: row.owner_bio,
    avatar_color: row.owner_avatar_color || '#5fb09a',
    artist_type: row.owner_artist_type || 'both',
    location: row.owner_location || '',
  };
  res.json(mediaRowToApi(row, owner));
});

// Count of media remaining in the deck for a type.
app.get('/api/deck/:type/:artistId/count', (req, res) => {
  const type = req.params.type; // 'image' | 'audio' | 'both'
  const artistId = parseInt(req.params.artistId, 10);
  const typeClause = type === 'both' ? "AND m.type IN ('image','audio')" : 'AND m.type = ?';
  const params = type === 'both' ? [artistId, artistId] : [type, artistId, artistId];
  const row = db.prepare(`
    SELECT COUNT(*) AS c FROM media m
    WHERE m.status = 'ready'
      ${typeClause}
      AND m.artist_id <> ?
      AND m.id NOT IN (SELECT media_id FROM swipes WHERE swiper_id = ?)
  `).get(...params);
  res.json({ count: row.c });
});

// =========================================================================
// API: swipe (like / dislike) + matching
// =========================================================================

app.post('/api/swipe', (req, res) => {
  const swiperId = parseInt(req.body.swiper_id, 10);
  const mediaId = parseInt(req.body.media_id, 10);
  const direction = req.body.direction; // 'like' | 'dislike'

  if (!swiperId || !mediaId) return res.status(400).json({ error: 'swiper_id and media_id required' });
  if (!['like', 'dislike'].includes(direction)) return res.status(400).json({ error: 'direction must be like|dislike' });

  const media = db.prepare('SELECT * FROM media WHERE id = ?').get(mediaId);
  if (!media) return res.status(404).json({ error: 'media not found' });
  if (media.artist_id === swiperId) return res.status(400).json({ error: 'cannot swipe on your own media' });

  const ownerId = media.artist_id;

  const existing = db.prepare('SELECT id, direction FROM swipes WHERE swiper_id = ? AND media_id = ?').get(swiperId, mediaId);

  const tx = db.transaction(() => {
    if (existing) {
      db.prepare('UPDATE swipes SET direction = ? WHERE id = ?').run(direction, existing.id);
    } else {
      db.prepare('INSERT INTO swipes (swiper_id, media_id, owner_id, direction) VALUES (?, ?, ?, ?)')
        .run(swiperId, mediaId, ownerId, direction);
    }

    let match = null;
    if (direction === 'like') {
      match = tryMatch(db, swiperId, mediaId, ownerId);
    }
    return { match };
  });

  const { match } = tx();
  res.json({ ok: true, direction, match: match ? matchRowToApi(match) : null });
});

// The core Tinder logic: A likes B's media.
// A real match needs B to also have liked one of A's media.
// PROTOTYPE CONVENIENCE: a like ALWAYS triggers a match for testing. If B has not
// yet liked any of A's media, we auto-create a reciprocal like on one of A's media
// (preferring the same type). If A has NO media at all yet, we still create a match
// that pairs the liked media on both sides, so the user sees the match flow without
// having to upload first.
//
// INVARIANT (the bug this fixes): in a stored match row, media_a_id MUST belong to
// artist_a_id and media_b_id MUST belong to artist_b_id. The match is deduped on the
// UNORDERED pair of (artist, their-media) tuples, so the same two artists matching on
// the same two pieces of art only ever creates one row — but the A/B labels are kept
// consistent with media ownership, never reordered independently.
function tryMatch(db, swiperId, mediaId, ownerId) {
  const A = swiperId;   // the liker
  const B = ownerId;    // the owner of the media A liked

  // The media B liked back from A (if any real reciprocal exists).
  const bLikedA = db.prepare(`
    SELECT s.*, m.type AS mtype FROM swipes s
    JOIN media m ON m.id = s.media_id
    WHERE s.swiper_id = ? AND s.owner_id = ? AND s.direction = 'like'
    ORDER BY s.created_at DESC LIMIT 1
  `).get(B, A);

  // mediaOwnedByA = one of A's own pieces that B liked (or, for testing, we fake a
  // reciprocal like on one of A's pieces). mediaLikedByA = the piece A just liked
  // (owned by B).
  let mediaOwnedByAId = null;
  const mediaLikedByAId = mediaId;
  if (bLikedA) {
    mediaOwnedByAId = bLikedA.media_id;
  } else {
    const aMedia = db.prepare(`
      SELECT id FROM media
      WHERE artist_id = ? AND status = 'ready'
      ORDER BY (type = (SELECT type FROM media WHERE id = ?)) DESC, created_at DESC
      LIMIT 1
    `).get(A, mediaId);
    if (aMedia) {
      mediaOwnedByAId = aMedia.id;
      db.prepare('INSERT OR IGNORE INTO swipes (swiper_id, media_id, owner_id, direction) VALUES (?, ?, ?, ?)')
        .run(B, mediaOwnedByAId, A, 'like');
    } else {
      mediaOwnedByAId = null;
    }
  }

  // Choose a canonical ordering by artist id for dedup ONLY. media_a always belongs
  // to artist_a, media_b always belongs to artist_b — the media travel WITH their
  // owner, they are never reordered independently.
  let firstArtist, secondArtist, firstMedia, secondMedia;
  if (A <= B) {
    firstArtist = A; secondArtist = B;
    firstMedia = mediaOwnedByAId; secondMedia = mediaLikedByAId;
  } else {
    firstArtist = B; secondArtist = A;
    firstMedia = mediaLikedByAId; secondMedia = mediaOwnedByAId;
  }

  // Dedupe on the unordered pair of (artist, media) tuples. Either orientation of
  // the same two artists + same two media should be treated as the same match.
  const existing = db.prepare(`
    SELECT id FROM matches
    WHERE ((artist_a_id = ? AND artist_b_id = ? AND media_a_id = ? AND media_b_id = ?)
        OR (artist_a_id = ? AND artist_b_id = ? AND media_a_id = ? AND media_b_id = ?))
  `).get(firstArtist, secondArtist, firstMedia, secondMedia,
         secondArtist, firstArtist, secondMedia, firstMedia);

  if (existing) return fetchMatchJoined(db, existing.id);

  const info = db.prepare(`
    INSERT INTO matches (artist_a_id, artist_b_id, media_a_id, media_b_id)
    VALUES (?, ?, ?, ?)
  `).run(firstArtist, secondArtist, firstMedia, secondMedia);

  return fetchMatchJoined(db, info.lastInsertRowid);
}

function fetchMatchJoined(db, matchId) {
  return db.prepare(`
    SELECT m.*,
      ma.title AS media_a_title, ma.type AS media_a_type, ma.original_key AS media_a_original,
      ma.avif_key AS media_a_avif, ma.webp_key AS media_a_webp, ma.jpeg_key AS media_a_jpeg,
      ma.audio_key AS media_a_audio, ma.audio_mime AS media_a_audiomime, ma.duration_sec AS media_a_duration,
      ma.category AS media_a_category,
      mb.title AS media_b_title, mb.type AS media_b_type, mb.original_key AS media_b_original,
      mb.avif_key AS media_b_avif, mb.webp_key AS media_b_webp, mb.jpeg_key AS media_b_jpeg,
      mb.audio_key AS media_b_audio, mb.audio_mime AS media_b_audiomime, mb.duration_sec AS media_b_duration,
      mb.category AS media_b_category,
      aa.name AS artist_a_name, aa.avatar_color AS artist_a_avatar, aa.artist_type AS artist_a_type, aa.location AS artist_a_loc, aa.bio AS artist_a_bio,
      ab.name AS artist_b_name, ab.avatar_color AS artist_b_avatar, ab.artist_type AS artist_b_type, ab.location AS artist_b_loc, ab.bio AS artist_b_bio
    FROM matches m
    JOIN media ma ON ma.id = m.media_a_id
    JOIN media mb ON mb.id = m.media_b_id
    JOIN artists aa ON aa.id = m.artist_a_id
    JOIN artists ab ON ab.id = m.artist_b_id
    WHERE m.id = ?
  `).get(matchId);
}

// =========================================================================
// API: matches for an artist
// =========================================================================

app.get('/api/matches/:artistId', (req, res) => {
  const artistId = parseInt(req.params.artistId, 10);
  const rows = db.prepare(`
    SELECT m.*,
      ma.title AS media_a_title, ma.type AS media_a_type, ma.original_key AS media_a_original,
      ma.avif_key AS media_a_avif, ma.webp_key AS media_a_webp, ma.jpeg_key AS media_a_jpeg,
      ma.audio_key AS media_a_audio, ma.audio_mime AS media_a_audiomime, ma.duration_sec AS media_a_duration,
      ma.category AS media_a_category,
      mb.title AS media_b_title, mb.type AS media_b_type, mb.original_key AS media_b_original,
      mb.avif_key AS media_b_avif, mb.webp_key AS media_b_webp, mb.jpeg_key AS media_b_jpeg,
      mb.audio_key AS media_b_audio, mb.audio_mime AS media_b_audiomime, mb.duration_sec AS media_b_duration,
      mb.category AS media_b_category,
      aa.name AS artist_a_name, aa.avatar_color AS artist_a_avatar, aa.artist_type AS artist_a_type, aa.location AS artist_a_loc, aa.bio AS artist_a_bio,
      ab.name AS artist_b_name, ab.avatar_color AS artist_b_avatar, ab.artist_type AS artist_b_type, ab.location AS artist_b_loc, ab.bio AS artist_b_bio
    FROM matches m
    JOIN media ma ON ma.id = m.media_a_id
    JOIN media mb ON mb.id = m.media_b_id
    JOIN artists aa ON aa.id = m.artist_a_id
    JOIN artists ab ON ab.id = m.artist_b_id
    WHERE m.artist_a_id = ? OR m.artist_b_id = ?
    ORDER BY m.created_at DESC
  `).all(artistId, artistId);

  res.json(rows.map(matchRowToApi));
});

// =========================================================================
// API: artist similarity graph (v2.2)
// =========================================================================
// Powers the "Graph" page — a D3 force-directed graph where every node is an
// artist and every edge encodes genre similarity. Two artists are linked when
// they share at least one genre tag; the link's `value` is the number of
// shared genres (used by the frontend as edge thickness / charge), and the
// `shared` array lists exactly which genres they overlap on.
//
// Node `group` is the artist's PRIMARY genre (the first tag in their `genres`
// list, in seed order) — the frontend maps it to a colour so genre clusters
// become visible. `degree` is computed server-side so the frontend can size
// nodes by how connected each artist is without re-counting links.
//
// The legend (`genres`) returns every genre that appears on >=2 artists, with
// its frequency and colour, so the page can render a stable colour key.

// Genre -> colour. Drives both node fill (by primary genre) and the legend.
// Genres not in this map fall back to a neutral tone — they are still linked,
// just not given their own legend swatch.
const GENRE_COLORS = {
  synthwave:     '#ff2e88',
  lofi:          '#e0b878',
  ambient:       '#6fae8e',
  ink:           '#3a6ea5',
  folk:          '#c97b3f',
  indie:         '#9b6ee0',
  experimental:  '#d88a5c',
  minimal:       '#5a514a',
  monochrome:    '#2f4858',
  abstract:      '#7b6ea5',
  neon:          '#e84393',
  drone:         '#5b8a72',
  beat:          '#c99a3f',
  jazz:          '#a07a4a',
  field:         '#b8d4b0',
  pastel:        '#f2a8c6',
  soft:          '#e8c6d4',
  acoustic:      '#8a5a3b',
  blues:         '#3d4a5a',
  upbeat:        '#d4a93b',
  glitch:        '#b23a8a',
  pad:           '#7fae9e',
  dark:          '#3d3a4a',
  techno:        '#9b3a8a',
  vintage:       '#a07a4a',
};
const GENRE_FALLBACK_COLOR = '#9A8F84';

app.get('/api/graph', (req, res) => {
  const rows = db.prepare(`
    SELECT id, name, avatar_color, artist_type, location, bio, genres
    FROM artists ORDER BY id
  `).all();

  const nodes = rows.map(a => {
    const genres = (a.genres || '').split(',').map(s => s.trim()).filter(Boolean);
    const primary = genres[0] || (a.artist_type === 'audio' ? 'audio' : 'visual');
    return {
      id: a.id,
      name: a.name,
      avatar_color: a.avatar_color || '#5fb09a',
      artist_type: a.artist_type || 'both',
      location: a.location || '',
      bio: a.bio || '',
      genres,
      primary,
      group: primary,            // kept as `group` to mirror the D3 example's data shape
      color: GENRE_COLORS[primary] || GENRE_FALLBACK_COLOR,
    };
  });

  // Undirected pairwise similarity: shared-genre count.
  const links = [];
  const degree = new Map(nodes.map(n => [n.id, 0]));
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const shared = nodes[i].genres.filter(g => nodes[j].genres.includes(g));
      if (shared.length > 0) {
        links.push({
          source: nodes[i].id,
          target: nodes[j].id,
          value: shared.length,
          shared,
        });
        degree.set(nodes[i].id, degree.get(nodes[i].id) + 1);
        degree.set(nodes[j].id, degree.get(nodes[j].id) + 1);
      }
    }
  }
  nodes.forEach(n => { n.degree = degree.get(n.id) || 0; });

  // Legend: every genre that appears on >=2 artists (the ones that actually
  // create edges). Sorted by frequency desc, then alpha, for a stable key.
  const genreCounts = new Map();
  for (const n of nodes) {
    for (const g of n.genres) {
      genreCounts.set(g, (genreCounts.get(g) || 0) + 1);
    }
  }
  const legend = [...genreCounts.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([g, c]) => ({ genre: g, count: c, color: GENRE_COLORS[g] || GENRE_FALLBACK_COLOR }));

  res.json({
    nodes,
    links,
    legend,
    meta: {
      artists: nodes.length,
      links: links.length,
      genres: genreCounts.size,
    },
  });
});

// =========================================================================
// API: serve / download files
// =========================================================================

// Single media with its owner artist profile. Used by the music / art overlays so
// they can show the full title, description, category, and a tap-to-view-artist link.
app.get('/api/media/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const row = db.prepare(`
    SELECT m.*, a.name AS owner_name, a.bio AS owner_bio, a.avatar_color AS owner_avatar_color,
           a.artist_type AS owner_artist_type, a.location AS owner_location,
           a.website AS owner_website, a.instagram AS owner_instagram
    FROM media m JOIN artists a ON a.id = m.artist_id
    WHERE m.id = ?
  `).get(id);
  if (!row) return res.status(404).json({ error: 'not found' });
  const owner = artistRowToApi({
    id: row.artist_id, name: row.owner_name, bio: row.owner_bio,
    avatar_color: row.owner_avatar_color, artist_type: row.owner_artist_type,
    location: row.owner_location, website: row.owner_website, instagram: row.owner_instagram,
  });
  res.json(mediaRowToApi(row, owner));
});

// Stream a rendition by key (used by <img src> / <audio src>). Supports byte ranges.
app.get('/api/file/:key', (req, res) => {
  const key = req.params.key;
  if (!/^[a-zA-Z0-9_\-]+\.[a-zA-Z0-9]+$/.test(key)) {
    return res.status(400).json({ error: 'bad key' });
  }
  const filePath = path.join(FILES_DIR, key);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'not found' });

  const ext = path.extname(key).toLowerCase();
  const mimeMap = {
    '.avif': 'image/avif',
    '.webp': 'image/webp',
    '.jpg':  'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.mp3':  'audio/mpeg',
  };
  const mime = mimeMap[ext] || 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  fs.createReadStream(filePath).pipe(res);
});

// Download the original (a stored rendition, since compression was client-side).
app.get('/api/media/:id/download', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const media = db.prepare('SELECT * FROM media WHERE id = ?').get(id);
  if (!media) return res.status(404).json({ error: 'not found' });
  const filePath = path.join(FILES_DIR, media.original_key);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'file missing' });

  const ext = path.extname(media.original_key) || (media.type === 'image' ? '.jpg' : '.mp3');
  const safeName = `${media.title.replace(/[^a-z0-9_-]+/gi, '_')}${ext}`;
  res.download(filePath, safeName);
});

// =========================================================================
// helpers
// =========================================================================

function artistRowToApi(a) {
  if (!a) return null;
  return {
    id: a.id,
    name: a.name,
    bio: a.bio,
    avatar_color: a.avatar_color || '#5fb09a',
    artist_type: a.artist_type || 'both',
    location: a.location || '',
    website: a.website || '',
    instagram: a.instagram || '',
    genres: (a.genres || '').split(',').map(s => s.trim()).filter(Boolean),
  };
}

function mediaRowToApi(m, owner) {
  if (!m) return null;
  const api = {
    id: m.id,
    artist_id: m.artist_id,
    type: m.type,
    title: m.title,
    description: m.description,
    tags: m.tags,
    category: m.category || '',
    duration_sec: m.duration_sec,
    width: m.width,
    height: m.height,
    mime_type: m.mime_type,
    status: m.status,
    created_at: m.created_at,
    renditions: m.type === 'image'
      ? {
          avif: m.avif_key ? `/api/file/${m.avif_key}` : null,
          webp: m.webp_key ? `/api/file/${m.webp_key}` : null,
          jpeg: m.jpeg_key ? `/api/file/${m.jpeg_key}` : null,
          original: `/api/media/${m.id}/download`,
        }
      : {
          audio: m.audio_key ? `/api/file/${m.audio_key}` : null,
          audio_mime: m.audio_mime || 'audio/mpeg',
          original: `/api/media/${m.id}/download`,
        },
  };
  // owner (artist profile) is included when the query joined it; otherwise fetch it.
  if (owner) {
    api.artist = owner;
  } else {
    const a = db.prepare('SELECT id, name, bio, avatar_color, artist_type, location, website, instagram, genres FROM artists WHERE id = ?').get(m.artist_id);
    api.artist = artistRowToApi(a);
  }
  return api;
}

function matchRowToApi(r) {
  const a = {
    id: r.id,
    created_at: r.created_at,
    artist_a: {
      id: r.artist_a_id, name: r.artist_a_name,
      avatar_color: r.artist_a_avatar || '#5fb09a',
      artist_type: r.artist_a_type || 'both',
      location: r.artist_a_loc || '',
      bio: r.artist_a_bio || '',
    },
    artist_b: {
      id: r.artist_b_id, name: r.artist_b_name,
      avatar_color: r.artist_b_avatar || '#5fb09a',
      artist_type: r.artist_b_type || 'both',
      location: r.artist_b_loc || '',
      bio: r.artist_b_bio || '',
    },
    media_a: {
      id: r.media_a_id, title: r.media_a_title, type: r.media_a_type,
      duration_sec: r.media_a_duration, category: r.media_a_category || '',
      avif: r.media_a_avif ? `/api/file/${r.media_a_avif}` : null,
      webp: r.media_a_webp ? `/api/file/${r.media_a_webp}` : null,
      jpeg: r.media_a_jpeg ? `/api/file/${r.media_a_jpeg}` : null,
      audio: r.media_a_audio ? `/api/file/${r.media_a_audio}` : null,
      audio_mime: r.media_a_audiomime || 'audio/mpeg',
      download: `/api/media/${r.media_a_id}/download`,
    },
    media_b: {
      id: r.media_b_id, title: r.media_b_title, type: r.media_b_type,
      duration_sec: r.media_b_duration, category: r.media_b_category || '',
      avif: r.media_b_avif ? `/api/file/${r.media_b_avif}` : null,
      webp: r.media_b_webp ? `/api/file/${r.media_b_webp}` : null,
      jpeg: r.media_b_jpeg ? `/api/file/${r.media_b_jpeg}` : null,
      audio: r.media_b_audio ? `/api/file/${r.media_b_audio}` : null,
      audio_mime: r.media_b_audiomime || 'audio/mpeg',
      download: `/api/media/${r.media_b_id}/download`,
    },
  };
  return a;
}

// =========================================================================
// error handler — turns multer/Express errors into clean JSON so the client's
// retry loop can react instead of getting an HTML 500 page.
// =========================================================================
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: `File too large (server cap is ${100} MB per rendition).` });
  }
  if (err && err.code === 'LIMIT_UNEXPECTED_FILE') {
    return res.status(400).json({ error: 'Unexpected upload field: ' + (err.field || '?') });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body too large.' });
  }
  console.error('unhandled error:', err);
  res.status(500).json({ error: 'server error', detail: err.message || String(err) });
});

// =========================================================================
// start
// =========================================================================

app.listen(PORT, HOST, () => {
  console.log(`\n  Resonance prototype (v2, client-side compression) running:`);
  console.log(`    http://localhost:${PORT}`);
  console.log(`    (also reachable on your LAN at your machine's IP:${PORT})\n`);
  console.log(`  Note: this server does NO transcoding. Compression happens in the`);
  console.log(`  browser (jsquash WASM for images, lamejs for audio).`);
  console.log(`  First load of /add will fetch the WASM encoders from a CDN (cached after).\n`);
});
