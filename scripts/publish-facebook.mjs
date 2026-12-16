import { createHash } from 'node:crypto';
import { parse } from 'node-html-parser';
import { articleToMarkdown, FEED_URL, fetchText, parseFeed } from './sync-published-notes.mjs';

export const PAGE_ID = '998141173385319';
export const STATE_PATH = '.github/facebook-post-state.json';
export const BASELINE = 'v1.6.4';
const GRAPH_VERSION = 'v27.0';
// Owner, 2026-12-16: post when the website's patch notes publish, like the Reddit mirror.
// Never wait for the Google Play listing.
export const AUTOMATIC_AUTHORIZATION = 'owner-2026-12-16-automatic-facebook-on-website-patch-notes';

function versionParts(version) {
  if (!/^v\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('An exact stable Android version is required.');
  const parts = version.slice(1).split('.').map(Number);
  if (!parts.every(Number.isSafeInteger)) throw new Error('Invalid version.');
  return parts;
}

export function compareVersions(a, b) {
  const x = versionParts(a), y = versionParts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

export function afterBaseline(version) {
  return compareVersions(version, BASELINE) > 0;
}

// The next article to post: the oldest published one newer than the newest post already on the Page.
// Pending or uncertain attempts do not count as posted, so they stay held for review.
export function nextUnposted(entries, attempts) {
  const newestPosted = Object.entries(attempts)
    .filter(([v, a]) => /^v\d+\.\d+\.\d+$/.test(v) && ['verified', 'existing'].includes(a?.status))
    .map(([v]) => v).reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b), BASELINE);
  const entry = entries.filter(e => compareVersions(e.version, newestPosted) > 0)
    .sort((a, b) => compareVersions(a.version, b.version))[0];
  return { entry, newestPosted };
}

export function formatFacebookPost(html, entry) {
  articleToMarkdown(html, entry);
  const summary = parse(html).querySelector('main article h1 + p')?.text.replace(/\s+/g, ' ').trim();
  if (!summary || summary.length < 20) throw new Error('No published article summary.');
  return { message: `Loquela ${entry.version} - Patch Notes\n\n${summary}\n\nFull patch notes: ${entry.id}`, link: entry.id };
}

export function payloadHash(post) {
  return createHash('sha256').update(JSON.stringify({ message: post.message, link: post.link }) + '\n').digest('hex');
}

