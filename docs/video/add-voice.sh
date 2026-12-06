#!/bin/sh
# Usage: ./add-voice.sh voice.m4a  → spar-demo-voice.mp4 (your voice replaces the silent track; video unchanged)
set -e
cd "$(dirname "$0")"
FF=$(node -e "process.stdout.write(require('ffmpeg-static'))")
"$FF" -hide_banner -loglevel error -y -i spar-demo.mp4 -i "$1" -map 0:v -map 1:a -c:v copy -c:a aac -b:a 160k \
  -af "apad" -shortest -movflags +faststart spar-demo-voice.mp4
echo "wrote $(pwd)/spar-demo-voice.mp4"
