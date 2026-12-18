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

async function list(table) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const t = await ensureToken();
    try {
      const rows = await convex('query', 'gw:list', { token: t, table, eq: {}, cols: '*', cap: 1500 });
      if (!Array.isArray(rows)) throw new Error('session expired');
      return rows;
    } catch (e) {
      // Session likely expired: sign in again once, then retry.
      if (attempt === 0 && /session|token|sign.?in|auth|expired|unauthor/i.test(e.message)) { token = null; continue; }
      throw e;
    }
  }
  throw new Error('Could not read ' + table);
}

/* ───────────────────────── State (what we already announced) ───────────────────────── */

let state = { seen: {}, app: {}, kt: {} };
try {
  if (fs.existsSync(STATE_FILE)) state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
} catch (e) { console.warn('Could not read state file, starting fresh:', e.message); }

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

/** Returns true when the event is handled (sent, or intentionally skipped), false to retry next poll. */
async function emit(key, embed) {
  const content = PING_ROLE ? `<@&${PING_ROLE}>` : undefined; // ping on every update
  if (DRY) { console.log(`[DRY → ${key}]`, JSON.stringify({ content, ...embed.toJSON() })); return true; }
  const id = channelFor(key);
  if (!id) { warnOnce('nochan:' + key, `No channel configured for "${key}" events; skipping them.`); return true; }
  const allowed = PING_ROLE ? { roles: [PING_ROLE] } : { parse: [] };
  try {
    if (rest) {
      await rest.post(Routes.channelMessages(id), { body: { content, embeds: [embed.toJSON()], allowed_mentions: allowed } });
    } else {
      const ch = await client.channels.fetch(id);
      await ch.send({ content, embeds: [embed], allowedMentions: allowed });
    }
    return true;
  } catch (e) {
    failures++;
    console.error(`Could not post to ${key} channel (${id}): ${e.message}`);
    return false;
  }
}

/* ───────────────────────── Polling ───────────────────────── */

const TABLES = ['applications', 'knowledge_tests', 'loa', 'roster_updates', 'resignations', 'infractions'];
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
