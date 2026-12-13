# X Media+

Better playback. Smarter controls. Effortless downloads.

A userscript for X / Twitter that enhances video playback, audio controls and media downloads.

## Installation

1. Install Tampermonkey.
2. [Install X Media+](https://raw.githubusercontent.com/steffmeisteren/x-media-plus/main/x-media-plus.user.js).
3. Reload X.com. Open **X Media+ settings** in the Tampermonkey menu to customize your experience.

Upgrading from X Media Suite (Preview)? Replace the existing script in the Tampermonkey editor with the new script, or disable the old script before installing X Media+. Do not run both simultaneously. Site-local preferences and download history use the original storage keys.

## Features

- Smart playback, optional automatic audio and remembered volume.
- Native video controls, double-click fullscreen and video keyboard shortcuts.
- Mouse-wheel volume in fullscreen (5% steps), with an on-screen indicator.
- One-click image, video and GIF downloads, configurable filenames, optional ZIP archives and download history.
- Optional repost button hiding, background playback and diagnostics.

Automatic audio is subject to browser autoplay permissions. Automatic maximum playback quality is currently unavailable; use the native X video quality menu. Download quality is independent of playback quality.

## Compatibility

Developed primarily for Waterfox with Tampermonkey on Windows 11. X may change its internal player or download API over time.

## Credits

Playback is based on Smart Audio & No Auto Pause 2.3. The downloader is adapted from [One-Click X/Twitter Media Downloader](https://greasyfork.org/scripts/528890) by Azuki (MIT). The original MIT notice is retained in the script.

Independent project, not affiliated with X Corp.
