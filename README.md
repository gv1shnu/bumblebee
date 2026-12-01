# Bumblebee

A macOS app that can't speak in its own voice. You type a message; it answers by splicing
together fragments of dialogue from your own films and television — the way Bumblebee talks
through his radio after his voice box is destroyed. A terminal types the reply in sync with
the audio and names the station each fragment came from.

Half the point is that it's approximate. It reaches for the nearest phrase it has, stitches
the borrowed voices together with tuning static, and runs the whole thing through one
band-limited filter so a dozen unrelated recordings sound like a single damaged speaker.

## Demo

<!--
  Demo video goes here. To embed it on GitHub:
  1. Record a 30–60s screen capture (see the shot list below), export MP4, H.264, ≤ ~10 MB.
  2. On github.com, edit this file (or open a throwaway issue) and drag the MP4 into the
     text box. GitHub uploads it and inserts a URL like
     https://github.com/gv1shnu/bumblebee/assets/<id>.
  3. Paste that URL on its own line, right below this comment. GitHub renders an inline
     player from a bare asset URL — no <video> tag or markdown needed.
  Shot list: Setup (green checks, installed models) → pick a folder → Tune the library
  (progress) → Radio: type a line, hear the spliced reply while the terminal types in sync
  and the station tag changes → flip Free-speak and speak a literal line.
-->

_Demo video coming soon._

## Install

Download `Bumblebee-<version>-arm64.pkg` from the
[latest release](https://github.com/gv1shnu/bumblebee/releases/latest) and open it. It needs a
Mac with Apple silicon and nothing else: Ollama, ffmpeg, whisper and the on-device Speech helper
are all inside the app.

While it installs, the installer looks at your Mac's chip and memory and downloads the models
that suit it: a reply model, `nomic-embed-text` for search, and a whisper speech model. On an
8 GB Mac that's about 3.3 GB, and the installer sits on "Running package scripts" for a few
minutes while it downloads. If a download can't finish (say you're offline), the install still
completes and **Setup** in the app offers the same downloads. The installer's log is at
`~/Library/Logs/Bumblebee/install.log`.

The installer isn't signed with an Apple Developer ID yet, so macOS will refuse to open it the
first time. Go to **System Settings → Privacy & Security**, scroll down to the message about
Bumblebee, and click **Open Anyway**.

### How the reply model is chosen

The pick works like [llmfit](https://github.com/AlexsJones/llmfit): the model has to fit in the
memory the GPU can use and run at a usable speed on your chip, and the best model that does
wins. Bigger Macs get bigger models, from `qwen3:4b-instruct` on an 8 GB Mac up to
`qwen3:235b-instruct` on a 256 GB Mac Studio. Only instruct models are on the list: reasoning
models spend minutes thinking before a reply that needs about twenty tokens. The app uses an
Ollama that's already running if there is one, otherwise it starts its own; models are kept in
the standard `~/.ollama` folder either way.

"Usable speed" means a whole reply, not just typing speed: reading the prompt (about 1,500
tokens of candidate phrases) dominates on base chips, so the estimate counts both. The
**Reply speed** setting picks the budget: Quality allows about 25 seconds, Fast about 8. The
installer also times one real reply on your Mac and steps down to a smaller model if this
Mac turns out slower than estimated; the measurement is kept in `speed-calibration.json` so
Setup agrees with it later. Models that won't fit on your disk are skipped.

Everything runs locally. Nothing leaves the machine except those model downloads, and radio if
you turn it on (see below). The corpus is built entirely from your own local media. It is never
bundled with the app and never distributed.

## Build and run

```bash
npm install
npm run dev      # develop against a live Electron window
npm run build    # type-check and bundle main, preload, renderer
npm test         # unit tests
npm run format   # format the code (Prettier); format:check only checks
npm run vendor   # build the bundled tools into vendor/ (cached; first run takes a few minutes)
npm run dist     # vendor + build, then package an arm64 .pkg installer
```

`npm run vendor` downloads a pinned, checksum-verified Ollama and builds ffmpeg (LGPL, audio
only), whisper-cli (Metal) and the Speech helper from source. It needs the Xcode command-line
tools; cmake is set up privately if it isn't installed. In dev the app uses `vendor/` when it
exists, and falls back to tools on your `PATH` when it doesn't.

`npm run eval` sends 50 fixed messages through the real reply pipeline against your library and
local model, and reports how often the model answered, reply times and what it said
(`-- --model <tag>`, `--cap <n>`, `--fast`, `--out results.json`). Run it before and after
changing the prompt or the model.

Native modules: `better-sqlite3` has to be built for whichever runtime loads it. If
`npm run dev` reports a `NODE_MODULE_VERSION` mismatch, run `npx electron-builder install-app-deps`;
before `npm run eval` (plain Node), run `npm rebuild better-sqlite3`. If Electron itself is
missing (`node_modules/electron/path.txt` not found), run `node node_modules/electron/install.js`.
Node 22 LTS is the safest version to develop with.

First launch opens **Setup**: it shows your Mac, the installed models, and lets you point the
receiver at a folder of media. Once a clip or two exists, the **Radio** screen is where you
talk to it.

## How it works

Two loops and one boundary. The renderer never touches Node — everything crosses a single
typed IPC bridge (`src/shared/ipc.ts`, handled in `src/main/ipc.ts`).

**Ingest** turns your video and audio files into a corpus of short clips. It pulls out the
dialogue (the centre channel on 5.1, a downmix otherwise), then gets the text: if a file
already ships an English subtitle it reads the cues and skips transcription, otherwise it
runs `whisper-cli` with automatic language detection. When whisper covers little of a file —
common with non-English audio — the same clip is handed to macOS's on-device Speech
recogniser as a second pass, and any phrases whisper missed are added to the corpus. Clean
phrases are cut from a 48 kHz master with 10/12 ms fades and normalised per source —
deliberately leaving a few dB of variance between sources. Distinct phrases are embedded
with `nomic-embed-text` so replies can reach for them by meaning, not just keywords.

Before transcription, **Clean up dialogue** runs a vocal-separation model (Kim_Vocal_2,
MDX-Net, ONNX) over the dialogue track to strip score and effects, so whisper hears cleaner
speech and clips carry less music. It streams the track in six-second chunks (CoreML on Apple
silicon) and is cached per file. It roughly doubles import time on a base chip; turn it off in
Settings if that matters more. Each clip is also tagged with how it's delivered (urgent,
excited, calm, questioning, loud, quiet, fast, slow), measured from loudness, pitch, speaking
rate and the pitch at the end of the line, compared with the rest of the same film.

