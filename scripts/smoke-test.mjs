#!/usr/bin/env node
// Walks through signup, approval, every kind of ride, payments, invoices, ratings and the work of staff through the gateway, then checks every role against every endpoint.
// Usage: node scripts/smoke-test.mjs [--json results.json]
// Works the same whether the services run directly or in containers. Adds a few test accounts on each run.
import { readFileSync, writeFileSync } from 'node:fs';
import { Browser, expect, gateway, removeStaff, sleep, staff, stomp, until } from './lib/client.mjs';

const eureka = 'http://localhost:8761', mailbox = 'http://localhost:8025';
const socketPort = process.env.SOCKET_PORT || readFileSync(new URL('../infra/.env', import.meta.url), 'utf8').match(/^SOCKET_PORT=(\d+)/m)?.[1] || 3002;
const run = Date.now();
const results = {};
let failed = 0;

async function check(name, fn) {
  try { const v = await fn(); results[name] = v; console.log(`PASS  ${name}  ${JSON.stringify(v)}`); }
  catch (e) { failed++; results[name] = `FAIL ${e.cause?.code ?? e.message}`; console.log(`FAIL  ${name}  ${e.cause?.code ?? e.message}`); }
}

let driver = new Browser('driver'), driver2 = new Browser('driver'); // after the ride, "driver" is the one who got it
const rider = new Browser('rider'), stranger = new Browser('rider'), loner = new Browser('rider'), pending = new Browser('driver');
const nobody = new Browser('rider'), guest = new Browser('rider');
const ann = new Browser('rider'), ben = new Browser('rider'), pooler = new Browser('driver'); // for the special rides
let ops, finance, support, boss, bookingId, reviewId, fare;
const point = { latitude: 10 + (run % 60000) / 1000, longitude: 20 + (run % 90000) / 1000 }; // away from drivers of earlier runs
const trip = { startLocation: point, endLocation: { latitude: point.latitude + 0.02, longitude: point.longitude } };

