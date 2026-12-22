// Posts market feeds to Discord webhooks. Usage: node feeds.js <job>   (jobs are listed at the bottom; DRY=1 prints instead of posting)
// Needs Node 18+ (built-in fetch). No dependencies. Webhook URLs come from env vars WH_<JOB> (e.g. WH_NEWS) or a local webhooks.env file.
const fs = require('fs');
const UA = { 'User-Agent': 'Mozilla/5.0' };
// Local runs: read webhook URLs from webhooks.env in the working folder (GitHub passes them as env vars instead).
if (fs.existsSync('webhooks.env')) for (const l of fs.readFileSync('webhooks.env', 'utf8').split(/\r?\n/)) {
  const m = l.match(/^\s*(WH_[A-Z]+)\s*=\s*(\S+)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}
const HOOK = { news: process.env.WH_NEWS, calendar: process.env.WH_CALENDAR, movers: process.env.WH_MOVERS, polymarket: process.env.WH_POLYMARKET, kalshi: process.env.WH_KALSHI,
  earnings: process.env.WH_EARNINGS, fed: process.env.WH_FED, mispriced: process.env.WH_MISPRICED,
  crypto: process.env.WH_CRYPTO, health: process.env.WH_HEALTH,
  prompt: process.env.WH_ENGAGE, poll: process.env.WH_ENGAGE, wrapup: process.env.WH_ENGAGE, holiday: process.env.WH_ENGAGE };

async function get(url, json) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) }); // a hung request must not hang the scheduled task
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return json ? r.json() : r.text();
}

async function post(job, body) {
  // allowed_mentions: nothing from an external feed can ping anyone. Name and icon come from the webhook itself in Discord.
  const payload = { allowed_mentions: { parse: [] }, ...body };
  if (process.env.DRY) return console.log(JSON.stringify(payload, null, 1));
  if (!HOOK[job]) throw new Error(`missing webhook secret for ${job}`);
  const r = await fetch(HOOK[job], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`webhook ${r.status} ${await r.text()}`);
}

const dec = s => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).trim();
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
const q = async (id, n = 5) => (await get(`https://query1.finance.yahoo.com/v1/finance/screener/predefined/saved?scrIds=${id}&count=25`, true))
  .finance.result[0].quotes.filter(s => (s.marketCap || 0) > 5e9 && (s.regularMarketPrice || 0) > 5).slice(0, n);
const line = s => `**${s.symbol}**${s.shortName ? ` · ${s.shortName}` : ''} · $${s.regularMarketPrice.toFixed(2)} (${s.regularMarketChangePercent > 0 ? '+' : ''}${s.regularMarketChangePercent.toFixed(1)}%)`;
async function movers() {
  if (HOLIDAYS[today]?.closed) return note('skipped (US market holiday)');
  const up = await q('day_gainers'), down = await q('day_losers');
  await post('movers', { embeds: [{ title: '📊 Market movers (large caps)', color: 0x22c55e,
    fields: [{ name: '🟢 Gainers', value: up.map(line).join('\n') || 'n/a' }, { name: '🔴 Losers', value: down.map(line).join('\n') || 'n/a' }],
    footer: { text: 'Market cap over $5B, price over $5 · Data: Yahoo Finance · Not financial advice' } }] });
}

