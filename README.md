# OS in Browser

A whole desktop, in a browser tab, for as long as a GitHub Actions job runs.

Start a workflow, and a GitHub runner boots an Electron app that captures its
own screen and streams it over WebRTC to a page served through a Cloudflare
tunnel. Mouse, keyboard, scroll and clipboard come back over data channels and
are injected into the runner with `native-apis`. The URL shows up on the run
page when it is ready.

This is a rewrite of [kingdudely/os-in-browser](https://github.com/kingdudely/os-in-browser)
with the same idea, the same pieces and a different set of priorities: fewer
ways to break, and a picture you can play a game on.

## What changed

**Bugs that ended sessions**

| Before | Now |
| --- | --- |
| The screen was captured at page load, with top-level `await`: one failure and the server never started | The server starts first; capture is retried until it works, and the page says why |
| A capture that never succeeded left the page saying `waiting` for as long as the run lasted | The runner sends what the capture is doing to the page, and a request that never answers counts as a refusal after fifteen seconds |
| `alert()` on every connection event blocked input and dropped pointer lock and full screen | One overlay and one status line, no blocking dialogs anywhere |
| The video was muted by the browser and `play()` ran outside any gesture, so the first picture was sometimes black | The picture autoplays muted, and the click that starts the session turns the sound on |
| A click's position was sent on a different channel than the movement before it, so clicks landed on a stale cursor | A button message carries its own position and is applied before the press |
| Absolute positions were sent as raw page coordinates | Positions are mapped through the letterbox to the runner's screen |
| Two tabs fought silently, one was black without explanation | The newest tab wins and the older one is told why |
| Leaving the tab mid-drag left the remote's mouse button held forever | Blur and visibility changes release every held button and key |
| A dropped connection ended the session | The socket and the peer connection reconnect with backoff, keeping the last frame on screen |
| Auto-repeat was dropped, so holding a key produced one character | Repeats are forwarded as presses |
| `username`/`password` were passed as `USERNAME`/`PASSWORD`, which Windows already sets | The login is `REMOTE_USER`/`REMOTE_PASS` |
| The session needed a published release to exist before it would run | The workflow builds from the source in the repository |
| Audio setup could fail the whole run | Sound is optional; a machine without a loopback device still gets a desktop |

**Performance**

- Pointer movement is sent the moment it arrives while its channel has room,
  instead of waiting for the next painted frame, and folded into one message
  per frame only when the channel backs up. A gaming mouse reports a thousand
  events a second; a queue of stale positions on a tunnel that also carries
  the screen is the lag the cursor feels. Scroll stays folded per frame: a
  wheel has no aim.
- **The Linux virtual desktop is the preset's size.** 960×540 for gaming
  instead of a 1080p canvas: a game drawn by Mesa's software rasteriser fills
  a quarter of the pixels, and the capture is already the size the encoder
  sends. Mesa's vsync is switched off as well, because Xvfb has no beam to
  wait for and a simulated 60 Hz is not the display's law.
- **A `high-refresh` preset for 120 fps.** 640×360 at 120 fps is about the
  same pixels a second as gaming's 960×540 at 60, so a software encoder can
  hold it where 960×540 at 120 would fall back to 30.
- The capture hint is `motion`, not the `detail` that Chromium assumes for a
  screen. Text content wants sharp stills; games want frames.
- The sender is `maintain-framerate` with a bitrate cap and high priority, so
  a tight link softens the picture instead of dropping frames.
- **The frame rate drops to keep the delay down.** An encoder that falls
  behind the capture does not drop the frames it cannot encode: it queues
  them, and the picture arrives one queue later for as long as the run lasts.
  When the encoder says it is limited for three seconds, the capture is asked
  for half as many frames, and asked for more once it has room again. The job
  log's `[encoder]` line prints the rate it asked for.
- **VP8 first for the frame-rate presets.** A runner has no hardware encoder,
  and VP8 is the cheapest software one, so `gaming` and `high-refresh` prefer
  it; every other preset leaves the choice to Chromium.
- Codec order is left to Chromium unless a codec is named in the workflow: one
  less SDP to negotiate, and it is Chromium's own choice for screen content.
  The receiver's playout delay and jitter buffer targets are pinned to zero.
- Backgrounding switches are off in Electron, and the runner's display is kept
  awake: a throttled or sleeping window captures a frozen frame.
- A **Refresh picture** button asks for a fresh keyframe, for the smear a
  burst of loss leaves behind. Nothing runs on a timer: a still screen sends
  no frames, and that is not a failure.
- A stats strip shows frames, bitrate, round trip, loss and the size, so
  "it feels laggy" turns into a number.

**On a phone**

- The **Keys** button opens a keyboard on the screen: Esc, Tab, Enter,
  Backspace, arrows, Home/End/Page, F1–F12, and Ctrl/Alt/Shift/Win as latches.
  Tap Ctrl, then A, and the runner gets Ctrl+A, because a phone cannot hold two
  keys at once.
- The field in it summons the software keyboard, and every character is sent as
  the key it sits on (US layout, which is what the runner uses), with Shift
  added for capitals and shifted punctuation.
- A paste goes to the runner's clipboard instead of a hundred synthetic keys,
  where Ctrl+V puts it wherever it is needed.
- The picture shrinks while the keyboard is open rather than being hidden
  behind it, and the click mapping follows the new size by itself.
- There is no pointer lock on a phone: the mouse is where you last tapped, and
  a tap presses a button there.

## How to use

1. Put this repository on GitHub, public (public repositories have no Actions
   spending limit).
2. Open **Actions → Remote Desktop → Run workflow**.
3. Fill in the inputs: the operating system, a username and a password.
4. Wait for the run to start; the session URL appears on the run page as a
   deployment link, and in the job log as `YOUR URL IS`. Quick tunnels take
   from a few seconds to a minute.
5. Open it, sign in with the username and password you just typed.
6. Click **Click to start**. The mouse locks, the page goes full screen, and
   you are on the desktop.

Close the tab to end the session, or stop the workflow run. Press and hold
<kbd>Esc</kbd> to get your cursor back.

### Inputs

| Input | What it does |
| --- | --- |
| `os` | `windows-latest`, `ubuntu-latest` or `macos-latest`. macOS needs a screen-recording grant that a runner can only be given by writing the TCC database, which the workflow tries and which some images forbid |
| `runner` | optional: one runner label, not a path, and empty uses `os`. For a GPU, `gpu` if you configured a self-hosted runner with `--labels gpu`, or the name you gave a GPU larger runner — copy the exact label from **Actions → Runners** → ⋯ → **Copy label**. A hosted GPU runner is a Tesla T4; a self-hosted one is whatever that PC has. When this is filled, `os` no longer picks the machine |
| `username`, `password` | HTTP basic auth for the page and the socket |
| `quality` | `gaming` (960×540, 60 fps), `high-refresh` (640×360, 120 fps), `low-latency` (720p60), `balanced` (900p60), `sharp` (1080p30) |
| `fps` | `preset` keeps the preset's frame rate; 60, 90 or 120 lift the cap |
| `codec` | `auto`, `h264`, `vp8`, `vp9`, `av1` |
| `turn_url`, `turn_username`, `turn_credential` | optional TURN relay, for when the two ends cannot reach each other directly |
| `tunnel_command` | optional: your own tunnel, when Cloudflare refuses a quick tunnel. It runs with `PORT` set, and the first `https` address it prints is the session URL |

## Running it locally

```bash
npm install
npm start
```

The app opens, captures your own screen and serves `http://localhost:8080`.
Open it in a browser, sign in as `admin` / `admin` (`REMOTE_USER` and
`REMOTE_PASS` change that), and drive your own machine. It is the fastest way
to check that capture, input and audio work on a platform before a run.

On a Mac the first capture asks for Screen Recording: click Allow. That click
is exactly what a runner cannot make, which is why macOS is the one platform
that may refuse a session outright.

`npm run make` builds zips in `out/make/zip/`, and **Actions → Build** publishes
the same three builds as a release.

## Making it faster

- **`gaming` is the default.** 960×540 at 60 fps and 8 Mb/s is about a third
  of the pixels of 1080p: the runner's software encoder keeps up, so frames
  arrive on time instead of being dropped to keep the picture sharp. A GitHub
  Windows runner's screen is 1024×768, so this is a small downscale and not a
  blur; on Linux the virtual desktop itself is started at the preset's size.
- **`high-refresh` is the 120 fps preset.** 640×360 at 120 fps is the same
  pixels a second as gaming's 960×540 at 60, so a runner without a GPU can
  hold it. When the encoder still cannot keep up it drops the capture rate by
  itself instead of queueing frames.
- **`fps` lifts the cap** above what the preset asks (60, 90, 120). A hosted
  Windows runner's virtual display is 60 Hz and nothing in a workflow raises
  it. On Linux the desktop is Xvfb, which has no vblank, and the workflow
  switches Mesa's simulated 60 Hz off as well: there the limit is the encoder
  and the CPU, not a refresh rate.
- **Change the picture from the page.** The Picture menu in Settings switches
  presets live: fewer pixels for more frames, or the other way round, without
  a new run. On Linux the desktop's size is the size the run started with, so
  a live switch can lower the resolution below it but cannot raise it above.
  To start with a bigger desktop, pick the preset in the workflow.
- **Check the stats strip.** `limited by bandwidth` means the tunnel or the
  link, `limited by cpu` means the runner is encoding flat out with no GPU; a
  lower preset is the fix, not a higher bitrate.
- **TURN when it never connects.** Without a relay, a viewer behind a
  symmetric NAT and a runner behind another one have no path to each other.
  Any TURN service works: fill in the three `turn_*` inputs.
- **Keep the tab in front.** A background tab is a throttled tab, in every
  browser, whatever the flags on the other side.

### Adding a GPU

Hosted `windows-latest` and `ubuntu-latest` runners never have a GPU, and
nothing in a workflow can give them one. There are two ways to get one:

- **A GitHub GPU larger runner**, an NVIDIA Tesla T4 with 4 CPUs, 28 GB of
  memory and 16 GB of VRAM. It is a larger runner, so it needs an
  **organization** on GitHub Team or Enterprise Cloud (not a personal account),
  and it is billed by the minute even on a public repository. Create it in
  **Organization → Settings → Actions → Runners → New runner → New
  GitHub-hosted runner**: under **Partner** images pick the GPU-optimized
  image, and under the **GPU-powered** size pick the T4. A larger runner's
  name is also a label, so put that name in the `runner` input.
- **A self-hosted runner on your own PC**, which works on any account and
  costs no Actions minutes. Add it in **Settings → Actions → Runners → New
  self-hosted runner**, give it the label `gpu` with `--labels gpu`, and put
  `gpu` in the `runner` input. Its name is also its label.

On a self-hosted **Windows** PC, start the runner with `run.cmd` from the
session you are logged into, not as a service: a service runs in session 0,
which has no desktop to capture. Then the desktop, the encoder and the guest
all have the real GPU. On a self-hosted **Linux** PC the workflow starts its
own Xvfb display, so that desktop is virtual and only the encoder has the
GPU. Either way the machine has to stay awake for the whole session: it is
the desktop being streamed.

Without a GPU the encoder is software, which is why the `gaming` preset
exists, and the desktop draws with WARP on Windows or Mesa on Linux.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| No URL on the run page | The tunnel had no hostname: read the `Start tunnel` step. The URL is also printed in the job log. |
| `Start tunnel` fails with 429 | Cloudflare rate limits account-less quick tunnels, per network and per moment. The workflow already retries six times over about four minutes. If it still refuses: cancel other runs of this workflow, wait a few minutes, or pass `tunnel_command` — `ssh -R 80:localhost:$PORT nokey@localhost.run` prints an `https` address and needs no account. |
| The page loads but the picture stays black | The `Display capture` row on the runner's own window says why: usually no desktop session, or the display slept. |
| Connected, and the page says "No video track has arrived" | The runner has nothing to send: its `Display capture` row and the `[encoder]` lines in the job log say why. |
| Connected, with a video track, but 0 frames | The encoder never started. The job log's `[encoder]` line prints frames encoded and the reason it is limited; the page asks for a fresh keyframe by itself three times before giving up. |
| macOS says "macOS refused screen recording: a runner has nobody to click Allow" | The app cannot approve its own Screen Recording, so the workflow writes the grant into the TCC database for both permissions and both bundle ids, and logs what happened. Where the image makes that database read-only there is no path, and `windows-latest` or `ubuntu-latest` is the desktop that works. |
| The picture works, nothing moves | Read the `native-apis loaded for <platform>/<arch>` line in the job log. When it is absent, that platform has no prebuilt addon and only the screen can work. On macOS it also means Accessibility was not granted, which is a second permission next to the screen. |
| The picture is delayed rather than choppy | The encoder is behind: `limited by cpu` in the `[encoder]` line means the frames it cannot encode are queueing, and the capture is already being asked for half as many. `limited by bandwidth` means the link: a lower Picture preset, or TURN. |
| "Waiting for the runner's display…" forever | Capture never succeeded; the same row has the error. |
| Connected, but clicks do nothing | `native-apis` failed to load, which is logged at startup: the platform has no prebuilt addon. |
| The picture is smooth, the mouse is not | The tunnel is fine and the encoder is busy: check `limited by` on the runner window. |
| It drops for a moment | The tunnel or the network; the session reconnects by itself with backoff. A six hour job limit is the only hard stop. |
| Sound never arrives | No loopback device, which the runner window reports as `without audio`. |

## Notes and limits

- A job is capped at six hours by GitHub, and everyone shares the account's
  Actions minutes. Public repositories are free.
- **macOS is the one platform that may refuse outright, and it needs two
  permissions, not one.** Screen Recording lets the app see the desktop,
  Accessibility lets it move the mouse and type into it — a session granted
  only the first is a picture that nothing can drive. Both dialogs need
  somebody to click Allow, and a runner has nobody, so the workflow writes
  both grants into the TCC database for both bundle ids and logs what the
  database said. Where the image makes it read-only, the page says so instead
  of waiting, and `windows-latest` or `ubuntu-latest` is the desktop that
  needs no permission at all.
- Everything the app is doing is in the job log: the platform and preset it
  started with, every capture attempt with its reason, which screen source it
  picked, whether the input addon loaded, and the encoder's frames, bytes and
  limit every five seconds.
- One viewer at a time, by design: two cursors on one pointer is not a
  feature.
- **Hosted runners have no GPU.** The encoder is software on both Windows and
  Linux, which is why the frame rate matters more than the bitrate. On Linux
  the workflow installs Mesa, so the desktop still has an OpenGL and a Vulkan
  device to draw with; on Windows it has WARP for Direct3D. If your account
  has a larger runner with a GPU, pass its label in `runner` and the encoder
  is that one.
- The screen is a VM's screen. There is no GPU, so the encoder is software,
  and a game that needs DirectX will run on a software rasteriser or not at
  all. This is a desktop in a browser, not a gaming PC.
- Everything is behind basic auth over TLS, but the tunnel URL is a public
  address while the run lasts: treat the password like a door key.
- Do not use this to get around a service's terms, to mine, or to run anything
  that a runner is not for. Accounts that abuse Actions get suspended.
