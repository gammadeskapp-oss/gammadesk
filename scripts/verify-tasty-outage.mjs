/*
 * Validation of src/lib/tasty/outage.ts and its use in the token client: a
 * gateway failure reads as Tastytrade's outage, a refused login never does,
 * and a failed login is not remembered once Tastytrade is back.
 */
import assert from 'node:assert/strict';
import { registerTsImports } from './ts-imports.mjs';

registerTsImports();
const { isTastyOutage, tastyHttpError } = await import('../src/lib/tasty/outage.ts');
const { getStreamerToken } = await import('../src/lib/tasty/tokens.ts');

for (const s of [502, 503, 504]) {
  assert.ok(isTastyOutage(tastyHttpError('OAuth', s)), `${s} is an outage`);
  assert.match(tastyHttpError('OAuth', s), new RegExp(`OAuth answered ${s}`));
}
for (const s of [400, 401, 403, 404, 429, 500]) {
  assert.equal(tastyHttpError('OAuth', s), `Tastytrade OAuth answered ${s}.`);
  assert.equal(isTastyOutage(tastyHttpError('OAuth', s)), false, `${s} is not an outage`);
}
for (const e of [null, undefined, '', 'dxLink socket error']) assert.equal(isTastyOutage(e), false);
console.log('  ok  502/503/504 are outages, other failures are not');

process.env.TASTY_CLIENT_SECRET = 'test';
process.env.TASTY_REFRESH_TOKEN = 'test';
let oauth = 503;
let quote = 503;
globalThis.fetch = async (url) =>
  String(url).endsWith('/oauth/token')
    ? oauth === 200 ? Response.json({ access_token: 'a', expires_in: 900 }) : new Response('', { status: oauth })
    : quote === 200 ? Response.json({ data: { token: 't', 'dxlink-url': 'wss://example.test' } }) : new Response('', { status: quote });

await assert.rejects(getStreamerToken(), (e) => isTastyOutage(e.message) && /OAuth answered 503/.test(e.message));
oauth = 401;
await assert.rejects(getStreamerToken(), (e) => !isTastyOutage(e.message) && /OAuth answered 401/.test(e.message));
oauth = 200;
await assert.rejects(getStreamerToken(), (e) => isTastyOutage(e.message) && /quote-token endpoint answered 503/.test(e.message));
quote = 200;
assert.equal((await getStreamerToken()).token, 't');
console.log('  ok  login fails as an outage, a 401 stays a 401, and it recovers when the API returns');