// ---- engagement for the chat channel (one webhook, WH_ENGAGE): daily prompt, twice-weekly poll, Friday wrap-up ----
// Opinions and questions only: no signals, no advice, no promises. Rotation is by day number, so there is no state to keep.
const PROMPTS = [
  "What's one stock or market you're watching today, and why?",
  'What was the best lesson a bad trade taught you?',
  'Bull or bear into the close today? Give one reason.',
  "What's the first thing you check every morning before the open?",
  "What's your go-to rule for sizing a position, and has it ever saved you?",
  'Which prediction market do you think is mispriced right now?',
  "What's one chart pattern you trust, and one you've stopped trusting?",
  'What would you tell yourself on your first day of trading?',
  'Which news event moved your portfolio the most this year?',
  "What's your favourite free tool or site for research?",
  "Do you journal your trades? What's the one field you'd never skip?",
  'What is the most overrated trading indicator, in your opinion?',
  'Share a prediction you made that turned out wrong. What did you miss?',
  'What does your risk limit look like on a bad day?',
  'Swing or day trade: which suits you, and why?',
  'What market do you understand better than most people?',
  'What is one thing you would change about how you handle losses?',
  'Which earnings report are you most curious about this week?',
  'Best book, podcast or video that changed how you trade?',
  "What's the hardest part of staying patient in a trade?",
  'Do you trade the news or fade it? Why?',
  'What is one trade you passed on that you do not regret?',
  'How do you decide when to take profit?',
  'Which macro number matters most to you right now: rates, inflation, jobs?',
  "What's your plan when the market gaps against you at the open?",
  'Pick one: stocks, options or prediction markets. What draws you to it?',
  'What is the most useful question to ask before entering a trade?',
  "What's something you only learned by losing money?",
  'How do you avoid chasing a stock that already ran?',
  'What does a good trading week look like for you, besides profit?',
];
const POLLS = [
  { q: 'Where does the S&P 500 finish this week?', a: ['Higher', 'Lower', 'Basically flat'] },
  { q: 'Which do you trade most?', a: ['Stocks', 'Options', 'Prediction markets', 'Crypto'] },
  { q: 'How long do you usually hold a position?', a: ['Minutes to hours', 'Days to weeks', 'Months or longer'] },
  { q: 'Do you use stop-losses?', a: ['Always', 'Sometimes', 'Never'] },
  { q: 'What is your biggest trading challenge?', a: ['Patience', 'Risk management', 'Finding ideas', 'Emotions'] },
  { q: 'Will the Fed cut rates at its next meeting?', a: ['Yes', 'No', 'Not sure'] },
  { q: 'What time of day do you trade most?', a: ['Open', 'Midday', 'Close', 'Whenever I can'] },
  { q: 'How do you find ideas?', a: ['News', 'Charts', 'Fundamentals', 'Community'] },
  { q: 'Do you keep a trading journal?', a: ['Yes, every trade', 'Now and then', 'No'] },
  { q: 'Paper trading first: worth it?', a: ['Yes, always', 'A little', 'Skip it'] },
  { q: 'How are you feeling about the market right now?', a: ['Bullish', 'Bearish', 'Cautious', 'No view'] },
  { q: 'Which matters more for a new trader?', a: ['Strategy', 'Risk control', 'Mindset'] },
];
// US market holidays (closed:true) plus greeting-only days. Dates are US Eastern. shortcut: hard-coded through 2027, extend each December from the NYSE holiday calendar.
const HOLIDAYS = {
  '2026-12-24': { icon: '🎄', title: 'Happy holidays from Blackline Commission', color: 0x16a34a, text: 'Markets close early today at 1 PM ET. Whatever you celebrate, we hope you get some time away from the screen. Thank you for being here.' },
  '2026-12-25': { closed: 1, icon: '🎄', title: 'Merry Christmas and happy holidays', color: 0xdc2626, text: 'US markets are closed today, so the movers and wrap-up take a break. Enjoy the day with the people who matter. See you next session.' },
  '2026-12-31': { icon: '🥂', title: 'Happy New Year\'s Eve', color: 0xf59e0b, text: 'One more session, then a fresh calendar. Thank you for a great start to this community. Look back on one lesson from this year and share it below. Stay safe tonight.' },
  '2027-01-01': { closed: 1, icon: '🎆', title: 'Happy New Year!', color: 0xf59e0b, text: 'US markets are closed for New Year\'s Day. New year, new journal: write down one rule you want to follow in the year ahead and share it below.' },
  '2027-01-18': { closed: 1, icon: '🕊️', title: 'Martin Luther King Jr. Day', color: 0x3b82f6, text: 'US markets are closed today in observance of Martin Luther King Jr. Day. Wishing everyone a meaningful day. Feeds resume next session.' },
  '2027-02-15': { closed: 1, icon: '🇺🇸', title: 'Happy Presidents Day', color: 0x3b82f6, text: 'US markets are closed for Presidents Day. Use the day to review your week and plan the next one. Feeds resume next session.' },
  '2027-03-26': { closed: 1, icon: '🌷', title: 'Good Friday', color: 0x8b5cf6, text: 'US markets are closed for Good Friday. Wishing everyone observing a peaceful weekend, and a restful one to everyone else. Back next session.' },
  '2027-05-31': { closed: 1, icon: '🎖️', title: 'Memorial Day', color: 0xdc2626, text: 'US markets are closed today for Memorial Day. We remember and thank those who served. Feeds resume next session.' },
  '2027-06-18': { closed: 1, icon: '✊', title: 'Happy Juneteenth', color: 0x16a34a, text: 'US markets are closed today in observance of Juneteenth. Wishing everyone a thoughtful day. Feeds resume next session.' },
  '2027-07-05': { closed: 1, icon: '🎆', title: 'Happy Independence Day', color: 0xdc2626, text: 'US markets are closed today for the Independence Day holiday. Enjoy the long weekend. Feeds resume next session.' },
  '2027-09-06': { closed: 1, icon: '🛠️', title: 'Happy Labor Day', color: 0x3b82f6, text: 'US markets are closed for Labor Day. Take the day off; the charts will still be there tomorrow. Feeds resume next session.' },
  '2027-11-25': { closed: 1, icon: '🦃', title: 'Happy Thanksgiving', color: 0xea580c, text: 'US markets are closed for Thanksgiving. Thank you to everyone who has made this community what it is. Share one thing you learned this year that you are grateful for.' },
  '2027-12-24': { closed: 1, icon: '🎄', title: 'Happy holidays from Blackline Commission', color: 0x16a34a, text: 'US markets are closed today for the Christmas holiday. Enjoy time with the people who matter. See you next session.' },
  '2027-12-31': { icon: '🥂', title: 'Happy New Year\'s Eve', color: 0xf59e0b, text: 'One more session, then a fresh calendar. Thank you for being part of this community. Share one lesson from this year below. Stay safe tonight.' },
};
async function holiday() {
  const h = HOLIDAYS[today];
  if (!h) return note('no holiday today');
  await post('holiday', { embeds: [{ title: `${h.icon} ${h.title}`, description: h.text, color: h.color, footer: { text: 'Blackline Commission · Not financial advice' } }] });
}
const dayNo = Math.floor((Date.now() - 5 * 36e5) / 864e5);
async function prompt() {
  await post('prompt', { embeds: [{ title: '💬 Question of the day', description: PROMPTS[dayNo % PROMPTS.length], color: 0x3b82f6,
    footer: { text: 'Share your take below · Opinions only, not financial advice' } }] });
}
async function poll() {
  const p = POLLS[Math.floor(dayNo / 2) % POLLS.length]; // runs twice a week, so step every two days
  await post('poll', { poll: { question: { text: p.q }, answers: p.a.map(text => ({ poll_media: { text } })), duration: 24, allow_multiselect: false } });
}
async function wrapup() {
  if (HOLIDAYS[today]?.closed) return note('skipped (US market holiday)');
  const up = await q('day_gainers', 3), down = await q('day_losers', 3);
  await post('wrapup', { embeds: [{ title: '🏁 Week wrapped', color: 0xf59e0b,
    description: 'Another week done. Drop your best call, your worst call and one lesson in <#1584326110026534983>. No judgement, everyone learns here.',
    fields: [{ name: '🟢 Friday gainers', value: up.map(line).join('\n') || 'n/a' }, { name: '🔴 Friday losers', value: down.map(line).join('\n') || 'n/a' }],
    footer: { text: 'Data: Yahoo Finance · Not financial advice' } }] });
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

// ---- kalshi: busiest open non-sports markets that are not already decided ----
async function kalshi() {
  // 10 pages x 200 events is the cap, so this is best-effort: very quiet or very new markets can be missed
  const events = [];
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const url = `https://api.elections.kalshi.com/trade-api/v2/events?status=open&with_nested_markets=true&limit=200${cursor ? '&cursor=' + cursor : ''}`;
    let j;
    try { j = await get(url, true); } catch { await new Promise(r => setTimeout(r, 5000)); j = await get(url, true); } // rate limit: wait once, retry
    events.push(...j.events);
    await new Promise(r => setTimeout(r, 800)); // be gentle, the API returns 429 when hammered
    cursor = j.cursor;
    if (!cursor) break;
  }
  const rows = events
    .filter(e => !/sports|entertainment/i.test(e.category || ''))
    .flatMap(e => (e.markets || []).map(m => ({ m, e })))
    .map(x => ({ ...x, vol: parseFloat(x.m.volume_24h_fp || 0), p: parseFloat(x.m.last_price_dollars || 0) }))
    .filter(x => x.vol > 0 && x.p >= 0.05 && x.p <= 0.95) // skip near-certain markets
    .sort((a, b) => b.vol - a.vol)
    .slice(0, 6)
    .map(({ m, e, vol, p }) => `**[${clean(m.title)}](https://kalshi.com/markets/${(e.series_ticker || e.event_ticker).toLowerCase()})**\nYes ${(p * 100).toFixed(0)}% · 24h volume ${Math.round(vol).toLocaleString('en-US')} contracts · ${e.category}`);
  await post('kalshi', { embeds: [{ title: '🏛️ Kalshi: busiest open markets today', description: rows.join('\n\n') || 'Nothing to show.', color: 0x14b8a6,
    footer: { text: 'Odds are market prices, not predictions we endorse · Sports excluded · Not financial advice' } }] });
}

