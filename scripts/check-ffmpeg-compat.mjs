import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const minimumMajor = 6;

function run(program, args, options = {}) {
  try {
    return execFileSync(program, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      ...options,
    });
  } catch (error) {
    const detail = [error.stdout, error.stderr]
      .filter(Boolean)
      .join('\n')
      .trim();
    throw new Error(
      `${program} ${args.join(' ')} failed${detail ? `:\n${detail}` : '.'}`,
      { cause: error },
    );
  }
}

function version(program) {
  const output = run(program, ['-version']);
  const match = output.match(/\bversion\s+n?(\d+)\.(\d+)/i);
  if (!match) throw new Error(`Cannot read ${program} version from its banner.`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major < minimumMajor) {
    throw new Error(
      `${program} ${major}.${minor} is too old; FFmpeg and FFprobe 6.0 or newer are required.`,
    );
  }
  return `${major}.${minor}`;
}

const ffmpegVersion = version('ffmpeg');
const ffprobeVersion = version('ffprobe');
const directory = mkdtempSync(join(tmpdir(), 'amv-ffmpeg-compat-'));

try {
  const unrotated = join(directory, 'input.mp4');
  const rotated = join(directory, 'rotated.mp4');
  run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'color=c=black:s=32x16:r=1:d=1', '-frames:v', '1', '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p', '-y', unrotated,
  ]);
  run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-display_rotation', '90', '-i',
    unrotated, '-c', 'copy', '-y', rotated,
  ]);
  run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-i', rotated, '-frames:v', '1',
    '-fps_mode', 'passthrough', '-f', 'null', '-',
  ]);
  const frames = run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_frames',
    '-show_entries', 'frame=best_effort_timestamp_time:frame_side_data=',
    '-of', 'csv=p=0', rotated,
  ]);
  if (!frames.trim()) throw new Error('FFprobe returned no frame timestamps.');
  console.log(`FFmpeg ${ffmpegVersion} / FFprobe ${ffprobeVersion}: required rotation, fps_mode and frame-side-data probes passed.`);
} finally {
  rmSync(directory, { recursive: true, force: true });
}
