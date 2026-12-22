import express from 'express';
import cors from 'cors';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const dbPath = process.env.DB_PATH || path.join(__dirname, 'data', 'moneytracker.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);

// JWT secret: use the env var when set. Otherwise generate a random secret once and keep
// it next to the DB so tokens stay valid across restarts. There is no shared default
// value, so nobody can forge a login token.
function loadJwtSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET !== 'CHANGE_ME_IN_PRODUCTION') return process.env.JWT_SECRET;
  const file = path.join(path.dirname(dbPath), '.jwt_secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {}
  const secret = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  console.warn('JWT_SECRET is not set - generated one and stored it next to the database.');
  return secret;
}
const JWT_SECRET = loadJwtSecret();

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('synchronous = NORMAL');
const backupDir = path.join(path.dirname(dbPath), 'backups');
fs.mkdirSync(backupDir, { recursive: true });
// Uses SQLite's online backup API, which is safe while the DB is being written.
async function createDbBackup(){
  try {
    const stamp=new Date().toISOString().replace(/[:.]/g,'-');
    await db.backup(path.join(backupDir, `moneytracker-${stamp}.db`));
    const files=fs.readdirSync(backupDir).filter(x=>x.endsWith('.db')).sort();
    for(const f of files.slice(0,Math.max(0,files.length-14))) fs.rmSync(path.join(backupDir,f),{force:true});
  } catch(e){ console.warn('DB backup failed',e.message); }
}

app.set('trust proxy', 1); // Render sits behind a proxy; needed for correct client IPs
app.disable('x-powered-by');
app.use((req,res,next)=>{
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Referrer-Policy','same-origin');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control','no-store');
  next();
});
app.use(cors());
app.use(express.json({ limit: '6mb' }));

// Serve ONLY the frontend files. The repo root also contains the database folder,
// server source and package files, which must never be reachable over HTTP.
const FRONTEND_FILES = ['index.html','style.css','script.js','config.js','local-ai.js','tw.css','neo.css','icons.js','features.js','local-ai-worker.js','sw.js','manifest.webmanifest','version.json','icon-192.png','icon-512.png'];
const rootDir = path.join(__dirname, '..');
for (const f of FRONTEND_FILES) {
  app.get('/' + f, (req,res)=>{
    if (f === 'sw.js' || f === 'version.json' || f === 'index.html') res.setHeader('Cache-Control','no-cache');
    res.sendFile(path.join(rootDir, f));
  });
}

// Small in-memory rate limiter (per IP) for the login and register endpoints.
function rateLimit({ windowMs, max }) {
  const hits = new Map();
  setInterval(()=>{ const now=Date.now(); for (const [k,v] of hits) if (v.reset<=now) hits.delete(k); }, windowMs).unref();
  return (req,res,next)=>{
    const now=Date.now(); const key=req.ip;
    let e=hits.get(key);
    if (!e || e.reset<=now) { e={count:0,reset:now+windowMs}; hits.set(key,e); }
    if (++e.count>max) {
      res.setHeader('Retry-After', Math.ceil((e.reset-now)/1000));
      return res.status(429).json({error:'too many attempts, try again later'});
    }
    next();
  };
}
const authLimiter = rateLimit({ windowMs: 15*60*1000, max: 30 });

