# Heddohon for the desktop: Linux and Windows

A window around a Heddohon server you run. Nothing of the web app is in the
package: the first start asks for the server's address, checks that a Heddohon
answers there, and from then on the window shows that server. A server upgrade
needs no new app.

What it adds over a browser tab: a launcher entry, a window of its own, and
the desktop's media controls. Chromium's Media Session is MPRIS on Linux, so
media keys, the GNOME and KDE controls and `playerctl` work; on Windows it is
the system media controls, with the media keys.

## Getting it

Each release of Heddohon carries:

| File | For |
| --- | --- |
| `heddohon-<version>-x86_64.AppImage`, `heddohon-<version>-arm64.AppImage` | Linux. Make it executable and run it. It needs FUSE 2 (`libfuse2`), or run it with `--appimage-extract-and-run`. |
| `heddohon-<version>-setup.exe` | Windows, x64. Installs for the signed-in user, without administrator rights. |
| `heddohon-<version>-portable.exe` | Windows, x64. Runs from where it is, installing nothing. |

**The Windows files are not signed.** Windows SmartScreen stops the first
start with "Windows protected your PC": choose **More info**, then **Run
anyway**. A browser may also warn about the download.

## Updates

An installed Windows copy and an AppImage update themselves. The app asks
GitHub once per start for the latest release, and for the update metadata the
release carries: the version, the file for this system and architecture, and
the SHA-512 it must hash to. **Download and install** in the dialog downloads
that file, shows its progress in a window of its own, and can be cancelled.
The file is checked against its SHA-512; one that does not match is deleted
and never run. **Restart and install** replaces the AppImage or runs the
installer, and a downloaded update otherwise installs when the app quits, so
the next start is the newer one.

A portable `.exe` is replaced by hand: it runs from where it is, so the dialog
says so and opens the release page. A copy run from an unpacked folder is the
same. The newer release stays in the menu (press Alt, then Heddohon), where
**Download Heddohon X** starts it, or **Version X is available** opens its
page.

**Check for updates…** in the same menu asks at once, and says what it found:
a newer release and what it can do with it, or that this is the latest.
`HEDDOHON_DESKTOP_NO_UPDATE_CHECK=1` in the app's environment stops it asking
at the start.

## Back and Forward

The window has no Back button of its own. **View, Back** (Alt+Left) and
**View, Forward** (Alt+Right) step through the pages, as do a mouse's back
and forward buttons, and the page shows a Back link at the top once there is
a page to go back to. Each stays on the server and skips its sign-in page.

## Downloads and the profile

**View, Open in browser** opens the server page the window is on in the
default browser. **Heddohon, Show config folder** opens the app's profile
folder, with `config.json` and the saved headers.

A download started from the saved server's page asks once where to save the
file, in the computer's native Save As dialog. The folder chosen is kept in
`config.json` for this computer; later downloads save there directly, with a
numbered name beside a file already there.

The rail's **Downloads** link and **View, Downloads…** open the Downloads tab
in the main window, with the rail and player beside it. A download started by
the saved server's page opens that tab without reloading the page. It lists
the downloads from this run with their progress, bytes or percent, and a
**Cancel** action while one runs. Failed and interrupted downloads are
reported there. A completed download offers **Open**, **Show in folder** and
**Save as…**; its path is kept only while the file exists. **Change folder…**
chooses the saved folder for later downloads. The **View** menu also has
**Open file**, **Show in folder** and **Save as…** for the last completed
download. A page before sign-in opens the same list in a separate window.

Downloads from other pages keep Electron's own handling, and the server's
response headers and attachment handling are unchanged.

## Offline music

