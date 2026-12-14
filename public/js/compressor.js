// public/js/compressor.js — CLIENT-SIDE compression for low/inconsistent networks.
//
// Why client-side: the big original (5 MB photo, 14 MB MP3) never leaves the device.
// Only the small compressed rendition (~150 KB image, ~1 MB audio per minute) crosses
// the wire once. This is a 10-30x reduction in upload bytes on a flaky connection.
//
// Image encoders (AVIF, WebP, JPEG) are loaded lazily from jsDelivr as WASM modules.
// They are cached by the browser after first load.
//
// Audio encoder (MP3) is the bundled lamejs in /vendor/lame.min.js — no CDN, fully
// offline after the page itself loads.
//
// HEAVY-FILE HARDENING (v2.1):
//   * Audio: the synchronous lamejs loop used to block the main thread for the whole
//     encode, which the browser reports as a "page unresponsive" crash on long tracks.
//     Now the encode yields to the event loop every ~128 blocks so the UI stays alive,
//     and intermediate PCM buffers are released as soon as possible so a 60-min track
//     doesn't double or triple its RAM footprint.
//   * The OfflineAudioContext resample step is skipped when the source is already
//     48 kHz stereo (the common case for MP3s) — one fewer full-length buffer in RAM.
//   * Image: a guard rejects absurdly large dimensions (canvas OOM) with a clear
//     message instead of a silent tab crash.
//   * Every step is wrapped so a failure throws a readable Error, which the upload
//     form surfaces as a message — never a dead page.

