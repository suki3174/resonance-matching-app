# Resonance

**A Tinder-style app that matches visual artists and music artists through their work.**

🔗 **Live demo:** `PASTE-YOUR-RENDER-LINK-HERE`

---

## ⚠️ Important notices for testing

- **The first load can take up to ~1 minute.** The demo runs on a free hosting plan that puts the app to sleep after 15 minutes without visitors. The first visit wakes it up. Please wait for the page to load. Once it is awake, it runs normally.
- **Uploaded data is temporary.** The free plan does not keep files between restarts. Anything you upload while testing may disappear later. This is expected. The app automatically reloads its sample artists and media every time it starts, so it is never empty.
- **You need an internet connection.** The first time you upload an image, the browser downloads its image-compression tools from a CDN. After that they are cached.
- **There is no login.** This is a prototype, so you can try everything straight away without creating an account.

---

## The concept

Visual artists upload cover art. Music artists upload tracks. Everyone swipes through each other's work:

- **Swipe right** (or press the like button) to like.
- **Swipe left** to pass.
- **A match happens when two artists like each other's work.** Matched artists can see each other's profiles and download the piece they liked.

The idea is to help visual artists and musicians find each other, for example an illustrator who needs cover art for an album and a producer who needs an illustrator.

---

## What you can do in the app

| Page | What it does |
|---|---|
| **Home** | Entry point to the rest of the app |
| **Explore** | Swipe through artworks and tracks. Filter by Images, Music, or Both |
| **Upload** | Add an image or a track with a title, description, category and tags, with a live preview |
| **Matches** | See your matches and download the work you liked |
| **My Profile** | Edit your name, bio, location, links and genres |
| **Artist Profile** | View another artist's profile and their work |
| **Graph** | An interactive map of all artists, linked when they share a genre |

The app comes pre-loaded with **17 sample artists and 35 pieces of media**, so you can explore right away.

---

## How it works (technical overview)

```
Browser                                  Server
-------                                  ------
Pick a file
   |
Compress it in the browser
(images -> AVIF/WebP/JPEG, audio -> MP3)
   |
Upload only the small version  ------->  Save the file + a database row
                                              |
Display the media  <--------------------  Stream the file back
```

### Components

| Part | Technology | Role |
|---|---|---|
| Server | **Node.js + Express** | Serves the website and the API |
| Database | **SQLite** (`better-sqlite3`) | Stores artists, media, swipes and matches |
| File uploads | **Multer** | Receives the compressed files |
| Frontend | **Plain HTML, CSS and JavaScript** | The whole interface lives in `public/index.html` |
| Image compression | **jSquash (WebAssembly)** | Converts images to AVIF, WebP and JPEG in the browser |
| Audio compression | **lamejs** | Encodes audio to MP3 (128 kbps) in the browser |
| Artist graph | **D3.js** | Draws the force-directed similarity graph |

### Key design choices

- **Compression happens in the browser, not on the server.** A 5 MB photo becomes about 150 KB before upload, which makes the app usable on slow or unstable connections. Uploads also retry automatically if they fail.
- **One card at a time.** The swipe deck loads one item at a time, so the app does not download media you have not seen.
- **Audio seeking works** thanks to byte-range streaming, and files are cached for 24 hours.
- **The graph connects artists who share genre tags.** Thicker lines mean more shared genres. Nodes are colored by main genre and sized by number of connections.

---

## Run it locally

You need **Node.js 18 or newer** (Node 22 recommended).

```bash
npm install
npm start
```

Then open **http://localhost:3000**.

The database is created and filled with sample data automatically on the first start. There are no extra setup steps.

---

## Deployment notes

The app is hosted on **Render** (free plan).

- **Build command:** `npm install`
- **Start command:** `npm start`
- **Node version:** pinned to 22 (`"engines": { "node": "22.x" }` in `package.json`). The newest Node versions have no prebuilt version of `better-sqlite3`, so the build fails without this.

---

## Project structure

```
├── package.json
├── README.md
├── src/
│   ├── server.js        # API and static file serving
│   ├── db.js            # Database schema and automatic seeding
│   └── seed.js          # Optional manual seed script
├── public/
│   ├── index.html       # The whole interface
│   ├── js/compressor.js # In-browser image and audio compression
│   └── vendor/          # Bundled libraries (D3, lamejs)
├── samples/             # Pre-compressed sample images and audio
└── data/                # Created at runtime (database and uploads)
```

---

## Scope of this prototype

**Included:** swiping and matching, uploads with in-browser compression, editable profiles, match downloads, and the artist similarity graph.

**Not included (on purpose):** user accounts and login, server-side processing, cloud file storage, and offline support.
