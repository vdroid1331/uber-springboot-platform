#!/usr/bin/env node
// Walks through signup, approval, a ride, its payment, a refund and ratings through the gateway, then checks every role against every endpoint.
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
    const res = await fetch(`${gateway}/${this.app}${path}`, { method, signal: AbortSignal.timeout(20000), body: body instanceof FormData ? body : body && JSON.stringify(body),
      headers: { origin: origins[this.app], cookie: this.cookieHeader(), 'x-csrf-token': this.cookies[`${this.app}_csrf`] ?? '', ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...headers } });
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
  /** Asks for prices, then books with the one for an SUV. */
  async book(trip, paymentMethod = 'ONLINE') {
    const q = await this.send('POST', '/api/v1/booking/quotes', trip); expect(q.status === 200 && q.json.length === 5, `quotes ${q.status} ${q.text}`);
    const quote = q.json.find(x => x.carType === 'SUV');
    const b = await this.send('POST', '/api/v1/booking', { quoteId: quote.quoteId, paymentMethod }); b.quote = quote; return b;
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
    subscribe: (...queues) => queues.forEach(q => send('SUBSCRIBE', { id: q, destination: `/user/queue/${q}` })),
    say: (destination, body) => send('SEND', { destination: `/app/${destination}`, 'content-type': 'application/json' }, JSON.stringify(body)),
    got: queue => frames.filter(f => f.startsWith('MESSAGE') && f.includes(`destination:/user/queue/${queue}\n`)).map(f => JSON.parse(f.slice(f.indexOf('\n\n') + 2).replace(/\0[\s\S]*$/, ''))) };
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

let driver = new Browser('driver'), driver2 = new Browser('driver'); // after the ride, "driver" is the one who got it
const rider = new Browser('rider'), stranger = new Browser('rider'), loner = new Browser('rider'), pending = new Browser('driver');
const nobody = new Browser('rider');
let ops, finance, support, bookingId, reviewId, fare;
const point = { latitude: 10 + (run % 60000) / 1000, longitude: 20 + (run % 90000) / 1000 }; // away from drivers of earlier runs
const trip = { startLocation: point, endLocation: { latitude: point.latitude + 0.02, longitude: point.longitude } };

