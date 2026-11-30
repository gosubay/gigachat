// Meta webhook (instant alerts about new comments). Off until the app secret is saved in Settings.
// It saves matching comments under the same rules as the normal check, then sends their DM at once
// (sendInstant). If that isn't possible right now, the normal check sends it.
import { pickCampaign, isMine, ms, sendInstant } from './engine.js';
import { getSettings, setSetting, log } from './db.js';

function same(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmacHex(secret, bytes) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const text = (t, status = 200) => new Response(t, { status, headers: { 'Content-Type': 'text/plain' } });

export async function handleWebhook(request, env, url, ctx) {
  const s = await getSettings(env);
  if (!s.webhook_app_secret) return text('off', 403);

  // Meta checks the address once, when it is entered in the app.
  if (request.method === 'GET') {
    const q = url.searchParams;
    const ok = q.get('hub.mode') === 'subscribe' && s.webhook_verify_token && same(q.get('hub.verify_token') || '', s.webhook_verify_token);
    await log(env, ok ? 'info' : 'warn', ok ? 'webhook_verified' : 'webhook_verify_failed');
    return ok ? text(q.get('hub.challenge') || '') : text('wrong token', 403);
  }
  if (request.method !== 'POST') return text('no', 405);

  const raw = await request.arrayBuffer();
  const sig = request.headers.get('X-Hub-Signature-256') || '';
  if (!same(sig, 'sha256=' + await hmacHex(s.webhook_app_secret, raw))) return text('bad signature', 403);

  let data;
  try { data = JSON.parse(new TextDecoder().decode(raw)); } catch { return text('ok'); }
  await setSetting(env, 'webhook_last', Date.now());
  const fresh = await saveComments(env, s, Array.isArray(data?.entry) ? data.entry : []);
  if (fresh.length) ctx.waitUntil(sendInstant(env, fresh)); // after answering Meta, so it never waits for the DM
  return text('ok');
}

async function saveComments(env, s, entries) {
  const found = [];
  const other = entries.filter((en) => en && String(en.id) !== String(s.ig_user_id)).map((en) => String(en.id)).slice(0, 5);
  if (other.length) await log(env, 'info', 'webhook_ignored', { accounts: other }); // e.g. Meta's Test button
  for (const en of entries) {
    if (!en || String(en.id) !== String(s.ig_user_id)) continue; // another account
    for (const ch of Array.isArray(en.changes) ? en.changes : []) {
      const v = ch?.value;
      if (ch?.field !== 'comments' || !v?.id || !v.media?.id) continue;
      // Meta sends no comment time; the alert's own time is close enough.
      found.push({ id: String(v.id), text: v.text, from: v.from, parent_id: v.parent_id, media: String(v.media.id), timestamp: new Date(Number(en.time) * 1000 || Date.now()).toISOString() });
    }
  }
  if (!found.length) return [];
  const { results: campaigns } = await env.DB.prepare('SELECT * FROM campaigns WHERE active = 1').all();
  const anyPost = campaigns.filter((c) => !c.media_id);
  const byMedia = new Map();
  for (const c of campaigns) if (c.media_id) byMedia.set(c.media_id, [...(byMedia.get(c.media_id) || []), c]);
  const me = { user_id: s.ig_user_id, id: s.ig_app_scoped_id, username: s.ig_username };
  const writes = [];
  const seen = [];
  for (const c of found) {
    const camp = c.parent_id || isMine(c.from, me) ? null : pickCampaign(c, c.media, byMedia, anyPost);
    seen.push({ comment_id: c.id, user: c.from?.username, campaign: camp?.name || null });
    if (!camp) continue;
    writes.push(env.DB.prepare(
      `INSERT OR IGNORE INTO leads (campaign_id, comment_id, media_id, commenter_id, commenter_username, comment_text, commented_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'new')`
    ).bind(camp.id, c.id, c.media, c.from?.id || null, c.from?.username || null, (c.text || '').slice(0, 500), new Date(ms(c.timestamp)).toISOString()));
  }
  const saved = writes.length ? await env.DB.batch(writes) : [];
  // Kept so webhook alerts can be compared with what the normal check sees.
  await log(env, 'info', 'webhook_comments', seen.slice(0, 40));
  return saved.filter((r) => r.meta.changes).map((r) => r.meta.last_row_id); // only comments nobody had saved yet
}
