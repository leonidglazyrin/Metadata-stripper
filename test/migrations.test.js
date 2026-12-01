'use strict';

// Workers Builds applies migrations/ on every deploy (scripts/migrate-on-build.mjs).
// A database set up by hand has no record of what ran, so the first automatic
// run replays every file: each must be safe to run twice and keep the data.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { fakeD1 } = require('./fake-d1');

const DIR = path.join(__dirname, '..', 'migrations');

test('every migration can run again without losing rows', () => {
  const { db } = fakeD1();
  db.exec("INSERT INTO profiles (id, google_sub, email) VALUES ('u1', 'g1', 'a@example.com')");
  db.exec(`INSERT INTO download_history (id, user_id, platform, url, mode, status)
    VALUES ('r1', 'u1', 'x', 'https://x.com/a/status/1', 'images', 'ready')`);
  for (const f of fs.readdirSync(DIR).filter((n) => n.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(DIR, f), 'utf8'));
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM profiles').get().n, 1);
  assert.equal(db.prepare('SELECT mode FROM download_history WHERE id = ?').get('r1').mode, 'images');
});