await check('every service is in Eureka', async () => {
  const wanted = ['LOCATIONSERVICE', 'UBERAUTHSERVICE', 'UBERBOOKINGSERVICE', 'UBERENTITYSERVICE', 'UBERGATEWAY', 'UBERPAYMENTSERVICE', 'UBERREVIEWSERVICE', 'UBERSOCKETSERVER'];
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
  for (const b of [stranger, loner, driver, driver2, pending]) { await b.signUp(`${b.app}${Math.random().toString(36).slice(2, 6)}`); expect((await b.signIn()).status === 200, 'sign in'); }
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
await check('drivers add a licence, car and documents, and staff approve them', async () => {
  for (const d of [driver, driver2, pending]) {
    const r = await d.send('PUT', '/api/v1/drivers/me', { name: 'Smoke Driver', licenseNumber: `SMOKE-${d.id}`, car: { plateNumber: `P-${d.id}`, brand: 'Tata', model: 'Nexon', carType: 'SUV', color: 'Blue' } });
    expect(r.status === 200 && r.json.approvalStatus === 'PENDING', `${r.status} ${r.text}`);
  }
  const upload = (d, type, text) => { const form = new FormData(); form.set('expiresOn', `${new Date().getFullYear() + 2}-01-31`); form.set('file', new Blob([text]), 'x.pdf'); return d.send('PUT', `/api/v1/drivers/me/documents/${type}`, form); };
  expect((await upload(driver, 'LICENCE', '<html>')).status === 415, 'a web page was accepted as a document');
  for (const d of [driver, driver2]) for (const type of ['LICENCE', 'VEHICLE_REGISTRATION', 'INSURANCE']) { const r = await upload(d, type, `%PDF-1.7 ${type}`); expect(r.status === 200, `upload ${r.status} ${r.text}`); }
  const file = await ops.send('GET', `/api/v1/drivers/${driver.id}/documents/LICENCE/file`); expect(file.text === '%PDF-1.7 LICENCE' && file.headers.get('content-disposition').startsWith('attachment'), 'download');
  expect((await ops.send('PUT', `/api/v1/drivers/${pending.id}/approval`, { status: 'APPROVED' })).status === 422, 'approved without documents');
  for (const d of [driver, driver2]) expect((await ops.send('PUT', `/api/v1/drivers/${d.id}/approval`, { status: 'APPROVED' })).json?.approvalStatus === 'APPROVED', 'approval');
  return { approved: 2, pending: 1 };
});
let lonely; // a ride where no driver is near, checked at the end because it takes 45 seconds
const live = {};
await check('approved drivers go online', async () => {
  lonely = (await loner.book({ startLocation: { latitude: -50, longitude: -140 }, endLocation: { latitude: -50.1, longitude: -140 } })).json.bookingId;
  for (const d of [driver, driver2]) await until(async () => (await d.send('PUT', '/api/location/drivers/me/online', point)).status === 204, 'going online');
  const refused = await pending.send('PUT', '/api/location/drivers/me/online', point); expect(refused.status === 403, `unapproved driver ${refused.status}`);
  for (const [name, b] of Object.entries({ rider, driver, driver2, pending })) { live[name] = await stomp(b); expect(!live[name].refused, `${name} was refused`); }
  for (const d of ['driver', 'driver2', 'pending']) live[d].subscribe('ride-offers', 'ride-status');
  live.rider.subscribe('ride-status', 'driver-location'); await sleep(500); return { online: 2, unapproved: 403 };
});
await check('two drivers accept at the same moment: one gets the ride, the other is told', async () => {
  const b = await rider.book(trip);
  expect(b.status === 201 && b.json.bookingStatus === 'REQUESTED', `booking ${b.status} ${b.text}`); bookingId = b.json.bookingId; fare = b.quote.fare.totalPaise;
  expect((await rider.book(trip)).status === 409, 'a second ride at the same time');
  const both = ['driver', 'driver2'], offers = d => live[d].got('ride-offers').filter(o => o.bookingId === bookingId);
  for (const d of both) await until(() => offers(d).some(o => o.open), 'ride offer');
  expect(Object.keys(offers('driver')[0]).sort().join() === 'bookingId,destination,expiresAt,farePaise,open,pickup', 'the offer says too much');
  live.pending.say('rideResponse', { response: true, bookingId }); // was not asked
  const start = Date.now(); for (const d of both) live[d].say('rideResponse', { response: true, bookingId });
  const status = who => live[who].got('ride-status').filter(m => m.bookingId === bookingId && m.status === 'DRIVER_ASSIGNED');
  const seen = await until(() => status('rider')[0], 'live status for the rider'), ms = Date.now() - start;
  const winner = both.find(d => { const x = d === 'driver' ? driver : driver2; return x.id === seen.driverId; }), loser = both.find(d => d !== winner);
  expect(winner, `assigned to ${seen.driverId}`);
  await until(() => status(winner).length && offers(loser).some(o => !o.open), 'news for both drivers'); await sleep(500);
  expect(status('rider').length === 1 && status(loser).length === 0 && offers(winner).every(o => o.open), 'more than one winner');
  if (winner === 'driver2') { [driver, driver2] = [driver2, driver]; [live.driver, live.driver2] = [live.driver2, live.driver]; }
  return { riderToldAfterMs: ms };
});
await check('the rider sees the car move, live', async () => {
  const next = { latitude: point.latitude + 0.001, longitude: point.longitude }; live.driver.say('position', next); live.driver2.say('position', point);
  const m = await until(() => live.rider.got('driver-location')[0], 'position'); await sleep(300);
  expect(m.bookingId === bookingId && m.position.latitude === next.latitude && live.rider.got('driver-location').length === 1 && Date.parse(m.arrivesAt) > Date.now() - 5000, JSON.stringify(m)); return 'moved';
});
await check('a busy driver gets no offers', async () => {
  const other = (await stranger.book(trip)).json.bookingId, has = d => live[d].got('ride-offers').some(o => o.bookingId === other);
  await until(() => has('driver2'), 'offer for the free driver'); await sleep(500); expect(!has('driver'), 'the busy driver was asked');
  const c = await stranger.send('POST', `/api/v1/booking/${other}/cancel`, { reason: 'CHANGED_PLANS' }); expect(c.status === 200 && c.json.cancellationFeePaise === 0, `cancel ${c.status} ${c.text}`);
  await until(() => live.driver2.got('ride-offers').some(o => o.bookingId === other && !o.open), 'closed offer'); return 'only the free one';
});
await check('after a reconnect the rider loads the ride, then follows it live to the end', async () => {
  live.rider.close(); expect((await driver.send('PUT', `/api/v1/booking/${bookingId}/status`, { status: 'CAB_ARRIVED' })).status === 200, 'arrived'); // the rider misses this
  const again = await stomp(rider); again.subscribe('ride-status'); await sleep(500);
  const now = (await rider.send('GET', '/api/v1/booking/current')).json; expect(now.bookingId === bookingId && now.bookingStatus === 'CAB_ARRIVED' && now.revision === 3, JSON.stringify(now));
  expect((await driver.send('PUT', `/api/v1/booking/${bookingId}/status`, { status: 'COMPLETED' })).status === 409, 'skipped a step');
  expect(/^\d{4}$/.test(now.startCode) && !(await driver.send('GET', '/api/v1/booking/current')).json.startCode, 'start code');
  const code = startCode => driver.send('PUT', `/api/v1/booking/${bookingId}/status`, { status: 'IN_RIDE', startCode });
  expect((await code(now.startCode === '0000' ? '1111' : '0000')).status === 422 && (await code(now.startCode)).status === 200, 'start');
  expect((await driver.send('PUT', `/api/v1/booking/${bookingId}/status`, { status: 'COMPLETED' })).status === 200, 'complete');
  const seen = await until(() => { const m = again.got('ride-status').map(x => `${x.status} ${x.revision}`); return m.length >= 2 && m; }, 'live statuses');
  expect(seen.join() === 'IN_RIDE 4,COMPLETED 5', seen.join()); expect((await rider.send('GET', '/api/v1/booking/current')).status === 204, 'still open');
  again.close(); return seen;
});
await check('WebSocket needs a token, and riders cannot listen to offers', async () => {
  expect((await stomp(new Browser('driver'))).refused, 'connected without a token');
  const s = await stomp(rider); s.subscribe('ride-offers');
  await until(() => s.frames.some(f => f.startsWith('ERROR')), 'refusal'); s.close(); return 'refused';
});
await check('a double tap pays once, and an unpaid rider cannot book', async () => {
  const path = `/api/v1/payments/bookings/${bookingId}`, app = await stomp(rider); app.subscribe('payment-status');
  const due = await until(async () => { const r = await rider.send('GET', path); return r.status === 200 && r.json; }, 'the payment'); expect(due.amountPaise === fare && due.status === 'PENDING', JSON.stringify(due));
  expect((await rider.book(trip)).status === 409, 'booked without paying');
  const tap = key => rider.send('POST', `${path}/orders`, {}, { 'idempotency-key': key }), orders = await Promise.all(['a', 'a', 'b'].map(tap));
  expect(orders.every(o => o.status === 200) && new Set(orders.map(o => o.json.orderId)).size === 1, orders.map(o => `${o.status} ${o.text}`).join());
  const start = Date.now(), checkout = who => who.send('POST', `/api/v1/payments/mock-checkout/${orders[0].json.orderId}`, { outcome: 'SUCCEED' });
  expect((await checkout(stranger)).status === 404, 'someone else paid');
  const both = await Promise.all([checkout(rider), checkout(rider)]); expect(both.map(r => r.status).sort().join() === '202,409', both.map(r => r.status).join());
  await until(() => app.got('payment-status').some(p => p.bookingId === bookingId && p.status === 'PAID'), 'live payment status'); const ms = Date.now() - start; app.close();
  const receipt = await until(async () => { const r = (await rider.send('GET', `/api/v1/booking/${bookingId}/receipt`)).json; return r.paymentStatus === 'PAID' && r; }, 'the receipt');
  expect(receipt.fare.totalPaise === fare && receipt.history.length === 5, JSON.stringify(receipt)); return { paise: fare, riderToldAfterMs: ms };
});
await check('support asks for a refund, finance approves it, and the books balance', async () => {
  const before = (await driver.send('GET', '/api/v1/payments/earnings')).json.earnedPaise; expect(before === fare - Math.round(fare / 5), `earned ${before} of ${fare}`);
  const ask = () => support.send('POST', `/api/v1/payments/bookings/${bookingId}/refunds`, { amountPaise: 1000, reason: 'Smoke test' }, { 'idempotency-key': 'r' });
  const [one, two] = [await ask(), await ask()]; expect(one.status === 201 && one.json.id === two.json.id, `${one.status} ${one.text}`);
  expect((await support.send('POST', `/api/v1/payments/refunds/${one.json.id}/approve`)).status === 403, 'support approved it');
  const done = await finance.send('POST', `/api/v1/payments/refunds/${one.json.id}/approve`); expect(done.json?.status === 'DONE', `${done.status} ${done.text}`);
  const after = (await driver.send('GET', '/api/v1/payments/earnings')).json.earnedPaise; expect(before - after === 800, `${before} then ${after}`);
  expect((await finance.send('GET', '/api/v1/payments/ledger')).json.balanced === true, 'ledger'); return 'balanced';
});
await check('both sides rate each other, and the profiles show it', async () => {
  const c = await rider.send('POST', '/api/v1/reviews', { content: 'Good ride', rating: 4.5, bookingId }); expect(c.status === 201, `create ${c.status} ${c.text}`); reviewId = c.json.id;
  const g = await rider.send('GET', `/api/v1/reviews/${reviewId}`); expect(g.status === 200 && g.json.rating === 4.5, `read ${g.status}`);
  expect((await driver.send('POST', '/api/v1/reviews', { rating: 5, bookingId })).status === 201, 'review by the driver');
  await until(async () => (await driver.send('GET', '/api/v1/drivers/me')).json.rating === 4.5 && (await rider.send('GET', '/api/v1/riders/me')).json.rating === 5, 'the averages'); return { create: c.status, read: g.status };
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
    ['GET', `/api/v1/booking/${bookingId}/receipt`, null, [401, 200, 404, 200, 404, 200, 200, 200]],
    ['GET', '/api/v1/booking', null, [401, 200, 200, 200, 200, 200, 200, 200]],
    ['POST', '/api/v1/booking/quotes', trip, [401, 200, 200, 403, 403, 403, 403, 403]],
    ['POST', '/api/v1/booking', { quoteId: 1, paymentMethod: 'CASH' }, [401, 422, 422, 403, 403, 403, 403, 403]], // not their quote
    ['POST', `/api/v1/booking/${bookingId}/cancel`, { reason: 'UNSAFE' }, [401, 422, 404, 409, 404, 403, 403, 403]],
    ['GET', `/api/v1/drivers/${driver.id}/documents`, null, [401, 403, 403, 403, 403, 403, 200, 403]],
    ['GET', `/api/v1/drivers/${driver.id}/documents/LICENCE/file`, null, [401, 403, 403, 403, 403, 403, 200, 403]],
    ['GET', '/api/v1/drivers/me/documents', null, [401, 403, 403, 200, 200, 403, 403, 403]],
    ['GET', '/api/v1/riders/me/places', null, [401, 200, 200, 403, 403, 403, 403, 403]],
    ['PUT', '/api/v1/riders/me/places/Home', { location: point }, [401, 200, 200, 403, 403, 403, 403, 403]],
    ['GET', '/api/v1/payments', null, [401, 200, 200, 403, 403, 403, 403, 200]],
    ['GET', `/api/v1/payments/bookings/${bookingId}`, null, [401, 200, 404, 200, 404, 403, 403, 200]],
    ['POST', `/api/v1/payments/bookings/${bookingId}/orders`, {}, [401, 409, 404, 403, 403, 403, 403, 403]],
    ['POST', `/api/v1/payments/bookings/${bookingId}/cash`, null, [401, 403, 403, 409, 404, 403, 403, 403]],
    ['POST', `/api/v1/payments/bookings/${bookingId}/refunds`, { amountPaise: 1e9, reason: 'x' }, [401, 403, 403, 403, 403, 422, 422, 422]],
    ['GET', '/api/v1/payments/refunds', null, [401, 403, 403, 403, 403, 403, 403, 200]],
    ['POST', '/api/v1/payments/refunds/1/reject', null, [401, 403, 403, 403, 403, 403, 403, 0]], // finance: depends on earlier runs
    ['GET', '/api/v1/payments/earnings', null, [401, 403, 403, 200, 200, 403, 403, 403]],
    ['GET', '/api/v1/payments/ledger', null, [401, 403, 403, 403, 403, 403, 403, 200]],
    ['POST', '/webhooks/mock', {}, [401, 404, 404, 404, 404, 404, 404, 404]],
    ['POST', '/api/location/routes', { from: point, to: point }, [401, 404, 404, 404, 404, 404, 404, 404]],
    ['PUT', `/api/v1/booking/${bookingId}/status`, { status: 'COMPLETED' }, [401, 409, 404, 409, 404, 403, 403, 403]],
    ['GET', '/api/v1/reviews', null, [401, 200, 200, 200, 200, 403, 200, 403]],
    ['GET', `/api/v1/reviews/${reviewId}`, null, [401, 200, 404, 404, 404, 403, 200, 403]],
    ['PUT', `/api/v1/reviews/${reviewId}`, review, [401, 200, 404, 404, 404, 403, 403, 403]],
    ['POST', '/api/v1/reviews', { ...review, bookingId }, [401, 409, 422, 409, 422, 403, 403, 403]],
    ['PUT', '/api/location/drivers/me/online', point, [401, 404, 404, 204, 204, 404, 404, 404]],
    ['PUT', '/api/location/drivers/me/position', point, [401, 404, 404, 204, 204, 404, 404, 404]],
    ['POST', '/internal/token', {}, [401, 404, 404, 404, 404, 404, 404, 404]],
  ];
  const wrong = [];
  await Promise.all(Object.entries(who).map(async ([name, browser], i) => {
    for (const [method, path, body, statuses] of rows) {
      if (!statuses[i]) continue;
      const r = await browser.send(method, path, body, { 'idempotency-key': 'matrix' });
      if (r.status !== statuses[i]) wrong.push(`${name} ${method} ${path}: ${r.status} instead of ${statuses[i]}`);
    }
  }));
  expect(!wrong.length, wrong.join('; ')); return { checks: rows.length * Object.keys(who).length };
});
await check('changes from another site are refused', async () => {
  const site = await rider.send('POST', '/api/v1/booking/quotes', trip, { origin: 'https://evil.example' }), token = await rider.send('POST', '/api/v1/booking/quotes', trip, { 'x-csrf-token': 'wrong' });
  expect(site.status === 403 && token.status === 403, `${site.status}, ${token.status}`); return { origin: 403, csrf: 403 };
});
await check('services refuse calls that skip the gateway', async () => {
  const seen = {};
  for (const [name, port, path] of [['auth', 7475, '/api/v1/auth/me'], ['entity', 7476, '/api/v1/riders/1'], ['booking', 8001, '/api/v1/booking/1'], ['payment', 7478, '/api/v1/payments'], ['review', 7474, '/api/v1/reviews'], ['location', 7777, '/api/location/drivers/me/online'], ['socket', socketPort, '/ws']]) {
    seen[name] = await fetch(`http://localhost:${port}${path}`).then(r => r.status, () => 'unreachable');
    expect([401, 'unreachable'].includes(seen[name]), `${name}: ${seen[name]}`);
  }
  const forged = await fetch('http://localhost:7478/webhooks/mock', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mock-signature': '0'.repeat(64) }, body: '{}' }).then(r => r.status, () => 'unreachable');
  expect([401, 'unreachable'].includes(forged), `forged webhook: ${forged}`); return seen;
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
await check('no driver near: the rider is told after three attempts', async () => {
  const b = await until(async () => { const r = await ops.send('GET', `/api/v1/booking/${lonely}`); return r.json?.bookingStatus === 'NO_DRIVER_FOUND' && r.json; }, 'the end of the search', 50000);
  return b.bookingStatus;
});
Object.values(live).forEach(s => s.close());
for (const d of [driver, driver2]) await d.send('DELETE', '/api/location/drivers/me/online');
if (staffIds.length) sql(`delete from user_role where user_id in (${staffIds.map(Number).join()}); update user_session set revoked_at = utc_timestamp(6) where user_id in (${staffIds.map(Number).join()});`);

const out = process.argv.indexOf('--json');
if (out > 0) writeFileSync(process.argv[out + 1], JSON.stringify(results, null, 2));
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
