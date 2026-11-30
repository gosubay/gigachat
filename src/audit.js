// Read-only check (dashboard -> Settings -> "Check for missed comments"). Sends nothing.
// Compares the comments Instagram counts on a post with the ones it actually hands over, tries every
// way of asking for them, and tests whether looking up one person's chat returns that person.
import { Instagram, IgError } from './instagram.js';
import { getSettings, setSetting, log, nowIso } from './db.js';
import { matchesKeyword, ms } from './engine.js';

// Read-only: can the bot see a DM from this person (for example a stranger in Message Requests)?
// Looks only for that one username and returns nothing about any other chat.
export async function auditDm(env, username) {
  const s = await getSettings(env);
  const ig = new Instagram(env, s.access_token, 12, s.ig_user_id);
  const want = username.toLowerCase();
  const out = { at: nowIso(), user: username, found: false, chatsChecked: 0 };
  try {
    let after;
    for (let page = 0; page < 4 && !out.found; page++) {
      const r = await ig.conversationsWithPeople(after);
      for (const c of r.data || []) {
        out.chatsChecked++;
        const p = (c.participants?.data || []).find((x) => (x.username || '').toLowerCase() === want);
        if (!p) continue;
        Object.assign(out, { found: true, position: out.chatsChecked, updated: c.updated_time, personId: !!p.id });
        const m = await ig.conversationMessages(c.id);
        const theirs = (m.messages?.data || []).filter((x) => x.from?.id === p.id || (x.from?.username || '').toLowerCase() === want);
        out.theirMessages = theirs.length;
        out.newest = theirs[0] ? { at: theirs[0].created_time, textReadable: typeof theirs[0].message === 'string' && theirs[0].message.length > 0, text: (theirs[0].message || '').slice(0, 60) } : null;
        try { out.follows = (await ig.userProfile(p.id)).is_user_follow_business ?? null; }
        catch (e) { out.followCheckError = e instanceof IgError ? e.summary() : { message: e.message }; }
        break;
      }
      after = r.paging?.cursors?.after;
      if (!after || !r.paging?.next) break;
    }
  } catch (e) { out.error = e instanceof IgError ? e.summary() : { message: e.message }; }
  await log(env, 'info', 'dm_check', out);
  return out;
}

const FIELDS = 'id,text,timestamp,username,from{id,username},parent_id';

