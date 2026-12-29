'use strict';

// Long-on-market list for the suburbs in data/tracked-suburbs.js.
// Reads public OneRoof suburb search pages (HTML with an embedded Next.js
// flight payload) and REINZ CSV uploads. The app does not log in to REINZ.
// Tables are additive. Nothing here writes the KPI or listings-board tables.

const fs = require('fs');
const path = require('path');
const verification = require('./verification');
const { TRACKED_SUBURBS } = require('./data/tracked-suburbs');
const { NEW_BUILD } = require('./data/new-build');

// A listed home is stale only after more than this many days. 60 means day 61.
const MIN_DAYS = 60;

const BASE = 'https://www.oneroof.co.nz';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
// OneRoof puts this many homes on a search page. It is not a cap. The scan
// keeps going until the page is short or the reported total is reached.
const PAGE_SIZE = 40;
const TZ = 'Pacific/Auckland';

const SUFFIX = {
  rd: 'road', st: 'street', ave: 'avenue', av: 'avenue', pl: 'place',
  cres: 'crescent', cr: 'crescent', tce: 'terrace', ter: 'terrace',
  dr: 'drive', pde: 'parade', ln: 'lane', hwy: 'highway', cct: 'circuit',
  cl: 'close', gr: 'grove', bvd: 'boulevard', blvd: 'boulevard',
  ct: 'court', crt: 'court', esp: 'esplanade', gdns: 'gardens',
  sq: 'square', gln: 'glen', qy: 'quay',
};

let aliasMap = null;

function suburbRecord(value) {
  if (!aliasMap) {
    aliasMap = new Map();
    for (const row of TRACKED_SUBURBS) {
      const names = [row.name, row.oneroof, row.key, ...(row.aliases || [])];
      for (const name of names) {
        if (!name) continue;
        aliasMap.set(normaliseSuburb(name), row);
      }
    }
  }
  return aliasMap.get(normaliseSuburb(value)) || null;
}

function canonSuburb(value) {
  const row = suburbRecord(value);
  return row ? row.key : normaliseSuburb(value);
}

function suburbsCompatible(left, right) {
  const a = suburbRecord(left);
  const b = suburbRecord(right);
  const ak = a ? a.key : normaliseSuburb(left);
  const bk = b ? b.key : normaliseSuburb(right);
  if (!ak || !bk) return false;
  if (ak === bk) return true;
  if (a && b && (a.parent === b.key || b.parent === a.key)) return true;
  if (a && b && a.parent && a.parent === b.parent) return true;
  return false;
}

function suburbClose(left, right) {
  if (suburbsCompatible(left, right)) return true;
  const ak = canonSuburb(left);
  const bk = canonSuburb(right);
  if (!ak || !bk || ak === bk) return false;
  return ak.startsWith(bk + ' ') || bk.startsWith(ak + ' ');
}

const CITY_ONLY = new Set(['auckland', 'manukau', 'manukau city', 'auckland city', 'papakura', 'franklin', 'new zealand', 'nz']);

function isCityOnly(value) {
  return CITY_ONLY.has(normaliseSuburb(value));
}

function phraseIn(blob, phrase) {
  const text = String(phrase || '').trim();
  if (!text) return false;
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^| )${escaped}( |$)`).test(blob);
}

function labelForListing(street, suburb) {
  const streetNorm = normaliseAddress(street || '');
  const blob = normaliseAddress(`${street || ''} ${suburb || ''}`);
  for (const area of TRACKED_SUBURBS) {
    if (!area.area) continue;
    if ((area.matchText || []).some(text => phraseIn(blob, normaliseSuburb(text)))) return area.name;
    if ((area.streets || []).some(name => phraseIn(streetNorm, normaliseAddress(name)))) return area.name;
  }
  const official = suburbRecord(suburb);
  if (official && !official.area) return official.name;
  return null;
}

function loadSuburbs() {
  return TRACKED_SUBURBS.filter(row => row.slug).map(row => ({
    slug: row.slug,
    suburb: row.oneroof || row.name,
    name: row.name,
    district: row.district || '',
    key: row.key,
    group: 'tracked',
  }));
}

// Turn the names Gary picked into the OneRoof searches that must run.
// Addison is read from the Takanini search. Peppertree and Clinton Park have
// no suburb page, so those two still need every tracked search.
function resolveScanSuburbs(selected) {
  const names = [];
  const keys = new Set();
  for (const value of selected || []) {
    const row = suburbRecord(value);
    if (!row) return { error: `Unknown suburb: ${value}` };
    if (keys.has(row.key)) continue;
    keys.add(row.key);
    names.push(row.name);
  }
  if (!names.length) return { error: 'Pick at least one suburb' };
  const slugs = new Set();
  let areaWide = false;
  for (const row of TRACKED_SUBURBS) {
    if (!keys.has(row.key)) continue;
    if (row.slug) slugs.add(row.slug);
    else if (row.parent) {
      const parent = TRACKED_SUBURBS.find(item => item.key === row.parent);
      if (parent && parent.slug) slugs.add(parent.slug);
    } else areaWide = true;
  }
  const suburbs = areaWide ? loadSuburbs() : loadSuburbs().filter(item => slugs.has(item.slug));
  if (!suburbs.length) return { error: 'Those suburbs have no OneRoof search to run' };
  return {
    suburbs,
    names,
    areaWide,
    full: suburbs.length === loadSuburbs().length,
  };
}

function trackedSuburbs() {
  return TRACKED_SUBURBS.map(row => ({
    name: row.name,
    key: row.key,
    slug: row.slug || null,
    area: !!row.area,
    parent: row.parent || null,
    note: row.note || '',
  }));
}

function soldSearchUrl(slug) {
  const match = String(slug || '').match(/^suburb_(.+)-(\d+)$/);
  if (!match) return null;
  let body = match[1];
  body = body.replace(/-manukau-city$/, '').replace(/-auckland-city$/, '').replace(/-papakura$/, '').replace(/-franklin$/, '');
  if (!body) return null;
  return `${BASE}/search/sold/suburb_${body}-${match[2]}_page_1`;
}

function aucklandParts(date) {
  const fmt = new Intl.DateTimeFormat('en-NZ', {
    timeZone: TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  });
  const out = {};
  for (const p of fmt.formatToParts(date)) out[p.type] = p.value;
  return out;
}

function aucklandDate(date) {
  const p = aucklandParts(date);
  return `${p.year}-${p.month}-${p.day}`;
}

function aucklandIso(date) {
  const p = aucklandParts(date);
  const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const offsetMin = Math.round((wall - date.getTime()) / 60000);
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${sign}${hh}:${mm}`;
}

// Next 5:00am (or any hour) in Pacific/Auckland, as a UTC epoch ms.
function nextAucklandHour(hour, minute, now = new Date()) {
  const p = aucklandParts(now);
  const y = +p.year;
  const m = +p.month;
  const d = +p.day;
  let target = aucklandToUtc(y, m, d, hour, minute);
  if (target == null || target <= now.getTime()) {
    const noon = aucklandToUtc(y, m, d, 12, 0);
    if (noon == null) return null;
    const n = aucklandParts(new Date(noon + 24 * 3600 * 1000));
    target = aucklandToUtc(+n.year, +n.month, +n.day, hour, minute);
  }
  return target;
}

function aucklandToUtc(y, m, d, hh, mm) {
  for (const offset of [13, 12]) {
    const guess = Date.UTC(y, m - 1, d, hh - offset, mm, 0);
    const g = aucklandParts(new Date(guess));
    if (+g.year === y && +g.month === m && +g.day === d && +g.hour === hh && +g.minute === mm) return guess;
  }
  return null;
}

function daysOnMarket(marketTime, now = new Date()) {
  const t = Number(marketTime);
  if (!Number.isFinite(t) || t <= 0) return null;
  const listed = aucklandDate(new Date(t * 1000));
  const today = aucklandDate(now);
  const days = Math.round((Date.parse(today + 'T00:00:00Z') - Date.parse(listed + 'T00:00:00Z')) / 86400000);
  return Math.max(days, 0);
}

function parseMoney(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 1900 && value <= 2100) return null;
    return value >= 10000 ? Math.round(value) : null;
  }
  const text = unescapeDollars(String(value)).replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text || /^(null|none|poa|n\/a|undefined)$/i.test(text)) return null;
  const dollar = text.match(/\$\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,9})/);
  if (dollar) {
    const n = Number(dollar[1].replace(/,/g, ''));
    return n >= 10000 ? n : null;
  }
  // Auction and deadline rows put a date in priceLight. A year such as 2026 is not an asking price.
  if (/\b(auction|deadline|tender|negotiation|application|enquir(?:y|ies)|closes|closing)\b/i.test(text)) return null;
  if (/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i.test(text)) return null;
  if (/\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}/.test(text)) return null;
  if (/^\d{4}$/.test(text) && Number(text) >= 1900 && Number(text) <= 2100) return null;
  const plain = text.replace(/[$,]/g, '').trim();
  if (/^\d{5,9}$/.test(plain)) return Number(plain);
  return null;
}

function fold(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’]/g, '');
}

function normaliseSuburb(s) {
  return fold(s).replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function normaliseAddress(s) {
  let t = fold(s);
  t = t.replace(/\b(unit|flat|apartment|apt|suite)\b/g, ' ');
  t = t.replace(/(\d+)\s*[/\\-]\s*(?=\d)/g, '$1 ');
  t = t.replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  t = t.split(' ').map(w => SUFFIX[w] || w).join(' ');
  t = t.replace(/\b(\d+)([a-z])\b/g, '$1 $2');
  return t.replace(/\s+/g, ' ').trim();
}

const PLACE_TAILS = ['new zealand', 'manukau city', 'auckland city', 'manukau', 'auckland', 'papakura', 'franklin'];

function stripPlaceTails(value) {
  let cur = String(value || '').replace(/\s+/g, ' ').trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const tail of PLACE_TAILS) {
      if (cur === tail || cur.endsWith(' ' + tail)) {
        cur = cur.slice(0, cur.length - tail.length).trim();
        changed = true;
      }
    }
  }
  return cur;
}

function addressKey(street, suburb) {
  let a = stripPlaceTails(normaliseAddress(street));
  const sub = normaliseSuburb(suburb);
  if (sub && (a === sub || a.endsWith(' ' + sub))) a = a.slice(0, a.length - sub.length).trim();
  return stripPlaceTails(a);
}

function addressMatchesUrl(street, url) {
  try {
    const slug = decodeURIComponent(String(url || '')).toLowerCase().replace(/[^a-z0-9]+/g, '');
    const folded = fold(street).replace(/\band\b/g, '').replace(/[^a-z0-9]+/g, '');
    return folded.length > 2 && slug.includes(folded);
  } catch {
    return false;
  }
}

function unescapeDollars(value) {
  return String(value ?? '').replace(/\$\$/g, '$');
}

function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&sup2;/g, '²')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"');
}

function intOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function ensureColumn(db, table, name, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(col => col.name);
  if (!cols.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
}

function migrate(db) {
  db.exec(`
CREATE TABLE IF NOT EXISTS oneroof_listings (
  url TEXT PRIMARY KEY,
  listing_code TEXT,
  uid TEXT,
  slug TEXT,
  street TEXT,
  suburb TEXT,
  district TEXT,
  region TEXT,
  search_slug TEXT,
  category TEXT,
  listing_type TEXT,
  bedrooms INTEGER,
  bathrooms INTEGER,
  carspaces INTEGER,
  land_area TEXT,
  floor_area TEXT,
  price_bold TEXT,
  price_light TEXT,
  asking_price INTEGER,
  market_time INTEGER,
  first_seen TEXT,
  last_seen TEXT,
  disappeared_at TEXT,
  outcome TEXT NOT NULL DEFAULT 'listed',
  address_key TEXT,
  suburb_key TEXT,
  avm INTEGER,
  avm_low INTEGER,
  avm_high INTEGER,
  rv INTEGER,
  avm_confidence TEXT,
  agent_names TEXT,
  agent_phones TEXT,
  office_name TEXT,
  price_cut INTEGER NOT NULL DEFAULT 0,
  price_cut_from INTEGER,
  price_cut_to INTEGER,
  sale_id INTEGER,
  sale_price INTEGER,
  sale_date TEXT,
  lat TEXT,
  lng TEXT
);
CREATE TABLE IF NOT EXISTS oneroof_snapshots (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL,
  snapshot_date TEXT NOT NULL,
  suburb TEXT,
  price_bold TEXT,
  price_light TEXT,
  asking_price INTEGER,
  avm INTEGER,
  rv INTEGER,
  market_time INTEGER,
  days_on_market INTEGER,
  agent_names TEXT,
  agent_phones TEXT,
  office_name TEXT,
  present INTEGER NOT NULL DEFAULT 1,
  UNIQUE (url, snapshot_date)
);
CREATE TABLE IF NOT EXISTS oneroof_runs (
  id INTEGER PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  trigger TEXT NOT NULL,
  suburbs_done INTEGER NOT NULL DEFAULT 0,
  suburbs_total INTEGER NOT NULL DEFAULT 0,
  listings_seen INTEGER NOT NULL DEFAULT 0,
  pages_fetched INTEGER NOT NULL DEFAULT 0,
  disappeared INTEGER NOT NULL DEFAULT 0,
  message TEXT
);
CREATE TABLE IF NOT EXISTS reinz_sales (
  id INTEGER PRIMARY KEY,
  address TEXT,
  suburb TEXT,
  address_key TEXT,
  suburb_key TEXT,
  sale_price INTEGER,
  sale_date TEXT,
  list_price INTEGER,
  settlement_date TEXT,
  agreement_date TEXT,
  days_to_sell INTEGER,
  sale_category TEXT,
  sale_method TEXT,
  valuation INTEGER,
  organisation TEXT,
  bedrooms TEXT,
  floor_area TEXT,
  land_area TEXT,
  new_dwelling TEXT,
  sale_tenure TEXT,
  uploaded_at TEXT,
  UNIQUE (address_key, suburb_key, sale_date, sale_price)
);
CREATE INDEX IF NOT EXISTS oneroof_listings_suburb ON oneroof_listings(suburb);
CREATE INDEX IF NOT EXISTS oneroof_listings_search ON oneroof_listings(search_slug);
CREATE INDEX IF NOT EXISTS oneroof_listings_outcome ON oneroof_listings(outcome);
CREATE INDEX IF NOT EXISTS oneroof_listings_addr ON oneroof_listings(address_key, suburb_key);
CREATE INDEX IF NOT EXISTS oneroof_snapshots_url ON oneroof_snapshots(url, snapshot_date);
CREATE INDEX IF NOT EXISTS reinz_sales_addr ON reinz_sales(address_key, suburb_key);
CREATE TABLE IF NOT EXISTS oneroof_price_history (
  id INTEGER PRIMARY KEY,
  listing_id TEXT NOT NULL,
  changed_on TEXT NOT NULL,
  field TEXT NOT NULL,
  old_value INTEGER,
  new_value INTEGER,
  UNIQUE (listing_id, changed_on, field)
);
CREATE INDEX IF NOT EXISTS oneroof_price_history_listing ON oneroof_price_history(listing_id, changed_on);
`);
  ensureColumn(db, 'oneroof_listings', 'price_search', 'INTEGER');
  ensureColumn(db, 'oneroof_listings', 'price_search_fetched_at', 'TEXT');
  ensureColumn(db, 'oneroof_listings', 'price_text_at_fetch', 'TEXT');
  ensureColumn(db, 'oneroof_snapshots', 'price_search', 'INTEGER');
  ensureColumn(db, 'oneroof_runs', 'full_complete', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'oneroof_runs', 'scope', 'TEXT');
  ensureColumn(db, 'oneroof_listings', 'agent_check', 'TEXT');
  ensureColumn(db, 'oneroof_listings', 'agent_source', 'TEXT');
  ensureColumn(db, 'oneroof_listings', 'agent_note', 'TEXT');
  ensureColumn(db, 'oneroof_listings', 'agent_checked_at', 'TEXT');
  ensureColumn(db, 'oneroof_listings', 'reinz_check', 'TEXT');
  ensureColumn(db, 'oneroof_listings', 'reinz_source', 'TEXT');
  ensureColumn(db, 'oneroof_listings', 'reinz_note', 'TEXT');
  ensureColumn(db, 'oneroof_listings', 'reinz_checked_at', 'TEXT');
  ensureColumn(db, 'oneroof_listings', 'owner_name', 'TEXT');
  ensureColumn(db, 'oneroof_listings', 'tracked_as', 'TEXT');
  ensureColumn(db, 'oneroof_listings', 'new_house', 'INTEGER');
  ensureColumn(db, 'oneroof_listings', 'listing_text', 'TEXT');
  ensureColumn(db, 'oneroof_listings', 'build_year', 'INTEGER');
  ensureColumn(db, 'oneroof_listings', 'excluded_reason', 'TEXT');
  const now = aucklandIso(new Date());
  db.prepare(`UPDATE oneroof_runs SET status='interrupted', finished_at=?, message=? WHERE status='running'`)
    .run(now, 'Server restarted before the collection finished');
  refreshExclusions(db);
  refreshTrackedLabels(db);
}

function refreshExclusions(db, now = new Date()) {
  const rows = db.prepare('SELECT * FROM oneroof_listings').all();
  const set = db.prepare('UPDATE oneroof_listings SET excluded_reason=? WHERE url=?');
  for (const row of rows) set.run(newBuildReason(row, now), row.url);
}

function refreshTrackedLabels(db) {
  const rows = db.prepare('SELECT url, street, suburb, outcome, disappeared_at, market_time, sale_id, agent_check, reinz_check, excluded_reason FROM oneroof_listings').all();
  const setLabel = db.prepare('UPDATE oneroof_listings SET tracked_as=? WHERE url=?');
  const requeue = db.prepare(`UPDATE oneroof_listings
    SET outcome='checking', agent_check='pending', reinz_check='pending' WHERE url=?`);
  const park = db.prepare(`UPDATE oneroof_listings SET outcome='left' WHERE url=?`);
  const noteSold = db.prepare(`UPDATE oneroof_listings
    SET reinz_check='sold', reinz_source='REINZ sales CSV', reinz_note=COALESCE(reinz_note, 'REINZ sales CSV'),
        reinz_checked_at=COALESCE(reinz_checked_at, ?)
    WHERE url=?`);
  const nowIso = aucklandIso(new Date());
  for (const row of rows) {
    const label = labelForListing(row.street, row.suburb);
    setLabel.run(label, row.url);
    if (row.excluded_reason) continue;
    if (row.outcome === 'sold' && row.sale_id && !row.reinz_check) noteSold.run(nowIso, row.url);
    if (row.outcome !== 'withdrawn' || row.agent_check || row.reinz_check) continue;
    if (label && row.disappeared_at) requeue.run(row.url);
    else park.run(row.url);
  }
}

function derivedOutcome(row) {
  if (!row || !row.disappeared_at) return 'listed';
  if (row.agent_check === 'sold' || row.reinz_check === 'sold') return 'sold';
  if (row.agent_check === 'not_sold' && row.reinz_check === 'not_sold') return 'withdrawn';
  if (row.outcome === 'left' && !row.agent_check && !row.reinz_check) return 'left';
  if (row.outcome === 'sold' && !row.agent_check && !row.reinz_check) return 'sold';
  return 'checking';
}

function clipText(value, max) {
  return String(value || '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function textHay(value) {
  return fold(value).replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function hasPhrase(haystack, phrase) {
  const needle = textHay(phrase);
  if (!needle) return false;
  return ` ${haystack} `.includes(` ${needle} `);
}

function listingCopy(raw) {
  const parts = [raw && raw.teaser, raw && raw.brief, raw && raw.headline, raw && raw.summary, raw && raw.description, raw && raw.listing_text];
  return parts.filter(part => typeof part === 'string' && part.trim()).map(part => decodeEntities(part).replace(/\s+/g, ' ').trim()).join(' ').slice(0, 2000) || null;
}

function buildYearOf(raw) {
  if (!raw) return null;
  for (const key of ['build_year', 'yearBuilt', 'builtYear', 'buildYear', 'buildingAge', 'building_age']) {
    const year = intOrNull(raw[key]);
    if (year && year >= 1900 && year <= 2100) return year;
  }
  return null;
}

function isNewHouseFlag(raw) {
  if (!raw) return false;
  const flags = [raw.new_house, raw.newHouse, raw.isLandHome, raw.is_land_home, raw.isProject, raw.is_project];
  return flags.some(flag => flag === true || flag === 1 || flag === 'true' || flag === '1');
}

function isLotAddress(street) {
  return /\blot\s*\d+/i.test(String(street || ''));
}

// Null when the home is an existing house. A string is the reason it is a new build.
function newBuildReason(row, now = new Date()) {
  if (!row) return null;
  if (isLotAddress(row.street)) return 'Lot address';
  if (isNewHouseFlag(row)) return 'OneRoof new house flag';
  const typeHay = textHay([row.category, row.listing_type].filter(Boolean).join(' '));
  for (const type of NEW_BUILD.propertyTypes) {
    if (hasPhrase(typeHay, type)) return `Property type says ${type}`;
  }
  const copy = textHay([row.listing_text, row.teaser, row.brief, row.price_bold, row.price_light].filter(Boolean).join(' '));
  for (const keyword of NEW_BUILD.keywords) {
    if (hasPhrase(copy, keyword)) return `Listing text says "${keyword}"`;
  }
  const year = buildYearOf(row);
  const thisYear = +aucklandParts(now).year;
  if (year && year >= thisYear - NEW_BUILD.recentYears && year <= thisYear + 1) return `Build year ${year}`;
  const office = textHay(row.office_name);
  for (const name of NEW_BUILD.builders) {
    if (hasPhrase(office, name)) return `Office is a builder or developer (${name})`;
  }
  for (const word of NEW_BUILD.officeWords) {
    if (hasPhrase(office, word)) return `Office name says ${word}`;
  }
  return null;
}

function staleListed(days) {
  return days != null && days > MIN_DAYS;
}

function writeOutcome(db, url) {
  const row = db.prepare('SELECT * FROM oneroof_listings WHERE url=?').get(url);
  if (!row) return null;
  const outcome = derivedOutcome(row);
  db.prepare('UPDATE oneroof_listings SET outcome=? WHERE url=?').run(outcome, url);
  return outcome;
}

function tryParse(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function parseFlight(html) {
  const raws = [...String(html || '').matchAll(/self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g)].map(m => m[1]);
  let blob = '';
  for (const raw of raws) {
    const decoded = tryParse('"' + raw + '"');
    blob += decoded == null ? raw : decoded;
  }
  const refs = new Map();
  const lines = blob.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([0-9a-f]+):(.*)$/i);
    if (!m) continue;
    let rest = m[2];
    if (!rest.startsWith('{') && !rest.startsWith('[')) continue;
    let parsed = tryParse(rest);
    while (parsed === undefined && i + 1 < lines.length && !/^[0-9a-f]+:/i.test(lines[i + 1])) {
      i++;
      rest += '\n' + lines[i];
      parsed = tryParse(rest);
    }
    if (parsed !== undefined) refs.set(m[1].toLowerCase(), parsed);
  }
  const totals = blob.match(/"totals":(\d+)/);
  const pageIndex = blob.match(/"pageIndex":(\d+)/);
  return {
    refs,
    totals: totals ? Number(totals[1]) : null,
    pageIndex: pageIndex ? Number(pageIndex[1]) : null,
  };
}

function resolveValue(refs, value, depth = 0, seen = new Set()) {
  if (depth > 8 || value == null) return value;
  if (typeof value === 'string' && /^\$[0-9a-f]+$/i.test(value)) {
    if (seen.has(value)) return null;
    const next = refs.get(value.slice(1).toLowerCase());
    if (next === undefined) return null;
    seen.add(value);
    return resolveValue(refs, next, depth + 1, seen);
  }
  if (Array.isArray(value)) return value.map(item => resolveValue(refs, item, depth + 1, seen));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolveValue(refs, v, depth + 1, seen);
    return out;
  }
  return value;
}

function agentFields(value) {
  const list = Array.isArray(value) ? value : [];
  const names = [];
  const phones = [];
  const seen = new Set();
  for (const agent of list) {
    if (!agent || typeof agent !== 'object' || Array.isArray(agent)) continue;
    const name = String(agent.name || '').trim();
    const phone = String(agent.phoneNumber || agent.phone || '').trim();
    if (!name && !phone) continue;
    const key = name + '|' + phone;
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
    phones.push(phone);
  }
  return {
    agent_names: names.filter(Boolean).join('; ') || null,
    agent_phones: phones.filter(Boolean).join('; ') || null,
  };
}

function avmFields(value, rvFallback) {
  if (value == null) return { avm: null, avm_low: null, avm_high: null, rv: parseMoney(rvFallback), avm_confidence: null };
  if (typeof value === 'string' || typeof value === 'number') {
    return { avm: parseMoney(value), avm_low: null, avm_high: null, rv: parseMoney(rvFallback), avm_confidence: null };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { avm: null, avm_low: null, avm_high: null, rv: parseMoney(rvFallback), avm_confidence: null };
  }
  return {
    avm: parseMoney(value.avm),
    avm_low: parseMoney(value.low),
    avm_high: parseMoney(value.high),
    rv: parseMoney(value.rv) || parseMoney(rvFallback),
    avm_confidence: value.confidenceScore ? String(value.confidenceScore) : null,
  };
}

function recordFrom(raw, refs) {
  const agents = agentFields(resolveValue(refs, raw.agents));
  const office = resolveValue(refs, raw.office);
  const avm = avmFields(resolveValue(refs, raw.avm), raw.rv);
  let url = String(raw.shareLink || '');
  if (url.startsWith('/')) url = BASE + url;
  const street = decodeEntities(raw.street).replace(/\s+/g, ' ').trim();
  return {
    url,
    listing_code: raw.code ? String(raw.code) : null,
    uid: raw.uid ? String(raw.uid) : (url ? url.replace(/\/+$/, '').split('/').pop() : null),
    slug: raw.slug ? String(raw.slug) : null,
    street,
    suburb: raw.suburb ? decodeEntities(raw.suburb).trim() : null,
    district: raw.district ? decodeEntities(raw.district).trim() : null,
    region: raw.region ? String(raw.region) : null,
    category: raw.category ? String(raw.category) : null,
    listing_type: raw.type ? String(raw.type) : (raw.listing_type ? String(raw.listing_type) : null),
    bedrooms: intOrNull(raw.bedrooms),
    bathrooms: intOrNull(raw.bathrooms),
    carspaces: intOrNull(raw.carspaces),
    land_area: raw.landAreaString ? decodeEntities(raw.landAreaString) : (raw.landarea != null ? String(raw.landarea) : null),
    floor_area: raw.floorAreaString ? decodeEntities(raw.floorAreaString) : (raw.floorarea != null ? String(raw.floorarea) : null),
    price_bold: raw.priceBold ? unescapeDollars(decodeEntities(raw.priceBold)).trim() : null,
    price_light: raw.priceLight ? unescapeDollars(decodeEntities(raw.priceLight)).trim() : null,
    asking_price: parseMoney(raw.priceBold) || parseMoney(raw.priceLight),
    price_search: parseMoney(raw.priceSearch),
    market_time: intOrNull(raw.marketTime),
    avm: avm.avm,
    avm_low: avm.avm_low,
    avm_high: avm.avm_high,
    rv: avm.rv,
    avm_confidence: avm.avm_confidence,
    agent_names: agents.agent_names,
    agent_phones: agents.agent_phones,
    office_name: office && typeof office === 'object' && office.name ? String(office.name) : null,
    lat: raw.lat == null ? null : String(raw.lat),
    lng: raw.lng == null ? null : String(raw.lng),
    new_house: isNewHouseFlag(raw) ? 1 : 0,
    listing_text: listingCopy(raw),
    build_year: buildYearOf(raw),
    isLandHome: raw.isLandHome,
    isProject: raw.isProject,
  };
}

function collectObjects(refs) {
  const found = [];
  function walk(value) {
    if (!value || typeof value !== 'object') return;
    if (!Array.isArray(value) && typeof value.shareLink === 'string' && typeof value.street === 'string' && value.street.trim()) {
      found.push(value);
    }
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') walk(child);
    }
  }
  for (const value of refs.values()) walk(value);
  return found;
}

