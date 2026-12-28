#!/usr/bin/env node
// Approves drivers in local development, as staff would. They must have added their car and documents.
// Usage: node scripts/approve-driver.mjs driver@example.com ...
import { removeStaff, sql, staff } from './lib/client.mjs';

const emails = process.argv.slice(2);
if (!emails.length || !emails.every(e => /^[\w.+-]+@[\w.-]+$/.test(e))) {
  console.error('Usage: node scripts/approve-driver.mjs driver@example.com ...');
  process.exit(1);
}
let failed = false;
try {
  const ops = await staff('OPS_MANAGER');
  for (const email of emails) {
    const id = sql(`select id from user_account where email = '${email}';`).trim();
    const r = id ? await ops.send('PUT', `/api/v1/drivers/${id}/approval`, { status: 'APPROVED' }) : { status: 404, json: { detail: 'No account with this email.' } };
    failed ||= r.status !== 200;
    console.log(r.status === 200 ? `Approved ${email}` : `Not approved: ${email}. ${r.json?.detail ?? r.status}`);
  }
} finally {
  removeStaff();
}
process.exit(failed ? 1 : 0);
