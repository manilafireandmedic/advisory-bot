/**
 * Advisory Team Discord bot
 * -------------------------
 * Watches the Advisory Team website (Convex backend) and posts to Discord when:
 *   - a new applicant applies
 *   - a knowledge test is sent / submitted
 *   - an applicant moves to Pending Interview (and is accepted / not selected)
 *   - an applicant is referred "For Consideration"
 *   - a leave of absence (LOA) is filed
 *   - the roster changes (joined / promotion / demotion / removed)
 *   - someone resigns
 *   - an infraction is issued
 *
 * It signs in with a dedicated admin account, reads the same `gw:list` gateway the
 * website uses, and remembers what it has already announced in state.json.
 */
import 'dotenv/config';
import fs from 'node:fs';
import { Client, Events, GatewayIntentBits, EmbedBuilder, REST, Routes } from 'discord.js';

const env = process.env;
const CONVEX_URL = (env.CONVEX_URL || 'https://quaint-basilisk-892.convex.cloud').replace(/\/$/, '');
const POLL_MS = Math.max(10, Number(env.POLL_SECONDS) || 30) * 1000;
const STATE_FILE = env.STATE_FILE || './state.json';
const DRY = env.DRY_RUN === '1';
const BACKFILL = env.BACKFILL === '1';
const PING_ROLE = env.PING_ROLE_ID || '';
// RUN_ONCE=1: check once, post, and exit (for GitHub Actions / cron). No always-on connection.
const ONCE = env.RUN_ONCE === '1';

const CHANNELS = {
  applicants: env.CH_APPLICANTS,
  knowledge: env.CH_KNOWLEDGE_TEST,
  interview: env.CH_INTERVIEW,
  loa: env.CH_LOA,
  roster: env.CH_ROSTER,
  resignations: env.CH_RESIGNATIONS,
  infractions: env.CH_INFRACTIONS,
  announcements: env.CH_ANNOUNCEMENTS,
  general: env.CH_GENERAL,
};
const channelFor = (key) => CHANNELS[key] || env.LOG_CHANNEL_ID || '';

const COLOR = { cyan: 0x26d4e6, green: 0x3ddc97, amber: 0xf5a524, red: 0xff4d5e, purple: 0xa78bfa, blue: 0x5b8def, gold: 0xf7c948, orange: 0xff8a4c, slate: 0x8b97a8 };

/* ───────────────────────── Convex client ───────────────────────── */

