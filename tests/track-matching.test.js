// Unit tests for title/artist/duration matching used by LRCLIB and lrc.red lookups.
// Run with: node --test tests/
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { normalizeTitle, primaryArtist, matchesTrack } = require(path.join(__dirname, "..", "popliyric.js"));

test("normalizes titles: case, accents, brackets and dash suffixes", () => {
  assert.equal(normalizeTitle("Café Song (feat. Someone)"), "cafe song");
  assert.equal(normalizeTitle("Paper Lanterns - Remastered 2011"), "paper lanterns");
  assert.equal(normalizeTitle("Glow [Live]"), "glow");
  assert.equal(normalizeTitle("Hello, World!"), "hello world");
  assert.equal(normalizeTitle("あいう"), "あいう");
});

test("takes the first artist from a Spotify artist list", () => {
  assert.equal(primaryArtist("Artist One, Artist Two"), "Artist One");
  assert.equal(primaryArtist("Artist One & Artist Two"), "Artist One");
  assert.equal(primaryArtist("Artist One feat. Guest"), "Artist One");
  assert.equal(primaryArtist("Solo"), "Solo");
});

test("matches title and artist and allows up to 2 seconds of duration difference", () => {
  const track = { title: "Paper Lanterns - Remastered", artist: "Test Artist, Guest" };
  assert.equal(matchesTrack({ title: "Paper Lanterns", artist: "Test Artist", duration: 200 }, track, 201), true);
  assert.equal(matchesTrack({ title: "Paper Lanterns", artist: "Test Artist", duration: 203.5 }, track, 201), false, "too far apart");
  assert.equal(matchesTrack({ title: "Paper Lanterns", artist: "Someone Else", duration: 200 }, track, 200), false, "different artist");
  assert.equal(matchesTrack({ title: "Other Song", artist: "Test Artist", duration: 200 }, track, 200), false, "different title");
  assert.equal(matchesTrack({ title: "Paper Lanterns", artist: "Test Artist" }, track, 200), true, "unknown candidate duration is allowed");
  assert.equal(matchesTrack({ title: "Paper Lanterns", artist: "Test Artist", duration: 999 }, track, 0), true, "unknown track duration is allowed");
});
