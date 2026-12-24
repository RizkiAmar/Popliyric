// Unit tests for version matching and for checking lyrics against Spotify's.
// Run with: node --test tests/
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { versionTags, matchesTrack, matchesTrackStrictly, compareLyrics, shiftLyrics, chooseVerified, hasWordTiming, lastwaveToLines } = require(path.join(__dirname, "..", "popliyric.js"));
const { lantern, orchard, chorus, timed, worded, lastwave } = require("./fixtures/invented-songs.js");

const spotify = { lines: timed(lantern), synced: true };
const track = { title: "Paper Lanterns", artist: "Test Artist" };

test("names the version a title stands for", () => {
  assert.deepEqual(versionTags("Glow - Live at the Hall"), ["live"]);
  assert.deepEqual(versionTags("Glow (Someone Remix)"), ["remix"]);
  assert.deepEqual(versionTags("Glow [Sped Up]"), ["sped up"]);
  assert.deepEqual(versionTags("Glow (Take 1 - Remastered)"), ["take 1"]);
  assert.deepEqual(versionTags("Glow (Artist's Version)"), ["version artists"]);
  for (const plain of ["Glow", "Live Forever", "Glow - Remastered 2011", "Glow - 2015 Mix", "Glow (Album Version)", "Glow (feat. Live Crew)"]) {
    assert.deepEqual(versionTags(plain), [], plain);
  }
});

test("does not match another version of the song", () => {
  const same = (title, other) => matchesTrack({ title: other, artist: "Test Artist", duration: 200 }, { title, artist: "Test Artist" }, 200);
  for (const version of ["Glow (Live)", "Glow - Remix", "Glow (Acoustic)", "Glow (Sped Up)", "Glow - Take 1"]) {
    assert.equal(same("Glow", version), false, version);
    assert.equal(same(version, "Glow"), false, `${version} playing`);
    assert.equal(same(version, version), true);
  }
  assert.equal(same("Glow - Take 1", "Glow (take 1)"), true);
  assert.equal(same("Glow - Take 1", "Glow (Take 2)"), false);
  assert.equal(same("Glow", "Glow (2015 Remaster)"), true);
  assert.equal(same("(Never) Glow", "Never Glow"), true, "a title that begins with brackets");
});

test("does not match short titles inside longer ones", () => {
  const same = (title, other, artist = "Test Artist") => matchesTrack({ title: other, artist, duration: 200 }, { title, artist: "Test Artist" }, 200);
  assert.equal(same("Dan", "Dancing Alone"), false);
  assert.equal(same("Glow", "Afterglow"), false);
  assert.equal(same("Glow", "Glow", "Contest Artistry"), false, "artist names are compared by whole words");
  assert.equal(same("Glow", "Glow", "The Test Artist"), true);
});

test("strict matching needs every detail", () => {
  assert.equal(matchesTrackStrictly({ ...track, duration: 201 }, track, 200), true);
  assert.equal(matchesTrackStrictly({ ...track }, track, 200), false, "candidate duration unknown");
  assert.equal(matchesTrackStrictly({ ...track, duration: 200 }, track, 0), false, "track duration unknown");
  assert.equal(matchesTrackStrictly({ title: track.title, duration: 200 }, track, 200), false, "artist unknown");
});

test("accepts the right song", () => {
  const check = compareLyrics(worded(timed(lantern, { first: 10_300 })), spotify);
  assert.equal(check.verdict, "match");
  assert.equal(check.offsetMs, -300);
  assert.equal(check.shiftMs, 0, "small differences are left alone");
  assert.equal(check.textScore, 1);
});

test("tolerates split and joined lines, accents, labels and ad-libs", () => {
  const joined = [];
  const lines = timed(lantern);
  for (let index = 0; index < lines.length; index += 2) joined.push({ start: lines[index].start, end: lines[index + 1].end, text: `${lines[index].text}, ${lines[index + 1].text.toUpperCase()}! (ooh)` });
  joined.unshift({ start: 9000, end: 9500, text: "[Verse 1]" });
  const check = compareLyrics(joined, spotify);
  assert.equal(check.verdict, "match", check.reason);
  assert.equal(compareLyrics(lines, { lines: joined, synced: true }).verdict, "match");
});

