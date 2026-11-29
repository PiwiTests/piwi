import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BED, MUSIC, plays, soundArguments } from '../lib/music.mjs';

const graphOf = (args) => args[args.indexOf('-filter_complex') + 1];

describe('the music', () => {
  test('is pinned: its file checked by its SHA-256, its length and loudness measured, its credit given', () => {
    assert.match(MUSIC.sha256, /^[0-9a-f]{64}$/);
    assert.ok(MUSIC.seconds > 0 && MUSIC.lufs < 0);
    assert.match(MUSIC.credit, /Laurens Goedhart/);
    assert.match(MUSIC.credit, /CC BY 3\.0 · creativecommons\.org\/licenses\/by\/3\.0/);
    assert.match(MUSIC.credit, /leveled for this video/);
  });

  test('plays once unless it would end more than the slack before the cut', () => {
    assert.equal(plays(286, 200), 1);
    assert.equal(plays(286, 286 + BED.endSlack), 1);
    assert.equal(plays(286, 286 + BED.endSlack + 1), 2);
    assert.equal(plays(100, 300), 4);
  });
});

describe('the sound', () => {
  test('alone, is the track at the bed’s loudness, cut to the cut’s length and faded at both ends', () => {
    const args = soundArguments({ file: 'm.mp3', seconds: 120 });
    assert.deepEqual(args.slice(0, 2), ['-i', 'm.mp3']);
    const graph = graphOf(args);
    assert.ok(graph.startsWith(`[0:a]${MUSIC.level},volume=${(BED.lufs - MUSIC.lufs).toFixed(2)}dB,`));
    assert.match(graph, /apad,atrim=0:120\.000,/);
    assert.match(graph, new RegExp(`afade=t=in:d=${BED.fadeIn},afade=t=out:st=${120 - BED.fadeOut}\\.000:`));
    assert.match(graph, /\[sound\]$/);
    assert.doesNotMatch(graph, /acrossfade|sidechain/);
  });

  test('fades in and out over the whole of a cut shorter than a fade', () => {
    const graph = graphOf(soundArguments({ file: 'm.mp3', seconds: 1.5 }));
    assert.match(graph, /afade=t=in:d=1\.5,afade=t=out:st=0\.000:d=1\.5,/);
  });

  test('loops a track shorter than the cut, each play crossfaded into the next', () => {
    const args = soundArguments({ file: 'm.mp3', seconds: 300, track: { ...MUSIC, seconds: 100, level: null } });
    assert.equal(args.filter((a) => a === 'm.mp3').length, 4);
    const graph = graphOf(args);
    assert.match(graph, new RegExp(`\\[0:a\\]\\[1:a\\]acrossfade=d=${BED.crossfade}\\[loop1\\]`));
    assert.match(graph, /\[loop2\]\[3:a\]acrossfade=d=\d+\[loop3\];\[loop3\]volume=/);
  });

  test('under the voice, is lower and ducked by each line, the voice on top', () => {
    const args = soundArguments({ file: 'm.mp3', seconds: 60, voice: 'v.m4a' });
    assert.deepEqual(args.slice(0, 4), ['-i', 'v.m4a', '-i', 'm.mp3']);
    const graph = graphOf(args);
    assert.ok(graph.startsWith(`[1:a]${MUSIC.level},volume=${(BED.lufs - MUSIC.lufs + BED.underVoice).toFixed(2)}dB,`));
    assert.match(
      graph,
      /\[0:a\]aresample=48000,aformat=channel_layouts=mono,pan=stereo\|c0=c0\|c1=c0,asplit=2\[voice\]\[key\]/,
    );
    assert.match(graph, /\[bed\]\[key\]sidechaincompress=[^;]*\[ducked\]/);
    assert.match(graph, /\[voice\]\[ducked\]amix=inputs=2:normalize=0:duration=first,atrim=0:60\.000,[^;]*\[sound\]$/);
  });
});
