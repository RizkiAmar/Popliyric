// Unit tests for estimated word timing on line-synced lyrics. Run with: node --test tests/
// All text is invented.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { estimateSyllables, splitLineWords, estimateWordTimings } = require(path.join(__dirname, "..", "popliyric.js"));

test("estimates syllables from vowel groups, per character for CJK", () => {
  assert.equal(estimateSyllables("lantern"), 2);
  assert.equal(estimateSyllables("glow,"), 1);
  assert.equal(estimateSyllables("rhythm"), 1, "y counts as a vowel");
  assert.equal(estimateSyllables("café"), 2, "accents are ignored");
  assert.equal(estimateSyllables("あいう"), 3);
  assert.equal(estimateSyllables("..."), 0);
});

test("splits words with their trailing spaces, and CJK lines per character", () => {
  assert.deepEqual(splitLineWords("  Paper lanterns glow "), ["Paper ", "lanterns ", "glow"]);
  assert.deepEqual(splitLineWords("あいう"), ["あ", "い", "う"]);
  assert.deepEqual(splitLineWords(""), []);
});

test("spreads a line over its words in order and ends before the next line", () => {
  const lines = [
    { start: 1000, end: null, text: "Paper lanterns glow" },
    { start: 4000, end: null, text: "Second line" }
  ];
  const [first, second] = estimateWordTimings(lines, 10000);
  assert.equal(first.estimated, true);
  assert.deepEqual(first.words.map((word) => word.text), ["Paper ", "lanterns ", "glow"]);
  assert.equal(first.words[0].start, 1000);
  for (let i = 1; i < first.words.length; i += 1) assert.ok(first.words[i].start >= first.words[i - 1].end - 1);
  assert.ok(first.words.at(-1).end <= 4000, "stays within the time before the next line");
  assert.ok(first.words[1].end - first.words[1].start > first.words[2].end - first.words[2].start, "longer words get more time");
  assert.ok(second.words.at(-1).end <= 10000);
});

test("does not stretch the sweep into a long instrumental gap", () => {
  const [line] = estimateWordTimings([{ start: 0, end: null, text: "Short line" }, { start: 30000, end: null, text: "Later" }], 60000);
  assert.ok(line.end < 5000, `sweep ended at ${line.end} ms`);
});

test("keeps lines that already have word timing or no time unchanged", () => {
  const timed = { start: 0, end: 1000, text: "Has words", words: [{ text: "Has words", start: 0, end: 1000 }] };
  const untimed = { start: null, end: null, text: "No time" };
  const [a, b] = estimateWordTimings([timed, untimed], 5000);
  assert.equal(a, timed);
  assert.equal(b, untimed);
});