// The DB is persistent on the host. WAL + periodic checkpoint keeps writes durable.
db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS households(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id INTEGER UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS household_members(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  created_at TEXT NOT NULL,
  UNIQUE(household_id,name)
);
CREATE TABLE IF NOT EXISTS household_data(
  household_id INTEGER PRIMARY KEY REFERENCES households(id) ON DELETE CASCADE,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_data(
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS app_meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

// Migrate the v1.1 schema: every login account gets one private household and
// its existing state is moved into that household. No endpoint ever lists all users.
function migrateLegacyAccounts() {
  const users = db.prepare('SELECT id,name,created_at FROM users').all();
  const now = new Date().toISOString();
  const getHousehold = db.prepare('SELECT id FROM households WHERE owner_user_id=?');
  const insertHousehold = db.prepare('INSERT INTO households(owner_user_id,created_at,updated_at) VALUES(?,?,?)');
  const insertMember = db.prepare('INSERT OR IGNORE INTO household_members(household_id,name,role,created_at) VALUES(?,?,?,?)');
  const getLegacy = db.prepare('SELECT state_json,updated_at FROM user_data WHERE user_id=?');
  const insertData = db.prepare('INSERT OR IGNORE INTO household_data(household_id,state_json,updated_at) VALUES(?,?,?)');
  const tx = db.transaction(() => {
    for (const u of users) {
      let h = getHousehold.get(u.id);
      if (!h) {
        const info = insertHousehold.run(u.id, u.created_at || now, now);
        h = { id: Number(info.lastInsertRowid) };
      }
      insertMember.run(h.id, u.name || 'המשתמש שלי', 'owner', u.created_at || now);
      const legacy = getLegacy.get(u.id);
      if (legacy) insertData.run(h.id, legacy.state_json || '{}', legacy.updated_at || now);
      else insertData.run(h.id, '{}', now);
    }
  });
  tx();
}
migrateLegacyAccounts();

// Added after v1.5: lets a password change sign out every other device.
if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'password_changed_at')) {
  db.exec('ALTER TABLE users ADD COLUMN password_changed_at TEXT');
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MIN_PASSWORD = 8;
function validateCredentials({ email, name, password }, { needName = false } = {}) {
  if (!EMAIL_RE.test(email) || email.length > 254) return 'invalid email';
  if (needName && (!name || name.length > 80)) return 'invalid name';
  if (password !== undefined && (String(password).length < MIN_PASSWORD || String(password).length > 200)) return 'password too short';
  return null;
}

function auth(req, res, next) {
  try {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    const payload = jwt.verify(token, JWT_SECRET);
    const h = db.prepare('SELECT id,owner_user_id FROM households WHERE id=?').get(payload.householdId);
    if (!h || Number(h.owner_user_id) !== Number(payload.id)) throw new Error('invalid household');
    const u = db.prepare('SELECT password_changed_at FROM users WHERE id=?').get(payload.id);
    if (!u) throw new Error('no user');
    if (u.password_changed_at && payload.iat * 1000 < Date.parse(u.password_changed_at) - 1000) throw new Error('token predates password change');
    req.user = payload;
    req.householdId = h.id;
    next();
  } catch {
    res.status(401).json({ error: 'unauthorized' });
  }
}

function userView(id) {
  return db.prepare('SELECT id,email,name,created_at AS createdAt FROM users WHERE id=?').get(id);
}
function householdView(householdId) {
  return db.prepare('SELECT id,name,role,created_at AS createdAt FROM household_members WHERE household_id=? ORDER BY id').all(householdId);
}
function ensureHouseholdData(householdId) {
  const row = db.prepare('SELECT state_json,updated_at FROM household_data WHERE household_id=?').get(householdId);
  if (row) return row;
  const now = new Date().toISOString();
  db.prepare('INSERT INTO household_data(household_id,state_json,updated_at) VALUES(?,?,?)').run(householdId, '{}', now);
  return { state_json: '{}', updated_at: now };
}

app.post('/api/register', authLimiter, (req,res) => {
  const body = req.body || {};
  if (!body.email || !body.name || !body.password) return res.status(400).json({error:'missing fields'});
  if (process.env.ALLOW_REGISTRATION === 'false') return res.status(403).json({error:'registration is closed'});
  const email = String(body.email).trim().toLowerCase(), name = String(body.name).trim(), password = String(body.password);
  const bad = validateCredentials({ email, name, password }, { needName: true });
  if (bad) return res.status(400).json({error:bad});
  try {
    const now = new Date().toISOString();
    const hash = bcrypt.hashSync(password, 12);
    const info = db.prepare('INSERT INTO users(email,name,password_hash,created_at) VALUES(?,?,?,?)').run(email, name, hash, now);
    const id = Number(info.lastInsertRowid);
    const hInfo = db.prepare('INSERT INTO households(owner_user_id,created_at,updated_at) VALUES(?,?,?)').run(id, now, now);
    const householdId = Number(hInfo.lastInsertRowid);
    db.prepare('INSERT INTO household_members(household_id,name,role,created_at) VALUES(?,?,?,?)').run(householdId, name, 'owner', now);
    db.prepare('INSERT INTO household_data(household_id,state_json,updated_at) VALUES(?,?,?)').run(householdId, '{}', now);
    res.status(201).json({ok:true, user:userView(id)});
  } catch (e) {
    res.status(409).json({error:'email already exists'});
  }
});

// Used so a login for an unknown email takes as long as one for a known email.
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 12);
app.post('/api/login', authLimiter, (req,res) => {
  const { email, password } = req.body || {};
  const u = db.prepare('SELECT id,name,email,password_hash FROM users WHERE email=?').get(String(email||'').trim().toLowerCase());
  const ok = bcrypt.compareSync(String(password||''), u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok) return res.status(401).json({error:'invalid credentials'});
  let h = db.prepare('SELECT id FROM households WHERE owner_user_id=?').get(u.id);
  if (!h) {
    const now = new Date().toISOString();
    const hi = db.prepare('INSERT INTO households(owner_user_id,created_at,updated_at) VALUES(?,?,?)').run(u.id,now,now);
    h={id:Number(hi.lastInsertRowid)};
    db.prepare('INSERT OR IGNORE INTO household_members(household_id,name,role,created_at) VALUES(?,?,?,?)').run(h.id,u.name,'owner',now);
    ensureHouseholdData(h.id);
  }
  const token = jwt.sign({id:u.id,name:u.name,email:u.email,householdId:h.id}, JWT_SECRET, {expiresIn:'30d'});
  res.json({token,user:{...userView(u.id),householdId:h.id},household:householdView(h.id)});
});

app.get('/api/me', auth, (req,res) => res.json({...userView(req.user.id), householdId:req.householdId}));
app.put('/api/me', auth, (req,res) => {
  const name=String(req.body?.name||'').trim();
  const email=String(req.body?.email||'').trim().toLowerCase();
  if(!name||!email)return res.status(400).json({error:'missing fields'});
  const bad=validateCredentials({email,name},{needName:true});
  if(bad)return res.status(400).json({error:bad});
  try{
    db.prepare('UPDATE users SET name=?,email=? WHERE id=?').run(name,email,req.user.id);
    db.prepare("UPDATE household_members SET name=? WHERE household_id=? AND role='owner'").run(name,req.householdId);
    const h=new Date().toISOString();db.prepare('UPDATE households SET updated_at=? WHERE id=?').run(h,req.householdId);
    res.json({user:{...userView(req.user.id),householdId:req.householdId},household:householdView(req.householdId)});
  }catch{res.status(409).json({error:'email already exists'});}
});

// Change password. Every token issued before the change stops working; a fresh one is returned.
app.post('/api/me/password', auth, authLimiter, (req,res)=>{
  const current=String(req.body?.currentPassword||''), next=String(req.body?.newPassword||'');
  if(next.length<MIN_PASSWORD||next.length>200)return res.status(400).json({error:'password too short'});
  const u=db.prepare('SELECT id,name,email,password_hash FROM users WHERE id=?').get(req.user.id);
  if(!u||!bcrypt.compareSync(current,u.password_hash))return res.status(403).json({error:'wrong password'});
  const now=new Date().toISOString();
  db.prepare('UPDATE users SET password_hash=?,password_changed_at=? WHERE id=?').run(bcrypt.hashSync(next,12),now,u.id);
  const token=jwt.sign({id:u.id,name:u.name,email:u.email,householdId:req.householdId},JWT_SECRET,{expiresIn:'30d'});
  res.json({ok:true,token});
});
// Permanently delete the account and all of its data (household, members, state).
app.delete('/api/me', auth, authLimiter, (req,res)=>{
  const u=db.prepare('SELECT password_hash FROM users WHERE id=?').get(req.user.id);
  if(!u||!bcrypt.compareSync(String(req.body?.password||''),u.password_hash))return res.status(403).json({error:'wrong password'});
  db.prepare('DELETE FROM users WHERE id=?').run(req.user.id);
  res.json({ok:true});
});

app.get('/api/household', auth, (req,res)=>res.json({members:householdView(req.householdId)}));
app.post('/api/household/members', auth, (req,res)=>{
  const name=String(req.body?.name||'').trim();
  if(!name)return res.status(400).json({error:'name required'});
  if(name.length>80)return res.status(400).json({error:'name too long'});
  try{
    const info=db.prepare('INSERT INTO household_members(household_id,name,role,created_at) VALUES(?,?,?,?)').run(req.householdId,name,'member',new Date().toISOString());
    res.status(201).json({member:db.prepare('SELECT id,name,role,created_at AS createdAt FROM household_members WHERE id=?').get(info.lastInsertRowid),members:householdView(req.householdId)});
  }catch{res.status(409).json({error:'member already exists'});}
});
app.put('/api/household/members/:id', auth, (req,res)=>{
  const name=String(req.body?.name||'').trim();const id=Number(req.params.id);
  if(!name)return res.status(400).json({error:'name required'});
  const member=db.prepare('SELECT id,role FROM household_members WHERE id=? AND household_id=?').get(id,req.householdId);
  if(!member)return res.status(404).json({error:'member not found'});
  db.prepare('UPDATE household_members SET name=? WHERE id=? AND household_id=?').run(name,id,req.householdId);
  res.json({members:householdView(req.householdId)});
});
app.delete('/api/household/members/:id', auth, (req,res)=>{
  const id=Number(req.params.id);const member=db.prepare('SELECT role FROM household_members WHERE id=? AND household_id=?').get(id,req.householdId);
  if(!member)return res.status(404).json({error:'member not found'});
  if(member.role==='owner')return res.status(400).json({error:'owner cannot be removed'});
  db.prepare('DELETE FROM household_members WHERE id=? AND household_id=?').run(id,req.householdId);
  res.json({members:householdView(req.householdId)});
});

app.get('/api/state', auth, (req,res)=>{
  const row=ensureHouseholdData(req.householdId);
  res.json({state:JSON.parse(row.state_json||'{}'),updatedAt:row.updated_at});
});
app.put('/api/state', auth, (req,res)=>{
  const state=req.body?.state;
  if(!state||typeof state!=='object')return res.status(400).json({error:'invalid state'});
  const clientUpdatedAt=req.body?.updatedAt?String(req.body.updatedAt):null;
  const current=ensureHouseholdData(req.householdId);
  // Last-write-wins is intentional for this small shared household app. Every
  // client polls the server, so another device receives the newest state quickly.
  const now=new Date().toISOString();
  db.prepare('UPDATE household_data SET state_json=?,updated_at=? WHERE household_id=?').run(JSON.stringify(state),now,req.householdId);
  db.prepare('UPDATE households SET updated_at=? WHERE id=?').run(now,req.householdId);
  res.json({ok:true,updatedAt:now,previousUpdatedAt:current.updated_at,clientUpdatedAt});
});

let subscriptionCatalog={
  netflix:{name:'Netflix',category:'סטרימינג',source:'https://www.netflix.com/il/',plans:[{id:'basic',name:'בסיסית',amount:32.90},{id:'standard',name:'סטנדרטית',amount:54.90},{id:'premium',name:'פרימיום',amount:69.90}]},
  spotify:{name:'Spotify',category:'מוזיקה',source:'https://www.spotify.com/il-he/premium/',plans:[{id:'individual',name:'יחיד/ה',amount:23.90},{id:'student',name:'סטודנטים',amount:12.90},{id:'duo',name:'זוג',amount:33.90},{id:'family',name:'משפחה',amount:39.90}]},
  disneyplus:{name:'Disney+',category:'סטרימינג',source:'https://www.disneyplus.com/',plans:[{id:'standard',name:'Standard',amount:49.90},{id:'premium',name:'Premium',amount:69.90}]},
  appleicloud:{name:'iCloud+',category:'אחסון ענן',source:'https://www.apple.com/il/icloud/',plans:[{id:'50gb',name:'50GB',amount:3.90},{id:'200gb',name:'200GB',amount:11.90},{id:'2tb',name:'2TB',amount:39.90}]},
  googleone:{name:'Google One',category:'אחסון ענן',source:'https://one.google.com/intl/iw_il/about/',plans:[{id:'100gb',name:'100GB',amount:9.90},{id:'200gb',name:'200GB',amount:14.90},{id:'2tb',name:'2TB',amount:49.90}]},
  amazonprime:{name:'Amazon Prime',category:'קניות/סטרימינג',source:'https://www.amazon.com/prime',plans:[{id:'prime',name:'Prime',amount:35}]},
  youtube:{name:'YouTube Premium',category:'וידאו',source:'https://www.youtube.com/premium',plans:[{id:'individual',name:'יחיד/ה',amount:29.90},{id:'family',name:'משפחה',amount:59.90}]},
  microsoft365:{name:'Microsoft 365',category:'תוכנה',source:'https://www.microsoft.com/he-il/microsoft-365',plans:[{id:'personal',name:'Personal',amount:42},{id:'family',name:'Family',amount:52}]},
  dropbox:{name:'Dropbox',category:'אחסון ענן',source:'https://www.dropbox.com/buy',plans:[{id:'plus',name:'Plus 2TB',amount:36.90},{id:'family',name:'Family',amount:62.90}]},
  adobe:{name:'Adobe Creative Cloud',category:'תוכנה',source:'https://www.adobe.com/il_he/creativecloud/campaign/pricing.html',plans:[{id:'photo',name:'צילום',amount:105},{id:'single',name:'יישום יחיד',amount:119},{id:'pro',name:'Creative Cloud Pro',amount:360}]},
  canva:{name:'Canva',category:'עיצוב',source:'https://www.canva.com/pricing/',plans:[{id:'pro',name:'Pro',amount:55},{id:'business',name:'Business',amount:85}]},
  chatgpt:{name:'ChatGPT',category:'AI',source:'https://chatgpt.com/pricing/',plans:[{id:'plus',name:'Plus',amount:75},{id:'pro',name:'Pro',amount:750}]},
  claude:{name:'Claude',category:'AI',source:'https://www.anthropic.com/pricing',plans:[{id:'pro',name:'Pro',amount:75}]},
  notion:{name:'Notion',category:'פרודוקטיביות',source:'https://www.notion.com/pricing',plans:[{id:'plus',name:'Plus',amount:40},{id:'business',name:'Business',amount:80}]},
  zoom:{name:'Zoom',category:'פרודוקטיביות',source:'https://zoom.us/pricing',plans:[{id:'pro',name:'Pro',amount:65}]},
  strava:{name:'Strava',category:'כושר',source:'https://www.strava.com/subscribe',plans:[{id:'individual',name:'מנוי',amount:29.90}]},
  xbox:{name:'Xbox Game Pass',category:'גיימינג',source:'https://www.xbox.com/he-IL/xbox-game-pass',plans:[{id:'essential',name:'Essential',amount:29.90},{id:'premium',name:'Premium',amount:59.90},{id:'ultimate',name:'Ultimate',amount:89.90}]},
  playstation:{name:'PlayStation Plus',category:'גיימינג',source:'https://www.playstation.com/he-il/ps-plus/',plans:[{id:'essential',name:'Essential',amount:32.90},{id:'extra',name:'Extra',amount:54.90},{id:'deluxe',name:'Deluxe',amount:69.90}]},
  nordvpn:{name:'NordVPN',category:'אבטחה',source:'https://nordvpn.com/pricing/',plans:[{id:'standard',name:'Standard',amount:55},{id:'plus',name:'Plus',amount:65}]},
  grammarly:{name:'Grammarly',category:'פרודוקטיביות',source:'https://www.grammarly.com/plans',plans:[{id:'pro',name:'Pro',amount:60}]},
  linkedin:{name:'LinkedIn Premium',category:'קריירה',source:'https://www.linkedin.com/premium/',plans:[{id:'career',name:'Career',amount:120}]},
  duolingo:{name:'Duolingo',category:'לימודים',source:'https://www.duolingo.com/super',plans:[{id:'super',name:'Super',amount:55}]},
  fitness:{name:'חדר כושר',category:'כושר',source:'',plans:[{id:'monthly',name:'חודשי',amount:190}]}
};
const catalogFile=path.join(path.dirname(dbPath),'subscription-catalog.json');
try{if(fs.existsSync(catalogFile)){const saved=JSON.parse(fs.readFileSync(catalogFile,'utf8'));if(saved.catalog)subscriptionCatalog=saved.catalog;}}catch(e){console.warn('catalog load failed',e.message)}
const catalogMeta=()=>{try{return db.prepare('SELECT value FROM app_meta WHERE key=?').get('subscription_catalog_last_month')?.value||''}catch{return ''}};
function setCatalogMeta(key,value){db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,String(value));}
function extractIlsPrices(html){
  const prices=[];
  const jsonLd=[...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map(m=>m[1]);
  for(const raw of jsonLd){try{const j=JSON.parse(raw);const stack=Array.isArray(j)?j:[j];const walk=v=>{if(!v||typeof v!=='object')return;if(v.currency&&String(v.currency).toUpperCase()==='ILS'&&v.price!=null){const n=Number(String(v.price).replace(/,/g,''));if(Number.isFinite(n)&&n>0&&n<5000)prices.push(n);}Object.values(v).forEach(walk)};stack.forEach(walk);}catch{}}
  if(prices.length)return [...new Set(prices.map(x=>Math.round(x*100)/100))];
  for(const m of html.matchAll(/(?:₪|ILS|NIS)\s*([0-9]{1,4}(?:[.,][0-9]{1,2})?)/gi)){const n=Number(m[1].replace(',','.'));if(Number.isFinite(n)&&n>0&&n<5000)prices.push(n)}
  return [...new Set(prices.map(x=>Math.round(x*100)/100))];
}
async function refreshSubscriptionCatalogIfNeeded(force=false){
  const month=new Date().toISOString().slice(0,7);
  if(!force&&catalogMeta()===month)return {updated:false,checkedMonth:month};
  let changed=false;
  for(const [id,service] of Object.entries(subscriptionCatalog)){
    if(!service.source)continue;
    try{
      const r=await fetch(service.source,{headers:{'user-agent':'MoneyTracker subscription verifier/1.0','accept-language':'he-IL,en;q=0.8'},signal:AbortSignal.timeout(9000)});
      if(!r.ok)continue;
      const html=await r.text();const prices=extractIlsPrices(html);const plans=service.plans||[];
      // Only apply a price update when the source exposes exactly the same number of prices.
      // This avoids silently assigning the wrong price when a site redesign changes its markup.
      if(prices.length===plans.length){plans.forEach((p,i)=>{if(Number(p.amount)!==Number(prices[i])){p.amount=prices[i];changed=true;}});}
      service.checkedAt=new Date().toISOString();service.verification=prices.length===plans.length?'verified':'checked-no-safe-price-match';
    }catch(e){service.verification='check-failed';service.checkError=String(e.message||e).slice(0,120)}
  }
  try{fs.writeFileSync(catalogFile,JSON.stringify({country:'IL',currency:'ILS',checkedAt:new Date().toISOString(),catalog:subscriptionCatalog},null,2));}catch(e){console.warn('catalog save failed',e.message)}
  setCatalogMeta('subscription_catalog_last_month',month);
  return {updated:changed,checkedMonth:month};
}
// Anyone can read the catalog; a forced refresh (25+ outbound requests) needs a login.
const optionalAuth=(req,res,next)=>String(req.query.refresh||'')==='1'?auth(req,res,next):next();
app.get('/api/subscriptions/catalog', optionalAuth, async (req,res)=>{
  const force=String(req.query.refresh||'')==='1';
  try{const info=await refreshSubscriptionCatalogIfNeeded(force);res.json({country:'IL',currency:'ILS',catalog:subscriptionCatalog,updatedAt:new Date().toISOString(),...info});}
  catch(e){res.json({country:'IL',currency:'ILS',catalog:subscriptionCatalog,updatedAt:new Date().toISOString(),updated:false,error:'catalog refresh failed'});}
});

app.get('/api/health',(req,res)=>res.json({ok:true,db:'sqlite',persistent:true,catalogMonth:new Date().toISOString().slice(0,7)}));
setInterval(()=>{try{db.pragma('wal_checkpoint(PASSIVE)')}catch{}},60000);

app.use('/api',(req,res)=>res.status(404).json({error:'not found'}));
app.get(/^(?!\/api\/).*/, (req,res)=>{res.setHeader('Cache-Control','no-cache');res.sendFile(path.join(rootDir,'index.html'));});

// Malformed JSON, oversized bodies and unexpected errors return JSON instead of a stack trace.
app.use((err,req,res,next)=>{
  if(res.headersSent)return next(err);
  const status=err.status||err.statusCode||500;
  if(status>=500)console.error(err);
  res.status(status).json({error:status===413?'payload too large':status<500?'bad request':'server error'});
});

// Back up at startup and every 6 hours (the last 14 are kept in <data dir>/backups).
createDbBackup();
setInterval(createDbBackup,6*60*60*1000).unref();

const port=process.env.PORT||3000;
app.listen(port,()=>console.log(`MoneyTracker API listening on ${port}`));
