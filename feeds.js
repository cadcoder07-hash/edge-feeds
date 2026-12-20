// Posts market feeds to Discord webhooks. Usage: node feeds.js news|calendar|movers|polymarket   (DRY=1 prints instead of posting)
// Needs Node 18+ (built-in fetch). No dependencies. Webhook URLs come from env vars WH_NEWS, WH_CALENDAR, WH_MOVERS, WH_POLYMARKET.
const fs = require('fs');
const UA = { 'User-Agent': 'Mozilla/5.0' };
const HOOK = { news: process.env.WH_NEWS, calendar: process.env.WH_CALENDAR, movers: process.env.WH_MOVERS, polymarket: process.env.WH_POLYMARKET };

async function get(url, json) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return json ? r.json() : r.text();
}

async function post(job, body) {
  // allowed_mentions: nothing from an external feed can ping anyone. Name and icon come from the webhook itself in Discord.
  const payload = { allowed_mentions: { parse: [] }, ...body };
  if (process.env.DRY) return console.log(JSON.stringify(payload, null, 1));
  if (!HOOK[job]) throw new Error(`missing webhook secret for ${job}`);
  const r = await fetch(HOOK[job], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  if (!r.ok) throw new Error(`webhook ${r.status} ${await r.text()}`);
}

const dec = s => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
const tag = (x, t) => { const m = x.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)); return m ? dec(m[1]) : ''; };
const clean = s => s.replace(/[\[\]]/g, '');

// ---- breaking-news: headlines from RSS, deduped through state.json (committed by the workflow) ----
const FEEDS = [
  ['CNBC', 'https://www.cnbc.com/id/100003114/device/rss/rss.html'],
  ['MarketWatch', 'https://feeds.content.dowjones.io/public/rss/mw_topstories'],
];
async function news() {
  const state = fs.existsSync('state.json') ? JSON.parse(fs.readFileSync('state.json', 'utf8')) : { seen: [] };
  const first = !state.seen.length; // first run: only post a few so the channel isn't flooded
  const items = [];
  for (const [src, url] of FEEDS) {
    try {
      for (const it of (await get(url)).split('<item>').slice(1)) {
        const link = tag(it, 'link').split('?')[0], title = tag(it, 'title'), t = Date.parse(tag(it, 'pubDate'));
        if (link && title) items.push({ src, link, title, t: isNaN(t) ? 0 : t });
      }
    } catch (e) { console.log('feed failed', src, e.message); }
  }
  items.sort((a, b) => b.t - a.t);
  const fresh = items.filter(i => !state.seen.includes(i.link));
  const send = fresh.slice(0, first ? 3 : 6);
  if (send.length) await post('news', { flags: 4, content: send.map(i => `📰 **[${clean(i.title)}](${i.link})** · ${i.src}`).join('\n') });
  state.seen = [...fresh.map(i => i.link), ...state.seen].slice(0, 400);
  if (!process.env.DRY) fs.writeFileSync('state.json', JSON.stringify(state));
}

// ---- economic-calendar: this week's high/medium impact US events ----
async function calendar() {
  const ev = (await get('https://nfs.faireconomy.media/ff_calendar_thisweek.json', true))
    .filter(e => e.country === 'USD' && ['High', 'Medium'].includes(e.impact));
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'America/New_York' });
  const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
  const days = {};
  for (const e of ev) {
    const d = new Date(e.date);
    (days[day.format(d)] ??= []).push(`${e.impact === 'High' ? '🔴' : '🟠'} ${time.format(d)} · **${e.title}**${e.forecast ? ` · fcst ${e.forecast}` : ''}${e.previous ? ` · prev ${e.previous}` : ''}`);
  }
  const desc = Object.entries(days).map(([d, l]) => `**${d}**\n${l.join('\n')}`).join('\n\n') || 'No major US events listed this week.';
  await post('calendar', { embeds: [{ title: '📅 This week: US economic events', description: desc.slice(0, 4000), color: 0xf59e0b,
    footer: { text: '🔴 high impact · 🟠 medium · Times in US Eastern · Data: Faireconomy (ForexFactory)' } }] });
}

// ---- market-movers: large-cap gainers and losers ----
async function movers() {
  const q = async id => (await get(`https://query1.finance.yahoo.com/v1/finance/screener/predefined/saved?scrIds=${id}&count=25`, true))
    .finance.result[0].quotes.filter(s => (s.marketCap || 0) > 5e9 && (s.regularMarketPrice || 0) > 5).slice(0, 5);
  const line = s => `**${s.symbol}**${s.shortName ? ` · ${s.shortName}` : ''} · $${s.regularMarketPrice.toFixed(2)} (${s.regularMarketChangePercent > 0 ? '+' : ''}${s.regularMarketChangePercent.toFixed(1)}%)`;
  const up = await q('day_gainers'), down = await q('day_losers');
  await post('movers', { embeds: [{ title: '📊 Market movers (large caps)', color: 0x22c55e,
    fields: [{ name: '🟢 Gainers', value: up.map(line).join('\n') || 'n/a' }, { name: '🔴 Losers', value: down.map(line).join('\n') || 'n/a' }],
    footer: { text: 'Market cap over $5B, price over $5 · Data: Yahoo Finance · Not financial advice' } }] });
}

// ---- polymarket: busiest live markets that are not already decided ----
async function polymarket() {
  const ms = await get('https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=60', true);
  const rows = [];
  for (const m of ms) {
    let p, o;
    try { p = JSON.parse(m.outcomePrices).map(Number); o = JSON.parse(m.outcomes); } catch { continue; }
    if (!(p[0] >= 0.05 && p[0] <= 0.95)) continue; // skip near-certain markets
    if (/\bvs\.?\s|\bwin on \d{4}-|\bspread:|\bo\/u\b/i.test(m.question)) continue; // game lines: that's what #sports-markets is for
    rows.push(`**[${clean(m.question)}](https://polymarket.com/market/${m.slug})**\n${o[0]} ${(p[0] * 100).toFixed(0)}% · ${o[1]} ${(p[1] * 100).toFixed(0)}% · 24h volume $${Math.round(m.volume24hr).toLocaleString('en-US')}`);
    if (rows.length === 6) break;
  }
  await post('polymarket', { embeds: [{ title: '🎲 Polymarket: busiest open markets today', description: rows.join('\n\n') || 'Nothing to show.', color: 0x8b5cf6,
    footer: { text: 'Odds are market prices, not predictions we endorse · Not financial advice' } }] });
}

const jobs = { news, calendar, movers, polymarket };
const job = process.argv[2];
if (!jobs[job]) { console.error('usage: node feeds.js news|calendar|movers|polymarket'); process.exit(2); }
jobs[job]().catch(e => { console.error(e.message); process.exit(1); });
