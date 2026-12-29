'use strict';
const express = require('express');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const cookieParser = require('cookie-parser');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const listings = require('./listings');
const opportunities = require('./opportunities');
const verification = require('./verification');
const access = require('./access');
const qr = require('./qr');

const PORT = process.env.PORT || 3100;
const TZ = 'Pacific/Auckland';
const BRAND = 'Harcourts TGB Group';
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DAY_WINDOW = 14; // today plus the previous 13 days can be filled in or corrected
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, 'data.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL COLLATE NOCASE,
  pass_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'agent', active INTEGER NOT NULL DEFAULT 1,
  must_change INTEGER NOT NULL DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS entries(user_id INTEGER NOT NULL, week_start TEXT NOT NULL,
  door_knocks INTEGER NOT NULL DEFAULT 0, cold_calls INTEGER NOT NULL DEFAULT 0,
  appr_booked INTEGER NOT NULL DEFAULT 0, appr_done INTEGER NOT NULL DEFAULT 0,
  status TEXT DEFAULT '', status_day TEXT DEFAULT '', pipeline_count INTEGER NOT NULL DEFAULT 0, pipeline_note TEXT DEFAULT '',
  last_day TEXT DEFAULT '', updated_at TEXT, PRIMARY KEY(user_id, week_start));
