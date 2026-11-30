'use strict';

// The sites the downloader accepts, and how a link is checked. Shared by the
// container (server/downloaders.js) and the Worker (worker/app.mjs), which
// turns a bad link away before it can reach the container. Each platform
// only accepts links on its own hosts, so the API can't be used as a generic
// "fetch any URL" proxy.

const PLATFORMS = {
  youtube: {
    label: 'YouTube',
    hosts: /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i,
    // Best H.264 up to 1080p merged with AAC so it plays everywhere; fall back
    // to whatever yt-dlp considers best.
    video: 'bv*[vcodec^=avc1][height<=1080]+ba[ext=m4a]/b[ext=mp4][height<=1080]/bv*[height<=1080]+ba/b',
  },
  x: {
    label: 'X',
    hosts: /(^|\.)(x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com)$/i,
    video: 'b[vcodec^=avc1]/bv*[vcodec^=avc1]+ba/b/bv*+ba',
  },
  instagram: {
    label: 'Instagram',
    hosts: /(^|\.)(instagram\.com|instagr\.am)$/i,
    video: 'b[vcodec^=avc1]/bv*[vcodec^=avc1]+ba/b/bv*+ba',
  },
  tiktok: {
    label: 'TikTok',
    hosts: /(^|\.)tiktok\.com$/i,
    video: 'b[vcodec^=h264]/b[vcodec^=avc]/b',
  },
};

const AUDIO_FORMAT = 'ba[ext=m4a]/ba[acodec^=mp4a]/ba/b';

function parseUrl(platform, raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (_) { return null; }
  if (!['http:', 'https:'].includes(u.protocol)) return null;
  if (!PLATFORMS[platform].hosts.test(u.hostname)) return null;
  if (platform === 'x') return normalizeXUrl(u) || u.toString();
  return u.toString();
}

// X share links look like x.com/<user>/status/<id>/video/1?s=46&t=…, often
// on a mirror host (fxtwitter, vxtwitter, fixupx) that yt-dlp doesn't know.
// Rebuild them as https://x.com/<user>/status/<id>: the tracking query is
// noise, and the /video/<n> suffix sends yt-dlp down a stricter path that
// fails with "Video #1 is unavailable" whenever the API answer has no media
// list. The video number is kept only when it picks a later video in a
// multi-video post; the downloader strips it again and asks yt-dlp for that
// item of the post instead (see xVideoIndex).
function normalizeXUrl(u) {
  const m = /^\/(?:(i\/web|\w{1,50})\/status|statuses)\/(\d+)(?:\/(?:video|photo)\/(\d+))?\/?$/i.exec(u.pathname);
  if (!m) return null;
  const [, user, id, index] = m;
  const n = Number(index);
  return `https://x.com/${user || 'i/web'}/status/${id}${n > 1 ? `/video/${n}` : ''}`;
}

// Split a normalized X link into the post link and which of its videos to
// take (1 when none is given).
function xVideoIndex(url) {
  const m = /^(.*\/status\/\d+)\/video\/(\d+)$/.exec(url);
  return m ? { url: m[1], index: Number(m[2]) } : { url, index: 1 };
}

module.exports = { PLATFORMS, AUDIO_FORMAT, parseUrl, normalizeXUrl, xVideoIndex };