async function convex(kind, path, args) {
  const res = await fetch(`${CONVEX_URL}/api/${kind}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, args: args || {}, format: 'json' }),
  });
  let j;
  try { j = await res.json(); } catch { throw new Error(`Backend unreachable (HTTP ${res.status})`); }
  if (j.status === 'success') return j.value;
  const d = j.errorData;
  throw new Error(typeof d === 'string' ? d : (d && d.message) || j.errorMessage || 'Request failed');
}

let token = null;
let loginInFlight = null;

function ensureToken() {
  if (token) return Promise.resolve(token);
  if (!loginInFlight) {
    loginInFlight = (async () => {
      const args = { email: String(env.BOT_EMAIL || '').trim().toLowerCase(), password: env.BOT_PASSWORD || '' };
      let r;
      try {
        r = await convex('mutation', 'auth:signIn', args);
      } catch (e) {
        // Same fallback the website uses: some deployments expose signIn as an action.
        if (/action/i.test(e.message)) r = await convex('action', 'auth:signIn', args);
        else throw e;
      }
      if (!r || !r.token) throw new Error('Login failed: check BOT_EMAIL / BOT_PASSWORD');
      token = r.token;
      console.log('Signed in to the website backend.');
      return token;
    })().finally(() => { loginInFlight = null; });
  }
  return loginInFlight;
}

const AUTH_ERR = /session|token|sign.?in|auth|expired|unauthor/i;

/** Calls a website gateway function with the bot's token; signs in again once if the session expired. */
async function gw(kind, path, args) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const t = await ensureToken();
    try {
      return await convex(kind, path, { token: t, ...args });
    } catch (e) {
      if (attempt === 0 && AUTH_ERR.test(e.message)) { token = null; continue; }
      throw e;
    }
  }
  throw new Error('Could not reach ' + path);
}

async function list(table) {
  const rows = await gw('query', 'gw:list', { table, eq: {}, cols: '*', cap: 1500 });
  if (!Array.isArray(rows)) { token = null; throw new Error('session expired'); }
  return rows;
}
const upsert = (table, rows) => gw('mutation', 'gw:upsert', { table, rows });
const removeRows = (table, ids) => gw('mutation', 'gw:remove', { table, ids });

/* ───────────────────────── State (what we already announced) ───────────────────────── */

let state = { seen: {}, app: {}, kt: {}, out: {}, outTry: {} };
try {
  if (fs.existsSync(STATE_FILE)) state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
} catch (e) { console.warn('Could not read state file, starting fresh:', e.message); }
state.out ||= {}; state.outTry ||= {};

function saveState() {
  try {
    fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state));
    fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
  } catch (e) { console.error('Could not save state:', e.message); }
}

const warned = new Set();
function warnOnce(key, msg) { if (!warned.has(key)) { warned.add(key); console.warn(msg); } }

/** Rows we have not announced yet. The first time a table is seen it is baselined silently (unless BACKFILL=1). */
function fresh(table, rows) {
  if (!state.seen[table]) {
    state.seen[table] = {};
    if (BACKFILL) return rows;
    rows.forEach((r) => { state.seen[table][r.id] = 1; });
    return [];
  }
  return rows.filter((r) => !state.seen[table][r.id]);
}

/* ───────────────────────── Embed design ───────────────────────── */

const LOGO = env.LOGO_URL || '';

const clip = (v, n = 1000) => {
  const s = v == null ? '' : String(v).trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
/** Escape Discord markdown so names like Sonny_Baltazar don't turn italic. */
const esc = (v) => clip(v, 4000).replace(/([\\*_~`|])/g, '\\$1');
const flat = (v, n) => clip(String(v == null ? '' : v).replace(/\s*\n\s*/g, ' '), n);
const createdAt = (r) => {
  const d = r && r.created_at != null ? new Date(r.created_at) : null;
  return d && !isNaN(d) ? d : new Date();
};
const byTime = (a, b) => createdAt(a) - createdAt(b);

const answersOf = (app) => (app && app.answers && typeof app.answers === 'object' ? app.answers : {});
const nameOf = (app) => { const a = answersOf(app); return clip(a.ign || a.name || a.username || 'Unknown applicant', 100); };

/** "> **Key** · value" line. */
const row = (k, v, code = false) => {
  const t = flat(v, 300);
  return `> **${k}** · ${!t ? '—' : code ? '`' + t.replace(/`/g, "'") + '`' : esc(t)}`;
};
/** Multi-line quote block for free text (reasons, notes). */
const quote = (v, n = 700) => {
  const t = clip(v, n);
  return t ? t.split(/\r?\n/).map((l) => `> ${esc(l)}`).join('\n') : '> —';
};
const days = (a, b) => {
  const x = Date.parse(a), y = Date.parse(b);
  if (isNaN(x) || isNaN(y)) return '';
  const n = Math.round((y - x) / 864e5) + 1;
  return n > 0 ? ` (${n} day${n > 1 ? 's' : ''})` : '';
};

/** Readable names for the application form keys. */
const LABELS = {
  pos: 'Position', position: 'Position', agree: 'Agreement', prev: 'Previous experience',
  other: 'Additional info', extra: 'Message to the team', age: 'Age', timezone: 'Timezone', tz: 'Timezone',
};
const label = (k) => LABELS[k] || clip(k.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase()), 40);
const SKIP_KEYS = new Set(['ign', 'discord', 'password', 'token', 'pos', 'position']);

function details(app) {
  const lines = [];
  for (const [k, v] of Object.entries(answersOf(app))) {
    if (SKIP_KEYS.has(k)) continue;
    const t = Array.isArray(v) ? v.join(', ') : v != null && typeof v !== 'object' ? String(v) : '';
    if (!t.trim()) continue;
    lines.push(`> **${label(k)}** · ${esc(flat(t, 250))}`);
    if (lines.length >= 8) break;
  }
  return lines.join('\n');
}

