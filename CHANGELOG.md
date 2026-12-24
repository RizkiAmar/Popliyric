# Changelog

## [2.3.0] - 2026-12-25

Lyrics from community sources are checked before they are shown. Tested with Spotify 1.2.92.148 and Spicetify 2.46.7 on Windows.

### Added

- Lyrics from LRCLIB and lrc.red are compared with Spotify's lyrics before they are used. Entries with other words (another song or version) or with timing that does not fit are rejected, and the next entry or source is tried. Lyrics that are early or late by a steady amount are shifted into place.
- Lastwave Lyrics (clashgram.org) as a further source of word timing after LRCLIB and lrc.red, checked the same way and credited at the end of the lyrics list.
- Line-timed lyrics from lrc.red as a fallback after Spotify's line-timed lyrics.
- The console shows the result of each check (source, text score, and timing difference, without lyrics).
- Unit tests for version matching, lyric checks, source order, rate limits, and the cache, with invented lyrics.

### Changed

- Titles must be equal and name the same version. "Live", "Remix", "Sped Up", or "Take 1" no longer match the original, and a short title no longer matches a longer one that contains it. LRCLIB's direct answer is checked as well.
- The track's own duration is used for lookups instead of the player's, which could already belong to the next track.
- Word timing counts only when at least 80% of the lines have it.
- Requests to lrc.red identify Popliyric with an `X-Client-ID` header, as lrc.red asks.
- Community lyrics cached by earlier versions are no longer used. Lyrics that could not be checked are kept for one day instead of 30.

## [2.2.0] - 2026-12-24

Overlapping singers and an album artwork background. Tested with Spotify 1.2.92.148 and Spicetify 2.46.7 on Windows.

### Added

- Overlapping singers: when a line starts at least half a second before the previous one ends, both stay on screen and fill word by word. In the pill the earlier line sits above on the left and the newer one below on the right; the expanded view shows them in two columns. The line that finishes first dims, and a third line replaces the one that ends first.
- Unit tests for the overlap layout.

### Changed

- The pill's background is now the album artwork, blurred and dimmed (very bright covers a little more), instead of a gradient of its colors. The gradient remains as the fallback when the artwork cannot be loaded. The blur is painted once per cover, not on every frame.

## [2.1.0] - 2026-12-14

Word-by-word lyrics. Tested with Spotify 1.2.92.148 and Spicetify 2.46.7 on Windows.

### Added

- Word-timed lyrics from LRCLIB (Lyricsfile format) when Spicy Lyrics has none, plus LRCLIB line-synced and plain lyrics as later fallbacks. LRCLIB is matched by title, artist, album, and duration (within 2 seconds), identifies Popliyric with the `Lrclib-Client` header, and honors `Retry-After` when rate-limited. All sources are requested at once; the order is Spicy Lyrics (word), LRCLIB (word), lrc.red (word), Spotify (line), LRCLIB (line), Spotify (unsynchronized), LRCLIB (plain), track information.
- Word-timed lyrics from lrc.red when Spicy Lyrics and LRCLIB have none. lrc.red is looked up by the recording's ISRC from Spotify when available (one request), otherwise by title and artist (at most two candidates), and is paused when it answers 429 or 503. Its lyrics are credited as "Karaoke lyrics provided by lrc.red".
- Word-timed lyrics from the Spicy Lyrics API v1, tried before Spotify's lyrics. If Spicy Lyrics has nothing, times out, is rate-limited, or returns an unknown response, Popliyric falls back to Spotify's line-synced or unsynchronized lyrics without showing an error.
- Karaoke highlighting: the word being sung fills from left to right with a soft edge, following each syllable's timing, in the pill and the expanded view. Sung words stay white and upcoming words stay grey. Only the active word is updated each frame, and the animation stops while paused or when the player is closed.
- Estimated word timing for lyrics with line timing only: each line's time is spread over its words by estimated syllables (capped so it does not stretch into instrumental breaks), giving the same karaoke sweep. A "≈" button in the Lyrics panel switches it off or on and is remembered; the credits note when timing is estimated.
- The word being sung lifts slightly with a soft spring and settles once it ends; reduced motion turns this off.
- Background vocals as a smaller line under the main line in the expanded view; lines sung by a second voice are right-aligned and slightly dimmed.
- Attribution at the end of the lyrics list: song writers, community maker and uploader (names only, linked when available), and provider.
- Per-track cache for Spicy Lyrics (memory and IndexedDB, up to 30 days and 100 tracks; missing lyrics are rechecked after 10 minutes), with one shared request per track.
- Unit tests for the Spicy Lyrics, Lyricsfile, and LRC parsers, track matching, and estimated word timing, with invented fixtures (`node --test tests/`).
- "Provider: LRCLIB" credit, linked to lrclib.net, at the end of the lyrics list for LRCLIB results.