export function validateApproval({ approval, hash, publishingEnabled, now = Date.now() }) {
  if (publishingEnabled !== true) throw new Error('Facebook publishing is disabled.');
  if (!approval || approval.payloadSha256 !== hash || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Exact payload approval is required.');
  if (approval.liveOnPlay !== true) throw new Error('Confirmed live Play availability is required.');
  let url;
  try { url = new URL(approval.liveEvidenceUrl); } catch { throw new Error('Play listing evidence is required.'); }
  if (url.origin !== 'https://play.google.com' || url.pathname !== '/store/apps/details' || url.searchParams.get('id') !== 'com.praxisdynamics.loquela') throw new Error('Evidence must identify the Loquela Play listing.');
  const checked = Date.parse(approval.liveCheckedAt);
  if (!Number.isFinite(checked) || checked > now || now - checked > 86400000) throw new Error('Play verification must be from the last 24 hours.');
  for (const key of ['ownerApprovalReference', 'reviewReleaseReference']) {
    if (typeof approval[key] !== 'string' || approval[key].trim().length < 8 || approval[key].length > 500) throw new Error('Owner approval and review-release references are required.');
  }
}

export function createFacebookClient({ pageId, pageToken, fetchImpl = fetch }) {
  if (pageId !== PAGE_ID || !pageToken?.trim()) throw new Error('The intended Loquela Page ID and encrypted token are required.');
  async function request(path, { method = 'GET', params = {} } = {}) {
    const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${path}`);
    if (method === 'GET') url.search = new URLSearchParams(params).toString();
    let response, data;
    try {
      response = await fetchImpl(url.href, {
        method, headers: { Authorization: `Bearer ${pageToken}`, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
        ...(method === 'POST' ? { body: JSON.stringify(params) } : {}), redirect: 'error', signal: AbortSignal.timeout(30000),
      });
      data = await response.json();
    } catch { throw new Error(`Facebook ${method} outcome unavailable; no automatic publish retry.`); }
    if (!response.ok || data.error) {
      const code = Number.isInteger(data.error?.code) ? data.error.code : 'unknown';
      throw new Error(`Facebook HTTP ${response.status}, code ${code}; check access. No automatic publish retry.`);
    }
    return data;
  }
  return {
    async verifyPage() {
      const page = await request(pageId, { params: { fields: 'id,name,link' } });
      if (page.id !== PAGE_ID || page.name !== 'Loquela') throw new Error('Wrong Facebook Page identity.');
      return page;
    },
    async recentPosts() {
      const posts = [], cursors = new Set();
      let after;
      for (let i = 0; i < 10; i++) {
        const result = await request(`${pageId}/published_posts`, { params: {
          fields: 'id,message,permalink_url,attachments{url,target}', limit: '100', ...(after ? { after } : {}),
        } });
        if (!Array.isArray(result.data)) throw new Error('Unexpected Page history response.');
        posts.push(...result.data);
        if (!result.paging?.next) return posts;
        after = result.paging.cursors?.after;
        if (!after || cursors.has(after)) throw new Error('Incomplete Page history; publishing held.');
        cursors.add(after);
      }
      throw new Error('Page history exceeds bounded check; publishing held.');
    },
    async publish(post) {
      const data = await request(`${pageId}/feed`, { method: 'POST', params: { ...post, published: true } });
      if (typeof data.id !== 'string' || !new RegExp(`^${PAGE_ID}_[0-9]+$`).test(data.id)) throw new Error('Uncertain publish receipt; reconciliation required.');
      return data.id;
    },
    async readPost(id) {
      if (!new RegExp(`^${PAGE_ID}_[0-9]+$`).test(id)) throw new Error('Unexpected post ID.');
      return request(id, { params: { fields: 'id,message,permalink_url,is_published,attachments{url,target}' } });
    },
    async inspectPost(id) {
      if (!new RegExp(`^${PAGE_ID}_[0-9]+$`).test(id)) throw new Error('Unexpected post ID.');
      return request(id, { params: { fields: 'id,created_time,attachments{type,url,target}' } });
    },
  };
}

function mentionsVersion(post, entry) {
  if (!post.id?.startsWith(`${PAGE_ID}_`)) return false;
  const version = entry.version.slice(1).replaceAll('.', '\\.');
  return new RegExp(`(?:^|[^0-9.])v?${version}(?![0-9.])`).test(post.message ?? '');
}

// Link cards report their address through Facebook's redirect (l.facebook.com/l.php?u=<address>).
export function linkTargets(post) {
  return (post.attachments?.data ?? []).flatMap(a => [a.url, a.target?.url]).filter(Boolean).flatMap(link => {
    try {
      const parsed = new URL(link);
      if (parsed.hostname === 'l.facebook.com' && parsed.pathname === '/l.php' && parsed.searchParams.get('u')) return [link, parsed.searchParams.get('u')];
    } catch { /* not a URL */ }
    return [link];
  });
}

function matches(post, entry) {
  return mentionsVersion(post, entry) && ((post.message ?? '').includes(entry.id) || linkTargets(post).includes(entry.id));
}

// Facebook moves a trailing link into the post's link card and drops it from the stored text
// (every post from v1.7.0 to v1.8.2 came back that way), so accept exactly that rewrite when the
// card points at the article.
export function confirmsPayload(observed, post) {
  if (observed.is_published !== true) return false;
  if (observed.message === post.message) return true;
  return post.message.endsWith(post.link) && observed.message === post.message.slice(0, -post.link.length)
    && linkTargets(observed).includes(post.link);
}

export async function runFacebook({ github, context, core, mode = 'preview', version = '', pageId, pageToken,
  publishingEnabled = false, approval, fetchImpl = fetch, now = Date.now() }) {
  if (!['preview', 'verify', 'publish', 'auto', 'check'].includes(mode)) throw new Error('Unknown operation.');
  const automatic = mode === 'auto' || mode === 'check';
  if (mode === 'auto' && (context.ref !== 'refs/heads/main' ||
      context.repo.owner !== 'koaque' || context.repo.repo !== 'loquela-reddit' ||
      !['schedule', 'workflow_dispatch'].includes(context.eventName))) {
    throw new Error('Automatic publication requires the main scheduled/manual repository workflow.');
  }
  const repo = { owner: context.repo.owner, repo: context.repo.repo };
  let stored;
  try { stored = (await github.rest.repos.getContent({ ...repo, path: STATE_PATH, ref: 'main' })).data; }
  catch { throw new Error('Facebook state unavailable; refusing to initialize or replay history.'); }
  const state = JSON.parse(Buffer.from(stored.content, 'base64').toString('utf8'));
  if (state.version !== 2 || state.pageId !== PAGE_ID || state.baselineVersion !== BASELINE || !state.attempts || typeof state.attempts !== 'object' || Array.isArray(state.attempts)) throw new Error('Invalid Facebook baseline/state.');
  let sha = stored.sha;
  const save = async () => {
    const saved = await github.rest.repos.createOrUpdateFileContents({ ...repo, path: STATE_PATH, branch: 'main', sha,
      message: 'Record Facebook patch-note transaction', content: Buffer.from(JSON.stringify(state, null, 2) + '\n').toString('base64') });
    sha = saved.data.content.sha;
  };
  const report = async text => { await core.summary.addHeading('Loquela Facebook patch notes').addRaw(text).write(); };
  if (mode === 'auto' && publishingEnabled !== true) {
    await report('Facebook publishing is disabled. No post created.');
    return { mode, status: 'disabled' };
  }
  if (mode === 'verify') {
    const facebook = createFacebookClient({ pageId, pageToken, fetchImpl });
    const page = await facebook.verifyPage(), posts = await facebook.recentPosts();
    const baselinePosts = posts.filter(p => /\b1\.6\.4\b/.test(p.message ?? '')).map(p => ({ id: p.id, permalink: p.permalink_url }));
    // GET-only diagnosis of recorded attempts: what Facebook stored for each post this job created.
    const recorded = [];
    for (const [v, attempt] of Object.entries(state.attempts)) {
      if (!attempt?.postId) continue;
      const row = { version: v, status: attempt.status, postId: attempt.postId, inPublishedPosts: posts.some(p => p.id === attempt.postId) };
      try {
        const r = await facebook.readPost(attempt.postId);
        row.readback = { id: r.id, isPublished: r.is_published, message: r.message ?? null, permalink: r.permalink_url ?? null };
      } catch (error) { row.readbackError = error.message; }
      try {
        const r = await facebook.inspectPost(attempt.postId);
        row.created = r.created_time;
        row.attachments = r.attachments?.data?.map(a => ({ type: a.type, url: a.url, target: a.target?.url })) ?? [];
      } catch (error) { row.inspectError = error.message; }
      recorded.push(row);
    }
    core.info?.(JSON.stringify({ recorded, historyPatchNotePosts: posts.filter(p => /patch notes/i.test(p.message ?? '')).map(p => ({ id: p.id, message: p.message })) }, null, 2));
    await report(`Read-only connection verified for ${page.name} (${page.id}). Read ${posts.length} posts. No publishing permission was exercised and no post was created. v1.6.4 and earlier remain excluded.`);
    return { mode, pageId: page.id, postsRead: posts.length, baselinePosts };
  }
  if (version && !afterBaseline(version)) throw new Error('v1.6.4 and earlier releases are permanently excluded.');
  const entries = parseFeed(await fetchText(FEED_URL, fetchImpl), now).filter(e => /^v\d+\.\d+\.\d+$/.test(e.version) && afterBaseline(e.version));
  let entry, newestPosted;
  if (automatic) {
    ({ entry, newestPosted } = nextUnposted(entries, state.attempts));
    if (version && entry?.version !== version) throw new Error('Requested version is not the next unposted release.');
  } else {
    entry = version ? entries.find(e => e.version === version) : entries.at(-1);
  }
  if (!entry) {
    if (version && !automatic) throw new Error('Requested version is absent from the published feed.');
    await report(automatic
      ? `Nothing new to post. The newest patch notes on Facebook are ${newestPosted}. No post created.`
      : 'No Android release newer than v1.6.4 is available for preview. No post created.');
    return { mode, status: automatic ? 'nothing-new' : 'no-candidate' };
  }
  const post = formatFacebookPost(await fetchText(entry.id, fetchImpl), entry), hash = payloadHash(post);
  if (mode === 'preview' || mode === 'check') {
    const escaped = post.message.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    await report(`${mode === 'check' ? `READ-ONLY CHECK. Next unposted patch notes: ${entry.version}.` : 'PREVIEW ONLY.'}\n\n<pre>${escaped}</pre>\n\nLink: ${post.link}\n\nPayload SHA-256: \`${hash}\`\n\nTransaction: ${state.attempts[entry.version]?.status ?? 'none'}. No public post created.`);
    return { mode, version: entry.version, post, hash };
  }
  if (mode === 'publish') {
    if (context.eventName !== 'workflow_dispatch' || !version) throw new Error('Publish requires a manual workflow and exact version.');
    validateApproval({ approval, hash, publishingEnabled, now });
  } else {
    approval = { kind: 'standing-automatic-authority', reference: AUTOMATIC_AUTHORIZATION,
      payloadSha256: hash };
  }
  const facebook = createFacebookClient({ pageId, pageToken, fetchImpl });
  await facebook.verifyPage();
  const prior = state.attempts[entry.version];
  if (['verified', 'existing'].includes(prior?.status)) {
    await report(`${entry.version} is already recorded. No new post created.`);
    return { mode, status: 'already-recorded', postId: prior.postId };
  }
  const history = await facebook.recentPosts();
  const existing = history.filter(p => matches(p, entry));
  if (existing.length > 1) throw new Error('Multiple matching posts need review.');
  if (existing.length === 1) {
    state.attempts[entry.version] = { ...prior, status: 'existing', postId: existing[0].id, articleUrl: entry.id, reconciledAt: new Date(now).toISOString() };
    await save();
    await report(`Reconciled existing ${entry.version}. No new post created.`);
    return { mode, status: 'existing', postId: existing[0].id };
  }
  if (prior) throw new Error('Unresolved prior attempt; no retry permitted.');
  if (history.some(p => mentionsVersion(p, entry))) throw new Error('A possible manual announcement needs review; no duplicate risk will be taken.');
  const attempt = { status: 'pending', articleUrl: entry.id, payloadSha256: hash, attemptedAt: new Date(now).toISOString(),
    runId: String(context.runId), actor: context.actor, approval: { ...approval } };
  state.attempts[entry.version] = attempt;
  await save(); // Durable intent must precede the single POST.
  try {
    attempt.postId = await facebook.publish(post);
    const observed = await facebook.readPost(attempt.postId);
    if (observed.id !== attempt.postId || !confirmsPayload(observed, post)) throw new Error('Readback does not confirm the exact published payload.');
    attempt.status = 'verified'; attempt.permalink = observed.permalink_url;
    await save();
    await report(`Published and read back ${entry.version}: ${observed.permalink_url ?? attempt.postId}`);
    return { mode, status: 'verified', postId: attempt.postId };
  } catch (error) {
    attempt.status = 'uncertain';
    try { await save(); } catch { /* Durable pending intent remains held. */ }
    throw error;
  }
}
