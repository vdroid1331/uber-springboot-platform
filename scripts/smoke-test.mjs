#!/usr/bin/env node
// Walks through signup, approval, a ride and a review through the gateway, then checks every role against every endpoint.
// Usage: node scripts/smoke-test.mjs [--json results.json]
// Works the same whether the services run directly or in containers. Adds a few test accounts on each run.
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const gateway = 'http://localhost:8080', eureka = 'http://localhost:8761', mailbox = 'http://localhost:8025';
const origins = { rider: 'http://localhost:5173', driver: 'http://localhost:5174', admin: 'http://localhost:5175' };
const socketPort = process.env.SOCKET_PORT || readFileSync(new URL('../infra/.env', import.meta.url), 'utf8').match(/^SOCKET_PORT=(\d+)/m)?.[1] || 3002;
const run = Date.now(), password = `pw-${run}`;
const results = {};
let failed = 0;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const expect = (ok, what) => { if (!ok) throw new Error(what); };
const until = async (fn, what, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const v = await fn(); if (v) return v; }
  throw new Error(`timed out: ${what}`);
};
async function check(name, fn) {
  try { const v = await fn(); results[name] = v; console.log(`PASS  ${name}  ${JSON.stringify(v)}`); }
  catch (e) { failed++; results[name] = `FAIL ${e.cause?.code ?? e.message}`; console.log(`FAIL  ${name}  ${e.cause?.code ?? e.message}`); }
}

/** Behaves like one browser with one of the web apps open. */
class Browser {
  cookies = {};
  constructor(app) { this.app = app; }
  async send(method, path, body, headers = {}) {
    const res = await fetch(`${gateway}/${this.app}${path}`, { method, signal: AbortSignal.timeout(20000), body: body && JSON.stringify(body),
      headers: { origin: origins[this.app], cookie: this.cookieHeader(), 'x-csrf-token': this.cookies[`${this.app}_csrf`] ?? '', ...(body ? { 'content-type': 'application/json' } : {}), ...headers } });
    for (const c of res.headers.getSetCookie()) { const [pair] = c.split(';'), i = pair.indexOf('='); const v = pair.slice(i + 1); if (v) this.cookies[pair.slice(0, i)] = v; else delete this.cookies[pair.slice(0, i)]; }
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text, headers: res.headers };
  }
  cookieHeader() { return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '); }
  async signUp(name) {
    await this.send('GET', '/api/v1/auth/me'); // sets the CSRF cookie
    this.email = `smoke-${name}-${run}@example.com`;
    const r = await this.send('POST', `/api/v1/auth/signup/${this.app === 'driver' ? 'driver' : 'rider'}`,
      { email: this.email, password, name: `Smoke ${name}`, phoneNumber: `+91${String(run).slice(-8)}${String(Browser.next = (Browser.next ?? 10) + 1)}` });
    expect(r.status === 201, `signup status ${r.status} ${r.text}`); this.id = r.json.id; return r;
  }
  signIn(pw = password) { return this.send('POST', '/api/v1/auth/signin', { email: this.email, password: pw }); }
}

/** STOMP over a WebSocket, with the browser's cookies. */
async function stomp(browser) {
  const ws = new WebSocket(`${gateway.replace('http', 'ws')}/${browser.app}/ws`, { headers: { cookie: browser.cookieHeader(), origin: origins[browser.app] } });
  const frames = []; let closed = false;
  ws.onmessage = m => frames.push(String(m.data)); ws.onclose = ws.onerror = () => { closed = true; };
  const send = (cmd, headers, body = '') => ws.send(`${cmd}\n${Object.entries(headers).map(([k, v]) => `${k}:${v}`).join('\n')}\n\n${body}\0`);
  ws.onopen = () => send('CONNECT', { 'accept-version': '1.2', host: 'localhost', 'heart-beat': '0,0' });
  await until(() => closed || frames.some(f => f.startsWith('CONNECTED')), 'WebSocket connection');
  return { frames, send, refused: closed, close: () => ws.close(),
    offers: () => frames.filter(f => f.startsWith('MESSAGE')).map(f => JSON.parse(f.slice(f.indexOf('\n\n') + 2).replace(/\0[\s\S]*$/, ''))) };
}

