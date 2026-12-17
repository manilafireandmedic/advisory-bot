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

const COLOR = { cyan: 0x26d4e6, green: 0x3ddc97, amber: 0xf5a524, red: 0xff6b78, purple: 0xa78bfa };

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

/* ───────────────────────── Embed helpers ───────────────────────── */

const clip = (v, n = 1000) => {
  const s = v == null ? '' : String(v).trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const dash = (v) => clip(v, 1024) || '—';
const createdAt = (r) => {
  const d = r && r.created_at != null ? new Date(r.created_at) : null;
  return d && !isNaN(d) ? d : new Date();
};
const byTime = (a, b) => createdAt(a) - createdAt(b);

const answersOf = (app) => (app && app.answers && typeof app.answers === 'object' ? app.answers : {});
const nameOf = (app) => { const a = answersOf(app); return clip(a.ign || a.name || a.username || 'Unknown applicant', 100); };

/** A few short extra answers (e.g. timezone, application type) so staff get context at a glance. */
function extraFields(app, max = 4) {
  const out = [];
  for (const [k, v] of Object.entries(answersOf(app))) {
    if (['ign', 'discord', 'password', 'token'].includes(k)) continue;
    if (typeof v === 'string' && v.trim() && v.trim().length <= 60) {
      out.push({ name: clip(k.replace(/[_-]+/g, ' '), 40), value: v.trim(), inline: true });
    }
    if (out.length >= max) break;
  }
  return out;
}

const mk = (title, color, r) => new EmbedBuilder().setTitle(title).setColor(color).setTimestamp(createdAt(r));

const E = {
  newApplicant: (r) => mk('📝 New Applicant', COLOR.cyan, r)
    .setDescription(`**${nameOf(r)}** just submitted an application.`)
    .addFields(
      { name: 'Discord', value: dash(answersOf(r).discord), inline: true },
      { name: 'Reference', value: `\`${dash(r.ref)}\``, inline: true },
      ...extraFields(r))
    .setFooter({ text: 'Status: Under Review' }),

  referred: (r) => mk('👀 For Consideration', COLOR.amber, { created_at: Date.now() })
    .setDescription(`**${nameOf(r)}** was referred to **${clip(r.referred_to, 80)}** for consideration.`)
    .addFields({ name: 'Reference', value: `\`${dash(r.ref)}\``, inline: true }),

  ktSent: (k, app) => mk('📨 Knowledge Test Sent', COLOR.amber, k)
    .setDescription(`A knowledge test was sent to **${app ? nameOf(app) : 'application ' + k.application_id}**.`)
    .addFields(
      { name: 'Sent by', value: dash(k.sent_by), inline: true },
      { name: 'Reference', value: `\`${dash(app && app.ref)}\``, inline: true })
    .setFooter({ text: 'Status: Pending Knowledge Test' }),

  ktSubmitted: (k, app) => mk('✅ Knowledge Test Submitted', COLOR.green, k)
    .setDescription(`**${app ? nameOf(app) : 'Application ' + k.application_id}** sent in their knowledge test. It is ready for review.`)
    .addFields(
      { name: 'Discord', value: dash(app && answersOf(app).discord), inline: true },
      { name: 'Reference', value: `\`${dash(app && app.ref)}\``, inline: true })
    .setFooter({ text: 'Status: Final Review' }),

  status: (r, from, to) => {
    const v = {
      interview: ['🎙️ Pending Interview', COLOR.purple, 'was shortlisted and is now **pending interview**.', 'Status: For Interview'],
      accepted: ['🎉 Applicant Accepted', COLOR.green, 'was **accepted** to the Advisory Team.', 'Status: Accepted'],
      rejected: ['❌ Applicant Not Selected', COLOR.red, 'was **not selected**.', 'Status: Not Selected'],
    }[to] || ['🔄 Application Status Changed', COLOR.cyan, `moved from **${from}** to **${to}**.`, `Status: ${to}`];
    return mk(v[0], v[1], { created_at: Date.now() })
      .setDescription(`**${nameOf(r)}** ${v[2]}`)
      .addFields(
        { name: 'Discord', value: dash(answersOf(r).discord), inline: true },
        { name: 'Reference', value: `\`${dash(r.ref)}\``, inline: true })
      .setFooter({ text: v[3] });
  },

  loa: (r) => mk('🏖️ Leave of Absence', COLOR.amber, r)
    .setDescription(`**${dash(r.ign)}** filed a leave of absence.`)
    .addFields(
      { name: 'Discord', value: dash(r.discord), inline: true },
      { name: 'From', value: dash(r.start_date), inline: true },
      { name: 'Until', value: r.end_date ? dash(r.end_date) : 'Open-ended', inline: true },
      { name: 'Reason', value: dash(r.reason) }),

  roster: (r) => {
    const v = {
      joined: ['➕ Roster Update: Joined', COLOR.green],
      promotion: ['⬆️ Roster Update: Promotion', COLOR.green],
      demotion: ['⬇️ Roster Update: Demotion', COLOR.amber],
      removed: ['➖ Roster Update: Removed', COLOR.red],
    }[r.type] || ['📋 Roster Update', COLOR.cyan];
    return mk(v[0], v[1], r)
      .addFields(
        { name: 'Member', value: dash(r.ign), inline: true },
        { name: 'Effective', value: dash(r.effective_on), inline: true },
        { name: 'Issued by', value: dash(r.issued_by), inline: true },
        { name: 'Details', value: dash(r.details) });
  },

  resignation: (r) => mk('👋 Resignation', COLOR.red, r)
    .setDescription(`**${dash(r.name)}** submitted a resignation.`)
    .addFields(
      { name: 'Position', value: dash(r.position), inline: true },
      { name: 'Status', value: dash(r.status || 'pending'), inline: true },
      { name: 'Reason', value: dash(r.reason) }),

  infraction: (r) => mk('⚠️ Infraction Issued', COLOR.red, r)
    .setDescription(`**${dash(r.ign)}** received an infraction.`)
    .addFields(
      { name: 'Issued by', value: dash(r.issued_by), inline: true },
      { name: 'Issued on', value: dash(r.issued_on), inline: true },
      { name: 'Expires', value: r.expires_on ? dash(r.expires_on) : 'Never', inline: true },
      { name: 'Reason', value: dash(r.reason) }),
};

/* ───────────────────────── Sending ───────────────────────── */

let client = null;
let rest = null; // used in RUN_ONCE mode (posts through Discord's REST API, no gateway login)
let failures = 0;

/** Returns true when the event is handled (sent, or intentionally skipped), false to retry next poll. */
async function emit(key, embed, content) {
  if (DRY) { console.log(`[DRY → ${key}]`, JSON.stringify(embed.toJSON())); return true; }
  const id = channelFor(key);
  if (!id) { warnOnce('nochan:' + key, `No channel configured for "${key}" events; skipping them.`); return true; }
  const allowed = content && PING_ROLE ? { roles: [PING_ROLE] } : { parse: [] };
  try {
    if (rest) {
      await rest.post(Routes.channelMessages(id), {
        body: { content: content || undefined, embeds: [embed.toJSON()], allowed_mentions: allowed },
      });
    } else {
      const ch = await client.channels.fetch(id);
      await ch.send({ content: content || undefined, embeds: [embed], allowedMentions: allowed });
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
      const ping = PING_ROLE ? `<@&${PING_ROLE}>` : undefined;
      if (await emit('applicants', E.newApplicant(r), ping)) {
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
