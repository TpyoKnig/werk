/**
 * Three-note chimes in a shared harp-in-a-wide-room voice, so each outcome is told apart by ear while sounding like
 * the same app. Synthesized with Web Audio, so there's no sound file to ship.
 *
 * - `thread`: positive finish: quick upward sweep on an open D-A-E chord.
 * - `error`: negative finish (failed, stuck in a loop / step limit, context full): slower descending three-note sigh
 *   on a darker minor figure (F, D, Bb) with a warmer tone.
 * - `bot`: playful, bouncy three-note arch (A, E, A): start note, hop up, back to start.
 * - `bot-error`: bot negative finish (F, C, D): drops a fourth and settles onto a D minor 7th feel.
 */

/** What finished: a project thread or a bot, positively or with an error / stuck turn. */
export type ChimeKind = 'thread' | 'error' | 'bot' | 'bot-error';

/**
 * Each chime as a WAV file's blob URL, once it has been rendered; null when it couldn't be. The pages' CSP allows blob:
 * media for it.
 */
const rendered = new Map<ChimeKind, Promise<string | null>>();
let lastPlayed = 0;

/** Several threads finishing together chime once. */
const MIN_GAP_MS = 1000;

/** [frequency in Hz, start in seconds, how loud, how long it rings in seconds] */
type Note = [number, number, number, number];

interface ChimeSpec {
  notes: Note[];
  /** Low-pass cutoff in Hz: brighter for playful chimes, warmer for errors. */
  cutoff: number;
  /** Reverb wet level. */
  wet: number;
  /** Harmonic profile: [frequency ratio, relative gain, decay multiplier]. */
  partials: [number, number, number][];
}

const HARP_PARTIALS: [number, number, number][] = [
  [1, 1, 1],
  [2, 0.35, 0.45],
  [3, 0.15, 0.25],
  [4, 0.06, 0.12],
];

const ERROR_PARTIALS: [number, number, number][] = [
  [1, 1, 1],
  [2, 0.22, 0.4],
  [3, 0.08, 0.2],
];

const BOT_PARTIALS: [number, number, number][] = [
  [1, 1, 1],
  [2, 0.42, 0.5],
  [3, 0.2, 0.3],
  [4, 0.1, 0.16],
];

const CHIMES: Record<ChimeKind, ChimeSpec> = {
  // Positive finish: quick harp sweep up an open chord (D5, A5, E6).
  thread: {
    notes: [
      [587.33, 0.0, 0.5, 0.9], // D5
      [880.0, 0.07, 0.46, 1.0], // A5
      [1318.51, 0.14, 0.44, 1.6], // E6
    ],
    cutoff: 5200,
    wet: 0.45,
    partials: HARP_PARTIALS,
  },
  // Negative finish (error or stuck): slower, descending three-note figure (F5, D5, Bb4).
  error: {
    notes: [
      [698.46, 0.0, 0.48, 0.75], // F5
      [587.33, 0.13, 0.46, 0.85], // D5
      [466.16, 0.27, 0.5, 1.4], // Bb4
    ],
    cutoff: 2600,
    wet: 0.35,
    partials: ERROR_PARTIALS,
  },
  // Bot finish: playful start -> up -> start bounce (A5, E6, A5).
  bot: {
    notes: [
      [880.0, 0.0, 0.48, 0.65], // A5
      [1318.51, 0.085, 0.46, 0.75], // E6
      [880.0, 0.175, 0.5, 1.35], // A5
    ],
    cutoff: 6200,
    wet: 0.4,
    partials: BOT_PARTIALS,
  },
  // Bot negative finish: drops a fourth and settles on D minor (F5, C5, D5) for a Dm7 feel.
  'bot-error': {
    notes: [
      [698.46, 0.0, 0.46, 0.75], // F5
      [523.25, 0.14, 0.48, 0.85], // C5
      [587.33, 0.31, 0.42, 1.45], // D5
    ],
    cutoff: 2200,
    wet: 0.38,
    partials: ERROR_PARTIALS,
  },
};

const SAMPLE_RATE = 48_000;

/** Long enough for the last note to ring out and the room's tail after it. */
const SECONDS = 4;

