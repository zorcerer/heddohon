# Setting up Heddohon

What you need: Docker (or Node 22.17 or later), and a Navidrome, Subsonic or
Jellyfin server that Heddohon can reach. Every setting is described in
[Configuration](https://github.com/zorcerer/heddohon/wiki/Configuration); this
page is the order to do things in.

## 1. Start it

```bash
git clone https://github.com/zorcerer/heddohon.git && cd heddohon
docker compose up -d
docker compose logs heddohon
```

On Unraid, install it from Community Applications instead. Only the port and
the appdata path are required.

## 2. The setup page

The log shows a setup code. Open `http://<server>:3000` and enter it. The page
asks for:

- the address of your music server (as Heddohon reaches it, so a LAN address is
  fine) and a name for it;
- the address Heddohon is opened at, filled in from your browser;
- the database: SQLite in the data directory, or a PostgreSQL server, with a
  button that tests the connection;
- the size of the cover cache, the default theme, and three switches.

It makes the secret and saves everything in `setup.json` in the data directory.
Sign in with your account on the music server.

Navidrome 0.66.0 can create accounts through its OIDC Login plugin and hide
its own password form with `HidePasswordLogin`. An account created that way
has a generated password that nobody has seen. Heddohon signs in to the music
server with a password, so open the account's page in Navidrome and set a
password there first (Navidrome asks for no old password), then use it here.
`HidePasswordLogin` changes Navidrome's login page only; the API Heddohon uses
still accepts the password. After the first sign-in here, the account can link
its identity to Heddohon's own
[single sign-on](https://github.com/zorcerer/heddohon/wiki/Configuration#single-sign-on-openid-connect).

**Then move the secret out of the data directory.** The last step shows it once
with the line to set it as `HEDDOHON_SECRET`. Set that in the environment,
remove it from `setup.json` from the same step, and restart. While it sits in
the data directory, anyone with a copy of that directory can read the stored
credentials.

To skip the setup page and configure everything by environment variables:

```bash
cp .env.example .env
echo "HEDDOHON_SECRET=$(openssl rand -base64 48)" >> .env
echo "HEDDOHON_SUBSONIC_URL=http://10.0.0.10:4533" >> .env
docker compose up -d
```

## 3. Putting it on the internet

Skip this if it stays on your own network.

1. **Run it behind a reverse proxy with TLS** (Caddy, Traefik, nginx), and
   publish the port on loopback only (`127.0.0.1:3000:3000`). Docker's port
   rules go around host firewalls such as ufw.
2. **Save the public address.** Add it under Settings, Storage, This server, or
   set `ORIGIN=https://music.example.com`. Without either, Heddohon takes the
   `Host` the proxy passes on and assumes https; anything else has its writes
   refused, sign-in included.
3. **Tell Heddohon where the visitor's address is.** Set `ADDRESS_HEADER` to a
   header your proxy sets itself: `X-Real-IP` from nginx, or `X-Forwarded-For`
   with `XFF_DEPTH` set to the number of proxies in front. Without it, every
   visitor has the proxy's address, and the sign-in and listen-together limits
   can't tell them apart. Set it only if every request comes through the proxy:
   a request without the header is answered with an error.
4. **Let Heddohon's own security headers through.** A proxy that sets its own
   `Content-Security-Policy`, `Referrer-Policy` or similar on every site
   replaces Heddohon's, which are stricter. Leave those off for Heddohon.
5. **Keep the music server private.** Only Heddohon needs to reach it.

## 4. Keep these private

- **The data directory**: sealed credentials, session digests and the history.
  With PostgreSQL, the database and its backups too.
- **Backups made from Settings**: they hold every account's history and sealed
  credentials, and restore only with the `HEDDOHON_SECRET` they were made
  under. Keep the secret somewhere else.

## 5. Optional

These are off until you turn them on. Each is in
[Configuration](https://github.com/zorcerer/heddohon/wiki/Configuration):

- AI assistants over MCP, lyrics from LRCLIB, AutoEq headphone corrections, Discord, ListenBrainz and
  new releases from MusicBrainz: in the first-run setup, or afterwards by an administrator of the music
  server under Settings, Server, Features. An administrator is told once on the home page of each that is off,
  a new one included after an update. A variable set in the environment (`HEDDOHON_MCP` and the like)
  takes precedence and locks the switch.
- The plugin for Navidrome: `HEDDOHON_NAVIDROME_PLUGIN_TOKEN`, from `openssl rand -hex 32`.
- Single sign-on through an OpenID Connect provider (Authelia, Authentik, Keycloak, Pocket ID):
  register Heddohon there with the redirect address `/login/oidc/callback` and the scope `openid`, set
  `HEDDOHON_OIDC_ISSUER`, `HEDDOHON_OIDC_CLIENT_ID` and `HEDDOHON_OIDC_CLIENT_SECRET`, and each account
  links its identity under Settings, Security.
  [Single sign-on](https://github.com/zorcerer/heddohon/wiki/Configuration#single-sign-on-openid-connect)
  has the steps and what is checked.

## Updating

Pull the image and recreate the container: `docker compose pull && docker compose up -d`.
`latest` is the newest release. `dev` is built from the development branch, can
break, and may migrate the database so that the release before it no longer
opens it.

The full list of what to check, with the reasons, is the
[operator checklist](SECURITY.md#operator-checklist) in SECURITY.md.