In the desktop app, an album or playlist page has **Download for offline**
(and the right-click menu has it for albums and songs). It opens a small
quality popup for that download: **Original file**, or **MP3**, **AAC** or
**Opus** at 96, 128, 192, 256 or 320 kbps. The chosen quality belongs to that
collection and does not change streaming playback. The app asks the saved
server for the tracks at that quality and for the covers, stores them in the
profile under `offline/<account>`, and lists them under **Downloaded music** in
the Downloads tab with the quality shown. Album and playlist buttons show when
the download is running, and a failed job is reported in the Downloads tab.
Downloading a collection again at another quality replaces its tracks and
removes the old ones when no other collection uses them.

Downloaded music is grouped into **Albums**, **Playlists** and **Singles**
tabs by the kind of download, so individual songs do not fill the album view.
Running and failed jobs are listed above them. **Play** hands the collection
to the app's player, which plays the stored files through the app's local
media scheme: play/pause, previous/next, seeking and picking a track from a
collection use the original player and queue, with audio processing on too.
**Remove** deletes a collection and any audio and covers no other collection
uses. The total size is shown in the tab; downloads are kept until removed,
or until the account signs out, another account signs in or the saved server
changes. A collection re-downloaded reuses tracks already stored. When the
saved server stops answering, the tab opens itself and shows **Reconnect**;
pressing it loads the server again.

When the server cannot be reached and the active account has downloaded
music, the main window opens a limited offline Heddohon view: the
**Downloaded music** tabs and player, with **Reconnect** to load the server
again. With nothing downloaded, the usual offline page or address screen
answers instead. Playback in the offline view is local: scrobbles, remote
control and queue sync stay off until the server answers again. Its player
uses the same glass panel, cover, title block, transport glyphs and scrubber
shapes as the app's player, with the downloaded collection as the queue.
Downloads store the stream the account's server settings send, with the saved
proxy headers, and leave the server's response headers and attachment
handling unchanged.

## Running it from here

```
npm install
npm start
```

## Tests

The suite drives the shell with Playwright against the built server and the
mock music servers in `../tests/e2e`. It needs a display, and a D-Bus session
for the media controls test, which is skipped without one.

```
(cd .. && npm ci && npm run build)
npm install
dbus-run-session -- xvfb-run -a npm test
```

On Windows it is `npm test`, with nothing in front of it, and against a
stand-in for the server (`test/standin.mjs`), which answers what the shell
asks of one. `HEDDOHON_DESKTOP_STAND_IN=1` does the same on Linux.

`HEDDOHON_DESKTOP_BINARY=dist/linux-unpacked/heddohon` runs the same suite
against the packaged app, after `npm run dist`. On Windows that is
`dist\win-unpacked\Heddohon.exe`, after `npm run dist:win`.

## What the window is allowed

- The page is remote, so it has no Node, runs sandboxed with context
  isolation, and the preload gives its calls to the app's own two screens
  only, but one (below).
- The window stays on the server's origin, and so does any window a page on
  the server opens. Any other address opens in the default browser.
- Permissions are granted to the server's origin only, and only the ones the
  player uses: reading the names of the audio outputs, choosing a speaker,
  full screen, writing to the clipboard, and keeping the screen awake. The
  microphone and the camera are refused: Electron has no prompt of its own,
  so a grant would be silent. Up to 0.5.0 they were granted.
- The address screen's calls, which can read the saved request headers,
  answer the package's own file and no other file on the disk.
- A web page is given two calls for the Discord activity: one says what
  plays and returns nothing, the other reads and sets the switch below.
  And one that names the computer's audio output, for the player's "What
  you're hearing". Each is answered only from the saved server's page.
- The file-download calls answer only the saved server's main frame or the
  package's own `downloads.html`. Download handling itself applies only to
  downloads started by the saved server's main frame.
- Offline downloads are kept per account under the profile's `offline/`
  folder and removed when that account signs out, another account signs in
  or the saved server changes. The `heddohonOffline` and `heddohonDownloads`
  calls answer only the saved server's main frame, and store only bounded
  track metadata from it, never a credential or upstream address. Files and
  covers use SHA-256 names, so no server-supplied string becomes a path.

