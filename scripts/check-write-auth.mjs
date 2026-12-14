// Every edge-function route that changes data (app.post / app.put / app.delete)
// must call an auth guard, so a new write route can't ship open to the public
// anon key. Run: node scripts/check-write-auth.mjs
// The one POST that is public by design is allowlisted below (GET /health is not a write route).

import { readFileSync } from 'node:fs';

const SERVER_FILE = process.argv[2] || 'supabase/functions/server/index.tsx';
const PUBLIC_WRITE_ROUTES = ['/signup'];
const GUARDS = ['requireAdmin(c)', 'requireWhitelisted(c)', 'requireUser(c)'];
// A bare getAuthenticatedUser(c) only counts when the handler also answers 401 (it is also used just to read the caller).

const server = readFileSync(SERVER_FILE, 'utf8');
// Split on route registrations: each chunk is one handler body.
const chunks = server.split(/\napp\.(?=post|put|delete)/).slice(1);
const failures = [];
let checked = 0;

for (const chunk of chunks) {
  // Cut at the next registration of any method so a trailing GET route isn't counted as this body.
  const body = chunk.split(/\napp\.(?=get)/)[0];
  const path = body.match(/\$\{ROUTE_PREFIX\}([^`]*)`/)?.[1];
  if (path === undefined) continue;
  if (PUBLIC_WRITE_ROUTES.includes(path)) continue;
  checked++;
  const guarded = GUARDS.some((g) => body.includes(g)) || (body.includes('getAuthenticatedUser(c)') && /\b401\b/.test(body));
  if (!guarded) failures.push(`${SERVER_FILE}: write route ${path} has no auth guard (${GUARDS.join(' / ')} / getAuthenticatedUser + 401)`);
}

if (checked === 0) failures.push('No write routes found — did the route registration format change?');

if (failures.length) {
  console.error('Write-route auth check FAILED:\n' + failures.map((f) => `  - ${f}`).join('\n'));
  process.exit(1);
}
console.log(`Write-route auth check OK: ${checked} write routes, all guarded.`);
