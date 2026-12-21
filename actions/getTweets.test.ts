import { afterEach, expect, mock, spyOn, test } from 'bun:test';

const saved: string[] = [];
mock.module('./lib/database', () => ({
  DatabaseManager: class {
    async connect() {}
    async createIndexes() {}
    async disconnect() {}
    async getAllProfiles() { return [{ username: 'demo', profileId: '42' }]; }
    async saveTweet(tweet: { id: string }) { saved.push(tweet.id); }
  }
}));
const { runTweetCollection } = await import('./getTweets');

const settings = ['TWEET_SEARCH_PROVIDER', 'TWITTER_API_KEY', 'BLIPBIRD_API_KEY', 'MONGODB_CONN',
  'MAX_PAGES_PER_USER', 'ONLY_STALE_PROFILES', 'MAX_TWEETS_PER_USER', 'PAGE_DELAY_MS'];
const original = new Map(settings.map(key => [key, process.env[key]]));
afterEach(() => {
  mock.restore();
  saved.length = 0;
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function setup(...pages: Response[]) {
  Object.assign(process.env, {
    TWITTER_API_KEY: 'legacy', BLIPBIRD_API_KEY: 'separate', MONGODB_CONN: 'mock',
    TWEET_SEARCH_PROVIDER: 'blipbird', MAX_PAGES_PER_USER: '3', ONLY_STALE_PROFILES: 'false',
    MAX_TWEETS_PER_USER: '10', PAGE_DELAY_MS: '0'
  });
  const calls: Request[] = [];
  spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    calls.push(new Request(input, init));
    return pages.shift() ?? new Response(null, { status: 500 });
  });
  return calls;
}

function page(ids: string[], cursor: string) {
  return Response.json({
    tweets: ids.map(id => ({ id, createdAt: 'Fri Jan 02 12:00:00 +0000 2026' })),
    has_next_page: true, next_cursor: cursor
  });
}

test('keeps the legacy host and key unless search is explicitly switched', async () => {
  const calls = setup(Response.json({ tweets: [{ id: '1' }] }));
  delete process.env.TWEET_SEARCH_PROVIDER;
  await runTweetCollection();
  expect(new URL(calls[0]!.url).host).toBe('api.twitterapi.io');
  expect(calls[0]!.headers.get('x-api-key')).toBe('legacy');
  expect(saved).toEqual(['1']);
});

test('uses independent search credentials and stops a repeated cursor', async () => {
  const calls = setup(page(['1'], 'a+b'), page(['1', '2'], 'a+b'));
  await runTweetCollection();
  expect(calls).toHaveLength(2);
  for (const request of calls) {
    const url = new URL(request.url);
    expect(url.origin + url.pathname).toBe('https://api.blipbird.com/twitter/tweet/advanced_search');
    expect(url.searchParams.get('query')).toBe('from:demo include:nativeretweets -filter:replies');
    expect(request.headers.get('x-api-key')).toBe('separate');
    expect(request.redirect).toBe('error');
  }
  expect(new URL(calls[0]!.url).searchParams.has('cursor')).toBe(false);
  expect(new URL(calls[1]!.url).searchParams.get('cursor')).toBe('a+b');
  expect(saved).toEqual(['1', '2']);
});

test('rejects missing credentials before fetching', async () => {
  const calls = setup();
  delete process.env.BLIPBIRD_API_KEY;
  await expect(runTweetCollection()).rejects.toThrow('BLIPBIRD_API_KEY');
  expect(calls).toHaveLength(0);
});

test('does not fall back or store an incomplete profile on a failed page', async () => {
  const calls = setup(page(['1'], 'more'), new Response(null, { status: 429 }));
  process.env.MAX_PAGES_PER_USER = '2';
  await runTweetCollection();
  expect(calls).toHaveLength(2);
  expect(calls.every(r => new URL(r.url).host === 'api.blipbird.com')).toBe(true);
  expect(saved).toEqual([]);
});

test('caps paid requests even when another cursor is available', async () => {
  const calls = setup(page(['1'], 'more'), page(['2'], 'next'));
  process.env.MAX_PAGES_PER_USER = '1';
  delete process.env.TWITTER_API_KEY;
  await runTweetCollection();
  expect(calls).toHaveLength(1);
  expect(saved).toEqual(['1']);
});

test('ignores a stale cursor on the final page', async () => {
  const calls = setup(Response.json({ tweets: [{ id: '1', createdAt: '2026-01-01' }], has_next_page: false, next_cursor: 'old' }));
  await runTweetCollection();
  expect(calls).toHaveLength(1);
  expect(saved).toEqual(['1']);
});