**Replies** come from the local model. Candidate phrases are found by keyword and by
meaning, ranked, and offered to the model as a numbered list (delivery tags shown in
brackets) with a few worked examples; the model can only answer with numbers from that list,
so it can't misquote a phrase. Bumblebee remembers the last four exchanges for half an hour,
so a follow-up makes sense, and avoids repeating the phrases it just used. **New
conversation** forgets them.

You can also talk instead of typing: hold Space (or the mic button) on the Radio screen, or
press ⌥Space from any app. The recording is transcribed on the Mac by whisper and deleted.

**Conversation** turns your message into speech. A cost-based matcher (Viterbi, not greedy)
covers the text with the clips it has, and the audio engine splices them with tuning static
and gaps. Every clip passes through one ~1150 Hz band-pass filter — that single line is
what makes a dozen unrelated recordings sound like one damaged speaker instead of a
playlist, so it is never optional. All randomness is seeded, so the same reply reproduces
the same audio exactly — which is also how **Export** works: it re-renders a finished reply
offline to a WAV with a matching SRT of the spoken fragments.

**Radio** (Library → Radio, off by default) adds a fallback vocabulary for phrases your
library doesn't have. It downloads public-domain old-time radio from the Internet Archive, and
records five-minute pieces of live talk stations you pick from [Radio
Browser](https://www.radio-browser.info), within a daily listening budget. Pieces that are
mostly music are dropped, phrases that repeat across a station's recordings (adverts, idents)
are rejected, and only high-confidence clips are kept. Replies always prefer your own library,
radio clips sound a little more band-limited, live radio is never exported, and live
recordings are deleted after 30 days (2 GB cap by default).

The chat and embedding models are warmed into memory at startup so the first reply isn't
slowed by a cold load. The corpus lives in SQLite at `app.getPath('userData')`, with clip
audio on disk beside it.

## Project layout

```
src/
  main/                  Electron main process (Node)
    index.ts             startup: opens the library, starts background work, opens the window
    ipc.ts               every request the renderer can make, grouped by feature
    window.ts, tray.ts   the window; the menu bar item and the ⌥Space talk shortcut
    install.ts           run by the .pkg installer to download this Mac's models
    process.ts           finding and running the bundled tools (ffmpeg, whisper-cli, …)
    library/db.ts        the SQLite corpus: sources, clips, tags, embeddings, settings, history
    import/              "Tune the library"
      ingest.ts          the pipeline, one named step per stage
      transcript.ts      whisper JSON and subtitles → phrase candidates
      separate.ts        background-music removal (vocal model, ONNX)
      stft.ts            the FFT/STFT maths separate.ts needs
      tone.ts            delivery tags (loudness, pitch, rate)
      speech.ts          the macOS Speech second-pass transcriber
    reply/               answering a message
      reply.ts           gather and rank candidate phrases, call the model
      prompt.ts          the prompt, output schema and parsing (pure, tested)
      conversation.ts    short-term memory for follow-ups
      voice.ts           push-to-talk transcription
    models/              choosing, downloading and running models
      recommend.ts       which reply/speech model suits this Mac, and the speed calibration
      ollama.ts          talking to Ollama
      setup.ts           machine detection and downloads for the Setup screen
    radio/radio.ts       radio as a fallback vocabulary
  preload/index.ts       exposes the IPC bridge to the renderer as window.bridge
  shared/                types and the IPC channel list, used by both sides
  renderer/              the UI (React)
    App.tsx              shell and navigation
    screens/             RadioScreen (talk to it), Setup, Library, RadioSettings
    audio/               playback engine, text→clip matcher, mic capture, WAV/SRT export
    styles/              base.css and the device skin (device.css)
  cli/ingest.ts          import from the command line
scripts/                 vendor tools, dev bundle name, reply eval
native/                  the Swift Speech helper
build/                   icons and the .pkg installer scripts
```

Tests sit next to the code they test (`*.test.ts`) and run with Vitest.

## License

[MIT](LICENSE) © Vishnu Gandarapu. The code is MIT-licensed; the dialogue corpus is built
from your own local media, stays on your machine, and is never part of this project.

The app bundles third-party tools under their own licenses, each shipped next to it in
`Bumblebee.app/Contents/Resources`: [Ollama](https://github.com/ollama/ollama) (MIT),
[whisper.cpp](https://github.com/ggml-org/whisper.cpp) (MIT) and
[FFmpeg](https://ffmpeg.org) (LGPL 2.1 or later). FFmpeg is the unmodified 9.0.2 release from
<https://ffmpeg.org/releases/>, built as a separate program with the configuration in
[`scripts/vendor.mjs`](scripts/vendor.mjs).
