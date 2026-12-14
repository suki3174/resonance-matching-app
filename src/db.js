// src/db.js — SQLite database (better-sqlite3) with the media / swipe / match schema.
//
// v2 schema change: audio is now a single MP3 rendition (encoded client-side with
// lamejs) instead of the v1 Opus+AAC pair. MP3 is universally playable, so there is
// no longer a Safari-fallback need. Images keep AVIF (primary) + WebP + JPEG fallback.
//
// Design note: this prototype has NO user authentication. Each artist is just a row
// in `artists` with a name. The frontend stores the current artist id in localStorage.
// Matching is Tinder-style: a "like" from artist A on artist B's media, paired with a
// "like" from artist B on artist A's media, creates a match. For testing convenience,
// any like also immediately auto-matches with a pre-seeded "like back" so the user can
// see the match flow end-to-end without needing two real artists online.

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'resonance.db');

function getDb() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  return db;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS artists (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  bio         TEXT,
  -- v2.1 profile fields (visual only — no auth, no real socials)
  avatar_color TEXT,          -- hex used to render the initials avatar (no image upload in prototype)
  artist_type  TEXT,          -- 'visual' | 'audio' | 'both'
  location     TEXT,          -- free text, e.g. "Lisbon"
  website      TEXT,          -- social link (visual only)
  instagram    TEXT,          -- social link (visual only)
  -- v2.2: comma-separated genre tags used by the Artist Similarity graph
  -- (the force-directed graph on the new "Graph" page). Two artists are
  -- connected when they share at least one genre; link weight = # shared.
  genres       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS media (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  artist_id     INTEGER NOT NULL REFERENCES artists(id),
  type          TEXT NOT NULL CHECK (type IN ('image','audio')),   -- cover art or song
  title         TEXT NOT NULL,
  description   TEXT,
  tags          TEXT,                                                -- comma separated
  category      TEXT,                                                -- v2.1: genre/medium (visual only)
  -- stored file keys (filenames under data/files/)
  original_key  TEXT NOT NULL,                                       -- as uploaded (client-compressed)
  avif_key      TEXT,                                                -- image only
  webp_key      TEXT,                                                -- image only
  jpeg_key      TEXT,                                                -- image only
  audio_key     TEXT,                                                -- audio only (mp3)
  audio_mime    TEXT,                                                -- audio mime (e.g. audio/mpeg)
  duration_sec  REAL,                                                -- audio only
  width         INTEGER,                                             -- image only
  height        INTEGER,                                             -- image only
  mime_type     TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT('ready') CHECK (status IN ('processing','ready','failed')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_media_type ON media(type);
CREATE INDEX IF NOT EXISTS idx_media_artist ON media(artist_id);

CREATE TABLE IF NOT EXISTS swipes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  swiper_id     INTEGER NOT NULL REFERENCES artists(id),            -- who is swiping
  media_id      INTEGER NOT NULL REFERENCES media(id),              -- what they swipe on
  owner_id      INTEGER NOT NULL REFERENCES artists(id),            -- who owns the media
  direction     TEXT NOT NULL CHECK (direction IN ('like','dislike')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(swiper_id, media_id)                                       -- one swipe per media per artist
);
CREATE INDEX IF NOT EXISTS idx_swipes_swiper ON swipes(swiper_id);
CREATE INDEX IF NOT EXISTS idx_swipes_owner_dir ON swipes(owner_id, direction);

CREATE TABLE IF NOT EXISTS matches (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  -- the two artists that mutually liked each other
  artist_a_id     INTEGER NOT NULL REFERENCES artists(id),
  artist_b_id     INTEGER NOT NULL REFERENCES artists(id),
  -- the media that sealed the match on each side
  media_a_id      INTEGER NOT NULL REFERENCES media(id),            -- A's media that B liked
  media_b_id      INTEGER NOT NULL REFERENCES media(id),            -- B's media that A liked
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(artist_a_id, artist_b_id, media_a_id, media_b_id)
);
CREATE INDEX IF NOT EXISTS idx_matches_a ON matches(artist_a_id);
CREATE INDEX IF NOT EXISTS idx_matches_b ON matches(artist_b_id);
`;

// v2.1 migration: add the new profile/category columns to pre-existing v2 databases.
// CREATE TABLE IF NOT EXISTS won't add columns to an existing table, so we ALTER.
const MIGRATIONS = [
  { table: 'artists', col: 'avatar_color', type: 'TEXT' },
  { table: 'artists', col: 'artist_type',  type: 'TEXT' },
  { table: 'artists', col: 'location',     type: 'TEXT' },
  { table: 'artists', col: 'website',      type: 'TEXT' },
  { table: 'artists', col: 'instagram',    type: 'TEXT' },
  { table: 'artists', col: 'genres',       type: 'TEXT' },   // v2.2 graph
  { table: 'media',   col: 'category',     type: 'TEXT' },
];

function applyMigrations(db) {
  for (const m of MIGRATIONS) {
    const cols = db.prepare(`PRAGMA table_info(${m.table})`).all().map(c => c.name);
    if (!cols.includes(m.col)) {
      db.exec(`ALTER TABLE ${m.table} ADD COLUMN ${m.col} ${m.type}`);
    }
  }
}

function initDb() {
  const db = getDb();
  db.exec(SCHEMA);
  applyMigrations(db);
  return db;
}

// Seed the platform with a roster of artists that form meaningful genre
// clusters, so the Artist Similarity graph (the new "Graph" page) has real
// structure to visualise: a synthwave trio, a lo-fi quartet, an ambient /
// ink quintet, an ink/minimal trio, plus a couple of niche voices. The
// current frontend artist is "You" (id=1) by default.
//
// `genres` is a comma-separated list; the FIRST genre is the artist's
// "primary" genre and drives node colour on the graph. Genres are ordered so
// that the cluster-defining tag comes first, the shared/cross-cutting tags
// later (those are what create the inter-cluster links).
function seedIfEmpty() {
  const db = initDb();
  const count = db.prepare('SELECT COUNT(*) AS c FROM artists').get().c;
  if (count > 0) { db.close(); return false; }

  const insertArtist = db.prepare(`
    INSERT INTO artists (name, bio, avatar_color, artist_type, location, website, instagram, genres)
    VALUES (@name, @bio, @avatar_color, @artist_type, @location, @website, @instagram, @genres)
  `);
  const artists = [
    { name: 'You',            bio: 'Your local artist profile in this prototype. Anything you upload belongs to you.',                 avatar_color: '#5fb09a', artist_type: 'both',   location: '—',                website: '',              instagram: '',            genres: 'indie,experimental' },
    { name: 'Lumen Vex',      bio: 'Synthwave producer from Lisbon. Neon, noir, nostalgia.',                                           avatar_color: '#ff2e88', artist_type: 'audio',  location: 'Lisbon, PT',       website: 'lumenvex.fm',    instagram: '@lumenvex',    genres: 'synthwave,noir,neon' },
    { name: 'Mara Okafor',    bio: 'Visual artist. Painted textures, midnight palette.',                                               avatar_color: '#3a6ea5', artist_type: 'visual', location: 'Lagos, NG',        website: 'mara.studio',    instagram: '@maraokafor',  genres: 'ink,minimal,monochrome' },
    { name: 'Echo Park',      bio: 'Lo-fi beats and field recordings.',                                                                 avatar_color: '#e0b878', artist_type: 'audio',  location: 'Los Angeles, US',  website: 'echopark.band',  instagram: '@echopark',    genres: 'lofi,beat,field' },
    { name: 'Yuki Tanabe',    bio: 'Cover art: ink, fog, negative space.',                                                             avatar_color: '#6fae8e', artist_type: 'visual', location: 'Kyoto, JP',        website: 'yukiink.jp',     instagram: '@yuki.ink',    genres: 'ambient,ink,fog' },
    { name: 'Peachy',         bio: 'Soft pastel covers for bedroom-pop releases.',                                                     avatar_color: '#f2a8c6', artist_type: 'visual', location: 'Berlin, DE',       website: 'peachy.art',     instagram: '@peachydraws', genres: 'lofi,pastel,soft' },
    { name: 'Beck',           bio: 'Jazz-influenced lo-fi beats. Sample vinyl, crackle, warmth.',                                      avatar_color: '#c97b3f', artist_type: 'audio',  location: 'Brooklyn, US',     website: 'beckloops.fm',   instagram: '@beckloops',   genres: 'lofi,jazz,beat,indie' },
    { name: 'Whiskey Lip',    bio: 'Folk songs and acoustic blues from a back porch.',                                                 avatar_color: '#8a5a3b', artist_type: 'audio',  location: 'Nashville, US',    website: 'whiskeylip.com', instagram: '@whiskeylip',  genres: 'folk,acoustic,blues,indie' },
    { name: 'PaxK',           bio: 'Abstract ink compositions. High contrast, low gesture.',                                           avatar_color: '#2f4858', artist_type: 'visual', location: 'Seoul, KR',        website: 'paxk.studio',    instagram: '@paxk.ink',    genres: 'ink,abstract,monochrome' },
    { name: 'Bright Beat',    bio: 'Upbeat lo-fi with a sunny bounce.',                                                                avatar_color: '#d4a93b', artist_type: 'audio',  location: 'Mexico City, MX',  website: 'brightbeat.fm',  instagram: '@brightbeat',  genres: 'lofi,beat,upbeat' },
    { name: 'Zara Raw',       bio: 'Glitchy neon visuals for synthwave and club nights.',                                              avatar_color: '#e84393', artist_type: 'visual', location: 'Detroit, US',      website: 'zararaw.xyz',    instagram: '@zararaw',     genres: 'synthwave,neon,glitch' },
    { name: 'Raine Smooth',   bio: 'Long-form ambient pads and drones.',                                                               avatar_color: '#5b8a72', artist_type: 'audio',  location: 'Reykjavík, IS',    website: 'rainesmooth.fm', instagram: '@rainesmooth', genres: 'ambient,pad,drone' },
    { name: 'EchoS',          bio: 'Experimental ambient sketches. Tape hiss, ink scans.',                                             avatar_color: '#7b6ea5', artist_type: 'audio',  location: 'Paris, FR',        website: 'echos.audio',    instagram: '@echos',       genres: 'ambient,experimental,ink' },
    { name: 'AshM',           bio: 'Minimal abstract marks. Graphite on raw paper.',                                                    avatar_color: '#5a514a', artist_type: 'visual', location: 'Toronto, CA',      website: 'ashm.work',      instagram: '@ashm.work',   genres: 'ink,minimal,abstract' },
    { name: 'Gentle Pain',    bio: 'Dark ambient and drone. Slow, heavy, beautiful.',                                                  avatar_color: '#3d3a4a', artist_type: 'audio',  location: 'Glasgow, UK',      website: 'gentlepain.fm',  instagram: '@gentlepain',  genres: 'ambient,drone,dark' },
    { name: 'Techno Whisper', bio: 'Minimal techno with a synthwave heart.',                                                          avatar_color: '#b23a8a', artist_type: 'audio',  location: 'Rotterdam, NL',    website: 'technowhisper.fm', instagram: '@technowhisper', genres: 'synthwave,techno,minimal' },
    { name: 'Vintage Brush',  bio: 'Vintage ink and ambient cover art. Aged paper, faded edges.',                                      avatar_color: '#a07a4a', artist_type: 'visual', location: 'Prague, CZ',       website: 'vintagebrush.cz', instagram: '@vintagebrush', genres: 'ambient,vintage,ink' },
  ];
  for (const a of artists) insertArtist.run(a);
  db.close();
  return true;
}

module.exports = {
  DB_PATH,
  getDb,
  initDb,
  seedIfEmpty,
};
