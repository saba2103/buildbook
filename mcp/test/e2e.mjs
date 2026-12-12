// End-to-end test: plays an MCP client (like claude.ai) against `wrangler dev`.
// Registers a client, signs in through /authorize with the email link flow,
// gets tokens, refreshes them, and calls every tool. Needs the local stack
// from test/README.md (Postgres + PostgREST + test/fake-supabase.mjs).
//
//   node test/e2e.mjs [http://localhost:8787] [email]

import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const BASE = process.argv[2] ?? 'http://localhost:8787';
const EMAIL = process.argv[3] ?? 'saba@example.com';
const FAKE = 'http://localhost:54321';
const REDIRECT = 'http://127.0.0.1:9999/callback';

const jar = new Map();
function keepCookies(res) {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    const v = pair.slice(i + 1);
    if (/max-age=0/i.test(c) || v === '') jar.delete(pair.slice(0, i));
    else jar.set(pair.slice(0, i), v);
  }
}
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
async function browser(url, init = {}) {
  const res = await fetch(url, { ...init, redirect: 'manual', headers: { ...(init.headers ?? {}), cookie: cookieHeader() } });
  keepCookies(res);
  return res;
}
const b64u = (b) => Buffer.from(b).toString('base64url');

export async function signIn(email = EMAIL) {
  jar.clear();
  // 1. Dynamic client registration, as claude.ai does.
  const reg = await fetch(`${BASE}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'E2E Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] }),
  });
  assert.equal(reg.status, 201, await reg.clone().text());
  const client = await reg.json();

  // 2. Authorization request with PKCE.
  const verifier = b64u(crypto.randomBytes(32));
  const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
  const auth = new URL(`${BASE}/authorize`);
  Object.entries({ response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 'xyz', code_challenge: challenge, code_challenge_method: 'S256', resource: `${BASE}/mcp` }).forEach(([k, v]) => auth.searchParams.set(k, v));
  const page = await browser(auth);
  const html = await page.text();
  assert.equal(page.status, 200, html);
  assert.match(html, /Connect E2E Claude to BuildBook/);
  const handle = html.match(/name="handle" value="([^"]+)"/)[1];

  // 3. Approve + request the email link.
  const post = await browser(auth, { method: 'POST', body: new URLSearchParams({ handle, method: 'email', email }) });
  const postHtml = await post.text();
  assert.equal(post.status, 200, postHtml);
  assert.match(postHtml, /Check your email/);

  // 4. "Click" the link in the email.
  const { link } = await (await fetch(`${FAKE}/test/last-link`)).json();
  assert.ok(link.startsWith(`${BASE}/callback/`), link);
  const cb = await browser(link);
  assert.equal(cb.status, 302, await cb.text());
  const back = new URL(cb.headers.get('location'));
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get('state'), 'xyz');

  // 5. Token exchange.
  const tok = await fetch(`${BASE}/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code'), redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource: `${BASE}/mcp` }),
  });
  const tokens = await tok.json();
  assert.equal(tok.status, 200, JSON.stringify(tokens));
  assert.ok(tokens.access_token && tokens.refresh_token);
  return { client, tokens };
}

