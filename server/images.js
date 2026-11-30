'use strict';

// Pictures from a post: the photos of an X post, an Instagram photo or
// carousel, a TikTok photo post, or a YouTube video's thumbnail. Each source
// returns the list of images in the post; the download router fetches them
// all, then the page lets the user save one, several or all of them.
//
// Only image hosts the platforms really use are fetched (see allowed), and
// the page links are checked against each platform's hosts before they get
// here, so none of this can be pointed at an arbitrary URL.

const { crc32 } = require('zlib');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const IMAGE_HOSTS = /(^|\.)(ytimg\.com|ggpht\.com|googleusercontent\.com|twimg\.com|tiktokcdn\.com|tiktokcdn-us\.com|tiktokcdn-eu\.com|ibyteimg\.com|byteimg\.com|cdninstagram\.com|fbcdn\.net)$/i;
const MAX_IMAGES = 40;
const MAX_IMAGE_BYTES = Number(process.env.MAX_IMAGE_MB || 40) * 1024 * 1024;

const allowed = (raw) => {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && IMAGE_HOSTS.test(u.hostname);
  } catch (_) {
    return false;
  }
};

/** An error the page shows as is; a retry won't change it. */
const final = (msg) => Object.assign(new Error(msg), { final: true });
const NO_IMAGES = 'This post has no images to download';

// --- X ---------------------------------------------------------------------

// The token cdn.syndication.twimg.com wants with a tweet id (the one X's own
// embed script computes).
const xToken = (id) => ((Number(id) / 1e15) * Math.PI).toString(6 ** 2).replace(/(0+|\.)/g, '');

/** pbs.twimg.com/media/ABC.jpg → the original size first, then as given. */
function xPhotoCandidates(raw) {
  try {
    const u = new URL(raw);
    if (!/(^|\.)twimg\.com$/i.test(u.hostname)) return [];
    const m = /^\/media\/([\w-]+)(?:\.(\w+))?$/.exec(u.pathname);
    if (!m) return [u.toString()];
    const fmt = m[2] || u.searchParams.get('format') || 'jpg';
    const base = `https://pbs.twimg.com/media/${m[1]}`;
    return [`${base}?format=${fmt}&name=orig`, `${base}?format=${fmt}&name=large`, `${base}.${fmt}`];
  } catch (_) {
    return [];
  }
}

