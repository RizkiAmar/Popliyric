(async function PopliyricExtension() {
  // ---------------------------------------------------------------------------
  // Spicy Lyrics parser (pure functions, no DOM). Times in the API are seconds;
  // the internal model uses milliseconds:
  //   line = { start, end, text, words: [{ text, start, end, parts }], opposite, background? }
  // `parts` keeps each syllable's timing so long notes wipe at their own pace.
  // ---------------------------------------------------------------------------
  const SPICY_PROVIDER_LABELS = { spicy_lyrics: "Spicy Lyrics (community)", apple_music: "Apple Music", spotify: "Spotify" };

  function secondsToMs(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value * 1000) : null;
  }

  // Keeps well-formed syllables in time order; broken ones are dropped.
  function parseSyllables(syllables) {
    if (!Array.isArray(syllables)) return [];
    const clean = [];
    for (const syllable of syllables) {
      if (!syllable || typeof syllable !== "object" || typeof syllable.Text !== "string") continue;
      const text = syllable.Text.trim();
      const start = secondsToMs(syllable.StartTime);
      const end = secondsToMs(syllable.EndTime);
      if (!text || start === null || end === null || end < start) continue;
      if (clean.length && start < clean[clean.length - 1].start) continue;
      // IsPartOfWord = true: this syllable continues into the next one without a space.
      clean.push({ text, start, end, joinsNext: syllable.IsPartOfWord === true && !/\s$/.test(syllable.Text) });
    }
    return clean;
  }

  function syllablesToWords(syllables) {
    const words = [];
    let current = null;
    syllables.forEach((syllable, index) => {
      if (!current) current = { text: "", start: syllable.start, end: syllable.end, parts: [] };
      current.text += syllable.text;
      current.end = Math.max(current.end, syllable.end);
      current.parts.push({ start: syllable.start, end: syllable.end, length: syllable.text.length });
      if (!syllable.joinsNext || index === syllables.length - 1) {
        words.push(current);
        current = null;
      }
    });
    words.forEach((word, index) => { if (index < words.length - 1) word.text += " "; });
    return words;
  }

  function parseSpicyLine(item) {
    if (!item || typeof item !== "object") return null;
    if (item.Type !== undefined && item.Type !== "Vocal") return null;
    // Use syllable times, not Lead.StartTime: with background vocals the line
    // start can be earlier than the first lead syllable.
    const words = syllablesToWords(parseSyllables(item.Lead?.Syllables));
    if (!words.length) return null;
    const background = [];
    if (Array.isArray(item.Background)) {
      for (const group of item.Background) {
        const groupWords = syllablesToWords(parseSyllables(group?.Syllables));
        if (!groupWords.length) continue;
        if (background.length) background[background.length - 1].text += " ";
        background.push(...groupWords);
      }
      background.sort((left, right) => left.start - right.start);
    }
    const line = {
      start: words[0].start,
      end: Math.max(...words.map((word) => word.end)),
      text: words.map((word) => word.text).join(""),
      words,
      opposite: item.OppositeAligned === true
    };
    if (background.length) line.background = background;
    return line;
  }

  function safeLinkUrl(value) {
    if (typeof value !== "string" || !value.trim()) return "";
    try {
      const url = new URL(value.trim());
      return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
    } catch (_) {
      return "";
    }
  }

  function parseSpicyCredits(body) {
    const writers = Array.isArray(body.SongWriters)
      ? body.SongWriters.filter((name) => typeof name === "string" && name.trim()).map((name) => name.trim())
      : [];
    const source = typeof body.source === "string" ? body.source.trim() : "";
    const attribution = body.UploadAttribution && typeof body.UploadAttribution === "object" ? body.UploadAttribution : body;
    const person = (value) => {
      if (!value || typeof value !== "object") return null;
      const username = typeof value.username === "string" ? value.username.trim() : "";
      return username ? { username, url: safeLinkUrl(value.url) } : null;
    };
    const isCommunity = source === "spicy_lyrics";
    return {
      writers,
      source,
      provider: source ? (SPICY_PROVIDER_LABELS[source] || source) : "",
      maker: isCommunity ? person(attribution.Maker || attribution.maker) : null,
      uploader: isCommunity ? person(attribution.Uploader || attribution.uploader) : null
    };
  }

  // Returns { ok: true, lines, credits } for valid syllable data, otherwise
  // { ok: false, reason } so the caller can fall back to Spotify's lyrics.
  function parseSpicyLyrics(payload) {
    if (!payload || typeof payload !== "object") return { ok: false, reason: "not-object" };
    if (payload.Status !== undefined && payload.Status !== 200) return { ok: false, reason: "status" };
    const body = payload.Body;
    if (!body || typeof body !== "object") return { ok: false, reason: "no-body" };
    if (body.Type !== "Syllable") return { ok: false, reason: "not-syllable" };
    if (!Array.isArray(body.Content)) return { ok: false, reason: "no-content" };
    const lines = body.Content.map(parseSpicyLine).filter(Boolean).sort((left, right) => left.start - right.start);
    if (!lines.length) return { ok: false, reason: "empty" };
    return { ok: true, lines, credits: parseSpicyCredits(body) };
  }

  // Shape summary for diagnostics: structure only, never lyric text or keys.
  function describeResponseShape(payload) {
    if (!payload || typeof payload !== "object") return { type: typeof payload };
    const body = payload.Body && typeof payload.Body === "object" ? payload.Body : null;
    return {
      Status: payload.Status,
      Type: payload.Type,
      keys: Object.keys(payload).slice(0, 12),
      bodyType: body?.Type,
      bodyKeys: body ? Object.keys(body).slice(0, 20) : null,
      contentLength: Array.isArray(body?.Content) ? body.Content.length : null
    };
  }

  // ---------------------------------------------------------------------------
  // Lyricsfile 1.0 (YAML) used by LRCLIB: `lines[]` with `text`, `start_ms`,
  // `end_ms` and optional `words[]`. A small YAML reader for this subset only
  // (block mappings and sequences, quoted and plain scalars, block scalars).
  // ---------------------------------------------------------------------------
  function parseYamlScalar(raw) {
    let value = String(raw).trim();
    if (!value) return null;
    if (value.startsWith('"')) {
      const escapes = { n: "\n", t: "\t", r: "\r", "0": "\0", '"': '"', "\\": "\\", "/": "/", " ": " " };
      let out = "";
      for (let i = 1; i < value.length; i += 1) {
        const char = value[i];
        if (char === '"') break;
        if (char !== "\\") { out += char; continue; }
        const next = value[++i];
        if (next === "u" || next === "x") {
          const size = next === "u" ? 4 : 2;
          const code = parseInt(value.substr(i + 1, size), 16);
          if (Number.isFinite(code)) out += String.fromCharCode(code);
          i += size;
        } else {
          out += escapes[next] ?? next ?? "";
        }
      }
      return out;
    }
    if (value.startsWith("'")) {
      let out = "";
      for (let i = 1; i < value.length; i += 1) {
        if (value[i] === "'") {
          if (value[i + 1] === "'") { out += "'"; i += 1; } else break;
        } else out += value[i];
      }
      return out;
    }
    const comment = value.search(/\s#/);
    if (comment >= 0) value = value.slice(0, comment).trimEnd();
    if (value === "~" || value === "null") return null;
    if (value === "true") return true;
    if (value === "false") return false;
    if (value === "[]") return [];
    if (value === "{}") return {};
    if (/^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(value)) return Number(value);
    return value;
  }

  function parseYamlSubset(source) {
    const lines = String(source).replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
    let index = 0;
    const indentOf = (line) => line.length - line.trimStart().length;
    const skippable = (line) => {
      const trimmed = line.trim();
      return !trimmed || trimmed.startsWith("#") || trimmed === "---" || trimmed === "...";
    };
    const skip = () => { while (index < lines.length && skippable(lines[index])) index += 1; };
    const isDash = (content) => content === "-" || content.startsWith("- ");

    const splitKey = (content) => {
      let key;
      let rest;
      if (content.startsWith('"') || content.startsWith("'")) {
        const quote = content[0];
        const close = content.indexOf(quote, 1);
        if (close < 0 || content[close + 1] !== ":") return null;
        key = parseYamlScalar(content.slice(0, close + 1));
        rest = content.slice(close + 2);
      } else {
        const match = /:(\s|$)/.exec(content);
        if (!match) return null;
        key = content.slice(0, match.index).trim();
        rest = content.slice(match.index + 1);
      }
      return { key, rest: rest.trim() };
    };

    const blockScalar = (indicator, parentIndent) => {
      const collected = [];
      let contentIndent = -1;
      while (index < lines.length) {
        const line = lines[index];
        if (line.trim() && indentOf(line) <= parentIndent) break;
        if (line.trim() && contentIndent < 0) contentIndent = indentOf(line);
        collected.push(line.trim() ? line.slice(Math.max(0, contentIndent)) : "");
        index += 1;
      }
      while (collected.length && !collected[collected.length - 1]) collected.pop();
      const text = indicator.startsWith(">") ? collected.join(" ").replace(/ {2,}/g, " ") : collected.join("\n");
      return indicator.includes("-") ? text : `${text}\n`;
    };

    const value = (rest, ownerIndent) => {
      if (/^[|>][-+]?$/.test(rest)) { return blockScalar(rest, ownerIndent); }
      if (rest) return parseYamlScalar(rest);
      skip();
      if (index >= lines.length) return null;
      const next = lines[index];
      const nextIndent = indentOf(next);
      if (nextIndent === ownerIndent && isDash(next.trim())) return sequence(nextIndent);
      if (nextIndent > ownerIndent) return node();
      return null;
    };

    const mapping = (indent) => {
      const result = {};
      for (;;) {
        skip();
        if (index >= lines.length) break;
        const line = lines[index];
        const lineIndent = indentOf(line);
        if (lineIndent < indent) break;
        if (lineIndent > indent) { index += 1; continue; }
        const content = line.trim();
        if (isDash(content)) break;
        const pair = splitKey(content);
        index += 1;
        if (pair) result[pair.key] = value(pair.rest, indent);
      }
      return result;
    };

    const sequence = (indent) => {
      const result = [];
      for (;;) {
        skip();
        if (index >= lines.length) break;
        const line = lines[index];
        const content = line.trim();
        if (indentOf(line) !== indent || !isDash(content)) break;
        const after = content.slice(1);
        if (!after.trim()) {
          index += 1;
          result.push(value("", indent));
          continue;
        }
        const itemIndent = indent + 1 + (after.length - after.trimStart().length);
        if (splitKey(after.trim())) {
          // Re-read the dash line as the first key of a mapping at the item's indent.
          lines[index] = " ".repeat(itemIndent) + after.trimStart();
          result.push(mapping(itemIndent));
        } else {
          index += 1;
          result.push(parseYamlScalar(after));
        }
      }
      return result;
    };

    const node = () => {
      skip();
      if (index >= lines.length) return null;
      const line = lines[index];
      return isDash(line.trim()) ? sequence(indentOf(line)) : mapping(indentOf(line));
    };

    return node();
  }

  function msValue(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  }

  // Converts a Lyricsfile document to the internal line model. Lines with
  // `words` become word-synced lines; lines with only times stay line-synced.
  function lyricsfileToLines(source) {
    let doc = null;
    try { doc = typeof source === "string" ? parseYamlSubset(source) : source; } catch (_) { return null; }
    if (!doc || typeof doc !== "object" || !Array.isArray(doc.lines)) return null;
    if (!/^1(\.|$)/.test(String(doc.version ?? ""))) return null;
    const lines = [];
    for (const item of doc.lines) {
      if (!item || typeof item !== "object") continue;
      const lineText = typeof item.text === "string" ? item.text.trim() : "";
      const words = [];
      if (Array.isArray(item.words)) {
        for (const word of item.words) {
          if (!word || typeof word !== "object" || typeof word.text !== "string" || !word.text.trim()) continue;
          const start = msValue(word.start_ms);
          const end = msValue(word.end_ms);
          if (start === null || end === null || end < start) continue;
          if (words.length && start < words[words.length - 1].start) continue;
          words.push({ text: word.text, start, end });
        }
      }
      if (words.length) {
        // Keep the source spacing when it already rebuilds the line (CJK lines have
        // no spaces); otherwise put one space between words.
        const joined = words.map((word) => word.text).join("");
        const keepSpacing = lineText && joined.replace(/\s+/g, " ").trim() === lineText.replace(/\s+/g, " ");
        words.forEach((word, wordIndex) => {
          const isLast = wordIndex === words.length - 1;
          word.text = keepSpacing ? (isLast ? word.text.trimEnd() : word.text) : word.text.trim() + (isLast ? "" : " ");
          word.parts = [{ start: word.start, end: word.end, length: Math.max(1, word.text.trim().length) }];
        });
        lines.push({
          start: words[0].start,
          end: Math.max(...words.map((word) => word.end)),
          text: words.map((word) => word.text).join("").trim(),
          words,
          opposite: false
        });
      } else if (lineText) {
        lines.push({ start: msValue(item.start_ms), end: msValue(item.end_ms), text: lineText });
      }
    }
    if (!lines.length) return null;
    const timed = lines.filter((line) => line.start !== null);
    timed.sort((left, right) => left.start - right.start);
    const synced = timed.length > 1 && timed.length === lines.length;
    return {
      lines: synced ? timed : lines,
      synced,
      wordSynced: synced && timed.some((line) => line.words)
    };
  }

  // LRC ("[mm:ss.xx] text") for line-synced fallbacks. Metadata tags are skipped,
  // and a line with several timestamps is repeated at each of them.
  function parseLrc(source) {
    const lines = [];
    for (const raw of String(source || "").replace(/\r\n?/g, "\n").split("\n")) {
      const stamps = [];
      let rest = raw;
      let match;
      while ((match = /^\s*\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/.exec(rest))) {
        const fraction = match[3] ? Number(match[3].padEnd(3, "0")) : 0;
        stamps.push(Number(match[1]) * 60000 + Number(match[2]) * 1000 + fraction);
        rest = rest.slice(match[0].length);
      }
      const text = rest.replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, "").trim();
      if (!stamps.length || !text) continue;
      for (const start of stamps) lines.push({ start, end: null, text });
    }
    lines.sort((left, right) => left.start - right.start);
    return lines;
  }

  // ---------------------------------------------------------------------------
  // Track matching for title-based lookups (LRCLIB, lrc.red, LastWave).
  // ---------------------------------------------------------------------------
  const MAX_DURATION_DIFFERENCE_S = 2; // the tolerance LRCLIB itself uses

  function foldText(value) {
    return String(value || "").toLocaleLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");
  }

  function plainWords(value) {
    return value.replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  }

  // Lowercase, no accents, no "(feat. ...)"/"[...]" or " - Remastered" suffixes.
  // What this drops is compared separately by versionTags().
  function normalizeTitle(value) {
    return plainWords(foldText(value).replace(/\s*[([][^)\]]*[)\]]\s*/g, " ").replace(/\s+[-–—]\s+.*$/, ""));
  }

  const FEATURING = /^\s*(?:feat|ft|featuring|with)\b/;
  const VERSION_MARKERS = [
    ["live", /\b(?:live|unplugged|concert|sessions?)\b/],
    ["acoustic", /\bacoustic\b/],
    ["remix", /\b(?:remix(?:ed)?|mixed|rework|bootleg|(?:club|dance|dub|extended|house|vip) mix)\b/],
    ["extended", /\bextended\b/],
    ["edit", /\bedit\b/],
    ["sped up", /\b(?:sped|speed) ?up\b|\bnightcore\b/],
    ["slowed", /\bslowed\b/],
    ["demo", /\b(?:demo|rehearsal)\b/],
    ["instrumental", /\binstrumental\b/],
    ["karaoke", /\bkaraoke\b/],
    ["a cappella", /\ba ?cappella\b/],
    ["alternate", /\b(?:alternat(?:e|ive)|outtake)\b/],
    ["reprise", /\breprise\b/],
    ["re-recorded", /\bre ?recorded\b/]
  ];
  // Words before "version" that do not change the recording's words or timing.
  const NEUTRAL_VERSION_WORDS = /\b(?:the|album|single|original|main|explicit|clean|deluxe|expanded|bonus|stereo|mono|remaster(?:ed)?|standard|\d{4})\b/g;

  // Markers in brackets or after " - " that name a different recording, such as
  // "live", "take 1" or "version taylors". A plain title such as "Live Forever"
  // has none, and "Remastered" or "2015 Mix" do not count.
  function versionTags(title) {
    const text = foldText(title).replace(/['’]/g, "");
    const parts = [...text.matchAll(/[([]([^)\]]*)[)\]]/g)].map((match) => match[1]);
    const suffix = /\s[-–—]\s+(.*)$/.exec(text)?.[1];
    if (suffix) parts.push(suffix.replace(/[([][^)\]]*[)\]]/g, " "));
    const tags = new Set();
    for (const part of parts) {
      if (FEATURING.test(part)) continue;
      const words = plainWords(part);
      let known = false;
      for (const [tag, pattern] of VERSION_MARKERS) {
        if (pattern.test(words)) {
          tags.add(tag);
          known = true;
        }
      }
      const take = /\btake (\d+)\b/.exec(words);
      if (take) tags.add(`take ${Number(take[1])}`);
      const named = /^(.*?)\bversion\b/.exec(words);
      const name = named ? named[1].replace(NEUTRAL_VERSION_WORDS, " ").replace(/\s+/g, " ").trim() : "";
      if (name && !known) tags.add(`version ${name}`);
    }
    return [...tags].sort();
  }

  function primaryArtist(artists) {
    return String(artists || "").split(/\s*(?:,|&|\bfeat\.?|\bft\.?|\bwith\b)\s*/i)[0].trim();
  }

  // Titles match when they are equal without their version suffixes and name the
  // same version, or when they are equal with everything written out.
  function sameTitle(left, right) {
    const complete = (value) => plainWords(foldText(value).replace(/[([]\s*(?:feat|ft|featuring|with)\b[^)\]]*[)\]]/g, " "));
    const full = complete(left);
    if (full && full === complete(right)) return true;
    const title = normalizeTitle(left);
    return Boolean(title) && title === normalizeTitle(right) && versionTags(left).join("|") === versionTags(right).join("|");
  }

  // A candidate matches when title, version and artist match and, when both
  // durations are known, they differ by at most 2 seconds.
  function matchesTrack(candidate, track, durationSeconds) {
    if (!candidate || !track) return false;
    const duration = Number(candidate.duration);
    if (durationSeconds && Number.isFinite(duration) && duration > 0 && Math.abs(duration - durationSeconds) > MAX_DURATION_DIFFERENCE_S) return false;
    if (!sameTitle(candidate.title, track.title)) return false;
    const artist = normalizeTitle(primaryArtist(track.artist));
    const candidateArtist = normalizeTitle(candidate.artist);
    const contains = (whole, part) => ` ${whole} `.includes(` ${part} `);
    return !artist || !candidateArtist || contains(candidateArtist, artist) || contains(artist, candidateArtist);
  }

  // The same, but nothing may be missing. Used when the lyrics themselves cannot
  // be checked, so title, version, artist and duration are all there is.
  function matchesTrackStrictly(candidate, track, durationSeconds) {
    return Boolean(matchesTrack(candidate, track, durationSeconds) && durationSeconds && Number(candidate.duration) > 0 &&
      normalizeTitle(candidate.artist) && normalizeTitle(primaryArtist(track.artist)));
  }

  // ---------------------------------------------------------------------------
  // Lyric verification: compares a candidate from a community source with
  // Spotify's lyrics for the playing track. Titles alone cannot tell that an
  // entry named "Take 1" holds the words of the finished song, or that its
  // timing belongs to another master.
  // ---------------------------------------------------------------------------
  // Share of words two lyrics have in common, in order. In the songs measured,
  // two transcriptions of one recording shared 95-99%, another version 76%, and
  // another song 12%.
  const TEXT_MATCH = 0.85;
  // Between the two limits the text alone does not decide: it is accepted only if
  // the timing agrees as well. Below this limit the words are too different.
  const TEXT_MISMATCH = 0.6;
  // Spotify's lines are placed by hand or by machine and are often some tenths of
  // a second off; more than a second is visibly out of sync.
  const MAX_START_DIFFERENCE_MS = 1000;
  // Difference between the start and the end of the song. A growing gap means
  // another tempo or edit, which no fixed shift can repair.
  const MAX_DRIFT_MS = 1500;
  // Shifting: the gap must be steady (its spread and its drift), seen on enough
  // lines in every part of the song, and small enough to be a longer intro and
  // not another arrangement.
  const MAX_SHIFT_VARIATION_MS = 700;
  const MIN_SHIFT_LINES = 8;
  const MAX_SHIFT_MS = 10_000;
  const MIN_TIMED_LINES = 4; // fewer comparable lines say nothing about timing
  const MIN_REFERENCE_WORDS = 20;
  const MIN_REFERENCE_LINES = 4;
  const MAX_SCRIPT_DIFFERENCE = 0.25; // share of letters, e.g. romaji against kanji
  const MAX_COMPARED_WORDS = 1200; // keeps the comparison to a few megabytes
  const SCRIPTS = [/\p{Script=Latin}/u, /\p{Script=Han}/u, /[\p{Script=Hiragana}\p{Script=Katakana}]/u, /\p{Script=Hangul}/u, /\p{Script=Cyrillic}/u];
  // Scripts without spaces between words are compared letter by letter.
  const LYRIC_WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}])[\p{L}\p{M}\p{N}])+/gu;

  function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((left, right) => left - right);
    const middle = sorted.length >> 1;
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  // Splits lines into comparable words, each with its start time when known, and
  // notes where every line begins. "[Chorus]" labels never count; ad-libs in
  // round brackets can be left out because sources differ in listing them.
  function tokenizeLyrics(lines, withoutAdLibs = false) {
    const words = [];
    const times = [];
    const lineStarts = [];
    for (const line of lines) {
      const depth = { "[": 0, "(": 0 };
      const clean = (text) => {
        let kept = "";
        for (const char of text) {
          if (char === "[" || (char === "(" && withoutAdLibs)) depth[char] += 1;
          else if (char === "]" && depth["["]) depth["["] -= 1;
          else if (char === ")" && depth["("]) depth["("] -= 1;
          else if (!depth["["] && !depth["("]) kept += char;
        }
        return foldText(kept).normalize("NFC").replace(/['’ʼ`]/g, "").match(LYRIC_WORD) || [];
      };
      const first = words.length;
      const add = (text, start) => clean(text).forEach((word, index) => {
        words.push(word);
        times.push(index ? null : start);
      });
      if (line.words?.length) {
        // Syllables without a space between them belong to one word.
        let text = "";
        let start = null;
        line.words.forEach((word, index) => {
          if (start === null) start = word.start;
          text += word.text;
          if (/\s$/.test(word.text) || index === line.words.length - 1) {
            add(text, start);
            text = "";
            start = null;
          }
        });
      } else {
        add(line.text, line.start);
      }
      if (words.length > first) lineStarts.push({ first, count: words.length - first, start: line.start });
      if (words.length >= MAX_COMPARED_WORDS) break;
    }
    return { words, times, lineStarts };
  }

  // Longest common subsequence: which candidate word stands for each reference word.
  function alignWords(candidate, reference) {
    const rows = candidate.length + 1;
    const columns = reference.length + 1;
    const table = new Uint16Array(rows * columns);
    for (let row = rows - 2; row >= 0; row -= 1) {
      for (let column = columns - 2; column >= 0; column -= 1) {
        const at = row * columns + column;
        table[at] = candidate[row] === reference[column] ? table[at + columns + 1] + 1 : Math.max(table[at + columns], table[at + 1]);
      }
    }
    const matches = new Array(reference.length).fill(-1);
    for (let row = 0, column = 0; row < candidate.length && column < reference.length;) {
      const at = row * columns + column;
      if (candidate[row] === reference[column]) {
        matches[column] = row;
        row += 1;
        column += 1;
      } else if (table[at + columns] >= table[at + 1]) row += 1;
      else column += 1;
    }
    return { matches, score: table[0] / Math.max(candidate.length, reference.length, 1) };
  }

  function writesDifferently(left, right) {
    const shares = (words) => {
      const letters = [...words.join("")];
      return SCRIPTS.map((script) => letters.filter((letter) => script.test(letter)).length / Math.max(1, letters.length));
    };
    const other = shares(right);
    return shares(left).some((share, index) => Math.abs(share - other[index]) >= MAX_SCRIPT_DIFFERENCE);
  }

  // Compares candidate lines with Spotify's lyrics ({ lines, synced }, or null).
  // verdict: "match", "mismatch" or "unknown". A match may carry shiftMs, the
  // amount to add to every time. offsetMs is Spotify's start minus the
  // candidate's; driftMs is how much that changes from start to end.
  function compareLyrics(candidateLines, reference) {
    const result = { verdict: "unknown", reason: "", textScore: null, offsetMs: null, driftMs: null, comparedLines: 0, shiftMs: 0 };
    const finish = (verdict, reason) => Object.assign(result, { verdict, reason });
    if (!reference?.lines?.length) return finish("unknown", "no Spotify lyrics");
    let expected = tokenizeLyrics(reference.lines);
    if (expected.words.length < MIN_REFERENCE_WORDS || reference.lines.length < MIN_REFERENCE_LINES) return finish("unknown", "Spotify lyrics too short");
    let candidate = tokenizeLyrics(candidateLines);
    if (!candidate.words.length) return finish("mismatch", "no words");
    if (writesDifferently(candidate.words, expected.words)) return finish("unknown", "different writing system");

    let aligned = alignWords(candidate.words, expected.words);
    if (aligned.score < TEXT_MATCH) {
      const shortCandidate = tokenizeLyrics(candidateLines, true);
      const shortExpected = tokenizeLyrics(reference.lines, true);
      if (shortExpected.words.length >= MIN_REFERENCE_WORDS && shortExpected.words.length + shortCandidate.words.length < expected.words.length + candidate.words.length) {
        const shorter = alignWords(shortCandidate.words, shortExpected.words);
        if (shorter.score > aligned.score) {
          aligned = shorter;
          candidate = shortCandidate;
          expected = shortExpected;
        }
      }
    }
    result.textScore = aligned.score;
    if (aligned.score < TEXT_MISMATCH) return finish("mismatch", "different words");

    // Start-time differences of Spotify's lines whose first words are all found in
    // a row. Lines may be split or joined differently in the candidate.
    const gaps = [];
    if (reference.synced) {
      for (const line of expected.lineStarts) {
        const needed = Math.min(3, line.count);
        const at = aligned.matches[line.first];
        if (needed < 2 || at < 0 || line.start === null || candidate.times[at] === null) continue;
        let inRow = true;
        for (let step = 1; step < needed; step += 1) inRow = inRow && aligned.matches[line.first + step] === at + step;
        if (inRow) gaps.push({ at: line.start, gap: line.start - candidate.times[at] });
      }
    }
    result.comparedLines = gaps.length;
    if (gaps.length < MIN_TIMED_LINES) {
      return aligned.score >= TEXT_MATCH ? finish("match", "words only") : finish("mismatch", "different words");
    }

    gaps.sort((left, right) => left.at - right.at);
    const values = gaps.map((entry) => entry.gap);
    const third = Math.max(1, Math.floor(values.length / 3));
    const offset = median(values);
    const drift = median(values.slice(-third)) - median(values.slice(0, third));
    const spread = median(values.map((value) => Math.abs(value - offset)));
    result.offsetMs = Math.round(offset);
    result.driftMs = Math.round(drift);
    if (Math.abs(drift) > MAX_DRIFT_MS) return finish("mismatch", "timing drifts apart");
    if (Math.abs(offset) <= MAX_START_DIFFERENCE_MS) {
      return spread <= MAX_START_DIFFERENCE_MS ? finish("match", "words and timing") : finish("mismatch", "irregular timing");
    }
    // Every third of Spotify's lyrics must contribute to a shift.
    const from = expected.lineStarts[0].start;
    const length = expected.lineStarts[expected.lineStarts.length - 1].start - from;
    const covered = new Set(gaps.map((entry) => Math.min(2, Math.floor(((entry.at - from) / Math.max(1, length)) * 3))));
    if (aligned.score >= TEXT_MATCH && gaps.length >= MIN_SHIFT_LINES && covered.size === 3 &&
      spread <= MAX_SHIFT_VARIATION_MS && Math.abs(drift) <= MAX_SHIFT_VARIATION_MS && Math.abs(offset) <= MAX_SHIFT_MS) {
      result.shiftMs = Math.round(offset);
      return finish("match", "words, steady offset");
    }
    return finish("mismatch", "different timing");
  }

  function shiftLyrics(lines, shiftMs) {
    if (!shiftMs) return lines;
    const move = (value) => typeof value === "number" ? Math.max(0, value + shiftMs) : value;
    const moveWord = (word) => ({ ...word, start: move(word.start), end: move(word.end), ...(word.parts && { parts: word.parts.map((part) => ({ ...part, start: move(part.start), end: move(part.end) })) }) });
    return lines.map((line) => ({
      ...line, start: move(line.start), end: move(line.end),
      ...(line.words && { words: line.words.map(moveWord) }),
      ...(line.background && { background: line.background.map(moveWord) })
    }));
  }

  // Picks the best acceptable candidate from one source. Candidates look like
  // { id, title, artist, duration, lines, synced, wordSynced, credits }. Word
  // timing goes before line timing before plain text; within a level a direct
  // match wins over a shifted one, and that over one that could not be checked.
  function chooseVerified(candidates, reference, track, durationSeconds, onCheck = () => {}) {
    const level = (candidate) => candidate.wordSynced ? 3 : candidate.synced ? 2 : 1;
    const distance = (candidate) => durationSeconds && Number(candidate.duration) > 0 ? Math.abs(candidate.duration - durationSeconds) : MAX_DURATION_DIFFERENCE_S;
    const sorted = [...candidates].sort((left, right) => level(right) - level(left) || distance(left) - distance(right));
    let best = null;
    for (const candidate of sorted) {
      if (best && level(candidate) < best.level) break;
      const check = compareLyrics(candidate.lines, reference);
      const accepted = check.verdict === "match" || (check.verdict === "unknown" && matchesTrackStrictly(candidate, track, durationSeconds));
      onCheck(candidate, check, accepted);
      if (!accepted) continue;
      const rank = check.verdict === "unknown" ? 1 : check.shiftMs ? 2 : 3;
      if (!best || rank > best.rank) best = { candidate, check, rank, level: level(candidate) };
      if (rank === 3) break;
    }
    if (!best) return null;
    const { candidate, check } = best;
    return {
      lines: shiftLyrics(candidate.lines, check.shiftMs), synced: candidate.synced, wordSynced: candidate.wordSynced,
      credits: candidate.credits, verified: check.verdict === "match"
    };
  }

  // Word timing counts only when at least 80% of the lines with text have it;
  // some entries are labelled word-synced with a handful of timed lines. A line
  // of several words timed as one block has no word timing either.
  const MIN_WORD_TIMED_LINES = 0.8;

  function hasWordTiming(lines) {
    const withText = lines.filter((line) => line.text);
    const timed = withText.filter((line) => line.words?.length > 1 || (line.words?.length === 1 && splitLineWords(line.text).length === 1));
    return withText.length > 0 && timed.length / withText.length >= MIN_WORD_TIMED_LINES;
  }

  // Finishes a parsed line list: with enough word timing the few lines without it
  // get estimated words, otherwise all of it is treated as line-synced.
  function settleWordTiming(lines, synced, durationMs = 0) {
    if (synced && hasWordTiming(lines)) return { lines: estimateWordTimings(lines, durationMs), synced, wordSynced: true };
    return { lines: lines.map(({ start, end, text }) => ({ start, end, text })), synced, wordSynced: false };
  }

  // Converts a LastWave response to the internal line model. syncType is not
  // trusted; word ends may be missing and then last until the next word.
  function lastwaveToLines(body) {
    if (!body || typeof body !== "object" || !Array.isArray(body.lines)) return null;
    const lines = [];
    for (const item of body.lines) {
      const text = typeof item?.text === "string" ? item.text.replace(/\s+/g, " ").trim() : "";
      if (!text) continue;
      const start = msValue(item.start);
      const end = msValue(item.end);
      const timed = (Array.isArray(item.words) ? item.words : [])
        .map((word) => ({ text: typeof word?.text === "string" ? word.text : "", start: msValue(word?.start), end: msValue(word?.end) }))
        .filter((word) => word.text.trim() && word.start !== null);
      const ordered = timed.every((word, index) => !index || word.start >= timed[index - 1].start);
      const spaced = timed.map((word) => word.text).join("").replace(/\s+/g, " ").trim() === text;
      const words = [];
      if (ordered) {
        timed.forEach((word, index) => {
          const isLast = index === timed.length - 1;
          const next = isLast ? end : timed[index + 1].start;
          const stop = word.end !== null && word.end >= word.start ? word.end : Math.max(word.start, next ?? word.start + 400);
          const piece = spaced ? word.text : `${word.text.trim()} `;
          const part = { start: word.start, end: stop, length: Math.max(1, piece.trim().length) };
          const previous = words[words.length - 1];
          // Syllables of one word arrive as separate entries without a space.
          if (previous && /[\p{L}\p{N}'’]$/u.test(previous.text) && /^[\p{L}\p{N}'’]/u.test(piece) && !CJK_PATTERN.test(previous.text + piece)) {
            previous.text += piece;
            previous.end = stop;
            previous.parts.push(part);
          } else {
            words.push({ text: piece, start: word.start, end: stop, parts: [part] });
          }
        });
        if (words.length) words[words.length - 1].text = words[words.length - 1].text.trimEnd();
      }
      const lead = lines[lines.length - 1];
      if (item.isBg === true) {
        if (lead && words.length) lead.background = [...(lead.background || []), ...words];
        continue;
      }
      lines.push(words.length
        ? { start: words[0].start, end: Math.max(end ?? 0, ...words.map((word) => word.end)), text, words, opposite: false }
        : { start, end, text });
    }
    if (!lines.length) return null;
    const synced = lines.length > 1 && lines.every((line) => line.start !== null);
    if (synced) lines.sort((left, right) => left.start - right.start);
    return settleWordTiming(lines, synced, msValue(body.durationMs) || 0);
  }

  // ---------------------------------------------------------------------------
  // Estimated word timing for line-synced lyrics: each line's time is spread
  // over its words in proportion to an estimate of their syllables, so a line
  // without word timing still sweeps left to right. It is an approximation and
  // is labelled as such in the player.
  // ---------------------------------------------------------------------------
  const CJK_PATTERN = /[぀-ヿ㐀-鿿가-힯豈-﫿]/;
  const ESTIMATE_MS_PER_SYLLABLE = 450;

  function estimateSyllables(word) {
    const clean = String(word).toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    if (!clean) return 0;
    if (CJK_PATTERN.test(clean)) return clean.length;
    const vowelGroups = clean.normalize("NFKD").replace(/[̀-ͯ]/g, "").match(/[aeiouy]+/g);
    return Math.max(1, vowelGroups ? vowelGroups.length : 1);
  }

  // Words with their trailing spaces; a CJK line written without spaces is split
  // per character.
  function splitLineWords(text) {
    const tokens = String(text || "").trim().match(/\S+\s*/g) || [];
    if (tokens.length === 1 && CJK_PATTERN.test(tokens[0]) && tokens[0].trim().length > 1) return [...tokens[0].trim()];
    return tokens;
  }

  function estimateWordTimings(lines, durationMs) {
    return lines.map((line, index) => {
      if (!line || line.start === null || !line.text || line.words) return line;
      const next = lines.slice(index + 1).find((candidate) => candidate?.start !== null && candidate.start > line.start);
      const end = line.end > line.start ? line.end
        : next ? next.start
          : durationMs > line.start ? durationMs : line.start + 4000;
      const tokens = splitLineWords(line.text);
      if (!tokens.length) return line;
      const weights = tokens.map((token) => estimateSyllables(token) + 0.35);
      const total = weights.reduce((sum, weight) => sum + weight, 0);
      // Singing rarely takes more than ~0.45 s per syllable, so a long pause before
      // the next line (an instrumental break) does not stretch the sweep.
      const available = end - line.start;
      const span = Math.max(Math.min(available * 0.92, total * ESTIMATE_MS_PER_SYLLABLE + 300), Math.min(available, 600));
      let cursor = line.start;
      const words = tokens.map((token, wordIndex) => {
        const length = (span * weights[wordIndex]) / total;
        const start = Math.round(cursor);
        cursor += length;
        const text = wordIndex === tokens.length - 1 ? token.trimEnd() : token;
        return { text, start, end: Math.round(cursor), parts: [{ start, end: Math.round(cursor), length: Math.max(1, text.trim().length) }] };
      });
      return { ...line, end: Math.round(line.start + span), words, opposite: false, estimated: true };
    });
  }

  // ---------------------------------------------------------------------------
  // Duets: when a line starts while an earlier one still has time to run, both
  // stay on screen, the earlier line on the left and the newer one on the right.
  // ---------------------------------------------------------------------------
  const DUET_MIN_OVERLAP_MS = 500;

  // For each line (as the most recently started one), the pair to show from its
  // start until the next line starts, or null for a single line. A line keeps its
  // side for the whole duet; a third voice replaces the line that ends first.
  function planDuets(lines) {
    let pair = null;
    return lines.map((line, index) => {
      const cutsShort = (other) => {
        const earlier = lines[other];
        return Boolean(line?.words && earlier?.words && earlier.end - line.start >= DUET_MIN_OVERLAP_MS);
      };
      if (!pair) pair = index > 0 && cutsShort(index - 1) ? { left: index - 1, right: index } : null;
      else if (!cutsShort(pair.left) && !cutsShort(pair.right)) pair = null;
      else if (lines[pair.left].end <= lines[pair.right].end) pair = { left: index, right: pair.right };
      else pair = { left: pair.left, right: index };
      return pair;
    });
  }

  const SPICY_TIMEOUT_MS = 5_000;
  const SPICY_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  const SPICY_NEGATIVE_TTL_MS = 10 * 60 * 1000;
  const SPICY_STORED_LIMIT = 100;
  const SPICY_MEMORY_LIMIT = 40;

  // ---------------------------------------------------------------------------
  // Title-based sources (LRCLIB, lrc.red, LastWave). Their results are checked
  // against Spotify's lyrics before use, and only accepted lyrics are cached,
  // already shifted if needed. They share the IndexedDB store under versioned
  // keys, so entries saved before lyrics were checked are never read again.
  // ---------------------------------------------------------------------------
  const APP_VERSION = "2.3.0";
  const APP_ID = `Popliyric/${APP_VERSION} (https://github.com/RizkiAmar/Popliyric)`;
  // lrc.red and LastWave ask browser apps to say who they are, with a link and a
  // way to get in touch, because scripts cannot set a User-Agent.
  const CLIENT_ID = `Popliyric/${APP_VERSION} (https://github.com/RizkiAmar/Popliyric; contact: https://github.com/RizkiAmar/Popliyric/issues)`;
  const VERIFIED_CACHE = "v2";
  // Lyrics that could not be checked, and lines without word timing, are looked
  // up again after a day.
  const UNVERIFIED_TTL_MS = 24 * 60 * 60 * 1000;
  const ISRC_PATTERN = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/;
  const REFERENCE_WAIT_MS = 2000;
  const SOURCE_BUSY = Symbol("busy");

  // Spotify's lyrics as the reference for checks. Waits for them at most two
  // seconds in total, but uses them later if they arrive after that.
  function createReference(spotifyTask) {
    let result = null;
    let wait = null;
    spotifyTask.then((lyrics) => { result = lyrics; }, () => {});
    return async () => {
      if (result) return result;
      if (!wait) wait = Promise.race([spotifyTask.catch(() => null), new Promise((resolve) => setTimeout(resolve, REFERENCE_WAIT_MS))]);
      await wait;
      return result;
    };
  }

  // The requested track's own duration. The player's value may already belong to
  // the next track by the time a request gets to run.
  function trackDurationSeconds(track) {
    return track?.durationMs > 0 ? track.durationMs / 1000 : 0;
  }

  // Retry-After in seconds or as a date; one minute when missing.
  function retryDelayMs(response) {
    const header = response.headers.get("Retry-After");
    const seconds = Number(header);
    const wait = header && Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header || "") - Date.now();
    return (Number.isFinite(wait) && wait > 0 ? wait : 60_000) + Math.random() * 2000;
  }

  // Logs what was decided and why, never the lyrics.
  function logCheck(source) {
    return (candidate, check, accepted) => {
      const seconds = (value) => `${value >= 0 ? "+" : ""}${(value / 1000).toFixed(2)} s`;
      const details = [
        check.textScore === null ? "" : `text ${Math.round(check.textScore * 100)}%`,
        check.offsetMs === null ? "" : `offset ${seconds(check.offsetMs)}, drift ${seconds(check.driftMs)}, ${check.comparedLines} lines`,
        check.shiftMs ? `shifted ${seconds(check.shiftMs)}` : ""
      ].filter(Boolean).join(", ");
      console.info(`[Popliyric] Lyric check: ${source} ${candidate.id} (${candidate.wordSynced ? "word" : candidate.synced ? "line" : "plain"}): ${check.verdict}, ${check.reason}${details ? ` (${details})` : ""} -> ${accepted ? "accepted" : "rejected"}`);
    };
  }

  // The three sources around a store ({ read, write, remove }) and Spotify's ISRC
  // lookup. fetch is passed in so tests can answer the requests.
  function createLyricSources({ fetch, store, readIsrc }) {
    // Memory and IndexedDB cache plus request sharing around one source. request()
    // returns accepted lyrics, null when there are none, or SOURCE_BUSY when the
    // source could not answer and nothing should be remembered.
    function createLyricSource(name, label, request) {
      const memory = new Map();
      const inFlight = new Map();
      const remember = (trackId, entry) => {
        memory.delete(trackId);
        memory.set(trackId, entry);
        while (memory.size > SPICY_MEMORY_LIMIT) memory.delete(memory.keys().next().value);
      };
      const load = async (trackId, track, getReference) => {
        const key = `${VERIFIED_CACHE}:${name}:${trackId}`;
        const stored = await store.read(key);
        if (stored?.data?.lines?.length && Date.now() - stored.savedAt <= stored.ttl) {
          remember(trackId, stored);
          return stored.data;
        }
        if (stored) store.remove(key);
        store.remove(`${name}:${trackId}`);
        let data = SOURCE_BUSY;
        try { data = await request(trackId, track, getReference); } catch (error) {
          console.warn(`[Popliyric] ${label} request failed:`, error?.name === "AbortError" ? "timed out" : (error?.message || error));
        }
        if (data === SOURCE_BUSY) return null;
        if (!data) {
          console.info(`[Popliyric] ${label} has no usable lyrics for this track.`);
          remember(trackId, { trackId: key, savedAt: Date.now(), ttl: SPICY_NEGATIVE_TTL_MS, data: null });
          return null;
        }
        const entry = { trackId: key, savedAt: Date.now(), ttl: data.verified && data.wordSynced ? SPICY_CACHE_TTL_MS : UNVERIFIED_TTL_MS, data };
        remember(trackId, entry);
        store.write(entry);
        return data;
      };
      return (trackId, track, getReference) => {
        if (!/^[A-Za-z0-9]{22}$/.test(trackId || "") || !track?.title || !track?.artist) return Promise.resolve(null);
        const cached = memory.get(trackId);
        if (cached && Date.now() - cached.savedAt <= cached.ttl) return Promise.resolve(cached.data);
        if (inFlight.has(trackId)) return inFlight.get(trackId);
        const task = load(trackId, track, getReference).catch(() => null).finally(() => inFlight.delete(trackId));
        inFlight.set(trackId, task);
        return task;
      };
    }

    // ---------------------------------------------------------------------------
    // LRCLIB (lrclib.net): free community lyrics, some with word timing. Looked up
    // by title, artist, album and duration; the client identifies itself with the
    // Lrclib-Client header as LRCLIB asks.
    // ---------------------------------------------------------------------------
    const LRCLIB_API = "https://lrclib.net/api";
    const LRCLIB_CREDITS = { writers: [], source: "lrclib", provider: "LRCLIB", providerUrl: "https://lrclib.net", maker: null, uploader: null };
    const LRCLIB_MAX_CHECKED = 6; // different versions compared per track
    let lrclibBlockedUntil = 0;

    async function lrclibGet(path, params) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), SPICY_TIMEOUT_MS);
      try {
        const response = await fetch(`${LRCLIB_API}${path}?${new URLSearchParams(params)}`, {
          headers: { "Lrclib-Client": APP_ID },
          signal: controller.signal
        });
        if (response.status === 429) {
          lrclibBlockedUntil = Date.now() + retryDelayMs(response);
          console.warn("[Popliyric] LRCLIB rate limit reached; trying it again later.");
          return { status: 429 };
        }
        if (response.status === 404) return { status: 404 };
        if (!response.ok) {
          console.warn("[Popliyric] LRCLIB responded with HTTP", response.status);
          return { status: response.status };
        }
        if (!/json/i.test(response.headers.get("Content-Type") || "")) return { status: 0 };
        return { status: 200, body: await response.json() };
      } finally {
        clearTimeout(timer);
      }
    }

    function lrclibRecordToResult(record) {
      if (!record || typeof record !== "object" || record.instrumental) return null;
      if (record.hasWordSync && typeof record.lyricsfile === "string") {
        const parsed = lyricsfileToLines(record.lyricsfile);
        const settled = parsed && settleWordTiming(parsed.lines, parsed.synced, Number(record.duration) * 1000 || 0);
        if (settled?.wordSynced) return settled;
      }
      if (typeof record.syncedLyrics === "string") {
        const lines = parseLrc(record.syncedLyrics);
        if (lines.length > 1) return { lines, synced: true, wordSynced: false };
      }
      if (typeof record.plainLyrics === "string") {
        const lines = record.plainLyrics.split(/\r?\n/).map((text) => text.trim()).filter(Boolean)
          .map((text) => ({ start: null, end: null, text }));
        if (lines.length) return { lines, synced: false, wordSynced: false };
      }
      return null;
    }

    // Matching records as candidates, without the many copies LRCLIB has of the
    // same lyrics under different albums.
    function lrclibCandidates(records, track, durationSeconds) {
      const seen = new Set();
      const candidates = [];
      for (const record of records) {
        const info = { id: `#${record?.id}`, title: record?.trackName, artist: record?.artistName, duration: record?.duration };
        if (!matchesTrack(info, track, durationSeconds)) continue;
        const result = lrclibRecordToResult(record);
        if (!result) continue;
        const signature = [result.wordSynced, result.synced, result.lines.map((line) => `${line.start}${line.text}`).join("\n")].join("|");
        if (seen.has(signature)) continue;
        seen.add(signature);
        candidates.push({ ...info, ...result, credits: LRCLIB_CREDITS });
      }
      const level = (candidate) => (candidate.wordSynced ? 2 : 0) + (candidate.synced ? 1 : 0);
      return candidates.sort((left, right) => level(right) - level(left)).slice(0, LRCLIB_MAX_CHECKED);
    }

    const fetchLrclibLyrics = createLyricSource("lrclib", "LRCLIB", async (trackId, track, getReference) => {
      if (Date.now() < lrclibBlockedUntil) return SOURCE_BUSY;
      const durationSeconds = trackDurationSeconds(track);
      const artist = primaryArtist(track.artist);
      const params = { track_name: track.title, artist_name: artist };
      if (track.album) params.album_name = track.album;
      if (durationSeconds) params.duration = String(Math.round(durationSeconds));
      const choose = async (records) => {
        const candidates = lrclibCandidates(records, track, durationSeconds);
        return candidates.length ? chooseVerified(candidates, await getReference(), track, durationSeconds, logCheck("LRCLIB")) : null;
      };

      const direct = await lrclibGet("/get", params);
      if (direct.status === 429) return SOURCE_BUSY;
      const records = direct.status === 200 && direct.body ? [direct.body] : [];
      // /get returns a single record; search when it has no word timing or was rejected.
      const first = records[0]?.hasWordSync ? await choose(records) : null;
      if (first?.wordSynced) return first;
      const search = await lrclibGet("/search", { track_name: track.title, artist_name: artist });
      if (search.status === 200 && Array.isArray(search.body)) records.push(...search.body);
      const chosen = await choose(records);
      return chosen || (search.status === 429 ? SOURCE_BUSY : null);
    });

    // ---------------------------------------------------------------------------
    // lrc.red: word-timed lyrics keyed by ISRC, free to use for apps that identify
    // themselves and credit it. Asked only when Spicy Lyrics and LRCLIB have no
    // word timing, to keep the load on the service low. The ISRC comes from
    // Spotify when available; otherwise lrc.red is searched by title and artist
    // and at most two matching candidates are tried. Entries with line timing only
    // are kept as a fallback.
    // ---------------------------------------------------------------------------
    const LRCRED_BASE = "https://lrc.red";
    const LRCRED_CREDITS = { writers: [], source: "lrcred", provider: "lrc.red", providerLabel: "Karaoke lyrics provided by ", providerUrl: "https://lrc.red", maker: null, uploader: null };
    let lrcredBlockedUntil = 0;
    async function lrcredFetch(path, asJson) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), SPICY_TIMEOUT_MS);
      try {
        const response = await fetch(`${LRCRED_BASE}${path}`, { headers: { "X-Client-ID": CLIENT_ID }, signal: controller.signal });
        if (response.status === 429 || response.status === 503) {
          lrcredBlockedUntil = Date.now() + retryDelayMs(response);
          console.warn(`[Popliyric] lrc.red is busy (HTTP ${response.status}); trying it again later.`);
          return { status: response.status };
        }
        if (!response.ok) {
          if (response.status !== 404) console.warn("[Popliyric] lrc.red responded with HTTP", response.status);
          return { status: response.status };
        }
        return { status: 200, body: asJson ? await response.json() : await response.text() };
      } finally {
        clearTimeout(timer);
      }
    }

    const fetchLrcredLyrics = createLyricSource("lrcred", "lrc.red", async (trackId, track, getReference) => {
      if (Date.now() < lrcredBlockedUntil) return SOURCE_BUSY;
      const durationSeconds = trackDurationSeconds(track);
      let best = null;
      let failed = false;
      // Reads one entry and keeps it if it is acceptable and better than the last.
      const tryEntry = async (isrc, info) => {
        const file = await lrcredFetch(`/s/${encodeURIComponent(isrc)}.lyricsfile.yaml`, false);
        failed = failed || (file.status !== 200 && file.status !== 404);
        const parsed = file.status === 200 ? lyricsfileToLines(file.body) : null;
        if (!parsed?.synced) return;
        const candidate = { ...info, id: isrc, credits: LRCRED_CREDITS, ...settleWordTiming(parsed.lines, true, durationSeconds * 1000) };
        const chosen = chooseVerified([candidate], await getReference(), track, durationSeconds, logCheck("lrc.red"));
        if (chosen && (!best || (chosen.wordSynced && !best.wordSynced))) best = chosen;
      };

      const isrc = await readIsrc(trackId);
      // An ISRC names the recording itself, so the entry needs no title match.
      if (isrc) await tryEntry(isrc, { title: track.title, artist: track.artist, duration: durationSeconds });
      if (!best?.wordSynced && Date.now() >= lrcredBlockedUntil) {
        const query = `${track.title} ${primaryArtist(track.artist)}`.trim();
        const search = await lrcredFetch(`/search.json?q=${encodeURIComponent(query)}`, true);
        failed = failed || (search.status !== 200 && search.status !== 404);
        const hits = search.status === 200 && Array.isArray(search.body?.hits) ? search.body.hits : [];
        const matching = hits
          .filter((hit) => hit && ISRC_PATTERN.test(String(hit.isrc).toUpperCase()) && hit.isrc.toUpperCase() !== isrc && matchesTrack(hit, track, durationSeconds))
          .sort((left, right) => Math.abs((left.duration || 0) - durationSeconds) - Math.abs((right.duration || 0) - durationSeconds))
          .slice(0, 2);
        for (const hit of matching) {
          await tryEntry(hit.isrc.toUpperCase(), { title: hit.title, artist: hit.artist, duration: hit.duration });
          if (best?.wordSynced || Date.now() < lrcredBlockedUntil) break;
        }
      }
      return best || (failed ? SOURCE_BUSY : null);
    });

    // ---------------------------------------------------------------------------
    // LastWave Lyrics (clashgram.org): word-timed lyrics without a key, for apps
    // that identify themselves and credit it. Asked last, and used only for word
    // timing. Its "tolerance" does not reject other durations, so the duration in
    // the answer is always checked here.
    // ---------------------------------------------------------------------------
    const LASTWAVE_API = "https://clashgram.org/v1/lyrics";
    const LASTWAVE_CREDITS = { writers: [], source: "lastwave", provider: "Lastwave Lyrics", providerUrl: "https://clashgram.org", maker: null, uploader: null };
    let lastwaveBlockedUntil = 0;

    async function lastwaveGet(params) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), SPICY_TIMEOUT_MS);
      try {
        const response = await fetch(`${LASTWAVE_API}?${new URLSearchParams(params)}`, { headers: { "X-Client-ID": CLIENT_ID }, signal: controller.signal });
        if (response.status === 429 || response.status === 503) {
          lastwaveBlockedUntil = Date.now() + retryDelayMs(response);
          console.warn(`[Popliyric] LastWave is busy (HTTP ${response.status}); trying it again later.`);
        } else if (!response.ok && response.status !== 404) {
          console.warn("[Popliyric] LastWave responded with HTTP", response.status);
        }
        return { status: response.status, body: response.status === 200 ? await response.json() : null };
      } finally {
        clearTimeout(timer);
      }
    }

    const fetchLastwaveLyrics = createLyricSource("lastwave", "LastWave", async (trackId, track, getReference) => {
      if (Date.now() < lastwaveBlockedUntil) return SOURCE_BUSY;
      const durationSeconds = trackDurationSeconds(track);
      const check = async (body, byId) => {
        const info = { id: `#${body?.id}`, title: body?.title, artist: body?.artist, duration: Number(body?.durationMs) / 1000 || 0 };
        // A Spotify ID already names the track; its title may be written differently.
        if (!matchesTrack(byId ? { ...track, duration: info.duration } : info, track, durationSeconds)) return null;
        const parsed = lastwaveToLines(body);
        if (!parsed?.wordSynced) {
          console.info(`[Popliyric] LastWave ${info.id} is not word-synced on enough lines.`);
          return null;
        }
        return chooseVerified([{ ...info, ...parsed, credits: LASTWAVE_CREDITS }], await getReference(), track, durationSeconds, logCheck("LastWave"));
      };

      const byId = await lastwaveGet({ spotify_id: trackId });
      if (byId.status !== 200 && byId.status !== 404) return SOURCE_BUSY;
      const first = byId.status === 200 ? await check(byId.body, true) : null;
      if (first) return first;
      const params = { title: track.title, artist: primaryArtist(track.artist), tolerance: String(MAX_DURATION_DIFFERENCE_S) };
      if (durationSeconds) params.duration = String(Math.round(durationSeconds));
      const byTitle = await lastwaveGet(params);
      if (byTitle.status !== 200) return byTitle.status === 404 ? null : SOURCE_BUSY;
      if (byId.body && byTitle.body?.id === byId.body.id) return null;
      return check(byTitle.body, false);
    });

    return { lrclib: fetchLrclibLyrics, lrcred: fetchLrcredLyrics, lastwave: fetchLastwaveLyrics };
  }

  // Fallback chain: word timing from Spicy Lyrics, LRCLIB, lrc.red, LastWave;
  // then line timing from Spotify, lrc.red, LRCLIB; then plain text from Spotify,
  // LRCLIB; then track information. Spicy Lyrics, LRCLIB and Spotify are asked at
  // once so a slow source does not delay the others; lrc.red and LastWave only
  // when the sources before them have no word timing that passes the check.
  // Failures stay invisible and are only logged.
  async function resolveLyrics({ trackId, track, spicyTask, spotifyTask, sources }) {
    const getReference = createReference(spotifyTask);
    const ask = (source) => trackId && track ? source(trackId, track, getReference) : Promise.resolve(null);
    const lrclibTask = ask(sources.lrclib);
    const from = (result) => ({ lines: result.lines, synced: result.synced, wordSynced: result.wordSynced, credits: result.credits, source: result.credits.source });

    const spicy = await spicyTask;
    if (spicy?.lines?.length) {
      return { lines: spicy.lines, synced: true, wordSynced: true, credits: spicy.credits, source: "spicy" };
    }
    const lrclib = await lrclibTask;
    if (lrclib?.wordSynced) return from(lrclib);
    const lrcred = await ask(sources.lrcred);
    if (lrcred?.wordSynced) return from(lrcred);
    const lastwave = await ask(sources.lastwave);
    if (lastwave?.wordSynced) return from(lastwave);

    const spotify = { ...(await spotifyTask), wordSynced: false, credits: null, source: "spotify" };
    if (spotify.lines.length && spotify.synced) return spotify;
    if (lrcred) return from(lrcred);
    if (lrclib?.synced) return from(lrclib);
    if (spotify.lines.length) return spotify;
    return lrclib ? from(lrclib) : spotify;
  }

  // Node (unit tests): expose the pure parsers and stop before touching the DOM.
  if (typeof window === "undefined" && typeof module === "object" && module && module.exports) {
    module.exports = { parseSpicyLyrics, describeResponseShape, SPICY_PROVIDER_LABELS, parseYamlSubset, lyricsfileToLines, parseLrc, normalizeTitle, primaryArtist, matchesTrack, estimateSyllables, splitLineWords, estimateWordTimings, planDuets, versionTags, matchesTrackStrictly, compareLyrics, shiftLyrics, chooseVerified, hasWordTiming, lastwaveToLines, createLyricSources, resolveLyrics };
    return;
  }

  const LYRICS_HOST = "https://spclient.wg.spotify.com/color-lyrics/v2";
  // Spicy Lyrics publishable key (sl_pk_...). It is public by design. Never put a
  // secret key (sl_sk_...) in this file. Leave empty to skip Spicy Lyrics and use
  // Spotify's line-synced lyrics only.
  const SPICY_PUBLISHABLE_KEY = "sl_pk_0ZVkYkZz2K6AfeM4VzGY2AqPrRbYBwm1BWCSQJjZRi8";
  const SPICY_API = "https://api.spicylyrics.org/v1/lyrics/";
  const DEFAULT_ACCENT = "#7c8493";
  const DEFAULT_SURFACE = "#17191f";
  const PILL_SIZE = { width: 390, height: 82 };
  const EXPANDED_SIZE = { width: 460, height: 352 };
  // The compact player can be widened by hand (height stays fixed); the chosen
  // width is remembered per viewer in localStorage.
  const PILL_MAX_WIDTH = 700;
  const PILL_WIDTH_KEY = "popliyric:pill-width";
  // Estimated word timing for line-synced lyrics; on unless the viewer turns it off.
  const ESTIMATE_KEY = "popliyric:estimate-words";
  // Compact background: the album artwork, blurred and dimmed.
  const PILL_ART_BLUR_PX = 18; // at the default 390px width
  const PILL_ART_BRIGHTNESS = 0.45;
  const PILL_ART_MAX_LEVEL = 75; // 0-255; very bright covers are dimmed further to stay below this
  const DEFAULT_PALETTE =["#46535c", "#2f3d47", "#1f2a32"];
  const COLLAPSE_BUTTON = (extraClass) => `<button type="button" class="island-button ${extraClass}" data-action="toggle-view" data-expanded="true" aria-label="Collapse lyrics" title="Collapse lyrics"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3.25 10L8 5.25 12.75 10" /></svg></button>`;
  const ART_PLACEHOLDER =`<svg class="art-placeholder" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>`;
  const REFRESH_MS = 500;
  const LYRICS_RETRY_MS = 30_000;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  while (!window.Spicetify?.Player || !window.Spicetify?.Topbar?.Button) {
    await wait(250);
  }

  if (window.__popliyricExtensionLoaded) return;
  window.__popliyricExtensionLoaded = true;

  const Player = Spicetify.Player;
  const state = {
    pipWindow: null,
    pipOpening: false,
    trackUri: "",
    trackKey: "",
    track: null,
    emptyTrackSince: 0,
    emptyTrackSamples: 0,
    lyrics: [],
    lyricsStatus: "missing",
    lyricsSynced: false,
    lyricsWordSynced: false,
    lyricsCredits: null,
    // Lines as the source sent them, kept so estimated word timing can be
    // switched on or off without fetching again.
    lyricsBase: null,
    lyricsBaseWordSynced: false,
    lyricsEstimated: false,
    estimateEnabled: loadEstimateEnabled(),
    lyricsRequestInFlight: false,
    requestVersion: 0,
    lastLyricsAttemptAt: 0,
    expanded: false,
    activeIndex: -1,
    positionMs: 0,
    durationMs: 0,
    isPlaying: false,
    playbackEventOverride: null,
    playbackAnchor: 0,
    wipeFrame: 0,
    refreshTimer: 0,
    artworkUrl: "",
    artworkColors: new Map(),
    pillWidth: loadPillWidth()
  };

  function loadEstimateEnabled() {
    try { return localStorage.getItem(ESTIMATE_KEY) !== "off"; } catch (_) { return true; }
  }

  // Stores the lines from a source and, when they only have line timing and the
  // viewer allows it, replaces them with estimated word timing.
  function useLyrics(lines, synced, wordSynced) {
    state.lyricsBase = lines;
    state.lyricsBaseWordSynced = Boolean(wordSynced);
    const estimate = state.estimateEnabled && synced && !wordSynced && lines.length > 1;
    const durationMs = Number(Player.getDuration?.()) || state.durationMs;
    state.lyrics = estimate ? estimateWordTimings(lines, durationMs) : lines;
    state.lyricsWordSynced = Boolean((wordSynced || estimate) && lines.length);
    state.lyricsEstimated = estimate;
  }

  function setEstimateEnabled(enabled) {
    state.estimateEnabled = enabled;
    try { localStorage.setItem(ESTIMATE_KEY, enabled ? "on" : "off"); } catch (_) {}
    if (state.lyrics.length && state.lyricsBase && state.lyricsSynced) {
      cancelWipeAnimation();
      useLyrics(state.lyricsBase, true, state.lyricsBaseWordSynced);
      state.activeIndex = -1;
      karaoke.dirty = true;
      karaoke.lastPosition = null;
    }
    renderAll();
  }

  function clampPillWidth(width) {
    return Math.round(Math.max(PILL_SIZE.width, Math.min(PILL_MAX_WIDTH, width)));
  }

  function loadPillWidth() {
    try {
      const saved = Number(localStorage.getItem(PILL_WIDTH_KEY));
      if (Number.isFinite(saved) && saved > 0) return clampPillWidth(saved);
    } catch (_) {}
    return PILL_SIZE.width;
  }

  function savePillWidth(width) {
    const next = clampPillWidth(width);
    if (next === state.pillWidth) return;
    state.pillWidth = next;
    try { localStorage.setItem(PILL_WIDTH_KEY, String(next)); } catch (_) {}
  }

  function pillSize() {
    return { width: state.pillWidth, height: PILL_SIZE.height };
  }

  function normalizeImage(url) {
    if (!url) return "";
    const value = String(url).trim();
    if (!value) return "";
    if (value.startsWith("spotify:image:")) return `https://i.scdn.co/image/${value.split(":").pop()}`;
    if (/^https?:\/\//i.test(value)) return value;
    if (value.startsWith("//")) return `https:${value}`;
    if (value.startsWith("/image/")) return `https://i.scdn.co${value}`;
    if (/^[a-z0-9]{20,}$/i.test(value)) return `https://i.scdn.co/image/${value}`;
    return value;
  }

  function safeText(value, fallback) {
    return typeof value === "string" && value.trim() ? value.trim() : fallback;
  }

  function readTrackFromSpotifyUi() {
    const links = Array.from(document.querySelectorAll('a[href*="uri=spotify"]'));
    let uri = "";
    for (const link of links) {
      try {
        const parsed = new URL(link.href, location.href);
        const candidate = parsed.searchParams.get("uri") || "";
        if (/^spotify:track:[a-z0-9]+$/i.test(candidate)) {
          uri = candidate;
          if (/now playing/i.test(link.getAttribute("aria-label") || "")) break;
        }
      } catch (_) {}
    }

    const nowPlayingWidget = document.querySelector('[data-testid="now-playing-widget"]') ||
      document.querySelector('[data-testid="nowplaying-widget"]');
    const label = links.map((link) => link.getAttribute("aria-label") || "")
      .find((value) => /^now playing:/i.test(value)) || "";
    const labelMatch = label.match(/^now playing:\s*(.+?)\s+by\s+(.+)$/i);
    const titleElement = nowPlayingWidget?.querySelector('[data-testid="context-item-link"]');
    const artistElement = nowPlayingWidget?.querySelector('[data-testid="context-item-info-subtitles"]');
    const pageTitle = document.title.split(" • ");
    const pageHasTrackTitle = pageTitle.length > 1 && !/^spotify(?: web player)?$/i.test(pageTitle[0].trim());
    const title = safeText(labelMatch?.[1] || titleElement?.textContent || (pageHasTrackTitle ? pageTitle[0] : ""), "");
    const artist = safeText(labelMatch?.[2] || artistElement?.textContent || (pageHasTrackTitle ? pageTitle[1] : ""), "");
    const artwork = nowPlayingWidget?.querySelector('img')?.src || "";
    if (!uri && !title) return null;
    return { uri, title, artist, album: "", durationMs: 0, artwork: normalizeImage(artwork) };
  }

  function trackFromItem(item) {
    if (!item || typeof item !== "object") return null;
    const metadata = item.metadata || {};
    const album = item.album || {};
    const artists = Array.isArray(item.artists)
      ? item.artists.map((artist) => typeof artist === "string" ? artist : artist?.name).filter(Boolean).join(", ")
      : "";
    const track = {
      uri: item.uri || metadata.entity_uri || metadata.uri || "",
      title: safeText(item.name || metadata.title || metadata.track_title, ""),
      artist: artists || safeText(metadata.artist_name || metadata.artist, ""),
      album: safeText(album.name || metadata.album_title || metadata.album_name, ""),
      durationMs: Number(item.duration?.milliseconds || metadata.duration) || 0,
      artwork: normalizeImage(
        album.images?.[0]?.url || metadata.image_url || metadata.image_xlarge_url || metadata.image_large_url || ""
      )
    };
    return track.uri || track.title ? track : null;
  }

  function sameTrack(left, right) {
    if (!left || !right) return false;
    if (left.uri && right.uri) return left.uri === right.uri;
    const leftTitle = left.title?.trim().toLocaleLowerCase();
    const rightTitle = right.title?.trim().toLocaleLowerCase();
    if (!leftTitle || !rightTitle || leftTitle !== rightTitle) return false;
    const leftArtist = left.artist?.trim().toLocaleLowerCase();
    const rightArtist = right.artist?.trim().toLocaleLowerCase();
    return !leftArtist || !rightArtist || leftArtist === rightArtist;
  }

  function readTrack() {
    // Sample current state only; event payloads can describe transient pause/transition state.
    const playerState = Player.data;
    const playerTrack = trackFromItem(playerState?.item || playerState?.track);
    const uiTrack = readTrackFromSpotifyUi();
    const queueTrack = trackFromItem(Spicetify.Queue?.track);
    const primary = playerTrack || uiTrack || queueTrack;
    if (!primary) return null;

    const related = [playerTrack, uiTrack, queueTrack]
      .filter((candidate) => candidate && sameTrack(primary, candidate));
    const firstValue = (field) => related.map((candidate) => candidate[field]).find((value) => typeof value === "string" && value.trim()) || "";
    return {
      uri: firstValue("uri"),
      title: firstValue("title"),
      artist: firstValue("artist"),
      album: firstValue("album"),
      durationMs: related.map((candidate) => candidate.durationMs).find((value) => value > 0) || 0,
      artwork: firstValue("artwork")
    };
  }

  function toTimestamp(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  }

  async function fetchLyrics(uri) {
    const trackId = uri?.split(":").pop();
    if (!trackId) {
      return { lines: [], synced: false };
    }

    const parseLyricsResponse = (response) => {
      const lyricPayload = response?.body?.lyrics || response?.lyrics;
      const sourceLines = Array.isArray(lyricPayload?.lines) ? lyricPayload.lines : [];
      const lines = sourceLines.map((line) => ({
        start: toTimestamp(line.startTimeMs),
        end: toTimestamp(line.endTimeMs),
        text: typeof line.words === "string" ? line.words.trim() : ""
      })).filter((line) => line.text);
      const distinctStartTimes = new Set(lines.map((line) => line.start).filter((start) => start !== null));
      const syncType = String(lyricPayload?.syncType || "").toUpperCase();
      return { lines, synced: syncType === "LINE_SYNCED" || (syncType !== "UNSYNCED" && distinctStartTimes.size > 1) };
    };

    if (Spicetify.Platform?.RequestBuilder) {
      try {
        const response = await Spicetify.Platform.RequestBuilder.build()
          .withHost(LYRICS_HOST)
          .withPath(`/track/${encodeURIComponent(trackId)}`)
          .withQueryParameters({ format: "json", vocalRemoval: false })
          .withEndpointIdentifier("/track/{trackId}")
          .send();
        const result = parseLyricsResponse(response);
        if (result.lines.length) return result;
      } catch (error) {
        console.warn("[Popliyric] RequestBuilder lyrics request failed:", error?.message || error);
      }
    }

    // RequestBuilder can return an empty body for tracks with available lyrics;
    // retry through the authenticated session endpoint used by Spotify's client.
    try {
      const platform = Spicetify.Platform;
      const token = platform?.AuthorizationAPI?.getState?.()?.token?.accessToken;
      if (!token) {
        console.warn("[Popliyric] No Spotify access token available for the lyrics retry.");
        return { lines: [], synced: false };
      }
      const response = await fetch(`${LYRICS_HOST}/track/${encodeURIComponent(trackId)}?format=json&vocalRemoval=false&market=from_token`, {
        headers: {
          Authorization: `Bearer ${token}`,
          "App-Platform": platform.PlatformData?.app_platform || "Win32_x86_64",
          "Spotify-App-Version": platform.version
        }
      });
      if (!response.ok) {
        console.warn("[Popliyric] Lyrics service responded with HTTP", response.status);
        return { lines: [], synced: false };
      }
      return parseLyricsResponse(await response.json());
    } catch (error) {
      console.warn("[Popliyric] Authenticated lyrics retry failed:", error?.message || error);
      return { lines: [], synced: false };
    }
  }

  // ---------------------------------------------------------------------------
  // Spicy Lyrics: fetch with cache. Positive results are kept for up to 30 days
  // in memory and IndexedDB; "no word-synced lyrics" is remembered for 10
  // minutes in memory only. Concurrent requests for a track share one fetch.
  // ---------------------------------------------------------------------------
  const spicyMemory = new Map();
  const spicyInFlight = new Map();
  let spicyBlockedUntil = 0;
  let spicyDbPromise = null;
  let spicyKeyWarningShown = false;

  function spicyKeyUsable() {
    const key = typeof SPICY_PUBLISHABLE_KEY === "string" ? SPICY_PUBLISHABLE_KEY.trim() : "";
    if (/^sl_sk_/i.test(key)) {
      if (!spicyKeyWarningShown) console.warn("[Popliyric] A secret Spicy Lyrics key was found and is ignored. Use a publishable key (sl_pk_...).");
      spicyKeyWarningShown = true;
      return false;
    }
    return /^sl_pk_[A-Za-z0-9_-]{16,}$/.test(key);
  }

  function rememberSpicy(trackId, entry) {
    spicyMemory.delete(trackId);
    spicyMemory.set(trackId, entry);
    while (spicyMemory.size > SPICY_MEMORY_LIMIT) spicyMemory.delete(spicyMemory.keys().next().value);
  }

  function openSpicyDb() {
    if (spicyDbPromise) return spicyDbPromise;
    spicyDbPromise = new Promise((resolve) => {
      try {
        const request = indexedDB.open("popliyric", 1);
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore("spicy", { keyPath: "trackId" });
          store.createIndex("savedAt", "savedAt");
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
        request.onblocked = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
    return spicyDbPromise;
  }

  function idbResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function readStoredSpicy(trackId) {
    const db = await openSpicyDb();
    if (!db) return null;
    try {
      return (await idbResult(db.transaction("spicy").objectStore("spicy").get(trackId))) || null;
    } catch (_) {
      return null;
    }
  }

  async function deleteStoredSpicy(trackId) {
    const db = await openSpicyDb();
    if (!db) return;
    try { await idbResult(db.transaction("spicy", "readwrite").objectStore("spicy").delete(trackId)); } catch (_) {}
  }

  async function writeStoredSpicy(entry) {
    const db = await openSpicyDb();
    if (!db) return;
    try {
      const store = db.transaction("spicy", "readwrite").objectStore("spicy");
      await idbResult(store.put(entry));
      let excess = (await idbResult(store.count())) - SPICY_STORED_LIMIT;
      if (excess <= 0) return;
      // Drop the oldest entries until the store is back under its size limit.
      const cursorRequest = store.index("savedAt").openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor || excess <= 0) return;
        cursor.delete();
        excess -= 1;
        cursor.continue();
      };
    } catch (error) {
      console.warn("[Popliyric] Could not store Spicy Lyrics cache:", error?.message || error);
    }
  }

  async function requestSpicyLyrics(trackId) {
    const stored = await readStoredSpicy(trackId);
    if (stored?.data?.lines?.length && Date.now() - stored.savedAt <= SPICY_CACHE_TTL_MS) {
      rememberSpicy(trackId, stored);
      return stored.data;
    }
    if (stored) deleteStoredSpicy(trackId);
    if (Date.now() < spicyBlockedUntil) return null;

    const rememberMissing = () => rememberSpicy(trackId, { trackId, savedAt: Date.now(), ttl: SPICY_NEGATIVE_TTL_MS, data: null });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SPICY_TIMEOUT_MS);
    try {
      const response = await fetch(`${SPICY_API}${encodeURIComponent(trackId)}`, {
        headers: { Authorization: `Bearer ${SPICY_PUBLISHABLE_KEY.trim()}` },
        signal: controller.signal
      });
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get("Retry-After"));
        spicyBlockedUntil = Date.now() + (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 60_000);
        console.warn("[Popliyric] Spicy Lyrics rate limit reached; using Spotify lyrics for now.");
        return null;
      }
      if (response.status === 401 || response.status === 403) {
        spicyBlockedUntil = Date.now() + 30 * 60 * 1000;
        // The API explains the refusal (for example origin_not_allowed when the
        // key's origin allowlist does not include https://xpui.app.spotify.com).
        let reason = "";
        try {
          const body = (await response.json())?.Body;
          reason = [body?.error, body?.message].filter((part) => typeof part === "string" && part).join(": ");
        } catch (_) {}
        console.warn(`[Popliyric] Spicy Lyrics rejected the request (HTTP ${response.status}${reason ? `, ${reason}` : ""}). Using Spotify lyrics; Spicy Lyrics is retried in 30 minutes or after restarting Spotify.`);
        return null;
      }
      if (response.status === 404) {
        console.info("[Popliyric] Spicy Lyrics has no word-synced lyrics for this track; using Spotify lyrics.");
        rememberMissing();
        return null;
      }
      if (!response.ok) {
        console.warn("[Popliyric] Spicy Lyrics responded with HTTP", response.status);
        return null;
      }
      let payload = null;
      try { payload = await response.json(); } catch (_) {
        console.warn("[Popliyric] Spicy Lyrics returned a response that is not JSON; using Spotify lyrics.");
        rememberMissing();
        return null;
      }
      const parsed = parseSpicyLyrics(payload);
      if (!parsed.ok) {
        if (parsed.reason !== "empty") {
          console.warn(`[Popliyric] Unrecognised Spicy Lyrics response (${parsed.reason}); using Spotify lyrics.`, describeResponseShape(payload));
        }
        rememberMissing();
        return null;
      }
      const entry = { trackId, savedAt: Date.now(), ttl: SPICY_CACHE_TTL_MS, data: { lines: parsed.lines, credits: parsed.credits } };
      rememberSpicy(trackId, entry);
      writeStoredSpicy(entry);
      return entry.data;
    } catch (error) {
      console.warn("[Popliyric] Spicy Lyrics request failed:", error?.name === "AbortError" ? "timed out" : (error?.message || error));
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function fetchSpicyLyrics(trackId) {
    if (!/^[A-Za-z0-9]{22}$/.test(trackId || "") || !spicyKeyUsable()) return Promise.resolve(null);
    const cached = spicyMemory.get(trackId);
    if (cached && Date.now() - cached.savedAt <= cached.ttl) return Promise.resolve(cached.data);
    if (spicyInFlight.has(trackId)) return spicyInFlight.get(trackId);
    const task = requestSpicyLyrics(trackId).catch(() => null).finally(() => spicyInFlight.delete(trackId));
    spicyInFlight.set(trackId, task);
    return task;
  }

  // Some Spotify builds answer the Web API without external_ids; after one such
  // answer the ISRC lookup is skipped for the rest of the session.
  let isrcWebApiUsable = true;

  // The recording's ISRC from Spotify's track metadata, or from Spotify's own
  // Web API through Spicetify (external_ids.isrc); empty when unavailable.
  async function readIsrc(trackId) {
    const item = Player.data?.item;
    const metadata = item?.uri === `spotify:track:${trackId}` ? item.metadata || {} : {};
    for (const [key, value] of Object.entries(metadata)) {
      const candidate = typeof value === "string" ? value.trim().toUpperCase() : "";
      if (/isrc/i.test(key) && ISRC_PATTERN.test(candidate)) return candidate;
    }
    if (!isrcWebApiUsable || typeof Spicetify.CosmosAsync?.get !== "function") return "";
    try {
      const track = await Spicetify.CosmosAsync.get(`https://api.spotify.com/v1/tracks/${trackId}`);
      const isrc = String(track?.external_ids?.isrc || "").trim().toUpperCase();
      if (ISRC_PATTERN.test(isrc)) return isrc;
    } catch (_) {}
    isrcWebApiUsable = false;
    console.info("[Popliyric] Spotify did not provide an ISRC; lrc.red is searched by title and artist for this session.");
    return "";
  }

  const lyricSources = createLyricSources({
    fetch: (...request) => fetch(...request),
    store: { read: readStoredSpicy, write: writeStoredSpicy, remove: deleteStoredSpicy },
    readIsrc
  });

  function fetchBestLyrics(uri) {
    const trackId = /^spotify:track:([A-Za-z0-9]{22})$/.exec(uri || "")?.[1];
    const track = state.track && state.track.uri === uri ? { ...state.track } : null;
    return resolveLyrics({
      trackId, track, sources: lyricSources,
      spotifyTask: fetchLyrics(uri).catch(() => ({ lines: [], synced: false })),
      spicyTask: trackId ? fetchSpicyLyrics(trackId) : Promise.resolve(null)
    });
  }

  function cancelWipeAnimation() {
    if (state.wipeFrame) {
      cancelAnimationFrame(state.wipeFrame);
      state.wipeFrame = 0;
    }
    if (karaoke.frame) {
      try { karaoke.frameWindow?.cancelAnimationFrame(karaoke.frame); } catch (_) {}
      karaoke.frame = 0;
    }
  }

  // ---------------------------------------------------------------------------
  // Word-by-word karaoke. Each word is a span with a --w custom property that
  // positions a soft-edged horizontal gradient. Per frame only the word being
  // sung changes; earlier words are set to full once and later words stay grey.
  // Frames run on the PiP window's own requestAnimationFrame so the effect keeps
  // running while Spotify's main window is minimized.
  // ---------------------------------------------------------------------------
  const KARAOKE_FULL = "110%";
  const KARAOKE_SEEK_MS = 1200;
  const karaoke = { frame: 0, frameWindow: null, targets: [], duetParts: [], duetPlan: [], duetPlanFor: null, dirty: true, lastPosition: null };

  function isWordMode() {
    return state.lyricsWordSynced && state.lyricsSynced && state.lyrics.length > 0 && Array.isArray(state.lyrics[0]?.words);
  }

  // Interpolated position: last value from Spotify plus local elapsed time.
  // Small backward corrections are held to avoid words flickering back; a jump
  // of more than KARAOKE_SEEK_MS counts as a seek and resets word progress.
  function karaokePosition() {
    const raw = state.positionMs + (state.isPlaying ? performance.now() - state.playbackAnchor : 0);
    const last = karaoke.lastPosition;
    let position = raw;
    if (last !== null) {
      const delta = raw - last;
      if (Math.abs(delta) > KARAOKE_SEEK_MS) resetKaraokeTargets();
      else if (state.isPlaying && delta < 0 && delta > -250) position = last;
    }
    karaoke.lastPosition = position;
    return position;
  }

  function resetKaraokeTargets() {
    for (const target of karaoke.targets) {
      for (const span of target.spans) {
        span.style.removeProperty("--w");
        span.classList.remove("now");
      }
      target.cursor = -1;
      target.done = -1;
      target.singing = -1;
    }
  }

  // The pair of line indexes on screen while two lines overlap, otherwise null.
  function currentDuet() {
    if (!isWordMode() || state.activeIndex < 0) return null;
    if (karaoke.duetPlanFor !== state.lyrics) {
      karaoke.duetPlanFor = state.lyrics;
      karaoke.duetPlan = planDuets(state.lyrics);
    }
    return karaoke.duetPlan[state.activeIndex] || null;
  }

  function collectKaraokeTargets() {
    resetKaraokeTargets();
    karaoke.targets = [];
    karaoke.duetParts = [];
    karaoke.dirty = false;
    const win = state.pipWindow;
    if (!win || win.closed || !state.lyrics[state.activeIndex]?.words) return;
    const doc = win.document;
    const duet = currentDuet();
    const add = (spans, words) => {
      if (words?.length && spans.length === words.length) karaoke.targets.push({ spans: [...spans], words, cursor: -1, done: -1, singing: -1 });
    };
    const preview = doc.getElementById("small-primary");
    for (const index of duet ? [duet.left, duet.right] : [state.activeIndex]) {
      const line = state.lyrics[index];
      const pillText = duet ? preview?.querySelector(`.duet-text[data-index="${index}"]`) : preview;
      if (pillText && preview.classList.contains("word-mode")) add(pillText.querySelectorAll(".word"), line.words);
      const listLine = doc.querySelector(`#lyrics-list .lyric-line[data-index="${index}"]`);
      if (listLine) {
        add(listLine.querySelectorAll(".lyric-lead .word"), line.words);
        add(listLine.querySelectorAll(".lyric-bg .word"), line.background);
      }
      // The voice that finishes first dims while the other one carries on.
      const other = duet && state.lyrics[index === duet.left ? duet.right : duet.left];
      if (other && line.end < other.end) {
        for (const element of [pillText?.parentElement, listLine]) if (element) karaoke.duetParts.push({ element, end: line.end });
      }
    }
    resetKaraokeTargets();
  }

  // Share of the word that has been sung, following each syllable's own timing.
  function wordProgress(word, position) {
    if (position >= word.end) return 1;
    if (position <= word.start) return 0;
    const parts = word.parts?.length ? word.parts : [{ start: word.start, end: word.end, length: 1 }];
    const total = parts.reduce((sum, part) => sum + part.length, 0) || 1;
    let sung = 0;
    for (const part of parts) {
      if (position >= part.end) { sung += part.length; continue; }
      if (position > part.start) sung += part.length * (position - part.start) / Math.max(1, part.end - part.start);
      break;
    }
    return Math.min(1, sung / total);
  }

  function updateKaraokeTarget(target, position, reduceMotion) {
    const { spans, words } = target;
    let index = target.cursor;
    if (index >= words.length || (index >= 0 && words[index].start > position)) {
      // Moved backwards (seek): clear the line and recompute from the start.
      for (const span of spans) {
        span.style.removeProperty("--w");
        span.classList.remove("now");
      }
      index = -1;
      target.done = -1;
      target.singing = -1;
    }
    while (index + 1 < words.length && words[index + 1].start <= position) index += 1;
    for (let previous = target.done + 1; previous < index; previous += 1) spans[previous].style.setProperty("--w", KARAOKE_FULL);
    target.done = Math.max(target.done, index - 1);
    if (index >= 0) {
      const progress = reduceMotion ? 1 : wordProgress(words[index], position);
      spans[index].style.setProperty("--w", `${(progress * 120 - 10).toFixed(1)}%`);
    }
    target.cursor = index;
    // The word being sung lifts slightly ("now") and settles once it ends.
    const singing = index >= 0 && position < words[index].end ? index : -1;
    if (target.singing !== singing) {
      if (target.singing >= 0) spans[target.singing]?.classList.remove("now");
      if (singing >= 0) spans[singing].classList.add("now");
      target.singing = singing;
    }
  }

  function applyWordWipe() {
    const win = state.pipWindow;
    if (!win || win.closed) return;
    if (karaoke.dirty) collectKaraokeTargets();
    const position = karaokePosition();
    const reduceMotion = Boolean(win.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    for (const target of karaoke.targets) updateKaraokeTarget(target, position, reduceMotion);
    for (const part of karaoke.duetParts) part.element.classList.toggle("done", position >= part.end);
    scrollPillToWord(win.document);
    if (state.isPlaying && !karaoke.frame) {
      karaoke.frameWindow = win;
      karaoke.frame = win.requestAnimationFrame(karaokeFrame);
    }
  }

  // Word-mode version of the compact scroll fallback: a line too long to fit at
  // 13 px follows the word being sung instead of the line's overall progress.
  function scrollPillToWord(doc) {
    const follow = (text, place) => {
      const target = karaoke.targets.find((candidate) => candidate.spans[0]?.parentElement === text);
      const span = target?.spans[Math.max(0, target.cursor)];
      if (!text || !span) return;
      // Measured from the text's own top, so the current scroll offset cancels out,
      // and rounded to whole rows, so the lift of the word being sung does not count.
      const rowHeight = parseFloat(text.style.fontSize) * PILL_LINE_HEIGHT;
      const row = Math.max(1, Math.round((span.getBoundingClientRect().bottom - text.getBoundingClientRect().top) / rowHeight));
      text.style.transform = `translateY(${(-place(row, rowHeight)).toFixed(1)}px)`;
    };
    const clamp = (offset, range) => Math.max(0, Math.min(range, offset));
    if (pillFit.overflow) {
      follow(doc.getElementById("small-primary"), (row, rowHeight) => clamp(row * rowHeight - pillFit.viewportHeight * 0.6, pillFit.scrollRange));
    }
    // A duet voice shows two whole rows: the one being sung and the next.
    for (const part of pillFit.duet) follow(part.text, (row, rowHeight) => clamp((row - 1) * rowHeight, part.scrollRange));
  }

  function karaokeFrame() {
    karaoke.frame = 0;
    const win = state.pipWindow;
    if (!win || win.closed || !isWordMode() || !state.isPlaying) return;
    // Switch lines from the frame loop so a new line appears with its first word.
    if (getCurrentIndex(karaokePosition()) !== state.activeIndex) {
      renderLyricMode();
      return;
    }
    applyWordWipe();
  }

  function cacheArtworkColor(url, color) {
    state.artworkColors.delete(url);
    state.artworkColors.set(url, color);
    while (state.artworkColors.size > 40) {
      state.artworkColors.delete(state.artworkColors.keys().next().value);
    }
  }

  function getCurrentIndex(positionMs) {
    if (!state.lyricsSynced || !state.lyrics.length) return -1;
    let active = -1;
    for (let index = 0; index < state.lyrics.length; index += 1) {
      const start = state.lyrics[index].start;
      if (start === null) continue;
      if (positionMs >= start) active = index;
      else break;
    }
    active = active < 0 ? 0 : active;
    // Word-synced lyrics: stay on the current line during small position
    // corrections around a line boundary instead of flickering back.
    const current = state.lyrics[state.activeIndex];
    if (isWordMode() && current && active === state.activeIndex - 1 && positionMs > current.start - 300) {
      return state.activeIndex;
    }
    return active;
  }

  function getLineEnd(index) {
    const line = state.lyrics[index];
    const next = state.lyrics[index + 1];
    if (line?.end !== null && line?.end > line?.start) return line.end;
    if (next?.start !== null && next?.start > line?.start) return next.start;
    if (state.durationMs > line?.start) return state.durationMs;
    return null;
  }

  function currentWipeProgress() {
    const line = state.lyrics[state.activeIndex];
    const end = getLineEnd(state.activeIndex);
    if (!state.lyricsSynced || !line || line.start === null || end === null || end <= line.start) return null;
    const position = state.positionMs + (state.isPlaying ? performance.now() - state.playbackAnchor : 0);
    return Math.max(0, Math.min(100, ((position - line.start) / (end - line.start)) * 100));
  }

  function applyWipe() {
    const win = state.pipWindow;
    if (!win || win.closed) return;
    if (isWordMode()) {
      applyWordWipe();
      return;
    }
    const progress = currentWipeProgress();
    const preview = win.document.getElementById("small-primary");
    const activeLine = win.document.querySelector(".lyric-line.active");
    for (const element of [preview, activeLine]) {
      if (!element) continue;
      if (progress === null) {
        element.style.removeProperty("--lyric-progress");
        element.classList.add("static-highlight");
      } else {
        element.style.setProperty("--lyric-progress", `${progress.toFixed(2)}%`);
        element.classList.remove("static-highlight");
      }
    }
    scrollPillText(progress);
    if (state.isPlaying && progress !== null && progress < 100 && !state.wipeFrame) {
      state.wipeFrame = requestAnimationFrame(tickWipe);
    }
  }

  function tickWipe() {
    state.wipeFrame = 0;
    applyWipe();
  }

  // Compact lyric fitting: try 16 -> 13 px until the text fits the 54 px viewport
  // (two lines at 16/15 px, three at 14/13 px). Text that still does not fit at
  // 13 px scrolls with the wipe instead of being cut off with an ellipsis.
  const PILL_FONT_SIZES = [16, 15, 14, 13];
  const PILL_TEXT_MAX_HEIGHT = 54;
  const PILL_TITLE_MAX_HEIGHT = 42;
  const PILL_LINE_HEIGHT = 1.25; // same as .lyric-preview
  const DUET_FONT_SIZES = [14, 13];
  const pillFit = { key: "", overflow: false, scrollRange: 0, viewportHeight: 0, duet: [] };

  // Both voices share one size and get up to two lines each; a voice that still
  // does not fit scrolls on its own, following its own words.
  function fitDuetText(preview) {
    const texts = [...preview.querySelectorAll(".duet-text")];
    preview.style.fontSize = "";
    for (const size of DUET_FONT_SIZES) {
      for (const text of texts) text.style.fontSize = `${size}px`;
      if (texts.every((text) => text.scrollHeight <= text.parentElement.clientHeight + 1)) return;
    }
    const twoRows = 2 * PILL_LINE_HEIGHT * DUET_FONT_SIZES[DUET_FONT_SIZES.length - 1];
    pillFit.duet = texts
      .map((text) => ({ text, scrollRange: text.scrollHeight - twoRows }))
      .filter((part) => part.scrollRange > 1);
    for (const part of pillFit.duet) part.text.parentElement.style.maxHeight = `${twoRows}px`;
  }

  // Returns true when the text still overflows at the smallest size.
  function fitFontSize(element, maxHeight) {
    for (const size of PILL_FONT_SIZES) {
      element.style.fontSize = `${size}px`;
      if (element.scrollHeight <= maxHeight + 1) return false;
    }
    return true;
  }

  function fitPillText() {
    const win = state.pipWindow;
    if (!win || win.closed) return;
    const doc = win.document;
    const island = doc.getElementById("island");
    const copy = doc.querySelector(".collapsed-copy");
    // Measuring needs the compact view on screen; it is refitted after collapsing.
    if (!island || !copy || island.classList.contains("expanded") || !copy.clientWidth) return;
    const preview = doc.getElementById("small-primary");
    const title = doc.getElementById("small-title");
    const trackInfo = island.dataset.mode === "track-info";
    const key = [copy.clientWidth, trackInfo, trackInfo ? title.textContent : preview.textContent].join("|");
    if (key === pillFit.key) return;
    pillFit.key = key;
    if (trackInfo) {
      fitFontSize(title, PILL_TITLE_MAX_HEIGHT);
      return;
    }
    preview.style.transform = "";
    pillFit.overflow = false;
    pillFit.duet = [];
    if (preview.classList.contains("duet")) {
      fitDuetText(preview);
      return;
    }
    pillFit.overflow = fitFontSize(preview, PILL_TEXT_MAX_HEIGHT);
    pillFit.viewportHeight = preview.parentElement.clientHeight;
    pillFit.scrollRange = Math.max(0, preview.scrollHeight - pillFit.viewportHeight);
    if (pillFit.overflow) scrollPillText(currentWipeProgress());
  }

  // Keeps the part being sung in view: the wipe edge stays about 60% down the
  // viewport, from the first line to the last.
  function scrollPillText(progress) {
    if (!pillFit.overflow) return;
    const preview = state.pipWindow?.document.getElementById("small-primary");
    if (!preview) return;
    const total = pillFit.scrollRange + pillFit.viewportHeight;
    const edge = progress === null ? 0 : (progress / 100) * total;
    const offset = Math.max(0, Math.min(pillFit.scrollRange, edge - pillFit.viewportHeight * 0.6));
    preview.style.transform = `translateY(${(-offset).toFixed(1)}px)`;
  }

  function formatTime(milliseconds) {
    const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = String(totalSeconds % 60).padStart(2, "0");
    return `${minutes}:${seconds}`;
  }

  function setArtwork(url) {
    const win = state.pipWindow;
    if (!win || win.closed) return;
    const images = win.document.querySelectorAll("img[data-artwork]");
    if (!url) {
      state.artworkUrl = "";
      for (const image of images) {
        image.removeAttribute("src");
        image.classList.remove("image-error");
        delete image.dataset.source;
        image.style.opacity = "1";
      }
      applyArtworkColor("");
      return;
    }
    for (const image of images) {
      if (image.dataset.source === url) continue;
      image.dataset.source = url;
      image.classList.remove("image-error");
      image.style.opacity = "0.55";
      image.onload = () => {
        if (!state.pipWindow || state.pipWindow.closed || image.dataset.source !== url) return;
        requestAnimationFrame(() => { image.style.opacity = "1"; });
      };
      image.onerror = () => {
        if (image.dataset.source !== url) return;
        image.removeAttribute("src");
        image.classList.add("image-error");
        image.style.opacity = "1";
      };
      image.src = url;
    }
    if (url !== state.artworkUrl) {
      state.artworkUrl = url;
      applyArtworkColor(url);
    }
  }

  function rgbToHsl(red, green, blue) {
    const maximum = Math.max(red, green, blue);
    const minimum = Math.min(red, green, blue);
    const delta = maximum - minimum;
    const lightness = (maximum + minimum) / 2;
    let hue = 0;
    let saturation = 0;
    if (delta > 0) {
      saturation = delta / (1 - Math.abs(2 * lightness - 1));
      if (maximum === red) hue = ((green - blue) / delta) % 6;
      else if (maximum === green) hue = (blue - red) / delta + 2;
      else hue = (red - green) / delta + 4;
      hue = (hue * 60 + 360) % 360;
    }
    return { hue, saturation: Math.min(1, saturation), lightness };
  }

  function hslToRgb(hue, saturation, lightness) {
    const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
    const segment = hue / 60;
    const second = chroma * (1 - Math.abs((segment % 2) - 1));
    const [red, green, blue] = segment < 1 ? [chroma, second, 0]
      : segment < 2 ? [second, chroma, 0]
        : segment < 3 ? [0, chroma, second]
          : segment < 4 ? [0, second, chroma]
            : segment < 5 ? [second, 0, chroma]
              : [chroma, 0, second];
    const offset = lightness - chroma / 2;
    return [red + offset, green + offset, blue + offset];
  }

  function relativeLuminance([red, green, blue]) {
    const linear = (channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
  }

  // Turns a sampled artwork color into a dark tone that keeps white text at a
  // contrast ratio of at least 4.5:1 (relative luminance <= 0.183).
  function toReadableDark({ hue, saturation, lightness }) {
    const isGray = saturation < 0.12;
    const darkSaturation = isGray ? saturation * 0.6 : Math.max(0.26, Math.min(0.7, saturation * 0.85));
    let darkLightness = Math.max(0.1, Math.min(0.3, lightness * 0.5 + 0.06));
    while (darkLightness > 0.05 && relativeLuminance(hslToRgb(hue, darkSaturation, darkLightness)) > 0.15) {
      darkLightness -= 0.02;
    }
    return `hsl(${Math.round(hue)} ${Math.round(darkSaturation * 100)}% ${Math.round(darkLightness * 100)}%)`;
  }

  // Picks up to three dominant artwork colors whose hues are visibly distinct.
  function extractArtworkPalette(image) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(image, 0, 0, 32, 32);
    const pixels = context.getImageData(0, 0, 32, 32).data;
    const buckets = new Map();
    let sampled = 0;
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index + 3] < 160) continue;
      sampled += 1;
      const key = `${pixels[index] >> 4}:${pixels[index + 1] >> 4}:${pixels[index + 2] >> 4}`;
      const bucket = buckets.get(key) || { count: 0, red: 0, green: 0, blue: 0 };
      bucket.count += 1;
      bucket.red += pixels[index];
      bucket.green += pixels[index + 1];
      bucket.blue += pixels[index + 2];
      buckets.set(key, bucket);
    }
    if (!sampled) return null;

    const candidates = [...buckets.values()].map((bucket) => {
      const hsl = rgbToHsl(bucket.red / bucket.count / 255, bucket.green / bucket.count / 255, bucket.blue / bucket.count / 255);
      const usable = hsl.lightness > 0.06 && hsl.lightness < 0.94;
      return { ...hsl, count: bucket.count, score: bucket.count * (0.3 + 0.7 * hsl.saturation) * (usable ? 1 : 0.15) };
    }).sort((left, right) => right.score - left.score);

    const minimumShare = Math.max(6, sampled * 0.025);
    const hueDistance = (left, right) => Math.min(Math.abs(left - right), 360 - Math.abs(left - right));
    const isDistinct = (candidate, picked) => {
      const candidateGray = candidate.saturation < 0.12;
      const pickedGray = picked.saturation < 0.12;
      if (candidateGray && pickedGray) return Math.abs(candidate.lightness - picked.lightness) >= 0.25;
      if (candidateGray || pickedGray) return true;
      return hueDistance(candidate.hue, picked.hue) >= 28;
    };

    const palette = [];
    for (const candidate of candidates) {
      if (palette.length && candidate.count < minimumShare) continue;
      if (palette.every((picked) => isDistinct(candidate, picked))) palette.push(candidate);
      if (palette.length === 3) break;
    }
    if (!palette.length) return null;
    if (palette.length === 1) {
      const [only] = palette;
      palette.push({ ...only, hue: (only.hue + 18) % 360, lightness: only.lightness * 0.6 });
    }
    return { colors: palette.map(toReadableDark) };
  }

  function applyPalette(island, palette) {
    if (!island) return;
    const colors = Array.isArray(palette?.colors) && palette.colors.length ? palette.colors : DEFAULT_PALETTE;
    const [first, second = first, third = second] = colors;
    island.style.setProperty("--accent", first);
    island.style.setProperty("--c1", first);
    island.style.setProperty("--c2", second);
    island.style.setProperty("--c3", third);
  }

  // Paints the blurred, dimmed artwork once into a small canvas that CSS stretches
  // over the pill, so no blur has to be recomputed while the pill animates.
  function paintPillArt(canvas, image) {
    const size = 128;
    canvas.width = canvas.height = size;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return false;
    const blur = PILL_ART_BLUR_PX * size / PILL_SIZE.width;
    const bleed = blur * 2; // keeps the blur's transparent edge outside the canvas
    context.filter = `blur(${blur.toFixed(2)}px)`;
    context.drawImage(image, -bleed, -bleed, size + bleed * 2, size + bleed * 2);
    context.filter = "none";
    // Only the middle band of the square is visible in the wide pill.
    const rows = Math.ceil(size * PILL_SIZE.height / PILL_SIZE.width);
    const pixels = context.getImageData(0, Math.floor((size - rows) / 2), size, rows).data;
    let level = 0;
    for (let index = 0; index < pixels.length; index += 4) {
      level += 0.2126 * pixels[index] + 0.7152 * pixels[index + 1] + 0.0722 * pixels[index + 2];
    }
    level /= pixels.length / 4;
    const brightness = Math.min(PILL_ART_BRIGHTNESS, PILL_ART_MAX_LEVEL / Math.max(1, level));
    context.fillStyle = `rgba(0, 0, 0, ${1 - brightness})`;
    context.fillRect(0, 0, size, size);
    return true;
  }

  // Without usable artwork the pill keeps its gradient from the palette.
  function applyPillArt(url) {
    const backdrop = state.pipWindow?.document.getElementById("pill-backdrop");
    if (!backdrop) return;
    const clear = () => {
      backdrop.replaceChildren();
      backdrop.classList.remove("has-art");
    };
    if (!url) {
      clear();
      return;
    }
    const isCurrent = () => state.artworkUrl === url && backdrop.isConnected;
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => {
      if (!isCurrent()) return;
      const canvas = backdrop.ownerDocument.createElement("canvas");
      let painted = false;
      try { painted = paintPillArt(canvas, image); } catch (error) {
        console.warn("[Popliyric] Album background failed:", error?.message || error);
      }
      if (!painted) {
        clear();
        return;
      }
      // The new background fades in over the previous one, which is then removed.
      const previous = [...backdrop.children];
      canvas.addEventListener("animationend", () => previous.forEach((old) => old.remove()), { once: true });
      backdrop.append(canvas);
      backdrop.classList.add("has-art");
    };
    image.onerror = () => { if (isCurrent()) clear(); };
    image.src = url;
  }

  function applyArtworkColor(url) {
    const win = state.pipWindow;
    if (!win || win.closed) return;
    const island = win.document.getElementById("island");
    applyPillArt(url);
    if (!url) {
      applyPalette(island, null);
      island.style.setProperty("--surface", DEFAULT_SURFACE);
      return;
    }
    if (state.artworkColors.has(url)) {
      applyPalette(island, state.artworkColors.get(url));
      return;
    }
    const applyIfCurrent = (palette) => {
      if (state.artworkUrl === url && state.pipWindow && !state.pipWindow.closed) {
        applyPalette(state.pipWindow.document.getElementById("island"), palette);
      }
    };
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => {
      let palette = null;
      try { palette = extractArtworkPalette(image); } catch (error) {
        console.warn("[Popliyric] Album color sampling failed:", error?.message || error);
      }
      cacheArtworkColor(url, palette);
      applyIfCurrent(palette);
    };
    image.onerror = () => {
      cacheArtworkColor(url, null);
      applyIfCurrent(null);
    };
    image.src = url;
  }

  function renderLyricMode() {
    const win = state.pipWindow;
    if (!win || win.closed) return;
    const doc = win.document;
    const hasLyrics = state.lyrics.length > 0;
    const isLoading = state.lyricsStatus === "loading";
    const fallback = !hasLyrics && !isLoading;
    const island = doc.getElementById("island");
    island.dataset.mode = fallback ? "track-info" : "lyrics";
    doc.getElementById("lyrics-panel").hidden = !hasLyrics;
    doc.getElementById("lyrics-loading").hidden = hasLyrics || !isLoading;
    doc.getElementById("track-fallback").hidden = !fallback;

    const track = state.track;
    if (track) {
      const secondary = doc.getElementById("small-secondary");
      secondary.textContent = hasLyrics || isLoading ? "" : [track.artist, track.album].filter(Boolean).join(" · ");
      secondary.hidden = hasLyrics || isLoading;
      doc.getElementById("track-title").textContent = track.title || "Loading track…";
      doc.getElementById("track-artist").textContent = track.artist;
      doc.getElementById("small-title").textContent = track.title || "Loading track…";
      doc.getElementById("fallback-album").textContent = track.album ? `From ${track.album}` : "";
    } else {
      doc.getElementById("small-title").textContent = "No track playing";
      doc.getElementById("small-secondary").textContent = "";
      doc.getElementById("small-secondary").hidden = true;
      doc.getElementById("track-title").textContent = "No track playing";
      doc.getElementById("track-artist").textContent = "Play a song in Spotify";
      doc.getElementById("fallback-album").textContent = "";
    }

    const list = doc.getElementById("lyrics-list");
    if (!hasLyrics) {
      list.replaceChildren();
      // Forget the rendered track so a later retry for the same URI rebuilds the lines.
      delete list.dataset.uri;
      state.activeIndex = -1;
      renderPillText(doc, track, hasLyrics, isLoading, false);
      return;
    }
    const wordMode = isWordMode();
    list.classList.toggle("unsynced", !state.lyricsSynced);
    list.classList.toggle("word-mode", wordMode);
    const listKey = `${state.trackUri}|${wordMode ? (state.lyricsEstimated ? "estimated" : "word") : "line"}`;
    // The "≈" toggle only matters for lyrics that came with line timing only.
    const estimateToggle = doc.getElementById("estimate-toggle");
    if (estimateToggle) {
      estimateToggle.hidden = !(state.lyricsSynced && state.lyricsBase && !state.lyricsBaseWordSynced);
      estimateToggle.setAttribute("aria-pressed", String(state.estimateEnabled));
      estimateToggle.title = state.estimateEnabled ? "Estimated word timing: on" : "Estimated word timing: off";
    }
    if (list.dataset.uri !== listKey) {
      list.dataset.uri = listKey;
      list.parentElement.scrollTop = 0;
      list.replaceChildren(...state.lyrics.map((line, index) => buildLyricLine(doc, line, index, wordMode)));
      // Credits follow the source (Spicy Lyrics, LRCLIB, lrc.red), also for line-synced
      // results, and note when the word timing is estimated.
      const credits = buildCredits(doc, state.lyricsCredits, state.lyricsEstimated);
      if (credits) list.append(credits);
      state.activeIndex = -1;
      karaoke.dirty = true;
      karaoke.lastPosition = null;
    }

    const active = state.lyricsSynced ? getCurrentIndex(wordMode ? karaokePosition() : state.positionMs) : -1;
    if (active !== state.activeIndex) {
      state.activeIndex = active;
      const duet = currentDuet();
      list.querySelectorAll(".lyric-line").forEach((line, index) => {
        line.classList.toggle("active", duet ? index === duet.left || index === duet.right : index === active);
        line.classList.toggle("duet-left", index === duet?.left);
        line.classList.toggle("duet-right", index === duet?.right);
        line.classList.remove("done");
      });
      karaoke.dirty = true;
      if (active >= 0 && state.expanded) scrollActiveLine(true);
    }
    renderPillText(doc, track, hasLyrics, isLoading, wordMode);
    applyWipe();
  }

  // Compact view text: the active line (as word spans when word-synced), a
  // loading notice, or the track title for the track-information view.
  function renderPillText(doc, track, hasLyrics, isLoading, wordMode) {
    const preview = doc.getElementById("small-primary");
    const line = state.lyricsSynced ? state.lyrics[state.activeIndex] : null;
    const useWords = Boolean(track && hasLyrics && wordMode && line?.words);
    const duet = useWords ? currentDuet() : null;
    preview.classList.toggle("word-mode", useWords);
    preview.classList.toggle("duet", Boolean(duet));
    preview.classList.toggle("opposite", useWords && !duet && line.opposite);
    if (useWords) {
      const key = `${state.trackUri}|${state.activeIndex}`;
      if (preview.dataset.lineKey !== key) {
        preview.dataset.lineKey = key;
        if (duet) buildDuetText(doc, preview, duet);
        else buildWordSpans(doc, preview, line.words);
        karaoke.dirty = true;
        // Line changes in word mode come from the animation loop; fit right away.
        fitPillText();
      }
      return;
    }
    delete preview.dataset.lineKey;
    preview.textContent = !track
      ? "No track playing"
      : hasLyrics
        ? (state.lyricsSynced
          ? line?.text || "Lyrics will appear here"
          : state.lyrics[0]?.text || "Lyrics are not synchronized")
        : (isLoading ? "Loading lyrics…" : track.title || "Loading track…");
  }

  // Compact duet: the earlier line above, aligned left; the newer one below, aligned right.
  function buildDuetText(doc, preview, duet) {
    preview.replaceChildren(...[["left", duet.left], ["right", duet.right]].map(([side, index]) => {
      const part = doc.createElement("div");
      part.className = `duet-part ${side}`;
      const text = doc.createElement("div");
      text.className = "duet-text";
      text.dataset.index = String(index);
      buildWordSpans(doc, text, state.lyrics[index].words);
      part.append(text);
      return part;
    }));
  }

  // Word spans are inline-block (so the word being sung can move); spaces stay
  // outside the spans as text so lines still wrap between words.
  function buildWordSpans(doc, container, words) {
    const nodes = [];
    for (const word of words) {
      const span = doc.createElement("span");
      span.className = "word";
      span.textContent = word.text.trimEnd();
      nodes.push(span);
      const space = word.text.slice(word.text.trimEnd().length);
      if (space) nodes.push(doc.createTextNode(space));
    }
    container.replaceChildren(...nodes);
  }

  // Attribution (required by the Spicy Lyrics terms; LRCLIB is credited too):
  // always the last item of the
  // lyrics list. Names only (no avatars); empty rows are not rendered.
  function buildCredits(doc, credits, estimated = false) {
    if (!credits && !estimated) return null;
    credits = credits || {};
    const rows = [];
    const addRow = (label, value) => {
      const row = doc.createElement("div");
      row.className = "credit-row";
      row.append(label, value);
      rows.push(row);
    };
    if (credits.writers?.length) addRow("Written by: ", credits.writers.join(", "));
    if (credits.maker) addRow("Made by: ", creditName(doc, credits.maker));
    if (credits.uploader) addRow("Uploaded by: ", creditName(doc, credits.uploader));
    if (credits.provider) {
      addRow(credits.providerLabel || "Provider: ", credits.providerUrl ? creditName(doc, { username: credits.provider, url: credits.providerUrl }) : credits.provider);
    }
    if (estimated) addRow("Word timing: ", "estimated from line timing");
    if (!rows.length) return null;
    const box = doc.createElement("div");
    box.className = "lyric-credits";
    box.append(...rows);
    return box;
  }

  function creditName(doc, person) {
    if (!person.url) return person.username;
    const link = doc.createElement("a");
    link.href = person.url;
    link.textContent = person.username;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.addEventListener("click", (event) => {
      event.preventDefault();
      openExternalLink(person.url);
    });
    return link;
  }

  // Opened from Spotify's main window, which hands new windows to the system
  // browser; a popup from the PiP document could stay inside Spotify.
  function openExternalLink(url) {
    try {
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (error) {
      console.warn("[Popliyric] Could not open link:", error?.message || error);
    }
  }

  function buildLyricLine(doc, line, index, wordMode) {
    const element = doc.createElement("div");
    element.className = "lyric-line";
    element.dataset.index = String(index);
    if (!wordMode || !line.words) {
      element.textContent = line.text;
      return element;
    }
    element.classList.toggle("opposite", line.opposite);
    const lead = doc.createElement("span");
    lead.className = "lyric-lead";
    buildWordSpans(doc, lead, line.words);
    element.append(lead);
    if (line.background?.length) {
      const background = doc.createElement("span");
      background.className = "lyric-bg";
      buildWordSpans(doc, background, line.background);
      element.append(background);
    }
    return element;
  }

  // Centres the active line inside the lyrics panel only. scrollIntoView() could
  // also scroll the overflow-hidden card, which shifts the whole layout.
  function scrollActiveLine(smooth) {
    const win = state.pipWindow;
    if (!win || win.closed) return;
    const scroller = win.document.getElementById("lyrics-panel");
    const line = scroller?.querySelector(`[data-index="${state.activeIndex}"]`);
    if (!line || !scroller.clientHeight) return;
    const reduceMotion = win.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    scroller.scrollTo({
      top: line.offsetTop - (scroller.clientHeight - line.offsetHeight) / 2,
      behavior: smooth && !reduceMotion ? "smooth" : "auto"
    });
  }

  function readNextTrack() {
    const upcoming = Spicetify.Queue?.nextTracks;
    if (!Array.isArray(upcoming)) return null;
    for (const entry of upcoming) {
      const item = entry?.contextTrack || entry;
      const uri = typeof item?.uri === "string" ? item.uri : "";
      if (!uri || uri.includes("delimiter")) continue;
      const title = safeText(item.metadata?.title || item.name, "");
      if (title) return { title, artist: safeText(item.metadata?.artist_name || "", "") };
    }
    return null;
  }

  function renderNextTrack() {
    const win = state.pipWindow;
    if (!win || win.closed) return;
    const chip = win.document.getElementById("next-chip");
    const name = win.document.getElementById("next-name");
    if (!chip || !name) return;
    let next = null;
    try { next = readNextTrack(); } catch (_) { next = null; }
    chip.hidden = !next;
    const label = next ? next.title : "";
    if (name.textContent !== label) name.textContent = label;
    chip.title = next ? [next.title, next.artist].filter(Boolean).join(" — ") : "";
  }

  function renderProgress() {
    const win = state.pipWindow;
    if (!win || win.closed) return;
    const doc = win.document;
    const position = Math.max(0, state.positionMs);
    const duration = Math.max(0, state.durationMs);
    const percent = duration > 0 ? Math.max(0, Math.min(100, (position / duration) * 100)) : 0;
    doc.getElementById("progress-fill").style.width = `${percent}%`;
    doc.getElementById("elapsed").textContent = formatTime(position);
    doc.getElementById("duration").textContent = formatTime(duration);
    doc.getElementById("island").classList.toggle("is-playing", state.isPlaying);
    doc.getElementById("play-toggle").setAttribute("aria-label", state.isPlaying ? "Pause" : "Play");
    renderPlaybackIcon(doc, state.isPlaying);
  }

  function renderPlaybackIcon(doc, isPlaying) {
    const button = doc.getElementById("play-toggle");
    if (button) button.dataset.playing = String(Boolean(isPlaying));
  }

  function readPlaybackState() {
    const currentState = Player.data;
    if (typeof state.playbackEventOverride === "boolean") {
      if (typeof currentState?.is_playing === "boolean" && currentState.is_playing === state.playbackEventOverride) {
        state.playbackEventOverride = null;
        return currentState.is_playing;
      }
      const apiState = Player.isPlaying?.();
      if (apiState === state.playbackEventOverride) {
        state.playbackEventOverride = null;
        return apiState;
      }
      // The player snapshot can lag behind onplaypause. A newer timestamp alone
      // does not prove its is_playing value is newer, so keep the event state
      // until the API agrees or another playback event arrives.
      return state.playbackEventOverride;
    }

    const apiState = Player.isPlaying?.();
    // isPlaying() is the live player query; Player.data may be a cached snapshot.
    if (typeof apiState === "boolean") return apiState;
    return typeof currentState?.is_playing === "boolean" ? currentState.is_playing : null;
  }

  function syncPlaybackFromEvent(event) {
    // onplaypause is emitted for the actual transition. Trust its explicit
    // playback flag instead of rejecting it against potentially stale clocks.
    const eventState = event?.data || event || {};
    const eventIsPlaying = typeof eventState.is_playing === "boolean"
      ? eventState.is_playing
      : typeof eventState.is_paused === "boolean"
        ? !eventState.is_paused
        : null;

    if (typeof eventIsPlaying === "boolean") {
      state.playbackEventOverride = eventIsPlaying;
      state.isPlaying = eventIsPlaying;
      state.playbackAnchor = performance.now();
      renderProgress();
      if (!state.isPlaying) cancelWipeAnimation();
      return;
    }

    const currentPlaying = readPlaybackState();
    if (typeof currentPlaying === "boolean") {
      state.isPlaying = currentPlaying;
      state.playbackAnchor = performance.now();
      renderProgress();
      if (!state.isPlaying) cancelWipeAnimation();
    }
  }

  // Each renderer is isolated: a UI error must not reach the lyric request's
  // catch handler, which would otherwise discard lyrics that did arrive.
  function renderAll() {
    for (const render of [renderLyricMode, fitPillText, renderProgress, renderNextTrack]) {
      try { render(); } catch (error) {
        console.error(`[Popliyric] ${render.name} failed:`, error);
      }
    }
  }

  function requestTrackLyrics(uri) {
    if (state.lyricsRequestInFlight) return;
    if (!uri) {
      state.lyricsStatus = "missing";
      state.lyrics = [];
      renderAll();
      return;
    }
    const requestVersion = ++state.requestVersion;
    state.lastLyricsAttemptAt = Date.now();
    state.lyricsRequestInFlight = true;
    state.lyrics = [];
    state.lyricsSynced = false;
    state.lyricsStatus = "loading";
    renderAll();
    console.info("[Popliyric] Requesting track lyrics.");

    fetchBestLyrics(uri).then((result) => {
      if (requestVersion !== state.requestVersion || uri !== state.trackUri) return;
      state.lyricsRequestInFlight = false;
      state.lyricsSynced = result.synced;
      useLyrics(result.lines, result.synced, result.wordSynced);
      state.lyricsCredits = result.credits || null;
      state.lyricsStatus = result.lines.length ? "available" : "missing";
      console.info("[Popliyric] Lyrics response received:", { source: result.source, lineCount: result.lines.length, synchronized: result.synced, wordSynced: Boolean(result.wordSynced), estimatedWordTiming: state.lyricsEstimated });
      renderAll();
    }).catch((error) => {
      if (requestVersion !== state.requestVersion || uri !== state.trackUri) return;
      state.lyricsRequestInFlight = false;
      console.warn("[Popliyric] Lyrics request failed:", error?.message || error);
      state.lyrics = [];
      state.lyricsSynced = false;
      state.lyricsStatus = "missing";
      renderAll();
    });
  }

  function clearTrackState() {
    state.track = null;
    state.trackKey = "";
    state.trackUri = "";
    state.lyrics = [];
    state.lyricsSynced = false;
    state.lyricsStatus = "missing";
    state.lyricsRequestInFlight = false;
    state.requestVersion += 1;
    state.activeIndex = -1;
    state.positionMs = 0;
    state.durationMs = 0;
    state.artworkUrl = "";
    state.emptyTrackSince = 0;
    state.emptyTrackSamples = 0;
    cancelWipeAnimation();
    setArtwork("");
  }

  function mergeTrack(current, incoming) {
    return {
      uri: incoming.uri || current?.uri || "",
      title: incoming.title || current?.title || "",
      artist: incoming.artist || current?.artist || "",
      album: incoming.album || current?.album || "",
      durationMs: incoming.durationMs || current?.durationMs || 0,
      artwork: incoming.artwork || current?.artwork || ""
    };
  }

  function updateFromPlayer() {
    if (!state.pipWindow || state.pipWindow.closed) return;
    const nextPosition = Number(Player.getProgress?.());
    const nextDuration = Number(Player.getDuration?.());
    const nextIsPlaying = readPlaybackState();
    const track = readTrack();
    let trackIdentityChanged = false;

    if (track) {
      state.emptyTrackSince = 0;
      state.emptyTrackSamples = 0;
      const changed = state.track ? !sameTrack(state.track, track) : true;
      const previousUri = state.trackUri;
      state.track = changed ? track : mergeTrack(state.track, track);
      state.trackKey = state.track.uri || `${state.track.title}\u0000${state.track.artist}`;
      state.trackUri = state.track.uri || "";
      trackIdentityChanged = changed || state.trackUri !== previousUri;

      if (trackIdentityChanged) {
        state.positionMs = 0;
        state.durationMs = 0;
        state.lyrics = [];
        state.lyricsSynced = false;
        state.lyricsStatus = state.trackUri ? "loading" : "missing";
        state.activeIndex = -1;
        state.lyricsRequestInFlight = false;
        state.requestVersion += 1;
        cancelWipeAnimation();
        if (state.trackUri) requestTrackLyrics(state.trackUri);
      }

      // A missing image in a partial playback snapshot must not clear the visible artwork.
      if (state.track.artwork && state.track.artwork !== state.artworkUrl) {
        setArtwork(state.track.artwork);
      }
    } else {
      const playerState = Player.data;
      const queueTrack = Spicetify.Queue?.track;
      const noTrackEvidence = playerState != null && playerState.is_playing === false &&
        playerState.is_paused === false && Number(playerState.duration) === 0 &&
        !playerState.item?.uri && !playerState.track?.uri && !queueTrack?.uri &&
        nextIsPlaying !== true && !(Number.isFinite(nextDuration) && nextDuration > 0) &&
        !(Number.isFinite(nextPosition) && nextPosition > 0);
      if (noTrackEvidence) {
        if (!state.emptyTrackSince) state.emptyTrackSince = Date.now();
        state.emptyTrackSamples += 1;
        if (state.track && state.emptyTrackSamples >= 3 && Date.now() - state.emptyTrackSince >= 2_000) {
          clearTrackState();
        }
      } else {
        state.emptyTrackSince = 0;
        state.emptyTrackSamples = 0;
      }
    }

    if (Number.isFinite(nextPosition) && nextPosition >= 0 && (nextPosition > 0 || state.positionMs === 0)) {
      state.positionMs = nextPosition;
    }
    if (Number.isFinite(nextDuration) && nextDuration > 0) state.durationMs = nextDuration;
    else if (!state.track) state.durationMs = 0;
    if (typeof nextIsPlaying === "boolean") state.isPlaying = nextIsPlaying;
    state.playbackAnchor = performance.now();

    if (state.trackUri && state.lyricsStatus === "missing" && Date.now() - state.lastLyricsAttemptAt >= LYRICS_RETRY_MS) {
      requestTrackLyrics(state.trackUri);
    }
    renderAll();
    if (!state.isPlaying) cancelWipeAnimation();
  }

  // resizeTo() sets the outer size; add the window frame so the page area
  // (innerWidth/innerHeight) matches the layout size exactly.
  function resizeToInner(win, size) {
    const frameWidth = Math.max(0, (win.outerWidth || 0) - win.innerWidth);
    const frameHeight = Math.max(0, (win.outerHeight || 0) - win.innerHeight);
    win.resizeTo(size.width + frameWidth, size.height + frameHeight);
  }

  // Document PiP cannot disable manual resizing, so the window snaps back
  // shortly after the user stops resizing it: the expanded view keeps its fixed
  // size, while the compact view keeps its height and accepts any width from
  // 390 to 700 px, which is remembered.
  function lockWindowSize(win) {
    let timer = 0;
    let streak = 0;
    let lastAttempt = 0;
    win.addEventListener("resize", () => {
      win.clearTimeout(timer);
      timer = win.setTimeout(() => {
        if (state.pipWindow !== win || win.closed) return;
        let target = EXPANDED_SIZE;
        if (!state.expanded) {
          const width = clampPillWidth(win.innerWidth);
          if (Math.abs(width - win.innerWidth) <= 2) savePillWidth(width);
          target = { width, height: PILL_SIZE.height };
        }
        if (Math.abs(win.innerWidth - target.width) <= 2 && Math.abs(win.innerHeight - target.height) <= 2) {
          streak = 0;
          return;
        }
        // Give up after a few quick retries if Spotify refuses or clamps the size.
        const now = performance.now();
        streak = now - lastAttempt < 1500 ? streak + 1 : 1;
        lastAttempt = now;
        if (streak > 3) return;
        try { resizeToInner(win, target); } catch (_) {}
      }, 220);
    });
  }

  function setExpanded(expanded, resize = true) {
    state.expanded = expanded;
    const win = state.pipWindow;
    if (!win || win.closed) return;
    const island = win.document.getElementById("island");
    island.classList.toggle("expanded", expanded);
    for (const button of win.document.querySelectorAll("[data-action='toggle-view']")) {
      button.setAttribute("aria-expanded", String(expanded));
    }
    if (resize && typeof win.resizeTo === "function") {
      const requested = expanded ? EXPANDED_SIZE : pillSize();
      try {
        resizeToInner(win, requested);
        window.setTimeout(() => {
          if (state.pipWindow !== win || win.closed || !win.innerHeight) return;
          if (expanded) scrollActiveLine(false);
          if (Math.abs(win.innerHeight - requested.height) > 48 || Math.abs(win.innerWidth - requested.width) > 48) {
            console.warn("[Popliyric] Spotify did not apply the requested PiP size.", {
              requested,
              actual: { width: win.innerWidth, height: win.innerHeight }
            });
            Spicetify.showNotification("Spotify blocked PiP resizing. Resize the PiP window manually, then click the arrow again.", true);
          }
        }, 350);
      } catch (error) {
        console.warn("[Popliyric] PiP resize was blocked:", error?.message || error);
        Spicetify.showNotification("Spotify blocked PiP resizing. Resize the PiP window manually, then click the arrow again.", true);
      }
    } else if (resize) {
      console.warn("[Popliyric] This PiP window does not expose resizeTo().");
    }
    if (expanded) win.requestAnimationFrame(() => scrollActiveLine(false));
    else win.requestAnimationFrame(() => fitPillText());
  }

  function buildPipDocument(doc) {
    doc.title = "Popliyric";
    doc.documentElement.innerHTML = `
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Popliyric</title>
        <style>
          @property --accent { syntax: "<color>"; inherits: true; initial-value: #7c8493; }
          @property --c1 { syntax: "<color>"; inherits: true; initial-value: #46535c; }
          @property --c2 { syntax: "<color>"; inherits: true; initial-value: #2f3d47; }
          @property --c3 { syntax: "<color>"; inherits: true; initial-value: #1f2a32; }          :root { color-scheme: dark; font-family: Inter, "Segoe UI", sans-serif; }
          * { box-sizing: border-box; }
          html, body { width: 100%; height: 100%; margin: 0; overflow: hidden; background: #0b0d10; color: #fff; }
          body { padding: 0; font-family: Inter, "Segoe UI", sans-serif; }
          button { font: inherit; }

          /* Shell: fills the whole PiP window, because a Document PiP window is an
             opaque rectangle and a rounded shape inside it leaves dark corners.
             The max size keeps the layout from stretching while the window is
             being resized; the window then snaps back to its fixed size. */
          #island { --accent: ${DEFAULT_ACCENT}; --surface: ${DEFAULT_SURFACE}; position: relative; isolation: isolate; width: 100%; height: 100%; max-width: ${PILL_MAX_WIDTH}px; max-height: ${PILL_SIZE.height}px; overflow: hidden; color: #fff; background-color: var(--surface); background-image: radial-gradient(circle at 84px 50%, color-mix(in srgb, color-mix(in srgb, var(--c1), white 35%) 55%, transparent) 0, color-mix(in srgb, var(--c1) 0%, transparent) 62px), linear-gradient(90deg, var(--c1), var(--c2) 60%, var(--c3)); box-shadow: inset 0 1px #ffffff1f; transition: --accent .55s, --c1 .55s, --c2 .55s, --c3 .55s; }
          /* Behind the vinyl (centre 84px, 41px) the background's own colour is gently
             lightened with no solid core, so the record stands out without a patch of a
             different colour; it has faded out by the time the lyric text starts. */

          /* Shared artwork frame with a neutral placeholder underneath the image. */
          .art-frame { position: relative; display: flex; align-items: center; justify-content: center; overflow: hidden; background: linear-gradient(135deg, #2c3a44, #1a232b); }
          .art-frame img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; color: transparent; font-size: 0; transition: opacity .2s; }
          .art-placeholder { width: 28px; height: 28px; fill: none; stroke: #9fb0ba; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
          img[data-artwork]:not([src]), img[data-artwork].image-error { visibility: hidden; }

          /* Vinyl: grooved disc whose label shows the artwork; spins while playing. */
          .vinyl { position: absolute; border-radius: 50%; background: conic-gradient(from 25deg, transparent 0deg, #ffffff2b 45deg, transparent 85deg), repeating-radial-gradient(circle, #1a1b1d 0, #08090a 1px, #232528 2px, #08090a 3px); box-shadow: 0 2px 10px #0009; animation: vinyl-spin 5s linear infinite; animation-play-state: paused; }
          #island.is-playing .vinyl { animation-play-state: running; }
          .vinyl-label { position: absolute; left: 31.67%; top: 31.67%; width: 36.67%; height: 36.67%; overflow: hidden; border-radius: 50%; background: linear-gradient(135deg, #2c3a44, #1a232b); }
          .vinyl-label img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; transition: opacity .2s; }
          @keyframes vinyl-spin { to { transform: rotate(360deg); } }

          .collapsed-view { position: absolute; inset: 0; cursor: grab; user-select: none; animation: fade-in .2s ease; }
          @keyframes fade-in { from { opacity: 0; } }
          .collapsed-view:active { cursor: grabbing; }
          /* Blurred album artwork behind the pill, with the same soft light behind the
             vinyl as the gradient underneath, which shows when there is no artwork. */
          .pill-backdrop { position: absolute; inset: 0; z-index: 0; overflow: hidden; pointer-events: none; }
          .pill-backdrop canvas { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; animation: fade-in .5s ease; }
          .pill-backdrop.has-art::after { content: ""; position: absolute; inset: 0; background: radial-gradient(circle at 84px 50%, color-mix(in srgb, color-mix(in srgb, var(--c1), white 35%) 55%, transparent) 0, color-mix(in srgb, var(--c1) 0%, transparent) 62px); box-shadow: inset 0 1px #ffffff1f; }
          /* Compact player: 390 x 82; artwork is as tall as the window. */
          .pill-cover { position: absolute; z-index: 2; left: 0; top: 0; width: 82px; height: 82px; box-shadow: 5px 0 12px #0006; }
          .vinyl-pill { z-index: 1; left: 50px; top: 7px; width: 68px; height: 68px; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .2), 0 0 0 1px rgba(0, 0, 0, .4), 0 3px 12px rgba(0, 0, 0, .55), 0 0 10px rgba(255, 255, 255, .08); }
          .collapsed-copy { position: absolute; left: 136px; right: 56px; top: 0; bottom: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; min-width: 0; text-align: center; }
          /* Auto-fit: the lyric shrinks from 16px to 13px (2 lines, then 3) to fit the
             54px viewport; text that still does not fit scrolls with the wipe. */
          .lyric-viewport { width: 100%; max-height: 54px; overflow: hidden; }
          /* Two voices at once: earlier line above on the left, newer line below on the right. */
          .lyric-viewport:has(> .duet) { max-height: 78px; }
          .lyric-preview.duet { display: grid; gap: 4px; }
          .duet-part { max-height: 37px; overflow: hidden; text-align: left; transition: opacity .3s; }
          .duet-part.right { text-align: right; }
          .duet-text { transition: transform .25s ease; }
          .duet-part.done, #lyrics-list .lyric-line.done { opacity: .45; }
          .lyric-preview { width: 100%; font-size: 16px; font-weight: 600; line-height: 1.25; letter-spacing: -.1px; white-space: normal; overflow-wrap: break-word; background-image: linear-gradient(to bottom, #fff 0%, #fff var(--lyric-progress, 0%), #cbd8de var(--lyric-progress, 0%), #cbd8de 100%); background-clip: text; -webkit-background-clip: text; color: transparent; -webkit-text-fill-color: transparent; }
          .lyric-preview.static-highlight { color: #fff; background: none; -webkit-text-fill-color: currentColor; }
          /* Word-by-word karaoke: --w moves a gradient with a soft 20% edge across
             each word (-10% = not sung yet, 110% = fully sung). */
          .lyric-preview.word-mode { background: none; }
          .lyric-preview.word-mode.opposite { opacity: .85; }
          /* Words are inline-block so the one being sung can lift ("now"); it eases
             back down once the word ends. */
          .word { display: inline-block; transform-origin: 50% 85%; transition: transform .2s cubic-bezier(.3, 1.6, .5, 1); }
          .lyric-preview.word-mode .word.now, #lyrics-list.word-mode .lyric-line.active .word.now { transform: translateY(-2px) scale(1.07); }
          .lyric-preview.word-mode .word, #lyrics-list.word-mode .lyric-line.active .word { background-image: linear-gradient(90deg, #fff calc(var(--w, -10%) - 10%), #ffffff73 calc(var(--w, -10%) + 10%)); background-clip: text; -webkit-background-clip: text; color: transparent; -webkit-text-fill-color: transparent; }
          .fallback-copy { display: none; width: 100%; min-width: 0; }
          #island[data-mode="track-info"] .fallback-copy { display: block; }
          #island[data-mode="track-info"] .lyric-viewport { display: none; }
          .fallback-secondary { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
          .fallback-title { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: break-word; font-size: 16px; font-weight: 600; line-height: 1.3; }
          .fallback-secondary { margin-top: 2px; color: #d3e0e6; font-size: 13px; line-height: 1.3; }
          .collapsed-view .island-button { position: absolute; right: 12px; top: 24px; }

          .island-button { width: 34px; height: 34px; flex: none; display: inline-flex; align-items: center; justify-content: center; padding: 0; border: 0; border-radius: 50%; color: #fff; background: transparent; cursor: pointer; transition: background .16s, transform .16s; }
          .island-button:hover { background: #ffffff24; }
          .island-button:active { transform: scale(.92); }
          .island-button:focus-visible, .control-button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
          .island-button svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
          /* Expanded card (layout B): fills the 460 x 352 window. */
          #island.expanded { max-width: ${EXPANDED_SIZE.width}px; max-height: ${EXPANDED_SIZE.height}px; background-color: #0b1218; background-image: none; }
          #island.expanded .collapsed-view { display: none; }

          /* Fake glass: blurred artwork + dark shade behind semi-transparent panels.
             It does not depend on backdrop-filter, which is only added as an enhancement. */
          .card-backdrop { position: absolute; inset: 0; z-index: 0; display: none; overflow: hidden; border-radius: inherit; background: linear-gradient(150deg, var(--c1), var(--c2) 55%, var(--c3)); }
          #island.expanded .card-backdrop { display: block; }
          .card-backdrop img { position: absolute; left: -60px; top: -60px; width: calc(100% + 120px); height: calc(100% + 120px); object-fit: cover; filter: blur(38px) saturate(1.5); opacity: .95; transform: translateZ(0); }
          .card-backdrop::after { content: ""; position: absolute; inset: 0; background: linear-gradient(180deg, #05080b66, #05080ba6); }
          .glass { background: linear-gradient(135deg, #ffffff2e, #ffffff0f); border: 1px solid #ffffff40; box-shadow: inset 0 1px #ffffff26, 0 6px 20px #0004; }
          @supports ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) { .glass { -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px); } }

          .expanded-view { position: relative; z-index: 1; width: 100%; height: 100%; padding: 18px; display: none; flex-direction: column; justify-content: space-between; opacity: 0; cursor: grab; user-select: none; }
          .expanded-view:active { cursor: grabbing; }
          #island.expanded .expanded-view { display: flex; animation: reveal .2s ease forwards; }
          @keyframes reveal { to { opacity: 1; } }
          .row-top { display: flex; gap: 16px; height: 196px; min-height: 0; }
          .left-col { width: 150px; flex: none; display: flex; flex-direction: column; gap: 10px; }
          .large-cover { width: 150px; height: 150px; flex: none; border-radius: 18px; box-shadow: 0 10px 24px #0008; }
          .next-chip { height: 36px; min-width: 0; display: flex; align-items: center; gap: 6px; padding: 0 10px 0 12px; border-radius: 999px; }
          .next-tag { flex: none; color: #bfeaff; font-size: 10px; font-weight: 700; letter-spacing: .08em; }
          .next-name { flex: 1; min-width: 0; overflow: hidden; font-size: 12px; font-weight: 600; white-space: nowrap; text-overflow: ellipsis; }
          .next-chip svg { flex: none; width: 14px; height: 14px; fill: none; stroke: #fff; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }

          .lyrics-card { position: relative; flex: 1; min-width: 0; display: flex; flex-direction: column; padding: 10px 14px; border-radius: 22px; }
          .lyrics-head { position: absolute; z-index: 2; top: 6px; right: 6px; display: flex; gap: 2px; }
          .lyrics-head .island-button { width: 30px; height: 30px; }
          .estimate-toggle { font-size: 16px; font-weight: 700; line-height: 1; color: #ffffff80; }
          .estimate-toggle[aria-pressed="true"] { color: #6fdcff; }
          .lyrics-scroll { position: relative; flex: 1; min-height: 0; overflow-y: auto; cursor: auto; user-select: text; scrollbar-width: none; -webkit-mask-image: linear-gradient(transparent, #000 18%, #000 82%, transparent); mask-image: linear-gradient(transparent, #000 18%, #000 82%, transparent); }
          .lyrics-scroll::-webkit-scrollbar { display: none; }
          /* Two columns so the voices of a duet can share a row; everything else spans both. */
          #lyrics-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); grid-auto-flow: row dense; align-items: start; gap: 7px 10px; padding: 64px 22px 64px 0; }
          #lyrics-list > * { grid-column: 1 / -1; }
          .lyric-line { position: relative; flex: none; padding-left: 12px; color: #cfdde4; font-size: 13px; line-height: 1.35; overflow-wrap: break-word; }
          #lyrics-list.unsynced .lyric-line { color: #eef4f7; }
          .lyric-line.active { font-size: 15px; font-weight: 700; line-height: 1.3; background-image: linear-gradient(to bottom, #fff 0%, #fff var(--lyric-progress, 0%), #cbd8de var(--lyric-progress, 0%), #cbd8de 100%); background-clip: text; -webkit-background-clip: text; color: transparent; -webkit-text-fill-color: transparent; }
          .lyric-line.active.static-highlight { color: #fff; background: none; -webkit-text-fill-color: currentColor; }
          .lyric-line.active::before { content: ""; position: absolute; left: 0; top: 1px; bottom: 1px; width: 3px; border-radius: 2px; background: #6fdcff; }
          #lyrics-list.word-mode .lyric-line.active { background: none; color: #fff; -webkit-text-fill-color: currentColor; }
          #lyrics-list .lyric-line.duet-left, #lyrics-list .lyric-line.duet-right { font-size: 13px; transition: opacity .3s; }
          #lyrics-list .lyric-line.duet-left { grid-column: 1; padding: 0 0 0 10px; text-align: left; }
          #lyrics-list .lyric-line.duet-right { grid-column: 2; padding: 0 10px 0 0; text-align: right; }
          #lyrics-list .lyric-line.duet-left::before { left: 0; right: auto; }
          #lyrics-list .lyric-line.duet-right::before { left: auto; right: 0; }
          .lyric-lead { display: block; }
          .lyric-bg { display: block; margin-top: 2px; font-size: 11.5px; font-weight: 500; line-height: 1.3; opacity: .7; }
          .lyric-line.opposite { padding-left: 0; padding-right: 12px; text-align: right; opacity: .85; }
          .lyric-line.opposite.active { opacity: 1; }
          .lyric-line.opposite.active::before { left: auto; right: 0; }
          .lyric-credits { margin-top: 16px; padding-left: 12px; color: #ffffff8c; font-size: 10.5px; line-height: 1.5; overflow-wrap: break-word; }
          .lyric-credits a { color: inherit; text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
          .lyric-credits a:hover { color: #fff; }
          .state-message { flex: 1; display: flex; align-items: center; justify-content: center; color: #d3e0e6; font-size: 13px; text-align: center; }
          .track-fallback { flex: 1; min-height: 0; display: flex; flex-direction: column; justify-content: center; gap: 6px; }
          .fallback-label { color: #bfeaff; font-size: 10px; font-weight: 700; letter-spacing: .08em; }
          #fallback-album { color: #d3e0e6; font-size: 13px; line-height: 1.35; overflow-wrap: break-word; }

          .now-bar { flex: none; height: 90px; display: flex; flex-direction: column; justify-content: space-between; padding: 10px 16px 12px; border-radius: 24px; }
          .bar-top { display: flex; align-items: center; gap: 12px; }
          .now-meta { flex: 1; min-width: 0; }
          .track-title, .track-artist { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
          .track-title { font-size: 14px; font-weight: 700; line-height: 1.3; }
          .track-artist { margin-top: 1px; color: #d3e0e6; font-size: 12px; line-height: 1.3; }
          .controls { flex: none; display: flex; align-items: center; gap: 6px; }
          .control-button { width: 36px; height: 36px; display: inline-flex; align-items: center; justify-content: center; padding: 0; border: 0; border-radius: 50%; color: #fff; background: transparent; cursor: pointer; transition: background .15s, transform .15s; }
          .control-button:hover { background: #ffffff24; }
          .control-button:active { transform: scale(.92); }
          .control-button svg { width: 20px; height: 20px; fill: currentColor; }
          .control-button.play-toggle { width: 40px; height: 40px; background: #ffffff2e; }
          .control-button.play-toggle:hover { background: #ffffff42; }
          .control-button.play-toggle svg { width: 22px; height: 22px; }
          .play-toggle .pause-icon, .play-toggle[data-playing="true"] .play-icon { display: none; }
          .play-toggle[data-playing="true"] .pause-icon { display: block; }
          .bar-collapse { display: none; }
          .progress-row { display: flex; align-items: center; gap: 8px; color: #d3e0e6; font-size: 10px; font-variant-numeric: tabular-nums; }
          .progress-track { flex: 1; height: 3px; overflow: hidden; border-radius: 999px; background: #ffffff40; }
          #progress-fill { display: block; width: 0; height: 100%; border-radius: inherit; background: #fff; transition: width .12s linear; }
          [hidden] { display: none !important; }

          /* If Spotify refuses the resize, keep the expanded card usable in a smaller window. */
          @media (max-width: 420px) { #island.expanded .left-col { display: none; } }
          @media (max-height: 300px) { #island.expanded .row-top { display: none; } #island.expanded .expanded-view { padding: 6px; justify-content: center; } #island.expanded .now-bar { height: auto; gap: 6px; padding: 6px 12px; } #island.expanded .bar-collapse { display: inline-flex; } }
          @media (max-height: 130px) { #island.expanded .progress-row { display: none; } }
          @media (prefers-reduced-motion: reduce) { *, *::before, *::after { scroll-behavior: auto !important; animation-duration: .01ms !important; transition-duration: .01ms !important; } .vinyl { animation: none !important; } .word.now { transform: none !important; } }
        </style>
      </head>
      <body>
        <main id="island" data-mode="lyrics" aria-label="Popliyric player">
          <section id="collapsed-view" class="collapsed-view" title="Drag to move">
            <div id="pill-backdrop" class="pill-backdrop" aria-hidden="true"></div>
            <span class="vinyl vinyl-pill" aria-hidden="true"><span class="vinyl-label"><img id="small-label" data-artwork alt=""></span></span>
            <span class="art-frame pill-cover">${ART_PLACEHOLDER}<img id="small-cover" data-artwork alt="Album artwork"></span>
            <div class="collapsed-copy">
              <div class="lyric-viewport"><div id="small-primary" class="lyric-preview">Loading lyrics…</div></div>
              <div class="fallback-copy"><span id="small-title" class="fallback-title">Loading track…</span><span id="small-secondary" class="fallback-secondary"></span></div>
            </div>
            <button type="button" class="island-button" data-action="toggle-view" data-expanded="false" aria-label="Expand lyrics" title="Expand lyrics"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3.25 6L8 10.75 12.75 6" /></svg></button>
          </section>
          <div class="card-backdrop" aria-hidden="true"><img id="backdrop-art" data-artwork alt=""></div>
          <section id="expanded-view" class="expanded-view" aria-label="Expanded player">
            <div class="row-top">
              <div class="left-col">
                <span class="art-frame large-cover">${ART_PLACEHOLDER}<img id="large-cover" data-artwork alt="Album artwork"></span>
                <div id="next-chip" class="next-chip glass" hidden><span class="next-tag">NEXT</span><span id="next-name" class="next-name"></span><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M6 3.25L10.75 8 6 12.75" /></svg></div>
              </div>
              <section class="lyrics-card glass" aria-label="Lyrics">
                <div class="lyrics-head"><button type="button" id="estimate-toggle" class="island-button estimate-toggle" data-action="estimate" aria-pressed="true" aria-label="Estimated word timing" title="Estimated word timing: on" hidden>≈</button>${COLLAPSE_BUTTON("")}</div>
                <div id="lyrics-loading" class="state-message">Loading lyrics…</div>
                <div id="lyrics-panel" class="lyrics-scroll"><div id="lyrics-list"></div></div>
                <div id="track-fallback" class="track-fallback" hidden><div class="fallback-label">NO LYRICS FOR THIS TRACK</div><div id="fallback-album"></div></div>
              </section>
            </div>
            <footer class="now-bar glass">
              <div class="bar-top">
                <div class="now-meta"><div id="track-title" class="track-title">Loading track…</div><div id="track-artist" class="track-artist"></div></div>
                <nav class="controls" aria-label="Playback controls">
                  <button type="button" class="control-button" data-action="previous" aria-label="Previous track"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 5h2v14H6zM20 5v14L9.5 12z" /></svg></button>
                  <button type="button" id="play-toggle" class="control-button play-toggle" data-playing="false" data-action="toggle" aria-label="Play"><svg class="play-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M8 4.5v15L19.5 12z" /></svg><svg class="pause-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M7 4h4v16H7zM13 4h4v16h-4z" /></svg></button>
                  <button type="button" class="control-button" data-action="next" aria-label="Next track"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M16 5h2v14h-2zM4 5v14l10.5-7z" /></svg></button>
                </nav>
                ${COLLAPSE_BUTTON("bar-collapse")}
              </div>
              <div class="progress-row" aria-label="Playback progress"><span id="elapsed">0:00</span><div class="progress-track"><span id="progress-fill"></span></div><span id="duration">0:00</span></div>
            </footer>
          </section>
        </main>
      </body>`;

    const docWindow = state.pipWindow;
    const island = doc.getElementById("island");
    const supportsBackdrop = Boolean(docWindow.CSS?.supports?.("backdrop-filter", "blur(1px)") ||
      docWindow.CSS?.supports?.("-webkit-backdrop-filter", "blur(1px)"));
    console.info("[Popliyric] backdrop-filter supported in PiP:", supportsBackdrop, "(the glass look does not depend on it)");
    lockWindowSize(docWindow);
    // Refit the compact lyric live while the window is being widened.
    docWindow.addEventListener("resize", () => fitPillText());
    // The window resize after expanding is asynchronous; centre the active line
    // once the lyrics panel actually has a height.
    if (typeof docWindow.ResizeObserver === "function") {
      new docWindow.ResizeObserver(() => {
        if (state.expanded) scrollActiveLine(false);
      }).observe(doc.getElementById("lyrics-panel"));
    }
    let dragStart = null;

    // Dragging moves the window; only the chevron buttons expand or collapse it.
    function makeDragHandle(element) {
      element.addEventListener("pointerdown", (event) => {
        // Buttons stay clickable and the lyrics list stays scrollable/selectable.
        if (event.button !== 0 || event.target.closest("button, .lyrics-scroll")) return;
        dragStart = { pointerId: event.pointerId, x: event.screenX, y: event.screenY, moved: false };
        element.setPointerCapture(event.pointerId);
      });
      element.addEventListener("pointermove", (event) => {
        if (!dragStart || dragStart.pointerId !== event.pointerId) return;
        const dx = event.screenX - dragStart.x;
        const dy = event.screenY - dragStart.y;
        if (!dragStart.moved && Math.hypot(dx, dy) < 4) return;
        dragStart.moved = true;
        dragStart.x = event.screenX;
        dragStart.y = event.screenY;
        try { docWindow.moveBy(dx, dy); } catch (_) {
          /* Document PiP implementations may not allow page-controlled movement. */
        }
      });
      const endDrag = (event) => {
        if (dragStart?.pointerId !== event.pointerId) return;
        dragStart = null;
      };
      element.addEventListener("pointerup", endDrag);
      element.addEventListener("pointercancel", endDrag);
    }

    makeDragHandle(doc.getElementById("collapsed-view"));
    makeDragHandle(doc.getElementById("expanded-view"));
    doc.querySelectorAll("[data-action='toggle-view']").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        setExpanded(button.dataset.expanded !== "true");
      });
    });
    doc.querySelectorAll("[data-action]").forEach((button) => {
      button.addEventListener("click", (event) => {
        const action = button.dataset.action;
        if (action === "toggle-view") return;
        event.stopPropagation();
        if (action === "previous") Player.back();
        else if (action === "next") Player.next();
        else if (action === "toggle") Player.togglePlay();
        else if (action === "estimate") setEstimateEnabled(!state.estimateEnabled);
      });
    });
    island.classList.toggle("expanded", state.expanded);
    docWindow.addEventListener("pagehide", () => {
      if (state.pipWindow !== docWindow) return;
      if (state.refreshTimer) clearInterval(state.refreshTimer);
      state.refreshTimer = 0;
      cancelWipeAnimation();
      state.pipWindow = null;
      state.expanded = false;
    }, { once: true });
  }

  function openPictureInPicture() {
    const activePip = state.pipWindow && !state.pipWindow.closed
      ? state.pipWindow
      : window.documentPictureInPicture?.window;
    if (activePip && !activePip.closed) {
      activePip.close();
      if (state.refreshTimer) clearInterval(state.refreshTimer);
      state.refreshTimer = 0;
      cancelWipeAnimation();
      if (state.pipWindow === activePip) state.pipWindow = null;
      return;
    }
    if (state.pipOpening) return;
    if (!("documentPictureInPicture" in window)) {
      Spicetify.showNotification("Document Picture-in-Picture is unavailable in this Spotify version.", true);
      return;
    }
    state.pipOpening = true;
    window.documentPictureInPicture.requestWindow({ ...pillSize() }).then((pipWindow) => {
      state.pipWindow = pipWindow;
      state.expanded = false;
      // The new document has no artwork yet; forget the URL shown in the previous
      // window so the next update loads the artwork and palette again.
      state.artworkUrl = "";
      pillFit.key = "";
      pillFit.overflow = false;
      pillFit.duet = [];
      buildPipDocument(pipWindow.document);
      updateFromPlayer();
      if (!state.refreshTimer) state.refreshTimer = window.setInterval(updateFromPlayer, REFRESH_MS);
    }).catch((error) => {
      state.pipWindow = null;
      console.warn("[Popliyric] Could not open the PiP window:", error?.message || error);
      Spicetify.showNotification("Could not open the Popliyric window.", true);
    }).finally(() => { state.pipOpening = false; });
  }

  new Spicetify.Topbar.Button("Popliyric", `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 9h2V7H1zm3 3h2V4H4zm3-2h2V6H7zm3 2h2V4h-2zm3-3h2V7h-2z" fill="currentColor"/></svg>`, openPictureInPicture);
  Player.addEventListener?.("songchange", updateFromPlayer);
  Player.addEventListener?.("onplaypause", syncPlaybackFromEvent);
  Player.addEventListener?.("onprogress", updateFromPlayer);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) updateFromPlayer();
  });
  window.addEventListener("pageshow", updateFromPlayer);
})();
