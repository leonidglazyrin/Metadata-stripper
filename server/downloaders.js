'use strict';

// Link downloaders for YouTube, X (Twitter), Instagram and TikTok, all backed
// by yt-dlp. Each platform only accepts links on its own hosts, so the API
// can't be used as a generic "fetch any URL" proxy.

const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs/promises');
const { createReadStream } = require('fs');
const path = require('path');
const crypto = require('crypto');
const log = require('./log');
const images = require('./images');

const MAX_DOWNLOAD_MB = Number(process.env.MAX_DOWNLOAD_MB || 2048);

const { PLATFORMS, AUDIO_FORMAT, parseUrl, xVideoIndex } = require('./platforms');

// Hard cap on one yt-dlp run, whatever the caller does.
const MAX_RUN_MS = Number(process.env.DOWNLOAD_MAX_MIN || 30) * 60 * 1000;

// Run yt-dlp, handing each output line (stdout and stderr) to onLine as it
// arrives so the caller can follow progress. A failure carries exitCode,
// exitSignal, timedOut and the tail of stderr so the log can say why.
// Live yt-dlp processes, so a cancel or a server shutdown can take down the
// whole process group (yt-dlp starts ffmpeg, which would otherwise linger).
const children = new Set();

function killTree(child, sig) {
  try {
    if (process.platform === 'win32') child.kill(sig);
    else process.kill(-child.pid, sig);
  } catch (_) { /* already gone */ }
}

function killAll() {
  for (const c of children) killTree(c, 'SIGKILL');
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    if (children.size) log.note('download', `server stopping, killed ${children.size} running yt-dlp process${children.size === 1 ? '' : 'es'}`);
    killAll();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  });
}

function spawnLines(cmd, args, onLine, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(Object.assign(new Error('Cancelled'), { aborted: true }));
    // Own process group (detached), so killTree reaches ffmpeg too.
    const child = spawn(cmd, args, { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child, 'SIGKILL'); }, MAX_RUN_MS);
    let hardKill = null;
    const onAbort = () => {
      killTree(child, 'SIGTERM');
      hardKill = setTimeout(() => killTree(child, 'SIGKILL'), 5000);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const done = () => {
      clearTimeout(timer);
      clearTimeout(hardKill);
      children.delete(child);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const reader = (append, stream) => {
      let buf = '';
      return (chunk) => {
        const text = chunk.toString();
        append(text);
        buf += text;
        const lines = buf.split(/\r?\n|\r/);
        buf = lines.pop();
        for (const l of lines) if (l.trim()) onLine(l.trim(), stream);
      };
    };
    child.stdout.on('data', reader((t) => { if (stdout.length < 1e6) stdout += t; }, 'stdout'));
    child.stderr.on('data', reader((t) => { stderr = (stderr + t).slice(-64 * 1024); }, 'stderr'));
    child.on('error', (err) => {
      done();
      err.stderr = stderr;
      err.aborted = Boolean(signal && signal.aborted);
      reject(err);
    });
    child.on('close', (code, sig) => {
      done();
      if (code === 0) return resolve(stdout);
      const aborted = Boolean(signal && signal.aborted);
      const err = new Error(aborted ? 'Cancelled'
        : timedOut ? `${path.basename(cmd)} killed after ${log.duration(MAX_RUN_MS)}`
          : `${path.basename(cmd)} exited with code ${code}${sig ? ` (${sig})` : ''}`);
      Object.assign(err, { stderr, stdout, exitCode: code, exitSignal: sig, timedOut, aborted });
      reject(err);
    });
  });
}

// The useful part of yt-dlp's stderr for a log line: its ERROR and WARNING
// lines (or the last few lines when there are none), progress noise removed.
function stderrSummary(stderr, max = 4) {
  const lines = String(stderr || '').split(/\r?\n|\r/).map((l) => l.trim())
    .filter((l) => l && !l.startsWith('MSPROG ') && !/^\[download\]\s+[\d.]+%/.test(l));
  const flagged = lines.filter((l) => /^(ERROR|WARNING)\b/.test(l));
  return (flagged.length ? flagged : lines).slice(-max).map((l) => l.slice(0, 300)).join(' | ');
}

// yt-dlp may be a binary on PATH, a path given via YTDLP_PATH, or only
// importable as a Python module (pip install into a dir that isn't on PATH).
async function runYtDlp(args, onLine, signal) {
  if (process.env.YTDLP_PATH) return spawnLines(process.env.YTDLP_PATH, args, onLine, signal);
  try {
    return await spawnLines('yt-dlp', args, onLine, signal);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  for (const py of ['python3', 'python']) {
    try {
      return await spawnLines(py, ['-m', 'yt_dlp', ...args], onLine, signal);
    } catch (e) {
      if (e.code === 'ENOENT' || /No module named/.test(e.stderr || '')) continue;
      throw e;
    }
  }
  const err = new Error('yt-dlp not found'); err.code = 'ENOENT'; throw err;
}

// Marker prefixes for the lines we ask yt-dlp to print, so they can't be
// confused with its own output.
const INFO = 'MSINFO ';
const PROG = 'MSPROG ';
const FILE = 'MSFILE ';

/**
 * Download one link into dir. onEvent (optional) receives
 *   { type: 'info', title, author, thumbnails, parts }   once the video is resolved
 *   { type: 'progress', progress }              0..1 across all parts
 *   { type: 'processing' }                      merging / remuxing after the download
 */
async function download(platform, url, dir, mode, onEvent = () => {}, signal, deps = {}) {
  if (platform !== 'x') return downloadOnce(platform, url, dir, mode, onEvent, signal);
  try {
    return await downloadX(url, dir, mode, onEvent, signal);
  } catch (e) {
    if (e.aborted || e.final) throw e;
    // Both of yt-dlp's logged-out routes can answer with the post but not
    // its media (X does this for posts it marks sensitive, among others),
    // and yt-dlp then says "No video could be found". Ask the APIs the image
    // picker uses for the video file itself and download that.
    let found;
    try {
      found = await xVideoFromApis(url, { fetchImpl: deps.fetchImpl || fetch, signal });
    } catch (e2) {
      if (signal && signal.aborted) throw e2;
      e.detail = `${e.detail || e.message}; API fallback: ${e2.message}`;
      if (/No video could be found/i.test(e.detail || '') && !e2.noMedia) {
        e.message = 'X wouldn\'t share this post\'s video. It may be deleted, age-restricted or limited to logged-in viewers.';
      }
      throw e;
    }
    onEvent({ type: 'line', line: `WARNING: [x] yt-dlp found no video (${e.message}); downloading ${found.url} from the ${found.source} API`, stream: 'stderr' });
    // Show the post's own title and author, not the file name yt-dlp sees.
    const relay = (ev) => onEvent(ev.type === 'info'
      ? { ...ev, title: found.title || ev.title, author: found.author || ev.author, thumbnails: found.thumbnail ? [found.thumbnail, ...(ev.thumbnails || [])] : ev.thumbnails }
      : ev);
    const video = await downloadOnce('x', found.url, dir, 'video', relay, signal);
    if (mode !== 'audio') return video;
    const { file } = await extractAudio(video, dir, () => {}, signal);
    await fs.rm(video, { force: true });
    return file;
  }
}

// The best mp4 of a post's video, from the syndication API (what embedded
// posts use) or FxTwitter's public API, which can often serve posts that X's
// logged-out API returns without media. Only video.twimg.com files are
// returned, so this can't be turned into a fetch-any-URL proxy.
const X_VIDEO_HOST = /(^|\.)video\.twimg\.com$/i;

function bestMp4(variants) {
  return (Array.isArray(variants) ? variants : [])
    .filter((v) => v && typeof v.url === 'string' && /mp4/i.test(v.content_type || v.type || v.url) && okXVideoUrl(v.url))
    .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0))[0]?.url || null;
}

function okXVideoUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && X_VIDEO_HOST.test(u.hostname);
  } catch (_) {
    return false;
  }
}

async function xVideoFromApis(url, { fetchImpl, signal }) {
  const { url: post, index } = xVideoIndex(url);
  const id = (/\/status(?:es)?\/(\d+)/.exec(post) || [])[1];
  if (!id) throw new Error('not an X post link');
  const getJson = async (u) => {
    const r = await fetchImpl(u, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36', Accept: 'application/json' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  };
  const tried = [];
  let noMedia = 0;
  // 1. Syndication: mediaDetails of the post, then of the post it quotes.
  try {
    const t = await getJson(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=en&token=${images.xToken(id)}`);
    const media = [t, t.quoted_tweet].flatMap((x) => (x && Array.isArray(x.mediaDetails) ? x.mediaDetails : []))
      .filter((m) => m && m.type !== 'photo');
    const pick = bestMp4(media[index - 1]?.video_info?.variants);
    if (pick) {
      return { url: pick, source: 'syndication', title: t.text || null, author: t.user?.name || t.user?.screen_name || null, thumbnail: media[index - 1].media_url_https || null };
    }
    tried.push(`syndication: ${t.__typename === 'TweetTombstone' ? 'tombstone' : 'no video'}`);
    if (t.__typename !== 'TweetTombstone') noMedia++;
  } catch (e) {
    if (signal && signal.aborted) throw e;
    tried.push(`syndication: ${e.message}`);
  }
  // 2. FxTwitter: tweet.media.videos, then the quoted post's.
  try {
    const r = await getJson(`https://api.fxtwitter.com/status/${id}`);
    const t = r.tweet || {};
    const videos = [t, t.quote].flatMap((x) => (x && Array.isArray(x.media?.videos) ? x.media.videos : []));
    const v = videos[index - 1];
    const pick = v && (bestMp4(v.variants || v.formats) || (okXVideoUrl(v.url) ? v.url : null));
    if (pick) {
      return { url: pick, source: 'FxTwitter', title: t.text || null, author: t.author?.name || t.author?.screen_name || null, thumbnail: v.thumbnail_url || null };
    }
    tried.push('fxtwitter: no video');
    if (r.tweet) noMedia++;
  } catch (e) {
    if (signal && signal.aborted) throw e;
    tried.push(`fxtwitter: ${e.message}`);
  }
  const err = new Error(tried.join('; '));
  // Both APIs saw the post and it really has no video.
  err.noMedia = noMedia === 2;
  throw err;
}

async function downloadX(url, dir, mode, onEvent, signal) {
  // X: ask for the post itself and pick the video with --playlist-items (a
  // post with several videos is a playlist; with one, the option is ignored).
  // yt-dlp's /video/<n> link path needs the full media list from X's API and
  // fails with "Video #1 is unavailable" when guest access doesn't return it.
  const { url: post, index } = xVideoIndex(url);
  const extra = ['--playlist-items', String(index)];
  try {
    return await downloadOnce('x', post, dir, mode, onEvent, signal, extra);
  } catch (e) {
    if (e.aborted || e.final) throw e;
    // X's GraphQL API often answers logged-out requests with an empty or
    // partial tweet. The syndication endpoint (the one embedded tweets use)
    // usually still has the video, so try that before giving up.
    onEvent({ type: 'line', line: `WARNING: [x] GraphQL attempt failed (${e.message}); retrying via the syndication API`, stream: 'stderr' });
    try {
      return await downloadOnce('x', post, dir, mode, onEvent, signal,
        [...extra, '--extractor-args', 'twitter:api=syndication']);
    } catch (e2) {
      if (e2.aborted) throw e2;
      // Report the first error: it is the more informative one, except when
      // the retry got further and failed for a reason of its own.
      if (e2.final) throw e2;
      e.detail = `${e.detail || e.message}; syndication retry: ${e2.detail || e2.message}`;
      throw e;
    }
  }
}

async function downloadOnce(platform, url, dir, mode, onEvent, signal, extraArgs = []) {
  const audio = mode === 'audio';
  const args = [
    // Ignore the user's yt-dlp config: options like --download-archive or
    // --simulate there make it exit successfully without saving anything.
    '--ignore-config', '--no-download-archive', '--no-simulate', '--force-overwrites',
    '--no-playlist',
    // --print implies --quiet; --progress brings the progress lines back.
    '--progress', '--newline',
    '--progress-template', `download:${PROG}%(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s`,
    // thumbnails too: the single "thumbnail" yt-dlp picks is often a URL that
    // doesn't exist (YouTube's maxresdefault.jpg 404s on many videos).
    '--print', `before_dl:${INFO}%(.{id,title,channel,uploader,thumbnail,thumbnails,format_id})j`,
    '--print', `after_move:${FILE}%(filepath)s`,
    '--socket-timeout', '30', '--retries', '3',
    // IPv4 only. On networks with broken IPv6 (a route that drops packets
    // rather than refusing), yt-dlp's connect to YouTube's IPv6 address hangs
    // for minutes with no output, so the page shows no progress and the job
    // times out. YTDLP_IPV6=1 turns this off.
    ...(process.env.YTDLP_IPV6 === '1' ? [] : ['--force-ipv4']),
    '--max-filesize', `${MAX_DOWNLOAD_MB}M`,
    '-f', audio ? AUDIO_FORMAT : PLATFORMS[platform].video,
    // Directory via -P and a length-capped name via -o. (--trim-filenames
    // would trim the *whole path*, which breaks on long temp dirs.)
    '--restrict-filenames',
    '-P', dir,
    '-o', '%(uploader,channel,id).50s_%(id)s.%(ext)s',
  ];
  if (!audio) args.push('--merge-output-format', 'mp4');
  args.push(...extraArgs);
  // No cookies or logged-in session on purpose: only public posts work.
  args.push('--', url);

  // A "137+140" format downloads video and audio one after the other, each
  // going 0 → 100%, so count parts to report one overall figure.
  let parts = 1;
  let part = 0;
  let last = 0;
  let printed = null;
  const onLine = (line, stream) => {
    onEvent({ type: 'line', line, stream });
    if (line.startsWith(INFO)) {
      let info = {};
      try { info = JSON.parse(line.slice(INFO.length)); } catch (_) { /* ignore */ }
      parts = Math.max(1, String(info.format_id || '').split('+').length);
      onEvent({ type: 'info', title: info.title || null, author: info.channel || info.uploader || null, thumbnails: thumbCandidates(platform, info), format: info.format_id || null, parts });
    } else if (line.startsWith(PROG)) {
      const [done, total, estimate] = line.slice(PROG.length).split(' ').map(Number);
      const size = total > 0 ? total : estimate;
      if (!(done >= 0) || !(size > 0)) return;
      const p = Math.min(1, done / size);
      if (p + 0.2 < last && part < parts - 1) part++;
      last = p;
      onEvent({ type: 'progress', progress: Math.min(1, (part + p) / parts) });
      if (p >= 1 && part === parts - 1) onEvent({ type: 'processing' });
    } else if (/^\[download\]\s+[\d.]+%/.test(line)) {
      // yt-dlp's own progress line, in case the template wasn't applied.
      const p = Math.min(1, Number(line.match(/([\d.]+)%/)[1]) / 100);
      if (p + 0.2 < last && part < parts - 1) part++;
      last = p;
      onEvent({ type: 'progress', progress: Math.min(1, (part + p) / parts) });
    } else if (line.startsWith(FILE)) {
      printed = line.slice(FILE.length).trim();
    } else if (/^\[(Merger|ExtractAudio|FixupM3u8|VideoConvertor|VideoRemuxer)\]/.test(line)) {
      onEvent({ type: 'processing' });
    }
  };

  let out = '';
  try {
    out = await runYtDlp(args, onLine, signal);
  } catch (e) {
    if (e.aborted) throw e;
    if (e.code === 'ENOENT') throw Object.assign(new Error('yt-dlp is not installed on the server (brew install yt-dlp, or pip install yt-dlp)'), { final: true });
    const lines = (e.stderr || e.message).trim().split('\n').filter((l) => l.trim() && !l.includes(PROG));
    const errLine = [...lines].reverse().find((l) => /^ERROR\b/.test(l.trim())) || lines.pop() || 'Download failed';
    const msg = e.timedOut ? `Took longer than ${log.duration(MAX_RUN_MS)}, gave up`
      : friendlyError(platform, errLine.trim().replace(/^ERROR:\s*(\[[^\]]+\]\s*)?([\w-]+:\s+)?/, ''));
    const err = new Error(msg);
    // A retry won't help a run that hit the time cap or the size limit.
    err.final = Boolean(e.timedOut) || /max-filesize|larger than max/i.test(e.stderr || '');
    // For the server log: what yt-dlp actually said and how it ended.
    err.detail = `${e.message}; stderr: ${stderrSummary(e.stderr) || '(empty)'}`;
    throw err;
  }
  if (printed && printed.startsWith(dir)) {
    try { await fs.access(printed); return printed; } catch (_) { /* fall through */ }
  }
  const files = (await fs.readdir(dir)).filter((n) => !n.endsWith('.part') && !n.endsWith('.ytdl'));
  if (files.length) return path.join(dir, files[0]);
  const tail = out.trim().split('\n').filter((l) => l.trim() && !l.startsWith(PROG)).pop();
  if (/max-filesize|larger than max/i.test(out)) throw Object.assign(new Error(`File is larger than the ${MAX_DOWNLOAD_MB} MB limit`), { final: true });
  const err = new Error(`Nothing was downloaded${tail ? ` (yt-dlp: ${tail.slice(0, 200)})` : ''}`);
  err.detail = `yt-dlp exited 0 but left no file; stdout: ${tail ? tail.slice(0, 300) : '(empty)'}`;
  throw err;
}

// Pull the audio track out of a video the server already downloaded, so
// switching a finished row to audio doesn't fetch the post again. AAC is
// copied as is (instant, lossless); anything else is encoded to AAC.
// onEvent gets { type: 'progress', progress } (0..1) and { type: 'line' }.
async function probeAudio(file) {
  const out = await spawnLines('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name:format=duration', '-of', 'json', file], () => {});
  const info = JSON.parse(out || '{}');
  return { codec: info.streams?.[0]?.codec_name || null, duration: Number(info.format?.duration) || 0 };
}

async function extractAudio(src, dir, onEvent = () => {}, signal) {
  let probe;
  try {
    probe = await probeAudio(src);
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error('ffmpeg is not installed on the server');
    throw new Error('Could not read the downloaded video');
  }
  if (!probe.codec) throw new Error('This video has no audio track');
  const copy = probe.codec === 'aac';
  const output = path.join(dir, `${safeBase(path.basename(src))}.m4a`);
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostats', '-y',
    '-i', src, '-map', '0:a:0', '-vn', '-sn', '-dn', '-map_metadata', '-1',
    ...(copy ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']),
    '-movflags', '+faststart', '-progress', 'pipe:1', output,
  ];
  const durUs = probe.duration * 1e6;
  try {
    await spawnLines('ffmpeg', args, (line) => {
      onEvent({ type: 'line', line });
      const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
      if (m && durUs > 0) onEvent({ type: 'progress', progress: Math.min(1, Number(m[1]) / durUs) });
    }, signal);
  } catch (e) {
    if (e.aborted) throw e;
    if (e.code === 'ENOENT') throw new Error('ffmpeg is not installed on the server');
    const err = new Error('Could not extract the audio');
    err.detail = `ffmpeg: ${stderrSummary(e.stderr) || e.message}`;
    throw err;
  }
  onEvent({ type: 'progress', progress: 1 });
  return { file: output, copied: copy, codec: probe.codec };
}

// What yt-dlp knows about a post without downloading it: one object per
// entry (a carousel has several). Photos have no formats, so
// --ignore-no-formats-error keeps them in the list instead of failing.
async function infoLines(platform, url, signal) {
  const args = [
    '--ignore-config', '--no-download-archive', '--simulate', '--yes-playlist',
    '--ignore-no-formats-error', '--no-warnings',
    '--print', `video:${INFO}%(.{id,title,description,channel,uploader,thumbnails,format_id})j`,
    '--socket-timeout', '30', '--retries', '3',
    ...(process.env.YTDLP_IPV6 === '1' ? [] : ['--force-ipv4']),
    '--', url,
  ];
  const out = [];
  try {
    await runYtDlp(args, (line) => {
      if (!line.startsWith(INFO)) return;
      try { out.push(JSON.parse(line.slice(INFO.length))); } catch (_) { /* ignore */ }
    }, signal);
  } catch (e) {
    if (e.aborted) throw e;
    if (e.code === 'ENOENT') throw Object.assign(new Error('yt-dlp is not installed on the server (brew install yt-dlp, or pip install yt-dlp)'), { final: true });
    // A carousel can fail on one slide after printing the others.
    if (out.length) return out;
    const lines = (e.stderr || e.message).trim().split('\n').filter((l) => l.trim());
    const errLine = [...lines].reverse().find((l) => /^ERROR\b/.test(l.trim())) || lines.pop() || 'Could not read the post';
    const err = new Error(friendlyError(platform, errLine.trim().replace(/^ERROR:\s*(\[[^\]]+\]\s*)?([\w-]+:\s+)?/, '')).replace(/ If it has pictures.*$/, ''));
    err.detail = `${e.message}; stderr: ${stderrSummary(e.stderr) || '(empty)'}`;
    throw err;
  }
  return out;
}