CREATE TABLE IF NOT EXISTS activity(id INTEGER PRIMARY KEY, user_id INTEGER, day TEXT, ts TEXT, field TEXT, value TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS day_entries(
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  door_knocks INTEGER NOT NULL DEFAULT 0,
  cold_calls INTEGER NOT NULL DEFAULT 0,
  appr_booked INTEGER NOT NULL DEFAULT 0,
  appr_done INTEGER NOT NULL DEFAULT 0,
  letter_drops INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY(user_id, day));
CREATE TABLE IF NOT EXISTS weekly_metric_migration(
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,
  PRIMARY KEY(user_id, week_start));
CREATE INDEX IF NOT EXISTS day_entries_day ON day_entries(day);
CREATE TABLE IF NOT EXISTS pipeline_entries(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  address TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS pipeline_legacy_migration(
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS pipeline_entries_user ON pipeline_entries(user_id);
`);
db.exec(`
CREATE TABLE IF NOT EXISTS board_listings (
  id INTEGER PRIMARY KEY,
  source_key TEXT UNIQUE,
  origin TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  suburb TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  cv TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT '',
  asking_price TEXT NOT NULL DEFAULT '',
  sale_price TEXT NOT NULL DEFAULT '',
  condition_text TEXT NOT NULL DEFAULT '',
  hidden INTEGER NOT NULL DEFAULT 0,
  admin_edited INTEGER NOT NULL DEFAULT 0,
  source_rank INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS board_listings_status ON board_listings(status, hidden);
`);
{
  const boardCols = new Set(db.prepare('PRAGMA table_info(board_listings)').all().map(c => c.name));
  if (!boardCols.has('cond_price')) db.exec("ALTER TABLE board_listings ADD COLUMN cond_price TEXT NOT NULL DEFAULT ''");
  if (!boardCols.has('agent2')) db.exec('ALTER TABLE board_listings ADD COLUMN agent2 TEXT');
  if (!boardCols.has('listed_on')) db.exec('ALTER TABLE board_listings ADD COLUMN listed_on TEXT');
  // Listings are entered by hand. Drop rows that were only copied from the old website fetch.
  db.prepare("DELETE FROM board_listings WHERE origin='feed' AND COALESCE(admin_edited,0)=0").run();
}
opportunities.migrate(db);
verification.migrate(db);
opportunities.restoreVerifiedSold(db);
access.migrate(db);
qr.migrate(db);
const opportunityRuns = opportunities.createRunner({ db, log: (...parts) => console.log(...parts) });
if (process.env.OPPORTUNITIES_SCHEDULER !== '0') opportunityRuns.schedule();
const verificationChecks = verification.createChecker({
  db,
  log: (...parts) => console.log(...parts),
  baselineRunning: () => opportunityRuns.status().running,
});

// Entry order on every screen. Score = appr_done*5 + appr_booked*3 + cold_calls*0 + door_knocks*0 + letter_drops*0.
const METRICS = ['appr_done', 'appr_booked', 'cold_calls', 'door_knocks', 'letter_drops'];
const LABELS = { appr_done: 'Appraisals done', appr_booked: 'Appraisals booked', cold_calls: 'Cold calls', door_knocks: 'Door knocks', letter_drops: 'Letter / flyer drops' };
const DEFAULT_TARGETS = { appr_done: 30, appr_booked: 40, cold_calls: 1500, door_knocks: 1000, letter_drops: 500 };
const getSetting = k => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : null; };
const setSetting = (k, v) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);
const TV_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o or 1/l/i
const TV_CODE_RE = /^[abcdefghjkmnpqrstuvwxyz23456789]{6}$/;
function newTvCode() {
  let s = '';
  while (s.length < 6) {
    const b = crypto.randomBytes(1)[0];
    if (b < TV_ALPHABET.length * 8) s += TV_ALPHABET[b % TV_ALPHABET.length];
  }
  return s;
}
const currentTv = getSetting('tv_key');
if (!currentTv || !TV_CODE_RE.test(currentTv)) {
  if (currentTv) console.log('Replacing the long TV link with a 6-character code. The old link no longer works.');
  setSetting('tv_key', newTvCode());
}
if (!getSetting('targets')) setSetting('targets', JSON.stringify(DEFAULT_TARGETS));
else {
  const t = JSON.parse(getSetting('targets'));
  let changed = false;
  for (const m of METRICS) if (t[m] === undefined) { t[m] = DEFAULT_TARGETS[m]; changed = true; }
  if (changed) setSetting('targets', JSON.stringify(t));
}
const targetsNow = () => JSON.parse(getSetting('targets'));
// No monthly targets are stored. The TV scales the weekly target by the length of the calendar month.
function monthTargetsFromWeekly(month, weekly) {
  const days = Number(monthEnd(month).slice(8));
  const targets = {};
  METRICS.forEach(m => targets[m] = Math.round((weekly[m] || 0) * days / 7));
  return { days, targets, basis: 'weekly × days ÷ 7' };
}

// Admin bootstrap
const ADMIN_EMAIL = 'gary.bal@harcourts.co.nz';
if (!db.prepare('SELECT 1 FROM users WHERE email=?').get(ADMIN_EMAIL)) {
  const pw = process.env.ADMIN_INITIAL_PASSWORD || crypto.randomBytes(9).toString('base64url');
  db.prepare("INSERT INTO users(name,email,pass_hash,role,must_change) VALUES(?,?,?,'admin',1)").run('Gary Bal', ADMIN_EMAIL, bcrypt.hashSync(pw, 10));
  fs.writeFileSync(path.join(DATA_DIR, 'ADMIN_PASSWORD.txt'), `Admin login: ${ADMIN_EMAIL}\nTemporary password: ${pw}\n`, { mode: 0o600 });
}

// Copy each old weekly metric row onto that week's Monday once. letter_drops starts at 0.
// appr_done, appr_booked, door_knocks and cold_calls are copied as stored. The entries row is left in place.
function migrateWeeklyMetrics() {
  const pending = db.prepare(`SELECT e.user_id, e.week_start, e.door_knocks, e.cold_calls, e.appr_booked, e.appr_done
    FROM entries e WHERE NOT EXISTS (
      SELECT 1 FROM weekly_metric_migration m WHERE m.user_id=e.user_id AND m.week_start=e.week_start)`).all();
  const hasDay = db.prepare('SELECT 1 AS n FROM day_entries WHERE user_id=? AND day=?');
  const insertDay = db.prepare(`INSERT INTO day_entries(user_id,day,door_knocks,cold_calls,appr_booked,appr_done,letter_drops,updated_at)
    VALUES(?,?,?,?,?,?,0,datetime('now'))`);
  const mark = db.prepare('INSERT INTO weekly_metric_migration(user_id,week_start) VALUES(?,?)');
  db.transaction(rows => {
    for (const e of rows) {
      const any = e.door_knocks || e.cold_calls || e.appr_booked || e.appr_done;
      if (any && !hasDay.get(e.user_id, e.week_start)) insertDay.run(e.user_id, e.week_start, e.door_knocks || 0, e.cold_calls || 0, e.appr_booked || 0, e.appr_done || 0);
      mark.run(e.user_id, e.week_start);
    }
  })(pending);
}
migrateWeeklyMetrics();

// Stage dropdown, in order. Blank is not a stage.
const PIPELINE_STAGES = ['Appraised', 'Appraisal Booked', 'Hot', 'Warm', 'Cold'];
// Old stored values, and close spellings, become one of those five.
// Anything that is not an obvious equivalent, including a blank, becomes Warm.
const STAGE_EQUIVALENTS = {
  'appraisal booked': 'Appraisal Booked',
  'appraisals booked': 'Appraisal Booked',
  'appraised': 'Appraised',
  'appraisal done': 'Appraised',
  'appraisals done': 'Appraised',
  'hot': 'Hot',
  'warm': 'Warm',
  'cold': 'Cold',
};
function pipelineStageKey(raw) {
  return String(raw ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}
function canonicalPipelineStage(raw) {
  const s = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (PIPELINE_STAGES.includes(s)) return s;
  return STAGE_EQUIVALENTS[pipelineStageKey(s)] || null;
}
function cleanAddress(v) {
  const s = String(v ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().replace(/\s+/g, ' ');
  return s ? s.slice(0, 200) : null;
}
function cleanNotes(v) {
  return String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, 300);
}
function cleanStage(v) {
  const s = String(v ?? '').trim().replace(/\s+/g, ' ');
  return PIPELINE_STAGES.includes(s) ? s : null;
}
function migratedPipelineStage(raw) {
  return canonicalPipelineStage(raw) || 'Warm';
}

// Turn the carried-forward weekly pipeline figure into address rows, once per user.
// The latest entries row wins. A note becomes the address. A count with no note becomes one
// row that records the number. Older weekly snapshots stay on entries and are not copied again.
function migratePipelineEntries() {
  const users = db.prepare('SELECT id FROM users').all();
  const marked = db.prepare('SELECT 1 AS n FROM pipeline_legacy_migration WHERE user_id=?');
  const hasRows = db.prepare('SELECT 1 AS n FROM pipeline_entries WHERE user_id=? LIMIT 1');
  const latest = db.prepare('SELECT pipeline_count, pipeline_note FROM entries WHERE user_id=? ORDER BY week_start DESC LIMIT 1');
  const insert = db.prepare(`INSERT INTO pipeline_entries(user_id,address,notes,stage,created_at,updated_at)
    VALUES(?,?,?,'',datetime('now'),datetime('now'))`);
  const mark = db.prepare('INSERT INTO pipeline_legacy_migration(user_id) VALUES(?)');
  db.transaction(list => {
    for (const u of list) {
      if (marked.get(u.id)) continue;
      if (!hasRows.get(u.id)) {
        const e = latest.get(u.id);
        const note = String((e && e.pipeline_note) || '').trim().replace(/\s+/g, ' ');
        const count = e ? (e.pipeline_count || 0) : 0;
        if (note) {
          const rest = note.slice(200).trim();
          const countLine = count > 0 ? `Previously recorded as ${count} expected listings.` : '';
          insert.run(u.id, note.slice(0, 200), [rest, countLine].filter(Boolean).join(' ').slice(0, 300));
        } else if (count > 0) {
          insert.run(u.id, `Recorded count only: ${count} listings (no address was saved)`.slice(0, 200), '');
        }
      }
      mark.run(u.id);
    }
  })(users);
}
migratePipelineEntries();

// Rewrite stages saved before the five-stage list. Safe to run every start:
// a value that is already current is left as it is.
function migratePipelineStages() {
  const rows = db.prepare('SELECT id, stage FROM pipeline_entries').all();
  const update = db.prepare('UPDATE pipeline_entries SET stage=? WHERE id=?');
  const counts = new Map();
  db.transaction(list => {
    for (const row of list) {
      const next = migratedPipelineStage(row.stage);
      if (next === row.stage) continue;
      update.run(next, row.id);
      const from = row.stage;
      const bucket = counts.get(from) || { to: next, n: 0 };
      bucket.n += 1;
      counts.set(from, bucket);
    }
  })(rows);
  if (counts.size) {
    const detail = [...counts.entries()].map(([from, b]) => `${JSON.stringify(from)} -> ${b.to} (${b.n})`).join('; ');
    console.log('Updated pipeline stages. ' + detail);
  }
}
migratePipelineStages();

// ---- NZ date helpers ----
function nzDay(d = new Date()) { // YYYY-MM-DD in NZ
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function weekStartOf(day) { // Monday of the week containing day (YYYY-MM-DD)
  const [y, m, dd] = day.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, dd));
  const dow = (dt.getUTCDay() + 6) % 7; // Mon=0
  dt.setUTCDate(dt.getUTCDate() - dow);
  return dt.toISOString().slice(0, 10);
}
function addDays(day, n) { const [y, m, d] = day.split('-').map(Number); const dt = new Date(Date.UTC(y, m - 1, d + n)); return dt.toISOString().slice(0, 10); }
const QUOTES = [
  { text: 'Genius is one percent inspiration and ninety-nine percent perspiration.', author: 'Thomas Edison' },
  { text: 'Opportunity is missed by most people because it is dressed in overalls and looks like work.', author: 'Thomas Edison' },
  { text: 'Nothing in this world can take the place of persistence.', author: 'Calvin Coolidge' },
  { text: 'Do what you can, with what you have, where you are.', author: 'Theodore Roosevelt' },
  { text: 'Diligence is the mother of good luck.', author: 'Benjamin Franklin' },
  { text: 'Well done is better than well said.', author: 'Benjamin Franklin' },
  { text: 'Never leave that till tomorrow which you can do today.', author: 'Benjamin Franklin' },
  { text: 'Lost time is never found again.', author: 'Benjamin Franklin' },
  { text: 'He that is good for making excuses is seldom good for anything else.', author: 'Benjamin Franklin' },
  { text: 'Success is to be measured not so much by the position that one has reached in life as by the obstacles which he has overcome.', author: 'Booker T. Washington' },
  { text: 'Alone we can do so little; together we can do so much.', author: 'Helen Keller' },
  { text: "Whether you think you can, or you think you can't, you're right.", author: 'Henry Ford' },
  { text: 'A journey of a thousand miles begins with a single step.', author: 'Lao Tzu' },
  { text: 'We are what we repeatedly do. Excellence, then, is not an act but a habit.', author: 'Will Durant' },
  { text: 'People will forget what you said, people will forget what you did, but people will never forget how you made them feel.', author: 'Maya Angelou' },
  { text: 'You can have everything in life you want, if you will just help enough other people get what they want.', author: 'Zig Ziglar' },
  { text: 'There are no traffic jams on the extra mile.', author: 'Zig Ziglar' },
  { text: 'Your attitude, not your aptitude, will determine your altitude.', author: 'Zig Ziglar' },
  { text: 'Either you run the day, or the day runs you.', author: 'Jim Rohn' },
  { text: 'Success is nothing more than a few simple disciplines, practiced every day.', author: 'Jim Rohn' },
  { text: "Don't wish it were easier. Wish you were better.", author: 'Jim Rohn' },
  { text: 'Motivation is what gets you started. Habit is what keeps you going.', author: 'Jim Rohn' },
  { text: 'We become what we think about.', author: 'Earl Nightingale' },
  { text: 'Success is the progressive realization of a worthy ideal.', author: 'Earl Nightingale' },
  { text: 'Whatever the mind can conceive and believe, it can achieve.', author: 'Napoleon Hill' },
  { text: "Don't wait. The time will never be just right.", author: 'Napoleon Hill' },
  { text: 'Strength and growth come only through continuous effort and struggle.', author: 'Napoleon Hill' },
  { text: 'People rarely succeed unless they have fun in what they are doing.', author: 'Dale Carnegie' },
  { text: 'Take a chance. All life is a chance.', author: 'Dale Carnegie' },
  { text: 'I will persist until I succeed.', author: 'Og Mandino' },
  { text: 'I will act now.', author: 'Og Mandino' },
  { text: 'You can only grow if you are willing to feel awkward and uncomfortable when you try something new.', author: 'Brian Tracy' },
  { text: "Pretend that every single person you meet has a sign around his or her neck that says, 'Make me feel important.'", author: 'Mary Kay Ash' },
  { text: 'We fall forward to succeed.', author: 'Mary Kay Ash' },
  { text: "Dig your well before you're thirsty.", author: 'Harvey Mackay' },
  { text: 'A leader is one who knows the way, goes the way, and shows the way.', author: 'John C. Maxwell' },
  { text: 'Fail early, fail often, but always fail forward.', author: 'John C. Maxwell' },
  { text: "You don't have to be great to start, but you have to start to be great.", author: 'Les Brown' },
  { text: 'Sales are contingent upon the attitude of the salesman, not the attitude of the prospect.', author: 'W. Clement Stone' },
  { text: 'Thinking will not overcome fear, but action will.', author: 'W. Clement Stone' },
  { text: 'Force yourself to act enthusiastic, and you will become enthusiastic.', author: 'Frank Bettger' },
  { text: 'Success is your duty, obligation, and responsibility.', author: 'Grant Cardone' },
  { text: "People don't like to be sold, but they love to buy.", author: 'Jeffrey Gitomer' },
  { text: 'The path to success is to take massive, determined action.', author: 'Tony Robbins' },
  { text: 'The main thing is to keep the main thing the main thing.', author: 'Stephen R. Covey' },
  { text: 'Begin with the end in mind.', author: 'Stephen R. Covey' },
  { text: 'The best way to predict the future is to invent it.', author: 'Alan Kay' },
  { text: "I can accept failure. Everyone fails at something. But I can't accept not trying.", author: 'Michael Jordan' },
  { text: 'Rest at the end, not in the middle.', author: 'Kobe Bryant' },
  { text: 'I really think a champion is defined not by their wins but by how they can recover when they fall.', author: 'Serena Williams' },
  { text: 'There are no secrets to success. It is the result of preparation, hard work, and learning from failure.', author: 'Colin Powell' },
  { text: "It's quite simple, really. Double your rate of failure.", author: 'Thomas J. Watson' },
  { text: 'There is only one boss. The customer.', author: 'Sam Walton' },
  { text: 'The way to get started is to quit talking and begin doing.', author: 'Walt Disney' },
  { text: 'All our dreams can come true, if we have the courage to pursue them.', author: 'Walt Disney' },
  { text: 'The only way to do great work is to love what you do.', author: 'Steve Jobs' },
  { text: 'If somebody offers you an amazing opportunity but you are not sure you can do it, say yes, then learn how to do it later.', author: 'Richard Branson' },
  { text: "People don't buy what you do; they buy why you do it.", author: 'Simon Sinek' },
  { text: 'In a crowded marketplace, fitting in is failing.', author: 'Seth Godin' },
  { text: 'Under-promise and over-deliver.', author: 'Tom Peters' },
  { text: 'Success is the sum of small efforts, repeated day in and day out.', author: 'Robert Collier' },
  { text: 'You do not rise to the level of your goals. You fall to the level of your systems.', author: 'James Clear' },
  { text: 'Enthusiasm is common. Endurance is rare.', author: 'Angela Duckworth' },
  { text: 'Becoming is better than being.', author: 'Carol Dweck' },
  { text: 'What stands in the way becomes the way.', author: 'Marcus Aurelius' },
  { text: 'No one knows what he can do until he tries.', author: 'Publilius Syrus' },
  { text: 'They can because they think they can.', author: 'Virgil' },
  { text: 'What you do speaks so loudly that I cannot hear what you say.', author: 'Ralph Waldo Emerson' },
  { text: 'Make each day your masterpiece.', author: 'John Wooden' },
  { text: 'Do not let what you cannot do interfere with what you can do.', author: 'John Wooden' },
  { text: 'Perfection is not attainable, but if we chase perfection we can catch excellence.', author: 'Vince Lombardi' },
  { text: "It's not the will to win that matters. It's the will to prepare to win that matters.", author: 'Bear Bryant' },
  { text: "Success is a project that's always under construction.", author: 'Pat Summitt' },
  { text: 'Ability is what you are capable of doing. Motivation determines what you do. Attitude determines how well you do it.', author: 'Lou Holtz' },
  { text: 'A dream becomes a goal when action is taken toward its achievement.', author: 'Bo Bennett' },
  { text: 'What you do today can improve all your tomorrows.', author: 'Robin Sharma' },
  { text: 'The best advertising is done by satisfied customers.', author: 'Philip Kotler' },
  { text: "If you love life, don't waste time, for time is what life is made up of.", author: 'Bruce Lee' },
  { text: 'Tell the truth, but make the truth fascinating.', author: 'David Ogilvy' },
];
function quoteFor(day) {
  const [y, m, d] = day.split('-').map(Number);
  const n = Math.floor(Date.UTC(y, m - 1, d) / 86400000);
  const q = QUOTES[((n % QUOTES.length) + QUOTES.length) % QUOTES.length];
  return { text: q.text, author: q.author };
}
const thisWeek = () => weekStartOf(nzDay());
const validWeek = w => (typeof w === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(w)) ? weekStartOf(w) : thisWeek();
function validDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toISOString().slice(0, 10) === day ? day : null;
}
function editableDay(day) {
  const d = validDay(day);
  if (!d) return null;
  const today = nzDay();
  if (d > today || d < addDays(today, -(DAY_WINDOW - 1))) return null;
  return d;
}
function monthOf(day) { return day.slice(0, 7); }
function validMonth(s) {
  if (typeof s !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) return null;
  return s;
}
function monthEnd(month) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
function addMonths(month, n) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}
function recentDays(today = nzDay()) {
  const out = [];
  for (let i = 0; i < DAY_WINDOW; i++) out.push(addDays(today, -i));
  return out;
}

function ensureEntry(uid, week) {
  let e = db.prepare('SELECT * FROM entries WHERE user_id=? AND week_start=?').get(uid, week);
  if (!e) {
    // Pipeline addresses live in pipeline_entries, so a new week does not copy the old count or note.
    db.prepare('INSERT INTO entries(user_id,week_start) VALUES(?,?)').run(uid, week);
    e = db.prepare('SELECT * FROM entries WHERE user_id=? AND week_start=?').get(uid, week);
  }
  return e;
}
function blankMetrics() { const o = {}; METRICS.forEach(m => o[m] = 0); return o; }
function sumMetrics(uid, from, to) {
  const r = db.prepare(`SELECT ${METRICS.map(m => `COALESCE(SUM(${m}),0) AS ${m}`).join(',')} FROM day_entries WHERE user_id=? AND day>=? AND day<=?`).get(uid, from, to);
  const o = blankMetrics(); METRICS.forEach(m => o[m] = r[m] || 0); return o;
}
function scoreOf(r) { return (r.appr_done || 0) * 5 + (r.appr_booked || 0) * 3 + (r.cold_calls || 0) * 0 + (r.door_knocks || 0) * 0 + (r.letter_drops || 0) * 0; }
function enteredMetrics(r) { return METRICS.some(m => (r[m] || 0) > 0); }

// ---- app ----
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
const jsonSmall = express.json({ limit: '50kb' });
const jsonLarge = express.json({ limit: '8mb' });
app.use((req, res, next) => {
  if (req.path === '/api/admin/opportunities/sales' || req.path === '/api/admin/opportunities/export.csv' || req.path === '/api/admin/opportunities/owners') return jsonLarge(req, res, next);
  return jsonSmall(req, res, next);
});
app.use(cookieParser());
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); res.set('Referrer-Policy', 'no-referrer'); next(); });

const SESSION_DAYS = 180;
function auth(req) {
  const t = req.cookies.sid; if (!t) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token=?').get(t);
  if (!s || s.expires < Date.now()) return null;
  const u = db.prepare('SELECT id,name,email,role,active,must_change FROM users WHERE id=?').get(s.user_id);
  if (!u || !u.active) return null;
  return u;
}
// Scheduled jobs. A missing or blank ADMIN_API_KEY turns this off. "" is never a key.
const MACHINE_ADMIN = Object.freeze({
  id: 0, name: 'API key', email: 'api-key', role: 'admin', active: 1, must_change: 0,
});
function configuredAdminKey() {
  const value = process.env.ADMIN_API_KEY;
  if (typeof value !== 'string') return '';
  return value.trim();
}
function bearerToken(header) {
  if (typeof header !== 'string') return '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : '';
}
function sameSecret(expected, presented) {
  const a = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const b = crypto.createHash('sha256').update(presented, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}
function requestHasAdminKey(req) {
  const expected = configuredAdminKey();
  if (!expected) return false;
  const presented = [];
  const headerKey = req.get('x-admin-key');
  if (typeof headerKey === 'string' && headerKey.trim()) presented.push(headerKey.trim());
  const bearer = bearerToken(req.get('authorization'));
  if (bearer) presented.push(bearer);
  return presented.some(value => sameSecret(expected, value));
}
const requireUser = (req, res, next) => { const u = auth(req); if (!u) return res.status(401).json({ error: 'Not signed in' }); req.user = u; next(); };
const requireAdmin = (req, res, next) => {
  const u = auth(req);
  if (u && u.role === 'admin') { req.user = u; return next(); }
  if (requestHasAdminKey(req)) { req.user = MACHINE_ADMIN; return next(); }
  if (!u) return res.status(401).json({ error: 'Not signed in' });
  return res.status(403).json({ error: 'Admin only' });
};
app.use((req, res, next) => {
  try { access.observeRequest(db, req, res, auth); } catch (err) { /* a tracking failure must not block the dashboard */ }
  next();
});
// Basic CSRF guard: state-changing API calls must be JSON (forms from other sites can't send that cross-origin without CORS)
app.use('/api', (req, res, next) => { if (req.method === 'POST' && !req.is('application/json')) return res.status(415).json({ error: 'JSON required' }); next(); });

const attempts = new Map();
app.post('/api/login', (req, res) => {
  const ip = req.ip; const now = Date.now();
  const a = (attempts.get(ip) || []).filter(t => now - t < 15 * 60e3);
  if (a.length >= 20) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const { email, password } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(String(email || '').trim());
  if (!u || !u.active || !bcrypt.compareSync(String(password || ''), u.pass_hash)) { a.push(now); attempts.set(ip, a); return res.status(401).json({ error: 'Wrong email or password' }); }
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(token, u.id, now + SESSION_DAYS * 864e5);
  res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: SESSION_DAYS * 864e5, path: '/' });
  try { access.record(db, u.id, 'sign_in', 'login'); } catch (err) { /* sign-in still succeeds if the access log cannot be written */ }
  res.json({ ok: true, role: u.role, must_change: !!u.must_change });
});
app.post('/api/logout', (req, res) => { if (req.cookies.sid) db.prepare('DELETE FROM sessions WHERE token=?').run(req.cookies.sid); res.clearCookie('sid', { path: '/' }); res.json({ ok: true }); });
app.post('/api/password', requireUser, (req, res) => {
  const { current, next: nw } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  if (!bcrypt.compareSync(String(current || ''), u.pass_hash)) return res.status(400).json({ error: 'Current password is wrong' });
  if (String(nw || '').length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
  db.prepare('UPDATE users SET pass_hash=?, must_change=0 WHERE id=?').run(bcrypt.hashSync(String(nw), 10), u.id);
  db.prepare('DELETE FROM sessions WHERE user_id=? AND token<>?').run(u.id, req.cookies.sid);
  res.json({ ok: true });
});

function listWeeks() {
  const days = db.prepare('SELECT DISTINCT day FROM day_entries').all().map(r => weekStartOf(r.day));
  const legacy = db.prepare('SELECT DISTINCT week_start FROM entries').all().map(r => r.week_start);
  return [...new Set([...days, ...legacy, thisWeek()])].sort().reverse().slice(0, 104);
}
function listMonths() {
  const months = db.prepare("SELECT DISTINCT substr(day,1,7) AS m FROM day_entries").all().map(r => r.m);
  return [...new Set([...months, monthOf(nzDay())])].sort().reverse().slice(0, 36);
}
function pipelineCountMap() {
  return Object.fromEntries(db.prepare('SELECT user_id, COUNT(*) AS n FROM pipeline_entries GROUP BY user_id').all().map(r => [r.user_id, r.n]));
}
function weekDays(week) { const out = []; for (let i = 0; i < 7; i++) out.push(addDays(week, i)); return out; }
function dailyTotals(week, userId) {
  const from = week, to = addDays(week, 6);
  const cols = METRICS.map(m => `COALESCE(SUM(${userId ? '' : 'd.'}${m}),0) AS ${m}`).join(',');
  const rows = userId
    ? db.prepare(`SELECT day, ${cols} FROM day_entries WHERE user_id=? AND day>=? AND day<=? GROUP BY day`).all(userId, from, to)
    : db.prepare(`SELECT d.day AS day, ${cols} FROM day_entries d JOIN users u ON u.id=d.user_id WHERE u.role='agent' AND u.active=1 AND d.day>=? AND d.day<=? GROUP BY d.day`).all(from, to);
  const by = Object.fromEntries(rows.map(r => [r.day, r]));
  return weekDays(week).map(day => {
    const src = by[day] || {};
    const o = { day };
    METRICS.forEach(m => o[m] = src[m] || 0);
    return o;
  });
}
function teamData(week) {
  const today = nzDay();
  const from = week, to = addDays(week, 6);
  const pipes = pipelineCountMap();
  const agents = db.prepare("SELECT id,name FROM users WHERE role='agent' AND active=1 ORDER BY name").all();
  const rows = agents.map(a => {
    const sums = sumMetrics(a.id, from, to);
    const r = { id: a.id, name: a.name, entered: enteredMetrics(sums) };
    Object.assign(r, sums);
    r.pipeline_count = pipes[a.id] || 0;
    r.score = scoreOf(r);
    return r;
  });
  const totals = blankMetrics(); METRICS.forEach(m => totals[m] = rows.reduce((s, r) => s + r[m], 0));
  totals.pipeline_count = rows.reduce((s, r) => s + r.pipeline_count, 0);
  return { brand: BRAND, view: 'week', week, week_end: to, today, rows, totals, targets: targetsNow(),
    daily: dailyTotals(week), quote: quoteFor(today), entered_count: rows.filter(r => r.entered).length, agent_count: rows.length, labels: LABELS };
}
function monthData(month) {
  const today = nzDay();
  const from = month + '-01', to = monthEnd(month);
  const agents = db.prepare("SELECT id,name FROM users WHERE role='agent' AND active=1 ORDER BY name").all();
  const rows = agents.map(a => {
    const sums = sumMetrics(a.id, from, to);
    const r = { id: a.id, name: a.name, entered: enteredMetrics(sums) };
    Object.assign(r, sums);
    r.score = scoreOf(r);
    return r;
  });
  const totals = blankMetrics(); METRICS.forEach(m => totals[m] = rows.reduce((s, r) => s + r[m], 0));
  totals.pipeline_count = 0;
  return { brand: BRAND, view: 'month', month, month_start: from, month_end: to, today, rows, totals, targets: targetsNow(),
    quote: quoteFor(today), entered_count: rows.filter(r => r.entered).length, agent_count: rows.length, labels: LABELS };
}

function dayRow(uid, day) {
  return db.prepare('SELECT * FROM day_entries WHERE user_id=? AND day=?').get(uid, day) || { user_id: uid, day, ...blankMetrics() };
}
function saveDayMetrics(uid, day, patch) {
  const cur = dayRow(uid, day);
  const next = {};
  METRICS.forEach(m => next[m] = patch[m] === undefined ? (cur[m] || 0) : patch[m]);
  db.prepare(`INSERT INTO day_entries(user_id,day,${METRICS.join(',')},updated_at) VALUES(?,?,${METRICS.map(() => '?').join(',')},datetime('now'))
    ON CONFLICT(user_id,day) DO UPDATE SET ${METRICS.map(m => `${m}=excluded.${m}`).join(',')}, updated_at=datetime('now')`)
    .run(uid, day, ...METRICS.map(m => next[m]));
  db.prepare("INSERT INTO activity(user_id,day,ts,field,value) VALUES(?,?,datetime('now'),?,?)").run(uid, day, 'day', JSON.stringify(next).slice(0, 200));
  return dayRow(uid, day);
}

// --- agent ---
app.get('/api/me', requireUser, (req, res) => {
  const today = nzDay();
  if (req.query.day && !editableDay(req.query.day)) return res.status(400).json({ error: 'Pick today or a day in the last 14 days' });
  const day = req.query.day ? editableDay(req.query.day) : today;
  const w = thisWeek(); ensureEntry(req.user.id, w); const t = teamData(w);
  const month = monthOf(today);
  const entry = dayRow(req.user.id, day);
  res.json({
    user: req.user, today, day, recent_days: recentDays(today),
    entry,
    week: { week: w, week_end: addDays(w, 6), ...sumMetrics(req.user.id, w, addDays(w, 6)) },
    month: { month, ...sumMetrics(req.user.id, month + '-01', monthEnd(month)) },
    daily: dailyTotals(w, req.user.id),
    team: { totals: t.totals, targets: t.targets, entered_count: t.entered_count, agent_count: t.agent_count, week: w, week_end: t.week_end },
    labels: LABELS
  });
});
app.post('/api/me/inc', requireUser, (req, res) => {
  const { field } = req.body || {}; const delta = Number((req.body || {}).delta) || 1;
  if (!METRICS.includes(field) || Math.abs(delta) > 100) return res.status(400).json({ error: 'Bad field' });
  const day = (req.body || {}).day ? editableDay((req.body || {}).day) : nzDay();
  if (!day) return res.status(400).json({ error: 'Pick today or a day in the last 14 days' });
  const cur = dayRow(req.user.id, day);
  const patch = {}; patch[field] = Math.max(0, (cur[field] || 0) + delta);
  res.json({ ok: true, entry: saveDayMetrics(req.user.id, day, patch) });
});
app.post('/api/me/entry', requireUser, (req, res) => {
  const b = req.body || {};
  const metricPatch = {};
  for (const m of METRICS) if (b[m] !== undefined) metricPatch[m] = Math.max(0, Math.min(100000, parseInt(b[m], 10) || 0));
  if (!Object.keys(metricPatch).length) return res.status(400).json({ error: 'Nothing to save' });
  const day = b.day ? editableDay(b.day) : nzDay();
  if (!day) return res.status(400).json({ error: 'Pick today or a day in the last 14 days' });
  saveDayMetrics(req.user.id, day, metricPatch);
  res.json({ ok: true });
});
app.get('/api/me/history', requireUser, (req, res) => {
  const days = db.prepare('SELECT * FROM day_entries WHERE user_id=? ORDER BY day DESC LIMIT 400').all(req.user.id);
  const byWeek = new Map();
  for (const d of days) {
    const w = weekStartOf(d.day);
    if (!byWeek.has(w)) byWeek.set(w, { week_start: w, ...blankMetrics() });
    const row = byWeek.get(w);
    METRICS.forEach(m => row[m] += d[m] || 0);
  }
  res.json([...byWeek.values()].sort((a, b) => b.week_start.localeCompare(a.week_start)).slice(0, 26));
});

function pipelineId(v) { const id = Number(v); return Number.isInteger(id) && id > 0 ? id : null; }
function ownPipeline(userId, id) {
  return db.prepare('SELECT id, address, notes, stage, created_at, updated_at FROM pipeline_entries WHERE id=? AND user_id=?').get(id, userId);
}
app.get('/api/me/pipeline', requireUser, (req, res) => {
  const entries = db.prepare('SELECT id, address, notes, stage, created_at, updated_at FROM pipeline_entries WHERE user_id=? ORDER BY id DESC').all(req.user.id);
  res.json({ entries, stages: PIPELINE_STAGES });
});
app.get('/api/me/pipeline/:id', requireUser, (req, res) => {
  const id = pipelineId(req.params.id);
  const row = id && ownPipeline(req.user.id, id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});
app.post('/api/me/pipeline', requireUser, (req, res) => {
  const b = req.body || {};
  const address = cleanAddress(b.address);
  if (!address) return res.status(400).json({ error: 'Property address is required' });
  const stage = cleanStage(b.stage);
  if (!stage) return res.status(400).json({ error: 'Pick a stage' });
  const info = db.prepare(`INSERT INTO pipeline_entries(user_id,address,notes,stage,created_at,updated_at) VALUES(?,?,?,?,datetime('now'),datetime('now'))`)
    .run(req.user.id, address, cleanNotes(b.notes), stage);
  res.json({ ok: true, entry: ownPipeline(req.user.id, Number(info.lastInsertRowid)) });
});
app.post('/api/me/pipeline/:id', requireUser, (req, res) => {
  const id = pipelineId(req.params.id);
  const row = id && ownPipeline(req.user.id, id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {};
  const address = b.address === undefined ? row.address : cleanAddress(b.address);
  if (!address) return res.status(400).json({ error: 'Property address is required' });
  const stage = b.stage === undefined ? row.stage : cleanStage(b.stage);
  if (!stage) return res.status(400).json({ error: 'Pick a stage' });
  const notes = b.notes === undefined ? row.notes : cleanNotes(b.notes);
  db.prepare(`UPDATE pipeline_entries SET address=?, notes=?, stage=?, updated_at=datetime('now') WHERE id=? AND user_id=?`).run(address, notes, stage, id, req.user.id);
  const entry = ownPipeline(req.user.id, id);
  if (!entry) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true, entry });
});
app.post('/api/me/pipeline/:id/delete', requireUser, (req, res) => {
  const id = pipelineId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Not found' });
  const changed = db.prepare('DELETE FROM pipeline_entries WHERE id=? AND user_id=?').run(id, req.user.id);
  if (!changed.changes) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

// --- TV (short code) ---
const tvFails = new Map();
function tvBlocked(ip) {
  const now = Date.now();
  const a = (tvFails.get(ip) || []).filter(t => now - t < 10 * 60e3);
  tvFails.set(ip, a);
  return a.length >= 10;
}
function tvNoteFail(ip) {
  const now = Date.now();
  const a = (tvFails.get(ip) || []).filter(t => now - t < 10 * 60e3);
  a.push(now);
  tvFails.set(ip, a);
}
function tvCodeOk(raw) {
  const code = String(raw || '').trim().toLowerCase();
  return !!code && code === getSetting('tv_key');
}
function setTvCookie(req, res) {
  res.cookie('tv', getSetting('tv_key'), { httpOnly: true, sameSite: 'lax', secure: !!req.secure, maxAge: 365 * 864e5, path: '/' });
}
function tvCodePage(msg) {
  const note = msg ? `<p class="err">${msg}</p>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TV code · Harcourts TGB Group</title>
<style>html,body{margin:0;height:100%;background:#071630;color:#fff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}.box{min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:48px 24px;text-align:center}h1{font-size:42px;font-weight:800;letter-spacing:-.03em;margin:0 0 12px}p.lead{color:#9BB0CC;font-size:22px;margin:0 0 28px}input{font-family:inherit;font-size:64px;font-weight:800;line-height:1;letter-spacing:.28em;text-align:center;text-transform:lowercase;width:min(640px,92vw);padding:22px 12px;border-radius:18px;border:3px solid #00ADEF;background:#0B1F3A;color:#fff}button{margin-top:22px;font-size:28px;font-weight:800;padding:18px 48px;border:0;border-radius:16px;background:#00ADEF;color:#071630}p.err{color:#FCA5A5;font-size:24px;margin:22px 0 0}</style></head>
<body><form class="box" method="get" action="/tv"><h1>Harcourts <span style="color:#00ADEF;font-weight:300">TGB Group</span></h1><p class="lead">Type the 6-character TV code</p><input name="key" maxlength="6" autocapitalize="none" autocomplete="off" spellcheck="false" autofocus inputmode="text" aria-label="TV code"><button type="submit">Open the board</button>${note}</form></body></html>`;
}
function tvReject(req, res, json) {
  if (tvBlocked(req.ip)) {
    if (json) return res.status(429).json({ error: 'Too many attempts. Try again in 10 minutes.' });
    return res.status(429).type('html').send(tvCodePage('Too many tries. Wait 10 minutes.'));
  }
  tvNoteFail(req.ip);
  if (json) return res.status(403).json({ error: 'Bad key' });
  return res.status(403).type('html').send(tvCodePage('That code is not right.'));
}
app.get('/api/tv', (req, res) => {
  // The board is public. A key is optional so older /tv?key= links still work.
  // A wrong key is still rejected. No key returns the same read-only payload.
  const given = req.query.key != null && String(req.query.key) !== '' ? String(req.query.key).trim().toLowerCase() : '';
  if (given && !tvCodeOk(given)) return tvReject(req, res, true);
  const t = teamData(thisWeek());
  const md = monthData(monthOf(t.today));
  const scaled = monthTargetsFromWeekly(md.month, t.targets);
  t.month = md.month;
  t.month_totals = blankMetrics();
  METRICS.forEach(m => t.month_totals[m] = md.totals[m] || 0);
  t.month_targets = scaled.targets;
  t.month_days = scaled.days;
  t.month_target_basis = scaled.basis;
  // Counts and scores only. No addresses, and no check-in status.
  t.rows = t.rows.map(r => ({ name: r.name, entered: r.entered, pipeline_count: r.pipeline_count, appr_done: r.appr_done, appr_booked: r.appr_booked, cold_calls: r.cold_calls, door_knocks: r.door_knocks, letter_drops: r.letter_drops, score: r.score }));
  res.set('Cache-Control', 'no-store'); res.json(t);
});

// --- admin ---
app.get('/api/admin/summary', requireAdmin, (req, res) => {
  const view = req.query.view === 'month' ? 'month' : 'week';
  const weeks = listWeeks();
  const months = listMonths();
  if (view === 'month') {
    const month = validMonth(req.query.month) || monthOf(nzDay());
    const cur = monthData(month); const prev = monthData(addMonths(month, -1));
    const prevBy = Object.fromEntries(prev.rows.map(r => [r.id, r]));
    cur.rows.forEach(r => { const p = prevBy[r.id] || {}; r.last = {}; METRICS.forEach(m => r.last[m] = p[m] || 0); });
    res.json({ ...cur, last_totals: prev.totals, last_month: prev.month, weeks, months, tv_key: getSetting('tv_key'), missing: cur.rows.filter(r => !r.entered).map(r => r.name), targets_apply: false, me: { id: req.user.id, must_change: !!req.user.must_change } });
  } else {
    const w = validWeek(req.query.week); const cur = teamData(w); const prev = teamData(addDays(w, -7));
    const prevBy = Object.fromEntries(prev.rows.map(r => [r.id, r]));
    cur.rows.forEach(r => { const p = prevBy[r.id] || {}; r.last = {}; METRICS.forEach(m => r.last[m] = p[m] || 0); });
    res.json({ ...cur, last_totals: prev.totals, last_week: prev.week, weeks, months, tv_key: getSetting('tv_key'), missing: cur.rows.filter(r => !r.entered).map(r => r.name), targets_apply: true, me: { id: req.user.id, must_change: !!req.user.must_change } });
  }
});
app.get('/api/admin/users', requireAdmin, (req, res) => res.json(db.prepare('SELECT id,name,email,role,active,must_change,created_at FROM users ORDER BY role, name').all()));
function httpError(status, error) { const e = new Error(error); e.status = status; return e; }
function assertKeepsActiveAdmin(u) {
  if (!u || u.role !== 'admin' || !u.active) return;
  const others = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND active=1 AND id!=?").get(u.id).n;
  if (others < 1) throw httpError(400, 'There must be at least one active admin');
}
app.post('/api/admin/users', requireAdmin, (req, res) => {
  const { name, email, password, role } = req.body || {};
  const nextRole = role == null || String(role).trim() === '' ? 'agent' : String(role).trim();
  if (nextRole !== 'agent' && nextRole !== 'admin') return res.status(400).json({ error: 'Role must be agent or admin' });
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email || ''))) return res.status(400).json({ error: 'Name and a valid email are needed' });
  if (String(password || '').length < 6) return res.status(400).json({ error: 'Temporary password must be at least 6 characters' });
  try { const r = db.prepare('INSERT INTO users(name,email,pass_hash,role,must_change) VALUES(?,?,?,?,1)').run(String(name).trim().slice(0, 80), String(email).trim(), bcrypt.hashSync(String(password), 10), nextRole); res.json({ ok: true, id: r.lastInsertRowid }); }
  catch (e) { res.status(400).json({ error: 'That email already has an account' }); }
});
app.post('/api/admin/users/:id/reset', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (id === Number(req.user.id)) return res.status(400).json({ error: "You can't reset your own password here" });
  const pw = String((req.body || {}).password || ''); if (pw.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  const u = db.prepare('SELECT id FROM users WHERE id=?').get(id); if (!u) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE users SET pass_hash=?, must_change=1 WHERE id=?').run(bcrypt.hashSync(pw, 10), id);
  db.prepare('DELETE FROM sessions WHERE user_id=?').run(id); res.json({ ok: true });
});
app.post('/api/admin/users/:id/active', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const active = (req.body || {}).active ? 1 : 0;
  try {
    db.transaction(() => {
      const u = db.prepare('SELECT id, role, active FROM users WHERE id=?').get(id);
      if (!u) throw httpError(404, 'Not found');
      if (!active) assertKeepsActiveAdmin(u);
      if (id === Number(req.user.id)) throw httpError(400, "You can't deactivate yourself");
      db.prepare('UPDATE users SET active=? WHERE id=?').run(active, id);
      if (!active) db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    }).immediate();
  } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }
  res.json({ ok: true });
});
app.delete('/api/admin/users/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  try {
    db.transaction(() => {
      const u = db.prepare('SELECT id, role, active FROM users WHERE id=?').get(id);
      if (!u) throw httpError(404, 'Not found');
      assertKeepsActiveAdmin(u);
      if (id === Number(req.user.id)) throw httpError(400, "You can't delete yourself");
      ['sessions', 'entries', 'activity'].forEach(t => db.prepare(`DELETE FROM ${t} WHERE user_id=?`).run(id));
      db.prepare('DELETE FROM users WHERE id=?').run(id);
    }).immediate();
  } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }
  res.json({ ok: true });
});
app.get('/api/admin/agent/:id/history', requireAdmin, (req, res) => res.json(db.prepare('SELECT * FROM day_entries WHERE user_id=? ORDER BY day DESC LIMIT 120').all(req.params.id)));
app.post('/api/admin/targets', requireAdmin, (req, res) => {
  const t = {}; METRICS.forEach(m => t[m] = Math.max(0, parseInt((req.body || {})[m], 10) || 0)); setSetting('targets', JSON.stringify(t)); res.json({ ok: true, targets: t });
});
app.post('/api/admin/tvkey', requireAdmin, (req, res) => { const k = newTvCode(); setSetting('tv_key', k); res.json({ ok: true, tv_key: k }); });

// All-time KPI history. Not run on startup. entries and weekly_metric_migration go too:
// the boot migration copies any unmarked weekly row back into day_entries.
const KPI_ACTIVITY_TABLES = ['day_entries', 'entries', 'activity'];
const KPI_ACTIVITY_OPTIONAL = ['weekly_metric_migration'];
function clearKpiActivity() {
  const deleted = {};
  db.transaction(() => {
    for (const name of [...KPI_ACTIVITY_TABLES, ...KPI_ACTIVITY_OPTIONAL]) {
      if (!/^[a-z_]+$/.test(name)) throw new Error('Bad table');
      const present = db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type='table' AND name=?").get(name);
      if (!present) {
        if (KPI_ACTIVITY_TABLES.includes(name)) throw new Error('Missing ' + name);
        deleted[name] = 0;
        continue;
      }
      deleted[name] = db.prepare(`DELETE FROM ${name}`).run().changes;
    }
  }).immediate();
  return deleted;
}
app.post('/api/admin/clear-activity', requireAdmin, (req, res) => {
  const deleted = clearKpiActivity();
  console.log(`Admin ${req.user.email} cleared KPI activity: ${JSON.stringify(deleted)}`);
  res.json({ ok: true, deleted });
});
function csvEsc(v) { v = v == null ? '' : String(v); if (/^[=+\-@]/.test(v)) v = "'" + v; return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
function sendCsv(res, filename, head, rows) {
  const csv = [head.join(','), ...rows.map(r => head.map(h => csvEsc(r[h])).join(','))].join('\n');
  res.set('Content-Type', 'text/csv'); res.set('Content-Disposition', `attachment; filename="${filename}"`); res.send(csv);
}
app.get('/api/admin/export.csv', requireAdmin, (req, res) => {
  const grain = ['day', 'week', 'month'].includes(req.query.grain) ? req.query.grain : 'day';
  const all = req.query.all === '1';
  const agents = db.prepare("SELECT id,name,email FROM users WHERE role='agent' ORDER BY name").all();
  if (grain === 'day') {
    let rows;
    if (all) rows = db.prepare("SELECT d.*, u.name, u.email FROM day_entries d JOIN users u ON u.id=d.user_id WHERE u.role='agent' ORDER BY d.day DESC, u.name").all();
    else if (validMonth(req.query.month)) rows = db.prepare("SELECT d.*, u.name, u.email FROM day_entries d JOIN users u ON u.id=d.user_id WHERE u.role='agent' AND d.day>=? AND d.day<=? ORDER BY d.day DESC, u.name").all(req.query.month + '-01', monthEnd(req.query.month));
    else { const w = validWeek(req.query.week); rows = db.prepare("SELECT d.*, u.name, u.email FROM day_entries d JOIN users u ON u.id=d.user_id WHERE u.role='agent' AND d.day>=? AND d.day<=? ORDER BY d.day DESC, u.name").all(w, addDays(w, 6)); }
    return sendCsv(res, `tgb-daily-${all ? 'all' : (validMonth(req.query.month) || validWeek(req.query.week))}.csv`, ['day', 'name', 'email', ...METRICS, 'updated_at'], rows);
  }
  if (grain === 'month') {
    const months = all ? listMonths() : [validMonth(req.query.month) || monthOf(nzDay())];
    const rows = [];
    for (const month of months) for (const a of agents) {
      const sums = sumMetrics(a.id, month + '-01', monthEnd(month));
      if (!enteredMetrics(sums)) continue;
      rows.push({ month, name: a.name, email: a.email, ...sums });
    }
    return sendCsv(res, `tgb-month-${all ? 'all' : months[0]}.csv`, ['month', 'name', 'email', ...METRICS], rows);
  }
  const weeks = all ? listWeeks() : [validWeek(req.query.week)];
  const rows = [];
  for (const week of weeks) for (const a of agents) {
    const sums = sumMetrics(a.id, week, addDays(week, 6));
    const e = db.prepare('SELECT pipeline_count, pipeline_note FROM entries WHERE user_id=? AND week_start=?').get(a.id, week);
    if (!enteredMetrics(sums) && !e) continue;
    // pipeline_count / pipeline_note remain the old weekly snapshot. Address rows are a separate CSV.
    rows.push({ week_start: week, week_end: addDays(week, 6), name: a.name, email: a.email, ...sums, pipeline_count: e ? e.pipeline_count : 0, pipeline_note: e ? e.pipeline_note : '' });
  }
  sendCsv(res, `tgb-week-${all ? 'all' : weeks[0]}.csv`, ['week_start', 'week_end', 'name', 'email', ...METRICS, 'pipeline_count', 'pipeline_note'], rows);
});

function pipelineAgents(userId) {
  if (userId) {
    const one = db.prepare("SELECT id, name, email, active FROM users WHERE id=? AND role='agent'").get(userId);
    return one ? [one] : null;
  }
  return db.prepare("SELECT id, name, email, active FROM users WHERE role='agent' ORDER BY name").all();
}
function pipelineGrouped(userId) {
  const agents = pipelineAgents(userId);
  if (!agents) return null;
  const stmt = db.prepare('SELECT id, address, notes, stage, created_at, updated_at FROM pipeline_entries WHERE user_id=? ORDER BY id DESC');
  return agents.map(a => {
    const entries = stmt.all(a.id);
    return { id: a.id, name: a.name, email: a.email, active: a.active, count: entries.length, entries };
  });
}
app.get('/api/admin/pipeline', requireAdmin, (req, res) => {
  if (req.query.user_id !== undefined && !pipelineId(req.query.user_id)) return res.status(404).json({ error: 'Not found' });
  const grouped = pipelineGrouped(req.query.user_id ? Number(req.query.user_id) : null);
  if (!grouped) return res.status(404).json({ error: 'Not found' });
  res.json({ agents: grouped });
});
app.get('/api/admin/pipeline.csv', requireAdmin, (req, res) => {
  if (req.query.user_id !== undefined && !pipelineId(req.query.user_id)) return res.status(404).json({ error: 'Not found' });
  const grouped = pipelineGrouped(req.query.user_id ? Number(req.query.user_id) : null);
  if (!grouped) return res.status(404).json({ error: 'Not found' });
  const rows = [];
  for (const a of grouped) for (const e of [...a.entries].reverse()) rows.push({ name: a.name, email: a.email, address: e.address, notes: e.notes, stage: e.stage, created_at: e.created_at, updated_at: e.updated_at });
  sendCsv(res, 'tgb-pipeline.csv', ['name', 'email', 'address', 'notes', 'stage', 'created_at', 'updated_at'], rows);
});

// --- listings board (admins only; separate from the public /tv KPI board) ---
function boardRow(row) {
  return {
    id: row.id,
    status: row.status,
    name: row.name,
    address: row.address,
    suburb: row.suburb,
    agent: row.agent,
    agent2: row.agent2 || null,
    cv: row.cv,
    method: row.method,
    asking_price: row.asking_price,
    sale_price: row.sale_price,
    condition_text: row.condition_text,
    cond_price: row.cond_price || '',
    listed_on: row.listed_on || null,
    created_at: row.created_at || '',
    hidden: !!row.hidden,
    origin: row.origin,
    admin_edited: !!row.admin_edited,
    updated_at: row.updated_at,
  };
}
function boardTvMonth() {
  const v = getSetting('board_tv_month') || '';
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(v) ? v : '';
}
function aucklandDayFromUtc(sqliteTs) {
  if (!sqliteTs) return nzDay();
  const text = String(sqliteTs);
  const iso = text.includes('T') ? text : text.replace(' ', 'T') + 'Z';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return text.slice(0, 10);
  return nzDay(dt);
}
function rowMonth(row) {
  if (row.listed_on && /^\d{4}-\d{2}-\d{2}$/.test(row.listed_on)) return row.listed_on.slice(0, 7);
  return aucklandDayFromUtc(row.created_at).slice(0, 7);
}
function activeBoardMonth() {
  return boardTvMonth() || nzDay().slice(0, 7);
}
function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-NZ', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}
function visibleBoard(status) {
  const month = activeBoardMonth();
  return db.prepare(`SELECT * FROM board_listings WHERE hidden=0 AND status=?
    ORDER BY datetime(COALESCE(listed_on, created_at)) DESC, id DESC`).all(status)
    .filter(row => rowMonth(row) === month)
    .map(boardRow);
}
function boardMonthChoices() {
  const months = new Set([nzDay().slice(0, 7), activeBoardMonth()]);
  for (const row of db.prepare('SELECT listed_on, created_at FROM board_listings').all()) months.add(rowMonth(row));
  return [...months].filter(Boolean).sort().reverse();
}
app.get('/api/board', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const month = activeBoardMonth();
  res.json({
    brand: BRAND,
    refresh_minutes: 6,
    month,
    month_label: monthLabel(month),
    tv_month: boardTvMonth(),
    new: visibleBoard('new'),
    sold: visibleBoard('sold'),
    conditional: visibleBoard('conditional'),
  });
});
app.get('/api/board/agents', requireAdmin, (req, res) => {
  res.json({ agents: db.prepare("SELECT id, name FROM users WHERE role='agent' AND active=1 ORDER BY name").all() });
});
app.get('/api/board/manage', requireAdmin, (req, res) => {
  const items = db.prepare(`SELECT * FROM board_listings
    ORDER BY CASE status WHEN 'new' THEN 0 WHEN 'sold' THEN 1 ELSE 2 END, datetime(COALESCE(listed_on, created_at)) DESC, id DESC`).all().map(boardRow);
  const month = activeBoardMonth();
  res.json({ items, tv_month: boardTvMonth(), month, month_label: monthLabel(month), months: boardMonthChoices() });
});
app.post('/api/board/month', requireAdmin, (req, res) => {
  const raw = String((req.body || {}).month ?? '').trim();
  if (raw && !/^\d{4}-(0[1-9]|1[0-2])$/.test(raw)) return res.status(400).json({ error: 'Choose a month, or current month' });
  setSetting('board_tv_month', raw);
  const month = activeBoardMonth();
  res.json({ ok: true, tv_month: boardTvMonth(), month, month_label: monthLabel(month) });
});
app.post('/api/board/items', requireAdmin, (req, res) => {
  const parsed = listings.readBoardInput(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const v = parsed.value;
  const r = db.prepare(`INSERT INTO board_listings(
    origin, status, name, address, suburb, agent, agent2, cv, method, asking_price, sale_price, condition_text, cond_price, listed_on,
    hidden, admin_edited, created_at, updated_at)
    VALUES('manual',?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,datetime('now'),datetime('now'))`).run(
    v.status, v.name, v.address, v.suburb, v.agent, v.agent2, v.cv, v.method, v.asking_price, v.sale_price, v.condition_text, v.cond_price, v.listed_on, v.hidden);
  res.json({ ok: true, id: r.lastInsertRowid });
});
app.post('/api/board/items/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT id FROM board_listings WHERE id=?').get(id);
  if (!row) return res.status(404).json({ error: 'Listing not found' });
  const parsed = listings.readBoardInput(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const v = parsed.value;
  db.prepare(`UPDATE board_listings SET status=?, name=?, address=?, suburb=?, agent=?, agent2=?, cv=?, method=?,
    asking_price=?, sale_price=?, condition_text=?, cond_price=?, listed_on=?, hidden=?, admin_edited=1, updated_at=datetime('now') WHERE id=?`).run(
    v.status, v.name, v.address, v.suburb, v.agent, v.agent2, v.cv, v.method, v.asking_price, v.sale_price, v.condition_text, v.cond_price, v.listed_on, v.hidden, id);
  res.json({ ok: true });
});
app.get('/api/admin/opportunities', requireAdmin, (req, res) => {
  const data = opportunities.queryOpportunities(db, {
    suburb: req.query.suburb || '',
    district: req.query.district || '',
    category: req.query.category || '',
    type: req.query.type || '',
    min_days: req.query.min_days,
    max_days: req.query.max_days,
    suburbs: req.query.suburbs || '',
    sort: req.query.sort || 'days',
    dir: req.query.dir || 'desc',
  });
  data.run = opportunityRuns.status();
  verification.decorate(db, data.rows);
  if (req.query.verification) {
    data.rows = data.rows.filter(row => row.verification === req.query.verification);
    data.shown = data.rows.length;
  }
  res.json(data);
});
app.get('/api/admin/qr', requireAdmin, (req, res) => {
  res.json({ links: qr.listLinks(db) });
});
app.post('/api/admin/qr', requireAdmin, (req, res) => {
  const result = qr.createLink(db, req.body || {});
  if (result.error) return res.status(400).json({ error: result.error });
  res.json(result);
});
app.post('/api/admin/qr/:code', requireAdmin, (req, res) => {
  const result = qr.updateLink(db, req.params.code, req.body || {});
  if (result.error) return res.status(result.error === 'Link not found' ? 404 : 400).json({ error: result.error });
  res.json(result);
});
app.get('/api/admin/qr/scans.csv', requireAdmin, (req, res) => {
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="qr-scans.csv"');
  res.send(qr.scansCsv(qr.scanRows(db)));
});
app.get('/api/admin/qr/:code/code.png', requireAdmin, async (req, res) => {
  const row = db.prepare('SELECT code FROM qr_links WHERE code=?').get(String(req.params.code || '').toLowerCase());
  if (!row) return res.status(404).json({ error: 'Link not found' });
  const png = await qr.qrPng(row.code);
  res.set('Content-Type', 'image/png');
  res.set('Content-Disposition', `attachment; filename="qr-${row.code}.png"`);
  res.send(png);
});
app.get('/api/admin/qr/:code/code.svg', requireAdmin, async (req, res) => {
  const row = db.prepare('SELECT code FROM qr_links WHERE code=?').get(String(req.params.code || '').toLowerCase());
  if (!row) return res.status(404).json({ error: 'Link not found' });
  const svg = await qr.qrSvg(row.code);
  res.set('Content-Type', 'image/svg+xml; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="qr-${row.code}.svg"`);
  res.send(svg);
});
app.get('/api/admin/access', requireAdmin, (req, res) => {
  const data = access.report(db, { week: req.query.week || 'current' });
  if (data.error) return res.status(400).json({ error: data.error });
  res.json(data);
});
app.get('/api/admin/access.csv', requireAdmin, (req, res) => {
  const data = access.report(db, { week: req.query.week || 'current' });
  if (data.error) return res.status(400).json({ error: data.error });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="access.csv"');
  res.send(access.reportCsv(data));
});
app.get('/api/admin/access/logins', requireAdmin, (req, res) => {
  const data = access.rangeReport(db, { from: req.query.from, to: req.query.to });
  if (data.error) return res.status(400).json({ error: data.error });
  res.json(data);
});
app.get('/api/admin/opportunities/verification/status', requireAdmin, (req, res) => {
  const body = verificationChecks.status();
  body.crawl_active = body.crawl_active || opportunityRuns.status().running;
  res.json(body);
});
app.post('/api/admin/opportunities/verification/run', requireAdmin, (req, res) => {
  const trigger = req.body && req.body.trigger === 'routine' ? 'routine' : 'manual';
  const job = verificationChecks.start(trigger);
  if (job.deferred) {
    return res.status(409).json({
      error: 'The OneRoof crawl is still running. This check waits until that crawl has finished.',
      deferred: true,
      crawl_active: true,
    });
  }
  if (job.noBaseline) {
    return res.status(409).json({
      error: 'No completed full crawl of the tracked suburbs yet.',
      no_baseline: true,
    });
  }
  if (!job.started) return res.status(409).json({ error: 'A verification check is already running', run: verificationChecks.status().run });
  res.status(202).json({ ok: true, run: verificationChecks.status().run });
});
app.get('/api/admin/opportunities/verification/report', requireAdmin, (req, res) => {
  res.json({
    crawl: verification.latestFullCrawl(db),
    rows: verification.reportRows(db, { category: req.query.category || '', suburb: req.query.suburb || '' }),
  });
});
app.get('/api/admin/opportunities/verification/report.csv', requireAdmin, (req, res) => {
  const rows = verification.reportRows(db, { category: req.query.category || '', suburb: req.query.suburb || '' });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="withdrawn-checks.csv"');
  res.send(verification.reportCsv(rows));
});
app.post('/api/admin/opportunities/verification/evidence', requireAdmin, async (req, res) => {
  try {
    const result = await verification.submitEvidence(db, req.body || {});
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: 'Evidence could not be saved' });
  }
});
app.get('/api/admin/opportunities/history', requireAdmin, (req, res) => {
  const url = String(req.query.url || '');
  if (!url) return res.status(400).json({ error: 'Missing listing' });
  const history = opportunities.priceHistory(db, url);
  if (!history) return res.status(404).json({ error: 'Listing not found' });
  res.json(history);
});
app.get('/api/admin/opportunities/status', requireAdmin, (req, res) => {
  res.json(opportunityRuns.status());
});
app.post('/api/admin/opportunities/run', requireAdmin, (req, res) => {
  const suburbs = req.body && Array.isArray(req.body.suburbs) ? req.body.suburbs.map(name => String(name || '').trim()).filter(Boolean) : null;
  if (req.body && req.body.suburbs != null && !suburbs.length) {
    return res.status(400).json({ error: 'Pick at least one suburb' });
  }
  const job = opportunityRuns.start('manual', suburbs ? { suburbs } : {});
  if (job.error) return res.status(400).json({ error: job.error });
  if (!job.started) return res.status(409).json({ error: 'A collection is already running', run: opportunityRuns.status() });
  res.status(202).json({ ok: true, run: opportunityRuns.status() });
});
app.post('/api/admin/opportunities/sales', requireAdmin, (req, res) => {
  const csv = req.body && typeof req.body.csv === 'string' ? req.body.csv : '';
  if (!csv.trim()) return res.status(400).json({ error: 'Choose a REINZ CSV file first' });
  const result = opportunities.importReinzCsv(db, csv);
  if (result.error) return res.status(400).json({ error: result.error });
  res.json(result);
});
app.get('/api/admin/opportunities/reinz/pending', requireAdmin, (req, res) => {
  res.json(opportunities.reinzPending(db));
});
app.post('/api/admin/opportunities/reinz/result', requireAdmin, (req, res) => {
  const result = opportunities.submitReinzResult(db, req.body || {});
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  res.json(result);
});
app.get('/api/admin/opportunities/outreach', requireAdmin, (req, res) => {
  res.json(opportunities.outreachPayload(db));
});
app.get('/api/admin/opportunities/outreach.csv', requireAdmin, (req, res) => {
  const data = opportunities.outreachPayload(db);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="outreach.csv"');
  res.send(opportunities.outreachCsv(data.outreach));
});
app.post('/api/admin/opportunities/owner', requireAdmin, (req, res) => {
  const result = opportunities.setOwner(db, req.body && req.body.url, req.body && req.body.owner_name);
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  res.json(result);
});
app.post('/api/admin/opportunities/owners', requireAdmin, (req, res) => {
  const csv = req.body && typeof req.body.csv === 'string' ? req.body.csv : '';
  if (!csv.trim()) return res.status(400).json({ error: 'Choose an owner CSV file first' });
  const result = opportunities.importOwners(db, csv);
  if (result.error) return res.status(400).json({ error: result.error });
  res.json(result);
});
app.post('/api/admin/opportunities/export.csv', requireAdmin, (req, res) => {
  const rows = opportunities.rowsForExport(db, req.body || {});
  verification.decorate(db, rows);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="opportunities.csv"');
  res.send(opportunities.toCsv(rows));
});
app.post('/api/board/items/:id/delete', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const r = db.prepare('DELETE FROM board_listings WHERE id=?').run(id);
  if (!r.changes) return res.status(404).json({ error: 'Listing not found' });
  res.json({ ok: true });
});