test("rejects another song", () => {
  const check = compareLyrics(worded(timed(orchard)), spotify);
  assert.equal(check.verdict, "mismatch");
  assert.equal(check.reason, "different words");
});

test("rejects a longer version of the same song when Spotify has no timing", () => {
  // The entry holds the finished song; the track is an early take without choruses.
  const finished = [...lantern.slice(0, 8), ...chorus, ...lantern.slice(8), ...chorus];
  const check = compareLyrics(timed(finished), { lines: timed(lantern).map((line) => ({ ...line, start: null })), synced: false });
  assert.ok(check.textScore > 0.6 && check.textScore < 0.85, `score ${check.textScore}`);
  assert.equal(check.verdict, "mismatch");
});

test("lets agreeing timing settle a middling text score", () => {
  const partial = [...timed(lantern), ...timed(chorus, { first: 10_000 + 16 * 4000 })];
  const check = compareLyrics(partial, { lines: timed(lantern), synced: true });
  assert.ok(check.textScore < 0.85);
  assert.equal(check.verdict, "match");
});

test("measures a steady offset and shifts the lyrics", () => {
  const early = worded(timed(lantern, { first: 5800 }));
  const check = compareLyrics(early, spotify);
  assert.equal(check.verdict, "match");
  assert.equal(check.shiftMs, 4200);
  const [line] = shiftLyrics(early, check.shiftMs);
  assert.equal(line.start, 10_000);
  assert.equal(line.words[0].start, 10_000);
  assert.equal(line.words[0].parts[0].end, early[0].words[0].parts[0].end + 4200);
  assert.equal(early[0].start, 5800, "the original is not changed");
});

test("does not shift by more than ten seconds or on too few lines", () => {
  assert.equal(compareLyrics(timed(lantern, { first: 25_000 }), spotify).verdict, "mismatch");
  const short = lantern.slice(0, 6);
  assert.equal(compareLyrics(timed(short, { first: 5800 }), { lines: timed(short), synced: true }).verdict, "mismatch");
});

test("does not shift an offset that is not steady", () => {
  const check = compareLyrics(timed(lantern, { first: 7000, at: (ms) => ms * 0.98 }), spotify);
  assert.ok(Math.abs(check.driftMs) > 700 && Math.abs(check.driftMs) < 1500, `drift ${check.driftMs}`);
  assert.equal(check.verdict, "mismatch");
  assert.equal(check.shiftMs, 0);
});

test("rejects timing that drifts apart, as in a sped up version", () => {
  const check = compareLyrics(timed(lantern, { at: (ms) => ms * 0.9 }), spotify);
  assert.equal(check.verdict, "mismatch");
  assert.equal(check.reason, "timing drifts apart");
});

test("rejects irregular timing", () => {
  const uneven = timed(lantern).map((line, index) => ({ ...line, start: line.start + (index % 2 ? 2500 : -2500) }));
  assert.equal(compareLyrics(uneven, spotify).verdict, "mismatch");
});

test("cannot tell when the writing system differs", () => {
  const kana = ["あかいそらのした", "しろいふねがゆく", "とおいまちのひと", "ちいさなうたごえ", "ながいよるのあと"].map((text, index) => ({ start: index * 4000, end: null, text }));
  const romaji = ["akai sora no shita", "shiroi fune ga yuku", "tooi machi no hito", "chiisana utagoe", "nagai yoru no ato"].map((text, index) => ({ start: index * 4000, end: null, text }));
  const check = compareLyrics(romaji, { lines: kana, synced: true });
  assert.equal(check.verdict, "unknown");
  assert.equal(check.reason, "different writing system");
  assert.equal(compareLyrics(kana, { lines: kana, synced: true }).verdict, "match", "scripts without spaces are compared by letter");
});

test("cannot tell without enough Spotify lyrics", () => {
  for (const reference of [null, { lines: [], synced: false }, { lines: timed(lantern.slice(0, 2)), synced: true }]) {
    assert.equal(compareLyrics(timed(lantern), reference).verdict, "unknown");
  }
});