// Each listing is one JSON object, so the street and the shareLink cannot swap
// the way a wide text window can (the prototype attached "36 Ramwall Place" to a Sykes Road URL).
function parseOneRoofHtml(html) {
  const flight = parseFlight(html);
  const byUrl = new Map();
  for (const raw of collectObjects(flight.refs)) {
    const rec = recordFrom(raw, flight.refs);
    if (!rec.url || !rec.street || !rec.url.includes('/property/')) continue;
    const prev = byUrl.get(rec.url);
    if (!prev || scoreRecord(rec) > scoreRecord(prev)) byUrl.set(rec.url, rec);
  }
  return {
    listings: [...byUrl.values()],
    totals: flight.totals,
    pageIndex: flight.pageIndex,
  };
}

function scoreRecord(rec) {
  let score = 0;
  if (rec.agent_phones) score += 4;
  if (rec.agent_names) score += 2;
  if (rec.avm) score += 1;
  if (rec.asking_price) score += 1;
  if (rec.price_search) score += 3;
  if (rec.office_name) score += 1;
  return score;
}

const DETAIL_STALE_MS = 7 * 24 * 60 * 60 * 1000;

function displayText(row) {
  return [row && row.price_bold, row && row.price_light].filter(Boolean).join(' · ');
}

function baselinePrice(db, url, snapDate, column) {
  const prior = db.prepare(`SELECT ${column} AS v FROM oneroof_snapshots WHERE url=? AND snapshot_date<? AND ${column} IS NOT NULL ORDER BY snapshot_date DESC LIMIT 1`).get(url, snapDate);
  if (prior && prior.v != null) return prior.v;
  const today = db.prepare(`SELECT ${column} AS v FROM oneroof_snapshots WHERE url=? AND snapshot_date=?`).get(url, snapDate);
  return today && today.v != null ? today.v : null;
}

function syncPriceHistory(db, url, snapDate, field, column, current) {
  if (current == null) return;
  const old = baselinePrice(db, url, snapDate, column);
  if (old == null || old === current) {
    db.prepare('DELETE FROM oneroof_price_history WHERE listing_id=? AND changed_on=? AND field=?').run(url, snapDate, field);
    return;
  }
  db.prepare(`INSERT INTO oneroof_price_history (listing_id, changed_on, field, old_value, new_value)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(listing_id, changed_on, field) DO UPDATE SET old_value=excluded.old_value, new_value=excluded.new_value`)
    .run(url, snapDate, field, old, current);
}

function askingCut(oldAsking, asking) {
  if (oldAsking != null && asking != null && asking !== oldAsking) {
    return { price_cut: asking < oldAsking ? 1 : 0, price_cut_from: oldAsking, price_cut_to: asking };
  }
  return { price_cut: 0, price_cut_from: null, price_cut_to: null };
}

function saveSuburb(db, listings, opts) {
  const nowIso = opts.nowIso;
  const snapDate = opts.snapDate;
  const searchSlug = opts.searchSlug;
  const now = opts.now || new Date();
  const selectExisting = db.prepare('SELECT first_seen, price_search FROM oneroof_listings WHERE url=?');
  const upsert = db.prepare(`INSERT INTO oneroof_listings (
    url, listing_code, uid, slug, street, suburb, district, region, search_slug,
    category, listing_type, bedrooms, bathrooms, carspaces, land_area, floor_area,
    price_bold, price_light, asking_price, price_search, price_search_fetched_at, price_text_at_fetch,
    market_time, first_seen, last_seen, disappeared_at, outcome,
    address_key, suburb_key, avm, avm_low, avm_high, rv, avm_confidence,
    agent_names, agent_phones, office_name, price_cut, price_cut_from, price_cut_to,
    sale_id, sale_price, sale_date, lat, lng, tracked_as,
    new_house, listing_text, build_year, excluded_reason
  ) VALUES (
    @url, @listing_code, @uid, @slug, @street, @suburb, @district, @region, @search_slug,
    @category, @listing_type, @bedrooms, @bathrooms, @carspaces, @land_area, @floor_area,
    @price_bold, @price_light, @asking_price, @price_search, @price_search_fetched_at, @price_text_at_fetch,
    @market_time, @first_seen, @last_seen, NULL, 'listed',
    @address_key, @suburb_key, @avm, @avm_low, @avm_high, @rv, @avm_confidence,
    @agent_names, @agent_phones, @office_name, @price_cut, @price_cut_from, @price_cut_to,
    NULL, NULL, NULL, @lat, @lng, @tracked_as,
    @new_house, @listing_text, @build_year, @excluded_reason
  ) ON CONFLICT(url) DO UPDATE SET
    listing_code=excluded.listing_code, uid=excluded.uid, slug=excluded.slug,
    street=excluded.street, suburb=excluded.suburb, district=excluded.district, region=excluded.region,
    search_slug=excluded.search_slug, category=excluded.category, listing_type=excluded.listing_type,
    bedrooms=excluded.bedrooms, bathrooms=excluded.bathrooms, carspaces=excluded.carspaces,
    land_area=excluded.land_area, floor_area=excluded.floor_area,
    price_bold=excluded.price_bold, price_light=excluded.price_light, asking_price=excluded.asking_price,
    price_search=COALESCE(excluded.price_search, oneroof_listings.price_search),
    price_search_fetched_at=COALESCE(excluded.price_search_fetched_at, oneroof_listings.price_search_fetched_at),
    price_text_at_fetch=COALESCE(excluded.price_text_at_fetch, oneroof_listings.price_text_at_fetch),
    market_time=excluded.market_time, last_seen=excluded.last_seen, disappeared_at=NULL, outcome='listed',
    address_key=excluded.address_key, suburb_key=excluded.suburb_key,
    avm=excluded.avm, avm_low=excluded.avm_low, avm_high=excluded.avm_high, rv=excluded.rv,
    avm_confidence=excluded.avm_confidence, agent_names=excluded.agent_names, agent_phones=excluded.agent_phones,
    office_name=excluded.office_name, price_cut=excluded.price_cut, price_cut_from=excluded.price_cut_from,
    price_cut_to=excluded.price_cut_to, sale_id=NULL, sale_price=NULL, sale_date=NULL, lat=excluded.lat, lng=excluded.lng,
    tracked_as=excluded.tracked_as,
    new_house=excluded.new_house, listing_text=COALESCE(excluded.listing_text, oneroof_listings.listing_text),
    build_year=COALESCE(excluded.build_year, oneroof_listings.build_year),
    excluded_reason=excluded.excluded_reason,
    agent_check=NULL, agent_source=NULL, agent_note=NULL, agent_checked_at=NULL,
    reinz_check=NULL, reinz_source=NULL, reinz_note=NULL, reinz_checked_at=NULL`);
  const snap = db.prepare(`INSERT INTO oneroof_snapshots (
    url, snapshot_date, suburb, price_bold, price_light, asking_price, price_search, avm, rv, market_time, days_on_market,
    agent_names, agent_phones, office_name, present
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  ON CONFLICT(url, snapshot_date) DO UPDATE SET
    suburb=excluded.suburb, price_bold=excluded.price_bold, price_light=excluded.price_light,
    asking_price=excluded.asking_price, price_search=COALESCE(excluded.price_search, oneroof_snapshots.price_search),
    avm=excluded.avm, rv=excluded.rv, market_time=excluded.market_time,
    days_on_market=excluded.days_on_market, agent_names=excluded.agent_names, agent_phones=excluded.agent_phones,
    office_name=excluded.office_name, present=1`);
  const absent = db.prepare(`INSERT INTO oneroof_snapshots (url, snapshot_date, suburb, present)
    VALUES (?, ?, ?, 0)
    ON CONFLICT(url, snapshot_date) DO UPDATE SET present=0`);

  const tx = db.transaction(() => {
    db.exec('DROP TABLE IF EXISTS opp_seen');
    db.exec('CREATE TEMP TABLE opp_seen (url TEXT PRIMARY KEY)');
    const markSeen = db.prepare('INSERT OR IGNORE INTO opp_seen(url) VALUES (?)');
    const seen = new Set();
    for (const rec of listings) {
      if (!rec || !rec.url || !rec.street || seen.has(rec.url)) continue;
      seen.add(rec.url);
      const asking = rec.asking_price == null ? null : rec.asking_price;
      const existing = selectExisting.get(rec.url);
      const search = rec.price_search != null ? rec.price_search : (existing && existing.price_search != null ? existing.price_search : null);
      syncPriceHistory(db, rec.url, snapDate, 'asking', 'asking_price', asking);
      syncPriceHistory(db, rec.url, snapDate, 'price_search', 'price_search', search);
      const cut = askingCut(baselinePrice(db, rec.url, snapDate, 'asking_price'), asking);
      upsert.run({
        ...rec,
        price_search: rec.price_search != null ? rec.price_search : null,
        price_search_fetched_at: rec.price_search_fetched_at || null,
        price_text_at_fetch: rec.price_text_at_fetch || null,
        search_slug: searchSlug,
        first_seen: existing ? existing.first_seen : nowIso,
        last_seen: nowIso,
        address_key: addressKey(rec.street, rec.suburb),
        suburb_key: canonSuburb(rec.suburb),
        tracked_as: labelForListing(rec.street, rec.suburb),
        new_house: rec.new_house ? 1 : 0,
        listing_text: rec.listing_text || null,
        build_year: rec.build_year || null,
        excluded_reason: newBuildReason(rec, now),
        ...cut,
      });
      snap.run(
        rec.url, snapDate, rec.suburb, rec.price_bold, rec.price_light, asking, search, rec.avm, rec.rv,
        rec.market_time, daysOnMarket(rec.market_time, now), rec.agent_names, rec.agent_phones, rec.office_name
      );
      markSeen.run(rec.url);
    }
    let disappeared = 0;
    if (opts.complete !== false) {
      const missing = db.prepare(`SELECT url, street, suburb, market_time, outcome, tracked_as, excluded_reason FROM oneroof_listings
        WHERE search_slug=? AND disappeared_at IS NULL AND url NOT IN (SELECT url FROM opp_seen)`).all(searchSlug);
      const markSeenGone = db.prepare('UPDATE oneroof_listings SET disappeared_at=? WHERE url=?');
      const queueCheck = db.prepare(`UPDATE oneroof_listings
        SET disappeared_at=?, outcome='checking', agent_check='pending', reinz_check='pending'
        WHERE url=?`);
      const markLeft = db.prepare(`UPDATE oneroof_listings SET disappeared_at=?, outcome='left' WHERE url=?`);
      for (const row of missing) {
        const inScope = row.tracked_as || labelForListing(row.street, row.suburb);
        if (row.outcome === 'sold') markSeenGone.run(nowIso, row.url);
        else if (inScope && !row.excluded_reason) queueCheck.run(nowIso, row.url);
        else markLeft.run(nowIso, row.url);
        absent.run(row.url, snapDate, row.suburb);
        disappeared++;
      }
    }
    return { saved: seen.size, disappeared };
  });
  const saved = tx();
  matchSales(db);
  return saved;
}