### Changed

- Lyric lines switch from the animation loop with a small tolerance at line boundaries, and seeks of more than about 1.2 seconds reset the word highlight.

## [2.0.1] - 2026-12-12

Compact player refinements. Lyric, track, and playback logic are unchanged.

### Changed

- Long lyric lines in the compact player are no longer cut off with an ellipsis. The text shrinks from 16 px to 13 px to fit (up to three lines), and a line that still does not fit scrolls along with the highlight so the part being sung stays visible. The track title in the no-lyrics view shrinks the same way.
- The compact player can be widened by dragging its side, from 390 px up to 700 px. Its height stays fixed, and the chosen width is remembered the next time the player opens or collapses. The expanded view keeps its fixed size.
- The background behind the vinyl is gently lightened in its own colour, and the record has a thin rim of light, so the black vinyl stands out without a patch of a different colour; the lyric area stays dark for readable white text.

## [2.0.0] - 2026-11-21

Redesigned player interface. Lyrics still come from Spotify's lyrics service (line-synced or unsynchronized); lyric, track, and playback logic are unchanged. Tested with Spotify 1.2.92.148 and Spicetify 2.46.7 on Windows.

### Changed

- The compact and expanded players fill the whole PiP window, so no dark window corners show around a rounded shape.
- The window keeps a fixed size: if it is resized by hand, it snaps back to the size of the current view, and the layout does not stretch while resizing.
- Rebuilt the compact player (390 x 82 window): square album artwork on the left, a grooved vinyl with an artwork label sliding out from behind it and spinning while music plays, the current lyric centered on up to two lines in a larger font with the existing line wipe, and an expand chevron on the right.
- Player colors now use a horizontal gradient of two or three dominant artwork colors, darkened to keep white text readable, with a neutral gradient when no artwork is available.
- Rebuilt the expanded view (460 x 352 window): 150 px artwork with a **Next** chip for the upcoming track, a glass **Lyrics** panel with a collapse button and a blue marker on the active line, and a glass bottom bar with title, artist, playback controls, and progress.
- The glass effect is drawn from blurred artwork behind semi-transparent panels, so it does not depend on `backdrop-filter` support in the PiP window.
- The player expands and collapses only from the chevron buttons. Clicking elsewhere no longer toggles the view; dragging still moves the window.
- Tracks without lyrics show the title and artist in the pill and a short notice in the Lyrics panel. Tracks without artwork show a neutral placeholder and a plain vinyl.

### Fixed

- Lyrics that arrive on a retry for the same track are now displayed instead of leaving an empty list.
- Centering the active lyric no longer scrolls the whole expanded card.
- Reopening the player on the same track loads the artwork and its colors again instead of showing the placeholder.

## [1.0.0] - 2026-11-13

Initial stable release.

### Features

- Added a Spotify top bar waveform button that opens the Popliyric player in a Document Picture-in-Picture window.
- Added timed lyrics with a vertical highlight and regular display for unsynchronized lyrics.
- Added a track information view for tracks without available lyrics.
- Added compact and expanded player views with album details, playback progress, and previous, Play/Pause, and next controls.
- Added album artwork in an animated vinyl record and adaptive player colors sampled from the artwork.
- Kept the Play/Pause icon synchronized with Spotify playback state.

### Limitations

- Lyrics depend on Spotify's Color Lyrics service and may not be available for every track.
- Document Picture-in-Picture support and window behavior depend on the Spotify runtime.
