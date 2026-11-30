'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const fsp = require('fs/promises');
const { execFileSync } = require('child_process');
const express = require('express');
const sharp = require('sharp');
const images = require('../server/images');
const { createDownloadRouter } = require('../server/downloaders');

const signal = new AbortController().signal;
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

async function jpeg(color = 'red', w = 40, h = 30) {
  return sharp({ create: { width: w, height: h, channels: 3, background: color } }).jpeg().toBuffer();
}

test('X: the photos of a post come from the syndication API, original size first', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    return json({
      text: 'Two pics',
      user: { name: 'Ann', screen_name: 'ann' },
      mediaDetails: [
        { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/AAA.jpg', original_info: { width: 1200, height: 800 } },
        { type: 'video', media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/v.jpg' },
        { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/BBB.png' },
      ],
    });
  };
  const r = await images.listImages('x', 'https://x.com/ann/status/1234567890123456789', { fetchImpl, signal });
  assert.match(seen[0], /^https:\/\/cdn\.syndication\.twimg\.com\/tweet-result\?id=1234567890123456789&lang=en&token=\w+$/);
  assert.equal(r.author, 'Ann');
  assert.equal(r.images.length, 2);
  assert.equal(r.images[0].candidates[0], 'https://pbs.twimg.com/media/AAA?format=jpg&name=orig');
  assert.equal(r.images[0].width, 1200);
  assert.equal(r.images[1].candidates[0], 'https://pbs.twimg.com/media/BBB?format=png&name=orig');
});

test('X: falls back to FxTwitter, and says so when a post only has a video', async () => {
  const fetchImpl = async (url) => (url.includes('syndication')
    ? json({}, 404)
    : json({ code: 200, tweet: { text: 't', author: { name: 'Bo' }, media: { photos: [{ url: 'https://pbs.twimg.com/media/CCC.jpg', width: 10, height: 10 }] } } }));
  const r = await images.listImages('x', 'https://x.com/bo/status/42', { fetchImpl, signal });
  assert.deepEqual(r.images.map((i) => i.candidates[0]), ['https://pbs.twimg.com/media/CCC?format=jpg&name=orig']);

  const videoOnly = async () => json({ mediaDetails: [{ type: 'video', media_url_https: 'https://pbs.twimg.com/x.jpg' }] });
  await assert.rejects(images.listImages('x', 'https://x.com/bo/status/42', { fetchImpl: videoOnly, signal }), /video but no images/);
  const nothing = async () => json({}, 404);
  await assert.rejects(images.listImages('x', 'https://x.com/bo/status/42', { fetchImpl: nothing, signal }), /no images/);
});

test('TikTok: photo posts are read from the page, JPEG preferred, other hosts refused', async () => {
  const item = {
    desc: 'My trip #travel', author: { uniqueId: 'traveler' },
    imagePost: { images: [
      { imageWidth: 1080, imageHeight: 1440, imageURL: { urlList: ['https://p16-sign.tiktokcdn-us.com/a~tplv-photomode-image.webp', 'https://p16-sign.tiktokcdn-us.com/a~tplv-photomode-image.jpeg', 'https://evil.example/a.jpg'] } },
      { imageURL: { urlList: ['https://p19-sign.tiktokcdn.com/b.jpeg'] } },
    ] },
  };
  const page = `<html><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct: item } } } })}</script></html>`;
  const fetchImpl = async () => Object.assign(new Response(page, { headers: { 'content-type': 'text/html' } }), {});
  const r = await images.listImages('tiktok', 'https://www.tiktok.com/@traveler/photo/1', { fetchImpl, signal });
  assert.equal(r.author, 'traveler');
  assert.equal(r.images.length, 2);
  assert.deepEqual(r.images[0].candidates, ['https://p16-sign.tiktokcdn-us.com/a~tplv-photomode-image.jpeg', 'https://p16-sign.tiktokcdn-us.com/a~tplv-photomode-image.webp']);

  const video = page.replace(JSON.stringify(item), JSON.stringify({ ...item, imagePost: undefined }));
  await assert.rejects(images.listImages('tiktok', 'https://www.tiktok.com/@a/video/1', { fetchImpl: async () => new Response(video), signal }), /not a photo post/);
});

test('Instagram: carousel photos via yt-dlp, videos left out; YouTube gives the thumbnail', async () => {
  const entries = [
    { id: 'a', channel: 'cam', description: 'Beach day\nmore text', format_id: null, thumbnails: [
      { url: 'https://scontent.cdninstagram.com/s.jpg', width: 320, height: 320 },
      { url: 'https://scontent.cdninstagram.com/l.jpg', width: 1080, height: 1080 },
    ] },
    { id: 'b', channel: 'cam', format_id: '1', thumbnails: [{ url: 'https://scontent.cdninstagram.com/v.jpg' }] },
    { id: 'c', channel: 'cam', format_id: null, thumbnails: [{ url: 'https://scontent.cdninstagram.com/c.jpg' }] },
  ];
  const r = await images.listImages('instagram', 'https://www.instagram.com/p/X/', { infoLines: async () => entries, signal });
  assert.equal(r.title, 'Beach day');
  assert.deepEqual(r.images.map((i) => i.candidates[0]), ['https://scontent.cdninstagram.com/l.jpg', 'https://scontent.cdninstagram.com/c.jpg']);
  await assert.rejects(images.listImages('instagram', 'u', { infoLines: async () => [entries[1]], signal }), /videos but no photos/);

  const yt = await images.listImages('youtube', 'https://youtu.be/abcdefghijk', { signal, infoLines: async () => [{ id: 'abcdefghijk', title: 'T', channel: 'C', thumbnails: [
    { url: 'https://i.ytimg.com/vi_webp/abcdefghijk/maxresdefault.webp', width: 1280, height: 720 },
    { url: 'https://i.ytimg.com/vi/abcdefghijk/maxresdefault.jpg', width: 1280, height: 720 },
  ] }] });
  assert.equal(yt.images.length, 1);
  assert.equal(yt.images[0].candidates[0], 'https://i.ytimg.com/vi/abcdefghijk/maxresdefault.jpg');
});

test('fetchImage only fetches the platforms\' image hosts and skips what is not an image', async () => {
  const body = await jpeg();
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.includes('bad')) return new Response('<html>', { headers: { 'content-type': 'text/html' } });
    return new Response(body, { headers: { 'content-type': 'image/jpeg' } });
  };
  const img = await images.fetchImage(['https://evil.example/a.jpg', 'https://pbs.twimg.com/bad', 'https://pbs.twimg.com/good'], { fetchImpl, signal });
  assert.deepEqual(seen, ['https://pbs.twimg.com/bad', 'https://pbs.twimg.com/good']);
  assert.equal(img.ext, '.jpg');
  assert.equal(img.body.length, body.length);
});

