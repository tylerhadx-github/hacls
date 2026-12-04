// ffmpeg / ffprobe access. Binaries come from the ffmpeg-static / ffprobe-static npm packages
// (installed under this folder only). Everything is piped through stdout; nothing is written to disk.
import { spawn, execFileSync } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import ffprobe from 'ffprobe-static';

export function probe(file) {
  const json = execFileSync(
    ffprobe.path,
    ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file],
    { encoding: 'utf8' },
  );
  const info = JSON.parse(json);
  const v = info.streams.find((s) => s.codec_type === 'video');
  const a = info.streams.find((s) => s.codec_type === 'audio');
  if (!v) throw new Error('no video stream');
  if (!a) throw new Error('no audio stream');
  return {
    width: v.width,
    height: v.height,
    fpsNominal: v.r_frame_rate,
    durationS: Number(info.format.duration),
    audioRate: Number(a.sample_rate),
  };
}

/** Run ffmpeg and call onChunk for each stdout chunk. Resolves on exit code 0. */
function runFfmpeg(args, onChunk) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.stdout.on('data', onChunk);
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err}`))));
  });
}

/** Mono float32 PCM at `rate` Hz. */
export async function decodeAudio(file, rate = 22050) {
  const chunks = [];
  await runFfmpeg(['-i', file, '-vn', '-ac', '1', '-ar', String(rate), '-f', 'f32le', 'pipe:1'], (c) => chunks.push(c));
  const buf = Buffer.concat(chunks);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length - (buf.length % 4));
  return new Float32Array(ab);
}

/** Stream raw RGB24 frames (resampled to `fps`, scaled to width x height); onFrame(buffer, index). */
export async function streamFrames(file, { fps, width, height }, onFrame) {
  const size = width * height * 3;
  let carry = Buffer.alloc(0), index = 0;
  const vf = `fps=${fps},scale=${width}:${height}:flags=area`;
  await runFfmpeg(['-i', file, '-an', '-vf', vf, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], (chunk) => {
    carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    while (carry.length >= size) {
      onFrame(carry.subarray(0, size), index++);
      carry = carry.subarray(size);
    }
  });
  return index;
}
