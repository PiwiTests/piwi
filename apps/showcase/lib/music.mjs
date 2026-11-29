// The music: one calm piano recording under the full cut, from the title card to the end card, quieter while the voice
// reads a line. The end card credits it.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The track: Debussy's "Clair de lune", played by Laurens Goedhart in 2011 and published by him under CC BY 3.0 (the
 * composition is in the public domain; `source`, on Wikimedia Commons), kept in this repository in Git LFS (`file`)
 * and checked by its SHA-256. The license asks for the credit, its name and URL, and a word that the cut changed it. `level`
 * narrows the recording's own loudness range (15.6 LU, a whisper to a climax) to about 7 LU: a slow leveler, then a
 * gentle compressor. Its length in seconds and its integrated loudness in LUFS once leveled, measured once, so that the
 * mix is computed from them alone.
 */
export const MUSIC = {
  source: 'https://commons.wikimedia.org/wiki/File:Clair_de_lune_(Claude_Debussy)_Suite_bergamasque.ogg',
  file: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'music', 'clair-de-lune-goedhart.ogg'),
  sha256: '2f7a1e833f4e2408d9d1b893131863d790ba75cd5fbcf81292dc5ed6f25918fe',
  seconds: 304.09,
  level: 'dynaudnorm=f=500:g=31:m=8:p=0.9,acompressor=threshold=-20dB:ratio=2.5:attack=300:release=2500',
  lufs: -20.6,
  credit:
    'Music: Debussy, “Clair de lune”, played by Laurens Goedhart, leveled for this video · CC BY 3.0 · creativecommons.org/licenses/by/3.0',
};

/**
 * The bed: the music's loudness alone, in LUFS, and how much lower it plays under the voice, in dB, before the voice's
 * lines duck it further; its fades in and out and the crossfade of a loop, in seconds; and how long before the cut's end
 * the track may end without a loop.
 */
export const BED = { lufs: -25, underVoice: -5, fadeIn: 2, fadeOut: 4, crossfade: 6, endSlack: 8 };

/** The track's path, once checked: a checkout without Git LFS's objects holds a pointer in its place. */
export function musicFile() {
  const file = MUSIC.file;
  const sum = fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
  if (sum !== MUSIC.sha256) {
    throw new Error(`the music, ${file}, is not the recording expected: fetch it with \`git lfs pull\``);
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
 * leveled by its `level`, faded in and out (over the whole cut when it is shorter than a fade), at `BED.lufs`; under the
 * voice track at `voice` when given, lower by `BED.underVoice` and ducked by each line. The voice, taken down to one
 * channel, plays at its own level in both. The inputs, then the filter graph whose output is `[sound]`.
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
  const fadeIn = Math.min(BED.fadeIn, seconds);
  const fadeOut = Math.min(BED.fadeOut, seconds);
  graph.push(
    `${music}${track.level ? `${track.level},` : ''}volume=${gain.toFixed(2)}dB,apad,atrim=0:${end},afade=t=in:d=${fadeIn},` +
      `afade=t=out:st=${(seconds - fadeOut).toFixed(3)}:d=${fadeOut},aresample=48000${voice ? '[bed]' : '[sound]'}`,
  );
  if (voice) {
    graph.push(
      '[0:a]aresample=48000,aformat=channel_layouts=mono,pan=stereo|c0=c0|c1=c0,asplit=2[voice][key]',
      '[bed][key]sidechaincompress=threshold=0.03:ratio=3:attack=30:release=1000[ducked]',
      `[voice][ducked]amix=inputs=2:normalize=0:duration=first,atrim=0:${end},alimiter=limit=0.84:level=false[sound]`,
    );
  }
  return [...inputs, '-filter_complex', graph.join(';')];
}
