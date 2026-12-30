<p align="center">
  <img src="docs/assets/header.jpg" alt="Heddohon, a self-hosted music player for Navidrome, Subsonic and Jellyfin">
</p>

<p align="center">
  <a href="https://github.com/zorcerer/heddohon/releases"><img src="https://img.shields.io/github/v/release/zorcerer/heddohon?sort=semver" alt="Release"></a>
  <a href="https://github.com/zorcerer/heddohon/actions/workflows/release.yml"><img src="https://img.shields.io/github/actions/workflow/status/zorcerer/heddohon/release.yml?branch=release&label=build" alt="Build"></a>
  <a href="https://hub.docker.com/r/zorcererd/heddohon"><img src="https://img.shields.io/docker/pulls/zorcererd/heddohon" alt="Docker pulls"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/zorcerer/heddohon" alt="License"></a>
</p>

> [!NOTE]
> `dev` is unreleased work; releases are on the `release` branch.
>
> The `:dev` image is built from `dev` daily and can break. Use
> [`docker-compose.dev.yml`](docker-compose.dev.yml), which keeps its data apart.

Heddohon is a self-hosted web music player for Navidrome, Subsonic and
Jellyfin. The browser opens Heddohon, and Heddohon connects to your music
server. The music server can stay on a private network, and its credentials
stay in the Heddohon server process.

Screenshots and a tour are on [heddohon.app](https://heddohon.app).

## Features

- Plays original files up to FLAC 24/192, or asks the music server to transcode
  to MP3, Opus or AAC.
- Crossfade, ReplayGain, a sleep timer, and an equaliser with AutoEq headphone
  corrections.
- Synced lyrics, internet radio, instant mixes, and casting to Chromecast and
  AirPlay.
- Karaoke when enabled: vocals are turned down to a tenth on the server with
  Open-Unmix. It is off unless switched on.
- Listening history, statistics, recaps of any period, daily mixes, playlists
  and smart playlists.
- Share links for a song, album or playlist. A link plays without an account
  until it expires or is withdrawn.
- Listen-together links. Listeners join without an account. Adding tracks needs
  an account on the music server and the host's permission.
- The queue and settings follow the account across browsers, and one browser
  can control another.
- Search and commands from any theme: Cmd+K or Ctrl+K opens the library search
  and the commands `play`, `queue`, `mix`, `seek`, `vol`, `cd`, `eq`, `theme`
  and others.
- Four themes: Terminal, Liquid and Paper coloured from the current cover,
  and Glitch in black and white, with colour scheme files an administrator can
  add for the other three.
- Two-step sign-in with an authenticator app or passkeys, and single sign-on
  through an OpenID Connect provider.
- Scrobbling to Last.fm and ListenBrainz, Discord Rich Presence in the desktop
  app, and MCP access for AI assistants.
- A web app, desktop apps for Linux and Windows, and an experimental Android
  app.

## Quick start

Start it with Docker:

```bash
curl -LO https://github.com/zorcerer/heddohon/releases/latest/download/docker-compose.yml
docker compose up -d
docker compose logs heddohon
```

The log shows a setup code. Open `http://<server>:3000`, enter the code and
the address of your music server, and sign in with your account on it.

[SETUP.md](SETUP.md) covers moving the secret out of the data directory and
putting Heddohon behind a reverse proxy. Environment variables, PostgreSQL,
Unraid, running without Docker and the image tags are in
[Configuration](https://github.com/zorcerer/heddohon/wiki/Configuration).

<a href="https://ca.unraid.net/apps/heddohon-0bp7lm80vkr69w"><img src="https://img.shields.io/badge/Install%20on-Unraid-F15A2C?style=for-the-badge&logo=unraid&logoColor=white" alt="Install on Unraid from Community Applications"></a>

## Apps

Linux and Windows desktop apps and an experimental Android app for Android 13
and later are attached to each
[release](https://github.com/zorcerer/heddohon/releases/latest).
[Obtainium](https://apps.obtainium.imranr.dev/redirect?r=obtainium://add/https://github.com/zorcerer/heddohon)
can install the Android app from the releases page and keep it updated.

The desktop app adds system media controls, Discord Rich Presence, request
headers for a sign-in proxy, a basic-auth prompt and audio output information
to the player. On iPhone and iPad, add Heddohon to the home screen from Safari.
On macOS, add it to the Dock from Safari 17 or later.

[Apps](https://github.com/zorcerer/heddohon/wiki/Apps) has the details for
each app.

## Music server and security

Heddohon is a player in front of the music server, which keeps the library:
scanning, tags, users and what each account may see. Heddohon reads through the
music server's API as a player does and does not write tags, file names or
ReplayGain values.

The browser receives a server label and never the music server's address or
credential. The credential is sealed with AES-256-GCM under a key derived from
`HEDDOHON_SECRET`. A copy of the database alone opens no account. Only
Heddohon needs to be reachable from outside your network.

Navidrome and Jellyfin can be configured at the same time. The sign-in page
asks which one to use.

[SECURITY.md](SECURITY.md) has the threat model, controls and audit history.

## Documentation

| | |
| --- | --- |
| [Setup](SETUP.md) | Starting it, the setup page, and putting it on the internet |
| [Configuration](https://github.com/zorcerer/heddohon/wiki/Configuration) | Environment variables, reverse proxies, PostgreSQL, Unraid |
| [Apps](https://github.com/zorcerer/heddohon/wiki/Apps) | The desktop and Android apps |
| [Security](SECURITY.md) | Threat model, known gaps, reporting a vulnerability |
| [Contributing](CONTRIBUTING.md) | Reporting bugs, suggesting features, and sending pull requests |

More in the [wiki](https://github.com/zorcerer/heddohon/wiki): audio,
architecture and design notes.

## AI disclosure

The app is developed with agentic coding assistance. Any direction or decision
is made consciously by me.

## License

[MIT](LICENSE). Music and covers in the header image: Stellardrone, Light Years
([CC BY 3.0](https://archive.org/details/Stellardrone-LightYears)); Lezet,
Accumulation ([CC BY 3.0](https://archive.org/details/bof066)); Grove of
Whispers, The Sheltering Sky and Vast ([CC BY 4.0](https://archive.org/details/bof060));
and the unfound88 compilation happy in novi sad
([CC BY 4.0](https://archive.org/details/unfound88)).

The animated controls in `src/lib/components/bits/` are from
[Svelte Bits](https://sveltebits.xyz) by David Haz, under the MIT licence with
the Commons Clause ([its text](src/lib/components/bits/LICENSE.md)): they come
with Heddohon, and may not be sold or passed on by themselves.

<p align="center">
  <a href="https://ko-fi.com/zorcerer"><img src="https://ko-fi.com/img/githubbutton_sm.svg" alt="Support Heddohon on Ko-fi"></a>
</p>