function parseDetailPage(html, url) {
  const parsed = parseOneRoofHtml(html);
  const want = String(url || '').replace(/\/+$/, '');
  return parsed.listings.find(row => row.url.replace(/\/+$/, '') === want) || null;
}

function needsDetail(row, now = new Date()) {
  if (!row || row.disappeared_at) return false;
  const fetchedAt = row.price_search_fetched_at ? Date.parse(row.price_search_fetched_at) : NaN;
  const never = !row.price_search_fetched_at || Number.isNaN(fetchedAt);
  if (never) return true;
  if ((row.price_text_at_fetch || '') !== displayText(row)) return true;
  const stale = now.getTime() - fetchedAt >= DETAIL_STALE_MS;
  const days = daysOnMarket(row.market_time, now);
  const interesting = staleListed(days) || row.asking_price == null;
  return stale && interesting;
}

function saveDetail(db, rec, opts) {
  const snapDate = opts.snapDate;
  const nowIso = opts.nowIso;
  const asking = rec.asking_price == null ? null : rec.asking_price;
  const search = rec.price_search == null ? null : rec.price_search;
  syncPriceHistory(db, rec.url, snapDate, 'asking', 'asking_price', asking);
  syncPriceHistory(db, rec.url, snapDate, 'price_search', 'price_search', search);
  const cut = askingCut(baselinePrice(db, rec.url, snapDate, 'asking_price'), asking);
  db.prepare(`UPDATE oneroof_listings SET
    price_bold=?, price_light=?, asking_price=?,
    price_search=COALESCE(?, price_search),
    price_search_fetched_at=?,
    price_text_at_fetch=?,
    avm=COALESCE(?, avm), avm_low=COALESCE(?, avm_low), avm_high=COALESCE(?, avm_high),
    rv=COALESCE(?, rv), avm_confidence=COALESCE(?, avm_confidence),
    agent_names=COALESCE(?, agent_names), agent_phones=COALESCE(?, agent_phones), office_name=COALESCE(?, office_name),
    price_cut=?, price_cut_from=?, price_cut_to=?,
    new_house=?, listing_text=COALESCE(?, listing_text), build_year=COALESCE(?, build_year),
    excluded_reason=?
    WHERE url=?`).run(
    rec.price_bold, rec.price_light, asking,
    search, nowIso, displayText(rec),
    rec.avm, rec.avm_low, rec.avm_high, rec.rv, rec.avm_confidence,
    rec.agent_names, rec.agent_phones, rec.office_name,
    cut.price_cut, cut.price_cut_from, cut.price_cut_to,
    rec.new_house ? 1 : 0, rec.listing_text || null, rec.build_year || null,
    newBuildReason(rec, opts.now || new Date()),
    rec.url
  );
  const existingSnap = db.prepare('SELECT 1 AS n FROM oneroof_snapshots WHERE url=? AND snapshot_date=?').get(rec.url, snapDate);
  if (existingSnap) {
    db.prepare(`UPDATE oneroof_snapshots SET price_bold=?, price_light=?, asking_price=?, price_search=COALESCE(?, price_search), avm=COALESCE(?, avm)
      WHERE url=? AND snapshot_date=?`).run(rec.price_bold, rec.price_light, asking, search, rec.avm, rec.url, snapDate);
  } else {
    db.prepare(`INSERT INTO oneroof_snapshots (url, snapshot_date, suburb, price_bold, price_light, asking_price, price_search, avm, present)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`).run(rec.url, snapDate, rec.suburb || null, rec.price_bold, rec.price_light, asking, search, rec.avm);
  }
}

async function hydrateDetails(db, ctx) {
  const now = ctx.now || new Date();
  const queue = db.prepare('SELECT * FROM oneroof_listings WHERE disappeared_at IS NULL').all()
    .filter(row => (!ctx.slugs || ctx.slugs.has(row.search_slug)) && needsDetail(row, now))
    .sort((a, b) => (daysOnMarket(b.market_time, now) || 0) - (daysOnMarket(a.market_time, now) || 0));
  let done = 0;
  for (const row of queue) {
    if (ctx.polite) await ctx.polite();
    ctx.log(`[opportunities] GET ${row.url}`);
    const fetched = await fetchHtml(row.url, ctx);
    if (fetched.blocked) {
      return { stopped: true, done, total: queue.length, message: fetched.message };
    }
    done++;
    if (ctx.onDetail) ctx.onDetail({ done, total: queue.length, street: row.street });
    const detail = parseDetailPage(fetched.html, row.url);
    if (!detail) {
      ctx.log(`[opportunities] detail payload missing for ${row.url}`);
      db.prepare('UPDATE oneroof_listings SET price_search_fetched_at=?, price_text_at_fetch=? WHERE url=?')
        .run(ctx.nowIso, displayText(row), row.url);
      continue;
    }
    saveDetail(db, detail, ctx);
  }
  return { stopped: false, done, total: queue.length };
}

function formatMoney(n) {
  if (n == null || !Number.isFinite(Number(n))) return '';
  return new Intl.NumberFormat('en-NZ', { style: 'currency', currency: 'NZD', maximumFractionDigits: 0 }).format(Number(n));
}

function formatDate(iso) {
  if (!iso) return '';
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(iso);
  const dt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return dt.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function reasonFor(row) {
  const bits = [];
  if (row.outcome === 'sold') {
    const price = row.sale_price ? formatMoney(row.sale_price) : '';
    const when = row.sale_date ? ` on ${formatDate(row.sale_date)}` : '';
    const sources = [];
    if (row.agent_check === 'sold') sources.push(row.agent_note || 'Shown as sold on the agent site or OneRoof');
    if (row.reinz_check === 'sold') sources.push(row.reinz_note || 'REINZ');
    bits.push(`Sold${price ? ` for ${price}` : ''}${when}.${sources.length ? ' ' + sources.join(' ') : ''}`);
  } else if (row.outcome === 'withdrawn') {
    bits.push('Withdrawn confirmed. The agent site did not show a sale, and the REINZ check did not show a sale.');
  } else if (row.outcome === 'checking') {
    const waiting = ['Checking. Not on the outreach list yet.'];
    if (row.agent_check === 'pending') waiting.push('Agent site check has not finished.');
    else if (row.agent_check === 'inconclusive') waiting.push(row.agent_note || 'Agent site check was inconclusive.');
    else if (row.agent_check === 'not_sold') waiting.push('Agent site does not show a sale.');
    else if (row.agent_check === 'sold') waiting.push('Agent site or OneRoof shows a sale.');
    if (row.reinz_check === 'pending') waiting.push('REINZ check pending.');
    else if (row.reinz_check === 'not_sold') waiting.push('REINZ check found no sale.');
    else if (row.reinz_check === 'sold') waiting.push('REINZ shows a sale.');
    bits.push(waiting.join(' '));
  } else {
    if (row.days >= 300) bits.push('Still listed after 300+ days - approach with a fresh plan');
    else if (row.days >= 90) bits.push('Still listed after 90+ days - approach with a fresh plan');
    else if (staleListed(row.days)) bits.push('Still listed after more than 60 days - worth a conversation');
    if (row.direction === 'down' && row.change_from != null && row.change_to != null) {
      const label = row.change_field === 'price_search' ? 'Search price' : 'Asking';
      bits.push(`${label} dropped from ${formatMoney(row.change_from)} to ${formatMoney(row.change_to)}`);
    } else if (row.direction === 'up' && row.change_from != null && row.change_to != null) {
      const label = row.change_field === 'price_search' ? 'Search price' : 'Asking';
      bits.push(`${label} increased from ${formatMoney(row.change_from)} to ${formatMoney(row.change_to)}`);
    }
    const compared = row.asking || row.price_search;
    if (compared && row.avm && compared < row.avm) {
      bits.push(row.asking ? 'Asking is under the OneRoof estimate' : 'Search price is under the OneRoof estimate');
    }
  }
  return bits.join('. ') || 'On the market';
}

function storyFor(events, asking, priceSearch) {
  const preferred = asking != null ? 'asking' : 'price_search';
  const current = asking != null ? asking : (priceSearch != null ? priceSearch : null);
  const series = (events || []).filter(event => event.field === preferred);
  const base = {
    first_price: current,
    current_price: current,
    last_change_date: null,
    change_amount: null,
    change_pct: null,
    direction: null,
    changes: 0,
    change_field: preferred,
    change_from: null,
    change_to: null,
  };
  if (!series.length) return base;
  const last = series[series.length - 1];
  const amount = last.new_value - last.old_value;
  return {
    first_price: series[0].old_value,
    current_price: current != null ? current : last.new_value,
    last_change_date: last.changed_on,
    change_amount: amount,
    change_pct: last.old_value ? Math.round((amount / last.old_value) * 1000) / 10 : null,
    direction: amount > 0 ? 'up' : amount < 0 ? 'down' : null,
    changes: series.length,
    change_field: preferred,
    change_from: last.old_value,
    change_to: last.new_value,
  };
}

function statusLabel(outcome) {
  if (outcome === 'sold') return 'Sold';
  if (outcome === 'withdrawn') return 'Withdrawn confirmed';
  if (outcome === 'checking') return 'Checking';
  if (outcome === 'left') return 'Left OneRoof';
  return 'Listed';
}

function shape(row, now, events) {
  const days = daysOnMarket(row.market_time, now);
  const asking = row.asking_price == null ? null : row.asking_price;
  const priceSearch = row.price_search == null ? null : row.price_search;
  const avm = row.avm == null ? null : row.avm;
  const compare = asking || priceSearch || null;
  const gap = compare && avm ? Math.round((compare - avm) / avm * 1000) / 10 : null;
  const story = storyFor(events, asking, priceSearch);
  const outcome = derivedOutcome(row);
  const shaped = {
    url: row.url,
    street: row.street || '',
    suburb: row.tracked_as || labelForListing(row.street, row.suburb) || row.suburb || '',
    oneroof_suburb: row.suburb || '',
    district: row.district || '',
    category: row.category || '',
    agent_names: row.agent_names || '',
    agent_phones: row.agent_phones || '',
    office_name: row.office_name || '',
    days,
    price_display: [row.price_bold, row.price_light].filter(Boolean).join(' · '),
    asking,
    price_search: priceSearch,
    avm,
    gap_pct: gap,
    ...story,
    outcome,
    status: statusLabel(outcome),
    disappeared_at: row.disappeared_at || null,
    owner_name: row.owner_name || '',
    owner_status: row.owner_name ? 'named' : 'owner name needed',
    agent_check: row.agent_check || '',
    agent_source: row.agent_source || '',
    agent_note: row.agent_note || '',
    reinz_check: row.reinz_check || '',
    reinz_source: row.reinz_source || '',
    reinz_note: row.reinz_note || '',
    price_cut: !!row.price_cut,
    price_cut_from: row.price_cut_from,
    price_cut_to: row.price_cut_to,
    sale_price: row.sale_price,
    sale_date: row.sale_date,
  };
  shaped.reason = reasonFor(shaped);
  return shaped;
}

function matchesType(row, type) {
  if (!type) return true;
  if (type === '60-89') return row.outcome === 'listed' && staleListed(row.days) && row.days < 90;
  if (type === '90+') return row.outcome === 'listed' && row.days != null && row.days >= 90;
  if (type === '300+') return row.outcome === 'listed' && row.days != null && row.days >= 300;
  if (type === 'withdrawn') return row.outcome === 'withdrawn';
  if (type === 'checking') return row.outcome === 'checking';
  const compare = row.asking || row.price_search;
  if (type === 'under') return row.outcome === 'listed' && compare && row.avm && compare < row.avm;
  if (type === 'cut' || type === 'drop') return row.outcome === 'listed' && row.direction === 'down';
  if (type === 'rise') return row.outcome === 'listed' && row.direction === 'up';
  if (type === 'sold') return row.outcome === 'sold';
  return true;
}

function cardsOf(rows) {
  return {
    d60: rows.filter(r => matchesType(r, '60-89')).length,
    d90: rows.filter(r => matchesType(r, '90+')).length,
    d300: rows.filter(r => matchesType(r, '300+')).length,
    withdrawn: rows.filter(r => matchesType(r, 'withdrawn')).length,
    checking: rows.filter(r => matchesType(r, 'checking')).length,
    under: rows.filter(r => matchesType(r, 'under')).length,
    drop: rows.filter(r => matchesType(r, 'drop')).length,
    rise: rows.filter(r => matchesType(r, 'rise')).length,
    cut: rows.filter(r => matchesType(r, 'drop')).length,
    sold: rows.filter(r => matchesType(r, 'sold')).length,
  };
}

function numOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function compareRows(a, b, key, dir) {
  const va = a[key];
  const vb = b[key];
  if (va == null && vb == null) return 0;
  if (va == null) return 1;
  if (vb == null) return -1;
  let c;
  if (typeof va === 'number' && typeof vb === 'number') c = va - vb;
  else c = String(va).localeCompare(String(vb), 'en-NZ', { numeric: true, sensitivity: 'base' });
  return dir === 'asc' ? c : -c;
}

const SORT_KEYS = {
  address: 'street', suburb: 'suburb', agent: 'agent_names', agency: 'office_name',
  days: 'days', price: 'asking', asking: 'asking', search: 'price_search', change: 'change_amount',
  estimate: 'avm', gap: 'gap_pct',
  status: 'status', reason: 'reason',
};

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'en-NZ'));
}

