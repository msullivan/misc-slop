# stop-leaks

A web page that listens through the microphone, notices when a new steady noise
starts and stops, and keeps a log. Made for an iPad next to a toilet that leaks
now and then. Audio is analysed on the device and never stored or sent.

Plain static files in `public/`, no build step, no dependencies.

## Running it on the iPad

Browsers only allow microphone use over https (or on `localhost`), so opening
`http://192.168.x.x/` on the iPad will not work. Any of these will:

- Put `public/` on any static https host (Vercel, Netlify, Cloudflare Pages,
  GitHub Pages). It uses relative paths, so a subdirectory is fine.
- `tailscale serve` from a computer, if the iPad is on the same tailnet.
- On a laptop instead of the iPad:
  `python3 -m http.server -d public`, then `http://localhost:8000`.

It needs iPadOS 15.4, and 16.4 for the page to keep the screen on by itself.
The page says so if something it needs is missing.

Setup, for an iPad on battery:

1. Charge it fully. For longer runs, use a USB power bank.
2. Turn Low Power Mode **off** (Settings > Battery). It sets Auto-Lock to 30
   seconds, which would end listening if the page's own screen lock ever failed.
3. Set Settings > Display & Brightness > Auto-Lock to Never, as a second line of
   defence. Put it back afterwards.
4. Open the page in a **Safari tab**, not as a Home Screen app.
5. Put the iPad where it will stay, with the noise not running. Press Start,
   allow the microphone, and leave quietly for 20 seconds.
6. Press "Dim screen" and turn the brightness right down.
7. Optionally use Guided Access (Settings > Accessibility) so that a stray touch
   cannot leave the page. It has its own Display Auto-Lock setting: check that
   too.

Leave the page in front with the screen on. Locking the screen or switching
apps stops the microphone, and that time shows up in the log as "Not listening".

Test it before trusting it: run a tap or the leak, and check that the meter goes
well past the trigger mark. If it does not, move the iPad closer or lower the
trigger.

## What it does

Sound below 400 Hz is ignored, and the rest is split into six bands. Every half
second each band reports its *floor*, the level it stays above 80% of the time.
Running water raises the floor. Speech and bangs are full of gaps, so they
mostly do not. The score is how far the two most raised bands are above the
learned background.

- A noise is logged when the score stays above the trigger (5 dB by default) for
  10 seconds (adjustable), and is given the time it really began.
- It also has to be steady: three quarters of the last readings within 3 dB of
  the lowest ones. That is what rules out talk in an echoing room. Anything that
  keeps up for a full minute is logged even if unsteady, so that a sputtering
  leak is not missed.
- It ends once the score has been below half the trigger for 5 seconds (below
  the trigger itself, if the noise was loud), and is given the time it really
  stopped. Shorter dips do not split it.
- The background is learned in the first 20 seconds. It then follows slow
  changes, but is frozen while a noise is being logged, so a long leak cannot
  fade into it.
- If the room changes for good, the event stays open until you press "Recalibrate to current noise", which closes it and learns again.
- A noise already running at the start is taken as normal. When it stops, the
  log says the room got quieter, and its next start is logged.

It cannot tell water from a fan or a shower. A leak that comes on very gradually
(over ten minutes or more), or stays under the trigger, is absorbed into the
background. A minute of talk without a pause is logged as a noise, and loud talk
can put a start or end off by several seconds, or hold an event open until the
talk pauses.

Any stretch of more than 4 seconds without usable audio is logged as a gap,
whatever the cause. The page saves the time it last heard anything every 5
seconds, so after a flat battery the log still shows when listening stopped. A
noise that was open then is marked as having an unknown end.

## iPad behaviour: documented and assumed

Documented (as of December 2026):

