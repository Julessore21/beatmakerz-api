import { Model } from 'mongoose';
import { AssetDocument } from '../database/schemas/asset.schema';
import { FilesService } from '../files/files.service';
import { WavService } from './wav.service';

type Row = { type: string; storageKey: string; derivedFrom?: string } | null;

function serviceWith(wav: Row, mp3: Row) {
  const model = {
    findOne: ({ type }: { type: string }) => ({
      lean: () => Promise.resolve(type === 'wav' ? wav : mp3),
    }),
  } as unknown as Model<AssetDocument>;
  const s = new WavService(model, {} as FilesService);
  const make = jest
    .spyOn(s as unknown as { make: () => Promise<string> }, 'make')
    .mockImplementation(
      () => new Promise((r) => setTimeout(() => r('r2:nouveau.wav'), 5)),
    );
  return { s, make };
}
const mp3 = { type: 'mp3', storageKey: 'r2:son.mp3' };

describe('WavService', () => {
  it('rend le vrai WAV du vendeur sans rien convertir', async () => {
    const { s, make } = serviceWith(
      { type: 'wav', storageKey: 'r2:original.wav' },
      mp3,
    );
    expect(await s.storageKeyFor('b')).toBe('r2:original.wav');
    expect(make).not.toHaveBeenCalled();
  });

  it('reprend le WAV déjà fabriqué, et le refait si le MP3 a changé', async () => {
    const made = { type: 'wav', storageKey: 'r2:fait.wav' };
    const same = serviceWith({ ...made, derivedFrom: 'r2:son.mp3' }, mp3);
    expect(await same.s.storageKeyFor('b')).toBe('r2:fait.wav');
    const old = serviceWith({ ...made, derivedFrom: 'r2:ancien.mp3' }, mp3);
    expect(await old.s.storageKeyFor('b')).toBe('r2:nouveau.wav');
  });

  it('ne convertit qu’une fois pour deux clics', async () => {
    const { s, make } = serviceWith(null, mp3);
    expect(
      await Promise.all([s.storageKeyFor('b'), s.storageKeyFor('b')]),
    ).toEqual(['r2:nouveau.wav', 'r2:nouveau.wav']);
    expect(make).toHaveBeenCalledTimes(1);
  });

  it('sans aucun fichier, ne promet rien', async () => {
    expect(await serviceWith(null, null).s.storageKeyFor('b')).toBeNull();
  });
});