## What you're hearing

The quality badge in the player opens "What you're hearing". In the app it
also names the computer's output: the device, and the rate and bit depth the
system plays it at, read from PipeWire or PulseAudio (`pactl`) on Linux and
from the device's format under Sound settings on Windows. Where the file's
rate is not the device's, it says the audio is resampled to the device's,
and marks that as it marks the equaliser. Set the device's rate to the
file's to hear it at its own. The app plays through the system's mixer, so
it cannot take a device in exclusive mode or play bit-perfect.

## What plays, on Discord

**Show what plays on Discord**, in the server's Settings, Playback, This
browser (shown only in the app), puts the playing song on your Discord
profile as "Listening to", with its artist, its album, the cover and the
time left. It is off until switched on, and kept per computer by the app. Discord has to be running on the same computer: the app talks to
it over Discord's local socket, which a browser tab cannot reach. Paused,
nothing is shown. An account with "Report playback" off sends nothing.

The cover is the first of these that works:

1. **Your server's own cover**, where its administrator turned on "Discord
   covers from this server" (Settings, Server, Features). Discord fetches it
   from the address the app opens your server at, by a link that works for a
   day, so Discord learns that address. A sign-in proxy in front of the
   server (Authelia, Authentik, Cloudflare Access) blocks Discord, as does a
   server only reachable on your local network or over plain http; the app
   checks the link without its cookie or saved headers first and moves on
   when it is turned away.
2. **Cover Art Archive's**, found by the MusicBrainz release id the music
   server has for the album (from its tags on Navidrome, its provider ids on
   Jellyfin). Nothing of your server reaches Discord this way.
3. **The Heddohon icon**, from heddohon.app.

## A sign-in in front of the server

A server behind a proxy that asks who you are first (Authelia, Authentik,
oauth2-proxy, Cloudflare Access, basic auth) is reached three ways.

- **Its sign-in pages are shown in the window.** An origin the server, or
  another sign-in page, redirects the window to is treated as a sign-in page,
  and the window may move between those and back. The cookie the proxy sets is
  kept in the app's profile, so the next start is signed in for as long as the
  proxy keeps it. A link on one of the server's own pages to anywhere else
  still opens in the default browser. **View, Go to the server** (Alt+Home)
  is the way back from a sign-in page that led somewhere else. An identity
  provider that refuses embedded browsers (Google's sign-in does) cannot be
  used this way.
- **Request headers**, under "A sign-in in front of the server" at the
  address screen, one `Name: value` to a line, up to ten. They are sent with
  every request to the server's address and to no other: a service token, for
  a proxy that takes one in place of a sign-in (Cloudflare Access's
  `CF-Access-Client-Id` and `CF-Access-Client-Secret`, or a header your proxy
  checks). They are kept sealed with the desktop's keyring where there is one,
  and otherwise in the profile's `config.json`, which only its owner can
  read. `Host`, `Cookie` and the headers the browser owns cannot be set.
- **Basic auth** is asked for in a prompt. The name and password go to the
  server and are not kept by the app, so they are asked for at each start.

An address is saved only once a Heddohon has answered behind the sign-in.
Until then its page is given no permissions.

## A window that will not open, or closes at once

On a machine whose graphics driver Chromium cannot use (a virtual machine, a
remote desktop, some driver and compositor pairs) the app's GPU process fails
as it starts. The terminal shows lines such as
`CommandBufferHelper::AllocateRingBuffer() failed`. The second failure in a
run switches the app to software rendering and starts it again, and it stays
that way. That start says so in a dialog, once, since software rendering is
slower; **Use the graphics card again** in the dialog switches back.
**Heddohon, Software rendering** in the menu bar (Alt shows it) switches it
by hand. For one run:

```
./heddohon-<version>-x86_64.AppImage --disable-gpu
HEDDOHON_DESKTOP_NO_GPU=1 ./heddohon-<version>-x86_64.AppImage
```
