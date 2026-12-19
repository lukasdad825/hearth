// Packs the extension as a signed .crx for Google Admin "force install from custom URL".
// Usage: node scripts/pack-extension.mjs https://your-hearth-server  [path/to/key.pem]
// Keep key.pem private and reuse it for every update — it fixes the extension's ID.
import fs from 'fs'; import path from 'path'; import crypto from 'crypto'; import { execFileSync } from 'child_process';
const server = (process.argv[2] || '').replace(/\/+$/, '');
if (!/^https:\/\//.test(server)) { console.error('Give the https:// server URL'); process.exit(1); }
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const key = path.resolve(process.argv[3] || path.join(root, 'hearth-extension-key.pem'));
const build = path.join(root, 'build', 'hearth');
fs.rmSync(path.join(root, 'build'), { recursive: true, force: true });
fs.cpSync(path.join(root, 'extension'), build, { recursive: true });
const mf = JSON.parse(fs.readFileSync(path.join(build, 'manifest.json'), 'utf8'));
mf.update_url = `${server}/ext/update.xml`;
fs.writeFileSync(path.join(build, 'manifest.json'), JSON.stringify(mf, null, 2));
const chrome = process.env.CHROME || ['google-chrome', 'chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(c => { try { execFileSync(c, ['--version']); return true; } catch { return false; } });
const args = [`--pack-extension=${build}`, '--no-message-box'];
if (fs.existsSync(key)) args.push(`--pack-extension-key=${key}`);
execFileSync(chrome, args, { stdio: 'inherit' });
if (!fs.existsSync(key)) fs.renameSync(build + '.pem', key);
// Extension ID = first 32 hex chars of sha256(public key DER), mapped 0-f -> a-p.
const pub = crypto.createPublicKey(fs.readFileSync(key)).export({ type: 'spki', format: 'der' });
const id = crypto.createHash('sha256').update(pub).digest('hex').slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
const out = path.join(root, 'server', 'public', 'ext');
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(build + '.crx', path.join(out, 'hearth.crx'));
fs.writeFileSync(path.join(out, 'extension.json'), JSON.stringify({ id, version: mf.version, updateUrl: mf.update_url }, null, 2));
console.log(`Packed Hearth ${mf.version}\nExtension ID: ${id}\nUpdate URL:   ${mf.update_url}\nKey:          ${key} (keep this private)`);