/** Application progress: 🟢 done · 🔵 current · ⚪ to do. outcome = 'accepted' | 'rejected' once decided. */
const STEPS = ['Applied', 'Test', 'Review', 'Interview', 'Decision'];
function tracker(stage, outcome) {
  const dots = STEPS.map((_, i) => {
    if (outcome === 'accepted') return '🟢';
    if (outcome === 'rejected') return i < 4 ? '🟢' : '🔴';
    return i < stage ? '🟢' : i === stage ? '🔵' : '⚪';
  }).join('▬');
  const names = STEPS.map((n, i) => {
    if (i === 4 && outcome) return `**${outcome === 'accepted' ? 'Accepted' : 'Not selected'}**`;
    return i === stage && !outcome ? `**${n}**` : n;
  }).join(' ▸ ');
  return `${dots}\n-# ${names}`;
}

/** One consistent card layout for every update. */
function card({ tag, color, title, lines, stage, outcome, foot, at }) {
  const body = [...lines];
  if (stage !== undefined) body.push('', tracker(stage, outcome));
  const e = new EmbedBuilder()
    .setColor(color)
    .setAuthor({ name: `▍${tag}` })
    .setDescription(body.join('\n').slice(0, 4000))
    .setFooter({ text: `Advisory Team  •  ${foot}`, ...(LOGO ? { iconURL: LOGO } : {}) })
    .setTimestamp(at || new Date());
  if (title) e.setTitle(clip(title, 250));
  if (LOGO) e.setThumbnail(LOGO);
  return e;
}

const E = {
  newApplicant: (r) => {
    const a = answersOf(r);
    const pos = a.pos || a.position;
    const det = details(r);
    return card({
      tag: 'NEW APPLICANT', color: COLOR.cyan, title: nameOf(r), foot: 'Applications', at: createdAt(r), stage: 0,
      lines: [
        pos ? `Applying for **${esc(flat(pos, 80))}**` : 'Just submitted an application.',
        '',
        row('Discord', a.discord),
        row('Reference', r.ref, true),
        ...(det ? ['', '**Application details**', det] : []),
      ],
    });
  },

  referred: (r) => card({
    tag: 'FOR CONSIDERATION', color: COLOR.amber, title: nameOf(r), foot: 'Applications',
    lines: [`Referred to **${esc(flat(r.referred_to, 80))}** for consideration.`, '', row('Discord', answersOf(r).discord), row('Reference', r.ref, true)],
  }),

  ktSent: (k, app) => card({
    tag: 'KNOWLEDGE TEST  ·  SENT', color: COLOR.amber, title: app ? nameOf(app) : `Application ${k.application_id}`,
    foot: 'Knowledge Tests', at: createdAt(k), stage: 1,
    lines: ['A knowledge test is on its way to the applicant.', '', row('Sent by', k.sent_by), row('Reference', app && app.ref, true)],
  }),

  ktSubmitted: (k, app) => card({
    tag: 'KNOWLEDGE TEST  ·  SUBMITTED', color: COLOR.green, title: app ? nameOf(app) : `Application ${k.application_id}`,
    foot: 'Knowledge Tests', stage: 2,
    lines: ['The applicant sent in their knowledge test. **Ready for review.**', '', row('Discord', app && answersOf(app).discord), row('Reference', app && app.ref, true)],
  }),

  status: (r, from, to) => {
    const base = { title: nameOf(r), foot: 'Applications' };
    const who = [row('Discord', answersOf(r).discord), row('Reference', r.ref, true)];
    if (to === 'interview') return card({ ...base, tag: 'PENDING INTERVIEW', color: COLOR.purple, stage: 3,
      lines: ['Shortlisted and now **waiting for an interview**.', '', ...who] });
    if (to === 'accepted') return card({ ...base, tag: 'APPLICANT ACCEPTED', color: COLOR.green, stage: 4, outcome: 'accepted',
      lines: ['Accepted to the Advisory Team. Welcome aboard! 🎉', '', ...who] });
    if (to === 'rejected') return card({ ...base, tag: 'NOT SELECTED', color: COLOR.red, stage: 4, outcome: 'rejected',
      lines: ['This application was **not selected**.', '', ...who] });
    return card({ ...base, tag: 'STATUS CHANGED', color: COLOR.cyan,
      lines: [`Status changed from **${esc(from)}** to **${esc(to)}**.`, '', ...who] });
  },

  loa: (r) => card({
    tag: 'LEAVE OF ABSENCE', color: COLOR.blue, title: clip(r.ign || 'Unknown', 100), foot: 'Leave of Absence', at: createdAt(r),
    lines: [
      row('Discord', r.discord),
      row('Period', `${r.start_date || '—'}  →  ${r.end_date || 'Open-ended'}${days(r.start_date, r.end_date)}`),
      '', '**Reason**', quote(r.reason),
    ],
  }),

  roster: (r) => {
    const v = {
      joined: ['ROSTER  ·  JOINED', COLOR.green],
      promotion: ['ROSTER  ·  PROMOTION', COLOR.gold],
      demotion: ['ROSTER  ·  DEMOTION', COLOR.orange],
      removed: ['ROSTER  ·  REMOVED', COLOR.red],
    }[r.type] || ['ROSTER UPDATE', COLOR.cyan];
    return card({
      tag: v[0], color: v[1], title: clip(r.ign || 'Unknown', 100), foot: 'Roster', at: createdAt(r),
      lines: [row('Effective', r.effective_on), row('Issued by', r.issued_by), '', '**Details**', quote(r.details)],
    });
  },

  resignation: (r) => card({
    tag: 'RESIGNATION', color: COLOR.slate, title: clip(r.name || 'Unknown', 100), foot: 'Resignations', at: createdAt(r),
    lines: [row('Position', r.position), row('Status', r.status || 'pending'), '', '**Reason**', quote(r.reason)],
  }),

  infraction: (r) => card({
    tag: 'INFRACTION ISSUED', color: COLOR.red, title: clip(r.ign || 'Unknown', 100), foot: 'Infractions', at: createdAt(r),
    lines: [
      row('Issued by', r.issued_by), row('Issued on', r.issued_on), row('Expires', r.expires_on || 'Never'),
      '', '**Reason**', quote(r.reason),
    ],
  }),
};