test('the ZIP opens and holds the files byte for byte', async (t) => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'zip-'));
  t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
  const a = await jpeg('red');
  const b = Buffer.from('second file');
  const { parts, size } = images.zipParts([{ name: 'Café (1).jpg', data: a }, { name: 'b.txt', data: b }]);
  const zip = Buffer.concat(parts);
  assert.equal(zip.length, size);
  const file = path.join(tmp, 'x.zip');
  await fsp.writeFile(file, zip);
  const out = execFileSync('python3', ['-I', '-c', `
import zipfile, sys, hashlib
z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
for i in z.infolist(): print(i.filename, hashlib.sha1(z.read(i)).hexdigest())`, file]).toString().trim().split('\n');
  const sha = (x) => crypto.createHash('sha1').update(x).digest('hex');
  assert.deepEqual(out, [`Café (1).jpg ${sha(a)}`, `b.txt ${sha(b)}`]);
});

test('an Images job fetches every picture, then sends one, a pick, or all as a ZIP', async (t) => {
  const pics = [await jpeg('red', 50, 40), await jpeg('blue', 60, 40), await jpeg('green', 30, 30)];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1')) return realFetch(url, init);
    if (u.includes('syndication')) {
      return json({ text: 'Three photos', user: { name: 'Ann' }, mediaDetails: ['A', 'B', 'C'].map((k) => ({ type: 'photo', media_url_https: `https://pbs.twimg.com/media/${k}.jpg` })) });
    }
    const k = /media\/(\w)/.exec(u)[1];
    return new Response(pics['ABC'.indexOf(k)], { headers: { 'content-type': 'image/jpeg' } });
  };
  t.after(() => { globalThis.fetch = realFetch; });

  const app = express();
  app.use('/api/download', createDownloadRouter(path.join(os.tmpdir(), `ms-img-${crypto.randomUUID()}`)));
  const srv = app.listen(0);
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}/api/download`;

  const start = await realFetch(`${base}/x/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://x.com/ann/status/77/photo/2', mode: 'images' }) });
  assert.equal(start.status, 202);
  const { id } = await start.json();
  let s;
  for (let i = 0; i < 200; i++) {
    s = await (await realFetch(`${base}/jobs/${id}`)).json();
    if (s.state === 'ready' || s.state === 'error') break;
    await new Promise((ok) => setTimeout(ok, 25));
  }
  assert.equal(s.state, 'ready', s.error);
  assert.equal(s.mode, 'images');
  assert.equal(s.name, 'Three photos - Ann');
  assert.deepEqual(s.images.map((i) => [i.n, i.ext, i.filename]), [
    [1, 'jpg', 'Three photos - Ann (1).jpg'], [2, 'jpg', 'Three photos - Ann (2).jpg'], [3, 'jpg', 'Three photos - Ann (3).jpg'],
  ]);

  const thumb = await realFetch(`${base}/jobs/${id}/image/2?thumb=1`);
  assert.equal(thumb.headers.get('content-type'), 'image/webp');
  assert.equal((await sharp(Buffer.from(await thumb.arrayBuffer())).metadata()).width, 60);
  assert.equal((await realFetch(`${base}/jobs/${id}/thumb`)).headers.get('content-type'), 'image/webp');

  const one = await realFetch(`${base}/jobs/${id}/image/3`);
  assert.match(one.headers.get('content-disposition'), /Three photos - Ann \(3\)\.jpg/);
  assert.deepEqual(Buffer.from(await one.arrayBuffer()), pics[2]);
  const single = await realFetch(`${base}/jobs/${id}/file?pick=2`);
  assert.deepEqual(Buffer.from(await single.arrayBuffer()), pics[1]);

  const pick = await realFetch(`${base}/jobs/${id}/file?pick=1,3`);
  assert.equal(pick.headers.get('content-type'), 'application/zip');
  assert.match(decodeURIComponent(pick.headers.get('content-disposition')), /Three photos - Ann \(2 of 3\)\.zip/);
  const zip = Buffer.from(await pick.arrayBuffer());
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.ok(zip.includes(pics[0]) && zip.includes(pics[2]) && !zip.includes(pics[1]));

  const all = await realFetch(`${base}/jobs/${id}/file`);
  assert.match(decodeURIComponent(all.headers.get('content-disposition')), /Three photos - Ann\.zip/);
  assert.equal((await realFetch(`${base}/jobs/${id}/file?pick=9`)).status, 400);
  assert.equal((await realFetch(`${base}/jobs/${id}/image/9`)).status, 404);
});
