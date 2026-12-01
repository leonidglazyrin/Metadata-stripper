// Applies migrations/ to the right D1 database when Workers Builds deploys.
// wrangler.jsonc runs this as part of its build command, so it runs before
// every `wrangler deploy` (main → production database) and every
// `wrangler preview` (any other branch → the shared preview database).
// Outside Workers Builds (npm run dev, a local deploy) it does nothing.
//
// wrangler records what it applied in the database's d1_migrations table,
// so each file runs once. Every migration must still be safe to run again:
// a database that was set up by hand before this existed gets them all
// replayed once (test/migrations.test.js checks that).
//
// A failed migration fails the build, so code never goes live on a schema
// it doesn't expect. A token with no D1 access only warns (see below).

import { spawnSync } from 'node:child_process';

const env = process.env;
if (!env.WORKERS_CI) {
  console.log('[migrate] not on Workers Builds: skipping D1 migrations');
  process.exit(0);
}
const branch = env.WORKERS_CI_BRANCH || '';
const production = branch === 'main';
const args = production
  ? ['wrangler', 'd1', 'migrations', 'apply', 'sharona', '--remote']
  : ['wrangler', 'd1', 'migrations', 'apply', 'sharona-preview', '--remote', '--config', 'wrangler.preview-migrations.jsonc'];

console.log(`[migrate] branch ${branch || '(unknown)'}: applying migrations/ to ${production ? 'sharona (production)' : 'sharona-preview'}`);
// Workers Builds sets WRANGLER_CI_* so wrangler checks that the config's
// Worker name matches the connected Worker. The preview migrations config
// isn't a Worker (different name), so those checks must not apply here.
const childEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('WRANGLER_CI_')));
const r = spawnSync('npx', args, { encoding: 'utf8', env: { ...childEnv, CI: 'true' }, maxBuffer: 16 * 1024 * 1024 });
const out = `${r.stdout || ''}${r.stderr || ''}`;
process.stdout.write(out);
if (r.status === 0) process.exit(0);

// The build's token can't reach D1 at all: deploy anyway (as before this
// script existed) and say how to fix it, rather than blocking every deploy.
if (/Authentication error|not authorized|Unauthorized|code: 10000|\[code: 7403\]|\b7403\b|Forbidden/i.test(out)) {
  console.warn('[migrate] WARNING: the Workers Builds API token has no D1 access, so migrations were NOT applied.');
  console.warn('[migrate] Fix: give that token "D1: Edit" (My Profile → API Tokens, or Settings → Build → API token), then retry the build.');
  process.exit(0);
}
console.error(`[migrate] FAILED (exit ${r.status}). Nothing was deployed: fix the migration, or the schema change, and push again.`);
process.exit(r.status || 1);
