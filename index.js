
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import { fileURLToPath } from 'url';
import { v4 as uuidv4 } from 'uuid';

dotenv.config();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(cors({ origin: process.env.ALLOWED_ORIGIN || '*' }));

const PORT = process.env.PORT || 8080;
const DATA_DIR = path.join(__dirname, 'data');
const readJSON = (p) => JSON.parse(fs.readFileSync(path.join(DATA_DIR, p), 'utf-8'));
const writeJSON = (p, data) => fs.writeFileSync(path.join(DATA_DIR, p), JSON.stringify(data, null, 2), 'utf-8');

const BRANCH_CENTER = {
  lat: parseFloat(process.env.BRANCH_CENTER_LAT || '26.289256'),
  lng: parseFloat(process.env.BRANCH_CENTER_LNG || '50.204637'),
  radius_m: parseFloat(process.env.BRANCH_RADIUS_M || '150')
};

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1))*Math.cos(toRad(lat2))*Math.sin(dLon/2)**2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return R * c;
}
function inGeofence(lat, lng) {
  const d = haversine(BRANCH_CENTER.lat, BRANCH_CENTER.lng, lat, lng);
  return d <= BRANCH_CENTER.radius_m;
}

function signToken(payload) {
  const secret = process.env.JWT_SECRET || 'dev_secret';
  return jwt.sign(payload, secret, { expiresIn: '12h' });
}
function verifyToken(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if(!token) return res.status(401).json({ error: 'NO_TOKEN' });
  try {
    const secret = process.env.JWT_SECRET || 'dev_secret';
    req.user = jwt.verify(token, secret);
    next();
  } catch(err) {
    return res.status(401).json({ error: 'INVALID_TOKEN' });
  }
}

app.get('/api/health', (req,res)=> res.json({ ok: true, branch: BRANCH_CENTER, time: new Date().toISOString() }));

app.post('/api/enroll', (req,res)=> {
  const { national_id, name, branch='الخبر', embedding } = req.body || {};
  if(!national_id || !name || !embedding) return res.status(400).json({ error: 'MISSING_FIELDS' });
  const employees = readJSON('employees.json');
  if(employees.find(e=> e.national_id === national_id)) return res.status(409).json({ error: 'ALREADY_EXISTS' });
  employees.push({ id: uuidv4(), national_id, name, branch, embedding, created_at: new Date().toISOString() });
  writeJSON('employees.json', employees);
  res.json({ ok: true });
});

function cosineSim(a, b){
  let dot=0, na=0, nb=0;
  const L = Math.min(a.length, b.length);
  for(let i=0;i<L;i++){ dot += a[i]*b[i]; na += a[i]*a[i]; nb += b[i]*b[i]; }
  na = Math.sqrt(na); nb = Math.sqrt(nb);
  return (na && nb) ? dot/(na*nb) : 0;
}
app.post('/api/verify', (req,res)=> {
  const { national_id, embedding } = req.body || {};
  if(!national_id || !embedding) return res.status(400).json({ error: 'MISSING_FIELDS' });
  const employees = readJSON('employees.json');
  const emp = employees.find(e=> e.national_id === national_id);
  if(!emp) return res.status(404).json({ error: 'NOT_FOUND' });
  const score = cosineSim(emp.embedding, embedding);
  const matched = score >= 0.90;
  if(!matched) return res.status(401).json({ matched, score });
  const token = signToken({ national_id, name: emp.name, branch: emp.branch });
  res.json({ matched, score, token });
});

app.post('/api/attendance/check-in', verifyToken, (req,res)=> {
  const { lat, lng, timestamp } = req.body || {};
  if(typeof lat!=='number'||typeof lng!=='number') return res.status(400).json({ error: 'MISSING_GPS' });
  const inside = inGeofence(lat, lng);
  if(!inside) return res.status(403).json({ error: 'OUT_OF_GEOFENCE' });
  const attendance = readJSON('attendance.json');
  attendance.push({
    national_id: req.user.national_id,
    name: req.user.name,
    branch: req.user.branch,
    type: 'check-in',
    lat, lng,
    timestamp: timestamp || new Date().toISOString()
  });
  writeJSON('attendance.json', attendance);
  res.json({ ok: true, inside });
});

app.post('/api/attendance/check-out', verifyToken, (req,res)=> {
  const { lat, lng, timestamp } = req.body || {};
  if(typeof lat!=='number'||typeof lng!=='number') return res.status(400).json({ error: 'MISSING_GPS' });
  const inside = inGeofence(lat, lng);
  if(!inside) return res.status(403).json({ error: 'OUT_OF_GEOFENCE' });
  const attendance = readJSON('attendance.json');
  attendance.push({
    national_id: req.user.national_id,
    name: req.user.name,
    branch: req.user.branch,
    type: 'check-out',
    lat, lng,
    timestamp: timestamp || new Date().toISOString()
  });
  writeJSON('attendance.json', attendance);
  res.json({ ok: true, inside });
});

app.post('/api/track/ping', verifyToken, (req,res)=> {
  const { lat, lng, timestamp } = req.body || {};
  if(typeof lat!=='number'||typeof lng!=='number') return res.status(400).json({ error: 'MISSING_GPS' });
  const date = (timestamp? new Date(timestamp): new Date()).toISOString().slice(0,10);
  const tracks = readJSON('tracks.json');
  const key = req.user.national_id + '|' + date;
  tracks[key] = tracks[key] || [];
  tracks[key].push({ lat, lng, timestamp: timestamp || new Date().toISOString() });
  writeJSON('tracks.json', tracks);
  res.json({ ok: true });
});

app.get('/api/attendance', (req,res)=> {
  const { date, national_id } = req.query;
  const data = readJSON('attendance.json');
  const out = data.filter(r =>
    (!date || r.timestamp.slice(0,10)===date) &&
    (!national_id || r.national_id===national_id)
  );
  res.json(out);
});
app.get('/api/track', (req,res)=> {
  const { date, national_id } = req.query;
  const d = date || new Date().toISOString().slice(0,10);
  const key = (national_id||'') + '|' + d;
  const tracks = readJSON('tracks.json');
  res.json(tracks[key] || []);
});
app.get('/api/config', (req,res)=> res.json(BRANCH_CENTER));

app.listen(PORT, ()=> console.log('Server on :' + PORT));