// ---- earnings: big companies reporting over the next 5 weekdays (Nasdaq calendar) ----
async function earnings() {
  const out = [];
  const d = new Date();
  while (out.length < 5) {
    if (![0, 6].includes(d.getUTCDay())) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  const label = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });
  const when = { 'time-pre-market': 'before open', 'time-after-hours': 'after close' };
  const blocks = [];
  for (const day of out) {
    const rows = ((await get(`https://api.nasdaq.com/api/calendar/earnings?date=${day}`, true)).data?.rows || [])
      .map(r => ({ ...r, cap: Number(String(r.marketCap).replace(/[$,]/g, '')) || 0 }))
      .filter(r => r.cap >= 20e9).sort((a, b) => b.cap - a.cap).slice(0, 8);
    if (rows.length) blocks.push(`**${label.format(new Date(day + 'T12:00:00Z'))}**\n` + rows.map(r =>
      `**${r.symbol}** · ${clean(r.name)} · ${when[r.time] || 'time n/a'}${r.epsForecast ? ` · EPS est ${r.epsForecast}` : ''}`).join('\n'));
    await new Promise(r => setTimeout(r, 500));
  }
  await post('earnings', { embeds: [{ title: '🗓️ Earnings this week (market cap over $20B)', description: (blocks.join('\n\n') || 'No large-cap earnings in the next 5 trading days.').slice(0, 4000), color: 0xf97316,
    footer: { text: 'Data: Nasdaq · Dates and estimates can change · Not financial advice' } }] });
}