/**
 * Plays the chime. It's rendered once, offline, and played as a file: creating a live AudioContext asks the audio
 * device for its settings synchronously, which held the main thread for over 100ms on the first chime of each launch,
 * a visible stutter in whatever was on screen. An offline context and an audio element do their work off it.
 * False when it stayed silent because another chime played just before.
 */
export function playChime(kind: ChimeKind = 'thread'): boolean {
  const now = Date.now();
  if (now - lastPlayed < MIN_GAP_MS) return false;
  lastPlayed = now;

  // Sound is a nicety; never let it break anything.
  let url = rendered.get(kind);

  if (!url) {
    url = renderChime(CHIMES[kind]).catch(() => null);
    rendered.set(kind, url);
  }

  void url.then(u => (u ? new Audio(u).play() : undefined)).catch(() => {});

  return true;
}

/** Renders a chime and returns it as a WAV file's blob URL. */
async function renderChime(spec: ChimeSpec): Promise<string> {
  const ctx = new OfflineAudioContext(2, SAMPLE_RATE * SECONDS, SAMPLE_RATE);
  const master = ctx.createGain();
  master.gain.value = 0.3;
  // Soften the top so the high note stays round rather than piercing.
  const tone = ctx.createBiquadFilter();
  tone.type = 'lowpass';
  tone.frequency.value = spec.cutoff;
  master.connect(tone).connect(ctx.destination);

  // A big, soft room so the sweep blooms and floats after the last note.
  const wet = ctx.createGain();
  wet.gain.value = spec.wet;
  master.connect(wet).connect(roomReverb(ctx)).connect(ctx.destination);

  for (const [freq, at, level, ring] of spec.notes)
    pluck(ctx, master, freq, at, level, ring, spec.partials);

  const audio = await ctx.startRendering();

  return URL.createObjectURL(new Blob([wav(audio)], {type: 'audio/wav'}));
}

/** A harp-like pluck: a pure fundamental and a few harmonics that fade faster, with a quick attack. */
function pluck(
  ac: BaseAudioContext,
  out: AudioNode,
  freq: number,
  at: number,
  level: number,
  ring: number,
  partials: [number, number, number][],
): void {
  for (const [ratio, gain, decayRatio] of partials) {
    const decay = ring * decayRatio;
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = freq * ratio;
    const env = ac.createGain();
    env.gain.setValueAtTime(0, at);
    env.gain.linearRampToValueAtTime(level * gain, at + 0.004);
    env.gain.exponentialRampToValueAtTime(0.0001, at + decay);
    osc.connect(env).connect(out);
    osc.start(at);
    osc.stop(at + decay + 0.05);
  }
}

/** A wide room: decaying stereo noise as the impulse response, with a long soft tail. */
function roomReverb(ac: BaseAudioContext): ConvolverNode {
  const seconds = 2;
  const length = Math.floor(ac.sampleRate * seconds);
  const impulse = ac.createBuffer(2, length, ac.sampleRate);

  for (let ch = 0; ch < 2; ch++) {
    const data = impulse.getChannelData(ch);
    for (let i = 0; i < length; i++)
      data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 2.4;
  }

  const node = ac.createConvolver();
  node.buffer = impulse;

  return node;
}

/** The audio as a 16-bit PCM WAV file, clipped to full scale as the speakers would. */
function wav(audio: AudioBuffer): ArrayBuffer {
  const channels = audio.numberOfChannels;
  const frames = audio.length;
  const bytes = frames * channels * 2;
  const view = new DataView(new ArrayBuffer(44 + bytes));

  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i));
  };

  text(0, 'RIFF');
  view.setUint32(4, 36 + bytes, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, audio.sampleRate, true);
  view.setUint32(28, audio.sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, bytes, true);

  const data = Array.from({length: channels}, (_, ch) =>
    audio.getChannelData(ch),
  );

  for (let i = 0, at = 44; i < frames; i++)
    for (let ch = 0; ch < channels; ch++, at += 2) {
      const s = Math.max(-1, Math.min(1, data[ch]![i]!));
      view.setInt16(at, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }

  return view.buffer;
}