const totp = (secret, step = Math.floor(Date.now() / 30000)) => {
  const bits = [...secret].map(c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)))).update(counter).digest();
  return String((h.readUInt32BE(h.at(-1) & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
};
/** Test staff can only be made in the database. Their roles are removed again at the end. */
const sql = q => execFileSync('docker', ['exec', '-i', 'uber-infra-mysql-1', 'sh', '-c', 'MYSQL_PWD=$MYSQL_ROOT_PASSWORD mysql -uroot uber_auth'], { input: q });
const staffIds = [];
async function staff(role) {
  const signup = new Browser('rider'); await signup.signUp(role.toLowerCase());
  staffIds.push(signup.id);
  sql(`update user_role set role = '${role}' where user_id = ${Number(signup.id)};`);
  const b = new Browser('admin'); b.email = signup.email; b.id = signup.id;
  await b.send('GET', '/api/v1/auth/me');
  const first = await b.signIn();
  expect(first.json?.next === 'SET_UP_TOTP' && !b.cookies.admin_access, `first step ${first.status} ${first.text}`);
  const done = await b.send('POST', '/api/v1/auth/signin/totp', { challenge: first.json.challenge, code: totp(first.json.totpSecret) });
  expect(done.status === 200 && done.json.recoveryCodes.length === 10 && b.cookies.admin_access, `second step ${done.status} ${done.text}`);
  return b;
}

const rider = new Browser('rider'), stranger = new Browser('rider'), driver = new Browser('driver'), driver2 = new Browser('driver'), pending = new Browser('driver');
const nobody = new Browser('rider');
let ops, finance, support, bookingId, reviewId;
const point = { latitude: 10 + (run % 60000) / 1000, longitude: 20 + (run % 90000) / 1000 }; // away from drivers of earlier runs
const trip = { startLocation: point, endLocation: { latitude: point.latitude + 0.1, longitude: point.longitude } };

await check('every service is in Eureka', async () => {
  const wanted = ['LOCATIONSERVICE', 'UBERAUTHSERVICE', 'UBERBOOKINGSERVICE', 'UBERENTITYSERVICE', 'UBERGATEWAY', 'UBERREVIEWSERVICE', 'UBERSOCKETSERVER'];
  await until(async () => {
    const r = await (await fetch(`${eureka}/eureka/apps`, { headers: { accept: 'application/json' } })).json();
    const names = [].concat(r.applications?.application ?? []).map(a => a.name);
    return wanted.every(n => names.includes(n));
  }, 'registrations', 40000);
  await sleep(6000); // services refresh their copy of the list every 5 seconds
  return wanted.length;
});
await check('signup and sign in; tokens only in HttpOnly cookies', async () => {
  await rider.signUp('rider');
  expect((await rider.signIn('wrong-password')).status === 401, 'wrong password accepted');
  const r = await rider.signIn(); expect(r.status === 200, `status ${r.status}`);
  const set = r.headers.getSetCookie(); expect(set.length === 2 && set.every(c => /HttpOnly/.test(c)), 'cookies');
  expect(!r.text.includes(rider.cookies.rider_access), 'token in body');
  for (const b of [stranger, driver, driver2, pending]) { await b.signUp(`${b.app}${Math.random().toString(36).slice(2, 6)}`); expect((await b.signIn()).status === 200, 'sign in'); }
  return { status: r.status };
});
await check('signup event creates the profile through Kafka', async () => {
  const p = await until(async () => { const r = await rider.send('GET', '/api/v1/riders/me'); return r.status === 200 && r.json; }, 'rider profile', 30000);
  for (const d of [driver, driver2, pending]) await until(async () => (await d.send('GET', '/api/v1/drivers/me')).status === 200, 'driver profile');
  expect(p.id === rider.id && p.name === 'Smoke rider', JSON.stringify(p)); return { status: 200 };
});
await check('email link arrives and works once', async () => {
  const token = await until(async () => {
    const found = await (await fetch(`${mailbox}/api/v1/search?query=${encodeURIComponent(`to:${rider.email}`)}`)).json();
    if (!found.messages?.length) return null;
    const mail = await (await fetch(`${mailbox}/api/v1/message/${found.messages[0].ID}`)).json();
    return mail.Text.match(/#token=(\S+)/)?.[1];
  }, 'email');
  const first = await rider.send('POST', '/api/v1/auth/email/verify', { token }), again = await rider.send('POST', '/api/v1/auth/email/verify', { token });
  expect(first.status === 204 && again.status === 400, `${first.status}, then ${again.status}`);
  expect((await rider.send('GET', '/api/v1/auth/me')).json.emailVerified, 'not verified'); return { first: 204, again: 400 };
});
await check('staff sign in with a second factor', async () => {
  [ops, finance, support] = [await staff('OPS_MANAGER'), await staff('FINANCE'), await staff('SUPPORT_AGENT')];
  const me = (await ops.send('GET', '/api/v1/auth/me')).json;
  expect(me.permissions.includes('driver:approve') && !me.permissions.includes('refund:approve'), JSON.stringify(me)); return { permissions: me.permissions.length };
});
await check('drivers add a licence and car, and staff approve them', async () => {
  for (const d of [driver, driver2, pending]) {
    const r = await d.send('PUT', '/api/v1/drivers/me', { name: 'Smoke Driver', licenseNumber: `SMOKE-${d.id}`, car: { plateNumber: `P-${d.id}`, brand: 'Tata', model: 'Nexon', carType: 'SUV', color: 'Blue' } });
    expect(r.status === 200 && r.json.approvalStatus === 'PENDING', `${r.status} ${r.text}`);
  }
  for (const d of [driver, driver2]) expect((await ops.send('PUT', `/api/v1/drivers/${d.id}/approval`, { status: 'APPROVED' })).json?.approvalStatus === 'APPROVED', 'approval');
  return { approved: 2, pending: 1 };
});
await check('book, offer over WebSocket, one declines, an unapproved driver fails, another gets it', async () => {
  const sockets = {};
  for (const [name, d] of Object.entries({ driver, driver2, pending })) {
    expect((await d.send('POST', '/api/location/drivers', point)).status === 201, 'location');
    sockets[name] = await stomp(d); expect(!sockets[name].refused, 'socket refused');
    sockets[name].send('SUBSCRIBE', { id: 's1', destination: '/user/queue/ride-offers' });
  }
  try {
    await sleep(500);
    const b = await rider.send('POST', '/api/v1/booking', trip); expect(b.status === 201 && b.json.riderId === rider.id, `booking ${b.status} ${b.text}`); bookingId = b.json.bookingId;
    for (const s of Object.values(sockets)) await until(() => s.offers().some(o => o.bookingId === bookingId), 'ride offer');
    expect(JSON.stringify(sockets.driver.offers()[0]) === `{"bookingId":${bookingId}}`, 'the offer says too much');
    const answer = (name, response) => sockets[name].send('SEND', { destination: '/app/rideResponse', 'content-type': 'application/json' }, JSON.stringify({ response, bookingId }));
    const booking = async () => (await rider.send('GET', `/api/v1/booking/${bookingId}`)).json;
    answer('driver2', false); answer('pending', true); await sleep(1500);
    expect((await booking()).driverId === null, 'the wrong driver was assigned');
    answer('driver', true);
    const done = await until(async () => { const v = await booking(); return v.driverId && v; }, 'driver assignment');
    expect(done.driverId === driver.id && done.bookingStatus === 'SCHEDULED', JSON.stringify(done)); return { final: done.bookingStatus };
  } finally { Object.values(sockets).forEach(s => s.close()); }
});
await check('WebSocket needs a token, and riders cannot listen to offers', async () => {
  expect((await stomp(new Browser('driver'))).refused, 'connected without a token');
  const s = await stomp(rider); s.send('SUBSCRIBE', { id: '1', destination: '/user/queue/ride-offers' });
  await until(() => s.frames.some(f => f.startsWith('ERROR')), 'refusal'); s.close(); return 'refused';
});
await check('create and read review', async () => {
  const c = await rider.send('POST', '/api/v1/reviews', { content: 'Good ride', rating: 4.5, bookingId }); expect(c.status === 201, `create ${c.status} ${c.text}`); reviewId = c.json.id;
  const g = await rider.send('GET', `/api/v1/reviews/${reviewId}`); expect(g.status === 200 && g.json.rating === 4.5, `read ${g.status}`); return { create: c.status, read: g.status };
});
await check('role by endpoint matrix', async () => {
  const who = { none: nobody, rider, stranger, driver, driver2, support, ops, finance };
  await nobody.send('GET', '/api/v1/auth/me');
  const approve = { status: 'APPROVED' }, review = { content: 'x', rating: 1 };
  const rows = [ // columns in the order of "who"; 404 hides that something exists
    ['GET', '/api/v1/auth/me', null, [401, 200, 200, 200, 200, 200, 200, 200]],
    ['GET', '/api/v1/auth/sessions', null, [401, 200, 200, 200, 200, 200, 200, 200]],
    ['GET', '/api/v1/riders/me', null, [401, 200, 200, 403, 403, 403, 403, 403]],
    ['GET', '/api/v1/drivers/me', null, [401, 403, 403, 200, 200, 403, 403, 403]],
    ['GET', `/api/v1/riders/${rider.id}`, null, [401, 403, 403, 403, 403, 200, 200, 403]],
    ['GET', `/api/v1/drivers/${driver.id}`, null, [401, 403, 403, 403, 403, 403, 200, 403]],
    ['PUT', `/api/v1/drivers/${driver.id}/approval`, approve, [401, 403, 403, 403, 403, 403, 200, 403]],
    ['GET', `/api/v1/booking/${bookingId}`, null, [401, 200, 404, 200, 404, 200, 200, 200]],
    ['POST', '/api/v1/booking', trip, [401, 201, 201, 403, 403, 403, 403, 403]],
    ['PUT', `/api/v1/booking/${bookingId}/driver`, { driverId: driver.id }, [401, 403, 403, 403, 403, 403, 403, 403]],
    ['GET', '/api/v1/reviews', null, [401, 200, 200, 403, 403, 403, 200, 403]],
    ['GET', `/api/v1/reviews/${reviewId}`, null, [401, 200, 404, 403, 403, 403, 200, 403]],
    ['PUT', `/api/v1/reviews/${reviewId}`, review, [401, 200, 404, 403, 403, 403, 403, 403]],
    ['POST', '/api/v1/reviews', { ...review, bookingId }, [401, 409, 422, 403, 403, 403, 403, 403]],
    ['POST', '/api/location/drivers', point, [401, 404, 404, 201, 201, 404, 404, 404]],
    ['POST', '/api/location/nearby/drivers', point, [401, 404, 404, 404, 404, 404, 404, 404]],
    ['POST', '/internal/token', {}, [401, 404, 404, 404, 404, 404, 404, 404]],
  ];
  const wrong = [];
  await Promise.all(Object.entries(who).map(async ([name, browser], i) => {
    for (const [method, path, body, statuses] of rows) {
      const r = await browser.send(method, path, body);
      if (r.status !== statuses[i]) wrong.push(`${name} ${method} ${path}: ${r.status} instead of ${statuses[i]}`);
    }
  }));
  expect(!wrong.length, wrong.join('; ')); return { checks: rows.length * Object.keys(who).length };
});
await check('changes from another site are refused', async () => {
  const site = await rider.send('POST', '/api/v1/booking', trip, { origin: 'https://evil.example' }), token = await rider.send('POST', '/api/v1/booking', trip, { 'x-csrf-token': 'wrong' });
  expect(site.status === 403 && token.status === 403, `${site.status}, ${token.status}`); return { origin: 403, csrf: 403 };
});
await check('services refuse calls that skip the gateway', async () => {
  const seen = {};
  for (const [name, port, path] of [['auth', 7475, '/api/v1/auth/me'], ['entity', 7476, '/api/v1/riders/1'], ['booking', 8001, '/api/v1/booking/1'], ['review', 7474, '/api/v1/reviews'], ['location', 7777, '/api/location/nearby/drivers'], ['socket', socketPort, '/ws']]) {
    seen[name] = await fetch(`http://localhost:${port}${path}`).then(r => r.status, () => 'unreachable');
    expect([401, 'unreachable'].includes(seen[name]), `${name}: ${seen[name]}`);
  }
  return seen;
});
await check('refresh, reuse of an old token, and sign out', async () => {
  const old = rider.cookies.rider_refresh;
  expect((await rider.send('POST', '/api/v1/auth/refresh')).status === 204 && rider.cookies.rider_refresh !== old, 'refresh');
  await sleep(10500); // within 10 seconds it could be a second tab
  const thief = new Browser('rider'); await thief.send('GET', '/api/v1/auth/me'); thief.cookies.rider_refresh = old;
  expect((await thief.send('POST', '/api/v1/auth/refresh')).status === 401, 'old token accepted');
  expect((await rider.send('POST', '/api/v1/auth/refresh')).status === 401, 'session survived');
  expect((await stranger.send('POST', '/api/v1/auth/signout')).status === 204 && !stranger.cookies.rider_access, 'sign out');
  return 'session ended';
});
await check('errors use ProblemDetail', async () => {
  const r = await driver.send('GET', '/api/v1/booking/999999999');
  expect(r.status === 404 && r.headers.get('content-type').includes('problem+json'), `status ${r.status}`); return { status: r.status };
});
if (staffIds.length) sql(`delete from user_role where user_id in (${staffIds.map(Number).join()}); update user_session set revoked_at = utc_timestamp(6) where user_id in (${staffIds.map(Number).join()});`);

const out = process.argv.indexOf('--json');
if (out > 0) writeFileSync(process.argv[out + 1], JSON.stringify(results, null, 2));
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