// ---- fed: new Federal Reserve press releases, deduped through state.json ----
async function fed() {
  // own file, so the news job and this one can never overwrite each other's list
  const state = fs.existsSync('state-fed.json') ? JSON.parse(fs.readFileSync('state-fed.json', 'utf8')) : {};
  const seen = state.fed || [];
  const items = (await get('https://www.federalreserve.gov/feeds/press_all.xml')).split('<item>').slice(1)
    .map(it => ({ link: tag(it, 'link'), title: tag(it, 'title'), t: Date.parse(tag(it, 'pubDate')) || 0 })).filter(i => i.link && i.title);
  const fresh = items.filter(i => !seen.includes(i.link));
  const send = fresh.slice(0, seen.length ? 5 : 2); // first run: just two, so the channel isn't flooded
  if (send.length) await post('fed', { flags: 4, content: send.map(i => `🏦 **[${clean(i.title)}](${i.link})** · Federal Reserve`).join('\n') });
  state.fed = [...fresh.map(i => i.link), ...seen].slice(0, 200);
  if (!process.env.DRY) fs.writeFileSync('state-fed.json', JSON.stringify(state));
}

// ---- mispriced: Polymarket markets whose odds moved most in 24h (non-sports, still undecided, real volume) ----
async function mispriced() {
  const ms = await get('https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=300', true);
  const rows = [];
  for (const m of ms) {
    let p, o;
    try { p = JSON.parse(m.outcomePrices).map(Number); o = JSON.parse(m.outcomes); } catch { continue; }
    const ch = Number(m.oneDayPriceChange);
    if (!(m.volume24hr >= 20000) || !(Math.abs(ch) >= 0.05) || !(p[0] >= 0.05 && p[0] <= 0.95)) continue;
    if (/\bvs\.?\s|\bwin on \d{4}-|\bspread:|\bo\/u\b|exact score/i.test(m.question)) continue;
    rows.push({ ch, text: `**[${clean(m.question)}](https://polymarket.com/market/${m.slug})**\n${o[0]} ${(p[0] * 100).toFixed(0)}% (${ch > 0 ? '▲ +' : '▼ −'}${Math.abs(ch * 100).toFixed(0)} pts in 24h) · 24h volume $${Math.round(m.volume24hr).toLocaleString('en-US')}` });
  }
  rows.sort((a, b) => Math.abs(b.ch) - Math.abs(a.ch));
  await post('mispriced', { embeds: [{ title: '🔥 Prediction markets: biggest 24h moves', description: rows.slice(0, 6).map(r => r.text).join('\n\n') || 'No big moves on busy markets today.', color: 0xef4444,
    footer: { text: 'Big moves can be news, or can be thin liquidity · Polymarket · Not financial advice' } }] });
}