function historyByListing(db) {
  const grouped = new Map();
  const events = db.prepare('SELECT listing_id, changed_on, field, old_value, new_value FROM oneroof_price_history ORDER BY changed_on, id').all();
  for (const event of events) {
    if (!grouped.has(event.listing_id)) grouped.set(event.listing_id, []);
    grouped.get(event.listing_id).push(event);
  }
  return grouped;
}

function priceHistory(db, url, now = new Date()) {
  const row = db.prepare('SELECT * FROM oneroof_listings WHERE url=?').get(url);
  if (!row) return null;
  const events = db.prepare('SELECT changed_on, field, old_value, new_value FROM oneroof_price_history WHERE listing_id=? ORDER BY changed_on, id').all(url);
  const shaped = shape(row, now, events);
  return {
    url,
    street: row.street,
    suburb: row.suburb,
    events,
    summary: {
      first_price: shaped.first_price,
      current_price: shaped.current_price,
      last_change_date: shaped.last_change_date,
      change_amount: shaped.change_amount,
      change_pct: shaped.change_pct,
      direction: shaped.direction,
      changes: shaped.changes,
      change_field: shaped.change_field,
    },
  };
}

function chaseRow(row, now) {
  if (row.excluded_reason || newBuildReason(row, now)) return false;
  if (!row.tracked_as && !labelForListing(row.street, row.suburb)) return false;
  const outcome = derivedOutcome(row);
  if (outcome === 'sold' || outcome === 'withdrawn' || outcome === 'checking') return true;
  if (outcome !== 'listed') return false;
  return staleListed(daysOnMarket(row.market_time, now));
}

function exclusionSummary(db) {
  const rows = db.prepare(`SELECT excluded_reason FROM oneroof_listings
    WHERE excluded_reason IS NOT NULL AND tracked_as IS NOT NULL`).all();
  const counts = new Map();
  for (const row of rows) counts.set(row.excluded_reason, (counts.get(row.excluded_reason) || 0) + 1);
  return {
    count: rows.length,
    label: 'new build',
    reasons: [...counts.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
  };
}

function groupsOf(rows) {
  return TRACKED_SUBURBS.map(area => {
    const mine = rows.filter(row => row.suburb === area.name);
    return {
      suburb: area.name,
      area: !!area.area,
      note: area.note || '',
      active: mine.filter(row => row.outcome === 'listed').length,
      d60: mine.filter(row => matchesType(row, '60-89')).length,
      d90: mine.filter(row => matchesType(row, '90+')).length,
      d300: mine.filter(row => matchesType(row, '300+')).length,
      checking: mine.filter(row => row.outcome === 'checking').length,
      withdrawn: mine.filter(row => row.outcome === 'withdrawn').length,
      sold: mine.filter(row => row.outcome === 'sold').length,
      under: mine.filter(row => matchesType(row, 'under')).length,
      drop: mine.filter(row => matchesType(row, 'drop')).length,
    };
  });
}

function queryOpportunities(db, filters = {}, now = new Date()) {
  const grouped = historyByListing(db);
  const all = db.prepare('SELECT * FROM oneroof_listings').all()
    .filter(row => chaseRow(row, now))
    .map(row => shape(row, now, grouped.get(row.url) || []));
  const sortKey = SORT_KEYS[filters.sort] || 'days';
  const dir = filters.dir === 'asc' ? 'asc' : 'desc';
  let rows = all;
  if (filters.suburb) rows = rows.filter(r => r.suburb === filters.suburb);
  if (filters.suburbs) {
    const want = new Set(String(filters.suburbs).split(',').map(name => name.trim()).filter(Boolean));
    if (want.size) rows = rows.filter(r => want.has(r.suburb));
  }
  if (filters.district) rows = rows.filter(r => r.district === filters.district);
  if (filters.category) rows = rows.filter(r => r.category === filters.category);
  if (filters.type) rows = rows.filter(r => matchesType(r, filters.type));
  const minDays = numOrNull(filters.min_days);
  const maxDays = numOrNull(filters.max_days);
  if (minDays != null) rows = rows.filter(r => r.days != null && r.days >= minDays);
  if (maxDays != null) rows = rows.filter(r => r.days != null && r.days <= maxDays);
  rows = rows.slice().sort((a, b) => compareRows(a, b, sortKey, dir) || a.street.localeCompare(b.street, 'en-NZ'));
  const run = db.prepare('SELECT * FROM oneroof_runs ORDER BY id DESC LIMIT 1').get() || null;
  return {
    cards: cardsOf(all),
    groups: groupsOf(all),
    total: all.length,
    shown: rows.length,
    rows,
    suburbs: TRACKED_SUBURBS.map(row => row.name),
    districts: uniqueSorted(all.map(r => r.district)),
    categories: uniqueSorted(all.map(r => r.category)),
    excluded: exclusionSummary(db),
    run,
  };
}

function csvEsc(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

const CSV_COLUMNS = [
  ['address', 'street'],
  ['suburb', 'suburb'],
  ['district', 'district'],
  ['category', 'category'],
  ['agent', 'agent_names'],
  ['phone', 'agent_phones'],
  ['agency', 'office_name'],
  ['days_listed', 'days'],
  ['price_display', 'price_display'],
  ['asking', 'asking'],
  ['search_price', 'price_search'],
  ['first_price', 'first_price'],
  ['current_price', 'current_price'],
  ['last_change_date', 'last_change_date'],
  ['change_amount', 'change_amount'],
  ['change_pct', 'change_pct'],
  ['direction', 'direction'],
  ['price_changes', 'changes'],
  ['estimate', 'avm'],
  ['vs_estimate_pct', 'gap_pct'],
  ['status', 'status'],
  ['reason', 'reason'],
  ['sale_price', 'sale_price'],
  ['sale_date', 'sale_date'],
  ['verification', 'verification'],
  ['evidence_excerpt', 'evidence_excerpt'],
  ['evidence_url', 'evidence_url'],
  ['evidence_checked_at', 'evidence_checked_at'],
  ['matched_address', 'matched_address'],
  ['matched_listing_id', 'matched_listing_id'],
  ['verification_conflict', 'verification_conflict'],
  ['owner_name', 'owner_name'],
  ['owner_status', 'owner_status'],
  ['agent_check', 'agent_check'],
  ['agent_note', 'agent_note'],
  ['reinz_check', 'reinz_check'],
  ['reinz_note', 'reinz_note'],
  ['url', 'url'],
];

function toCsv(rows) {
  const head = CSV_COLUMNS.map(([name]) => name).join(',');
  const body = rows.map(row => CSV_COLUMNS.map(([, key]) => csvEsc(row[key])).join(','));
  return [head, ...body].join('\n') + '\n';
}

function rowsForExport(db, body, now = new Date()) {
  const urls = body && Array.isArray(body.urls) ? body.urls.map(u => String(u)) : null;
  if (urls && urls.length) {
    const want = new Set(urls);
    const all = queryOpportunities(db, {}, now).rows;
    return urls.map(url => all.find(row => row.url === url)).filter(row => row && want.has(row.url));
  }
  return queryOpportunities(db, (body && body.filters) || {}, now).rows;
}

function parseCsv(text) {
  const src = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!src.trim()) return [];
  const firstLine = src.split('\n')[0];
  const delim = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
  const rows = [];
  let row = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { cur += '"'; i++; }
        else quoted = false;
      } else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur.length || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(cell => String(cell).trim() !== ''));
}

