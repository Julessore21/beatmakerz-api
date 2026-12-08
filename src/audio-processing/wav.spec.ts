import { mp3ToWav, wavHeader, writePcm16 } from './wav';

describe('MP3 vers WAV', () => {
  it('écrit un en-tête WAV 16 bits juste', () => {
    const h = wavHeader(44100, 2, 400);
    expect(h.length).toBe(44);
    expect(h.toString('ascii', 0, 4)).toBe('RIFF');
    expect(h.readUInt32LE(4)).toBe(436);
    expect(h.toString('ascii', 8, 16)).toBe('WAVEfmt ');
    expect(h.readUInt16LE(22)).toBe(2);
    expect(h.readUInt32LE(24)).toBe(44100);
    expect(h.readUInt32LE(28)).toBe(176400);
    expect(h.readUInt16LE(34)).toBe(16);
    expect(h.readUInt32LE(40)).toBe(400);
  });

  it('entrelace les voies et plafonne un son trop fort', () => {
    const out = new Int16Array(5);
    const end = writePcm16(
      out,
      1,
      [new Float32Array([0, 1.5]), new Float32Array([-1, -2])],
      2,
    );
    expect([...out]).toEqual([0, 0, -32767, 32767, -32767]);
    expect(end).toBe(5);
  });

  it('lit le MP3 par morceaux et rend un seul fichier', async () => {
    const sizes: number[] = [];
    const reset = jest.fn().mockResolvedValue(undefined);
    const { wav, durationSec } = await mp3ToWav(new Uint8Array(150_000), {
      decode: (d) => {
        sizes.push(d.length);
        return {
          channelData: [
            new Float32Array(44100).fill(1),
            new Float32Array(44100),
          ],
          samplesDecoded: 44100,
          sampleRate: 44100,
        };
      },
      reset,
    });
    expect(sizes).toEqual([65536, 65536, 18928, 65536, 65536, 18928]);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(durationSec).toBe(3);
    expect(wav.length).toBe(44 + 3 * 44100 * 4);
    expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
    expect([wav.readInt16LE(44), wav.readInt16LE(46)]).toEqual([32767, 0]);
    expect(wav.readInt16LE(wav.length - 4)).toBe(32767);
  });

  it('refuse un MP3 illisible plutôt que de livrer un fichier vide', async () => {
    await expect(
      mp3ToWav(new Uint8Array(10), {
        decode: () => ({ channelData: [], samplesDecoded: 0, sampleRate: 0 }),
        reset: () => Promise.resolve(),
      }),
    ).rejects.toThrow('MP3 illisible');
  });
});
