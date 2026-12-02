// End-to-end test: real Worker code (wrangler dev, local database) talking to
// the fake Instagram. Run with: npm test
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import { createHmac } from 'node:crypto';
import { start as startMock } from './mock-instagram.mjs';
import { replyPollDue, heaviestUsage } from '../src/engine.js';

const BOT = 'http://127.0.0.1:8787';
const MOCK = 'http://127.0.0.1:8788';
const STATE_DIR = '.wrangler/e2e-state';
const PASSWORD = 'local-test-password';
const BURST = process.argv.includes('--burst'); // small call budget: proves leftover work carries over
const FB = process.argv.includes('--fb'); // Unified Login: EAA token, graph.facebook.com
const TOKEN = FB ? 'EAA_TEST' : 'TEST_TOKEN';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`  ✔ ${name}`); }
  else { failed++; console.log(`  ✘ ${name}`, extra !== undefined ? JSON.stringify(extra, null, 1).slice(0, 800) : ''); }
}

const mock = async (path, body) => (await fetch(MOCK + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
let cookie = '';
async function bot(path, form) {
  const res = await fetch(BOT + path, {
    method: form ? 'POST' : 'GET', redirect: 'manual',
    headers: { Cookie: cookie, ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  const sc = res.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  return { status: res.status, location: res.headers.get('location'), text: await res.text() };
}
const runCheck = () => bot('/run-now', {});
const sentTo = async (user) => (await mock('/_mock/state')).sent.filter((s) => s.to === user);

async function burst() {
  console.log('Burst: 12 comments, only 8 Instagram calls and 28 database queries allowed per run');
  await bot('/login', { password: PASSWORD });
  await bot('/settings/token', { token: TOKEN });
  await bot('/campaigns', { name: 'B', keywords: 'ai', comment_replies: 'Sent!', dm_text: 'Hi', button_text: 'Link', require_follow: '1', not_following_text: 'Follow', link_text: '{link}', link_url: 'https://example.com/b', active: '1' });
  await sleep(1100);
  const users = Array.from({ length: 12 }, (_, i) => `user${i}`);
  for (const u of users) await mock('/_mock/comment', { media: 'M1', user: u, text: 'AI' });
  let runs = 0;
  for (; runs < 15; runs++) {
    await runCheck();
    const st = await mock('/_mock/state');
    if (new Set(st.sent.map((x) => x.to)).size === 12 && st.replies.length === 12) break;
  }
  const st = await mock('/_mock/state');
  check(`all 12 got exactly one DM (took ${runs + 1} runs)`, st.sent.length === 12 && new Set(st.sent.map((x) => x.to)).size === 12, st.sent.length);
  check('all 12 got a public reply', st.replies.length === 12, st.replies.length);
  const r = await bot('/log');
  check('log notes the budget was used up', r.text.includes('budget_used'));
}

async function main() {
  // Fresh local database every run.
  fs.rmSync(STATE_DIR, { recursive: true, force: true });
  execSync(`npx wrangler d1 migrations apply gigachat_db --local --persist-to ${STATE_DIR}`, { stdio: 'pipe' });

  const mockServer = await startMock(8788);
  const dev = spawn('npx', ['wrangler', 'dev', '--port', '8787', '--ip', '127.0.0.1', '--persist-to', STATE_DIR, '--test-scheduled', '--var', `IG_API_BASE:${MOCK}`, '--var', `FB_API_BASE:${MOCK}/fb`, '--var', `ADMIN_PASSWORD:${PASSWORD}`, '--var', 'PASS_SECONDS:0,2', '--var', 'RATE_REST_SECONDS:3', ...(BURST ? ['--var', 'CALL_BUDGET:8', '--var', 'DB_QUERY_BUDGET:28'] : [])], { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let devLog = '';
  dev.stdout.on('data', (d) => (devLog += d));
  dev.stderr.on('data', (d) => (devLog += d));
  const stop = () => { try { execSync(`taskkill /pid ${dev.pid} /T /F`, { stdio: 'ignore' }); } catch {} mockServer.close(); };

  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(BOT + '/health')).ok) break; } catch {} await sleep(500); }

    if (BURST) { await burst(); return; }
    if (FB) console.log('(Unified Login mode: EAA token, graph.facebook.com)');
    console.log('How often the inbox is read');
    const T = Date.now(), at = (min) => [{ dm_sent_at: new Date(T - min * 60000).toISOString() }];
    const due = (w, o) => replyPollDue(w, { now: T, ...o });
    check('fresh DM: every check', due(at(5), { first: false, minute: 1 }) === true);
    check('DM hours ago: once a minute, not on later checks', due(at(120), { first: true, minute: 1 }) && !due(at(120), { first: false, minute: 1 }));
    check('DM days ago: every 5 minutes', due(at(3000), { minute: 5 }) && !due(at(3000), { minute: 4 }));
    check('limit nearly used: once a minute when fresh', due(at(5), { minute: 4, heaviest: 90 }) && !due(at(5), { first: false, minute: 4, heaviest: 90 }));
    check('"Run check now" always reads it; nobody waiting never does', due(at(3000), { manual: true, first: false, minute: 4 }) && !due([], { manual: true }));
    check("Meta's usage header is understood", heaviestUsage(JSON.stringify({ usage: { 'x-app-usage': '{"call_count":19,"total_cputime":0,"total_time":122}' } })) === 122 && heaviestUsage('{}') === 0 && heaviestUsage(null) === 0);

    console.log('Login');
    check('dashboard asks for login', (await bot('/')).location === '/login');
    check('wrong password refused', (await bot('/login', { password: 'nope' })).status === 401);
    check('right password accepted', (await bot('/login', { password: PASSWORD })).location === '/');

    console.log('Connect Instagram');
    let r = await bot('/settings/token', { token: 'BAD' });
    check('bad token is not saved', r.status === 400 && r.text.includes('NOT saved'));
    const callsBeforeConnect = (await mock('/_mock/state')).calls.length; // the 'BAD' token call above goes to graph.instagram.com, correctly
    r = await bot('/settings/token', { token: TOKEN });
    check('good token connects as @testcreator', r.text.includes('Connected as @testcreator'), r.text.slice(0, 300));
    check('connection test shows ticks', (r.text.match(/✔/g) || []).length >= 3);

    // A comment from before the campaign existed must be ignored.
    await mock('/_mock/comment', { media: 'M1', user: 'early_bird', text: 'AI pls', at: Date.now() - 120000 });

    console.log('Create campaigns');
    r = await bot('/campaigns/new');
    check('post picker lists Instagram posts', r.text.includes('Video Analyzer') && r.text.includes('Poker book'));
    r = await bot('/campaigns', {
      name: 'Analyzer', keywords: 'AI, analyzer', media_id: '', comment_replies: 'Sent! Check your DMs', dm_text: 'Hey {name}! Tap below',
      button_text: 'Send me the link', require_follow: '1', not_following_text: 'Follow me first, then tap again', link_text: 'Here: {link}', link_url: 'https://example.com/analyzer', active: '1',
    });
    check('campaign 1 saved', r.location?.startsWith('/campaigns/1'), r);
    r = await bot('/campaigns', {
      name: 'Poker', keywords: 'poker', media_id: 'M2', comment_replies: '', dm_text: 'unused', button_text: 'x',
      not_following_text: 'x', link_text: 'Book', link_url: 'https://example.com/poker', active: '1',
    });
    check('campaign 2 (one post, no follow gate) saved', r.location?.startsWith('/campaigns/2'), r);
    await sleep(1100);

    console.log('Comments arrive');
    await mock('/_mock/comment', { media: 'M1', user: 'alice', text: 'AI please!' });
    await mock('/_mock/comment', { media: 'M1', user: 'bob', text: 'nice video, said again' });
    await mock('/_mock/comment', { media: 'M1', user: 'carol', text: 'i want the ai' });
    await mock('/_mock/comment', { media: 'M1', user: 'testcreator', text: 'AI (my own comment)' });
    await mock('/_mock/comment', { media: 'M1', user: 'mike', text: 'MAIL me' }); // "ai" inside a word: no match
    await mock('/_mock/comment', { media: 'M2', user: 'dave', text: 'POKER' });
    await mock('/_mock/comment', { media: 'M1', user: 'frank', text: 'poker' }); // poker campaign is only for M2

    // First run via the real cron path.
    // (Tests use 2 checks per cron run, at 0s and 2s; live uses 0s, 20s, 40s.)
    const sch = await fetch(BOT + '/__scheduled?cron=*+*+*+*+*');
    check('cron trigger runs', sch.ok);
    const until = async (cond, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(150); } return false; };
    await until(async () => (await mock('/_mock/state')).sent.length >= 3);
    let st = await mock('/_mock/state');
    const dmd = [...new Set(st.sent.map((s) => s.to))].sort();
    check('DMs went to alice, carol, dave only', JSON.stringify(dmd) === JSON.stringify(['alice', 'carol', 'dave']), dmd);
    check('alice DM has the button + her name', st.sent.find((s) => s.to === 'alice')?.quick_replies?.[0]?.title === 'Send me the link' && st.sent.find((s) => s.to === 'alice').text.includes('@alice'));
    check('dave (no follow gate) gets the link straight away', st.sent.find((s) => s.to === 'dave')?.text.includes('https://example.com/poker'));
    check('public replies under alice + carol only (dave campaign has none)', st.replies.length === 2, st.replies);

    console.log('Second check in the same minute');
    await mock('/_mock/comment', { media: 'M2', user: 'ivy', text: 'poker pls' });
    const caught = await until(async () => (await sentTo('ivy')).length === 1);
    check('a comment made after the first check is answered by the second one, same cron run', caught);
    const lastRun = async () => JSON.parse(JSON.parse((await bot('/debug.json')).text).settings.last_run || '{}');
    await until(async () => (await lastRun()).passes === 2);
    const lr = await lastRun();
    check('cron run did 2 checks and stayed within the 50 database queries', lr.passes === 2 && lr.dbQueries > 0 && lr.dbQueries <= 50, lr);
    check('first DMs and reply check ran side by side', lr.steps?.check1?.comments >= 0 && lr.steps?.check1?.replies >= 0, lr.steps);

    console.log('No duplicates');
    await runCheck();
    st = await mock('/_mock/state');
    check('second run sends nothing new', st.sent.length === 4, st.sent.length);

    console.log('Follow gate');
    await mock('/_mock/message', { user: 'alice', text: 'Send me the link' });
    await runCheck();
    let a = await sentTo('alice');
    check('alice not following -> told to follow, with button again', a.length === 2 && a[1].text.includes('Follow me first') && a[1].quick_replies, a);
    await mock('/_mock/follow', { user: 'alice' });
    await sleep(1100);
    await mock('/_mock/message', { user: 'alice', text: 'Send me the link' });
    await runCheck();
    a = await sentTo('alice');
    check('alice follows -> gets the link', a.length === 3 && a[2].text.includes('https://example.com/analyzer'), a);

    await mock('/_mock/follow', { user: 'carol' });
    await mock('/_mock/message', { user: 'carol', text: 'hi!' });
    await runCheck();
    const c = await sentTo('carol');
    check('carol (already follows, typed instead of tapping) gets the link', c.length === 2 && c[1].text.includes('analyzer'), c);

    await runCheck();
    check('no repeat link on next run', (await mock('/_mock/state')).sent.length === 7);

    console.log('Wrong-chat protection');
    // pat is DMed first, then quinn: quinn's chat is now the newest one in the inbox.
    await mock('/_mock/comment', { media: 'M1', user: 'pat', text: 'ai' });
    await mock('/_mock/comment', { media: 'M1', user: 'quinn', text: 'ai' });
    await runCheck();
    await sleep(1100);
    await mock('/_mock/follow', { user: 'pat' });
    await mock('/_mock/follow', { user: 'quinn' });
    await mock('/_mock/message', { user: 'quinn', text: 'Send me the link' });
    await runCheck();
    check("quinn's tap sends the link to quinn only", (await sentTo('quinn')).length === 2 && (await sentTo('pat')).length === 1, [await sentTo('pat'), await sentTo('quinn')]);
    await mock('/_mock/message', { user: 'pat', text: 'Send me the link' });
    await runCheck();
    check("pat's own tap is seen and gets the link", (await sentTo('pat')).length === 2, await sentTo('pat'));

    console.log('A reply that can no longer be answered');
    await mock('/_mock/comment', { media: 'M1', user: 'rita', text: 'ai' });
    await mock('/_mock/comment', { media: 'M1', user: 'sam', text: 'ai' });
    await runCheck();
    await sleep(1100);
    for (const u of ['rita', 'sam']) { await mock('/_mock/follow', { user: u }); await mock('/_mock/message', { user: u, text: 'link' }); }
    await mock('/_mock/age-message', { user: 'rita' }); // rita's reply window has closed
    await runCheck();
    check('one refused message does not stop the others', (await sentTo('sam')).length === 2, await sentTo('sam'));
    await runCheck();
    const fails = JSON.parse((await bot('/debug.json')).text).logs.filter((l) => l.event === 'reply_failed').length;
    check('the refused message is logged once, not retried forever', fails === 1, fails);

    console.log('DM check (read-only)');
    const sentBefore = (await mock('/_mock/state')).sent.length;
    await mock('/_mock/message', { user: 'newbie', text: 'INBETWEEN' });
    r = await bot('/settings/check-dm', { username: '@newbie' });
    check('a DM from a stranger is found and readable', r.text.includes('can see and read their DM') && r.text.includes('INBETWEEN'), r.text.slice(-600));
    r = await bot('/settings/check-dm', { username: 'nobody_here' });
    check('a person without a chat is reported as not found', r.text.includes('No chat with this person') && !r.text.includes('newbie'), r.text.slice(-400));
    check('the DM check sends nothing', (await mock('/_mock/state')).sent.length === sentBefore);

    console.log('Meta server errors');
    const cron = async () => { const before = (await lastRun()).at; await fetch(BOT + '/__scheduled?cron=*+*+*+*+*'); await until(async () => (await lastRun()).at !== before, 12000); return lastRun(); };
    await mock('/_mock/flags', { fail_conversations: 1 });
    let cr = await cron();
    check('a failing inbox call does not end the run', cr.passes === 2 && !cr.stoppedBy, cr);
    await mock('/_mock/flags', { fail_media: 1 });
    cr = await cron();
    check('a failing post-list call does not end the run', cr.passes === 2 && !cr.stoppedBy, cr);
    for (const u of ['vera', 'walt']) await mock('/_mock/comment', { media: 'M1', user: u, text: 'ai' });
    await runCheck();
    await sleep(1100);
    for (const u of ['vera', 'walt']) { await mock('/_mock/follow', { user: u }); await mock('/_mock/message', { user: u, text: 'link' }); }
    await mock('/_mock/flags', { fail_messages: 1 });
    await runCheck();
    check('one failed link does not stop the next person', (await sentTo('vera')).length + (await sentTo('walt')).length === 3, [await sentTo('vera'), await sentTo('walt')]);
    await runCheck();
    check('the failed one is retried and gets the link', (await sentTo('vera')).length === 2 && (await sentTo('walt')).length === 2);

    console.log('Comments Instagram holds back');
    await mock('/_mock/comment', { media: 'M1', user: 'tess', text: 'AI' });
    await mock('/_mock/hide', { user: 'tess' });
    await runCheck();
    check('held-back comment gets nothing yet', (await sentTo('tess')).length === 0);
    r = await bot('/');
    check('home page warns that Instagram is holding comments back', /holding back about \d+/.test(r.text));
    r = await bot('/settings/check-comments', { media_id: 'M1' });
    check('comment check page works', r.status === 200 && r.text.includes('handed over'), r.text.slice(0, 300));
    await mock('/_mock/comment', { media: 'M1', user: 'uma', text: 'AI' }); // a newer comment is seen first
    await runCheck();
    await mock('/_mock/hide', { user: 'tess', hidden: false }); // released later, comment count unchanged
    await runCheck();
    check('released comment is answered even though newer ones were already seen', (await sentTo('tess')).length === 1);
    await runCheck();
    check('and only once', (await sentTo('tess')).length === 1);

    console.log('Fallbacks Meta might force on us');
    await mock('/_mock/flags', { rejectQuickRepliesInPrivateReply: true, messagesIdsOnly: true });
    await mock('/_mock/comment', { media: 'M1', user: 'erin', text: 'Analyzer' });
    await runCheck();
    let e = await sentTo('erin');
    check('button refused -> plain-text DM with "reply" hint', e.length === 1 && !e[0].quick_replies && e[0].text.includes('Reply with any message'), e);
    await mock('/_mock/follow', { user: 'erin' });
    await mock('/_mock/message', { user: 'erin', text: 'link pls' });
    await runCheck();
    e = await sentTo('erin');
    check('reply read even when Meta returns message ids only', e.length === 2 && e[1].text.includes('analyzer'), e);

    console.log('Dashboard');
    const order = async (q) => { const t = (await bot('/' + q)).text; return t.indexOf('<b>Analyzer</b>') < t.indexOf('<b>Poker</b>') ? 'AP' : 'PA'; };
    check('campaign list sorts by name A-Z, then Z-A', (await order('?sort=name')) === 'AP' && (await order('?sort=name&dir=desc')) === 'PA');
    check('campaign list sorts by links delivered, biggest first, then flipped', (await order('?sort=delivered')) === 'AP' && (await order('?sort=delivered&dir=asc')) === 'PA');
    r = await bot('/?sort=delivered');
    check('sorted header is marked and links to the flipped order', r.text.includes('href="/?sort=delivered&dir=asc">Links delivered ▼</a>') && r.text.includes('href="/?sort=comments&dir=desc">Comments</a>'));
    check('unknown sort is ignored', (await bot('/?sort=evil<script>')).status === 200);
    r = await bot('/campaigns/1');
    check('campaign page shows 8 links delivered', /<div class="n">8<\/div><div class="l">Links delivered/.test(r.text));
    check('campaign page shows 1 new follower (alice)', /<div class="n">1<\/div><div class="l">New followers/.test(r.text));
    check('campaign page has public reply / first DM / link sent columns', r.text.includes('<th>Public reply</th><th>First DM</th><th>Link sent</th>'));
    const aliceRow = r.text.split('<tr>').find((x) => x.includes('@alice')) || '';
    check('alice row shows public reply, DM and link times with delay after comment', (aliceRow.match(/class="dt muted"/g) || []).length === 3, aliceRow);
    const leadRows = JSON.parse((await bot('/debug.json')).text).leads;
    check('public reply time is saved', leadRows.some((l) => l.public_reply === 'sent' && l.public_reply_at), leadRows.map((l) => [l.public_reply, l.public_reply_at]));
    r = await bot('/log');
    check('debug log records DMs and links', r.text.includes('dm_sent') && r.text.includes('link_delivered') && r.text.includes('dm_failed'));
    r = await bot('/settings/pause', { paused: '1' });
    await mock('/_mock/comment', { media: 'M1', user: 'gina', text: 'ai' });
    await runCheck();
    check('paused bot sends nothing', (await sentTo('gina')).length === 0);
    await bot('/settings/pause', { paused: '0' });
    await runCheck();
    check('resumed bot catches up', (await sentTo('gina')).length === 1);

    if (FB) {
      const calls = (await mock('/_mock/state')).calls.slice(callsBeforeConnect);
      check('Unified Login: every call went to graph.facebook.com', calls.length > 0 && calls.every((x) => x.includes(' /fb/')), calls.filter((x) => !x.includes(' /fb/')));
    }

    console.log('Going easy on Meta');
    const opens = async () => (await mock('/_mock/state')).calls.filter((x) => /GET .*\/CONV_/.test(x)).length;
    await mock('/_mock/flags', { messagesIdsOnly: false, rejectQuickRepliesInPrivateReply: false });
    let o1 = await opens();
    await mock('/_mock/comment', { media: 'M1', user: 'yuri', text: 'ai' });
    await runCheck();
    await runCheck();
    await runCheck();
    check('no chat is opened just to see our own DM', (await opens()) === o1, (await opens()) - o1);
    await sleep(1100);
    await mock('/_mock/follow', { user: 'yuri' });
    await mock('/_mock/message', { user: 'yuri', text: 'Send me the link' });
    await runCheck();
    check('a tap is answered without opening the chat', (await sentTo('yuri')).length === 2 && (await opens()) === o1, await sentTo('yuri'));
    console.log('Pacing near the limit');
    await mock('/_mock/comment', { media: 'M1', user: 'amy2', text: 'ai' });
    await runCheck();
    await sleep(1100);
    await mock('/_mock/follow', { user: 'amy2' });
    await mock('/_mock/message', { user: 'amy2', text: 'Send me the link' });
    await mock('/_mock/comment', { media: 'M1', user: 'bea2', text: 'ai' });
    await mock('/_mock/flags', { usage: 97 });
    await runCheck();
    const paced = await lastRun();
    check('at 97% nothing is sent, and it is not counted as throttled', (await sentTo('amy2')).length === 1 && (await sentTo('bea2')).length === 0 && !paced.stoppedBy && paced.paced >= 2, paced);
    check('the comment is saved for later and the waiting tap is visible', JSON.parse((await bot('/debug.json')).text).leads.some((l) => l.commenter_username === 'amy2' && /limit/i.test(l.last_error || '')));
    await mock('/_mock/flags', { usage: 20 });
    await runCheck();
    check('when there is room again, both are answered', (await sentTo('amy2')).length === 2 && (await sentTo('bea2')).length === 1, [await sentTo('amy2'), await sentTo('bea2')]);
    check('the "waiting" note is cleared', JSON.parse((await bot('/debug.json')).text).leads.some((l) => l.commenter_username === 'amy2' && !l.last_error));
    await mock('/_mock/flags', { usage: null });

    console.log('If Meta refuses the bigger inbox list');
    await mock('/_mock/flags', { noInboxMessages: true });
    await mock('/_mock/comment', { media: 'M1', user: 'zane', text: 'ai' });
    await runCheck();
    await sleep(1100);
    await mock('/_mock/follow', { user: 'zane' });
    await mock('/_mock/message', { user: 'zane', text: 'Send me the link' });
    await runCheck();
    check('if Meta refuses the bigger inbox list, the old way still delivers', (await sentTo('zane')).length === 2, await sentTo('zane'));
    await mock('/_mock/flags', { noInboxMessages: false });
    check('the old way is used because Meta refused the list, and that is logged', JSON.parse((await bot('/debug.json')).text).logs.some((l) => l.event === 'inbox_list_failed'));

    console.log('Meta throttling');
    await mock('/_mock/comment', { media: 'M1', user: 'xena', text: 'ai' });
    await mock('/_mock/flags', { throttle: true });
    await runCheck();
    const throttled = await lastRun();
    check('throttled run stops and says so', /rate limit/.test(throttled.stoppedBy || ''), throttled);
    const callsNow = async () => (await mock('/_mock/state')).calls.length;
    const c1 = await callsNow();
    await runCheck();
    check('while resting the bot makes no Instagram calls', (await callsNow()) === c1, (await callsNow()) - c1);
    check('the usage reading survives a resting run', String((await lastRun()).usage?.['x-app-usage']).includes('101'));
    check('log records how much of the limit is used', JSON.parse((await bot('/debug.json')).text).logs.some((l) => l.event === 'rate_limited' && String(l.detail).includes('call_count')));
    r = await bot('/');
    check('home page says the bot is resting', r.text.includes('resting'));
    await mock('/_mock/flags', { throttle: false, usage: 20 });
    await sleep(3200);
    await runCheck();
    check('after the rest the waiting comment is answered', (await sentTo('xena')).length === 1);

    console.log('AI assistant access');
    const api = async (path, body, key) => {
      const res = await fetch(BOT + path, { method: body ? 'POST' : 'GET', headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json' }, body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    check('no key exists: refused', (await api('/api/status', null, 'x')).status === 401 && (await api('/api/status')).status === 401);
    r = await bot('/settings/api-key', {});
    const key = (r.text.match(/gck_[0-9a-f]{64}/) || [])[0];
    check('key is made and shown', !!key);
    check('key is shown only once', !(await bot('/settings')).text.includes(key));
    check('wrong key refused, also for sending', (await api('/api/status', null, key + '0')).status === 401 && (await api('/api/answer', { comments: ['C_1'] }, 'gck_nope')).status === 401);
    const guide = await (await fetch(BOT + '/api/guide')).text();
    check('the guide needs no key and holds nothing personal', guide.includes('/api/answer') && !guide.includes('testcreator'));
    const stat = await api('/api/status', null, key);
    check('status works and hides secrets', stat.status === 200 && stat.body.campaigns.length === 2 && !JSON.stringify(stat.body).includes(TOKEN), stat);
    const mk = async (user, text, extra = {}) => (await mock('/_mock/comment', { media: 'M1', user, text, hidden: true, ...extra })).id;
    const ids = {
      good: await mk('muse1', 'AI please'), link: await mk('muse2', 'ai'), noKeyword: await mk('muse3', 'nice'),
      old: await mk('muse4', 'ai', { at: Date.now() - 8 * 864e5 }), before: await mk('muse5', 'ai', { at: Date.now() - 3 * 3600e3 }),
      mine: await mk('testcreator', 'ai'), reply: await mk('muse6', 'ai', { parent_id: 'C_1' }), other: await mk('muse7', 'ai', { media: 'NOTMINE' }),
      again: await mk('alice', 'ai'), wrongPost: await mk('muse8', 'poker'),
    };
    await runCheck();
    check('held-back comments were not answered by the bot itself', (await sentTo('muse1')).length === 0 && (await sentTo('muse2')).length === 0);
    const ans = async (comments, more = {}) => { const x = await api('/api/answer', { comments, ...more }, key); return { status: x.status, by: Object.fromEntries((x.body.results || []).map((q) => [q.comment, q.result])), body: x.body }; };
    const pv = await ans([ids.good], { preview: true });
    await runCheck();
    check('preview sends nothing', pv.by[ids.good] === 'would_queue' && (await sentTo('muse1')).length === 0, pv);
    const link = `https://www.instagram.com/p/ABC/c/${ids.link}/`, replyUrl = `https://www.instagram.com/p/ABC/c/${ids.good}/r/${ids.reply}/`;
    const a1 = await ans([ids.good, link, ids.noKeyword, ids.old, ids.before, ids.mine, ids.reply, ids.other, ids.again, replyUrl]);
    check('a missed comment is queued, by id and by link', a1.by[ids.good] === 'queued' && a1.by[link] === 'queued', a1);
    check('every unsafe comment is refused', [ids.noKeyword, ids.old, ids.before, ids.mine, ids.reply, ids.other, ids.again, replyUrl].every((x) => a1.by[x] === 'skipped'), a1);
    const a2 = await ans([ids.wrongPost, 'C_999999', '../me', 'https://evil.example/c/' + ids.wrongPost]);
    check('keyword of another post, unknown id, odd text and other sites are refused', Object.values(a2.by).length === 4 && Object.values(a2.by).every((x) => x === 'skipped'), a2);
    await runCheck();
    st = await mock('/_mock/state');
    check('the bot sends its normal DM and public reply, once', (await sentTo('muse1')).length === 1 && !!(await sentTo('muse1'))[0].quick_replies && (await sentTo('muse2')).length === 1 && st.replies.filter((x) => [ids.good, ids.link].includes(x.parent)).length === 2);
    const untouched = [];
    for (const u of ['muse3', 'muse4', 'muse5', 'muse6', 'muse7', 'muse8', 'testcreator']) if ((await sentTo(u)).length) untouched.push(u);
    check('nobody else was messaged', untouched.length === 0, untouched);
    const a3 = await ans([ids.good]);
    await runCheck();
    check('asking again does not send twice', a3.by[ids.good] === 'already_done' && (await sentTo('muse1')).length === 1, a3);
    await ans([await mk('muse9', 'ai'), await mk('muse9', 'ai!')]);
    await runCheck();
    check('two comments by one person in one request: one DM', (await sentTo('muse9')).length === 1);
    const both = await mk('muse10', 'ai');
    await Promise.all([ans([both]), ans([both]), ans([both])]);
    await runCheck();
    check('three requests at the same moment: one DM', (await sentTo('muse10')).length === 1);
    const rf = await mk('muse11', 'ai');
    await mock('/_mock/flags', { fail_replies: 1 });
    await ans([rf]);
    await runCheck();
    const repliesTo = async (id) => (await mock('/_mock/state')).replies.filter((x) => x.parent === id).length;
    check('(public reply refused once)', (await sentTo('muse11')).length === 1 && (await repliesTo(rf)) === 0);
    const a5 = await ans([rf]);
    check('a failed public reply is posted on request, without a second DM', a5.by[rf] === 'public_reply_sent' && (await repliesTo(rf)) === 1 && (await sentTo('muse11')).length === 1, a5);
    check('and not posted again', (await ans([rf])).by[rf] === 'already_done' && (await repliesTo(rf)) === 1);
    await bot('/settings/pause', { paused: '1' });
    const held = await mk('muse12', 'ai');
    const a6 = await ans([held]);
    await runCheck();
    check('paused: queued, nothing sent', a6.body.paused === true && (await sentTo('muse12')).length === 0, a6);
    await bot('/settings/pause', { paused: '0' });
    await sleep(1100);
    await mock('/_mock/follow', { user: 'muse1' });
    await mock('/_mock/message', { user: 'muse1', text: 'Send me the link' });
    await api('/api/run', {}, key);
    check('run-now delivers the link after the tap', (await sentTo('muse1')).length === 2, await sentTo('muse1'));
    check('run-now is limited to once a minute', (await api('/api/run', {}, key)).status === 429);
    const ppl = await api('/api/people?username=muse1', null, key);
    check('people list shows what happened', ppl.body.people.length === 1 && ppl.body.people[0].status === 'delivered' && ppl.body.people[0].comment_id === ids.good, ppl);
    check('odd filters are harmless', (await api("/api/people?limit=abc&status=%27%20OR%201=1--", null, key)).body.people.length === 0);
    check('bad requests are refused politely', (await api('/api/answer', '{oops', key)).status === 400 && (await api('/api/answer', 'null', key)).status === 400 && (await api('/api/answer', { comments: [] }, key)).status === 400 && (await api('/api/answer', { comments: Array(11).fill('C_1') }, key)).status === 400 && (await api('/api/nope', null, key)).status === 404);
    await mock('/_mock/flags', { throttle: true });
    const th = await mk('muse13', 'ai');
    const a7 = await ans([th]);
    check('throttled lookup: reported, not queued', a7.by[th] === 'skipped', a7);
    await mock('/_mock/flags', { throttle: false, usage: 20 });
    let lim;
    for (let i = 0; i < 8; i++) lim = await ans(Array(10).fill(ids.good));
    check('hourly lookup limit works', lim.status === 429, lim);
    const dj = (await bot('/debug.json')).text;
    check('debug.json hides the key', !dj.includes(key) && !dj.includes('api_key_hash'));
    check('actions are in the debug log', dj.includes('api_answer'));

    console.log('Webhook receiver');
    const SECRET = 'ab'.repeat(16);
    const hook = async (payload, secret = SECRET, sigOverride) => {
      const raw = JSON.stringify(payload);
      const sig = sigOverride ?? 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
      return (await fetch(BOT + '/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig }, body: raw })).status;
    };
    const ev = (c, user, text, o = {}) => ({ object: 'instagram', entry: [{ id: o.account || '17841400000000001', time: Math.floor(Date.now() / 1000), changes: [{ field: 'comments', value: { id: c, text, from: { id: 'IGSID_' + user, username: user }, media: { id: o.media || 'M1' }, ...(o.parent ? { parent_id: o.parent } : {}) } }] }] });
    check('off until a secret is saved', (await hook(ev('C_1', 'x', 'ai'))) === 403);
    await bot('/settings/webhook', { secret: 'not-a-secret' });
    check('a wrong-looking secret is not saved', (await hook(ev('C_1', 'x', 'ai'), 'not-a-secret')) === 403);
    await bot('/settings/webhook', { secret: SECRET });
    const vt = ((await bot('/settings')).text.match(/Verify token: <code>([^<]+)/) || [])[1];
    const hs = async (t) => { const x = await fetch(`${BOT}/webhook?hub.mode=subscribe&hub.challenge=4242&hub.verify_token=${t}`); return x.status + (await x.text()); };
    check("Meta's address check passes with the right token only", (await hs(vt)) === '2004242' && (await hs('nope')).startsWith('403') && (await hs('')).startsWith('403'));
    const wc = await mk('hook1', 'ai'), w2 = await mk('hook2', 'nice'), w3 = await mk('hook3', 'ai'), w4 = await mk('hook4', 'ai');
    check('forged and unsigned alerts are refused', (await hook(ev(w3, 'hook3', 'ai'), 'cd'.repeat(16))) === 403 && (await hook(ev(w3, 'hook3', 'ai'), SECRET, '')) === 403);
    check('real alerts are accepted', (await hook(ev(wc, 'hook1', 'ai'))) === 200 && (await hook(ev(wc, 'hook1', 'ai'))) === 200 && (await hook(ev(w2, 'hook2', 'nice'))) === 200);
    await hook(ev(w3, 'hook3', 'ai', { account: '999' }));
    await hook(ev(w4, 'hook4', 'ai', { parent: 'C_1' }));
    check('odd alerts do not crash it', (await hook({ object: 'instagram', entry: [{ id: '17841400000000001', changes: [{ field: 'comments' }, null] }, null] })) === 200 && (await hook([])) === 200 && (await hook(null)) === 200);
    await runCheck();
    check('a held-back comment announced by webhook is answered once', (await sentTo('hook1')).length === 1);
    check('no keyword, other account, reply: nothing sent', (await sentTo('hook2')).length + (await sentTo('hook3')).length + (await sentTo('hook4')).length === 0);
    console.log('Instant sending');
    const arrived = (u, n = 1, t = 8000) => until(async () => (await sentTo(u)).length >= n, t);
    const quiet = async (u) => { await sleep(1500); return (await sentTo(u)).length === 0; };
    const leadOf = async (id) => JSON.parse((await bot('/debug.json')).text).leads.find((l) => l.comment_id === id);
    const i1 = await mk('inst1', 'ai');
    await hook(ev(i1, 'inst1', 'ai'));
    check('the DM goes out by itself, with no check running', await arrived('inst1'));
    await until(async () => (await leadOf(i1))?.public_reply === 'sent');
    check('with button, public reply, and the right status', !!(await sentTo('inst1'))[0].quick_replies && (await repliesTo(i1)) === 1 && (await leadOf(i1)).status === 'waiting_tap', await leadOf(i1));
    await hook(ev(i1, 'inst1', 'ai'));
    check('the same alert again sends nothing', (await sleep(1500), (await sentTo('inst1')).length === 1));
    await mock('/_mock/flags', { slowMessages: 1500 });
    const race = [await mk('race1', 'ai', { hidden: false }), await mk('race2', 'ai', { hidden: false })];
    await Promise.all([hook(ev(race[0], 'race1', 'ai')), runCheck(), hook(ev(race[0], 'race1', 'ai')), hook(ev(race[1], 'race2', 'ai')), fetch(BOT + '/__scheduled?cron=*+*+*+*+*')]);
    await arrived('race1', 1, 12000); await arrived('race2', 1, 12000);
    await sleep(5000);
    check('alerts and checks at the same moment: exactly one DM each', (await sentTo('race1')).length === 1 && (await sentTo('race2')).length === 1);
    check('exactly one public reply each', (await repliesTo(race[0])) === 1 && (await repliesTo(race[1])) === 1);
    check('and nobody is left marked as failed', (await leadOf(race[0])).status === 'waiting_tap' && (await leadOf(race[1])).status === 'waiting_tap' && (await leadOf(race[0])).attempts === 0, [await leadOf(race[0]), await leadOf(race[1])]);
    const many = [];
    for (let i = 0; i < 8; i++) many.push([`burst${i}`, await mk(`burst${i}`, 'ai')]);
    await Promise.all(many.map(([u, id]) => hook(ev(id, u, 'ai'))));
    await sleep(6000);
    await mock('/_mock/flags', { slowMessages: 0 });
    await runCheck(); await runCheck();
    const counts = [];
    for (const [u, id] of many) counts.push([(await sentTo(u)).length, await repliesTo(id)]);
    check('a burst of 8 alerts: everyone gets exactly one DM and one reply', counts.every(([a, b]) => a === 1 && b === 1), counts);
    await bot('/settings/pause', { paused: '1' });
    const ip = await mk('instp', 'ai');
    await hook(ev(ip, 'instp', 'ai'));
    check('paused: nothing is sent', await quiet('instp'));
    await bot('/settings/pause', { paused: '0' });
    await runCheck();
    check('resumed: the next check sends it', (await sentTo('instp')).length === 1);
    await mock('/_mock/flags', { usage: 80 });
    await runCheck();
    await mk('usageping', 'ai', { hidden: false });
    await runCheck();
    const iu = await mk('instu', 'ai');
    await hook(ev(iu, 'instu', 'ai'));
    check("Meta's limit at 80%: left to the normal check", await quiet('instu'));
    await runCheck();
    check('which sends it', (await sentTo('instu')).length === 1);
    await mock('/_mock/flags', { usage: 10 });
    await mk('usageping2', 'ai', { hidden: false });
    await runCheck();
    await mock('/_mock/flags', { throttle: true });
    const it = await mk('instt', 'ai');
    await hook(ev(it, 'instt', 'ai'));
    await until(async () => JSON.parse((await bot('/debug.json')).text).logs.slice(0, 4).some((l) => l.event === 'rate_limited'));
    check('throttled while sending: freed, not failed, bot rests', (await leadOf(it)).status === 'new' && (await leadOf(it)).attempts === 0 && Number(JSON.parse((await bot('/debug.json')).text).settings.rate_rest_until) > Date.now(), await leadOf(it));
    await mock('/_mock/flags', { throttle: false, usage: 10 });
    await sleep(6500);
    await runCheck();
    check('after the rest it is answered once', (await sentTo('instt')).length === 1, await leadOf(it));
    await mock('/_mock/flags', { usage: null });
    // A send cut off right after Meta accepted it, and one cut off before.
    const cut1 = await leadOf(i1), cutB = await mk('cutb', 'ai');
    await bot('/settings/pause', { paused: '1' });
    await hook(ev(cutB, 'cutb', 'ai'));
    await sleep(800);
    execSync(`npx wrangler d1 execute gigachat_db --local --persist-to ${STATE_DIR} --command "UPDATE leads SET status='sending', dm_sent_at=NULL, updated_at=datetime('now','-11 minutes') WHERE comment_id IN ('${cut1.comment_id}','${cutB}')"`, { stdio: 'pipe' });
    await bot('/settings/pause', { paused: '0' });
    await runCheck(); await runCheck();
    check('cut off after Meta took it: no second DM, and their tap still counts', (await sentTo('inst1')).length === 1 && (await leadOf(i1)).status === 'waiting_tap', await leadOf(i1));
    check('cut off before: sent once', (await sentTo('cutb')).length === 1 && (await leadOf(cutB)).status === 'waiting_tap', await leadOf(cutB));
    check('no one is stuck half-way', !JSON.parse((await bot('/debug.json')).text).leads.some((l) => l.status === 'sending'));

    check('debug.json hides the app secret and verify token', !(await bot('/debug.json')).text.includes(SECRET) && !(await bot('/debug.json')).text.includes(vt));
    await bot('/settings/webhook', { secret: '' });
    check('can be turned off', (await hook(ev('C_1', 'x', 'ai'))) === 403);
    await bot('/settings/api-key-off', {});
    check('turning the key off stops it at once', (await api('/api/status', null, key)).status === 401);

    console.log('Privacy pages and deletion requests');
    const pub = async (path) => { const x = await fetch(BOT + path, { redirect: 'manual' }); return { status: x.status, text: await x.text() }; };
    check('pages are off by default', (await pub('/privacy')).status === 404 && (await pub('/data-deletion')).status === 404);
    await bot('/settings/legal', { name: 'Test <b>Co', email: 'nope' });
    check('a bad email is not saved', (await pub('/privacy')).status === 404);
    await bot('/settings/legal', { name: 'Test <b>Co', email: 'hi@example.test' });
    const pr = await pub('/privacy');
    check('pages are public, with name and email, and safely escaped', pr.status === 200 && pr.text.includes('Test &lt;b&gt;Co') && pr.text.includes('hi@example.test') && (await pub('/data-deletion')).text.includes('hi@example.test'));
    await bot('/settings/legal', { name: '', email: 'hi@example.test' });
    const np = await pub('/privacy');
    check('the name is optional and search engines are asked not to list it', np.status === 200 && np.text.includes('operated by the owner of @testcreator') && np.text.includes('googlebot') && (await pub('/data-deletion')).status === 200 && !np.text.includes('undefined'), np.text.slice(0, 300));
    const dbgNow = async () => JSON.parse((await bot('/debug.json')).text);
    const has = (x, name) => x.leads.filter((l) => l.commenter_username === name).length;
    const d0 = await dbgNow();
    check('(muse1 and muse10 are stored)', has(d0, 'muse1') === 1 && has(d0, 'muse10') === 1);
    const anon = await fetch(BOT + '/settings/delete-person', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ username: 'muse10' }) });
    check('deleting needs login', anon.headers.get('location') === '/login' && has(await dbgNow(), 'muse10') === 1);
    await bot('/settings/delete-person', { username: '@muse1' });
    const d1 = await dbgNow();
    const left = d1.leads.find((l) => l.comment_id === ids.good);
    check('name, id and text are gone; the comment number stays', left && !left.commenter_username && !left.commenter_id && !left.comment_text, left);
    check('no trace in the log', !d1.logs.some((l) => String(l.detail).includes('"muse1"')));
    check('longer usernames are untouched', has(d1, 'muse10') === 1);
    await bot('/settings/delete-person', { username: "x' OR 1=1" });
    check('odd input deletes nothing', has(await dbgNow(), 'muse10') === 1);
    const sentNow = (await sentTo('muse1')).length;
    await mock('/_mock/hide', { user: 'muse1', hidden: false });
    await runCheck();
    check('a deleted person is not messaged again for the same comment', (await sentTo('muse1')).length === sentNow);
    check('campaign page still works', (await bot('/campaigns/1')).status === 200);
    check('password boxes ask the browser not to fill them', ((await bot('/settings')).text.match(/type="password"[^>]*autocomplete="new-password"/g) || []).length === 2);
    await bot('/settings/legal', { name: '', email: '' });
    check('pages can be turned off', (await pub('/privacy')).status === 404);

    console.log('Token expiry');
    await mock('/_mock/flags', { revokeTokens: true });
    await mock('/_mock/comment', { media: 'M1', user: 'hank', text: 'ai' });
    await runCheck();
    r = await bot('/');
    check('home page warns token was rejected', r.text.includes('Instagram rejected the token'));
    const dbg = JSON.parse((await bot('/debug.json')).text);
    check('debug.json works and hides the token', !('access_token' in dbg.settings) && dbg.logs.some((l) => l.event === 'token_rejected'));
  } catch (err) {
    failed++;
    console.error('TEST CRASHED', err);
  } finally {
    stop();
    fs.writeFileSync('.wrangler/e2e-dev.log', devLog);
    console.log(`\n${passed} passed, ${failed} failed${failed ? ' (worker log: .wrangler/e2e-dev.log)' : ''}`);
    process.exit(failed ? 1 : 0);
  }
}

main();
