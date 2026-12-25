# Third-party components

| Component | Version | Licence | Why it is bundled |
|---|---|---|---|
| @ffmpeg/ffmpeg (wrapper) | 0.12.15 | MIT | API around the FFmpeg worker |
| @ffmpeg/core (single-thread wasm) | 0.12.10 | GPL-2.0-or-later (FFmpeg GPL build) | merge/remux/transcode/MP3 for 1080p+ YouTube outputs |

The GPL-2.0-or-later core is bundled unmodified in `dist/extension/vendor/core/`; its corresponding
source is the `@ffmpeg/core@0.12.10` npm package and the upstream FFmpeg sources it was built from
(https://github.com/ffmpegwasm/ffmpeg.wasm, https://ffmpeg.org). Rebuilds copy the files from
`node_modules` (`npm install` is required before `npm run build`) and never commit the binaries.

The single-thread build has a 2 GiB wasm heap, but media does not pass through it as a whole: inputs
are mounted as files and the output is written straight to the extension's file storage. Merging a
747 MB video track took about 350 MB of memory and one of 2.2 GB about 630 MB. What long 4K videos
do need is disk space, about twice their size while they are finished. WebM is only ever a stream
copy (VP8/VP9/AV1 + Vorbis/Opus): other sources are refused. MP4 is repackaged without re-encoding
where the codecs allow it; re-encoding to MP4 is limited to clips of up to 3 minutes.