// ---- crypto: BTC/ETH/SOL prices, Fear and Greed index, biggest DeFi protocols by TVL ----
async function crypto() {
  const px = await get('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana&vs_currencies=usd&include_24hr_change=true', true);
  const fng = (await get('https://api.alternative.me/fng/?limit=2', true)).data;
  const defi = (await get('https://api.llama.fi/protocols', true)).filter(p => p.category !== 'CEX' && p.tvl > 0).sort((a, b) => b.tvl - a.tvl).slice(0, 5);
  const pct = n => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(1)}%`;
  const usd = n => '$' + (n >= 1000 ? Math.round(n).toLocaleString('en-US') : n.toFixed(2));
  const coin = (id, sym) => `**${sym}** · ${usd(px[id].usd)} (${pct(px[id].usd_24h_change)} 24h)`;
  const v = Number(fng[0].value);
  await post('crypto', { embeds: [{ title: '🪙 Crypto pulse', color: 0xf7931a,
    fields: [
      { name: 'Prices', value: [coin('bitcoin', 'BTC'), coin('ethereum', 'ETH'), coin('solana', 'SOL')].join('\n') },
      { name: 'Fear & Greed', value: `**${v}** · ${fng[0].value_classification} (yesterday ${fng[1].value}, ${fng[1].value_classification})` },
      { name: 'Biggest DeFi protocols by value locked', value: defi.map(p => `**${p.name}** · ${p.category} · $${(p.tvl / 1e9).toFixed(1)}B${p.change_1d != null ? ` (${pct(p.change_1d)} 24h)` : ''}`).join('\n') },
    ],
    footer: { text: 'Data: CoinGecko, alternative.me, DefiLlama · Not financial advice' } }] });
}

// ---- health: reads feeds.log and reports which feeds are stale or failing (posts to the mod channel) ----
const MAX_HOURS = { news: 3, fed: 3, polymarket: 30, kalshi: 30, mispriced: 30, crypto: 30, movers: 80, calendar: 192, earnings: 192 };
async function health() {
  const events = {};
  for (const l of fs.existsSync('feeds.log') ? fs.readFileSync('feeds.log', 'utf8').split(/\r?\n/) : []) {
    const m = l.match(/^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\] (\w+) (ok|FAILED.*)$/);
    if (!m || !MAX_HOURS[m[2]]) continue;
    const e = (events[m[2]] ??= { ok: 0, bad: 0, msg: '' }), t = Date.parse(m[1]);
    if (m[3] === 'ok') e.ok = Math.max(e.ok, t); else if (t > e.bad) { e.bad = t; e.msg = m[3].replace(/^FAILED\s*/, '').slice(0, 80); }
  }
  const stateFile = 'health.json', now = Date.now();
  const first = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')).first : now; // grace period: don't flag jobs that never ran before monitoring began
  if (!process.env.DRY && !fs.existsSync(stateFile)) fs.writeFileSync(stateFile, JSON.stringify({ first }));
  const ago = t => { const h = (now - t) / 36e5; return h < 1 ? `${Math.round(h * 60)} min ago` : h < 48 ? `${Math.round(h)} h ago` : `${Math.round(h / 24)} days ago`; };
  let bad = 0;
  const lines = Object.entries(MAX_HOURS).map(([job, max]) => {
    const e = events[job] || { ok: 0, bad: 0, msg: '' };
    if (e.bad > e.ok) { bad++; return `🔴 **${job}** · last run failed ${ago(e.bad)}: ${e.msg}`; }
    if (e.ok && now - e.ok > max * 36e5) { bad++; return `🔴 **${job}** · no success since ${ago(e.ok)} (expected every ${max} h or less)`; }
    if (!e.ok) return now - first > max * 36e5 ? (bad++, `🔴 **${job}** · no successful run recorded`) : `⚪ **${job}** · waiting for its first run`;
    return `🟢 **${job}** · ${ago(e.ok)}`;
  });
  await post('health', { embeds: [{ title: bad ? `🩺 Feed health: ${bad} problem${bad > 1 ? 's' : ''}` : '🩺 Feed health: all good', description: lines.join('\n'), color: bad ? 0xef4444 : 0x22c55e,
    footer: { text: 'Based on the log on the PC that runs the feeds. If this stops posting, that PC is off or asleep.' } }] });
}

const jobs = { news, calendar, movers, polymarket, kalshi, earnings, fed, mispriced, crypto, health, prompt, poll, wrapup, holiday };
const job = process.argv[2];
if (!jobs[job]) { console.error('usage: node feeds.js ' + Object.keys(jobs).join('|')); process.exit(2); }
// One status line per run in feeds.log (headless scheduled runs have no console). shortcut: log never rotates, delete it if it grows.
const note = s => { if (!process.env.DRY) try { fs.appendFileSync('feeds.log', `[${new Date().toISOString()}] ${job} ${s.replace(/https?:\/\/\S+/g, '<url>')}\n`); } catch {} };
// Daily feeds have backup cron slots (GitHub drops some schedules): a scheduled run skips if the job already posted today (US Eastern date). Manual runs always post.
const DAILY = ['movers', 'polymarket', 'kalshi', 'mispriced', 'crypto', 'calendar', 'earnings', 'prompt', 'poll', 'wrapup', 'holiday'], today = process.env.TODAY || new Date(Date.now() - 5 * 36e5).toISOString().slice(0, 10); // TODAY=YYYY-MM-DD is for testing only // US Eastern date (fixed UTC-5; all slots fall well inside one such day)
const dailyFile = 'state-daily.json', daily = fs.existsSync(dailyFile) ? JSON.parse(fs.readFileSync(dailyFile, 'utf8')) : {};
if (DAILY.includes(job) && process.env.GITHUB_EVENT_NAME === 'schedule' && daily[job] === today) { note('skipped (already posted today)'); process.exit(0); }
jobs[job]().then(() => { if (DAILY.includes(job) && process.env.GITHUB_ACTIONS && !process.env.DRY) fs.writeFileSync(dailyFile, JSON.stringify({ ...daily, [job]: today })); note('ok'); }).catch(e => { console.error(e.message); note('FAILED ' + e.message); process.exit(1); });
