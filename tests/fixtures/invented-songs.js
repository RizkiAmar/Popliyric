// Invented lyrics for tests. No real songs.
const lantern = [
  "Paper lanterns over the river", "Count the windows one by one", "Every boat is made of silver", "Every rope is made of sun",
  "Carry me past the sleeping harbour", "Carry me under the copper bell", "I left my coat with the baker's daughter", "She left a story I cannot tell",
  "Seven gulls on a crooked ladder", "Seven maps with the corners torn", "Nobody asked what the tide was after", "Nobody knew when the wind was born",
  "Hold the lamp a little higher", "Hold the line until it sings", "All the chimneys dream of fire", "All the kettles dream of wings"
];
const orchard = [
  "Yellow bicycles sleep in clover", "Grandfather whistles a broken tune", "Marbles roll when the picnic is over", "Somebody painted a hole in the moon",
  "Turnips argue behind the station", "Umbrellas gossip about the rain", "My left shoe wants a long vacation", "My right shoe wants a window train",
  "Pepper and plaster and purple feathers", "Quiet machinery hums below", "Tangled up in the postman's letters", "Wrapped in a blanket of radio"
];
const chorus = ["Ring it out for the painted mountain", "Ring it out for the quiet sea", "Ring it out for the frozen fountain"];

// Lines four seconds apart, starting at `first`. `at` can bend the times.
function timed(texts, { first = 10_000, step = 4000, at = (ms) => ms } = {}) {
  return texts.map((text, index) => ({ start: Math.round(at(first + index * step)), end: Math.round(at(first + index * step + step - 400)), text }));
}

// The same lines with every word timed.
function worded(lines) {
  return lines.map((line) => {
    const tokens = line.text.match(/\S+\s*/g);
    const length = (line.end - line.start) / tokens.length;
    const words = tokens.map((text, index) => {
      const start = Math.round(line.start + index * length);
      const end = Math.round(line.start + (index + 1) * length);
      return { text, start, end, parts: [{ start, end, length: text.trim().length }] };
    });
    return { ...line, words, opposite: false };
  });
}

function lrc(lines) {
  return lines.map(({ start, text }) => `[${String(Math.floor(start / 60000)).padStart(2, "0")}:${((start % 60000) / 1000).toFixed(2).padStart(5, "0")}] ${text}`).join("\n");
}

// A Lyricsfile document; `wordsOn` says which lines get word timing.
function lyricsfile(lines, wordsOn = () => true) {
  const quote = (text) => JSON.stringify(text);
  return ["version: '1.0'", "lines:", ...lines.flatMap((line, index) => [
    `- text: ${quote(line.text)}`, `  start_ms: ${line.start}`, `  end_ms: ${line.end}`,
    ...(wordsOn(index) ? ["  words:", ...worded([line])[0].words.flatMap((word) => [`  - text: ${quote(word.text)}`, `    start_ms: ${word.start}`, `    end_ms: ${word.end}`])] : [])
  ])].join("\n") + "\n";
}

// A LastWave answer. Its words often have no end time.
function lastwave(lines, { id = 1, title = "Paper Lanterns", artist = "Test Artist", durationMs = 80_000, wordsOn = () => true } = {}) {
  return {
    id, title, artist, durationMs, syncType: "word", source: "lastwave",
    lines: lines.map((line, index) => ({ start: line.start, end: line.end, text: line.text, isBg: false, ...(wordsOn(index) && { words: worded([line])[0].words.map(({ text, start }) => ({ text, start })) }) }))
  };
}

module.exports = { lantern, orchard, chorus, timed, worded, lrc, lyricsfile, lastwave };
