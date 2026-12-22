// Copies the static front end into ./dist (the folder the Worker serves) and writes Cloudflare headers.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const FILES = ['index.html', 'style.css', 'script.js', 'tw.css', 'neo.css', 'icons.js', 'features.js', 'local-ai.js', 'local-ai-worker.js',
  'sw.js', 'manifest.webmanifest', 'version.json', 'icon-192.png', 'icon-512.png'];

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });
for (const f of FILES) {
  const src = path.join(root, f);
  if (!fs.existsSync(src)) { if (f === 'style.css') continue; throw new Error('missing front-end file: ' + f); }
  fs.copyFileSync(src, path.join(dist, f));
}
// Same-origin deployment: the app talks to /api on whatever host serves it.
fs.writeFileSync(path.join(dist, 'config.js'), "window.MONEYTRACKER_API_URL = '';\n");
fs.writeFileSync(path.join(dist, '_headers'), `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
/sw.js
  Cache-Control: no-cache
/version.json
  Cache-Control: no-cache
/index.html
  Cache-Control: no-cache
/
  Cache-Control: no-cache
`);
console.log('dist ready:', fs.readdirSync(dist).join(', '));