/* ───────────────────────── Sending ───────────────────────── */

let client = null;
let rest = null; // used in RUN_ONCE mode (posts through Discord's REST API, no gateway login)
let failures = 0;

/** Low-level send to one channel. Returns { ok, id } or { ok:false, error }. */
async function deliver(id, embed, content, allowed) {
  try {
    if (rest) {
      const m = await rest.post(Routes.channelMessages(id), { body: { content, embeds: [embed.toJSON()], allowed_mentions: allowed } });
      return { ok: true, id: m && m.id };
    }
    const ch = await client.channels.fetch(id);
    const m = await ch.send({ content, embeds: [embed], allowedMentions: allowed });
    return { ok: true, id: m && m.id };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Event logs: returns true when handled (sent, or intentionally skipped), false to retry next poll. */
async function emit(key, embed) {
  const content = PING_ROLE ? `<@&${PING_ROLE}>` : undefined; // ping on every update
  if (DRY) { console.log(`[DRY → ${key}]`, JSON.stringify({ content, ...embed.toJSON() })); return true; }
  const id = channelFor(key);
  if (!id) { warnOnce('nochan:' + key, `No channel configured for "${key}" events; skipping them.`); return true; }
  const r = await deliver(id, embed, content, PING_ROLE ? { roles: [PING_ROLE] } : { parse: [] });
  if (!r.ok) { failures++; console.error(`Could not post to ${key} channel (${id}): ${r.error}`); }
  return r.ok;
}

/* ───────────────────────── Messages sent from the admin panel ───────────────────────── */

// Channels the admin panel can post to. Only the ones configured for this bot are offered.
const TARGETS = [
  ['logs', 'Logs'], ['announcements', 'Announcements'], ['general', 'General'], ['applicants', 'New applicants'],
  ['knowledge', 'Knowledge tests'], ['interview', 'Interviews'], ['loa', 'LOA'], ['roster', 'Roster updates'],
  ['resignations', 'Resignations'], ['infractions', 'Infractions'],
];
const targetId = (k) => (k === 'logs' ? env.LOG_CHANNEL_ID : CHANNELS[k]) || '';

const KINDS = {
  announcement: ['ANNOUNCEMENT', COLOR.cyan], notice: ['NOTICE', COLOR.amber],
  alert: ['ALERT', COLOR.red], update: ['UPDATE', COLOR.green],
};
function manualCard(v) {
  const k = KINDS[v.kind] || KINDS.announcement;
  return card({
    tag: k[0], color: k[1], title: clip(v.title, 250) || undefined, lines: [clip(v.body, 3500)],
    foot: `Posted by ${clip(v.by || 'Admin', 60)}`, at: new Date(v.ts || Date.now()),
  });
}
const parseJson = (x) => { try { const v = JSON.parse(x); return v && typeof v === 'object' ? v : null; } catch { return null; } };
const MAX_TRIES = 3, FRESH_MS = 24 * 3600e3, KEEP_MS = 3 * 24 * 3600e3;

async function outbox(rows) {
  if (!rows) return;

  // 1) Tell the panel which channels exist (so its dropdown always matches the bot).
  const channels = JSON.stringify(TARGETS.filter(([k]) => targetId(k)).map(([k, l]) => ({ k, l })));
  const cur = rows.find((r) => r.key === 'dc_channels');
  if (!DRY && (!cur || cur.value !== channels)) {
    try { await upsert('site_settings', [{ key: 'dc_channels', value: channels }]); }
    catch (e) { warnOnce('dcch', `Could not share the channel list with the website: ${e.message}`); }
  }

  // 2) Post messages queued from the panel.
  const now = Date.now();
  const queued = rows.filter((r) => typeof r.key === 'string' && r.key.startsWith('dc_out:'))
    .map((r) => ({ row: r, v: parseJson(r.value) })).filter((x) => x.v)
    .sort((a, b) => (a.v.ts || 0) - (b.v.ts || 0));

  for (const { row, v } of queued) {
    if (v.status || state.out[row.key]) continue;            // already handled
    if (now - (v.ts || 0) > FRESH_MS) continue;               // too old to send now

    const id = targetId(v.ch);
    let result;
    if (!id) {
      result = { status: 'failed', error: `The channel "${v.ch}" is not set up on the bot.` };
    } else {
      const ping = v.ping && PING_ROLE;
      let r;
      if (DRY) { console.log(`[DRY → panel:${v.ch}]`, JSON.stringify(manualCard(v).toJSON())); r = { ok: true, id: 'dry' }; }
      else r = await deliver(id, manualCard(v), ping ? `<@&${PING_ROLE}>` : undefined, ping ? { roles: [PING_ROLE] } : { parse: [] });
      if (r.ok) result = { status: 'sent', sent_at: now, mid: r.id };
      else {
        state.outTry[row.key] = (state.outTry[row.key] || 0) + 1;
        console.error(`Panel message to "${v.ch}" failed (${state.outTry[row.key]}/${MAX_TRIES}): ${r.error}`);
        if (state.outTry[row.key] < MAX_TRIES) { failures++; continue; } // retry next poll
        result = { status: 'failed', error: clip(r.error, 200) };
      }
    }
    state.out[row.key] = 1; // never post it twice, even if the write-back below fails
    if (!DRY) {
      try { await upsert('site_settings', [{ key: row.key, value: JSON.stringify({ ...v, ...result }) }]); }
      catch (e) { warnOnce('dcmark', `Posted, but could not mark the message as sent on the website: ${e.message}`); }
    }
  }

  // 3) Tidy up: forget handled messages after 3 days.
  if (!DRY) {
    const old = rows.filter((r) => {
      const v = typeof r.key === 'string' && r.key.startsWith('dc_out:') ? parseJson(r.value) : null;
      return v && v.status && now - (v.ts || 0) > KEEP_MS && r.id;
    }).map((r) => r.id);
    if (old.length) { try { await removeRows('site_settings', old); } catch (e) { warnOnce('dcrm', `Could not clean up old messages: ${e.message}`); } }
  }
}

/* ───────────────────────── Polling ───────────────────────── */

const TABLES = ['applications', 'knowledge_tests', 'loa', 'roster_updates', 'resignations', 'infractions', 'site_settings'];
const statusOf = (r) => r.status || 'pending';
const statusChannel = (s) => (['interview', 'accepted', 'rejected'].includes(s) ? 'interview' : 'applicants');

async function simple(data, table, key, build) {
  if (!data[table]) return;
  for (const r of fresh(table, data[table]).sort(byTime)) {
    if (await emit(key, build(r))) state.seen[table][r.id] = 1;
  }
}

async function poll() {
  await ensureToken();
  const results = await Promise.allSettled(TABLES.map(list));
  const data = {};
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') data[TABLES[i]] = r.value;
    else warnOnce('read:' + TABLES[i] + r.reason.message, `Could not read "${TABLES[i]}": ${r.reason.message}`);
  });

  // ---- Applications: new applicant, pending interview / decision, for consideration ----
  const apps = data.applications;
  if (apps) {
    const first = !state.seen.applications;
    const news = fresh('applications', apps);
    if (first) apps.forEach((r) => { state.app[r.id] = { s: statusOf(r), r: r.referred_to || '' }; });

    for (const r of news.sort(byTime)) {
      if (await emit('applicants', E.newApplicant(r))) {
        state.seen.applications[r.id] = 1;
        state.app[r.id] = { s: statusOf(r), r: r.referred_to || '' };
      }
    }

    if (!first) {
      for (const r of apps) {
        const prev = state.app[r.id];
        if (!prev) continue; // brand new (handled above) or send still pending
        const s = statusOf(r);
        if (s !== prev.s) {
          if (await emit(statusChannel(s), E.status(r, prev.s, s))) prev.s = s;
        }
        const ref = r.referred_to || '';
        if (ref !== prev.r) {
          if (ref && s === 'pending') { if (await emit('applicants', E.referred(r))) prev.r = ref; }
          else prev.r = ref;
        }
      }
    }
  }

  // ---- Knowledge tests: sent / submitted ----
  const kts = data.knowledge_tests;
  if (kts) {
    const appFor = (k) => (apps || []).find((a) => String(a.id) === String(k.application_id));
    const first = !state.seen.knowledge_tests;
    const news = fresh('knowledge_tests', kts);
    if (first) kts.forEach((k) => { state.kt[k.id] = k.status; });

    for (const k of news.sort(byTime)) {
      const embed = k.status === 'submitted' ? E.ktSubmitted(k, appFor(k)) : E.ktSent(k, appFor(k));
      if (await emit('knowledge', embed)) { state.seen.knowledge_tests[k.id] = 1; state.kt[k.id] = k.status; }
    }
    if (!first) {
      for (const k of kts) {
        const prev = state.kt[k.id];
        if (prev === undefined || prev === k.status) continue;
        if (k.status === 'submitted') { if (await emit('knowledge', E.ktSubmitted(k, appFor(k)))) state.kt[k.id] = k.status; }
        else state.kt[k.id] = k.status;
      }
    }
  }

  // ---- Everything that is simply "a new row" ----
  await simple(data, 'loa', 'loa', E.loa);
  await simple(data, 'roster_updates', 'roster', E.roster);
  await simple(data, 'resignations', 'resignations', E.resignation);
  await simple(data, 'infractions', 'infractions', E.infraction);
  await outbox(data.site_settings);

  saveState();
}

