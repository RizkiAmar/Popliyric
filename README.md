# Popliyric

Popliyric is a Spicetify extension that opens a compact, floating lyric player in Spotify. Use the Popliyric waveform button in Spotify's top bar to open the player while music is playing.

## Features

- **Compact pill:** square album artwork with a vinyl record sliding out from behind it (it spins while music plays, softly lit against the background), the current lyric line in the middle, and an expand button. Long lines shrink to fit or scroll with the highlight instead of being cut off.
- **Expanded view:** large artwork, a **Next** chip showing the upcoming track, a glass **Lyrics** panel that follows the current line, and a bottom bar with title, artist, Previous, Play/Pause, Next, and playback progress.
- **Word-by-word lyrics** (karaoke): when word-timed lyrics are available, each word fills from left to right as it is sung, in both the pill and the expanded view. Background vocals appear as a smaller line in the expanded view, and lines sung by a second voice are aligned to the right.
- **Estimated word timing** for lyrics that only have line timing: each line's time is spread over its words so they still fill from left to right. It is an approximation, noted in the credits; switch it off or on with the **≈** button in the Lyrics panel.
- **Overlapping singers**: when a second line starts while the first is still being sung, both stay on screen, the earlier line on the left and the newer one on the right, each filling word by word. This needs word-timed lyrics whose lines overlap by at least half a second.
- The word being sung lifts slightly and settles once it ends (not with the system **reduce motion** setting).
- Unsynchronized lyrics are shown without a highlight.
- Title and artist when no lyrics are available.
- The pill's background is the album artwork, blurred and dimmed so white text stays readable. Without usable artwork it falls back to a dark gradient.
- Respects the system **reduce motion** setting (the vinyl stops spinning and transitions are skipped).

## Install from Spicetify Marketplace

1. Open Spotify.
2. Open **Spicetify Marketplace** from Spotify's sidebar.
3. Select **Extensions**.
4. Search for **Popliyric**.
5. Select **Install**.