function canonHeader(h) {
  return String(h || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const HEADER_ALIASES = [
  ['address', ['address', 'property address', 'street address', 'listing address', 'full address']],
  ['street_number', ['street number', 'street no', 'house number']],
  ['street_name', ['street name', 'road name']],
  ['suburb', ['suburb', 'suburb name', 'suburbs', 'location', 'town']],
  ['sale_price', ['sale price', 'sold price', 'saleprice', 'price sold', 'sale', 'net sale price', 'gross sale price', 'purchase price', 'consideration']],
  ['sale_date', ['sale date', 'sold date', 'saledate', 'date sold', 'date of sale', 'contract date']],
  ['list_price', ['list price', 'listing price', 'listprice', 'asking price']],
  ['settlement_date', ['settlement date', 'settlement']],
  ['agreement_date', ['agreement date', 'unconditional date']],
  ['days_to_sell', ['days to sell', 'days to sell days']],
  ['sale_category', ['sale category', 'category']],
  ['sale_method', ['sale method', 'method of sale', 'method']],
  ['valuation', ['valuation', 'capital value', 'cv', 'rv']],
  ['organisation', ['organisation', 'organization', 'agency', 'company', 'office']],
  ['bedrooms', ['bedrooms', 'beds']],
  ['floor_area', ['floor area', 'floorarea']],
  ['land_area', ['land area', 'landarea']],
  ['new_dwelling', ['new dwelling', 'new build']],
  ['sale_tenure', ['sale tenure', 'tenure']],
  ['owner', ['owner', 'owner name', 'homeowner', 'homeowner name', 'vendor', 'vendor name', 'name']],
];

function mapHeaders(headers) {
  const index = {};
  const used = new Set();
  headers.forEach((header, i) => {
    const name = canonHeader(header);
    for (const [field, aliases] of HEADER_ALIASES) {
      if (used.has(field)) continue;
      if (aliases.includes(name)) { index[field] = i; used.add(field); break; }
    }
  });
  if (!used.has('sale_price')) {
    headers.forEach((header, i) => {
      if (used.has('sale_price')) return;
      if (canonHeader(header) === 'price' && !Object.values(index).includes(i)) {
        index.sale_price = i;
        used.add('sale_price');
      }
    });
  }
  return index;
}

function cell(row, index, field) {
  if (index[field] == null) return '';
  return row[index[field]] == null ? '' : String(row[index[field]]).trim();
}

const MONTHS = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

function parseNzDate(value) {
  const s = String(value || '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return validDate(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (m) {
    const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return validDate(year, +m[2], +m[1]);
  }
  m = s.match(/^(\d{1,2})[ /.\-]+([A-Za-z]{3,9})[ /.\-]+(\d{2,4})$/);
  if (!m) return null;
  const month = MONTHS[m[2].toLowerCase()];
  if (!month) return null;
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return validDate(year, month, +m[1]);
}

function findTable(table, needOwner) {
  for (let i = 0; i < Math.min(table.length, 30); i++) {
    const index = mapHeaders(table[i]);
    const hasAddress = index.address != null || (index.street_number != null && index.street_name != null);
    if (!hasAddress) continue;
    if (needOwner && index.owner == null) continue;
    if (!needOwner && index.suburb == null) continue;
    return { at: i, index };
  }
  return null;
}

function addressFromRow(row, index) {
  const direct = cell(row, index, 'address');
  if (direct) return direct;
  return [cell(row, index, 'street_number'), cell(row, index, 'street_name')].filter(Boolean).join(' ').trim();
}

function validDate(y, m, d) {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function importReinzCsv(db, text) {
  const table = parseCsv(text);
  if (!table.length) return { error: 'The CSV is empty' };
  const found = findTable(table, false);
  if (!found) {
    return { error: 'The CSV needs Address and Suburb columns. Export it from the REINZ Statistics Portal.' };
  }
  const index = found.index;
  const uploadedAt = aucklandIso(new Date());
  const insert = db.prepare(`INSERT INTO reinz_sales (
    address, suburb, address_key, suburb_key, sale_price, sale_date, list_price, settlement_date, agreement_date,
    days_to_sell, sale_category, sale_method, valuation, organisation, bedrooms, floor_area, land_area,
    new_dwelling, sale_tenure, uploaded_at
  ) VALUES (
    @address, @suburb, @address_key, @suburb_key, @sale_price, @sale_date, @list_price, @settlement_date, @agreement_date,
    @days_to_sell, @sale_category, @sale_method, @valuation, @organisation, @bedrooms, @floor_area, @land_area,
    @new_dwelling, @sale_tenure, @uploaded_at
  ) ON CONFLICT(address_key, suburb_key, sale_date, sale_price) DO UPDATE SET
    address=excluded.address, suburb=excluded.suburb, list_price=excluded.list_price,
    settlement_date=excluded.settlement_date, agreement_date=excluded.agreement_date,
    days_to_sell=excluded.days_to_sell, sale_category=excluded.sale_category, sale_method=excluded.sale_method,
    valuation=excluded.valuation, organisation=excluded.organisation, bedrooms=excluded.bedrooms,
    floor_area=excluded.floor_area, land_area=excluded.land_area, new_dwelling=excluded.new_dwelling,
    sale_tenure=excluded.sale_tenure, uploaded_at=excluded.uploaded_at`);
  let inserted = 0;
  let skipped = 0;
  const tx = db.transaction(() => {
    for (const row of table.slice(found.at + 1)) {
      if (inserted + skipped > 20000) break;
      let suburb = cell(row, index, 'suburb');
      const addressText = addressFromRow(row, index);
      if (!suburb) {
        const known = TRACKED_SUBURBS.find(item => {
          const name = normaliseSuburb(item.name);
          return name && (normaliseAddress(addressText) === name || normaliseAddress(addressText).endsWith(' ' + name));
        });
        if (known) suburb = known.name;
      }
      if (!addressText || !suburb) { skipped++; continue; }
      const info = insert.run({
        address: addressText,
        suburb,
        address_key: addressKey(addressText, suburb),
        suburb_key: normaliseSuburb(suburb),
        sale_price: parseMoney(cell(row, index, 'sale_price')),
        sale_date: parseNzDate(cell(row, index, 'sale_date')),
        list_price: parseMoney(cell(row, index, 'list_price')),
        settlement_date: parseNzDate(cell(row, index, 'settlement_date')),
        agreement_date: parseNzDate(cell(row, index, 'agreement_date')),
        days_to_sell: intOrNull(cell(row, index, 'days_to_sell')),
        sale_category: cell(row, index, 'sale_category') || null,
        sale_method: cell(row, index, 'sale_method') || null,
        valuation: parseMoney(cell(row, index, 'valuation')),
        organisation: cell(row, index, 'organisation') || null,
        bedrooms: cell(row, index, 'bedrooms') || null,
        floor_area: cell(row, index, 'floor_area') || null,
        land_area: cell(row, index, 'land_area') || null,
        new_dwelling: cell(row, index, 'new_dwelling') || null,
        sale_tenure: cell(row, index, 'sale_tenure') || null,
        uploaded_at: uploadedAt,
      });
      if (info.changes) inserted++;
    }
  });
  tx();
  const matched = matchSales(db);
  return { ok: true, inserted, skipped, sold: matched.sold, sales: db.prepare('SELECT COUNT(*) AS n FROM reinz_sales').get().n };
}

function listingAddressKey(row) {
  return addressKey(row.street || row.address || '', row.suburb || '');
}

function pickSaleMatch(candidates, saleSuburb) {
  if (!candidates.length) return null;
  const strict = candidates.filter(row => suburbsCompatible(row.suburb, saleSuburb));
  if (strict.length === 1) return strict[0];
  if (strict.length > 1) return null;
  if (candidates.length === 1 && (isCityOnly(saleSuburb) || suburbClose(candidates[0].suburb, saleSuburb))) return candidates[0];
  return null;
}

function matchSales(db) {
  const sales = db.prepare(`SELECT id, address, suburb, address_key, suburb_key, sale_price, sale_date
    FROM reinz_sales WHERE address_key != ''
    ORDER BY sale_date DESC, id DESC`).all();
  const listings = db.prepare(`SELECT url, street, suburb, disappeared_at, tracked_as
    FROM oneroof_listings WHERE disappeared_at IS NOT NULL AND tracked_as IS NOT NULL`).all();
  const byAddress = new Map();
  for (const row of listings) {
    const key = listingAddressKey(row);
    if (!key) continue;
    if (!byAddress.has(key)) byAddress.set(key, []);
    byAddress.get(key).push(row);
  }
  let sold = 0;
  const seen = new Set();
  const tx = db.transaction(() => {
    for (const sale of sales) {
      const row = pickSaleMatch(byAddress.get(sale.address_key) || [], sale.suburb);
      if (!row || seen.has(row.url)) continue;
      seen.add(row.url);
      const saved = recordReinzResult(db, row.url, {
        result: 'sold',
        sale_price: sale.sale_price,
        sale_date: sale.sale_date,
        source_note: 'REINZ sales CSV',
        source: 'REINZ sales CSV',
        sale_id: sale.id,
      });
      if (saved && saved.ok) sold++;
    }
  });
  tx();
  return { sold };
}

function looksBlocked(status, html) {
  if (status === 401 || status === 403 || status === 451) return true;
  const head = String(html || '').slice(0, 12000);
  return head.includes('Just a moment')
    || head.includes('cf-challenge')
    || head.includes('cf-browser-verification')
    || head.includes('challenge-platform')
    || head.includes('Attention Required');
}

async function fetchHtml(url, ctx) {
  const waits = [0, 4000, 12000, 30000];
  let last = 'no response';
  for (let attempt = 0; attempt < waits.length; attempt++) {
    if (waits[attempt]) await ctx.sleep(waits[attempt]);
    try {
      const res = await ctx.fetchImpl(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-NZ,en;q=0.9',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(45000),
      });
      const html = await res.text();
      if (looksBlocked(res.status, html)) {
        return { blocked: true, message: `Stopped on a block or challenge (HTTP ${res.status}) for ${url}` };
      }
      if (res.status === 429 || res.status >= 500) {
        last = `HTTP ${res.status}`;
        ctx.log(`[opportunities] retry ${attempt + 1} ${url} ${last}`);
        continue;
      }
      if (res.status !== 200) {
        return { blocked: true, message: `Stopped on HTTP ${res.status} for ${url}` };
      }
      return { blocked: false, html };
    } catch (err) {
      last = err && err.name === 'TimeoutError' ? 'timeout' : (err && err.message ? err.message : 'network error');
      ctx.log(`[opportunities] retry ${attempt + 1} ${url} ${last}`);
    }
  }
  return { blocked: true, message: `Gave up after retries for ${url} (${last})` };
}

async function collectSuburb(db, suburb, ctx) {
  const seen = [];
  const seenUrls = new Set();
  let totals = null;
  let pages = 0;
  const want = normaliseSuburb(suburb.suburb);
  for (let page = 1; ; page++) {
    if (ctx.polite) await ctx.polite();
    const url = `${BASE}/search/houses-for-sale/${suburb.slug}_page_${page}`;
    ctx.log(`[opportunities] GET ${url}`);
    const fetched = await fetchHtml(url, ctx);
    if (fetched.blocked) {
      return { stopped: true, message: fetched.message, pages, listings: seen.length, disappeared: 0 };
    }
    pages++;
    const parsed = parseOneRoofHtml(fetched.html);
    if (totals == null) totals = parsed.totals;
    if (!parsed.listings.length) {
      if (page === 1 && totals === 0) break;
      if (page === 1) {
        return {
          stopped: true,
          message: `No listings found in the page for ${suburb.suburb}. Stopped before marking anything withdrawn. ${url}`,
          pages,
          listings: 0,
          disappeared: 0,
        };
      }
      break;
    }
    const matched = parsed.listings.filter(rec => normaliseSuburb(rec.suburb) === want);
    if (!matched.length) {
      return {
        stopped: true,
        message: `Parsed listings for ${suburb.suburb} but the suburb name on the page was "${parsed.listings[0].suburb}". Stopped before marking withdrawals.`,
        pages,
        listings: 0,
        disappeared: 0,
      };
    }
    let added = 0;
    for (const rec of matched) {
      if (seenUrls.has(rec.url)) continue;
      if (!addressMatchesUrl(rec.street, rec.url)) {
        ctx.log(`[opportunities] address does not match URL, kept the page object: ${rec.street} ${rec.url}`);
      }
      seenUrls.add(rec.url);
      seen.push(rec);
      added++;
    }
    if (ctx.onPage) ctx.onPage({ suburb, page, pages, listings: seen.length, totals });
    if (added === 0) break;
    if (totals != null && seen.length >= totals) break;
    if (parsed.listings.length < PAGE_SIZE) break;
  }
  // A short or blocked page set is not evidence that the missing homes left the market.
  const complete = totals === 0 || (totals != null && seen.length >= totals);
  const saved = saveSuburb(db, seen, {
    searchSlug: suburb.slug,
    nowIso: ctx.nowIso,
    snapDate: ctx.snapDate,
    now: ctx.now,
    complete,
  });
  return {
    stopped: false,
    incomplete: !complete,
    pages,
    listings: saved.saved,
    disappeared: saved.disappeared,
    totals,
    message: complete ? null : `Incomplete ${suburb.suburb}: saw ${seen.length} of ${totals == null ? 'an unknown total' : totals}. No listings were marked disappeared.`,
  };
}

function recordReinzResult(db, url, input) {
  const row = db.prepare('SELECT * FROM oneroof_listings WHERE url=?').get(url);
  if (!row) return { error: 'Listing not found', status: 404 };
  if (!row.disappeared_at) return { error: 'This listing is still on OneRoof', status: 400 };
  if (!row.tracked_as) return { error: 'This listing is outside the tracked suburbs', status: 400 };
  const result = input.result === 'withdrawn' || input.result === 'withdrawn_confirmed' ? 'not_sold' : input.result;
  if (result !== 'sold' && result !== 'not_sold') return { error: 'Result must be sold or not_sold', status: 400 };
  const note = clipText(input.source_note, 500);
  if (!note) return { error: 'A source note is required', status: 400 };
  let saleDate = null;
  let salePrice = null;
  if (result === 'sold') {
    if (input.sale_date) {
      saleDate = parseNzDate(input.sale_date);
      if (!saleDate) return { error: 'Sale date must be a real date', status: 400 };
    }
    if (input.sale_price != null && input.sale_price !== '') {
      salePrice = parseMoney(input.sale_price);
      if (salePrice == null) return { error: 'Sale price is not a price', status: 400 };
    }
  }
  db.prepare(`UPDATE oneroof_listings SET
    reinz_check=?, reinz_source=?, reinz_note=?, reinz_checked_at=?,
    sale_id=COALESCE(?, sale_id),
    sale_price=CASE WHEN ? = 1 AND ? IS NOT NULL THEN ? ELSE sale_price END,
    sale_date=CASE WHEN ? = 1 AND ? IS NOT NULL THEN ? ELSE sale_date END
    WHERE url=?`).run(
    result,
    clipText(input.source || 'REINZ', 80) || 'REINZ',
    note,
    aucklandIso(new Date()),
    input.sale_id || null,
    result === 'sold' ? 1 : 0, salePrice, salePrice,
    result === 'sold' ? 1 : 0, saleDate, saleDate,
    url
  );
  const outcome = writeOutcome(db, url);
  const updated = db.prepare('SELECT * FROM oneroof_listings WHERE url=?').get(url);
  return {
    ok: true,
    url,
    address: updated.street,
    suburb: updated.tracked_as,
    reinz_check: result,
    outcome,
    status: statusLabel(outcome),
    sale_date: updated.sale_date || null,
    sale_price: updated.sale_price == null ? null : updated.sale_price,
    on_outreach: outcome === 'withdrawn',
  };
}

function findReinzTarget(db, body) {
  const url = String(body && body.url || '').trim();
  if (url) {
    const row = db.prepare('SELECT * FROM oneroof_listings WHERE url=?').get(url);
    return row || null;
  }
  const address = String(body && body.address || '').trim();
  const suburb = String(body && body.suburb || '').trim();
  if (!address) return null;
  const key = addressKey(address, suburb);
  const rows = db.prepare(`SELECT * FROM oneroof_listings
    WHERE disappeared_at IS NOT NULL AND tracked_as IS NOT NULL`).all()
    .filter(row => listingAddressKey(row) === key);
  if (!rows.length) return null;
  if (!suburb || isCityOnly(suburb)) return rows.length === 1 ? rows[0] : { ambiguous: true };
  const strict = rows.filter(row => suburbsCompatible(row.suburb, suburb) || suburbClose(row.suburb, suburb));
  if (strict.length === 1) return strict[0];
  if (strict.length > 1) return { ambiguous: true };
  return rows.length === 1 ? rows[0] : { ambiguous: true };
}

function submitReinzResult(db, body) {
  const target = findReinzTarget(db, body || {});
  if (target && target.ambiguous) return { error: 'More than one listing matches that address', status: 409 };
  if (!target) return { error: 'Listing not found', status: 404 };
  return recordReinzResult(db, target.url, body || {});
}

function reinzPending(db, now = new Date()) {
  const checks = queryOpportunities(db, {}, now).rows
    .filter(row => row.reinz_check === 'pending')
    .map(row => ({
      url: row.url,
      address: row.street,
      suburb: row.suburb,
      oneroof_suburb: row.oneroof_suburb,
      agent: row.agent_names,
      agency: row.office_name,
      detected_at: row.disappeared_at,
      days_on_market: row.days,
      last_asking_price: row.asking,
      last_search_price: row.price_search,
      last_price_display: row.price_display,
      agent_check: row.agent_check || 'pending',
      agent_check_source: row.agent_source,
      agent_check_note: row.agent_note,
      reinz_check: 'pending',
      status: row.status,
      outcome: row.outcome,
    }));
  return { count: checks.length, checks };
}

function contactNote(row) {
  const street = row.street || 'the property';
  const suburb = row.suburb || 'the area';
  const hello = row.owner_name ? `Hi ${String(row.owner_name).trim()},` : 'Hi,';
  return `${hello} it's Gary Bal from Harcourts TGB Group. I see ${street} in ${suburb} is no longer listed for sale. If a plain update on what similar homes nearby have been selling for would help, I am happy to talk it through. You can reach me at a time that suits you. Gary Bal, Harcourts TGB Group`;
}

function withNote(row) {
  return {
    ...row,
    owner_status: row.owner_name ? 'named' : 'owner name needed',
    contact_note: contactNote(row),
    withdrawn_at: row.disappeared_at || null,
  };
}

function outreachPayload(db, now = new Date()) {
  const rows = queryOpportunities(db, {}, now).rows;
  return {
    outreach: rows.filter(row => row.outcome === 'withdrawn').map(withNote),
    checking: rows.filter(row => row.outcome === 'checking').map(withNote),
    excluded: exclusionSummary(db),
  };
}

const OUTREACH_COLUMNS = [
  ['owner_name', 'owner_name'],
  ['owner_status', 'owner_status'],
  ['address', 'street'],
  ['suburb', 'suburb'],
  ['agent', 'agent_names'],
  ['phone', 'agent_phones'],
  ['agency', 'office_name'],
  ['days_on_market', 'days'],
  ['last_asking_price', 'asking'],
  ['last_search_price', 'price_search'],
  ['price_display', 'price_display'],
  ['withdrawn_date', 'disappeared_at'],
  ['contact_note', 'contact_note'],
  ['agent_check', 'agent_check'],
  ['reinz_check', 'reinz_check'],
  ['url', 'url'],
];

function outreachCsv(rows) {
  const head = OUTREACH_COLUMNS.map(([name]) => name).join(',');
  const body = rows.map(row => OUTREACH_COLUMNS.map(([, key]) => csvEsc(row[key])).join(','));
  return [head, ...body].join('\n') + '\n';
}

function setOwner(db, url, name) {
  const row = db.prepare('SELECT url, tracked_as FROM oneroof_listings WHERE url=?').get(String(url || ''));
  if (!row) return { error: 'Listing not found', status: 404 };
  if (!row.tracked_as) return { error: 'This listing is outside the tracked suburbs', status: 400 };
  const clean = clipText(name, 120);
  db.prepare('UPDATE oneroof_listings SET owner_name=? WHERE url=?').run(clean || null, row.url);
  return { ok: true, url: row.url, owner_name: clean || null, owner_status: clean ? 'named' : 'owner name needed' };
}

function restoreVerifiedSold(db, filePath) {
  const present = db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type='table' AND name='oneroof_listing_checks'").get();
  if (!present) return { restored: 0, matched: 0, missing: 0 };
  const src = filePath || path.join(__dirname, 'data', 'verified-sold-2026-12-30.csv');
  if (!fs.existsSync(src)) return { restored: 0, matched: 0, missing: 0 };
  const table = parseCsv(fs.readFileSync(src, 'utf8'));
  if (table.length < 2) return { restored: 0, matched: 0, missing: 0 };
  const headers = table[0].map(canonHeader);
  const addressAt = headers.indexOf('address');
  const suburbAt = headers.indexOf('suburb');
  const urlAt = headers.indexOf('evidence url');
  const titleAt = headers.indexOf('current page title');
  const checkedAt = headers.indexOf('rechecked at');
  if (addressAt < 0 || suburbAt < 0) return { restored: 0, matched: 0, missing: 0 };
  const listings = db.prepare('SELECT url, street, suburb FROM oneroof_listings').all();
  const existing = db.prepare('SELECT category FROM oneroof_listing_checks WHERE listing_url=?');
  let restored = 0;
  let matched = 0;
  let missing = 0;
  for (const row of table.slice(1)) {
    const address = String(row[addressAt] || '').trim();
    const suburb = String(row[suburbAt] || '').trim();
    if (!address) continue;
    const key = addressKey(address, suburb);
    const hits = listings.filter(item => addressKey(item.street, item.suburb) === key
      && (!suburb || suburbsCompatible(item.suburb, suburb) || suburbClose(item.suburb, suburb) || normaliseSuburb(item.suburb) === normaliseSuburb(suburb)));
    if (!hits.length) { missing++; continue; }
    matched += hits.length;
    const sourceUrl = urlAt >= 0 ? String(row[urlAt] || '').trim() : '';
    const excerpt = titleAt >= 0 ? String(row[titleAt] || '').trim() : `${address} Sold`;
    const checked = checkedAt >= 0 && row[checkedAt] ? String(row[checkedAt]).trim() : new Date().toISOString();
    for (const hit of hits) {
      const current = existing.get(hit.url);
      if (current && current.category === 'confirmed_sold') continue;
      if (current && (current.category === 'confirmed_withdrawn' || current.category === 'still_active')) continue;
      verification.applyVerdict(db, {
        listing_url: hit.url,
        category: 'confirmed_sold',
        agency_key: null,
        source_url: sourceUrl || null,
        checked_at: checked,
        evidence_excerpt: excerpt,
        matched_address: address,
        matched_listing_id: '',
        conflict: null,
        note: 'Restored from the 30 December 2026 agency-page recheck.',
        actor: 'restore',
        run_id: null,
      });
      restored++;
    }
  }
  return { restored, matched, missing, properties: table.length - 1 };
}

function importOwners(db, text) {
  const table = parseCsv(text);
  if (!table.length) return { error: 'The CSV is empty' };
  const found = findTable(table, true);
  if (!found) return { error: 'The CSV needs Address and Owner columns. Suburb helps when two homes share a street number.' };
  const listings = db.prepare('SELECT url, street, suburb, tracked_as FROM oneroof_listings WHERE tracked_as IS NOT NULL').all();
  let matched = 0;
  let skipped = 0;
  let unmatched = 0;
  const tx = db.transaction(() => {
    for (const row of table.slice(found.at + 1)) {
      if (matched + skipped + unmatched > 20000) break;
      const address = addressFromRow(row, found.index);
      const suburb = cell(row, found.index, 'suburb');
      const owner = clipText(cell(row, found.index, 'owner'), 120);
      if (!address || !owner) { skipped++; continue; }
      const key = addressKey(address, suburb);
      const hits = listings.filter(item => listingAddressKey(item) === key);
      let pool = hits;
      if (suburb && !isCityOnly(suburb)) pool = hits.filter(item => suburbsCompatible(item.suburb, suburb) || suburbClose(item.suburb, suburb));
      if (pool.length === 1) {
        db.prepare('UPDATE oneroof_listings SET owner_name=? WHERE url=?').run(owner, pool[0].url);
        matched++;
      } else unmatched++;
    }
  });
  tx();
  return { ok: true, matched, skipped, unmatched };
}

function agencyList() {
  return verification.AGENCIES.concat([{
    key: 'century21',
    name: 'Century 21',
    match: /century\s*21|\bc21\b/i,
    hosts: ['century21.co.nz'],
    search: (street, suburb) => `https://www.century21.co.nz/property-search?q=${encodeURIComponent(`${street} ${suburb}`)}`,
  }]);
}

function agencyForOffice(officeName) {
  const text = String(officeName || '');
  return agencyList().find(agency => agency.match.test(text)) || null;
}

function verdictFromPage(found, source, label) {
  if (!found) return { status: 'inconclusive', source, note: `${label} could not be read. A failed check is not a withdrawal.` };
  if (found.category === 'confirmed_sold') {
    return { status: 'sold', source, note: `${label} shows this address as sold. ${found.evidence_excerpt || ''}`.trim() };
  }
  if (found.category === 'still_active') {
    return { status: 'inconclusive', source, note: `${label} still shows this address for sale. Left inconclusive.` };
  }
  if (found.conflict || !found.matched_address || found.category === 'unverified') {
    return { status: 'inconclusive', source, note: found.conflict || found.note || `${label} did not show this address. A missing page is not a withdrawal.` };
  }
  if (found.category === 'confirmed_withdrawn') {
    return { status: 'not_sold', source, note: found.note || `${label} shows this address as withdrawn and does not show it as sold.` };
  }
  return { status: 'inconclusive', source, note: found.note || `${label} was inconclusive.` };
}

function saveAgentCheck(db, url, result, nowIso) {
  db.prepare(`UPDATE oneroof_listings SET agent_check=?, agent_source=?, agent_note=?, agent_checked_at=? WHERE url=?`)
    .run(result.status, result.source || null, clipText(result.note, 500) || null, nowIso, url);
  return writeOutcome(db, url);
}

async function reviewLeaves(db, ctx) {
  let pending = db.prepare(`SELECT * FROM oneroof_listings
    WHERE disappeared_at IS NOT NULL AND tracked_as IS NOT NULL
      AND excluded_reason IS NULL
      AND reinz_check IS NOT NULL
      AND (agent_check IS NULL OR agent_check='pending' OR agent_check='inconclusive')`).all();
  if (ctx.partial && ctx.slugs) pending = pending.filter(row => !row.search_slug || ctx.slugs.has(row.search_slug));
  if (ctx.scopeNames && ctx.scopeNames.size) {
    pending = pending.filter(row => ctx.scopeNames.has(row.tracked_as) || ctx.scopeNames.has(row.suburb));
  }
  if (!pending.length) return { checked: 0, sold: 0 };
  const soldHits = new Map();
  const slugs = [...new Set(pending.map(row => row.search_slug).filter(Boolean))];
  for (const slug of slugs) {
    const soldUrl = soldSearchUrl(slug);
    if (!soldUrl) continue;
    if (ctx.polite) await ctx.polite();
    ctx.log(`[opportunities] GET ${soldUrl}`);
    const fetched = await fetchHtml(soldUrl, ctx);
    if (fetched.blocked || !fetched.html) {
      ctx.log(`[opportunities] OneRoof sold search unavailable for ${slug}`);
      continue;
    }
    const parsed = parseOneRoofHtml(fetched.html);
    for (const rec of parsed.listings) {
      if (!/\bsold\b/i.test(`${rec.price_bold || ''} ${rec.price_light || ''}`)) continue;
      const key = addressKey(rec.street, rec.suburb) + '|' + canonSuburb(rec.suburb);
      if (!soldHits.has(key)) soldHits.set(key, { ...rec, source: soldUrl });
    }
  }
  let sold = 0;
  let checked = 0;
  for (const row of pending) {
    const hit = soldHits.get(addressKey(row.street, row.suburb) + '|' + canonSuburb(row.suburb));
    let result = { status: 'inconclusive', source: '', note: 'No supported reading yet. A failed check is not a withdrawal.' };
    if (hit) {
      result = {
        status: 'sold',
        source: hit.source,
        note: `OneRoof sold search lists ${hit.street}${hit.price_light ? ` (${hit.price_light})` : ''}.`,
      };
    } else {
      const agency = agencyForOffice(row.office_name);
      if (!agency) {
        result = { status: 'inconclusive', source: '', note: `No supported public website for ${row.office_name || 'this office'}. Left inconclusive.` };
      } else {
        const source = agency.search(row.street || '', row.suburb || '');
        try {
          if (ctx.polite) await ctx.polite();
          ctx.log(`[opportunities] GET ${source}`);
          const fetched = await verification.fetchPublic(source, {
            fetchImpl: ctx.fetchImpl,
            lookup: ctx.lookup,
            timeoutMs: 15000,
          }, agency.hosts);
          if (fetched.status === 200 && !looksBlocked(fetched.status, fetched.html)) {
            result = verdictFromPage(verification.classifyPage(fetched.html, row), fetched.url, agency.name);
          } else {
            result = { status: 'inconclusive', source, note: `${agency.name} returned HTTP ${fetched.status}. A failed check is not a withdrawal.` };
          }
        } catch (err) {
          result = { status: 'inconclusive', source, note: `Could not read ${agency.name}. A failed check is not a withdrawal.` };
        }
      }
      if (result.status !== 'sold') {
        try {
          if (ctx.polite) await ctx.polite();
          const fetched = await fetchHtml(row.url, ctx);
          if (!fetched.blocked && fetched.html) {
            const pageVerdict = verdictFromPage(verification.classifyPage(fetched.html, row), row.url, 'OneRoof');
            if (pageVerdict.status === 'sold') result = pageVerdict;
          }
        } catch (err) { /* keep the agency result */ }
      }
    }
    saveAgentCheck(db, row.url, result, ctx.nowIso);
    checked++;
    if (result.status === 'sold') sold++;
    if (ctx.onReview) ctx.onReview({ done: checked, total: pending.length, street: row.street });
  }
  return { checked, sold };
}

function createRunner(opts) {
  const db = opts.db;
  const log = opts.log || (() => {});
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const sleep = opts.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const delayMs = opts.delayMs == null ? 2000 : opts.delayMs;
  const defaultSuburbs = opts.suburbs || loadSuburbs();
  let inflight = null;

  function status() {
    const row = db.prepare('SELECT * FROM oneroof_runs ORDER BY id DESC LIMIT 1').get() || null;
    const running = inflight !== null;
    if (!row) {
      return {
        status: running ? 'running' : 'never',
        running,
        suburbs_done: 0,
        suburbs_total: defaultSuburbs.length,
        listings_seen: 0,
        pages_fetched: 0,
        disappeared: 0,
        message: null,
        started_at: null,
        finished_at: null,
        trigger: null,
        scope: null,
      };
    }
    return { ...row, running: running || row.status === 'running' };
  }

  async function run(trigger, suburbList, scopeNames, id) {
    const now = opts.now ? opts.now() : new Date();
    const nowIso = aucklandIso(now);
    const snapDate = aucklandDate(now);
    const progress = { done: 0, pages: 0, seen: 0, disappeared: 0, incomplete: 0 };
    const update = (message) => {
      db.prepare(`UPDATE oneroof_runs SET suburbs_done=?, pages_fetched=?, listings_seen=?, disappeared=?, message=? WHERE id=?`)
        .run(progress.done, progress.pages, progress.seen, progress.disappeared, message, id);
    };
    const finish = (statusName, message) => {
      const canonical = loadSuburbs().length;
      const full = statusName === 'ok' && progress.incomplete === 0 && progress.done === suburbList.length && suburbList.length === canonical ? 1 : 0;
      db.prepare(`UPDATE oneroof_runs SET status=?, finished_at=?, suburbs_done=?, pages_fetched=?, listings_seen=?, disappeared=?, message=?, full_complete=? WHERE id=?`)
        .run(statusName, aucklandIso(new Date()), progress.done, progress.pages, progress.seen, progress.disappeared, message, full, id);
      log(`[opportunities] ${statusName}: ${message}`);
      return {
        status: statusName,
        message,
        suburbs_done: progress.done,
        suburbs_total: suburbList.length,
        listings_seen: progress.seen,
        pages_fetched: progress.pages,
        disappeared: progress.disappeared,
      };
    };
    let firstRequest = true;
    const ctx = {
      fetchImpl,
      sleep,
      log,
      now,
      nowIso,
      snapDate,
      slugs: new Set(suburbList.map(suburb => suburb.slug)),
      partial: suburbList.length < loadSuburbs().length,
      scopeNames: scopeNames && scopeNames.length ? new Set(scopeNames) : null,
      polite: async () => {
        if (firstRequest) { firstRequest = false; return; }
        await sleep(delayMs);
      },
      onDetail: (info) => {
        update(`Search prices ${info.done}/${info.total}${info.street ? ' · ' + info.street : ''}`);
      },
      onReview: (info) => {
        update(`Sold checks ${info.done}/${info.total}${info.street ? ' · ' + info.street : ''}`);
      },
      onPage: (infoPage) => {
        const pageNote = infoPage.totals != null ? ` of about ${Math.ceil(infoPage.totals / PAGE_SIZE)}` : '';
        db.prepare(`UPDATE oneroof_runs SET pages_fetched=?, listings_seen=?, message=? WHERE id=?`).run(
          progress.pages + infoPage.pages,
          progress.seen + infoPage.listings,
          `${infoPage.suburb.suburb}: page ${infoPage.page}${pageNote}`,
          id
        );
      },
    };
    try {
      for (const suburb of suburbList) {
        update(`Collecting ${suburb.suburb} (${progress.done + 1}/${suburbList.length})`);
        const result = await collectSuburb(db, suburb, ctx);
        progress.pages += result.pages;
        progress.seen += result.listings;
        progress.disappeared += result.disappeared || 0;
        if (result.incomplete) {
          progress.incomplete++;
          log(`[opportunities] ${result.message}`);
        }
        if (result.stopped) return finish('blocked', result.message);
        progress.done++;
        update(`${suburb.suburb} saved (${progress.done}/${suburbList.length})`);
      }
      const detail = await hydrateDetails(db, ctx);
      if (detail.stopped) return finish('blocked', detail.message);
      let reviewed = { checked: 0, sold: 0 };
      try { reviewed = await reviewLeaves(db, ctx); }
      catch (err) { log(`[opportunities] sold check error ${err && err.message ? err.message : err}`); }
      const suburbWord = progress.done === 1 ? 'suburb' : 'suburbs';
      const priceNote = detail.total
        ? `Search prices updated for ${detail.done} of ${detail.total} listings.`
        : 'Search prices already up to date.';
      const incompleteNote = progress.incomplete
        ? ` ${progress.incomplete} suburb ${progress.incomplete === 1 ? 'crawl was' : 'crawls were'} incomplete, so those missing homes were not marked disappeared.`
        : '';
      const checkNote = reviewed.checked
        ? ` Agent or OneRoof sold checks ran for ${reviewed.checked} homes that left the market (${reviewed.sold} shown as sold). REINZ checks stay pending until a result is posted.`
        : '';
      return finish('ok', `Saved ${progress.seen} listings across ${progress.done} ${suburbWord}. ${progress.disappeared} disappeared. ${priceNote}${incompleteNote}${checkNote}`);
    } catch (err) {
      const message = err && err.message ? err.message : 'Collection failed';
      log(`[opportunities] error ${message}`);
      return finish('error', message);
    }
  }

  function start(trigger, runOpts = {}) {
    if (inflight) return { started: false, done: inflight, status: status() };
    let suburbList = defaultSuburbs;
    let scopeNames = null;
    let scope = defaultSuburbs.length === loadSuburbs().length ? 'All tracked suburbs' : defaultSuburbs.map(suburb => suburb.name).join(', ');
    if (runOpts.suburbs && runOpts.suburbs.length) {
      const resolved = resolveScanSuburbs(runOpts.suburbs);
      if (resolved.error) return { started: false, error: resolved.error, status: status() };
      suburbList = resolved.suburbs;
      scopeNames = resolved.names;
      scope = resolved.names.join(', ');
    }
    const now = opts.now ? opts.now() : new Date();
    const info = db.prepare(`INSERT INTO oneroof_runs
      (started_at, status, trigger, suburbs_total, message, scope)
      VALUES (?, 'running', ?, ?, ?, ?)`).run(aucklandIso(now), trigger || 'manual', suburbList.length, 'Starting', scope);
    const id = Number(info.lastInsertRowid);
    let release;
    const done = new Promise(resolve => { release = resolve; });
    inflight = done;
    run(trigger || 'manual', suburbList, scopeNames, id).then(result => {
      if (inflight === done) inflight = null;
      release(result);
    }, err => {
      if (inflight === done) inflight = null;
      release({ status: 'error', message: err && err.message ? err.message : 'Collection failed' });
    });
    return { started: true, done, status: status() };
  }

  function schedule() {
    const target = nextAucklandHour(5, 0);
    const delay = Math.max(1000, (target || (Date.now() + 12 * 3600 * 1000)) - Date.now());
    log(`[opportunities] next collection at 5:00am Pacific/Auckland (in ${Math.round(delay / 60000)} min)`);
    const timer = setTimeout(() => {
      const job = start('schedule');
      Promise.resolve(job.done).finally(() => schedule());
    }, delay);
    if (timer.unref) timer.unref();
    return timer;
  }

  return { start, schedule, status, suburbs: defaultSuburbs };
}

if (require.main === module) {
  const Database = require('better-sqlite3');
  const dir = process.env.DATA_DIR || __dirname;
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'data.db'));
  db.pragma('journal_mode = WAL');
  migrate(db);
  let suburbs = loadSuburbs();
  const only = process.argv[2];
  if (only) {
    const needle = only.toLowerCase();
    suburbs = suburbs.filter(s => s.slug === only || normaliseSuburb(s.suburb) === normaliseSuburb(only));
    if (!suburbs.length) {
      console.error('Unknown suburb. Pass a slug such as suburb_manurewa-manukau-city-679');
      process.exit(1);
    }
  }
  const runner = createRunner({ db, suburbs, log: (...args) => console.log(...args) });
  const job = runner.start('cli');
  job.done.then(result => {
    console.log(JSON.stringify(result, null, 2));
    process.exit(result && result.status === 'ok' ? 0 : 1);
  });
}

module.exports = {
  MIN_DAYS,
  NEW_BUILD,
  newBuildReason,
  staleListed,
  loadSuburbs,
  resolveScanSuburbs,
  trackedSuburbs,
  isLotAddress,
  restoreVerifiedSold,
  labelForListing,
  suburbsCompatible,
  canonSuburb,
  migrate,
  parseOneRoofHtml,
  parseMoney,
  daysOnMarket,
  addressKey,
  normaliseSuburb,
  normaliseAddress,
  addressMatchesUrl,
  saveSuburb,
  saveDetail,
  needsDetail,
  parseDetailPage,
  hydrateDetails,
  priceHistory,
  importReinzCsv,
  matchSales,
  queryOpportunities,
  toCsv,
  rowsForExport,
  reasonFor,
  contactNote,
  outreachPayload,
  outreachCsv,
  reinzPending,
  submitReinzResult,
  recordReinzResult,
  setOwner,
  importOwners,
  reviewLeaves,
  createRunner,
  nextAucklandHour,
  aucklandIso,
  aucklandDate,
  looksBlocked,
};