/**
 * Fetch every image of a post into dir as 1.jpg, 2.png, … onEvent gets
 * { type: 'info', title, author, count } once the post is read, then
 * { type: 'progress', progress } as images land. Returns
 * [{ n, file, ext, type, size, width, height }].
 */
async function downloadImages(platform, url, dir, onEvent = () => {}, signal, deps = {}) {
  const post = await images.listImages(platform, url, {
    signal,
    infoLines: (u) => infoLines(platform, u, signal),
    ...deps,
  });
  onEvent({ type: 'info', title: post.title, author: post.author, count: post.images.length });
  const out = new Array(post.images.length);
  let done = 0;
  let failed = 0;
  let lastErr = null;
  let next = 0;
  const worker = async () => {
    while (next < post.images.length) {
      const i = next++;
      try {
        const img = await images.fetchImage(post.images[i].candidates, { signal, fetchImpl: deps.fetchImpl });
        const file = path.join(dir, `${i + 1}${img.ext}`);
        await fs.writeFile(file, img.body);
        out[i] = { file, ext: img.ext, type: img.type, size: img.body.length, width: post.images[i].width || null, height: post.images[i].height || null };
      } catch (e) {
        if (signal && signal.aborted) throw e;
        failed++;
        lastErr = e;
      }
      done++;
      onEvent({ type: 'progress', progress: done / post.images.length });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, post.images.length) }, worker));
  const got = out.filter(Boolean);
  if (!got.length) {
    const err = new Error(`Could not fetch the ${post.images.length === 1 ? 'image' : 'images'} of this post`);
    err.detail = lastErr ? lastErr.message : 'no image';
    throw err;
  }
  if (failed) onEvent({ type: 'line', line: `WARNING: ${failed} of ${post.images.length} images could not be fetched: ${lastErr && lastErr.message}`, stream: 'stderr' });
  // Number them as the page shows them: 1..n of the ones we have.
  return got.map((g, k) => ({ n: k + 1, ...g }));
}

