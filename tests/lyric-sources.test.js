// Tests for the title-based sources, their cache and the order they are used in.
// Requests are answered by a fake fetch; all lyrics are invented.
// Run with: node --test tests/
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createLyricSources, resolveLyrics } = require(path.join(__dirname, "..", "popliyric.js"));
const { lantern, orchard, chorus, timed, lrc, lyricsfile, lastwave } = require("./fixtures/invented-songs.js");

const ID = "A".repeat(22);
const DAY = 24 * 60 * 60 * 1000;
const track = { title: "Paper Lanterns", artist: "Test Artist", album: "Test Album", durationMs: 80_000 };
const right = timed(lantern);
const spotifyLines = { lines: right, synced: true };

const record = (lines, extra = {}) => ({ id: 1, trackName: "Paper Lanterns", artistName: "Test Artist", duration: 80, hasWordSync: false, syncedLyrics: lrc(lines), ...extra });
const wordRecord = (lines, extra = {}) => record(lines, { hasWordSync: true, lyricsfile: lyricsfile(lines), ...extra });
const hit = (isrc, extra = {}) => ({ isrc, title: "Paper Lanterns", artist: "Test Artist", duration: 80, ...extra });

// answers: { get, search, redSearch, red: { ISRC: yaml }, lastwaveId, lastwave }.
// A number is a status, an object with `status` a full answer, the rest a body.
function setup(answers = {}, { spotify = spotifyLines, stored = {}, isrc = "" } = {}) {
  const requests = [];
  const entries = new Map(Object.entries(stored));
  const fetch = async (address, options = {}) => {
    const url = new URL(address);
    requests.push({ url, headers: options.headers || {} });
    let answer;
    if (url.host === "lrclib.net") answer = url.pathname.endsWith("/get") ? answers.get : answers.search;
    else if (url.pathname === "/search.json") answer = answers.redSearch;
    else if (url.host === "lrc.red") answer = answers.red?.[url.pathname.slice(3).split(".")[0]];
    else answer = url.searchParams.has("spotify_id") ? answers.lastwaveId : answers.lastwave;
    if (answer === undefined) answer = 404;
    const { status, headers = {}, body } = typeof answer === "number" ? { status: answer } : answer.status ? answer : { status: 200, body: answer };
    const known = { "content-type": "application/json", ...headers };
    return { status, ok: status === 200, headers: { get: (name) => known[name.toLowerCase()] ?? null }, json: async () => body, text: async () => body };
  };
  const store = {
    read: async (key) => entries.get(key) || null,
    write: async (entry) => { entries.set(entry.trackId, entry); },
    remove: async (key) => { entries.delete(key); }
  };
  const sources = createLyricSources({ fetch, store, readIsrc: async () => isrc });
  const resolve = (extra = {}) => resolveLyrics({ trackId: ID, track, sources, spicyTask: Promise.resolve(null), spotifyTask: Promise.resolve(spotify), ...extra });
  const hosts = () => requests.map(({ url }) => url.host.split(".")[0]);
  return { sources, requests, entries, resolve, hosts };
}

test.beforeEach((t) => {
  for (const level of ["info", "warn"]) t.mock.method(console, level, () => {});
});

test("uses LRCLIB word timing that passes and asks nobody else", async () => {
  const { resolve, hosts, entries } = setup({ get: wordRecord(right) });
  const result = await resolve();
  assert.equal(result.source, "lrclib");
  assert.equal(result.wordSynced, true);
  assert.deepEqual(hosts(), ["lrclib"]);
  assert.equal(entries.get(`v2:lrclib:${ID}`).ttl, 30 * DAY);
});

test("tries another LRCLIB record after a mismatch", async () => {
  const { resolve } = setup({ get: wordRecord(timed(orchard)), search: [wordRecord(timed(orchard)), wordRecord(right, { id: 2 })] });
  const result = await resolve();
  assert.equal(result.source, "lrclib");
  assert.equal(result.lines[0].text, lantern[0]);
});

