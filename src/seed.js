// src/seed.js — copy the bundled sample media (already compressed in this repo's
// samples/ folder) into data/files/ and insert media rows owned by the sample artists.
// Run with: `npm run seed`.
//
// Unlike v1, this script does NO compression itself — the AVIF/WebP/JPEG/MP3 files
// were generated once at build time (see scripts/gen-seed-assets.js in the repo that
// produced this project) and are committed alongside the code. So your machine needs
// neither Sharp nor FFmpeg.

const fs = require('fs');
const path = require('path');
const { getDb, initDb, seedIfEmpty } = require('./db');

const SAMPLES_DIR = path.join(__dirname, '..', 'samples');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(SAMPLES_DIR, 'manifest.json'), 'utf8'));
const FILES_DIR = path.join(__dirname, '..', 'data', 'files');
if (!fs.existsSync(FILES_DIR)) fs.mkdirSync(FILES_DIR, { recursive: true });

const MIME_BY_EXT = {
  '.avif': 'image/avif',
  '.webp': 'image/webp',
  '.jpg':  'image/jpeg',
  '.mp3':  'audio/mpeg',
};

function copyRendition(file) {
  // sample image renditions live in samples/images/, audio in samples/audio/
  const ext = path.extname(file);
  const subdir = ext === '.mp3' ? 'audio' : 'images';
  const src = path.join(SAMPLES_DIR, subdir, file);
  // stable key so re-seeding is idempotent per sample base name
  const base = path.basename(file, ext);
  const key = `seed_${base}${ext}`;
  fs.copyFileSync(src, path.join(FILES_DIR, key));
  return { key, mime: MIME_BY_EXT[ext] };
}

function main() {
  initDb();
  seedIfEmpty();
  const db = getDb();

  let inserted = 0, skipped = 0;
  for (const s of MANIFEST) {
    const exists = db.prepare('SELECT id FROM media WHERE title = ?').get(s.title);
    if (exists) { skipped++; continue; }

    let renditions, originalKey, width, height, durationSec, audioMime, origMime;
    if (s.type === 'image') {
      // The "original" we store is the JPEG rendition (smallest universal one) —
      // since compression happened client-side-equivalent at build time, there is
      // no uncompressed original to keep. The download button serves this JPEG.
      const avif = copyRendition(`${s.base}.avif`);
      const webp = copyRendition(`${s.base}.webp`);
      const jpeg = copyRendition(`${s.base}.jpg`);
      renditions = { avif, webp, jpeg };
      originalKey = jpeg.key;
      origMime = jpeg.mime;
      width = s.width; height = s.height;
    } else {
      const mp3 = copyRendition(`${s.base}.mp3`);
      renditions = { audio: mp3 };
      originalKey = mp3.key;
      origMime = mp3.mime;
      audioMime = mp3.mime;
      durationSec = s.duration_sec;
    }

    db.prepare(`
      INSERT INTO media
        (artist_id, type, title, description, tags, category,
         original_key, avif_key, webp_key, jpeg_key, audio_key, audio_mime,
         duration_sec, width, height, mime_type, status)
      VALUES
        (@artist_id, @type, @title, @description, @tags, @category,
         @original_key, @avif_key, @webp_key, @jpeg_key, @audio_key, @audio_mime,
         @duration_sec, @width, @height, @mime_type, @status)
    `).run({
      artist_id: s.artistId,
      type: s.type,
      title: s.title,
      description: s.desc || '',
      tags: s.tags || '',
      category: s.category || '',
      original_key: originalKey,
      avif_key: renditions.avif ? renditions.avif.key : null,
      webp_key: renditions.webp ? renditions.webp.key : null,
      jpeg_key: renditions.jpeg ? renditions.jpeg.key : null,
      audio_key: renditions.audio ? renditions.audio.key : null,
      audio_mime: audioMime || null,
      duration_sec: durationSec || null,
      width: width || null,
      height: height || null,
      mime_type: origMime,
      status: 'ready',
    });
    inserted++;
    console.log(`  seeded: ${s.type} - ${s.title}`);
  }

  db.close();
  console.log(`\nSeed complete. ${inserted} inserted, ${skipped} skipped (already present).`);
}

main();
