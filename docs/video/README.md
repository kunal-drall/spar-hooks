# How the demo video was made

The video is recorded by script from the real app, in real time, on the local fork (anvil forking Unichain Sepolia,
with the engine on :8787 and the web app on :5173). Nothing is sped up and there is no AI voice: captions are on screen.

- `capture.mjs` ran the trading-agent demo (`npm run trader -- --reset`, `DEMO_PAUSE_MS=1800`) and saved every output
  chunk with its time offset to `trader.json`.
- `cards/term.html` replays that run in xterm.js at its recorded timing, pausing between sections so captions can be read.
- `record.mjs` drives headless Chromium through the cards and the live app (including a live probe of the QuoteLiar bait
  hook), overlays captions, and saves 1920×1080 frames through the Chrome DevTools screencast.
- The frames are encoded to H.264 with ffmpeg (see `NARRATION.md` for the optional voice-over and `add-voice.sh`).

Fonts in `cards/fonts` are Archivo and IBM Plex (SIL Open Font License), copied from the web app's @fontsource packages.

```sh
cd docs/video && npm install && node record.mjs   # needs the local demo running: contracts/script/demo-local.sh up, engine, web
```
