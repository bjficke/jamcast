# JamCast

JamCast is a browser room for musicians who want to play together and stream the session. Each musician joins a room with their camera and mic. The room also has an OBS stage link: add it as a Browser Source in OBS, and OBS gets a clean grid of every performer with their audio. From there, stream to Twitch, YouTube, or any platform that accepts an OBS stream key.

## Run it locally

You need Node.js 20 or newer.

```bash
npm install
npm start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000).

`npm start` always uses port 3000. For another local port, run:

```bash
node server.js --port 4000
```

## Host JamCast from this computer

Use the host launcher to run JamCast as a server for your local network. It listens on all network interfaces and opens the local address in your browser.

- **Windows:** double-click `start-jamcast-host.cmd`.
- **Linux or macOS:** run `./start-jamcast-host.sh`.
- **Terminal:** run `npm run host`.

The host uses port 3000, or the next free port if 3000 is in use. It prints the local address and the addresses for other devices on the same network. These options are available:

```bash
node host.js --port 4000
node host.js --host 127.0.0.1 --no-open
```

Browsers allow camera, microphone, and instrument access only on `localhost` or HTTPS. The local address works on the host computer. For players in other homes, use Render or put the server behind an HTTPS address.

## Use it

1. Click **Start a room** and enter your name.
2. Use the **Join check** panel in the lobby. Click **Start camera & mic check** to preview your camera, watch the mic level meter, and click **Test speakers**. Choose **Audio only** in the lobby if you do not want to use a camera.
3. Look at **Connection check** in the same panel. It tests the server and the media path.
4. Click **Join with camera & mic** (or **Join audio only**). JamCast reuses the preview stream, so your camera and mic turn on once.
5. Click **Copy invite** and send the link to your bandmates. They open it in a browser, run the join check, and join the same way.
6. In the room sidebar, copy the **OBS stage link**.
7. In OBS, add a **Browser Source**:
   - Size: **1920 × 1080**
   - URL: the stage link
   - Turn on **Control audio via OBS** so the room audio goes through the OBS mixer.
8. Add your Twitch or YouTube stream key in OBS, then click **Start Streaming**.

### Helpful details

- **Headphones:** ask every musician to wear headphones. JamCast turns off echo cancellation and noise suppression so instruments keep their tone, and headphones stop feedback between players.
- **Camera off:** the stage keeps your audio playing and shows a tile with your initials. Video does not need to be on to perform.
- **Transparent overlay:** add `&bg=transparent` to the stage link to hide the stage background and header. This is useful when you want the performer tiles over another OBS scene.
- **Stage preview:** the **Preview stage** button opens the same feed in a browser tab. It counts as one viewer. Close old preview tabs when you are done.
- **Room lock:** the host can set a 4–32 character passcode in **Host controls**. Guests and stage views need the passcode to enter. The host stays in with the host key saved in this browser tab.
- **Host controls:** the host can mute a musician's microphone and instrument input, or remove a musician or stage view from the room.
- **Separate inputs:** open **Devices** to pick your webcam, microphone, and optional instrument input. JamCast sends the instrument input as a second audio track, so you can use a USB audio interface while your microphone stays on your voice. Choose **No instrument input** to turn it off.
- **Audio controls:** use the **Mic gain** slider in **Devices** to change your microphone level locally. Use each performer's volume slider in the sidebar to change how loud they play on this device.
- **Reconnect:** if the room connection drops, the page reconnects by itself and rebuilds the peer connections.
- **Wake and restart:** the free Render plan can sleep. The lobby shows a wake message while it waits for the server. If the server restarts, old rooms close and the page shows a message with a link to start a new room.

## Put JamCast online for other homes

The default `http://127.0.0.1:3000` address only works on your computer. Browsers also require **HTTPS** (or localhost) before they allow camera and mic access.

The easy path is **Render**. It gives the app a public HTTPS address and supports the WebSocket connection that JamCast needs. The included `render.yaml` file sets up the service.

### Deploy with Render

