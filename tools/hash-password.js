// Usage: node tools/hash-password.js
// Same output as tools/make-settings.html, for use on a command line.
const crypto = require('node:crypto');
const rl = require('node:readline').createInterface({ input: process.stdin, output: process.stdout });
rl.question('Choose a password (12 or more characters): ', pw => {
  rl.close();
  if (pw.length < 12) { console.error('Too short.'); process.exit(1); }
  const iter = 600000, salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(pw, salt, iter, 32, 'sha256');
  console.log('');
  console.log('CRM_PASSWORD_HASH=' + ['pbkdf2', iter, salt.toString('base64'), hash.toString('base64')].join(':'));
  console.log('CRM_SECRET=' + crypto.randomBytes(32).toString('hex'));
  console.log('CRM_API_TOKEN=' + crypto.randomBytes(32).toString('hex'));
});
