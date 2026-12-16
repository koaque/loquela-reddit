import { describe, expect, it, vi } from 'vitest';
import { afterBaseline, compareVersions, createFacebookClient, formatFacebookPost, nextUnposted, PAGE_ID, payloadHash, runFacebook, validateApproval } from './publish-facebook.mjs';

const now = Date.parse('2026-11-17T20:00:00Z');
const version = 'v1.6.5';
const url = 'https://www.getloquela.com/blog/android-v1-6-5-patch-notes';
const article = `<main><article><h1>Android v1.6.5: example</h1><p>A useful published summary that is long enough for an update.</p><div><h2>Fixed</h2><ul><li>A sufficiently detailed published example fix for testing purposes only.</li></ul></div></article></main>`;
const rss = `<rss><channel><item><title>Android v1.6.5: example</title><category>Patch Notes</category><link>${url}</link><pubDate>Tue, 17 Nov 2026 18:00:00 GMT</pubDate></item></channel></rss>`;
const post = formatFacebookPost(article, { version, id: url });
const token = 'fake-test-token';
const approval = { payloadSha256: payloadHash(post), liveOnPlay: true,
  liveEvidenceUrl: 'https://play.google.com/store/apps/details?id=com.praxisdynamics.loquela',
  liveCheckedAt: '2026-11-17T19:00:00Z', ownerApprovalReference: 'test-owner-approval', reviewReleaseReference: 'test-review-release' };

// What Facebook really stores: the trailing link leaves the text and becomes a redirect-wrapped link card.
const wrap = link => `https://l.facebook.com/l.php?u=${encodeURIComponent(link)}&h=AT0example&s=1`;
const rewritten = (cardUrl = url) => ({ message: post.message.slice(0, -url.length),
  attachments: { data: [{ url: wrap(cardUrl), target: { url: wrap(cardUrl) } }] } });

function harness({ stateMissing = false, attempts = {}, existing = [], saveFails = false, timeout = false, wrongPage = false, readbackMismatch = false, providerError = false,
  feed = rss, readback } = {}) {
  const requests = [], events = [], saved = [];
  const state = { version: 2, pageId: PAGE_ID, baselineVersion: 'v1.6.4', attempts };
  const repos = {
    getContent: vi.fn(async () => {
      if (stateMissing) throw new Error('404');
      return { data: { sha: 'initial', content: Buffer.from(JSON.stringify(state)).toString('base64') } };
    }),
    createOrUpdateFileContents: vi.fn(async args => {
      if (saveFails) throw new Error('State save failed');
      const snapshot = JSON.parse(Buffer.from(args.content, 'base64').toString());
      saved.push(snapshot); events.push(snapshot.attempts[version]?.status);
      return { data: { content: { sha: `save-${saved.length}` } } };
    }),
  };
  const fetchImpl = vi.fn(async (requestUrl, options = {}) => {
    requests.push({ url: requestUrl, options });
    if (requestUrl.endsWith('/feed.xml')) return new Response(feed);
    if (requestUrl === url) return new Response(article);
    if (requestUrl.includes('play.google.com')) throw new Error('Google Play must never be read.');
    if (providerError) return Response.json({ error: { code: 190, message: token } }, { status: 400 });
    if (options.method === 'POST') {
      events.push('POST');
      if (timeout) throw new Error(`timeout with ${token}`);
      return Response.json({ id: `${PAGE_ID}_123` });
    }
    if (requestUrl.includes('/published_posts')) return Response.json({ data: existing });
    if (requestUrl.includes(`${PAGE_ID}_123`)) return Response.json({ id: `${PAGE_ID}_123`, message: readbackMismatch ? 'different' : post.message, is_published: true, permalink_url: `https://www.facebook.com/${PAGE_ID}_123`, ...readback });
    return Response.json({ id: wrongPage ? '1' : PAGE_ID, name: 'Loquela' });
  });
  const summary = { addHeading: () => summary, addRaw: vi.fn(() => summary), write: async () => {} };
  return { requests, events, saved, repos, fetchImpl, args: { github: { rest: { repos } },
    context: { repo: { owner: 'koaque', repo: 'loquela-reddit' }, eventName: 'workflow_dispatch', runId: 1, actor: 'test-owner' },
    core: { summary }, mode: 'publish', version, pageId: PAGE_ID, pageToken: token, publishingEnabled: true,
    approval: { ...approval }, fetchImpl, now } };
}

