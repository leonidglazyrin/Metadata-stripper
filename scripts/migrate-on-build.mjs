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
// it doesn't expect.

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
const r = spawnSync('npx', args, { stdio: 'inherit', env: { ...env, CI: 'true' } });
if (r.status !== 0) {
  console.error(`[migrate] FAILED (exit ${r.status}). Nothing was deployed. If this says the token is not authorized, give the Workers Builds API token "D1: Edit" (My Profile → API Tokens).`);
  process.exit(r.status || 1);
}