function friendlyError(platform, msg) {
  if (/login|log in|sign in|cookies|private/i.test(msg)) {
    return `This ${PLATFORMS[platform].label} post is private or needs a login. Only public videos can be downloaded.`;
  }
  if (/rate-limit/i.test(msg)) return `${PLATFORMS[platform].label} is limiting requests right now, please try again in a few minutes`;
  if (/no video could be found|no video formats/i.test(msg)) return 'This post has no video to download. If it has pictures, pick Images to save them.';
  if (platform === 'x' && /tweet is unavailable|video #\d+ is unavailable/i.test(msg)) {
    return 'X wouldn\'t share this post\'s video. It may be deleted, age-restricted or limited to logged-in viewers.';
  }
  return msg;
}

// "Video title - Channel", the name a row and its file get. Skips the
// channel when the title already carries it (X titles start with the
// poster's name) or when there's no title.
// TikTok is the other way round: "account - start of the caption", with the
// hashtags taken out (the caption is mostly tags).
function displayName(title, author, platform) {
  if (platform === 'tiktok') return tiktokName(title, author);
  const t = clean(title);
  const a = clean(author);
  if (!t) return a || null;
  if (!a || t.toLowerCase().includes(a.toLowerCase())) return t;
  return `${t} - ${a}`;
}

const SNIPPET_CHARS = 60;