export async function auditComments(env, mediaId) {
  const s = await getSettings(env);
  const ig = new Instagram(env, s.access_token, 40, s.ig_user_id);
  const out = { at: nowIso(), media_id: mediaId, probes: {}, chats: [] };
  const all = new Map();
  const problem = (e) => (e instanceof IgError ? e.summary() : { message: e.message });

  const probe = async (name, path, query, pick = (r) => r, version = null) => {
    const p = { n: 0, pages: [] };
    out.probes[name] = p;
    try {
      let after;
      for (let i = 0; i < 4; i++) {
        const r = pick(await ig.request('GET', version ? `/${version}${path}` : path, { query: { ...query, after }, versioned: !version })) || {};
        const data = r.data || [];
        const times = data.map((c) => ms(c.timestamp));
        p.pages.push({
          n: data.length, next: !!r.paging?.next, newestFirst: times.every((t, k) => !k || t <= times[k - 1]),
          replies: data.reduce((a, c) => a + (c.replies?.data?.length || 0), 0),
        });
        p.n += data.length;
        for (const c of data) {
          if (c.parent_id) continue;
          const old = all.get(c.id) || { by: [] };
          if (!old.by.includes(name)) old.by.push(name);
          all.set(c.id, { ...old, ...c });
        }
        after = r.paging?.cursors?.after;
        if (!after || !data.length || !r.paging?.next) break;
      }
    } catch (e) { p.error = problem(e); }
  };

  const info = await ig.request('GET', `/${mediaId}`, { query: { fields: 'id,comments_count,timestamp' } });
  out.count = info.comments_count;
  await probe('bot', `/${mediaId}/comments`, { fields: FIELDS, limit: 50 });
  await probe('replies', `/${mediaId}/comments`, { fields: 'id,timestamp,replies.limit(50){id}', limit: 50 });
  await probe('idOnly', `/${mediaId}/comments`, { fields: 'id,timestamp', limit: 50 });
  await probe('small', `/${mediaId}/comments`, { fields: FIELDS, limit: 10 });
  await probe('oldestFirst', `/${mediaId}/comments`, { fields: FIELDS, limit: 50, order: 'chronological' });
  await probe('ordered', `/${mediaId}/ordered_comments`, { fields: FIELDS, limit: 50 });
  await probe('expanded', `/${mediaId}`, { fields: `comments.limit(50){${FIELDS}}` }, (r) => r.comments);

  await probe('newerApi', `/${mediaId}/comments`, { fields: FIELDS, limit: 50 }, undefined, 'v27.0');
  await probe('v25', `/${mediaId}/comments`, { fields: FIELDS, limit: 50 }, undefined, 'v25.0');

  // Comments the bot answered that Meta's list leaves out: what does Meta say about each one directly?
  const { results: answered } = await env.DB.prepare('SELECT comment_id, commenter_username FROM leads WHERE media_id = ? ORDER BY id DESC LIMIT 60').bind(mediaId).all();
  out.unlisted = [];
  for (const l of answered.filter((x) => !all.has(x.comment_id)).slice(0, 4).concat(answered.filter((x) => all.has(x.comment_id)).slice(0, 2))) {
    const rec = { user: l.commenter_username, listed: all.has(l.comment_id) };
    try { rec.meta = await ig.request('GET', `/${l.comment_id}`, { query: { fields: 'id,text,timestamp,username,hidden,like_count,parent_id,media{id},replies.limit(5){id}' } }); }
    catch (e) { rec.error = problem(e); }
    out.unlisted.push(rec);
  }

  const { results: leads } = await env.DB.prepare('SELECT comment_id FROM leads WHERE media_id = ?').bind(mediaId).all();
  const { results: camps } = await env.DB.prepare('SELECT name, keywords, media_id FROM campaigns WHERE active = 1').all();
  const known = new Set(leads.map((l) => l.comment_id));
  out.comments = [...all.values()].sort((a, b) => ms(a.timestamp) - ms(b.timestamp)).map((c) => ({
    at: c.timestamp, user: c.from?.username || c.username, text: (c.text || '').slice(0, 60), lead: known.has(c.id), by: c.by,
    keyword: camps.find((k) => (!k.media_id || k.media_id === mediaId) && matchesKeyword(c.text, k.keywords))?.name || null,
  }));

  // Chat lookup: only records whether the right person came back, never who else is in the inbox.
  const { results: people } = await env.DB.prepare(
    'SELECT commenter_id, commenter_username FROM leads WHERE commenter_id IS NOT NULL GROUP BY commenter_id ORDER BY MAX(id) DESC LIMIT 8'
  ).all();
  for (const p of people) {
    try {
      const r = await ig.request('GET', `${await ig.acct()}/conversations`, {
        query: { platform: 'instagram', user_id: p.commenter_id, fields: 'id,updated_time,participants', limit: 10 },
      });
      const list = r.data || [];
      const at = (f) => list.findIndex((c) => (c.participants?.data || []).some(f));
      out.chats.push({
        user: p.commenter_username, returned: list.length, hasParticipants: !!list[0]?.participants,
        positionById: at((x) => x.id === p.commenter_id), positionByName: at((x) => x.username === p.commenter_username),
      });
    } catch (e) { out.chats.push({ user: p.commenter_username, error: problem(e) }); }
  }
  // Meta's count includes replies, so compare it with comments + replies.
  out.replies = (out.probes.replies.pages || []).reduce((n, p) => n + p.replies, 0);
  out.withheld = out.probes.replies.error ? null : Math.max(0, out.count - out.comments.length - out.replies);
  out.unlistedCount = answered.filter((x) => !all.has(x.comment_id)).length;
  out.calls = ig.calls;
  await setSetting(env, 'last_audit', JSON.stringify(out));
  await log(env, 'info', 'comment_check', {
    media_id: mediaId, countWithReplies: out.count, comments: out.comments.length, replies: out.replies, withheld: out.withheld,
    probes: Object.fromEntries(Object.entries(out.probes).map(([k, p]) => [k, p.error || p.n])),
    keywordNotCaught: out.comments.filter((c) => c.keyword && !c.lead).length,
  });
  return out;
}