describe('Facebook release controls', () => {
  it('excludes 1.6.4 and all older releases without fetching the feed or using a token', async () => {
    for (const old of ['v0.9.0', 'v1.6.3', 'v1.6.4']) {
      expect(afterBaseline(old)).toBe(false);
      const h = harness();
      await expect(runFacebook({ ...h.args, version: old })).rejects.toThrow('permanently excluded');
      expect(h.fetchImpl).not.toHaveBeenCalled();
    }
    expect(afterBaseline('v1.6.10')).toBe(true);
    expect(() => afterBaseline('v1.6.5-beta')).toThrow();
  });
  it('prepares an exact preview without a Page token, Graph calls or state writes', async () => {
    const h = harness();
    expect(await runFacebook({ ...h.args, mode: 'preview', pageToken: undefined })).toMatchObject({ mode: 'preview', post, hash: approval.payloadSha256 });
    expect(h.requests.some(r => r.url.includes('graph.facebook.com'))).toBe(false);
    expect(h.saved).toEqual([]);
  });
  it('never initializes a missing state file or replays history', async () => {
    const h = harness({ stateMissing: true });
    await expect(runFacebook(h.args)).rejects.toThrow('refusing to initialize');
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });
  it('rejects disabled publishing, unapproved or changed text, unverified or stale Play evidence and missing review', async () => {
    const cases = [
      { publishingEnabled: false },
      { approval: { ...approval, payloadSha256: 'a'.repeat(64) } },
      { approval: { ...approval, liveOnPlay: false } },
      { approval: { ...approval, liveEvidenceUrl: url } },
      { approval: { ...approval, liveCheckedAt: '2026-11-15T19:00:00Z' } },
      { approval: { ...approval, liveCheckedAt: '2026-11-18T19:00:00Z' } },
      { approval: { ...approval, reviewReleaseReference: '' } },
    ];
    for (const change of cases) {
      const h = harness();
      await expect(runFacebook({ ...h.args, ...change })).rejects.toThrow();
      expect(h.requests.some(r => r.url.includes('graph.facebook.com'))).toBe(false);
    }
    expect(() => validateApproval({ approval, hash: payloadHash({ ...post, message: post.message + ' changed' }), publishingEnabled: true, now })).toThrow();
  });
  it('rejects publish from a scheduled event or an implicit latest version', async () => {
    for (const change of [{ context: { ...harness().args.context, eventName: 'schedule' } }, { version: '' }]) {
      const h = harness(); await expect(runFacebook({ ...h.args, ...change })).rejects.toThrow('manual workflow');
      expect(h.events).toEqual([]);
    }
  });
  it('verifies the connection using GET only without mutating state', async () => {
    const h = harness();
    expect(await runFacebook({ ...h.args, mode: 'verify', publishingEnabled: false })).toMatchObject({ mode: 'verify', pageId: PAGE_ID });
    expect(h.requests.every(r => r.options.method === 'GET')).toBe(true);
    expect(h.saved).toEqual([]);
  });
  it('writes durable intent before exactly one POST, then verifies the real payload', async () => {
    const h = harness();
    expect(await runFacebook(h.args)).toMatchObject({ status: 'verified' });
    expect(h.events).toEqual(['pending', 'POST', 'verified']);
    const request = h.requests.find(r => r.options.method === 'POST');
    expect(request.url).not.toContain(token);
    expect(JSON.parse(request.options.body)).toEqual({ ...post, published: true });
    expect(JSON.stringify(h.saved)).not.toContain(token);
  });
  it('does not POST if persisting intent fails', async () => {
    const h = harness({ saveFails: true });
    await expect(runFacebook(h.args)).rejects.toThrow('State save failed');
    expect(h.events).toEqual([]);
  });
  it('records an ambiguous POST and blocks any later attempt without a matching existing post', async () => {
    const h = harness({ timeout: true });
    await expect(runFacebook(h.args)).rejects.toThrow('outcome unavailable');
    expect(h.events).toEqual(['pending', 'POST', 'uncertain']);
    const next = harness({ attempts: h.saved.at(-1).attempts });
    await expect(runFacebook(next.args)).rejects.toThrow('no retry');
    expect(next.events).toEqual([]);
  });
  it('holds mismatched readback instead of claiming delivery', async () => {
    const h = harness({ readbackMismatch: true });
    await expect(runFacebook(h.args)).rejects.toThrow('Readback');
    expect(h.saved.at(-1).attempts[version].status).toBe('uncertain');
  });
  it('accepts Facebook moving the article link from the text into the link card', async () => {
    const h = harness({ readback: rewritten() });
    expect(await runFacebook(h.args)).toMatchObject({ status: 'verified' });
    expect(h.events).toEqual(['pending', 'POST', 'verified']);
  });
  it('holds when the link card points somewhere other than the article', async () => {
    const h = harness({ readback: rewritten('https://www.getloquela.com/blog/something-else') });
    await expect(runFacebook(h.args)).rejects.toThrow('Readback');
    expect(h.saved.at(-1).attempts[version].status).toBe('uncertain');
  });
  it('reconciles an uncertain attempt whose post carries the article only in a wrapped link card', async () => {
    const h = harness({ attempts: { [version]: { status: 'uncertain', postId: `${PAGE_ID}_123` } },
      existing: [{ id: `${PAGE_ID}_123`, ...rewritten() }] });
    expect(await runFacebook(h.args)).toMatchObject({ status: 'existing', postId: `${PAGE_ID}_123` });
    expect(h.events).toEqual(['existing']);
  });
  it('recognizes differently worded manual announcements with a matching attached source link', async () => {
    const h = harness({ existing: [{ id: `${PAGE_ID}_789`, message: 'Version 1.6.5 is available!', attachments: { data: [{ target: { url } }] } }] });
    expect(await runFacebook(h.args)).toMatchObject({ status: 'existing', postId: `${PAGE_ID}_789` });
    expect(h.events).toEqual(['existing']);
  });
  it('does not mistake a neighboring version for the requested release', async () => {
    const h = harness({ existing: [{ id: `${PAGE_ID}_789`, message: `Version 1.6.50: ${url}` }] });
    expect(await runFacebook(h.args)).toMatchObject({ status: 'verified' });
  });
  it('holds a manual version announcement without a source link instead of duplicating it', async () => {
    const h = harness({ existing: [{ id: `${PAGE_ID}_789`, message: 'Update 1.6.5 is out, check our blog!' }] });
    await expect(runFacebook(h.args)).rejects.toThrow('possible manual announcement');
    expect(h.events).toEqual([]);
  });
  it('does not repeat a previously recorded release', async () => {
    const h = harness({ attempts: { [version]: { status: 'verified', postId: `${PAGE_ID}_123` } } });
    expect(await runFacebook(h.args)).toMatchObject({ status: 'already-recorded' });
    expect(h.events).toEqual([]);
  });
  it('fails on wrong identity and redacts token-bearing provider errors', async () => {
    const wrong = harness({ wrongPage: true });
    await expect(runFacebook(wrong.args)).rejects.toThrow('Wrong Facebook Page');
    const h = harness({ providerError: true });
    try { await runFacebook(h.args); throw new Error('unexpected success'); }
    catch (error) { expect(error.message).toContain('code 190'); expect(error.message).not.toContain(token); }
    expect(h.events).toEqual([]);
  });
  it('paginates Page history through a fresh Graph URL and refuses incomplete history', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json({ data: [], paging: { next: 'https://untrusted.invalid/?access_token=secret', cursors: { after: 'cursor2' } } }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: `${PAGE_ID}_5` }] }));
    const client = createFacebookClient({ pageId: PAGE_ID, pageToken: token, fetchImpl });
    expect(await client.recentPosts()).toHaveLength(1);
    expect(fetchImpl.mock.calls[1][0]).toContain('https://graph.facebook.com/v27.0/');
    expect(fetchImpl.mock.calls[1][0]).toContain('after=cursor2');
    const broken = createFacebookClient({ pageId: PAGE_ID, pageToken: token, fetchImpl: async () => Response.json({ data: [], paging: { next: 'anything' } }) });
    await expect(broken.recentPosts()).rejects.toThrow('Incomplete');
  });
});

