# Bumblebee

![Electron](https://img.shields.io/badge/electron-38-47848F)
![TypeScript](https://img.shields.io/badge/typescript-5.9-3178C6)
![React](https://img.shields.io/badge/react-19-61DAFB)
![SQLite](https://img.shields.io/badge/sqlite-sqlite--vec-003B57)
![Speech to text](https://img.shields.io/badge/speech%20to%20text-whisper.cpp-8250DF)
![Ollama](https://img.shields.io/badge/ollama-local%20LLM-000000)
![Audio](https://img.shields.io/badge/audio-FFmpeg-007808)

Bumblebee is a local macOS radio that assembles replies from dialogue clips in your own media. It can transcribe a folder of audio or video and export a reply as WAV and SRT.

![Bumblebee setup screen](docs/setup.png)

[Latest release](https://github.com/gv1shnu/bumblebee/releases/latest)

## Run locally

Install Node.js and npm, then run

```sh
npm ci
npm run dev
```

Open Setup to check the tools and install the recommended models. Choose a folder of media you have permission to use. For a production build, run `npm run build`. Run `npm test` for the unit tests and `npm run typecheck` for TypeScript checks.

## How it works

The app extracts and transcribes dialogue with FFmpeg and whisper.cpp, stores clips in SQLite, and uses Ollama for local replies and search. It joins matching clips into radio audio.

## Known limits

The packaged installer targets Apple silicon macOS. Building it with `npm run dist` requires Xcode command-line tools and downloads and builds bundled tools. Models can require substantial disk space. Replies depend on the available dialogue and may be incomplete. No dialogue corpus is included. Check your rights before using or sharing clips.

## Licence

Project code is [MIT](LICENSE). Bundled tools retain their own licences, including Ollama and whisper.cpp under MIT and FFmpeg under LGPL 2.1 or later. Barlow Condensed and JetBrains Mono are under the SIL Open Font License. Downloaded models have their own terms.
