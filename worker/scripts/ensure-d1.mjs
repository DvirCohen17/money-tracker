// Finds (or creates) the D1 database named in wrangler.toml and writes its id into the file.
// Runs in CI before deploy. Needs CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID in the environment.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const toml = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'wrangler.toml');
let text = fs.readFileSync(toml, 'utf8');
const name = text.match(/database_name\s*=\s*"([^"]+)"/)[1];
const wrangler = (...args) => execFileSync('npx', ['--yes', 'wrangler@4', ...args], { encoding: 'utf8', cwd: path.dirname(toml) });

let id;
try {
  const list = JSON.parse(wrangler('d1', 'list', '--json'));
  id = list.find((d) => d.name === name)?.uuid;
} catch (e) { console.warn('d1 list failed, will try to create:', String(e.message).slice(0, 200)); }
if (!id) {
  console.log(`Creating D1 database "${name}"...`);
  const out = wrangler('d1', 'create', name);
  id = out.match(/database_id\s*=\s*"([0-9a-f-]{36})"/i)?.[1];
}
if (!id) { console.error('Could not determine the D1 database id.'); process.exit(1); }
text = text.replace(/database_id\s*=\s*"[^"]*"/, `database_id = "${id}"`);
fs.writeFileSync(toml, text);
console.log(`D1 "${name}" -> ${id}`);