test("checks the version of LRCLIB's direct answer too", async () => {
  const { resolve } = setup({ get: wordRecord(right, { trackName: "Paper Lanterns (Live)" }) });
  assert.equal((await resolve()).source, "spotify");
});

test("moves on to lrc.red and shifts a steady offset", async () => {
  const early = timed(lantern, { first: 5800 });
  const { resolve, requests } = setup({ get: wordRecord(timed(orchard)), redSearch: { hits: [hit("USAAA2600001")] }, red: { USAAA2600001: lyricsfile(early) } });
  const result = await resolve();
  assert.equal(result.source, "lrcred");
  assert.equal(result.lines[0].start, 10_000);
  const red = requests.filter(({ url }) => url.host === "lrc.red");
  assert.equal(red.length, 2);
  for (const { headers } of red) assert.match(headers["X-Client-ID"], /^Popliyric\/\d+\.\d+\.\d+ \(https:\/\/github\.com\/RizkiAmar\/Popliyric/);
});

test("reaches LastWave only after the others and by Spotify ID first", async () => {
  const { resolve, requests, hosts } = setup({ lastwave: lastwave(right) });
  const result = await resolve();
  assert.equal(result.source, "lastwave");
  assert.equal(result.credits.provider, "Lastwave Lyrics");
  assert.equal(result.credits.providerUrl, "https://clashgram.org");
  assert.deepEqual(hosts(), ["lrclib", "lrclib", "lrc", "clashgram", "clashgram"]);
  const [byId, byTitle] = requests.slice(-2);
  assert.equal(byId.url.searchParams.get("spotify_id"), ID);
  assert.deepEqual(Object.fromEntries(byTitle.url.searchParams), { title: "Paper Lanterns", artist: "Test Artist", tolerance: "2", duration: "80" });
  assert.match(byTitle.headers["X-Client-ID"], /^Popliyric\//);
});

test("rejects LastWave lyrics with another duration, the wrong words or partial timing", async () => {
  for (const answer of [
    lastwave(right, { durationMs: 95_000 }),
    lastwave(timed(orchard)),
    lastwave(right, { wordsOn: (index) => index < 5 })
  ]) {
    const { resolve, entries } = setup({ lastwaveId: answer, lastwave: answer });
    assert.equal((await resolve()).source, "spotify");
    assert.equal(entries.size, 0, "rejected lyrics are not stored");
  }
});

test("treats partial LRCLIB and lrc.red word timing as line timing", async () => {
  const partial = lyricsfile(right, (index) => index < 5);
  const { resolve } = setup(
    { get: wordRecord(right, { lyricsfile: partial }), redSearch: { hits: [hit("USAAA2600001")] }, red: { USAAA2600001: partial } },
    { spotify: { lines: [], synced: false } }
  );
  const result = await resolve();
  assert.equal(result.source, "lrcred");
  assert.equal(result.wordSynced, false);
  assert.equal(result.synced, true);
});

test("prefers correct line timing from lrc.red over LRCLIB's other version", async () => {
  // An early take: Spotify has the right words without timing, LRCLIB the finished song.
  const finished = timed([...lantern.slice(0, 8), ...chorus, ...lantern.slice(8), ...chorus]);
  const take = { ...track, title: "Paper Lanterns - Take 1" };
  const title = "Paper Lanterns (Take 1)";
  const { resolve } = setup(
    { get: record(finished, { trackName: title }), redSearch: { hits: [hit("USAAA2600001", { title })] }, red: { USAAA2600001: lyricsfile(right, () => false) } },
    { spotify: { lines: right.map(({ text }) => ({ start: null, end: null, text })), synced: false } }
  );
  const result = await resolve({ track: take });
  assert.equal(result.source, "lrcred");
  assert.equal(result.lines.length, lantern.length);
});

test("falls back to Spotify's lines, then to plain lyrics", async () => {
  assert.equal((await setup().resolve()).source, "spotify");
  const none = { spotify: { lines: [], synced: false } };
  const plain = await setup({ search: [record([], { syncedLyrics: null, plainLyrics: lantern.join("\n") })] }, none).resolve();
  assert.equal(plain.source, "lrclib");
  assert.equal(plain.synced, false);
  assert.deepEqual((await setup({}, none).resolve()).lines, []);
});

test("keeps unchecked lyrics for a day only", async () => {
  const { resolve, entries } = setup({ get: wordRecord(right) }, { spotify: { lines: [], synced: false } });
  assert.equal((await resolve()).source, "lrclib");
  assert.equal(entries.get(`v2:lrclib:${ID}`).ttl, DAY);
});

test("rejects unchecked lyrics when the track duration is unknown", async () => {
  const { resolve } = setup({ get: wordRecord(right) }, { spotify: { lines: [], synced: false } });
  assert.deepEqual((await resolve({ track: { ...track, durationMs: 0 } })).lines, []);
});

test("ignores and removes lyrics cached before they were checked", async () => {
  const old = { trackId: `lrclib:${ID}`, savedAt: Date.now(), ttl: 30 * DAY, data: { lines: timed(orchard), synced: true, wordSynced: true } };
  const { resolve, entries } = setup({ get: wordRecord(right) }, { stored: { [`lrclib:${ID}`]: old } });
  assert.equal((await resolve()).lines[0].text, lantern[0]);
  assert.equal(entries.has(`lrclib:${ID}`), false);
});

test("reads checked lyrics from the cache without a request", async () => {
  const first = setup({ get: wordRecord(right) });
  await first.resolve();
  const second = setup({}, { stored: Object.fromEntries(first.entries) });
  assert.equal((await second.resolve()).source, "lrclib");
  assert.equal(second.requests.length, 0);
});

test("remembers a missing track and shares simultaneous requests", async () => {
  const { sources, requests } = setup();
  const reference = async () => spotifyLines;
  await Promise.all([sources.lastwave(ID, track, reference), sources.lastwave(ID, track, reference)]);
  assert.equal(requests.length, 2, "one lookup by ID and one by title");
  await sources.lastwave(ID, track, reference);
  assert.equal(requests.length, 2);
});

test("respects 429 and Retry-After", async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const answers = { lastwaveId: { status: 429, headers: { "retry-after": "120" } }, redSearch: { status: 429 }, get: { status: 429, headers: { "retry-after": "120" } } };
  const { resolve, requests } = setup(answers);
  assert.equal((await resolve()).source, "spotify");
  assert.equal(requests.length, 3, "one request per source");
  now += 50_000;
  await resolve();
  assert.equal(requests.length, 3, "nothing is asked while waiting");
  now += 80_000;
  Object.assign(answers, { get: 404, redSearch: 404, lastwaveId: lastwave(right) });
  assert.equal((await resolve()).source, "lastwave");
});

test("does not remember a refused request as missing lyrics", async () => {
  const answers = { redSearch: 403 };
  const { resolve } = setup(answers);
  assert.equal((await resolve()).source, "spotify");
  Object.assign(answers, { redSearch: { hits: [hit("USAAA2600001")] }, red: { USAAA2600001: lyricsfile(right) } });
  assert.equal((await resolve()).source, "lrcred");
});

test("does not wait long for slow Spotify lyrics", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sources } = setup({ get: wordRecord(right) });
  const pending = resolveLyrics({ trackId: ID, track, sources, spicyTask: Promise.resolve(null), spotifyTask: new Promise(() => {}) });
  for (let step = 0; step < 20; step += 1) await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(2000);
  assert.equal((await pending).source, "lrclib", "used unchecked because everything else agrees");
});

test("leaves Spicy Lyrics first and unchecked", async () => {
  const { resolve } = setup({ get: wordRecord(right) });
  const result = await resolve({ spicyTask: Promise.resolve({ lines: timed(orchard), credits: null }) });
  assert.equal(result.source, "spicy");
});