async function xImages(url, { fetchImpl, signal }) {
  const id = (/\/status(?:es)?\/(\d+)/.exec(url) || [])[1];
  if (!id) throw final('Not an X post link');
  const getJson = async (u) => {
    const r = await fetchImpl(u, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  };
  const tried = [];
  // 1. The syndication API that embedded posts use: no login, first party.
  try {
    const t = await getJson(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=en&token=${xToken(id)}`);
    const photos = (Array.isArray(t.mediaDetails) ? t.mediaDetails : [])
      .filter((m) => m && m.type === 'photo' && typeof m.media_url_https === 'string')
      .map((m) => ({ candidates: xPhotoCandidates(m.media_url_https), width: m.original_info?.width, height: m.original_info?.height }));
    const fromPhotos = (Array.isArray(t.photos) ? t.photos : [])
      .filter((p) => p && typeof p.url === 'string')
      .map((p) => ({ candidates: xPhotoCandidates(p.url), width: p.width, height: p.height }));
    const list = (photos.length ? photos : fromPhotos).filter((p) => p.candidates.length);
    if (list.length) return { title: t.text || null, author: t.user?.name || t.user?.screen_name || null, images: list };
    // A post with media the API did describe, but no photos: it's a video post.
    if (Array.isArray(t.mediaDetails) && t.mediaDetails.length) throw final('This post has a video but no images. Pick Video to save it.');
    tried.push('syndication: no media');
  } catch (e) {
    if (e.final || signal.aborted) throw e;
    tried.push(`syndication: ${e.message}`);
  }
  // 2. FxTwitter's public API, which often answers when the first one won't.
  try {
    const r = await getJson(`https://api.fxtwitter.com/status/${id}`);
    const t = r.tweet || {};
    const photos = (t.media?.photos || [])
      .filter((p) => p && typeof p.url === 'string')
      .map((p) => ({ candidates: xPhotoCandidates(p.url), width: p.width, height: p.height }))
      .filter((p) => p.candidates.length);
    if (photos.length) return { title: t.text || null, author: t.author?.name || t.author?.screen_name || null, images: photos };
    if ((t.media?.videos || []).length) throw final('This post has a video but no images. Pick Video to save it.');
    tried.push('fxtwitter: no photos');
  } catch (e) {
    if (e.final || signal.aborted) throw e;
    tried.push(`fxtwitter: ${e.message}`);
  }
  const err = final(NO_IMAGES);
  err.detail = tried.join('; ');
  throw err;
}

// --- TikTok ----------------------------------------------------------------

const TIKTOK_HOSTS = /(^|\.)tiktok\.com$/i;

/** The post object from a TikTok page, whichever of its two layouts it uses. */
function tiktokItem(html) {
  const pick = (id) => {
    const m = new RegExp(`<script[^>]+id="${id}"[^>]*>([\\s\\S]*?)</script>`).exec(html);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch (_) { return null; }
  };
  const uni = pick('__UNIVERSAL_DATA_FOR_REHYDRATION__');
  const item = uni?.__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct;
  if (item) return item;
  const sigi = pick('SIGI_STATE');
  const mod = sigi?.ItemModule;
  return mod ? Object.values(mod)[0] || null : null;
}

/** JPEG first: TikTok also lists WebP and HEIC versions of each photo. */
function tiktokCandidates(list) {
  const urls = (Array.isArray(list) ? list : []).filter((u) => typeof u === 'string' && allowed(u));
  const score = (u) => (/\.jpe?g|jpeg/i.test(u) ? 0 : /webp/i.test(u) ? 1 : /heic/i.test(u) ? 3 : 2);
  return [...urls].sort((a, b) => score(a) - score(b));
}

async function tiktokImages(url, { fetchImpl, signal }) {
  const r = await fetchImpl(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Accept: 'text/html' },
    redirect: 'follow',
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
  });
  // Short links (vm./vt.tiktok.com) redirect; the page must still be TikTok's.
  if (r.url && !TIKTOK_HOSTS.test(new URL(r.url).hostname)) throw final('That link does not lead to a TikTok post');
  if (!r.ok) throw new Error(`TikTok answered HTTP ${r.status}`);
  const item = tiktokItem(await r.text());
  if (!item) {
    const err = new Error('TikTok did not return this post. It may be private or deleted.');
    err.detail = 'no item data in the page';
    throw err;
  }
  const images = (item.imagePost?.images || [])
    .map((img) => ({ candidates: tiktokCandidates(img?.imageURL?.urlList), width: img?.imageWidth, height: img?.imageHeight }))
    .filter((i) => i.candidates.length);
  if (!images.length) throw final('This TikTok is a video, not a photo post. Pick Video to save it.');
  return { title: item.desc || null, author: item.author?.uniqueId || item.author?.nickname || null, images };
}

// --- Instagram and YouTube (through yt-dlp) ----------------------------------

/**
 * Instagram: yt-dlp reads the post. A photo has no formats (hence
 * --ignore-no-formats-error) and its thumbnails are the photo itself, in
 * every size; a carousel is a playlist with one entry per slide.
 * YouTube: the video's thumbnail, the largest one that exists.
 * infoLines(url) runs yt-dlp and returns one parsed JSON object per entry.
 */