const Compressor = (function () {
  const DISPLAY_WIDTH = 1024;

  // Rough safety caps. A 10000x10000 RGBA canvas is ~400 MB; reject above this.
  const MAX_IMAGE_PIXELS = 50_000_000;       // ~50 MP
  // Reject source audio longer than this outright (avoids OOM on decode).
  const MAX_AUDIO_DURATION_SEC = 60 * 60;    // 1 hour
  // Cap on the source file size we'll even read (safety; the browser enforces its own).
  const MAX_SOURCE_BYTES = 200 * 1024 * 1024; // 200 MB

  // ---- lazy WASM module cache (so we don't re-fetch on every upload) ----
  const _moduleCache = {};
  async function loadJsquash(name) {
    if (_moduleCache[name]) return _moduleCache[name];
    const mod = await import(`https://cdn.jsdelivr.net/npm/@jsquash/${name}@1.3.0/+esm`);
    _moduleCache[name] = mod;
    return mod;
  }

  // Yield to the event loop so the page stays responsive during long synchronous work.
  function nextTick() {
    return new Promise(r => setTimeout(r, 0));
  }

  // ---- image helpers ----
  async function fileToImageData(file) {
    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch (e) {
      throw new Error('Could not read this image. It may be corrupt or an unsupported format. (' + (e.message || e) + ')');
    }
    const pixels = bitmap.width * bitmap.height;
    if (pixels > MAX_IMAGE_PIXELS) {
      bitmap.close();
      throw new Error(`Image is too large (${bitmap.width}×${bitmap.height} = ${pixels.toLocaleString()} px). Max is ${MAX_IMAGE_PIXELS.toLocaleString()} px. Use a smaller image.`);
    }
    // Downscale to DISPLAY_WIDTH (keep aspect, never enlarge).
    let w = bitmap.width, h = bitmap.height;
    if (w > DISPLAY_WIDTH) { h = Math.round(h * (DISPLAY_WIDTH / w)); w = DISPLAY_WIDTH; }
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const imageData = ctx.getImageData(0, 0, w, h);
    // Drop the canvas context reference promptly.
    canvas.width = 0; canvas.height = 0;
    return { imageData, width: w, height: h };
  }

  // Encode an image into AVIF (primary) + WebP (fallback) + JPEG (last resort).
  // Returns { avif: Blob, webp: Blob, jpeg: Blob, width, height }.
  async function compressImage(file, onProgress) {
    if (file.size > MAX_SOURCE_BYTES) {
      throw new Error(`Image file is too large (${(file.size/1024/1024).toFixed(1)} MB). Max is ${MAX_SOURCE_BYTES/1024/1024} MB.`);
    }
    const { imageData, width, height } = await fileToImageData(file);
    if (onProgress) onProgress(0.25);

    let avifMod, webpMod, jpegMod;
    try {
      avifMod = await loadJsquash('avif');
      if (onProgress) onProgress(0.40);
      webpMod = await loadJsquash('webp');
      if (onProgress) onProgress(0.55);
      jpegMod = await loadJsquash('jpeg');
      if (onProgress) onProgress(0.70);
    } catch (e) {
      throw new Error('Could not load the image encoders (WASM). Check your connection and try again. (' + (e.message || e) + ')');
    }

    // Encode in parallel — each WASM encode is independent.
    let avifBuf, webpBuf, jpegBuf;
    try {
      [avifBuf, webpBuf, jpegBuf] = await Promise.all([
        avifMod.encode(imageData, { quality: 55, effort: 2, chromaSubsampling: '4:2:0' }),
        webpMod.encode(imageData, { quality: 78 }),
        jpegMod.encode(imageData, { quality: 82, progressive: true }),
      ]);
    } catch (e) {
      throw new Error('Image encoding failed. The image may use a colour mode the encoder can\'t handle (e.g. CMYK). Try a standard sRGB image. (' + (e.message || e) + ')');
    }
    if (onProgress) onProgress(0.95);

    return {
      avif: new Blob([avifBuf], { type: 'image/avif' }),
      webp: new Blob([webpBuf], { type: 'image/webp' }),
      jpeg: new Blob([jpegBuf], { type: 'image/jpeg' }),
      width,
      height,
    };
  }

  // ---- audio helpers ----
  let _actx = null;
  function getCtx() {
    if (!_actx) _actx = new (window.AudioContext || window.webkitAudioContext)();
    if (_actx.state === 'suspended') _actx.resume();
    return _actx;
  }

  // The bundled lamejs@1.2.1 UMD build attaches its classes (.Mp3Encoder, .WavHeader)
  // onto the function object itself; use `window.lamejs` directly, never call it.
  function getLamejs() {
    const L = window.lamejs;
    if (L && typeof L.Mp3Encoder === 'function') return L;
    throw new Error('MP3 encoder (lame.min.js) failed to load. Refresh the page.');
  }

  function floatToI16(f32) {
    const out = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const s = Math.max(-1, Math.min(1, f32[i]));
      out[i] = Math.round(s < 0 ? s * 32768 : s * 32767);
    }
    return out;
  }

  // Decode any audio file -> AudioBuffer via Web Audio API.
  // Reads the file in one arrayBuffer; for very large files this is the unavoidable
  // first step. The duration guard upstream stops absurd inputs before we get here.
  async function decodeAudio(file) {
    let ab;
    try {
      ab = await file.arrayBuffer();
    } catch (e) {
      throw new Error('Could not read the audio file. (' + (e.message || e) + ')');
    }
    const ctx = getCtx();
    try {
      return await new Promise((res, rej) => ctx.decodeAudioData(ab.slice(0), res, rej));
    } catch (e) {
      throw new Error('Could not decode this audio. The format may be unsupported (try MP3, WAV, FLAC, OGG, or M4A). (' + (e.message || e) + ')');
    } finally {
      // Release the source ArrayBuffer reference ASAP.
      ab = null;
    }
  }

  // Resample + channel-mix to stereo 48kHz via OfflineAudioContext. Skipped when the
  // source is already 48 kHz stereo (the common MP3 case) to avoid a second huge
  // PCM buffer in memory.
  async function toStereo48k(buffer) {
    const targetSr = 48000;
    if (buffer.sampleRate === targetSr && buffer.numberOfChannels >= 2) {
      // Already 48k. Return a stereo view (mix down if >2 channels, else as-is).
      if (buffer.numberOfChannels === 2) return buffer;
      const offline = new OfflineAudioContext(2, buffer.length, targetSr);
      const src = offline.createBufferSource();
      src.buffer = buffer;
      src.connect(offline.destination);
      src.start();
      return await offline.startRendering();
    }
    const offline = new OfflineAudioContext(2, Math.ceil(buffer.duration * targetSr), targetSr);
    const src = offline.createBufferSource();
    src.buffer = buffer;
    src.connect(offline.destination);
    src.start();
    return await offline.startRendering();
  }

  // Encode AudioBuffer -> MP3 Blob at 128 kbps stereo.
  // Yields to the event loop every YIELD_EVERY blocks so the page stays responsive on
  // long tracks (previously a 30+ min track would freeze the tab and the browser would
  // offer to kill it).
  async function compressAudio(file, onProgress) {
    if (file.size > MAX_SOURCE_BYTES) {
      throw new Error(`Audio file is too large (${(file.size/1024/1024).toFixed(1)} MB). Max is ${MAX_SOURCE_BYTES/1024/1024} MB.`);
    }

    const decoded = await decodeAudio(file);
    if (!decoded || !decoded.duration || decoded.duration > MAX_AUDIO_DURATION_SEC) {
      throw new Error(`Audio is too long (${decoded ? Math.round(decoded.duration) : '?'}s). Max is ${MAX_AUDIO_DURATION_SEC/60} minutes.`);
    }
    if (onProgress) onProgress(0.30);

    const buf = await toStereo48k(decoded);
    if (onProgress) onProgress(0.45);

    const lame = getLamejs();
    const channels = 2;
    const sampleRate = buf.sampleRate; // 48000
    const bitrate = 128;
    let enc;
    try {
      enc = new lame.Mp3Encoder(channels, sampleRate, bitrate);
    } catch (e) {
      throw new Error('Could not initialise the MP3 encoder. (' + (e.message || e) + ')');
    }

    const Lf = buf.getChannelData(0);
    const Rf = buf.numberOfChannels > 1 ? buf.getChannelData(1) : Lf;
    // Convert to Int16 once, up front. (Float32 -> Int16 is itself a big allocation,
    // but it is unavoidable for lamejs and is freed right after the encode loop.)
    const li = floatToI16(Lf);
    const ri = Lf === Rf ? li : floatToI16(Rf);

    const chunks = [];
    const blockSize = 1152;
    const YIELD_EVERY = 128;  // yield to the UI thread every 128 blocks (~3 ms of audio)
    const total = li.length;
    try {
      for (let i = 0, block = 0; i < total; i += blockSize, block++) {
        const lc = li.subarray(i, i + blockSize);
        const rc = ri.subarray(i, i + blockSize);
        const out = enc.encodeBuffer(lc, rc);
        if (out.length > 0) chunks.push(new Uint8Array(out));
        if (block % YIELD_EVERY === 0) {
          if (onProgress) onProgress(0.45 + 0.45 * (i / total));
          await nextTick();   // keep the page responsive on long tracks
        }
      }
      const tail = enc.flush();
      if (tail.length > 0) chunks.push(new Uint8Array(tail));
    } catch (e) {
      throw new Error('MP3 encoding failed partway through. The track may be too long for available memory. (' + (e.message || e) + ')');
    }
    if (onProgress) onProgress(1);

    const result = {
      audio: new Blob(chunks, { type: 'audio/mpeg' }),
      duration_sec: buf.duration,
    };
    // Help the GC reclaim the big PCM buffers promptly.
    chunks.length = 0;
    return result;
  }

  return {
    compressImage,
    compressAudio,
    // expose for the upload form's feature detection
    isImageSupported: () => typeof createImageBitmap === 'function',
    isAudioSupported: () => typeof window.AudioContext === 'function' || typeof window.webkitAudioContext === 'function',
    isLameReady: () => !!(window.lamejs && typeof window.lamejs.Mp3Encoder === 'function'),
    // limits, surfaced in the UI
    MAX_IMAGE_PIXELS,
    MAX_AUDIO_DURATION_SEC,
    MAX_SOURCE_BYTES,
  };
})();