function tiktokName(title, author) {
  const a = clean(author);
  let t = clean(title);
  // yt-dlp's placeholder when a post has no caption.
  if (/^tiktok video #\d+$/i.test(t)) t = '';
  t = t.replace(/(^|\s)[#＃][^\s#＃]*/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^[-–—|:·,.\s]+|[-–—|:·,\s]+$/g, '');
  const chars = [...t];
  if (chars.length > SNIPPET_CHARS) {
    const cut = chars.slice(0, SNIPPET_CHARS).join('');
    const space = cut.lastIndexOf(' ');
    t = `${(space > SNIPPET_CHARS / 2 ? cut.slice(0, space) : cut).replace(/[-–—|:·,.\s]+$/, '')}…`;
  }
  if (!a) return t || null;
  return t ? `${a} - ${t}` : a;
}

function clean(s) {
  return String(s || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// A file name from a display name: keeps spaces, accents and emoji, drops
// what Windows, macOS or a header can't take, and caps the length.
function niceFilename(name, ext) {
  let base = clean(name).replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();
  base = [...base].slice(0, 120).join('').replace(/^[.\s]+|[.\s]+$/g, '');
  return base ? `${base}${ext}` : null;
}

// Content-Disposition for any file name: an ASCII fallback plus the UTF-8 name.
function disposition(filename) {
  const ascii = filename.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/["\\%]/g, '').replace(/\s+/g, ' ').trim();
  const ext = path.extname(filename);
  const fallback = /[a-z0-9]/i.test(path.basename(ascii, ext)) ? ascii : `download${ext}`;
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

function safeBase(name) {
  const base = path.basename(name, path.extname(name)).replace(/[^\w.-]+/g, '_').slice(0, 80);
  return base || 'file';
}

// Thumbnails are fetched by the server and passed on, so the page never
// hotlinks a CDN (TikTok's refuses foreign referrers). Only image hosts the
// platforms actually use are allowed, so this can't fetch arbitrary URLs.
const THUMB_HOSTS = /(^|\.)(ytimg\.com|ggpht\.com|googleusercontent\.com|twimg\.com|tiktokcdn\.com|tiktokcdn-us\.com|tiktokcdn-eu\.com|ibyteimg\.com|byteimg\.com|cdninstagram\.com|fbcdn\.net)$/i;
const MAX_THUMB_BYTES = 5 * 1024 * 1024;

function thumbAllowed(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && THUMB_HOSTS.test(u.hostname);
  } catch (_) {
    return false;
  }
}

// Thumbnail URLs to try, best first. yt-dlp lists thumbnails worst → best
// by preference, and doesn't check they exist; YouTube's hqdefault.jpg
// always does, so it goes last as the safe fallback.
function thumbCandidates(platform, info) {
  const list = [];
  if (info.thumbnail) list.push(info.thumbnail);
  const thumbs = Array.isArray(info.thumbnails) ? info.thumbnails : [];
  for (const t of [...thumbs].reverse()) if (t && typeof t.url === 'string') list.push(t.url);
  if (platform === 'youtube' && /^[\w-]{11}$/.test(info.id || '')) list.push(`https://i.ytimg.com/vi/${info.id}/hqdefault.jpg`);
  // Browsers show JPEG/PNG/WebP; skip other formats and duplicates.
  const seen = new Set();
  return list.filter((u) => {
    if (seen.has(u) || !thumbAllowed(u) || /\.(avif|heic)(\?|$)/i.test(u)) return false;
    seen.add(u);
    return true;
  }).slice(0, 6);
}

// Try candidates in order; the first that is really an image wins.
async function fetchFirstThumb(urls) {
  let last = null;
  for (const url of urls) {
    try { return await fetchThumb(url); } catch (e) { last = e; }
  }
  throw last || new Error('no thumbnail');
}

async function fetchThumb(url) {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Mozilla/5.0' } });
  const type = r.headers.get('content-type') || '';
  if (!r.ok || !type.startsWith('image/')) throw new Error(`thumbnail HTTP ${r.status}`);
  const body = Buffer.from(await r.arrayBuffer());
  if (body.length > MAX_THUMB_BYTES) throw new Error('thumbnail too large');
  return { type, body };
}

// How long things live on the server (all overridable in minutes):
//   DOWNLOAD_TTL_MIN    a finished file waits this long to be (re)collected,
//                       so a reloaded page can still download it
//   DOWNLOAD_STALL_MIN  a running download with no output from yt-dlp for this
//                       long is killed as hung
//   DOWNLOAD_MAX_MIN    hard cap on one download's run time
//   ERROR_TTL           failed / expired jobs are remembered this long so the
//                       page can show why
const minutes = (env, dflt) => Number(process.env[env] || dflt) * 60 * 1000;
const READY_TTL_MS = minutes('DOWNLOAD_TTL_MIN', 30);
const STALL_MS = minutes('DOWNLOAD_STALL_MIN', 5);
const ERROR_TTL_MS = 30 * 60 * 1000;
// Anything in the work dir that no job owns (strip uploads that crashed, dirs
// from a previous run) is deleted once it's this old.
const ORPHAN_MS = 60 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 1000;

const shortId = (id) => `#${id.slice(0, 8)}`;

async function dirSize(dir) {
  let total = 0;
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(p);
    else total += (await fs.stat(p).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Options:
 *   gate          account middleware (sign-in + quota), may be async
 *   currentUser   async (req) => the signed-in account or null; jobs started
 *                 while signed in belong to that account and only it can
 *                 see, fetch or delete them
 *   history       store with listDownloads / saveDownload / deleteDownloads
 *                 (server/store.js): keeps each account's rows so they show
 *                 on every device. Files still expire as below.
 */
function createDownloadRouter(workDir, {
  gate = (req, _res, next) => { req.quota = { refund() {}, refundUnlessSent() {} }; next(); },
  currentUser = null,
  history = null,
} = {}) {
  const router = express.Router();
  /** id → download job (see POST /:platform/jobs) */
  const jobs = new Map();

  // The signed-in account, null when signed out, undefined when the account
  // store can't be reached (treated as "not the owner").
  const userOf = async (req) => {
    if (!currentUser) return null;
    try { return await currentUser(req); } catch (e) {
      log.fail('download', `could not read the account: ${e.message}`);
      return undefined;
    }
  };
  // A job started while signed in is only visible to that account.
  const ownJob = async (req, id) => {
    const job = jobs.get(id);
    if (!job) return null;
    if (!job.owner) return job;
    const user = await userOf(req);
    return user && user.id === job.owner ? job : null;
  };
  // Write a job's row to the account's history; never fails the download.
  // Returns a promise that settles once the row is written (or failed).
  const record = (job, fields) => {
    if (!history || !job.owner) return Promise.resolve();
    return history.saveDownload(job.owner, { id: job.rowId, platform: job.platform, url: job.url, mode: job.mode, jobId: job.id, ...fields })
      .catch((e) => log.fail('download', `${tag(job)} history not saved: ${e.message}`));
  };

  const tag = (job) => `${shortId(job.id)} ${job.label} ${job.mode}`;
  const age = (job) => log.duration(Date.now() - job.started);

  // Forget a job and delete its files. reason is only for the log.
  const dropJob = (id, reason) => {
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    job.ctrl.abort();
    // Cancelled before it produced a file: the user gets the download back.
    if (job.state !== 'ready') job.quota?.refund();
    const hadFile = Boolean(job.file);
    fs.rm(job.dir, { recursive: true, force: true }).catch(() => {});
    if (reason) log.note('download', `${tag(job)} ${reason}${hadFile && job.size ? `, deleted ${log.size(job.size)}` : ''}`);
  };

  // A running job ends with an error: kill yt-dlp if needed, delete partial
  // files, but keep the record for a while so the page can show what happened.
  const failJob = (job, message, detail) => {
    if (job.state === 'error') return;
    job.state = 'error';
    job.error = message;
    job.quota?.refund();
    job.endedAt = Date.now();
    job.expiresAt = job.endedAt + ERROR_TTL_MS;
    job.ctrl.abort();
    fs.rm(job.dir, { recursive: true, force: true }).catch(() => {});
    record(job, { status: 'error', message });
    log.fail('download', `${tag(job)} ${job.url} after ${age(job)}: ${message}${detail && detail !== message ? `\n         ↳ ${detail}` : ''}`);
  };

  const sweep = async () => {
    const now = Date.now();
    for (const job of [...jobs.values()]) {
      if (job.state === 'downloading' || job.state === 'processing') {
        if (now - job.lastActivity > STALL_MS) {
          job.abortReason = 'stalled';
          failJob(job, `No progress for ${log.duration(STALL_MS)}, the download was stopped`,
            `hung: yt-dlp printed nothing since ${log.duration(now - job.lastActivity)} ago; last line: ${job.lastLine || '(none)'}`);
        }
      } else if (job.expiresAt && now > job.expiresAt) {
        dropJob(job.id, job.state === 'ready'
          ? `expired: file not needed after ${log.duration(READY_TTL_MS)}${job.sent ? ` (sent ${job.sent}×)` : ' (never collected)'}`
          : 'error record expired');
      }
    }
    // Orphans: files in the work dir no job owns.
    const owned = new Set([...jobs.values()].map((j) => path.basename(j.dir)));
    for (const name of await fs.readdir(workDir).catch(() => [])) {
      if (owned.has(name)) continue;
      const p = path.join(workDir, name);
      const st = await fs.stat(p).catch(() => null);
      if (!st || now - st.mtimeMs < ORPHAN_MS) continue;
      const size = st.isDirectory() ? await dirSize(p) : st.size;
      await fs.rm(p, { recursive: true, force: true }).catch(() => {});
      log.note('purge', `removed orphaned ${st.isDirectory() ? 'folder' : 'file'} ${name} (${log.size(size)}, ${log.duration(now - st.mtimeMs)} old)`);
    }
  };
  setInterval(() => { sweep().catch((e) => log.fail('purge', e.message)); }, SWEEP_EVERY_MS).unref();
  // Rows older than 30 days leave the account history.
  if (history?.pruneDownloads) {
    setInterval(() => {
      history.pruneDownloads(30).catch((e) => log.fail('purge', `history prune: ${e.message}`));
    }, 60 * 60 * 1000).unref();
  }

  // Runs the account gate (sign-in + quota) after the link is validated, so
  // a mistyped link never costs a free download. Resolves false once the
  // gate answered the request itself (401 / 402 / 503). The gate may be
  // async (it reads the account from the store).
  const allowed = (req, res) => new Promise((resolve) => {
    let ok = false;
    const done = () => resolve(ok);
    try {
      Promise.resolve(gate(req, res, () => { ok = true; resolve(true); })).then(done, done);
    } catch (_) {
      done();
    }
  });

  const checkRequest = (req, res) => {
    const { platform } = req.params;
    if (!Object.hasOwn(PLATFORMS, platform)) {
      res.status(404).json({ error: 'Unknown platform' });
      return null;
    }
    const url = parseUrl(platform, req.body && req.body.url);
    if (!url) {
      log.fail('download', `${PLATFORMS[platform].label}: rejected link ${String((req.body && req.body.url) || '').slice(0, 200)}`);
      res.status(400).json({ error: `Not a ${PLATFORMS[platform].label} link` });
      return null;
    }
    const from = typeof req.body.from === 'string' ? req.body.from : null;
    const rowId = typeof req.body.rowId === 'string' && UUID.test(req.body.rowId) ? req.body.rowId : null;
    const mode = ['audio', 'images'].includes(req.body.mode) ? req.body.mode : 'video';
    return { platform, url, mode, from, rowId };
  };

  // Stream a downloaded file to the browser; onClose(finished) runs once it's gone.
  // filename: what the browser saves it as (defaults to the file's own name).
  const sendFile = async (res, file, mode, filename, onClose) => {
    const { size } = await fs.stat(file);
    filename = filename || fileNameFor(file, mode, null);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', size);
    res.setHeader('Content-Disposition', disposition(filename));
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    // Stream instead of buffering: YouTube videos can be large.
    const stream = createReadStream(file);
    stream.on('error', () => res.destroy());
    let finished = false;
    res.on('finish', () => { finished = true; });
    res.on('close', () => onClose(finished, filename, size));
    stream.pipe(res);
  };

  // "Title - Channel.mp4" when the post has a title, else yt-dlp's safe name.
  const fileNameFor = (file, mode, name) => {
    const base = path.basename(file);
    const ext = path.extname(base).toLowerCase() || (mode === 'audio' ? '.m4a' : '.mp4');
    return niceFilename(name, ext) || `${safeBase(base)}${ext}`;
  };

  router.get('/platforms', (_req, res) => {
    res.json(Object.entries(PLATFORMS).map(([id, p]) => ({ id, label: p.label })));
  });

  // An Images job: read the post, fetch all its pictures. The page then
  // shows them and saves the ones the user picks (GET /jobs/:id/file?pick=).
  const runImages = async (job) => {
    const list = await downloadImages(job.platform, job.url, job.dir, (ev) => {
      job.lastActivity = Date.now();
      if (ev.type === 'info') {
        job.title = ev.title;
        job.author = ev.author;
        job.name = displayName(ev.title, ev.author, job.platform);
        record(job, { name: job.name });
        log.note('download', `${tag(job)} resolved "${(ev.title || '?').slice(0, 80)}", ${ev.count} image${ev.count === 1 ? '' : 's'}`);
      } else if (ev.type === 'progress') {
        job.progress = ev.progress;
      } else if (ev.type === 'line') {
        log.note('download', `${tag(job)} ${ev.line.slice(0, 300)}`);
      }
    }, job.ctrl.signal);
    if (!jobs.has(job.id) || job.state === 'error') { fs.rm(job.dir, { recursive: true, force: true }).catch(() => {}); return; }
    job.images = list;
    job.thumbOk = true;
    job.size = list.reduce((n, i) => n + i.size, 0);
    job.filename = list.length === 1 ? imageName(job, list[0]) : `${niceFilename(job.name, '') || `${job.platform}-images`}.zip`;
    job.state = 'ready';
    job.progress = 1;
    job.endedAt = Date.now();
    job.expiresAt = job.endedAt + READY_TTL_MS;
    record(job, { status: 'ready' });
    log.ok('download', `${tag(job)} ${job.url} → ${list.length} image${list.length === 1 ? '' : 's'} (${log.size(job.size)}) ready on the server in ${age(job)}, kept ${log.duration(READY_TTL_MS)}`);
  };

  // "Name.jpg" for a single picture, "Name (3).jpg" for one of several.
  const imageName = (job, img) => {
    const many = job.images && job.images.length > 1;
    return niceFilename(job.name ? `${job.name}${many ? ` (${img.n})` : ''}` : null, img.ext)
      || `${job.platform}-${img.n}${img.ext}`;
  };

  // A small preview of one picture, made once and kept with the job.
  const imageThumb = (job, img) => {
    if (!img.thumb) {
      img.thumb = require('sharp')(img.file, { animated: false }).rotate()
        .resize(360, 360, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 72 }).toBuffer()
        .then((body) => ({ type: 'image/webp', body }));
      img.thumb.catch(() => { img.thumb = null; });
    }
    return img.thumb;
  };

  // Start a download on the server and return its id at once. The browser
  // polls GET /jobs/:id for progress and the thumbnail, then fetches
  // GET /jobs/:id/file when it's ready. The page keeps the id, so after a
  // reload it picks the job up again; the file stays until READY_TTL_MS.
  router.post('/:platform/jobs', express.json({ limit: '4kb' }), async (req, res) => {
    const r = checkRequest(req, res);
    if (!r || !(await allowed(req, res))) return;
    const label = PLATFORMS[r.platform].label;
    const owner = (await userOf(req))?.id ?? null;
    const id = crypto.randomUUID();
    const job = {
      id,
      ...r,
      rowId: r.rowId || id,
      owner,
      quota: req.quota,
      label,
      dir: path.join(workDir, crypto.randomUUID()),
      ctrl: new AbortController(),
      started: Date.now(),
      lastActivity: Date.now(),
      lastLine: null,
      state: 'downloading',
      progress: null,
      milestone: 0,
      title: null,
      author: null,
      name: null,
      thumbnail: null,
      thumb: null,
      thumbOk: false,
      error: null,
      file: null,
      filename: null,
      size: null,
      expiresAt: null,
      sent: 0,
    };
    jobs.set(job.id, job);
    // Written before the id goes out: the Worker lets a free account follow
    // its trial download only once this row names the job.
    await record(job, { status: 'pending' });
    log.start('download', `${tag(job)} ${r.url} (started, ${jobs.size} job${jobs.size === 1 ? '' : 's'} on the server)`);
    res.status(202).json({ id: job.id });

    // Audio of a post this server already has as video: take it from that
    // file instead of downloading again (falls back to yt-dlp if it's gone).
    const source = r.from && jobs.get(r.from);
    const reuse = r.mode === 'audio' && source && source.id !== job.id && source.state === 'ready'
      && (!source.owner || source.owner === job.owner)
      && source.mode === 'video' && source.url === r.url && source.file;
    delete job.from;

    try {
      await fs.mkdir(job.dir, { recursive: true });
      if (r.mode === 'images') return await runImages(job);
      let file = null;
      if (reuse && await fs.access(source.file).then(() => true, () => false)) {
        job.title = source.title;
        job.author = source.author;
        job.name = source.name;
        record(job, { name: job.name });
        job.thumbnail = source.thumbnail;
        job.thumb = source.thumb;
        job.thumbOk = source.thumbOk;
        job.state = 'processing';
        job.step = 'extract';
        job.progress = 0;
        // Keep the video around while we read it.
        source.expiresAt = Math.max(source.expiresAt || 0, Date.now() + READY_TTL_MS);
        log.note('download', `${tag(job)} extracting audio from ${shortId(source.id)} ${source.filename}, no new download`);
        try {
          const x = await extractAudio(source.file, job.dir, (ev) => {
            job.lastActivity = Date.now();
            if (ev.type === 'progress') job.progress = ev.progress;
          }, job.ctrl.signal);
          file = x.file;
          log.note('download', `${tag(job)} audio ${x.copied ? 'copied' : `re-encoded from ${x.codec}`} in ${age(job)}`);
        } catch (e) {
          if (e.aborted || !jobs.has(job.id) || job.state === 'error') throw e;
          if (e.message === 'This video has no audio track') throw e;
          log.note('download', `${tag(job)} extraction failed (${e.detail || e.message}), downloading the audio instead`);
          await fs.rm(job.dir, { recursive: true, force: true });
          await fs.mkdir(job.dir, { recursive: true });
          job.state = 'downloading';
          job.step = null;
          job.progress = null;
        }
      }
      if (!file) file = await download(r.platform, r.url, job.dir, r.mode, (ev) => {
        if (ev.type === 'line') {
          job.lastActivity = Date.now();
          if (!ev.line.startsWith('MSPROG ')) job.lastLine = ev.line.slice(0, 200);
          if (/^WARNING\b/.test(ev.line)) log.note('download', `${tag(job)} yt-dlp ${ev.line.slice(0, 300)}`);
        } else if (ev.type === 'info') {
          job.title = ev.title;
          job.author = ev.author;
          job.name = displayName(ev.title, ev.author, r.platform);
          record(job, { name: job.name });
          if (ev.thumbnails.length) {
            job.thumbnail = ev.thumbnails;
            // Fetch it now, so the page gets it as soon as it asks.
            job.thumb = fetchFirstThumb(job.thumbnail);
            job.thumb.then(() => { job.thumbOk = true; },
              (e) => log.note('download', `${tag(job)} no thumbnail (tried ${job.thumbnail.length}): ${e.message}`));
          }
          log.note('download', `${tag(job)} resolved "${(ev.title || '?').slice(0, 80)}" format ${ev.format || '?'}`);
        } else if (ev.type === 'progress') {
          job.progress = ev.progress;
          const step = Math.floor(ev.progress * 4) * 25; // 25 / 50 / 75 / 100
          if (step > job.milestone && step < 100) {
            job.milestone = step;
            log.note('download', `${tag(job)} ${step}% after ${age(job)}`);
          }
        } else if (ev.type === 'processing' && job.state !== 'processing') {
          job.state = 'processing';
          log.note('download', `${tag(job)} downloaded, merging / remuxing after ${age(job)}`);
        }
      }, job.ctrl.signal);
      if (!jobs.has(job.id) || job.state === 'error') { fs.rm(job.dir, { recursive: true, force: true }).catch(() => {}); return; }
      // Give the thumbnail a moment to arrive, so the page still shows it
      // when a short download finishes before the image was fetched.
      if (job.thumb) await Promise.race([job.thumb.catch(() => {}), new Promise((ok) => setTimeout(ok, 5000))]);
      if (!jobs.has(job.id) || job.state === 'error') return;
      job.file = file;
      job.filename = fileNameFor(file, r.mode, job.name);
      job.size = (await fs.stat(file)).size;
      job.state = 'ready';
      job.progress = 1;
      job.endedAt = Date.now();
      job.expiresAt = job.endedAt + READY_TTL_MS;
      record(job, { status: 'ready' });
      log.ok('download', `${tag(job)} ${r.url} → ${job.filename} (${log.size(job.size)}) ready on the server in ${age(job)}, kept ${log.duration(READY_TTL_MS)}`);
    } catch (e) {
      if (!jobs.has(job.id) || job.state === 'error') return; // cancelled, or already failed by the sweeper
      failJob(job, e.message || 'Download failed', e.detail);
    }
  });

  router.get('/jobs/:id', async (req, res) => {
    const job = await ownJob(req, req.params.id);
    res.setHeader('Cache-Control', 'no-store');
    if (!job) return res.status(404).json({ error: 'Expired: the server no longer has this download', expired: true });
    res.json({
      state: job.state,
      progress: job.progress,
      title: job.title,
      author: job.author,
      // "Title - Channel", what the row shows.
      name: job.name,
      step: job.step || null,
      // Only once the server has a working image, so the page never shows a broken one.
      thumbnail: Boolean(job.thumbOk),
      error: job.error,
      url: job.url,
      mode: job.mode,
      filename: job.filename,
      size: job.size,
      expiresAt: job.expiresAt,
      ...(job.mode === 'images' ? {
        images: (job.images || []).map((i) => ({ n: i.n, size: i.size, width: i.width, height: i.height, ext: i.ext.slice(1), filename: imageName(job, i) })),
      } : {}),
    });
  });

  router.get('/jobs/:id/thumb', async (req, res) => {
    const job = await ownJob(req, req.params.id);
    if (job && job.images && job.images.length) {
      try {
        const { type, body } = await imageThumb(job, job.images[0]);
        res.setHeader('Content-Type', type);
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.send(body);
      } catch (_) {
        return res.sendStatus(502);
      }
    }
    if (!job || !job.thumbnail) return res.sendStatus(404);
    try {
      job.thumb = job.thumb || fetchFirstThumb(job.thumbnail);
      const { type, body } = await job.thumb;
      res.setHeader('Content-Type', type);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(body);
    } catch (e) {
      job.thumb = null;
      res.sendStatus(502);
    }
  });

  // One picture of an Images job: ?thumb=1 for the small preview the page
  // shows, else the original file as a download.
  router.get('/jobs/:id/image/:n', async (req, res) => {
    const job = await ownJob(req, req.params.id);
    if (!job) return res.status(404).json({ error: 'Expired: the server no longer has this download', expired: true });
    const img = job.state === 'ready' && job.images && job.images.find((i) => String(i.n) === req.params.n);
    if (!img) return res.status(404).json({ error: 'No such image' });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.query.thumb) {
      try {
        const { type, body } = await imageThumb(job, img);
        res.setHeader('Content-Type', type);
        res.setHeader('Cache-Control', 'private, max-age=3600');
        return res.send(body);
      } catch (_) {
        return res.sendStatus(502);
      }
    }
    sendImages(res, job, [img]);
  });

  // Send pictures of an Images job: one as itself, several as a ZIP.
  const sendImages = async (res, job, picked) => {
    try {
      if (picked.length === 1) {
        const img = picked[0];
        return await sendFile(res, img.file, 'images', imageName(job, img), (finished, filename, size) => {
          if (finished) { job.sent++; log.ok('download', `${tag(job)} sent ${filename} (${log.size(size)}) to the browser`); }
        });
      }
      const files = await Promise.all(picked.map(async (img) => ({ name: imageName(job, img), data: await fs.readFile(img.file) })));
      const { parts, size } = images.zipParts(files);
      const filename = `${niceFilename(job.name, '') || `${job.platform}-images`}${picked.length < job.images.length ? ` (${picked.length} of ${job.images.length})` : ''}.zip`;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Length', size);
      res.setHeader('Content-Disposition', disposition(filename));
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
      res.on('finish', () => { job.sent++; log.ok('download', `${tag(job)} sent ${filename} (${picked.length} images, ${log.size(size)}) to the browser`); });
      for (const p of parts) {
        if (!res.write(p)) await new Promise((ok) => { res.once('drain', ok); res.once('close', ok); });
        if (res.destroyed) return;
      }
      res.end();
    } catch (e) {
      log.fail('download', `${tag(job)} could not send the images: ${e.message}`);
      if (!res.headersSent) res.status(500).json({ error: e.message });
      else res.destroy();
    }
  };

  router.get('/jobs/:id/file', async (req, res) => {
    const job = await ownJob(req, req.params.id);
    if (!job) return res.status(404).json({ error: 'Expired: the server no longer has this download', expired: true });
    if (job.state !== 'ready') return res.status(409).json({ error: job.error || 'Not ready yet' });
    if (job.images) {
      // ?pick=1,3,4 picks images by number; none given means all of them.
      const want = new Set(String(req.query.pick || '').split(',').map((s) => s.trim()).filter(Boolean));
      const picked = want.size ? job.images.filter((i) => want.has(String(i.n))) : job.images;
      if (!picked.length) return res.status(400).json({ error: 'Pick at least one image' });
      return sendImages(res, job, picked);
    }
    try {
      // The file stays after it's sent, so a reloaded page can fetch it again
      // until it expires (or the user removes the row).
      await sendFile(res, job.file, job.mode, job.filename, (finished, filename, size) => {
        if (finished) {
          job.sent++;
          log.ok('download', `${tag(job)} sent ${filename} (${log.size(size)}) to the browser${job.sent > 1 ? ` (${job.sent}×)` : ''}`);
        } else {
          log.fail('download', `${tag(job)} browser disconnected before the ${log.size(size)} file was sent; kept for a retry`);
        }
      });
    } catch (e) {
      log.fail('download', `${tag(job)} could not send the file: ${e.message}`);
      res.status(500).json({ error: e.message });
    }
  });

  router.delete('/jobs/:id', async (req, res) => {
    const job = await ownJob(req, req.params.id);
    if (job) dropJob(job.id, job.state === 'ready' || job.state === 'error' ? 'removed by the user' : `cancelled by the user after ${age(job)}`);
    res.sendStatus(204);
  });

  // The signed-in account's rows for one platform, newest first. A row whose
  // job the server no longer has (expired, or the server restarted) comes
  // back as 'expired'.
  router.get('/history/:platform', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { platform } = req.params;
    if (!Object.hasOwn(PLATFORMS, platform)) return res.status(404).json({ error: 'Unknown platform' });
    if (!history) return res.json({ enabled: false, rows: [] });
    const user = await userOf(req);
    if (user === undefined) return res.status(503).json({ error: 'Accounts are unavailable right now, please try again' });
    if (!user) return res.json({ enabled: false, rows: [] });
    try {
      const rows = await history.listDownloads(user.id, platform, 50);
      res.json({
        enabled: true,
        rows: rows.map((d) => {
          const job = d.job_id && jobs.get(d.job_id);
          const live = job && job.owner === user.id ? job : null;
          return {
            id: d.id,
            url: d.url,
            mode: d.mode,
            name: d.name || null,
            serverId: live ? live.id : null,
            status: live ? (live.state === 'error' ? 'error' : live.state === 'ready' ? 'ready' : 'pending')
              : d.status === 'error' ? 'error' : 'expired',
            message: d.status === 'error' ? d.message : null,
          };
        }),
      });
    } catch (e) {
      log.fail('download', `history for user ${user.id}: ${e.message}`);
      res.status(503).json({ error: 'Could not load your downloads, please try again' });
    }
  });

  // Delete one row (and its file), or all of a platform's rows.
  router.delete(['/history/:platform', '/history/:platform/:rowId'], async (req, res) => {
    const { platform, rowId } = req.params;
    if (!Object.hasOwn(PLATFORMS, platform)) return res.status(404).json({ error: 'Unknown platform' });
    if (!history) return res.sendStatus(204);
    const user = await userOf(req);
    if (!user) return res.sendStatus(user === undefined ? 503 : 401);
    try {
      const jobIds = await history.deleteDownloads(user.id, platform, rowId ? [rowId] : null);
      for (const id of jobIds) {
        const job = jobs.get(id);
        if (job && job.owner === user.id) dropJob(id, 'removed by the user');
      }
      res.sendStatus(204);
    } catch (e) {
      log.fail('download', `history delete for user ${user.id}: ${e.message}`);
      res.status(503).json({ error: 'Could not delete, please try again' });
    }
  });

  // One-shot download: the response is the file itself. Older clients use
  // this; the app uses the job endpoints above for progress.
  router.post('/:platform', express.json({ limit: '4kb' }), async (req, res) => {
    const r = checkRequest(req, res);
    if (r && r.mode === 'images') return res.status(400).json({ error: 'Images need the job API (POST /:platform/jobs)' });
    if (!r || !(await allowed(req, res))) return;
    req.quota.refundUnlessSent(res);
    const { platform, url, mode } = r;
    const dir = path.join(workDir, crypto.randomUUID());
    const cleanup = () => fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    const label = PLATFORMS[platform].label;
    const started = Date.now();
    log.start('download', `${label} ${mode} ${url}`);
    try {
      await fs.mkdir(dir, { recursive: true });
      let name = null;
      const file = await download(platform, url, dir, mode, (ev) => {
        if (ev.type === 'info') name = displayName(ev.title, ev.author, platform);
      });
      await sendFile(res, file, mode, fileNameFor(file, mode, name), (finished, filename, size) => {
        const took = log.duration(Date.now() - started);
        if (finished) log.ok('download', `${label} ${mode} ${url} → ${filename} (${log.size(size)}) in ${took}`);
        else log.fail('download', `${label} ${mode} ${url} → client disconnected before the ${log.size(size)} file was sent (${took})`);
        cleanup();
      });
    } catch (e) {
      log.fail('download', `${label} ${mode} ${url} after ${log.duration(Date.now() - started)}: ${e.message}${e.detail ? `\n         ↳ ${e.detail}` : ''}`);
      await cleanup();
      res.status(502).json({ error: e.message || 'Download failed' });
    }
  });

  return router;
}

module.exports = { createDownloadRouter, displayName, niceFilename, disposition, download, xVideoFromApis, downloadImages, extractAudio, parseUrl, PLATFORMS, stderrSummary, dirSize, thumbCandidates };