export async function refresh(client, refreshToken) {
  const tok = await fetch(`${BASE}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: client.client_id, resource: `${BASE}/mcp` }) });
  return { status: tok.status, body: await tok.json() };
}

let id = 0;
export async function rpc(token, method, params = {}) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const msg = JSON.parse(text);
  assert.ok(!msg.error, JSON.stringify(msg.error));
  return msg.result;
}
export async function call(token, name, args = {}) {
  const r = await rpc(token, 'tools/call', { name, arguments: args });
  return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
}

// ---------------------------------------------------------------------------
if (import.meta.url === `file://${process.argv[1]}`) {
  const ok = (m) => console.log(`ok - ${m}`);
  const { client, tokens } = await signIn();
  ok('signed in through /authorize → email link → /callback → /token');
  let token = tokens.access_token;

  const unauth = await fetch(`${BASE}/mcp`, { method: 'POST' });
  assert.equal(unauth.status, 401);
  ok('/mcp without a token is 401');

  const init = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
  assert.equal(init.serverInfo.name, 'buildbook');
  assert.match(init.instructions, /propose_update/);
  const { tools } = await rpc(token, 'tools/list');
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['get_decision', 'get_playbook', 'list_proposals', 'propose_update', 'review_proposal', 'search', 'start_new_product']);
  ok(`tools/list: ${names.join(', ')}`);

  let r = await call(token, 'get_playbook');
  assert.match(r.text, /No active decisions yet/);
  assert.match(r.text, /Products: none yet/);
  ok('empty playbook');

  r = await call(token, 'propose_update', { action: 'create', key: 'tech-stack.backend', domain: 'tech-stack', title: 'Backend', decision: 'Supabase Postgres with RLS.', rationale: 'Free tier, auth included.', alternatives: [{ option: 'Firebase', reason: 'lock-in' }], tags: ['backend', 'database'], summary: 'Use Supabase as the backend' });
  assert.ok(!r.isError, r.text);
  const p1 = r.text.match(/id `([0-9a-f-]{36})`/)[1];
  ok('proposed a standard');

  r = await call(token, 'list_proposals');
  assert.match(r.text, new RegExp(p1));
  r = await call(token, 'review_proposal', { proposal_id: p1, approve: true, note: 'yes' });
  assert.match(r.text, /tech-stack.backend` is now v1/, r.text);
  ok('approved it');

  await call(token, 'propose_update', { action: 'create', key: 'tokens.naming', domain: 'tokens', title: 'Token naming', decision: 'bb.group.role.variant.state', summary: 'Token naming scheme' }).then(async (x) => {
    await call(token, 'review_proposal', { proposal_id: x.text.match(/id `([0-9a-f-]{36})`/)[1], approve: true });
  });

  r = await call(token, 'start_new_product', { name: 'Atlas' });
  assert.match(r.text, /inherits 2 active standards/, r.text);
  ok('started product Atlas, inherits 2 standards');

  r = await call(token, 'propose_update', { action: 'create', key: 'tech-stack.backend', product: 'atlas', title: 'Backend', decision: 'Cloudflare D1.', rationale: 'Edge-only app.', summary: 'Atlas uses D1' });
  assert.match(r.text, /overrides the standard/, r.text);
  await call(token, 'review_proposal', { proposal_id: r.text.match(/id `([0-9a-f-]{36})`/)[1], approve: true });
  r = await call(token, 'propose_update', { action: 'create', key: 'tokens.naming', product: 'atlas', override_mode: 'exclude', rationale: 'No design system in Atlas.', summary: 'Atlas skips tokens' });
  assert.ok(!r.isError, r.text);
  await call(token, 'review_proposal', { proposal_id: r.text.match(/id `([0-9a-f-]{36})`/)[1], approve: true });
  ok('Atlas override + exclusion approved');

  r = await call(token, 'get_playbook', { product: 'atlas' });
  assert.match(r.text, /tech-stack.backend\*\* v1 \[override\]: Backend. Cloudflare D1/);
  assert.doesNotMatch(r.text, /tokens.naming/);
  ok('get_playbook(product) shows the merged view');

  r = await call(token, 'get_decision', { key: 'tech-stack.backend', product: 'atlas' });
  assert.match(r.text, /Atlas overrides this standard/);
  assert.match(r.text, /Firebase: lock-in/);
  ok('get_decision shows override and standard');

  r = await call(token, 'search', { query: 'supabase rls' });
  assert.match(r.text, /1 match/, r.text);
  r = await call(token, 'search', { query: 'database' });
  assert.match(r.text, /tech-stack.backend/, r.text);
  ok('search by words and tag');

  // stale proposal: two updates on v1, approve one, the other must refuse
  const a = await call(token, 'propose_update', { action: 'update', key: 'tech-stack.backend', rationale: 'Free tier, auth and RLS included.', summary: 'Sharper rationale' });
  const b = await call(token, 'propose_update', { action: 'update', key: 'tech-stack.backend', title: 'Backend platform', summary: 'Rename' });
  await call(token, 'review_proposal', { proposal_id: a.text.match(/id `([0-9a-f-]{36})`/)[1], approve: true });
  r = await call(token, 'list_proposals');
  assert.match(r.text, /stale/);
  r = await call(token, 'review_proposal', { proposal_id: b.text.match(/id `([0-9a-f-]{36})`/)[1], approve: true });
  assert.ok(r.isError && /proposal was based on 1/.test(r.text), r.text);
  r = await call(token, 'review_proposal', { proposal_id: b.text.match(/id `([0-9a-f-]{36})`/)[1], approve: false, note: 'stale' });
  assert.match(r.text, /Rejected/);
  r = await call(token, 'get_decision', { key: 'tech-stack.backend' });
  assert.match(r.text, /v2 update/);
  ok('stale proposal refused, history shows v2');

  r = await call(token, 'get_decision', { key: 'nope.nothing' });
  assert.ok(r.isError);
  r = await call(token, 'start_new_product', { name: 'Atlas' });
  assert.ok(r.isError && /already have/.test(r.text));
  ok('errors come back as tool errors');

  // refresh: new access token works, old refresh token is rotated
  const ref = await refresh(client, tokens.refresh_token);
  assert.equal(ref.status, 200, JSON.stringify(ref.body));
  token = ref.body.access_token;
  r = await call(token, 'get_playbook');
  assert.match(r.text, /Atlas/);
  ok('refresh_token grant refreshes the Supabase session too');

  // RLS: another user sees nothing
  const other = await signIn('other@example.com');
  r = await call(other.tokens.access_token, 'get_playbook');
  assert.match(r.text, /No active decisions yet/);
  assert.match(r.text, /Products: none yet/);
  r = await call(other.tokens.access_token, 'list_proposals', { status: 'approved' });
  assert.match(r.text, /No approved proposals/);
  ok('a second user sees none of the first user\'s playbook');

  console.log('\nall e2e checks passed');
}