1. Put this project in a GitHub or GitLab repository. Do not commit your `.env` file.
2. Sign in at [dashboard.render.com](https://dashboard.render.com/) and click **New +** → **Blueprint**.
3. Pick your JamCast repository and apply the Blueprint. Render reads `render.yaml` and uses:
   - Build command: `npm install`
   - Start command: `node server.js`
   - Health check: `/api/health`
   - Host: `0.0.0.0`
   - Plan: `free`
4. Wait for the deploy to finish. Render gives you an address like `https://jamcast.onrender.com`.
5. Open that address. Click **Start a room**, run the join check, and copy the invite link. The invite and stage links now use your public HTTPS address.

If you do not want to use a Blueprint, make a **Web Service** by hand with the same runtime (Node), build command, start command, and `HOST=0.0.0.0`. Render sets `PORT` for you.

Notes:

- The free Render plan sleeps after a period with no visitors. The first page load after that can take about a minute. The lobby shows a wake message while it waits. Use a paid instance if the room must be ready at once.
- Render is the web and signaling host. It is not a TURN relay. Set up TURN below if players use strict networks.
- A server restart or redeploy clears all rooms. The room page shows a message when the room is gone. Create a new room after a deploy.
- `autoDeployTrigger: checksPass` tells Render to deploy only after the GitHub checks pass. Push a commit with checks, or start a manual deploy from Render.
- `npm start` forces port 3000 for local use. Hosts should run `node server.js` so the app uses the `PORT` value from the host.

### Use another host or your own server

Any host that can run Node.js 20 and keep WebSockets open works. Start JamCast with a public port:

```bash
HOST=0.0.0.0 PORT=3000 node server.js
```

Put an HTTPS reverse proxy in front of it. For example, [Caddy](https://caddyserver.com/) gets a certificate and forwards WebSockets without extra config:

```caddyfile
jamcast.example.com {
  reverse_proxy 127.0.0.1:3000
}
```

Then share `https://jamcast.example.com`.

## Set up a TURN relay for strict networks

Media normally goes straight between browsers. Some home routers, office networks, and mobile networks block that direct path. A **TURN relay** forwards the media when the direct path fails. JamCast still uses a direct path when it can, so the relay only carries what it must.

### Option A: Hosted TURN (recommended)

Metered offers a TURN service with a free tier. Any TURN provider works with the same three settings.

1. Create a TURN credential at [Metered](https://dashboard.metered.ca/signup?tool=stunturn). Open the TURN server section and copy the **TURN/TURNS URLs**, **username**, and **credential**.
2. Add these variables on your host. On Render, open your service, click **Environment**, add each variable, and save. Render redeploys the service.
   - `TURN_URL`: the comma-separated list of `turn:` and `turns:` URLs from the provider. Use the exact host names and ports from the dashboard.
   - `TURN_USERNAME`: your TURN username.
   - `TURN_CREDENTIAL`: your TURN password.
3. Open your room link again. In the lobby **Connection check**, the **Media path** row should say **Relay ready**. If it says **Relay not answering**, check the URL list, username, and credential.

Example shape (use the values from your own dashboard):

```bash
TURN_URL=turn:global.relay.metered.ca:80,turn:global.relay.metered.ca:80?transport=tcp,turn:global.relay.metered.ca:443,turns:global.relay.metered.ca:443?transport=tcp
TURN_USERNAME=your-turn-username
TURN_CREDENTIAL=your-turn-password
```

Do not add `stun:` URLs to `TURN_URL`; JamCast already adds public STUN servers.

For local testing, put the same values in `.env` and run:

```bash
node --env-file=.env server.js
```

### Option B: Your own TURN server

You can run [coturn](https://github.com/coturn/coturn) on a server with a public IP. Open port 3478 (UDP and TCP) and port 5349 (TLS), plus a relay port range. For time-limited credentials, enable shared-secret auth (`use-auth-secret` and `static-auth-secret`) in coturn, then set:

- `TURN_URL`: your `turn:` and `turns:` URLs.
- `TURN_SECRET`: the same shared secret as coturn. JamCast then makes a short-lived username and password for each browser. Do not set `TURN_USERNAME` or `TURN_CREDENTIAL` in this mode.
- `TURN_TTL_SECONDS`: optional lifetime for each credential, in seconds. Default: `3600` (one hour). Maximum: `86400` (one day).

### TURN safety

A fixed TURN username and password must reach the browser before it can connect. Anyone with your room link can read them from `/api/config`. Use a credential made only for JamCast with a low usage limit, or use `TURN_SECRET` time-limited credentials. Never put your main account API key or password in these variables.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `HOST` | Address to listen on. Default: `127.0.0.1`. Use `0.0.0.0` on a host. |
| `PORT` | Port to listen on. Default: `3000`. Hosts set this for you. `npm start` ignores it and forces 3000. |
| `TURN_URL` | One TURN URL, or a comma-separated list of `turn:` and `turns:` URLs. |
| `TURN_USERNAME` | Fixed TURN username. Ignored when `TURN_SECRET` is set. |
| `TURN_CREDENTIAL` | Fixed TURN password. Ignored when `TURN_SECRET` is set. |
| `TURN_SECRET` | Optional shared secret for time-limited TURN credentials. |
| `TURN_TTL_SECONDS` | Lifetime of time-limited credentials. Default: `3600`. |

See `.env.example` for a template. To load it directly: `node --env-file=.env server.js`.

## Limits and privacy

- Rooms live in server memory. Restarting the server clears all rooms and codes.
- A room allows up to **8 musicians** and up to **16 connected peers** including OBS stage views.
- Media is sent peer to peer and is not recorded or stored by JamCast. A TURN relay only forwards encrypted media while a session is active.
- The join check preview stays on your computer. If you join from the preview, JamCast reuses the same stream.
- Rooms with no one inside are removed after two hours.
- This version supports one stream destination per OBS session. Use OBS to send that stream to Twitch, YouTube, or another platform.

## Project layout

```
server.js              Express server, room API, Socket.IO signaling, TURN config
host.js                Local host launcher: picks a port, opens the browser, prints network URLs
start-jamcast-host.cmd Windows double-click host launcher
start-jamcast-host.sh  Linux and macOS host launcher
render.yaml            Render Blueprint for public HTTPS hosting
public/index.html      Landing page
public/room.html       Lobby, join check, green room, device controls, OBS panel
public/stage.html      OBS stage browser source
public/js/rtc.js       Shared WebRTC room client (signaling, offers, track replacement)
public/js/room.js      Room behavior and UI
public/js/stage.js     Stage grid rendering
public/js/landing.js   Landing page behavior
public/js/icons.js     Inline SVG icons
public/js/ui.js        Shared name colors, initials, and glow colors
public/css/            Base, landing, room, and stage styles
public/assets/         Landing page photo
test/server.test.js    Server and signaling tests
test/browser.test.js   Headless browser smoke test (needs Chrome or Edge)
.github/workflows/     Automatic checks for GitHub Actions
```

## Run the checks

```bash
npm test
npm run test:browser
```

`npm test` runs the server tests. `npm run test:browser` starts a local server and a headless Chrome or Edge browser, then opens a host tab and a guest tab. It checks the lobby connection check, camera preview, host join, instrument input selection, room lock, passcode join, the per-person volume slider, host mute and remove, and mic gain. Set `CHROME_PATH` if the browser is not in a default location. GitHub Actions runs both checks on each push to `main` and on pull requests.
