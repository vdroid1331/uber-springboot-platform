#!/usr/bin/env node
// Makes a staff account for the browser test of the admin app, and takes it away again. For local development only.
// Usage: node scripts/test-staff.mjs SUPER_ADMIN      prints {"id", "email", "password"}
//        node scripts/test-staff.mjs --remove 12
import { newStaff, removeStaff } from './lib/client.mjs';

const [what, id] = process.argv.slice(2);
if (what === '--remove' && /^\d+$/.test(id)) {
  removeStaff(id);
} else if (['SUPER_ADMIN', 'OPS_MANAGER', 'FINANCE', 'SUPPORT_AGENT'].includes(what)) {
  console.log(JSON.stringify(await newStaff(what)));
} else {
  console.error('Usage: node scripts/test-staff.mjs SUPER_ADMIN|OPS_MANAGER|FINANCE|SUPPORT_AGENT, or --remove <id>');
  process.exit(1);
}
