// Unit tests for the Lyricsfile (LRCLIB) and LRC parsers. Run with: node --test tests/
// All fixtures are invented; no real lyrics are stored in this repository.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { parseYamlSubset, lyricsfileToLines, parseLrc } = require(path.join(__dirname, "..", "popliyric.js"));
const fixture = fs.readFileSync(path.join(__dirname, "fixtures", "lyricsfile-fake.yaml"), "utf8");

test("reads the Lyricsfile YAML structure", () => {
  const doc = parseYamlSubset(fixture);
  assert.equal(doc.version, "1.0");
  assert.deepEqual(doc.metadata, { title: "Test Song", artist: "Test Artist", album: "Test Album: Deluxe", duration_ms: 64000 });
  assert.equal(doc.plain, "Paper lanterns glow\nSecond line here\n", "block scalars are read");
  assert.equal(doc.lines.length, 5);
  assert.deepEqual(doc.lines[0].words[1], { text: "lanterns ", start_ms: 1600, end_ms: 2400 });
});

test("handles quotes, escapes and trailing comments", () => {
  const doc = parseYamlSubset(fixture);
  assert.equal(doc.lines[1].text, 'It\'s a "quoted" line');
  assert.deepEqual(doc.lines[1].words.map((word) => word.text), ["It's", "a", '"quoted"', "line"]);
});

test("also accepts CRLF line endings and a document marker", () => {
  const doc = parseYamlSubset("---\r\nversion: '1.0'\r\nlines:\r\n  - text: hi\r\n    start_ms: 5\r\n");
  assert.deepEqual(doc, { version: "1.0", lines: [{ text: "hi", start_ms: 5 }] });
});

test("converts word timings into word-synced lines with correct spacing", () => {
  const result = lyricsfileToLines(fixture);
  assert.equal(result.synced, true);
  assert.equal(result.wordSynced, true);
  const [first, second, third] = result.lines;
  assert.equal(first.text, "Paper lanterns glow");
  assert.deepEqual(first.words.map((word) => word.text), ["Paper ", "lanterns ", "glow"]);
  assert.deepEqual([first.start, first.end], [1000, 3800]);
  assert.deepEqual(first.words[0].parts, [{ start: 1000, end: 1600, length: 5 }]);
  assert.equal(second.text, 'It\'s a "quoted" line', "words without spaces get one space between them");
  assert.equal(third.text, "あいう", "source spacing is kept when it already rebuilds the line");
});

test("drops broken words and keeps lines without word timing as line-synced", () => {
  const { lines } = lyricsfileToLines(fixture);
  const broken = lines.find((line) => line.start === 9700);
  assert.deepEqual(broken.words.map((word) => word.text), ["kept"]);
  const plain = lines.find((line) => line.start === 11000);
  assert.equal(plain.words, undefined);
  assert.equal(plain.text, "Line without word timing");
});

test("rejects unknown versions and malformed documents", () => {
  assert.equal(lyricsfileToLines(fixture.replace('version: "1.0"', 'version: "2.0"')), null);
  assert.equal(lyricsfileToLines("not: [valid"), null);
  assert.equal(lyricsfileToLines("version: '1.0'\nlines: []\n"), null);
  assert.equal(lyricsfileToLines(null), null);
});

test("treats untimed lines as unsynchronized", () => {
  const result = lyricsfileToLines("version: '1.0'\nlines:\n- text: one\n- text: two\n");
  assert.equal(result.synced, false);
  assert.equal(result.wordSynced, false);
  assert.deepEqual(result.lines.map((line) => line.text), ["one", "two"]);
});

test("parses LRC with repeated timestamps and skips metadata and word tags", () => {
  const lines = parseLrc("[ar: Someone]\n[00:12.50]Second\n[00:01.2][00:20.00]Again <00:02.00>tagged\n[01:00]\n");
  assert.deepEqual(lines, [
    { start: 1200, end: null, text: "Again tagged" },
    { start: 12500, end: null, text: "Second" },
    { start: 20000, end: null, text: "Again tagged" }
  ]);
});
