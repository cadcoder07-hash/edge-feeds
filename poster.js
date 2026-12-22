// Posts the next item from posts.json to X and Bluesky, once per day per platform.
// Env: X_API_KEY X_API_SECRET X_ACCESS_TOKEN X_ACCESS_SECRET, BSKY_HANDLE BSKY_APP_PASSWORD.
// A platform with missing secrets is skipped (its place in the queue is kept).
// DRY=1 prints what would be posted and changes nothing. TODAY=YYYY-MM-DD overrides the date (tests).
const fs = require('fs');
const crypto = require('crypto');

const E = process.env;
const DRY = !!E.DRY;
const today = E.TODAY || new Date(Date.now() - 5 * 36e5).toISOString().slice(0, 10); // US Eastern, fixed UTC-5
const data = JSON.parse(fs.readFileSync('posts.json', 'utf8'));
const stateFile = 'state-posts.json';
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
state.x ??= 0; state.bsky ??= 0;

const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

async function postX(text) {
  const url = 'https://api.x.com/2/tweets';
  const o = {
    oauth_consumer_key: E.X_API_KEY, oauth_nonce: crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1', oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: E.X_ACCESS_TOKEN, oauth_version: '1.0',
  };
  const base = 'POST&' + enc(url) + '&' + enc(Object.keys(o).sort().map(k => enc(k) + '=' + enc(o[k])).join('&'));
  o.oauth_signature = crypto.createHmac('sha1', enc(E.X_API_SECRET) + '&' + enc(E.X_ACCESS_SECRET)).update(base).digest('base64');
  const auth = 'OAuth ' + Object.keys(o).sort().map(k => enc(k) + '="' + enc(o[k]) + '"').join(', ');
  const r = await fetch(url, { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  const b = await r.text();
  if (!r.ok) throw new Error(`X ${r.status}: ${b.slice(0, 300)}`);
  return JSON.parse(b).data?.id;
}

async function postBsky(text) {
  const host = 'https://bsky.social/xrpc/';
  const s = await fetch(host + 'com.atproto.server.createSession', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: E.BSKY_HANDLE, password: E.BSKY_APP_PASSWORD }),
  });
  if (!s.ok) throw new Error(`Bluesky login ${s.status}: ${(await s.text()).slice(0, 200)}`);
  const { accessJwt, did } = await s.json();
  const facets = [];
  for (const m of text.matchAll(/https?:\/\/[^\s]+/g)) {
    const start = Buffer.byteLength(text.slice(0, m.index));
    facets.push({ index: { byteStart: start, byteEnd: start + Buffer.byteLength(m[0]) },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: m[0] }] });
  }
  const r = await fetch(host + 'com.atproto.repo.createRecord', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessJwt },
    body: JSON.stringify({ repo: did, collection: 'app.bsky.feed.post',
      record: { $type: 'app.bsky.feed.post', text, createdAt: new Date().toISOString(), langs: ['en'], ...(facets.length && { facets }) } }),
  });
  const b = await r.text();
  if (!r.ok) throw new Error(`Bluesky ${r.status}: ${b.slice(0, 300)}`);
  return JSON.parse(b).uri;
}

const platforms = [
  { name: 'x', key: 'x', date: 'xDate', need: ['X_API_KEY', 'X_API_SECRET', 'X_ACCESS_TOKEN', 'X_ACCESS_SECRET'], send: postX },
  { name: 'bluesky', key: 'bsky', date: 'bskyDate', need: ['BSKY_HANDLE', 'BSKY_APP_PASSWORD'], send: postBsky },
];

(async () => {
  if (today < data.start) return console.log(`poster: starts ${data.start}, today is ${today}`);
  let failed = false;
  for (const p of platforms) {
    if (state[p.date] === today) { console.log(`${p.name}: already posted today`); continue; }
    const text = data.posts[state[p.key]];
    if (!text) { console.log(`${p.name}: queue is empty, add posts to posts.json`); continue; }
    if (DRY) { console.log(`${p.name} (post ${state[p.key] + 1}/${data.posts.length}):\n${text}\n`); continue; }
    if (p.need.some(k => !E[k])) { console.log(`${p.name}: secrets not set, skipped`); continue; }
    try {
      const id = await p.send(text);
      state[p.key]++; state[p.date] = today;
      console.log(`${p.name}: posted ${id}`);
    } catch (e) { failed = true; console.log(`${p.name}: FAILED ${e.message}`); }
  }
  if (!DRY) fs.writeFileSync(stateFile, JSON.stringify(state));
  if (failed) process.exitCode = 1;
})();
