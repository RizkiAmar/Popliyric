// Unit tests for the Spicy Lyrics parser. Run with: node --test tests/
// All fixtures are invented; no real lyrics are stored in this repository.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { parseSpicyLyrics, describeResponseShape } = require(path.join(__dirname, "..", "popliyric.js"));
const fixture = require("./fixtures/spicy-fake.json");

const clone = (value) => JSON.parse(JSON.stringify(value));

test("parses valid syllable data into time-ordered lines in milliseconds", () => {
  const result = parseSpicyLyrics(clone(fixture));
  assert.equal(result.ok, true);
  assert.deepEqual(result.lines.map((line) => line.text), ["Paper lanterns glow", "Second line", "kept ward"]);
  const [first] = result.lines;
  assert.equal(first.start, 1500, "line start comes from the first lead syllable, not Lead.StartTime");
  assert.equal(first.end, 4750);
});

test("joins syllables with IsPartOfWord and puts spaces only between words", () => {
  const [first] = parseSpicyLyrics(clone(fixture)).lines;
  assert.deepEqual(first.words.map((word) => word.text), ["Paper ", "lanterns ", "glow"]);
  assert.deepEqual(first.words.map((word) => [word.start, word.end]), [[1500, 2100], [2100, 3000], [3000, 4750]]);
  assert.deepEqual(first.words[1].parts, [{ start: 2100, end: 2400, length: 3 }, { start: 2400, end: 3000, length: 5 }]);
});

test("keeps background vocals separate and flags opposite-aligned lines", () => {
  const [first, second] = parseSpicyLyrics(clone(fixture)).lines;
  assert.deepEqual(first.background.map((word) => word.text), ["ooh ", "aha"]);
  assert.equal(first.opposite, false);
  assert.equal(second.opposite, true);
  assert.equal(second.background, undefined);
});

test("drops broken syllables and lines that end up empty", () => {
  const { lines } = parseSpicyLyrics(clone(fixture));
  // The 9.0 s line only had empty, missing, string-typed and reversed syllables.
  assert.equal(lines.some((line) => line.start === 9000 || line.start === 9800), false);
  // An out-of-order syllable is skipped while the rest of the line is kept.
  assert.deepEqual(lines[2].words.map((word) => word.text), ["kept ", "ward"]);
});

test("a trailing IsPartOfWord on the last syllable still closes the word", () => {
  const payload = { Status: 200, Body: { Type: "Syllable", Content: [{ Type: "Vocal", Lead: { Syllables: [
    { Text: "end", IsPartOfWord: true, StartTime: 0, EndTime: 0.5 }
  ] } }] } };
  const result = parseSpicyLyrics(payload);
  assert.equal(result.ok, true);
  assert.equal(result.lines[0].text, "end");
});

test("rejects unknown or non-syllable responses so the caller can fall back", () => {
  const cases = [
    [null, "not-object"],
    ["text", "not-object"],
    [{ Status: 404, Body: {} }, "status"],
    [{ Status: 200 }, "no-body"],
    [{ Status: 200, Body: { Type: "Line", Content: [] } }, "not-syllable"],
    [{ Status: 200, Body: { Type: "Static", Lines: [] } }, "not-syllable"],
    [{ Status: 200, Body: { Type: "Syllable", Content: {} } }, "no-content"],
    [{ Status: 200, Body: { Type: "Syllable", Content: [] } }, "empty"]
  ];
  for (const [payload, reason] of cases) {
    assert.deepEqual(parseSpicyLyrics(payload), { ok: false, reason }, JSON.stringify(payload));
  }
});

test("builds attribution from writers, community uploader fields and provider", () => {
  const { credits } = parseSpicyLyrics(clone(fixture));
  assert.deepEqual(credits.writers, ["Test Writer One", "Test Writer Two"]);
  assert.equal(credits.provider, "Spicy Lyrics (community)");
  assert.deepEqual(credits.maker, { username: "maker_example", url: "https://example.com/maker" });
  assert.deepEqual(credits.uploader, { username: "uploader_example", url: "" }, "non-http links are dropped");
});

test("maps known providers and keeps unknown sources as written", () => {
  const base = clone(fixture);
  base.Body.source = "apple_music";
  let credits = parseSpicyLyrics(base).credits;
  assert.equal(credits.provider, "Apple Music");
  assert.equal(credits.maker, null, "maker and uploader are only shown for community lyrics");
  base.Body.source = "some_new_source";
  credits = parseSpicyLyrics(base).credits;
  assert.equal(credits.provider, "some_new_source");
});

test("describes a response shape without including lyric text", () => {
  const shape = describeResponseShape(clone(fixture));
  assert.equal(shape.bodyType, "Syllable");
  assert.equal(shape.contentLength, 6);
  assert.equal(JSON.stringify(shape).includes("lanterns"), false);
});
