# Media fixtures

The media viewer specs (`e2e/desktop/media-viewer.spec.ts`, `e2e/desktop/journey-s2-media-viewer.spec.ts`,
`e2e/remote/file-viewer.spec.ts`) play these files. They were encoded with FFmpeg 9.0 (gyan.dev full build); any FFmpeg
with libx264, AAC and libopus gives files with the same streams, sizes in pixels and lengths. The specs pad copies of them
at test time to reach large sizes, and write the WAV and the broken files they need themselves.

| File | What it is |
| --- | --- |
| `landscape.mp4` | 320 × 180, 10 s, H.264 baseline and AAC, `moov` first |
| `portrait.mp4` | 180 × 320, 10 s, H.264 baseline and AAC, `moov` first |
| `demo-walkthrough.mp4` | 1920 × 1080, 141 s of one still color at 1 frame a second, H.264, no audio, `moov` first |
| `audio-only.webm` | 3 s of Opus, no video track |

```sh
ffmpeg -f lavfi -i "testsrc2=size=320x180:rate=12" -f lavfi -i "sine=frequency=440:sample_rate=44100" -t 10 \
  -c:v libx264 -profile:v baseline -crf 38 -pix_fmt yuv420p -g 12 -c:a aac -b:a 32k -movflags +faststart landscape.mp4
ffmpeg -f lavfi -i "testsrc2=size=180x320:rate=12" -f lavfi -i "sine=frequency=660:sample_rate=44100" -t 10 \
  -c:v libx264 -profile:v baseline -crf 38 -pix_fmt yuv420p -g 12 -c:a aac -b:a 32k -movflags +faststart portrait.mp4
ffmpeg -f lavfi -i "color=c=0x2a4365:size=1920x1080:rate=1" -t 141 \
  -c:v libx264 -tune stillimage -pix_fmt yuv420p -g 141 -movflags +faststart demo-walkthrough.mp4
ffmpeg -f lavfi -i "sine=frequency=330:sample_rate=48000" -t 3 -c:a libopus -b:a 24k audio-only.webm
```
