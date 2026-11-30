// Public pages Meta asks for (/privacy, /data-deletion) and the tool that carries out a deletion request.
// Off until the owner enters a contact email in Settings; a name is optional (Meta's terms don't ask for one). Keep the text true to what the bot does.
import { esc } from './dashboard.js';
import { log, setSetting } from './db.js';

export const legalOn = (s) => !!s.legal_email;

const page = (title, body) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><meta name="googlebot" content="noindex"><meta name="bingbot" content="noindex">
<style>body{max-width:720px;margin:0 auto;padding:32px 20px;font:16px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1b1f24;background:#fff}h1{font-size:28px}h2{font-size:19px;margin-top:28px}</style></head><body>${body}</body></html>`,
{ headers: { 'Content-Type': 'text/html; charset=utf-8' } });

const acctOf = (s) => (s.ig_username ? `@${esc(s.ig_username)}` : 'the connected Instagram account');
const operator = (s) => esc(s.legal_name) || `the owner of ${acctOf(s)}`;
const contact = (s) => `<a href="mailto:${esc(s.legal_email)}">${esc(s.legal_email)}</a>`;

export function privacyPage(s) {
  const acct = acctOf(s);
  return page('GigaChat privacy policy', `<h1>GigaChat privacy policy</h1>
<p>GigaChat is a tool operated by ${operator(s)} ("we"). It replies to comments on ${acct} and sends the link a commenter asked for by direct message.</p>
<h2>What we collect</h2>
<ul><li>Your Instagram username and the ID Instagram gives us for you.</li>
<li>Comments that contain one of our keywords: the text, the time, and the post. For other comments we may be alerted to, a technical log entry with your username and the comment's number.</li>
<li>Whether you follow ${acct}, checked when you reply to our message and the link is for followers. We keep the number of times you were asked to follow.</li>
<li>When we replied, messaged you and sent the link, and whether you answered.</li></ul>
<p>To find your answer, GigaChat reads recent messages in the account's inbox. It does not store what your messages say, except when the owner runs a manual check on one username: then up to 60 characters of that person's latest message are kept in the technical log.</p>
<h2>Why we use it</h2>
<p>Only to answer your comment, send you the link, avoid messaging you twice, count results, and find faults. We do not sell it or use it for advertising.</p>
<h2>Who else handles it</h2>
<ul><li>Meta (Instagram), which delivers comments and messages.</li>
<li>Cloudflare, which hosts GigaChat and its database.</li>
<li>If the account owner switches it on, an AI assistant that helps find comments we missed. It can see the list of people answered: usernames, comments and delivery status.</li></ul>
<p>These companies may process data outside your country.</p>
<h2>How long we keep it</h2>
<p>Until you ask us to delete it or the campaign is deleted. The technical log keeps the newest 5,000 events.</p>
<h2>Your choices</h2>
<p>You can ask what we hold about you, ask us to correct it, or ask us to delete it. See <a href="/data-deletion">how to delete your data</a> or write to ${contact(s)}.</p>
<h2>Contact</h2><p>${contact(s)}</p>`);
}

export function deletionPage(s) {
  return page('Delete your GigaChat data', `<h1>Delete your GigaChat data</h1>
<ol><li>Email ${contact(s)} with the subject "Delete my GigaChat data".</li>
<li>Include your Instagram username. We may ask you to confirm it is yours by messaging us from that account.</li>
<li>We delete your username, Instagram ID, comment text and log entries within 30 days and confirm by email.</li></ol>
<p>We keep only the number of the comment and the times we answered it, with no name attached, so that GigaChat does not message you about it again. Comments and messages on Instagram itself stay there until you delete them on Instagram.</p>
<p><a href="/privacy">Privacy policy</a></p>`);
}

// Removes everything that identifies one person. The rows stay without a name: each comment must never
// get a second DM, and that is guarded by its comment number.
export async function deletePerson(env, username) {
  const u = username.toLowerCase();
  const { results } = await env.DB.prepare('SELECT DISTINCT commenter_id AS id FROM leads WHERE LOWER(commenter_username) = ? AND commenter_id IS NOT NULL LIMIT 10').bind(u).all();
  const ids = results.map((r) => String(r.id));
  const who = `LOWER(commenter_username) = ?${ids.length ? ` OR commenter_id IN (${ids.map(() => '?').join(',')})` : ''}`;
  // Log entries hold usernames and ids as JSON strings, so a quoted match can't hit a longer name.
  const needles = [u, ...ids].map((x) => `"${x.toLowerCase()}"`);
  const res = await env.DB.batch([
    env.DB.prepare(`DELETE FROM logs WHERE ${needles.map(() => 'INSTR(LOWER(detail), ?) > 0').join(' OR ')}`).bind(...needles),
    env.DB.prepare(`UPDATE leads SET commenter_username = NULL, commenter_id = NULL, comment_text = NULL, conv_id = NULL, conv_seen_at = NULL, last_error = NULL,
      status = CASE WHEN status IN ('new', 'sending', 'waiting_tap', 'dm_failed') THEN 'expired' ELSE status END,
      public_reply = CASE WHEN public_reply = 'failed' THEN 'off' ELSE public_reply END WHERE ${who}`).bind(u, ...ids),
  ]);
  await setSetting(env, 'last_audit', ''); // the last comment check lists usernames
  await log(env, 'info', 'person_deleted', { rows: res[1].meta.changes, logEntries: res[0].meta.changes }); // deliberately without the name
  return { rows: res[1].meta.changes, logs: res[0].meta.changes };
}