async function ytdlpImages(platform, url, { infoLines }) {
  const entries = await infoLines(url);
  if (!entries.length) throw new Error('yt-dlp returned nothing for this post');
  const first = entries[0];
  const author = first.channel || first.uploader || null;
  const byBest = (thumbs) => [...(Array.isArray(thumbs) ? thumbs : [])]
    .filter((t) => t && typeof t.url === 'string' && allowed(t.url) && !/\.(avif|heic)(\?|$)/i.test(t.url))
    // yt-dlp lists thumbnails worst → best; also prefer the largest when sizes are known.
    .map((t, i) => ({ ...t, i }))
    .sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)) || b.i - a.i);
  if (platform === 'youtube') {
    const thumbs = byBest(first.thumbnails).map((t) => t.url);
    if (/^[\w-]{11}$/.test(first.id || '')) {
      thumbs.push(`https://i.ytimg.com/vi/${first.id}/maxresdefault.jpg`, `https://i.ytimg.com/vi/${first.id}/hqdefault.jpg`);
    }
    // JPEG before WebP: it opens everywhere.
    const list = [...new Set(thumbs)].sort((a, b) => Number(/webp/i.test(a)) - Number(/webp/i.test(b)));
    if (!list.length) throw final('This video has no thumbnail to download');
    return { title: first.title || null, author, images: [{ candidates: list.slice(0, 8) }] };
  }
  // Instagram: slides without a video format are the photos.
  const photos = entries.filter((e) => !e.format_id);
  if (!photos.length) throw final('This post has videos but no photos. Pick Video to save it.');
  const images = photos.map((e) => {
    const best = byBest(e.thumbnails);
    return { candidates: best.map((t) => t.url).slice(0, 4), width: best[0]?.width, height: best[0]?.height };
  }).filter((i) => i.candidates.length);
  if (!images.length) throw final(NO_IMAGES);
  const title = first.description || first.title || null;
  return { title: title && !/^(Video|Post) by /.test(title) ? title.split('\n')[0] : null, author, images };
}

/**
 * The images of a post: { title, author, images: [{ candidates, width?, height? }] }
 * (at most MAX_IMAGES). deps: { fetchImpl, signal, infoLines }.
 */
async function listImages(platform, url, deps) {
  const d = { fetchImpl: fetch, signal: new AbortController().signal, ...deps };
  let r;
  if (platform === 'x') r = await xImages(url, d);
  else if (platform === 'tiktok') r = await tiktokImages(url, d);
  else r = await ytdlpImages(platform, url, d);
  r.images = r.images.slice(0, MAX_IMAGES);
  return r;
}

const EXT = { 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/heic': '.heic', 'image/avif': '.avif' };

/** Fetch the first candidate that is really an image: { body, type, ext }. */
async function fetchImage(candidates, { fetchImpl = fetch, signal } = {}) {
  let last = null;
  for (const url of candidates) {
    if (!allowed(url)) continue;
    try {
      const r = await fetchImpl(url, {
        redirect: 'error',
        headers: { 'User-Agent': UA, Referer: /cdninstagram|fbcdn/.test(url) ? 'https://www.instagram.com/' : /tiktok|byteimg/.test(url) ? 'https://www.tiktok.com/' : '' },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
      });
      const type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!r.ok || !type.startsWith('image/')) throw new Error(`HTTP ${r.status} ${type}`);
      const length = Number(r.headers.get('content-length') || 0);
      if (length > MAX_IMAGE_BYTES) throw new Error('image too large');
      const body = Buffer.from(await r.arrayBuffer());
      if (body.length > MAX_IMAGE_BYTES) throw new Error('image too large');
      if (!body.length) throw new Error('empty image');
      return { body, type, ext: EXT[type] || '.jpg' };
    } catch (e) {
      if (signal && signal.aborted) throw e;
      last = e;
    }
  }
  throw last || new Error('no usable image URL');
}

// --- ZIP (stored, no compression: photos are already compressed) ----------

/**
 * A ZIP of already-read files, as a list of Buffers plus its total size, so
 * it can be sent with a Content-Length. files: [{ name, data }].
 */
function zipParts(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const crc = crc32(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(f.data.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, name, f.data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(0, 10);
    c.writeUInt16LE(dosTime, 12);
    c.writeUInt16LE(dosDate, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(f.data.length, 20);
    c.writeUInt32LE(f.data.length, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, name);
    offset += local.length + name.length + f.data.length;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(offset, 16);
  const all = [...parts, ...central, end];
  return { parts: all, size: offset + cdSize + end.length };
}

module.exports = { listImages, fetchImage, zipParts, xToken, xPhotoCandidates, tiktokItem, tiktokCandidates, ytdlpImages, MAX_IMAGES, IMAGE_HOSTS };