- Safari has no `noiseSuppression` or `autoGainControl` setting, and does not
  report them. It has `echoCancellation`, and turning that off bypasses the
  system's voice processing
  ([WebKit source](https://github.com/WebKit/WebKit/blob/main/Source/WebCore/Modules/mediastream/MediaTrackSupportedConstraints.idl),
  [bug 192932](https://bugs.webkit.org/show_bug.cgi?id=192932)). The page warns
  if echo cancellation stays on.
- After an interruption, audio can stay stopped while claiming to run, or fail
  to resume (bugs [263627](https://bugs.webkit.org/show_bug.cgi?id=263627),
  [273511](https://bugs.webkit.org/show_bug.cgi?id=273511),
  [281566](https://bugs.webkit.org/show_bug.cgi?id=281566), all open). So the
  page goes by whether sound is arriving, and rebuilds the audio if not.
- The screen wake lock did not work in Home Screen apps before iPadOS 18.4
  ([bug 254545](https://bugs.webkit.org/show_bug.cgi?id=254545)), and those apps
  are reported to ask for the microphone again at each launch
  ([bug 215884](https://bugs.webkit.org/show_bug.cgi?id=215884)). Hence the
  Safari tab.
- Low Power Mode sets Auto-Lock to 30 seconds and lowers brightness
  ([Apple](https://support.apple.com/en-us/101604)).

Assumed:

- That the page's wake lock still holds in Low Power Mode. Nothing found says
  either way, so the advice is to leave that mode off.
- That recovery after a call, Siri or an alarm works unattended. If Safari wants
  a tap, the page shows "Not listening" and a button.
- How long the battery lasts. This has not been measured.

## Sessions

Start begins a session and Stop ends it. A reload, crash or interruption resumes
the same one, with the background it had already learned. The log keeps earlier
sessions until it is cleared.

## Record format

Each log entry is a plain JSON object, kept in IndexedDB. Times are UTC
epoch milliseconds.

| field | in | meaning |
|---|---|---|
| `id` | all | UUID made on the device when the record opens, never changed |
| `session` | all | UUID of the session, or `null` for the gap between one session and the next |
| `seq` | all | increasing integer, the order records were opened on this device |
| `kind` | all | `noise`, `gap` (not listening) or `note` |
| `start` | all | when it began |
| `end` | all | when it ended, `null` while still going on |
| `endKnown` | all | `null` while open. `false` means the noise was still running at `end`, the last moment it was heard, and its real end is unknown |
| `startKnown` | noise | `false` means it was already running at `start`, when listening began |
| `endReason` | noise | `null` while open, then `stopped`, `lost` (listening broke off) or `new-normal` (you accepted it as background). `endKnown` is true only for `stopped` |
| `level`, `peak` | noise | average and highest dB above background |
| `reason` | gap | `stopped` (by you), `paused` (by you, session kept), `page-closed`, `interrupted`, `audio-suspended`, `mic-ended`, `mic-muted`, `mic-denied`, `mic-busy`, `mic-timeout`, `mic-failed`, `no-mic`, `no-sound`, `opening` |
| `note` | note | `started` (a session began), `learned` (background, `start` to `end`) or `quieter` |
| `unsteady` | note `learned` | `true` if the room was too noisy to learn from well |

Every change to the log goes through `Store._change` in `public/js/store.js`.
`store.subscribe((change, detail) => ...)` reports each one as `open`, `update`,
`close` or `remove`, with the record. An open noise is updated about every 5
seconds. Things noticed only afterwards, and notes, arrive as a `close` with no
`open` before. The log keeps the latest 3000 records.

The same listeners are told about the session, with `{ session, at, reason }`:

- `session-start`, `session-resume`, `session-stop`
- `listening` and `not-listening`, on each change. A session starts and resumes
  not listening. `reason` is as for gaps.

Records left open by a crash are closed inside the `Recorder` constructor, and
the session is announced by `recorder.start()`, so subscribe before both, at the
marked place in `public/js/app.js`. `store.records` is the whole log and
`store.live.session` the current session. `#share` in `public/index.html` is an
empty, hidden spot for a link panel.

## Files

- `public/js/features.js`: audio to band floors, in the AudioWorklet
- `public/js/detector.js`: floors to noise events, pure logic
- `public/js/recorder.js`: events and gaps to log records
- `public/js/store.js`: the log itself, change notifications, CSV
- `public/js/database.js`: saving it, in IndexedDB
- `public/js/microphone.js`: opening the microphone and recovering it
- `public/js/app.js`: the page
- `npm test`: detector and log tests on synthetic audio, about two minutes
- `node tools/e2e.mjs [dir]`: the real page in headless Chrome with a WAV file as
  the microphone, about six minutes; leaves screenshots in `dir`. Needs
  Playwright installed globally.