let running = false;
async function loop() {
  if (!running) {
    running = true;
    try { await poll(); } catch (e) { console.error('Poll failed:', e.message); }
    running = false;
  }
  setTimeout(loop, POLL_MS);
}

/* ───────────────────────── Start ───────────────────────── */

async function main() {
  if (!env.BOT_EMAIL || !env.BOT_PASSWORD) throw new Error('BOT_EMAIL and BOT_PASSWORD are required.');
  await ensureToken(); // fail fast on bad credentials

  if (!DRY) {
    if (!env.DISCORD_TOKEN) throw new Error('DISCORD_TOKEN is required.');
    if (ONCE) {
      rest = new REST({ version: '10', api: env.DISCORD_API || 'https://discord.com/api' }).setToken(env.DISCORD_TOKEN);
    } else {
      client = new Client({ intents: [GatewayIntentBits.Guilds] });
      client.once(Events.ClientReady, (c) => console.log(`Discord: logged in as ${c.user.tag}`));
      await client.login(env.DISCORD_TOKEN);
    }
    for (const [key] of Object.entries(CHANNELS)) {
      if (!channelFor(key)) console.warn(`Note: no channel for "${key}" events (set CH_* or LOG_CHANNEL_ID).`);
    }
  }

  if (ONCE) {
    await poll();
    console.log(`Check complete${failures ? ` (${failures} message(s) failed and will be retried next run)` : ''}.`);
    process.exit(failures ? 1 : 0);
  }

  console.log(`Watching every ${POLL_MS / 1000}s${BACKFILL ? ' (BACKFILL on)' : ''}${DRY ? ' (DRY RUN)' : ''}.`);
  loop();
}

main().catch((e) => { console.error(e.message); process.exit(1); });
