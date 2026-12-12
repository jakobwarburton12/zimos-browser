// ZimOS cloud browser worker. Runs on GitHub Actions (free, not on your PC).
// It reads jobs that ZimOS put in Supabase (cb_jobs), drives a real Chromium, and writes a screenshot back (cb_frames).
import { chromium } from 'playwright';

const BASE = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_KEY || '';
if (!BASE || !KEY) { console.error('SUPABASE_URL and SUPABASE_SERVICE_KEY secrets are missing.'); process.exit(1); }

const VW = 1000, VH = 600;                 // the size of the page picture ZimOS shows
const PART = 30000;                        // letters per piece of a picture
const MAX_JPEG = 150000;                   // bytes; ZimOS has room for about 190000
const IDLE_MS = 5 * 60 * 1000;             // stop after 5 quiet minutes
const MAX_MS = 50 * 60 * 1000;             // never run longer than this
const SESSION_IDLE_MS = 10 * 60 * 1000;

const H = { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rest(path, method = 'GET', body = undefined, prefer = '') {
  const headers = { ...H };
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(BASE + '/rest/v1/' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(method + ' ' + path.split('?')[0] + ' -> ' + res.status + ' ' + text.slice(0, 160));
  return text ? JSON.parse(text) : null;
}
const beat = () => rest('cb_worker?id=eq.1', 'PATCH', { beat: new Date().toISOString() }).catch((e) => console.error('beat', e.message));

const sessions = new Map();   // id -> { ctx, page, seq, used }
const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });

async function getSession(id) {
  let s = sessions.get(id);
  if (s) return s;
  const ctx = await browser.newContext({ viewport: { width: VW, height: VH }, locale: 'en-US', acceptDownloads: false });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  s = { ctx, page, seq: 0, used: Date.now() };
  const rows = await rest('cb_sessions?id=eq.' + id + '&select=seq,url');
  if (rows && rows[0]) {
    s.seq = rows[0].seq || 0;
    if (rows[0].url && /^https?:/i.test(rows[0].url)) { try { await page.goto(rows[0].url, { waitUntil: 'domcontentloaded', timeout: 20000 }); } catch (e) { /* the next step will show it */ } }
  }
  sessions.set(id, s);
  return s;
}

async function settle(page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {});
  await sleep(500);
}

async function sendFrame(id, s) {
  let buf = null;
  for (const q of [60, 40, 25]) {
    buf = await s.page.screenshot({ type: 'jpeg', quality: q });
    if (buf.length <= MAX_JPEG) break;
  }
  const b64 = buf.toString('base64');
  const rows = [];
  const seq = s.seq + 1;
  for (let i = 0, p = 0; i < b64.length; i += PART, p++) rows.push({ session: id, seq, part: p, data: b64.slice(i, i + PART) });
  await rest('cb_frames', 'POST', rows);
  let title = '';
  try { title = (await s.page.title()) || ''; } catch (e) { /* ignore */ }
  await rest('cb_sessions?id=eq.' + id, 'PATCH', { status: 'ready', msg: '', url: s.page.url().slice(0, 290), title: title.slice(0, 70), seq, w: VW, h: VH, parts: rows.length, last_seen: new Date().toISOString() });
  s.seq = seq;
  await rest('cb_frames?session=eq.' + id + '&seq=lt.' + seq, 'DELETE').catch(() => {});
}

async function run(job) {
  const id = job.session;
  const a1 = job.a1 || '', a2 = job.a2 || '';
  await rest('cb_sessions?id=eq.' + id, 'PATCH', { status: 'starting', msg: 'The cloud browser is working...' });
  if (job.op === 'close') {
    const old = sessions.get(id);
    if (old) { await old.ctx.close().catch(() => {}); sessions.delete(id); }
    await rest('cb_sessions?id=eq.' + id, 'PATCH', { status: 'closed', msg: 'Closed.' });
    return;
  }
  const s = await getSession(id);
  s.used = Date.now();
  const page = s.page;
  try {
    if (job.op === 'go') {
      if (!/^https?:\/\//i.test(a1)) throw new Error('Only http and https addresses can be opened.');
      await page.goto(a1, { waitUntil: 'domcontentloaded', timeout: 25000 });
    } else if (job.op === 'click') {
      await page.mouse.click(Math.max(0, Math.min(VW, Number(a1) || 0)), Math.max(0, Math.min(VH, Number(a2) || 0)));
    } else if (job.op === 'clicktext') {
      const t = a1.trim();
      const loc = page.getByRole('link', { name: t }).or(page.getByRole('button', { name: t })).or(page.getByText(t, { exact: false }));
      await loc.first().click({ timeout: 5000 });
    } else if (job.op === 'type') {
      await page.keyboard.type(a1, { delay: 15 });
      if (a2 === 'enter') await page.keyboard.press('Enter');
    } else if (job.op === 'key') {
      await page.keyboard.press(a1.slice(0, 20));
    } else if (job.op === 'scroll') {
      await page.mouse.wheel(0, Number(a1) || 500);
    } else if (job.op === 'back') {
      await page.goBack({ timeout: 10000 }).catch(() => {});
    } else if (job.op === 'forward') {
      await page.goForward({ timeout: 10000 }).catch(() => {});
    } else if (job.op === 'reload') {
      await page.reload({ timeout: 15000 }).catch(() => {});
    }
    await settle(page);
  } catch (e) {
    await rest('cb_sessions?id=eq.' + id, 'PATCH', { msg: String(e.message || e).split('\n')[0].slice(0, 150) }).catch(() => {});
    await sleep(300);
  }
  await sendFrame(id, s);
}

const started = Date.now();
let lastWork = Date.now();
console.log('ZimOS cloud browser is awake.');
while (Date.now() - started < MAX_MS && Date.now() - lastWork < IDLE_MS) {
  await beat();
  let jobs = [];
  try { jobs = (await rest('cb_jobs?status=eq.new&order=id.asc&limit=10')) || []; } catch (e) { console.error('poll', e.message); }
  for (const [id, s] of sessions) if (Date.now() - s.used > SESSION_IDLE_MS) { await s.ctx.close().catch(() => {}); sessions.delete(id); }
  if (!jobs.length) { await sleep(350); continue; }
  lastWork = Date.now();
  for (const job of jobs) {
    try {
      const claimed = await rest('cb_jobs?id=eq.' + job.id + '&status=eq.new', 'PATCH', { status: 'busy' }, 'return=representation');
      if (!claimed || !claimed.length) continue;
      await run(job);
    } catch (e) {
      console.error('job', job.id, e.message);
      await rest('cb_sessions?id=eq.' + job.session, 'PATCH', { status: 'error', msg: String(e.message || e).slice(0, 150) }).catch(() => {});
    }
    await rest('cb_jobs?id=eq.' + job.id, 'PATCH', { status: 'done' }).catch(() => {});
    lastWork = Date.now();
  }
}
await rest('cb_worker?id=eq.1', 'PATCH', { beat: null }).catch(() => {});
await browser.close();
console.log('Quiet for a while. Going to sleep.');