describe('automatic Facebook publishing', () => {
  const automatic = h => ({ ...h.args, mode: 'auto', version: '', approval: undefined,
    context: { ...h.args.context, ref: 'refs/heads/main', eventName: 'schedule' } });

  it('posts the published website article once without per-post approval or any Google Play read', async () => {
    const h = harness();
    expect(await runFacebook(automatic(h))).toMatchObject({ mode: 'auto', status: 'verified' });
    expect(h.events).toEqual(['pending', 'POST', 'verified']);
    expect(h.saved.at(-1).attempts[version].approval).toEqual({ kind: 'standing-automatic-authority',
      reference: 'owner-2026-12-16-automatic-facebook-on-website-patch-notes', payloadSha256: payloadHash(post) });
    h.repos.getContent.mockResolvedValue({ data: { sha: 'saved', content: Buffer.from(JSON.stringify(h.saved.at(-1))).toString('base64') } });
    expect(await runFacebook(automatic(h))).toMatchObject({ status: 'nothing-new' });
    expect(h.events.filter(e => e === 'POST')).toHaveLength(1);
    expect(h.requests.some(r => r.url.includes('play.google.com'))).toBe(false);
  });
  it('ends quietly with no Graph calls when every published article is already posted', async () => {
    for (const attempts of [{ [version]: { status: 'verified' } }, { 'v1.6.6': { status: 'existing' } }]) {
      const h = harness({ attempts });
      expect(await runFacebook(automatic(h))).toMatchObject({ status: 'nothing-new' });
      expect(h.events).toEqual([]);
      expect(h.requests.some(r => r.url.includes('graph.facebook.com'))).toBe(false);
    }
  });
  it('posts unposted articles oldest first, one per run', async () => {
    const newer = rss.match(/<item>[\s\S]*<\/item>/)[0].replaceAll('1.6.5', '1.6.6').replaceAll('1-6-5', '1-6-6');
    const h = harness({ feed: rss.replace('</channel>', newer + '</channel>') });
    expect(await runFacebook(automatic(h))).toMatchObject({ status: 'verified' });
    expect(Object.keys(h.saved.at(-1).attempts)).toEqual(['v1.6.5']);
  });
  it('picks the next article after the newest posted version and never revisits older gaps', () => {
    const entries = ['v1.7.0', 'v1.8.0', 'v1.9.0', 'v1.9.1', 'v1.10.0'].map(v => ({ version: v }));
    const attempts = { 'v1.7.0': { status: 'existing' }, 'v1.9.0': { status: 'verified' }, 'v1.9.1': { status: 'uncertain' } };
    expect(nextUnposted(entries, attempts)).toEqual({ entry: { version: 'v1.9.1' }, newestPosted: 'v1.9.0' });
    expect(nextUnposted(entries, { ...attempts, 'v1.9.1': { status: 'verified' } }).entry).toEqual({ version: 'v1.10.0' });
    expect(nextUnposted(entries, {}).entry).toEqual({ version: 'v1.7.0' });
    expect(compareVersions('v1.10.0', 'v1.9.9')).toBeGreaterThan(0);
  });
  it('keeps the publishing switch as a kill switch', async () => {
    const h = harness();
    expect(await runFacebook({ ...automatic(h), publishingEnabled: false })).toMatchObject({ status: 'disabled' });
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });
  it('requires the intended main repository and a scheduled or manually dispatched event', async () => {
    for (const change of [{ ref: 'refs/heads/other' }, { eventName: 'push' }, { eventName: 'pull_request' },
      { repo: { owner: 'someone', repo: 'fork' } }]) {
      const h = harness(), args = automatic(h);
      await expect(runFacebook({ ...args, context: { ...args.context, ...change } })).rejects.toThrow('main scheduled/manual');
      expect(h.fetchImpl).not.toHaveBeenCalled();
    }
  });
  it('checks the next post without using the Page token, writing state or publishing', async () => {
    const h = harness();
    expect(await runFacebook({ ...automatic(h), mode: 'check', pageToken: undefined })).toMatchObject({ mode: 'check', version });
    expect(h.events).toEqual([]);
    expect(h.requests.some(r => r.url.includes('graph.facebook.com'))).toBe(false);
  });
  it('preserves manual-announcement and uncertain-attempt holds in automatic mode', async () => {
    for (const options of [{ existing: [{ id: `${PAGE_ID}_456`, message: 'Version 1.6.5 is here!' }] },
      { attempts: { [version]: { status: 'uncertain' } } }]) {
      const h = harness(options);
      await expect(runFacebook(automatic(h))).rejects.toThrow(/manual announcement|Unresolved prior/);
      expect(h.events).toEqual([]);
    }
  });
  it('does not retry an automatic POST with an uncertain result', async () => {
    const h = harness({ timeout: true });
    await expect(runFacebook(automatic(h))).rejects.toThrow('no automatic publish retry');
    expect(h.events).toEqual(['pending', 'POST', 'uncertain']);
  });
});