// --- pages ---
const page = f => (req, res) => res.sendFile(path.join(__dirname, 'public', f));
app.get('/manifest.webmanifest', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.type('application/manifest+json');
  res.sendFile(path.join(__dirname, 'public', 'manifest.webmanifest'));
});
app.get('/sw.js', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.type('application/javascript');
  res.sendFile(path.join(__dirname, 'public', 'sw.js'));
});
app.get('/', (req, res) => { const u = auth(req); if (!u) return res.redirect('/login'); res.redirect(u.role === 'admin' ? '/admin' : '/me'); });
app.get('/login', page('login.html'));
app.get('/me', (req, res) => auth(req) ? page('agent.html')(req, res) : res.redirect('/login'));
app.get('/admin', (req, res) => { const u = auth(req); if (!u) return res.redirect('/login'); if (u.role !== 'admin') return res.redirect('/me'); page('admin.html')(req, res); });
app.get('/q/:code', (req, res) => {
  const code = String(req.params.code || '').toLowerCase();
  const link = /^[a-z0-9]{4,12}$/.test(code)
    ? db.prepare('SELECT * FROM qr_links WHERE code=?').get(code)
    : null;
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.type('html');
  if (!link || !link.active) return res.send(qr.inactivePage());
  try { qr.recordScan(db, link, req); } catch (err) { /* still offer the text if the log cannot be written */ }
  res.send(qr.scanPage(link, req.get('user-agent')));
});
app.get('/qr', (req, res) => {
  const u = auth(req);
  if (!u) return res.redirect('/login?next=' + encodeURIComponent('/qr'));
  if (u.role !== 'admin') return res.redirect('/me');
  res.set('Cache-Control', 'no-store');
  return page('qr.html')(req, res);
});
app.get('/access', (req, res) => {
  const u = auth(req);
  if (!u) return res.redirect('/login?next=' + encodeURIComponent('/access'));
  if (u.role !== 'admin') return res.redirect('/me');
  res.set('Cache-Control', 'no-store');
  return page('access.html')(req, res);
});
function opportunitiesDenied() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Opportunities · ${BRAND}</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"></head>
<body style="margin:0;min-height:100vh;background:#0B1F3A;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center">
<div style="max-width:520px;padding:32px"><h1 style="font-weight:800">Harcourts <span style="color:#00ADEF;font-weight:300">TGB Group</span></h1>
<p>Opportunities is only for admins.</p><p><a href="/me" style="color:#8FD9F8">Back to your numbers</a></p></div></body></html>`;
}
function openOpportunities(file, nextPath) {
  return (req, res) => {
    const u = auth(req);
    if (!u) return res.redirect('/login?next=' + encodeURIComponent(nextPath));
    if (u.role !== 'admin') return res.status(403).type('html').send(opportunitiesDenied());
    res.set('Cache-Control', 'no-store');
    return page(file)(req, res);
  };
}
app.get('/opportunities/outreach', openOpportunities('outreach.html', '/opportunities/outreach'));
app.get('/opportunities', openOpportunities('opportunities.html', '/opportunities'));
function boardDenied() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Listings board · ${BRAND}</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"></head>
<body style="margin:0;min-height:100vh;background:#0B1F3A;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center">
<div style="max-width:520px;padding:32px"><h1 style="font-weight:800">Harcourts <span style="color:#00ADEF;font-weight:300">TGB Group</span></h1>
<p>This listings board is only for admins.</p><p><a href="/me" style="color:#8FD9F8">Back to your numbers</a></p></div></body></html>`;
}
function openBoard(file) {
  return (req, res) => {
    const u = auth(req);
    const next = req.path === '/board/manage' ? '/board/manage' : req.path === '/board/add' ? '/board/add' : '/board';
    if (!u) return res.redirect('/login?next=' + encodeURIComponent(next));
    if (u.role !== 'admin') return res.status(403).type('html').send(boardDenied());
    res.set('Cache-Control', 'no-store');
    return page(file)(req, res);
  };
}
app.get('/board/manage', openBoard('board-manage.html'));
app.get('/board/add', openBoard('board-add.html'));
app.get('/board', openBoard('board.html'));
app.get('/board/', openBoard('board.html'));
function openTv(req, res) {
  if (req.query.key != null && String(req.query.key) !== '') {
    if (tvCodeOk(req.query.key)) { setTvCookie(req, res); return res.redirect('/tv'); }
    return tvReject(req, res, false);
  }
  res.set('Cache-Control', 'no-store');
  return page('tv.html')(req, res);
}
app.get('/tv', openTv);
app.get('/tv/', openTv);
app.get('/tv/:code', (req, res) => {
  if (tvCodeOk(req.params.code)) { setTvCookie(req, res); return res.redirect('/tv'); }
  return tvReject(req, res, false);
});
app.use('/static', express.static(path.join(__dirname, 'public', 'static'), { maxAge: '1h' }));
app.get('/healthz', (req, res) => res.json({ ok: true }));

setInterval(() => db.prepare('DELETE FROM sessions WHERE expires<?').run(Date.now()), 36e5).unref();
app.listen(PORT, () => console.log(`${BRAND} dashboard on :${PORT}`));
