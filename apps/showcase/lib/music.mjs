// The music: one calm instrumental track under the full cut, from the title card to the end card, quieter while the
// voice reads a line. Its license asks for the credit the end card shows.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * The track: Kevin MacLeod's "Inspired", under CC BY 4.0, from incompetech.com, checked by its SHA-256; its length in
 * seconds and its integrated loudness in LUFS, measured once, so that the mix is computed from them alone.
 */
export const MUSIC = {
  url: 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/Inspired.mp3',
  file: 'Inspired.mp3',
  sha256: '40b1af74145cedac77814d060155ad4658e04efa14d1b649decedc98fbb25f69',
  seconds: 286.07,
  lufs: -12.82,
  credit: 'Music: “Inspired”, Kevin MacLeod (incompetech.com) · CC BY 4.0 · creativecommons.org/licenses/by/4.0',
};

/**
 * The bed: the music's loudness alone, in LUFS, and how much lower it plays under the voice, in dB, before the voice's
 * lines duck it further; its fades in and out and the crossfade of a loop, in seconds; and how long before the cut's end
 * the track may end without a loop.
 */
export const BED = { lufs: -25, underVoice: -5, fadeIn: 2, fadeOut: 4, crossfade: 6, endSlack: 8 };

/** Where the track is kept between cuts: `SHOWCASE_MUSIC_CACHE`, else the user's cache folder. */
export function musicCache() {
  return process.env.SHOWCASE_MUSIC_CACHE ?? path.join(os.homedir(), '.cache', 'piwi-showcase', 'music');
}

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The track's path in `dir`, downloaded there once (with curl, which follows the machine's proxy) and checked. */
export function ensureMusic(dir = musicCache(), say = () => {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, MUSIC.file);
  if (fs.existsSync(file) && sha256(file) === MUSIC.sha256) return file;
  say(`the music's ${MUSIC.file}, downloaded once into ${dir}`);
  execFileSync('curl', ['-fsSL', '--retry', '3', '-o', file, MUSIC.url], { stdio: 'inherit' });
  if (sha256(file) !== MUSIC.sha256) {
    fs.rmSync(file);
    throw new Error(`the music's ${MUSIC.file} is not the file expected: its SHA-256 differs`);
  }
  return file;
}

/**
 * How many times the track plays, each crossfaded into the next, to last `seconds`: once unless it would end more than
 * `BED.endSlack` before.
 */
export function plays(trackSeconds, seconds) {
  let n = 1;
  while (n * trackSeconds - (n - 1) * BED.crossfade < seconds - BED.endSlack) n++;
  return n;
}

/**
 * The ffmpeg arguments for the cut's sound, `seconds` long: the track at `file` (`MUSIC`'s), looped as `plays` says,
 * faded in and out, at `BED.lufs`; under the voice track at `voice` when given, lower by `BED.underVoice` and ducked
 * by each line. The voice, read as one channel, plays at its own level in both. The inputs, then the filter graph whose
 * output is `[sound]`.
 */
export function soundArguments({ file, seconds, voice = null, track = MUSIC }) {
  const n = plays(track.seconds, seconds);
  const first = voice ? 1 : 0;
  const inputs = [...(voice ? ['-i', voice] : []), ...Array.from({ length: n }, () => ['-i', file]).flat()];
  const graph = [];
  let music = `[${first}:a]`;
  for (let i = 1; i < n; i++) {
    graph.push(`${music}[${first + i}:a]acrossfade=d=${BED.crossfade}[loop${i}]`);
    music = `[loop${i}]`;
  }
  const gain = BED.lufs - track.lufs + (voice ? BED.underVoice : 0);
  const end = seconds.toFixed(3);
  graph.push(
    `${music}volume=${gain.toFixed(2)}dB,apad,atrim=0:${end},afade=t=in:d=${BED.fadeIn},` +
      `afade=t=out:st=${(seconds - BED.fadeOut).toFixed(3)}:d=${BED.fadeOut},aresample=48000${voice ? '[bed]' : '[sound]'}`,
  );
  if (voice) {
    graph.push(
      '[0:a]aresample=48000,pan=stereo|c0=c0|c1=c0,asplit=2[voice][key]',
      '[bed][key]sidechaincompress=threshold=0.03:ratio=3:attack=30:release=1000[ducked]',
      `[voice][ducked]amix=inputs=2:normalize=0:duration=first,atrim=0:${end},alimiter=limit=0.84:level=false[sound]`,
    );
  }
  return [...inputs, '-filter_complex', graph.join(';')];
}
