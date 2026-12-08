/**
 * Un MP3 devient un WAV (16 bits, même fréquence, mêmes voies). Le son ne gagne rien : c'est un autre
 * format, celui que demandent les logiciels de studio.
 */
interface Decoded {
  channelData: Float32Array[];
  samplesDecoded: number;
  sampleRate: number;
}

export interface Mp3Decoder {
  decode(data: Uint8Array): Decoded;
  /** Repart du début, pour une seconde lecture. */
  reset(): Promise<void>;
}

/** Le MP3 est lu par petits morceaux : l'API continue de répondre pendant la conversion. */
const CHUNK = 64 * 1024;

export function wavHeader(
  sampleRate: number,
  channels: number,
  dataBytes: number,
): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * channels * 2, 28);
  h.writeUInt16LE(channels * 2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

/** Les voies décodées, entrelacées en 16 bits à partir de `at` (un son trop fort est plafonné, jamais replié). */
export function writePcm16(
  out: Int16Array,
  at: number,
  channelData: Float32Array[],
  samples: number,
): number {
  for (let i = 0; i < samples; i++) {
    for (const channel of channelData) {
      const v = Math.max(-1, Math.min(1, channel[i]));
      out[at++] = Math.round(v * 32767);
    }
  }
  return at;
}

async function decodeAll(
  mp3: Uint8Array,
  decoder: Mp3Decoder,
  use: (d: Decoded) => void,
): Promise<void> {
  for (let at = 0; at < mp3.length; at += CHUNK) {
    const d = decoder.decode(mp3.subarray(at, at + CHUNK));
    if (d.samplesDecoded > 0) use(d);
    await new Promise((next) => setImmediate(next));
  }
}

/** Deux lectures : la première compte, la seconde écrit. Le WAV n'est ainsi qu'une fois en mémoire (l'hébergeur en donne 512 Mo). */
export async function mp3ToWav(
  mp3: Uint8Array,
  decoder: Mp3Decoder,
): Promise<{ wav: Buffer; durationSec: number }> {
  let rate = 0;
  let channels = 0;
  let samples = 0;
  await decodeAll(mp3, decoder, (d) => {
    rate ||= d.sampleRate;
    channels ||= d.channelData.length;
    samples += d.samplesDecoded;
  });
  if (!samples || !rate) throw new Error('MP3 illisible');
  await decoder.reset();
  const bytes = samples * channels * 2;
  const wav = Buffer.from(new ArrayBuffer(44 + bytes));
  wavHeader(rate, channels, bytes).copy(wav);
  const pcm = new Int16Array(wav.buffer, 44);
  let at = 0;
  await decodeAll(mp3, decoder, (d) => {
    at = writePcm16(pcm, at, d.channelData, d.samplesDecoded);
  });
  return { wav, durationSec: Math.round(samples / rate) };
}