See the [Spicetify Marketplace guide](https://spicetify.app/docs/customization/marketplace) for help using Marketplace.

## Manual installation on Windows

Make sure Spotify and Spicetify are installed. Open PowerShell and run:

```powershell
$extensionPath = "$env:APPDATA\spicetify\Extensions"
New-Item -ItemType Directory -Force -Path $extensionPath | Out-Null

Invoke-WebRequest `
  -Uri "https://raw.githubusercontent.com/RizkiAmar/Popliyric/main/popliyric.js" `
  -OutFile "$extensionPath\popliyric.js"

spicetify config extensions popliyric.js
spicetify apply
```

## Update on Windows

Run these commands in PowerShell to download the latest extension file and apply it:

```powershell
Invoke-WebRequest `
  -Uri "https://raw.githubusercontent.com/RizkiAmar/Popliyric/main/popliyric.js" `
  -OutFile "$env:APPDATA\spicetify\Extensions\popliyric.js"

spicetify apply
```

## Usage

1. Play a track in Spotify.
2. Select the **Popliyric** waveform button in the top bar.
3. Select the chevron on the right of the pill to expand the player, and the chevron in the **Lyrics** panel to collapse it.
4. Drag the player to move the window. Drag the side of the compact player to make it wider (390 to 700 px); Popliyric remembers the width. Its height, and the size of the expanded view, are fixed and snap back if resized.
5. Use the playback controls in the expanded view.
6. Select the Popliyric button again or close the PiP window to dismiss the player.

## Lyric sources

Popliyric tries these sources in order and moves on silently when one has nothing for the track:

1. **[Spicy Lyrics](https://spicylyrics.org/) API v1**: word-timed lyrics.
2. **[LRCLIB](https://lrclib.net/)**: community lyrics with word timing (Lyricsfile), when available.
3. **[lrc.red](https://lrc.red/)**: word-timed lyrics, looked up by the recording's ISRC when Spotify provides it, otherwise by title and artist.
4. **[Lastwave Lyrics](https://clashgram.org/)**: word-timed lyrics, looked up by Spotify track ID, then by title, artist, and duration.
5. **Spotify's lyrics** (Color Lyrics): line-timed lyrics.
6. **lrc.red**, then **LRCLIB**: line-timed lyrics.
7. **Spotify's lyrics**: unsynchronized lyrics, then LRCLIB plain lyrics.
8. **Track information**: title and artist when no source has lyrics.

Spicy Lyrics, LRCLIB, and Spotify are asked at the same time, so a slow source does not hold up the others. lrc.red, and after it Lastwave Lyrics, are asked only when the sources before them have no usable word timing for the track. Word timing counts only when at least 80% of the lines have it.

### Checking lyrics

Community entries sometimes hold another version of a song, or timing made for another release. Lyrics from LRCLIB, lrc.red, and Lastwave Lyrics are therefore compared with Spotify's own lyrics for the track before they are used:

- Title, artist, duration (within 2 seconds), and version (live, remix, acoustic, sped up, take 1, and so on) must match.
- At least 85% of the words must agree, in order. From 60% the timing decides; below that the lyrics are rejected.
- Lines must start within about a second of Spotify's. If the words match and everything is early or late by the same amount (up to 10 seconds), Popliyric shifts the lyrics. If the gap changes during the song, they are rejected.
- When Spotify has no lyrics, or writes them in another script, lyrics are used only if title, artist, version, and duration are all known and match.

After a rejection Popliyric tries another entry from the same source, then the next source. The check cannot notice mistakes in Spotify's own lyrics. Spicy Lyrics is looked up by Spotify track ID and is not checked.

To see the decisions, open the console in Spotify's DevTools (`spicetify enable-devtools`) and filter by `Lyric check`. Each line shows the source, the result, the text score, and the timing difference, never the lyrics.

Responses are cached on your computer per track (in memory and IndexedDB): word-timed lyrics that passed the check (and those from Spicy Lyrics) for up to 30 days, other lyrics for a day, and "no lyrics" for 10 minutes. Popliyric does not offer any way to export, download, or copy lyrics.

### Attribution

The last item in the expanded lyrics list credits the source. For Spicy Lyrics it lists the song writers, the community members who made and uploaded the lyrics (for community lyrics), and the provider reported by Spicy Lyrics. For LRCLIB it shows "Provider: LRCLIB" with a link to lrclib.net, for lrc.red "Karaoke lyrics provided by lrc.red" with a link to lrc.red, and for Lastwave Lyrics "Provider: Lastwave Lyrics" with a link to clashgram.org. Requests to LRCLIB, lrc.red, and Lastwave Lyrics name Popliyric, its version, and this repository, as those services ask; they contain nothing about you. Popliyric is not affiliated with Spicy Lyrics, LRCLIB, lrc.red, or Lastwave Lyrics.

### Spicy Lyrics key (for maintainers and forks)

Popliyric sends a Spicy Lyrics **publishable** key (`sl_pk_...`) with each request. Publishable keys are public by design. The key is the `SPICY_PUBLISHABLE_KEY` constant near the top of `popliyric.js`:

- To use your own key, replace the value with your publishable key, and add `https://xpui.app.spotify.com` (the origin of Spotify desktop) to the key's origin allowlist in the Spicy Lyrics dashboard. Without it the API answers `403 origin_not_allowed` and Popliyric uses Spotify's lyrics.
- To turn Spicy Lyrics off, set it to an empty string; Popliyric then uses Spotify's lyrics only.
- Never put a secret key (`sl_sk_...`) in the extension. Popliyric ignores secret keys and logs a warning.

## Requirements

- Spotify desktop.
- Spicetify installed and applied.
- A Spotify version that supports Document Picture-in-Picture for the floating player.

## Troubleshooting

**Popliyric does not appear in Spotify**

- Confirm that Spicetify is applied and `popliyric.js` is enabled.
- Restart Spotify after manual installation or update.

**The player does not open**

- Open it by selecting the Popliyric button in Spotify; the browser requires a user action to open a PiP window.
- Check that your Spotify version supports Document Picture-in-Picture.

**Lyrics are missing or the highlight does not move**

- Neither Spicy Lyrics nor Spotify may have lyrics for the selected track. Popliyric shows track details when lyrics are unavailable.
- Word-by-word highlighting needs word-timed lyrics from Spicy Lyrics. Otherwise Popliyric highlights whole lines, and unsynchronized lyrics are shown without a highlight.
- Open Spotify's developer tools (`spicetify enable-devtools`, then Ctrl+Shift+I) and filter the console for `Popliyric` to see which source answered and why a source was skipped.

**The player does not change size when expanding**

- Some Spotify versions block PiP resizing. Popliyric shows a notification; resize the window by hand and select the chevron again. In a small window the expanded view keeps the playback bar and a collapse button.

**The Next chip is missing**

- The chip appears only when Spotify reports an upcoming track in the queue.

## Known limitations

- Lyrics depend on the Spicy Lyrics API and Spotify's Color Lyrics service, which their operators may change, rate-limit, or make unavailable. Word-timed lyrics are community-made and not available for every track.
- Tested with Spotify 1.2.92.148 and Spicetify 2.46.7 on Windows.
- Document Picture-in-Picture behavior, including window placement and resizing, is controlled by Spotify's embedded browser and may vary between versions.
- The floating player must be opened with a click. It does not reproduce a desktop app's native hover behavior.

## Credits and license

Popliyric is built for [Spicetify](https://spicetify.app/), uses Spotify's playback and lyric services, and uses word-timed lyrics from the [Spicy Lyrics](https://spicylyrics.org/) API. See [LICENSE](LICENSE) for the MIT License.

## Tests

The Spicy Lyrics parser has unit tests that use invented lyrics. They need Node.js 18 or later and no install step:

```powershell
node --test tests/
```

## Project structure

```text
popliyric.js       Spicetify extension
tests/             Parser unit tests and invented fixtures
manifest.json      Marketplace metadata
preview.svg        Illustrative player preview
README.md          User guide
CONTRIBUTING.md    Contribution guidance
CHANGELOG.md       Release history
LICENSE            MIT License
.gitignore         Ignore rules
```

The preview is an illustration of the Popliyric interface, not a screenshot of Spotify.