await check('every service is in Eureka', async () => {
  const wanted = ['LOCATIONSERVICE', 'UBERADMINSERVICE', 'UBERAUTHSERVICE', 'UBERBOOKINGSERVICE', 'UBERENTITYSERVICE', 'UBERGATEWAY', 'UBERPAYMENTSERVICE', 'UBERREVIEWSERVICE', 'UBERSOCKETSERVER', 'UBERSUPPORTSERVICE'];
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
  for (const b of [stranger, loner, guest, ann, ben, driver, driver2, pending, pooler]) { await b.signUp(`${b.app}${Math.random().toString(36).slice(2, 6)}`); expect((await b.signIn()).status === 200, 'sign in'); }
  return { status: r.status };
});
await check('signup event creates the profile through Kafka', async () => {
  const p = await until(async () => { const r = await rider.send('GET', '/api/v1/riders/me'); return r.status === 200 && r.json; }, 'rider profile', 30000);
  for (const d of [driver, driver2, pending, pooler]) await until(async () => (await d.send('GET', '/api/v1/drivers/me')).status === 200, 'driver profile');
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
  [ops, finance, support, boss] = [await staff('OPS_MANAGER'), await staff('FINANCE'), await staff('SUPPORT_AGENT'), await staff('SUPER_ADMIN')];
  const me = (await ops.send('GET', '/api/v1/auth/me')).json;
  expect(me.permissions.includes('driver:approve') && !me.permissions.includes('refund:approve'), JSON.stringify(me)); return { permissions: me.permissions.length };
});
await check('drivers add a licence, car and documents, and staff approve them', async () => {
  for (const d of [driver, driver2, pending, pooler]) {
    const r = await d.send('PUT', '/api/v1/drivers/me', { name: 'Smoke Driver', licenseNumber: `SMOKE-${d.id}`, car: { plateNumber: `P-${d.id}`, brand: 'Tata', model: 'Nexon', carType: d === pooler ? 'SEDAN' : 'SUV', color: 'Blue' } });
    expect(r.status === 200 && r.json.approvalStatus === 'PENDING', `${r.status} ${r.text}`);
  }
  const upload = (d, type, text) => { const form = new FormData(); form.set('expiresOn', `${new Date().getFullYear() + 2}-01-31`); form.set('file', new Blob([text]), 'x.pdf'); return d.send('PUT', `/api/v1/drivers/me/documents/${type}`, form); };
  expect((await upload(driver, 'LICENCE', '<html>')).status === 415, 'a web page was accepted as a document');
  for (const d of [driver, driver2, pooler]) for (const type of ['LICENCE', 'VEHICLE_REGISTRATION', 'INSURANCE']) { const r = await upload(d, type, `%PDF-1.7 ${type}`); expect(r.status === 200, `upload ${r.status} ${r.text}`); }
  const file = await ops.send('GET', `/api/v1/drivers/${driver.id}/documents/LICENCE/file`); expect(file.text === '%PDF-1.7 LICENCE' && file.headers.get('content-disposition').startsWith('attachment'), 'download');
  expect((await ops.send('PUT', `/api/v1/drivers/${pending.id}/approval`, { status: 'APPROVED' })).status === 422, 'approved without documents');
  for (const d of [driver, driver2, pooler]) expect((await ops.send('PUT', `/api/v1/drivers/${d.id}/approval`, { status: 'APPROVED' })).json?.approvalStatus === 'APPROVED', 'approval');
  return { approved: 3, pending: 1 };
});
let lonely; // a ride where no driver is near, checked at the end because it takes 45 seconds
const live = {};
let at = {}; // where the drivers are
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
  expect(Object.keys(offers('driver')[0]).sort().join() === 'bookingId,destination,details,expiresAt,farePaise,open,pickup', 'the offer says too much');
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
  const next = { latitude: point.latitude + 0.001, longitude: point.longitude }; at = { driver: next, driver2: point }; for (const d in at) live[d].say('position', at[d]);
  const m = await until(() => live.rider.got('driver-location')[0], 'position'); await sleep(300);
  expect(m.bookingId === bookingId && m.position.latitude === next.latitude && live.rider.got('driver-location').length === 1 && Date.parse(m.arrivesAt) > Date.now() - 5000, JSON.stringify(m)); return 'moved';
});
// Like the app, or they would be offline after 30 seconds. While a driver is offline this does nothing
setInterval(() => { for (const d in at) live[d].say('position', at[d]); }, 5000).unref();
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
  const before = (await driver.send('GET', '/api/v1/payments/earnings')).json[0].earnedPaise; expect(before === fare - Math.round(fare / 5), `earned ${before} of ${fare}`);
  const ask = () => support.send('POST', `/api/v1/payments/bookings/${bookingId}/refunds`, { amountPaise: 1000, reason: 'Smoke test' }, { 'idempotency-key': 'r' });
  const [one, two] = [await ask(), await ask()]; expect(one.status === 201 && one.json.id === two.json.id, `${one.status} ${one.text}`);
  expect((await support.send('POST', `/api/v1/payments/refunds/${one.json.id}/approve`)).status === 403, 'support approved it');
  const done = await finance.send('POST', `/api/v1/payments/refunds/${one.json.id}/approve`); expect(done.json?.status === 'DONE', `${done.status} ${done.text}`);
  const after = (await driver.send('GET', '/api/v1/payments/earnings')).json[0].earnedPaise; expect(before - after === 800, `${before} then ${after}`);
  expect((await finance.send('GET', '/api/v1/payments/ledger')).json.balanced === true, 'ledger'); return 'balanced';
});
await check('both sides rate each other, and the profiles show it', async () => {
  const c = await rider.send('POST', '/api/v1/reviews', { content: 'Good ride', rating: 4.5, bookingId }); expect(c.status === 201, `create ${c.status} ${c.text}`); reviewId = c.json.id;
  const g = await rider.send('GET', `/api/v1/reviews/${reviewId}`); expect(g.status === 200 && g.json.rating === 4.5, `read ${g.status}`);
  expect((await driver.send('POST', '/api/v1/reviews', { rating: 5, bookingId })).status === 201, 'review by the driver');
  await until(async () => (await driver.send('GET', '/api/v1/drivers/me')).json.rating === 4.5 && (await rider.send('GET', '/api/v1/riders/me')).json.rating === 5, 'the averages'); return { create: c.status, read: g.status };
});
let ticketId;
await check('a message about danger reaches staff at once, and the rider sees their answer live', async () => {
  const app = await stomp(rider), talk = '/api/v1/support/chat', says = text => rider.send('POST', `${talk}/messages`, { text }); app.subscribe('support-chat'); await sleep(500);
  const start = Date.now(), sent = await says(`Smoke test: there was an accident on ride ${bookingId}`); expect(sent.status === 202, `${sent.status} ${sent.text}`);
  await until(() => app.got('support-chat').some(m => m.sender === 'SYSTEM' && m.body.includes('112')), 'the emergency number'); const ms = Date.now() - start; // comes without the AI model
  const ticket = (await support.send('GET', `/api/v1/support/staff/tickets?q=${rider.id}&sort=-createdAt`)).json.items.find(t => t.userId === rider.id); ticketId = ticket?.id;
  expect(ticket?.urgent && ticket.status === 'OPEN' && ticket.category === 'SAFETY', JSON.stringify(ticket));
  const act = (what, body) => support.send('POST', `/api/v1/support/staff/tickets/${ticketId}/${what}`, body), early = await act('messages', { text: 'x' }); expect(early.status === 409, `answered without taking it: ${early.status}`);
  expect((await act('take')).json?.status === 'TAKEN' && (await act('messages', { text: 'Are you safe now?' })).status === 201, 'take and answer');
  const seen = await until(() => app.got('support-chat').find(m => m.sender === 'STAFF'), 'the answer'); app.close(); expect(seen.body === 'Are you safe now?' && !('staffId' in seen), JSON.stringify(seen));
  expect((await act('resolve', { note: 'Smoke test' })).json?.status === 'RESOLVED' && (await rider.send('GET', talk)).json.tickets.length === 0, 'resolve');
  expect((await driver.send('GET', talk)).json.messages.length === 0, 'the driver sees the chat'); return { emergencyNumberAfterMs: ms };
});
const audited = (target, action) => until(async () => (await boss.send('GET', `/api/v1/admin/audit?target=${target}`)).json.items.find(e => e.action === action), `${action} in the audit log`);
await check('staff give a ride to another driver, then cancel it', async () => {
  const id = (await guest.book(trip)).json.bookingId, offered = d => until(() => live[d].got('ride-offers').findLast(o => o.bookingId === id)?.open, 'ride offer'); // the last one counts: the first search asked both
  const now = async status => until(async () => { const r = (await ops.send('GET', `/api/v1/booking/${id}`)).json; return r.bookingStatus === status && r; }, status);
  await offered('driver'); live.driver.say('rideResponse', { response: true, bookingId: id }); expect((await now('DRIVER_ASSIGNED')).driverId === driver.id, 'driver');
  const onMap = (await ops.send('GET', '/api/location/live')).json.find(d => d.driverId === driver.id); expect(onMap?.bookingId === id, 'live map');
  await until(() => live.driver2.got('ride-offers').findLast(o => o.bookingId === id)?.open === false, 'the end of the first offer');
  expect((await ops.send('POST', `/api/v1/booking/${id}/reassign`, { note: 'Flat tyre' })).status === 200, 'reassign');
  await until(() => live.driver.got('ride-status').some(m => m.bookingId === id && m.status === 'REQUESTED'), 'news for the first driver');
  await offered('driver2'); live.driver2.say('rideResponse', { response: true, bookingId: id }); expect((await now('DRIVER_ASSIGNED')).driverId === driver2.id, 'second driver');
  const c = await ops.send('POST', `/api/v1/booking/${id}/force-cancel`, { reason: 'SAFETY', note: 'Smoke test' }); expect(c.json?.bookingStatus === 'CANCELLED' && !c.json.cancellationFeePaise, `${c.status} ${c.text}`);
  const { history } = (await support.send('GET', `/api/v1/booking/${id}/timeline`)).json; expect(history.at(-1).note === 'Smoke test', JSON.stringify(history));
  await audited(`ride:${id}`, 'ride.cancel'); return history.map(h => h.status);
});
await check('staff see masked numbers, and every look at a full one is logged', async () => {
  const row = (await support.send('GET', `/api/v1/riders?q=${guest.id}`)).json.items.find(r => r.id === guest.id); expect(/•/.test(row.phoneNumber), row.phoneNumber);
  const full = await support.send('POST', `/api/v1/riders/${guest.id}/reveal`, { reason: 'Lost phone' }); expect(/^\+91\d+$/.test(full.json?.phoneNumber), `${full.status} ${full.text}`);
  const entry = await audited(`rider:${guest.id}`, 'rider.reveal'); expect(entry.actorId === support.id && entry.note === 'Lost phone' && !JSON.stringify(entry).includes(full.json.phoneNumber), JSON.stringify(entry)); return 'logged';
});
await check('a suspended rider cannot book until staff restore the account', async () => {
  const set = suspended => ops.send('PUT', `/api/v1/auth/users/${guest.id}/status`, { suspended, reason: 'Smoke test' }), s = await set(true); expect(s.status === 204, `${s.status} ${s.text}`);
  expect((await guest.signIn()).status !== 200, 'signed in'); await until(async () => (await guest.send('POST', '/api/v1/auth/refresh')).status === 401, 'the end of the session');
  expect((await set(false)).status === 204, 'restore'); const back = await guest.signIn(); expect(back.status === 200, `sign in ${back.status} ${back.text}`); return 'restored';
});
await check('staff switch cash off for everyone', async () => {
  const cash = on => boss.send('PUT', '/api/v1/admin/flags/CASH', { on, note: 'Smoke test' }), off = await cash(false); expect(off.json?.on === false, `${off.status} ${off.text}`);
  const seen = status => until(async () => { const b = await guest.book({ startLocation: { latitude: -51, longitude: -140 }, endLocation: { latitude: -51.1, longitude: -140 } }, 'CASH');
    if (b.status === 201) await guest.send('POST', `/api/v1/booking/${b.json.bookingId}/cancel`, { reason: 'CHANGED_PLANS' }); return b.status === status; }, 'the switch', 25000);
  try { await seen(422); } finally { expect((await cash(true)).json?.on === true, 'on again'); }
  await seen(201);
  return 'off, then on';
});
// The special rides. The drivers take only what they chose, so they choose everything first.
const offer = (d, id) => until(() => live[d].got('ride-offers').some(o => o.bookingId === id && o.open), `offer of ride ${id}`);
const booked = async (who, ...args) => { const b = await who.book(...args); expect(b.status === 201, `booking ${b.status} ${b.text}`); return { ...b.json, quote: b.quote }; };
const take = async (d, id) => { await offer(d, id); live[d].say('rideResponse', { response: true, bookingId: id }); await until(async () => (await browserOf[d].send('GET', `/api/v1/booking/${id}`)).json?.bookingStatus === 'DRIVER_ASSIGNED', `ride ${id} for ${d}`); };
const step = async (d, id, status, startCode) => { const r = await browserOf[d].send('PUT', `/api/v1/booking/${id}/status`, { status, startCode }); expect(r.status === 200, `${status}: ${r.status} ${r.text}`); return r.json; };
const pickUp = async (d, who, id) => { await step(d, id, 'CAB_ARRIVED'); await step(d, id, 'IN_RIDE', (await who.send('GET', `/api/v1/booking/${id}`)).json.startCode); };
const cash = (d, id) => until(async () => (await browserOf[d].send('POST', `/api/v1/payments/bookings/${id}/cash`)).status === 200, 'the cash payment');
const browserOf = { driver, driver2, pooler }, promoCode = `SMOKE${run % 1e8}`, chatSecret = `Blue door ${run}`;
let sharedToken, zoneId, businessId, invoiceId, annsCode;
await check('drivers choose their kinds of rides, and staff make a voucher', async () => {
  await driver2.send('DELETE', '/api/location/drivers/me/online'); // from here on one car of each kind
  for (const d of [driver, pooler]) { const r = await d.send('PUT', '/api/v1/drivers/me/services', { services: ['RIDE', 'POOL', 'RENTAL', 'INTERCITY', 'PARCEL'] }); expect(r.json?.services?.length === 5, `${r.status} ${r.text}`); }
  live.pooler = await stomp(pooler); live.pooler.subscribe('ride-offers', 'ride-status'); live.driver.subscribe('ride-chat');
  const day = days => new Date(Date.now() + days * 864e5).toISOString();
  const p = await finance.send('POST', '/api/v1/booking/promos', { code: promoCode, description: 'Smoke test', percent: 10, currency: 'INR', flatPaise: 0, maxDiscountPaise: 5000, minFarePaise: 0, firstRideOnly: false, usesPerRider: 1, startsAt: day(-1), endsAt: day(1) });
  expect(p.status === 201, `${p.status} ${p.text}`); expect((await ann.send('GET', '/api/v1/booking/promos')).json.some(v => v.code === promoCode), 'the rider does not see it'); return promoCode;
});
await check('one ride with a voucher, a stop, a chat, a shared link, an emergency and a new destination', async () => {
  const north = by => ({ latitude: point.latitude + by, longitude: point.longitude }), ride = await booked(ann, { ...trip, stops: [{ location: north(0.01), address: 'Bakery' }], promoCode }, 'CASH'), id = ride.bookingId, path = `/api/v1/booking/${id}`;
  expect(ride.discountPaise > 0 && ride.quote.fare.discountPaise === ride.discountPaise && ride.stops.length === 1, JSON.stringify(ride)); await take('driver', id);
  expect((await ann.send('POST', `${path}/messages`, { body: chatSecret })).status === 200, 'message'); await until(() => live.driver.got('ride-chat').some(m => m.bookingId === id && m.body === chatSecret && m.sender === 'RIDER'), 'the message');
  const call = (await driver.send('POST', `${path}/call`)).json; expect(call.test && /^\+\d+$/.test(call.number), JSON.stringify(call));
  sharedToken = (await ann.send('POST', `${path}/share`)).json.token; const seen = await nobody.send('GET', `/api/v1/booking/shared/${sharedToken}`);
  expect(seen.status === 200 && seen.json.driver === 'Smoke' && !/startCode|farePaise|phone/i.test(seen.text), `${seen.status} ${seen.text}`);
  expect((await ann.send('POST', `${path}/sos`, { position: point })).status === 204, 'emergency'); const alert = (await ops.send('GET', '/api/v1/booking/sos')).json.find(a => a.bookingId === id);
  expect(alert?.raisedBy === 'RIDER' && alert.latitude === point.latitude, JSON.stringify(alert)); expect((await ops.send('POST', `/api/v1/booking/sos/${alert.id}/handle`, { note: 'Smoke test' })).status === 204, 'handled'); await audited(`sos:${alert.id}`, 'sos.handle');
  await pickUp('driver', ann, id); expect((await driver.send('PUT', `${path}/status`, { status: 'COMPLETED' })).status === 409, 'left out the stop');
  expect((await driver.send('POST', `${path}/stops/reached`)).json?.stops[0].reachedAt, 'at the stop');
  const quote = (await ann.send('POST', `${path}/trip/quote`, { endLocation: north(0.05), endAddress: 'Further away', stops: [] })).json, changed = (await ann.send('PUT', `${path}/trip`, { quoteId: quote.quoteId })).json;
  expect(changed.farePaise === quote.fare.totalPaise && changed.farePaise > ride.farePaise && changed.endAddress === 'Further away', JSON.stringify(changed));
  await step('driver', id, 'COMPLETED'); await cash('driver', id); expect((await finance.send('GET', '/api/v1/payments/ledger')).json.balanced, 'ledger'); return { paise: [ride.farePaise, changed.farePaise] };
});
await check('a parcel is handed over with the code of the recipient', async () => {
  const ride = await booked(ben, { ...trip, service: 'PARCEL' }, 'CASH', { parcel: { recipientName: 'Uma', recipientPhone: '+919812345678', description: 'A book' } }), id = ride.bookingId, code = ride.parcel.deliveryCode;
  await take('driver', id); expect(!(await driver.send('GET', `/api/v1/booking/${id}`)).json.parcel.deliveryCode, 'the driver sees the code'); await pickUp('driver', ben, id);
  expect((await driver.send('PUT', `/api/v1/booking/${id}/status`, { status: 'COMPLETED', startCode: code === '0000' ? '1111' : '0000' })).status === 422, 'wrong code'); await step('driver', id, 'COMPLETED', code); await cash('driver', id); return 'delivered';
});
await check('a rental, and a ride for later', async () => {
  const { bookingId: id, rentalHours } = await booked(ann, { startLocation: point, service: 'RENTAL', rentalHours: 2 }, 'CASH'); expect(rentalHours === 2, 'hours'); await take('driver', id); await pickUp('driver', ann, id); await step('driver', id, 'COMPLETED'); await cash('driver', id);
  const later = await booked(ann, { ...trip, scheduledFor: new Date(Date.now() + 36e5).toISOString() }); expect(later.bookingStatus === 'SCHEDULED' && (await ann.send('GET', '/api/v1/booking/current')).status === 204, later.bookingStatus);
  const c = await ann.send('POST', `/api/v1/booking/${later.bookingId}/cancel`, { reason: 'CHANGED_PLANS' }); expect(c.json?.bookingStatus === 'CANCELLED' && !c.json.cancellationFeePaise, `${c.status} ${c.text}`); return 'both';
});
await check('two riders share one car', async () => {
  await until(async () => (await pooler.send('PUT', '/api/location/drivers/me/online', point)).status === 204, 'going online');
  const north = by => ({ latitude: point.latitude + by, longitude: point.longitude }), way = (from, to) => ({ startLocation: north(from), endLocation: north(to), service: 'POOL' }), who = {};
  const one = await booked(ann, way(0, 0.03), 'CASH', { carType: 'SEDAN' }); who[one.bookingId] = ann; await take('pooler', one.bookingId);
  const two = await booked(ben, way(0.005, 0.035), 'CASH', { carType: 'SEDAN' }); who[two.bookingId] = ben;
  await until(async () => (await ben.send('GET', `/api/v1/booking/${two.bookingId}`)).json.driverId === pooler.id, 'a seat in the same car');
  const all = (await pooler.send('GET', `/api/v1/booking/${one.bookingId}/pool`)).json; expect(all.stops.length === 4 && all.others === 1, JSON.stringify(all)); const asRider = (await ben.send('GET', `/api/v1/booking/${two.bookingId}/pool`)).json; expect(asRider.others === 1 && !asRider.stops.length, JSON.stringify(asRider));
  const order = [];
  for (let i = 0; i < 4; i++) { // the app always opens the ride of the next stop
    const now = (await pooler.send('GET', '/api/v1/booking/current')).json, id = now.bookingId; order.push(`${now.bookingStatus === 'IN_RIDE' ? 'drop' : 'pick'} ${id === one.bookingId ? 1 : 2}`);
    if (now.bookingStatus === 'IN_RIDE') { await step('pooler', id, 'COMPLETED'); await cash('pooler', id); } else await pickUp('pooler', who[id], id);
  }
  expect((await pooler.send('GET', '/api/v1/booking/current')).status === 204, 'still open'); await pooler.send('DELETE', '/api/location/drivers/me/online'); return order;
});
await check('prices rise where many riders wait for few cars', async () => {
  const [quote] = await until(async () => { const q = (await stranger.send('POST', '/api/v1/booking/quotes', trip)).json; return q[0].fare.surgePercent > 100 && q; }, 'higher prices', 25000), { surgePercent, surgePaise } = quote.fare; expect(surgePaise > 0, JSON.stringify(quote));
  const cell = (await ops.send('GET', '/api/location/live/demand')).json.find(c => Math.abs(c.latitude - point.latitude) <= c.size && Math.abs(c.longitude - point.longitude) <= c.size); expect(cell?.percent > 100 && cell.requests >= 3, JSON.stringify(cell));
  const seen = await until(async () => { at.driver = point; live.driver.say('position', point); const all = (await driver.send('GET', '/api/location/drivers/me/demand')).json; return all.some(c => c.level > 1 && Math.abs(c.latitude - point.latitude) <= c.size && Math.abs(c.longitude - point.longitude) <= c.size) && all; }, 'the map of the driver', 25000); expect(seen.every(c => !('requests' in c)), 'counts of requests');
  return { percent: surgePercent };
});
await check('no pickups in a closed zone, and a queue at an airport', async () => {
  const square = by => [[-by, -by], [-by, by], [by, by], [by, -by]].map(([a, b]) => ({ latitude: point.latitude + 0.2 + a, longitude: point.longitude + b })), middle = { latitude: point.latitude + 0.2, longitude: point.longitude };
  const zone = { name: `Smoke ${run}`, type: 'NO_PICKUP', area: square(0.01), pickupFeePaise: 0, active: true }, made = await finance.send('POST', '/api/v1/booking/zones', zone); expect(made.status === 201, `${made.status} ${made.text}`); zoneId = made.json.id;
  const ask = () => stranger.send('POST', '/api/v1/booking/quotes', { startLocation: middle, endLocation: point });
  try {
    const closed = await ask(); expect(closed.status === 422, `pickup in a closed zone: ${closed.status}`);
    expect((await finance.send('PUT', `/api/v1/booking/zones/${zoneId}`, { ...zone, type: 'AIRPORT', pickupFeePaise: 9900 })).status === 200, 'airport'); const open = await ask(); expect(open.json?.[0].fare.feesPaise === 9900, `${open.status} ${open.text}`);
    const place = await until(async () => { at.driver = middle; live.driver.say('position', middle); const q = (await driver.send('GET', '/api/location/drivers/me/queue')).json; return q.place && q; }, 'the queue', 25000); expect(place.place === 1 && place.airport === zone.name, JSON.stringify(place));
  } finally { await finance.send('DELETE', `/api/v1/booking/zones/${zoneId}`); }
  at.driver = point; live.driver.say('position', point); return 'both';
});
await check('a company pays for a ride and gets an invoice', async () => {
  const opened = await ann.send('POST', '/api/v1/businesses', { name: `Smoke ${run}`, billingAddress: '1 Test Road' }); expect(opened.json?.business.status === 'PENDING', `${opened.status} ${opened.text}`); businessId = opened.json.business.id;
  expect((await ops.send('PUT', `/api/v1/businesses/${businessId}/status`, { status: 'ACTIVE', note: 'Smoke test' })).status < 300, 'approval'); const { token } = (await ann.send('POST', '/api/v1/businesses/me/invite')).json;
  expect((await ben.send('POST', '/api/v1/businesses/join', { token })).json?.role === 'MEMBER', 'join'); const { bookingId: id, farePaise } = await booked(ben, trip, 'BUSINESS'); await take('driver', id); await pickUp('driver', ben, id); await step('driver', id, 'COMPLETED');
  await until(async () => (await ann.send('GET', '/api/v1/payments/invoices/mine')).json?.openPaise === farePaise, 'the open amount'); const invoice = await finance.send('POST', '/api/v1/payments/invoices', { businessId }); invoiceId = invoice.json?.id; expect(invoice.json?.totalPaise === farePaise, `${invoice.status} ${invoice.text}`);
  expect((await finance.send('POST', `/api/v1/payments/invoices/${invoiceId}/paid`, { note: 'UTR 1' })).json?.paidAt, 'paid'); expect((await ann.send('GET', `/api/v1/payments/invoices/${invoiceId}`)).json.lines.length === 1 && (await finance.send('GET', '/api/v1/payments/ledger')).json.balanced, 'lines and ledger'); return { paise: farePaise };
});
await check('a code from a friend gives a voucher', async () => {
  annsCode = (await ann.send('GET', '/api/v1/booking/referral')).json.code; const r = await loner.send('POST', '/api/v1/booking/referral', { code: annsCode }); expect(r.status === 200 && !r.json.canEnterCode, `${r.status} ${r.text}`);
  expect((await loner.send('GET', '/api/v1/booking/promos')).json.some(v => v.personal), 'no voucher'); expect((await ann.send('POST', '/api/v1/booking/referral', { code: annsCode })).status === 422, 'used their own code'); return 'voucher';
});
await check('a ride in Dubai is priced, paid and earned in its own currency', async () => {
  const at = { latitude: 25.2 + (run % 1000) / 1e4, longitude: 55.27 }, there = { startLocation: at, endLocation: { latitude: at.latitude + 0.03, longitude: at.longitude } };
  await until(async () => (await pooler.send('PUT', '/api/location/drivers/me/online', at)).status === 204, 'going online');
  const ride = await booked(ben, there, 'CASH', { carType: 'SEDAN' }), id = ride.bookingId; expect(ride.currency === 'AED' && ride.quote.fare.totalPaise % 25 === 0, JSON.stringify(ride));
  await take('pooler', id); expect(live.pooler.got('ride-offers').find(o => o.bookingId === id).details.currency === 'AED', 'the currency of the offer'); await pickUp('pooler', ben, id); await step('pooler', id, 'COMPLETED'); await cash('pooler', id);
  const earned = await until(async () => { const all = (await pooler.send('GET', '/api/v1/payments/earnings')).json; return all.length === 2 && all; }, 'earnings in two currencies');
  expect(earned.map(e => e.currency).sort().join() === 'AED,INR' && (await finance.send('GET', '/api/v1/payments/ledger')).json.balanced, JSON.stringify(earned));
  await pooler.send('DELETE', '/api/location/drivers/me/online'); return { fils: ride.farePaise };
});
await check('errors and emails come in the language of the person', async () => {
  const wrong = async language => (await nobody.send('POST', '/api/v1/auth/signin', { email: ben.email, password: 'wrong-password' }, { 'accept-language': language })).json.detail; await nobody.send('GET', '/api/v1/auth/me');
  const [en, hi, ar, other] = [await wrong('en'), await wrong('hi-IN,en;q=0.5'), await wrong('ar'), await wrong('fr')]; expect(/[\u0900-\u097f]/.test(hi) && /[\u0600-\u06ff]/.test(ar) && other === en && /^[ -~]+$/.test(en), [en, hi, ar, other].join(' | '));
  expect((await ben.send('PUT', '/api/v1/auth/language', { language: 'hi' })).status === 204 && (await ben.send('GET', '/api/v1/auth/me')).json.language === 'hi', 'the language');
  const form = (await nobody.send('POST', '/api/v1/auth/signup/rider', { name: '' }, { 'accept-language': 'hi' })).json; expect(/[\u0900-\u097f]/.test(form.detail) && /[\u0900-\u097f]/.test(form.errors.name), JSON.stringify(form));
  await ben.send('POST', '/api/v1/auth/password/forgot', { email: ben.email });
  const mail = await until(async () => (await (await fetch(`${mailbox}/api/v1/search?query=${encodeURIComponent(`to:${ben.email}`)}`)).json()).messages.find(m => /[\u0900-\u097f]/.test(m.Subject)), 'the email in Hindi'); return mail.Subject;
});
await driver2.send('PUT', '/api/location/drivers/me/online', point);
await check('the dashboard and the service list', async () => {
  const o = await until(async () => { const r = (await finance.send('GET', '/api/v1/admin/overview')).json; return r.today.completed > 0 && ['INR', 'AED'].every(c => r.revenue.find(x => x.currency === c)?.days.at(-1).revenuePaise > 0) && r; }, 'numbers');
  expect(o.driversOnline >= 2 && o.days.length === 7, JSON.stringify(o)); const list = (await boss.send('GET', '/api/v1/admin/system/services')).json;
  expect(list.length === 10 && list.every(x => x.status === 'UP'), JSON.stringify(list)); return { today: o.today, revenue: o.revenue.map(x => [x.currency, x.days.at(-1).revenuePaise]) };
});
await check('role by endpoint matrix', async () => {
  const who = { none: nobody, rider, stranger, driver, driver2, support, ops, finance, boss };
  await nobody.send('GET', '/api/v1/auth/me');
  const approve = { status: 'APPROVED' }, review = { content: 'x', rating: 1 };
  const rows = [ // columns in the order of "who"; 404 hides that something exists. Without a last value, the boss may do what any staff may do
    ['GET', '/api/v1/auth/me', null, [401, 200, 200, 200, 200, 200, 200, 200]],
    ['PUT', '/api/v1/auth/language', { language: 'en' }, [401, 204, 204, 204, 204, 204, 204, 204]],
    ['GET', '/api/v1/auth/sessions', null, [401, 200, 200, 200, 200, 200, 200, 200]],
    ['GET', '/api/v1/riders/me', null, [401, 200, 200, 403, 403, 403, 403, 403]],
    ['GET', '/api/v1/drivers/me', null, [401, 403, 403, 200, 200, 403, 403, 403]],
    ['GET', `/api/v1/riders/${rider.id}`, null, [401, 403, 403, 403, 403, 200, 200, 403]],
    ['GET', `/api/v1/drivers/${driver.id}`, null, [401, 403, 403, 403, 403, 403, 200, 403]],
    ['PUT', `/api/v1/drivers/${driver.id}/approval`, approve, [401, 403, 403, 403, 403, 403, 200, 403]],
    ['GET', `/api/v1/booking/${bookingId}`, null, [401, 200, 404, 200, 404, 200, 200, 200]],
    ['GET', `/api/v1/booking/${bookingId}/receipt`, null, [401, 200, 404, 200, 404, 200, 200, 200]],
    ['GET', `/api/v1/booking/${bookingId}/people`, null, [401, 200, 404, 200, 404, 200, 200, 200]],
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
    ['GET', '/api/v1/payments/earnings/days?days=7', null, [401, 403, 403, 200, 200, 403, 403, 403]],
    ['GET', '/api/v1/payments/ledger', null, [401, 403, 403, 403, 403, 403, 403, 200]],
    ['POST', '/webhooks/mock', {}, [401, 404, 404, 404, 404, 404, 404, 404]],
    ['POST', '/api/location/routes', { from: point, to: point }, [401, 404, 404, 404, 404, 404, 404, 404]],
    ['PUT', `/api/v1/booking/${bookingId}/status`, { status: 'COMPLETED' }, [401, 409, 404, 409, 404, 403, 403, 403]],
    ['GET', '/api/v1/reviews', null, [401, 200, 200, 200, 200, 403, 403, 403]],
    ['GET', '/api/v1/reviews/received', null, [401, 200, 200, 200, 200, 403, 403, 403]],
    ['GET', `/api/v1/reviews/${reviewId}`, null, [401, 200, 404, 404, 404, 403, 200, 403]],
    ['PUT', `/api/v1/reviews/${reviewId}`, review, [401, 200, 404, 404, 404, 403, 403, 403]],
    ['POST', '/api/v1/reviews', { ...review, bookingId }, [401, 409, 422, 409, 422, 403, 403, 403]],
    ['POST', '/api/location/map/route', { from: point, to: trip.endLocation }, [401, 200, 200, 200, 200, 404, 404, 404]],
    ['GET', '/api/location/map/places?q=no', null, [401, 400, 400, 400, 400, 404, 404, 404]], // too short, so the public search is not asked
    ['GET', '/api/location/drivers/me/online', null, [401, 404, 404, 200, 200, 404, 404, 404]],
    ['PUT', '/api/location/drivers/me/online', point, [401, 404, 404, 204, 204, 404, 404, 404]],
    ['PUT', '/api/location/drivers/me/position', point, [401, 404, 404, 204, 204, 404, 404, 404]],
    ['POST', `/api/v1/reviews/${reviewId}/report`, { reason: 'x' }, [401, 404, 404, 204, 404, 403, 403, 403]],
    ['GET', '/api/v1/reviews/search', null, [401, 403, 403, 403, 403, 403, 200, 403]],
    ['PUT', `/api/v1/reviews/${reviewId}/moderation`, { hidden: false, note: 'Fine' }, [401, 403, 403, 403, 403, 403, 204, 403]],
    ['GET', '/api/v1/booking/search', null, [401, 403, 403, 403, 403, 200, 200, 200]],
    ['GET', '/api/v1/booking/export', null, [401, 403, 403, 403, 403, 200, 200, 200]],
    ['GET', '/api/v1/booking/open', null, [401, 403, 403, 403, 403, 200, 200, 200]],
    ['GET', '/api/v1/booking/cities', null, [401, 403, 403, 403, 403, 200, 200, 200]],
    ['GET', `/api/v1/booking/${bookingId}/timeline`, null, [401, 403, 403, 403, 403, 200, 200, 200]],
    ['POST', `/api/v1/booking/${bookingId}/force-cancel`, { reason: 'SAFETY', note: 'x' }, [401, 403, 403, 403, 403, 403, 409, 403]],
    ['POST', `/api/v1/booking/${bookingId}/reassign`, { note: 'x' }, [401, 403, 403, 403, 403, 403, 409, 403]],
    ['GET', '/api/v1/booking/pricing', null, [401, 403, 403, 403, 403, 403, 403, 200]],
    ['GET', '/api/v1/riders', null, [401, 403, 403, 403, 403, 200, 200, 403]],
    ['GET', '/api/v1/riders/export', null, [401, 403, 403, 403, 403, 200, 200, 403]],
    ['POST', `/api/v1/riders/${rider.id}/reveal`, { reason: 'x' }, [401, 403, 403, 403, 403, 200, 200, 403]],
    ['GET', '/api/v1/drivers', null, [401, 403, 403, 403, 403, 403, 200, 403]],
    ['GET', '/api/v1/drivers/export', null, [401, 403, 403, 403, 403, 403, 200, 403]],
    ['POST', `/api/v1/drivers/${driver.id}/reveal`, { reason: 'x' }, [401, 403, 403, 403, 403, 403, 200, 403]],
    ['GET', '/api/v1/payments/search', null, [401, 403, 403, 403, 403, 403, 403, 200]],
    ['GET', '/api/v1/payments/export', null, [401, 403, 403, 403, 403, 403, 403, 200]],
    ['GET', `/api/v1/payments/bookings/${bookingId}/details`, null, [401, 403, 403, 403, 403, 403, 403, 200]],
    ['GET', '/api/v1/auth/staff', null, [401, 403, 403, 403, 403, 403, 403, 403, 200]],
    ['GET', '/api/v1/auth/roles', null, [401, 403, 403, 403, 403, 403, 403, 403, 200]],
    ['PUT', `/api/v1/auth/staff/${rider.id}/roles`, { roles: ['SUPER_ADMIN'] }, [401, 403, 403, 403, 403, 403, 403, 403, 404]],
    ['GET', '/api/v1/admin/overview', null, [401, 404, 404, 404, 404, 403, 403, 200]],
    ['GET', '/api/v1/admin/audit', null, [401, 404, 404, 404, 404, 403, 403, 403, 200]],
    ['GET', '/api/v1/admin/audit/export', null, [401, 404, 404, 404, 404, 403, 403, 403, 200]],
    ['GET', '/api/v1/admin/flags', null, [401, 404, 404, 404, 404, 403, 403, 403, 200]],
    ['GET', '/api/v1/admin/system/dead-letters', null, [401, 404, 404, 404, 404, 403, 403, 403, 200]],
    ['GET', '/api/location/live', null, [401, 404, 404, 404, 404, 200, 200, 200]],
    ['GET', '/api/location/live/count', null, [401, 404, 404, 404, 404, 404, 404, 404]],
    ['GET', '/api/v1/support/chat', null, [401, 200, 200, 200, 200, 403, 403, 403]],
    ['GET', '/api/v1/support/articles', null, [401, 200, 200, 200, 200, 403, 403, 403]],
    ['GET', '/api/v1/support/staff/tickets', null, [401, 403, 403, 403, 403, 200, 200, 403]],
    ['GET', `/api/v1/support/staff/tickets/${ticketId}`, null, [401, 403, 403, 403, 403, 200, 200, 403]],
    ['POST', `/api/v1/support/staff/tickets/${ticketId}/take`, null, [401, 403, 403, 403, 403, 409, 409, 403]],
    ['GET', '/api/v1/support/staff/articles', null, [401, 403, 403, 403, 403, 200, 200, 403]],
    ['PUT', '/api/v1/support/staff/articles/0', { title: 'x', body: 'x', audience: 'RIDER', published: false }, [401, 403, 403, 403, 403, 404, 404, 403]],
    ['GET', `/internal/support/RIDER/${rider.id}/rides`, null, [401, 404, 404, 404, 404, 404, 404, 404]],
    ['GET', `/api/v1/booking/shared/${sharedToken}`, null, [200, 200, 200, 200, 200, 200, 200, 200]], // the link is the key, but only the rider app shows it
    ['GET', `/api/v1/booking/${bookingId}/messages`, null, [401, 200, 404, 200, 404, 404, 200, 404, 200]],
    ['POST', `/api/v1/booking/${bookingId}/messages`, { body: 'x' }, [401, 409, 404, 409, 404, 403, 403, 403]],
    ['POST', `/api/v1/booking/${bookingId}/call`, null, [401, 409, 404, 409, 404, 403, 403, 403]],
    ['POST', `/api/v1/booking/${bookingId}/share`, null, [401, 409, 404, 403, 403, 403, 403, 403]],
    ['POST', `/api/v1/booking/${bookingId}/stops/reached`, null, [401, 403, 403, 409, 404, 403, 403, 403]],
    ['POST', `/api/v1/booking/${bookingId}/trip/quote`, { endLocation: point }, [401, 409, 404, 403, 403, 403, 403, 403]],
    ['PUT', `/api/v1/booking/${bookingId}/trip`, { quoteId: 1 }, [401, 409, 404, 403, 403, 403, 403, 403]],
    ['GET', `/api/v1/booking/${bookingId}/pool`, null, [401, 200, 404, 200, 404, 403, 403, 403]],
    ['GET', '/api/v1/booking/promos', null, [401, 200, 200, 403, 403, 403, 403, 403]],
    ['GET', '/api/v1/booking/referral', null, [401, 200, 200, 403, 403, 403, 403, 403]],
    ['GET', '/api/v1/booking/acceptance', null, [401, 403, 403, 200, 200, 403, 403, 403]],
    ['GET', '/api/v1/booking/promos/all', null, [401, 403, 403, 403, 403, 403, 403, 200]],
    ['PUT', '/api/v1/booking/promos/0/active', { active: false }, [401, 403, 403, 403, 403, 403, 403, 404]],
    ['GET', '/api/v1/booking/zones', null, [401, 403, 403, 403, 403, 200, 200, 200]],
    ['DELETE', '/api/v1/booking/zones/0', null, [401, 403, 403, 403, 403, 403, 403, 404]],
    ['PUT', '/api/v1/booking/cities/Nowhere/max-surge', { percent: 200 }, [401, 403, 403, 403, 403, 403, 403, 404]],
    ['GET', '/api/v1/booking/sos', null, [401, 403, 403, 403, 403, 403, 200, 403]],
    ['POST', '/api/v1/booking/sos/0/handle', { note: 'x' }, [401, 403, 403, 403, 403, 403, 409, 403]],
    ['GET', '/api/location/live/demand', null, [401, 404, 404, 404, 404, 200, 200, 200]],
    ['GET', '/api/location/drivers/me/demand', null, [401, 404, 404, 200, 200, 404, 404, 404]],
    ['GET', '/api/location/drivers/me/queue', null, [401, 404, 404, 200, 200, 404, 404, 404]],
    ['GET', '/api/location/surge?latitude=1&longitude=1', null, [401, 404, 404, 404, 404, 404, 404, 404]],
    ['GET', `/api/location/places/${driver.id}`, null, [401, 404, 404, 404, 404, 404, 404, 404]],
    ['PUT', '/api/v1/drivers/me/services', { services: ['RIDE'] }, [401, 403, 403, 200, 200, 403, 403, 403]],
    ['GET', '/api/v1/riders/me/contacts', null, [401, 200, 200, 403, 403, 403, 403, 403]],
    ['GET', '/api/v1/businesses/me', null, [401, 204, 204, 403, 403, 403, 403, 403]],
    ['GET', '/api/v1/businesses/me/members', null, [401, 404, 404, 403, 403, 403, 403, 403]],
    ['GET', '/api/v1/businesses', null, [401, 403, 403, 403, 403, 200, 200, 403]],
    ['GET', `/api/v1/businesses/${businessId}`, null, [401, 403, 403, 403, 403, 200, 200, 403]],
    ['PUT', '/api/v1/businesses/0/status', { status: 'ACTIVE', note: 'x' }, [401, 403, 403, 403, 403, 403, 404, 403]],
    ['GET', '/api/v1/payments/invoices', null, [401, 403, 403, 403, 403, 403, 403, 200]],
    ['GET', '/api/v1/payments/invoices/mine', null, [401, 404, 404, 403, 403, 403, 403, 403]],
    ['GET', `/api/v1/payments/invoices/${invoiceId}`, null, [401, 404, 404, 403, 403, 403, 403, 200]],
    ['GET', `/api/v1/payments/invoices/${invoiceId}/export`, null, [401, 404, 404, 403, 403, 403, 403, 200]],
    ['POST', '/api/v1/payments/invoices/0/paid', { note: 'x' }, [401, 403, 403, 403, 403, 403, 403, 404]],
    ['GET', '/internal/zones', null, [401, 404, 404, 404, 404, 404, 404, 404]],
    ['GET', `/internal/riders/${ann.id}/business`, null, [401, 404, 404, 404, 404, 404, 404, 404]],
    ['GET', '/internal/flags', null, [401, 404, 404, 404, 404, 404, 404, 404]],
    ['POST', '/internal/token', {}, [401, 404, 404, 404, 404, 404, 404, 404]],
  ];
  for (const [, , , statuses] of rows) statuses[8] ??= statuses.slice(5).find(status => status !== 403) ?? 403;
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
  for (const [name, port, path] of [['auth', 7475, '/api/v1/auth/me'], ['entity', 7476, '/api/v1/riders/1'], ['booking', 8001, '/api/v1/booking/1'], ['payment', 7478, '/api/v1/payments'], ['review', 7474, '/api/v1/reviews'], ['admin', 7479, '/api/v1/admin/overview'], ['support', 7480, '/api/v1/support/chat'], ['location', 7777, '/api/location/drivers/me/online'], ['socket', socketPort, '/ws']]) {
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
const promo = (await finance?.send('GET', '/api/v1/booking/promos/all'))?.json?.find(p => p.code === promoCode); // a voucher of a test must not stay
if (promo) await finance.send('PUT', `/api/v1/booking/promos/${promo.id}/active`, { active: false });
removeStaff();

const out = process.argv.indexOf('--json');
if (out > 0) writeFileSync(process.argv[out + 1], JSON.stringify(results, null, 2));
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