test("chooses the next record after a mismatch and prefers unshifted lyrics", () => {
  const candidate = (id, lines, extra = {}) => ({ id, ...track, duration: 80, lines, synced: true, wordSynced: false, credits: null, ...extra });
  const checked = [];
  const wrong = candidate("wrong", worded(timed(orchard)), { wordSynced: true });
  const shifted = candidate("shifted", timed(lantern, { first: 5800 }), { duration: 80 });
  const right = candidate("right", timed(lantern), { duration: 81 });
  const chosen = chooseVerified([shifted, right, wrong], spotify, track, 80, (entry, check, accepted) => checked.push([entry.id, accepted]));
  assert.deepEqual(checked, [["wrong", false], ["shifted", true], ["right", true]]);
  assert.equal(chosen.lines[0].start, 10_000);
  assert.equal(chosen.verified, true);
  assert.equal(chooseVerified([wrong], spotify, track, 80), null);
});

test("uses unchecked lyrics only when title, version, artist and duration agree", () => {
  const candidate = { id: "a", ...track, duration: 80, lines: timed(lantern), synced: true, wordSynced: false };
  assert.equal(chooseVerified([candidate], null, track, 80).verified, false);
  assert.equal(chooseVerified([candidate], null, track, 0), null, "track duration unknown");
  assert.equal(chooseVerified([{ ...candidate, duration: 0 }], null, track, 80), null, "candidate duration unknown");
  assert.equal(chooseVerified([{ ...candidate, title: "Paper Lanterns (Live)" }], null, track, 80), null);
});

test("counts word timing only when 80% of the lines have it", () => {
  const lines = timed(lantern.slice(0, 10));
  const withWords = (count) => lines.map((line, index) => index < count ? worded([line])[0] : line);
  assert.equal(hasWordTiming(withWords(8)), true);
  assert.equal(hasWordTiming(withWords(7)), false);
  const blocks = lines.map((line) => ({ ...line, words: [{ text: line.text, start: line.start, end: line.end }] }));
  assert.equal(hasWordTiming(blocks), false, "a whole line timed as one word");
});

test("reads LastWave lines and distrusts its word label", () => {
  const full = lastwaveToLines(lastwave(timed(lantern)));
  assert.equal(full.wordSynced, true);
  const [paper, lanterns] = full.lines[0].words;
  assert.equal(paper.end, lanterns.start, "a missing end lasts until the next word");
  assert.equal(full.lines[0].words.at(-1).end, full.lines[0].end);
  const partial = lastwaveToLines(lastwave(timed(lantern), { wordsOn: (index) => index < 5 }));
  assert.equal(partial.wordSynced, false);
  assert.equal(partial.lines[0].words, undefined);
  const mostly = lastwaveToLines(lastwave(timed(lantern), { wordsOn: (index) => index !== 3 }));
  assert.equal(mostly.wordSynced, true);
  assert.equal(mostly.lines[3].estimated, true, "the few other lines get estimated words");
  assert.equal(lastwaveToLines({ lines: [] }), null);
  assert.equal(lastwaveToLines(null), null);
});

test("joins LastWave syllables and attaches background vocals", () => {
  const { lines } = lastwaveToLines({
    lines: [
      { start: 0, end: 2000, text: "Lantern glow", words: [{ text: "Lan", start: 0 }, { text: "tern ", start: 300 }, { text: "glow", start: 900 }] },
      { start: 1500, end: 2200, text: "ooh", isBg: true, words: [{ text: "ooh", start: 1500 }] },
      { start: 3000, end: 4000, text: "Quiet sea", isBg: false, words: [{ text: "Quiet ", start: 3000, end: 3400 }, { text: "sea", start: 3500, end: 3900 }] }
    ]
  });
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0].words.map((word) => word.text), ["Lantern ", "glow"]);
  assert.equal(lines[0].words[0].parts.length, 2);
  assert.deepEqual(lines[0].background.map((word) => word.text), ["ooh"]);
  assert.equal(lines[1].words[0].end, 3400);
});
