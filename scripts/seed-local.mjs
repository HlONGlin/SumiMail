import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const storage = '.wrangler/seed-state';
const envFile = storage + '/.dev.vars';
const account = 'seed-holi';
const username = 'holi';
const password = 'sumimail-local-demo';
const salt = 'sumimail-seed-legacy-salt';
const domains = ['mail.ntust.edu.tw.yfff.de', 'inbox.example.test', 'mail.example.test'];
function run(args) {
  const result = spawnSync(process.execPath, [wrangler, ...args, '--local', '--persist-to', storage, '--config', 'wrangler.example.jsonc', '--env-file', envFile], {
    cwd: root, stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
function write(name, data, flag = 'w') { writeFileSync(root + name, data, { encoding: 'utf8', flag }); }
mkdirSync(root + storage, { recursive: true });
try { write(envFile, 'AUTH_SECRET=' + salt + '\nSESSION_SECRET=' + randomBytes(32).toString('hex') + '\n', 'wx'); }
catch (error) { if (error.code !== 'EEXIST') throw error; }

function quote(value) {
  if (value === null) return 'NULL';
  if (typeof value === 'number') return String(value);
  return "'" + value.replaceAll("'", "''") + "'";
}
const values = (...items) => '(' + items.map(quote).join(', ') + ')';
const hash = createHash('sha256').update(password + salt, 'utf8').digest('base64');
const now = Date.now();
const addresses = Array.from({ length: 40 }, (_, i) => i === 0 ? 'B11301001@' + domains[0]
  : (i < 4 ? ['research', 'accounts', 'archive'][i - 1] : 'inbox-' + String(i + 1).padStart(2, '0')) + '@' + domains[i % domains.length]);
const boxId = i => 'seed-mailbox-' + i;
const rows = addresses.map((address, i) => values(boxId(i), address, account, now - i * 60_000,
  i < 4 ? Date.UTC(9999, 0, 1) : now + (i < 10 ? 3_600_000 : i < 25 ? 86_400_000 : 604_800_000)));
const messages = [
  [0, 'noreply@github.com', 'GitHub security code', 'Your GitHub security code is 849217.', '849217', ''],
  [4, 'no-reply@accounts.google.com', 'Google 验证码', '您的 Google 验证码：370628。', '370628', ''],
  [7, 'noreply@openai.com', 'OpenAI login code', 'Your OpenAI login code is 512904.', '512904', ''],
  [11, 'noreply@anthropic.com', 'Confirm your sign-in', 'Open the confirmation link to continue.', '', 'https://example.test/verify?token=seed-confirmation'],
  [0, 'no-reply@jetbrains.com', 'JetBrains verification code', 'Your JetBrains verification code is 632781.', '632781', ''],
  [18, 'noreply@discord.com', 'Discord security code', 'Your Discord security code is 907341.', '907341', ''],
  [22, 'library@example.test', '图书馆借阅通知', '您有一笔新的借阅记录。', '', ''],
];
const mail = messages.map(([index, from, subject, body, otp, link], i) => {
  const at = now - 900_000 * (i + 1);
  const html = '<h2>' + subject + '</h2><p>' + body + '</p>' + (link ? '<p><a href="' + link + '">Verify your email</a></p>' : '');
  return values('seed-message-' + i, boxId(index), from, addresses[index], subject, body, html, 'received', at, at, otp || null, link || null, i > 2 ? 1 : 0);
});

const sql = [
  'INSERT OR IGNORE INTO user (id, username, name, password) VALUES ' + values(account, username, 'Holi', hash),
  "INSERT OR IGNORE INTO role (id, name) VALUES ('seed-emperor', 'emperor')",
  "INSERT OR IGNORE INTO user_role (user_id, role_id) SELECT id, 'seed-emperor' FROM user WHERE id = 'seed-holi'",
  'INSERT INTO email (id, address, userId, created_at, expires_at) VALUES ' + rows.join(',\n') +
    ' ON CONFLICT(id) DO UPDATE SET expires_at = max(email.expires_at, excluded.expires_at) WHERE email.userId = excluded.userId',
  'INSERT OR IGNORE INTO message (id, emailId, from_address, to_address, subject, content, html, type, received_at, sent_at, otp_code, verify_link, is_read) VALUES ' + mail.join(',\n'),
].join(';\n') + ';\n';
const sqlFile = storage + '/seed.sql';
write(sqlFile, sql);
run(['d1', 'migrations', 'apply', 'DB']);
run(['d1', 'execute', 'DB', '--file', sqlFile]);
const kvFile = storage + '/seed-kv.json';
write(kvFile, JSON.stringify([
  { key: 'EMAIL_DOMAINS', value: domains.join(',') },
  { key: 'MAX_EMAILS', value: '500' },
  { key: 'ver:user:' + account, value: randomBytes(12).toString('hex') },
]));
run(['kv', 'bulk', 'put', kvFile, '--binding', 'SITE_CONFIG']);
console.log('Local seed login: ' + username + ' / ' + password);
if (process.argv.includes('--serve')) {
  const mode = process.argv.includes('--do') ? 'do' : 'etag';
  run(['dev', '--ip', '127.0.0.1', '--var', 'REALTIME_MODE:' + mode]);
}
