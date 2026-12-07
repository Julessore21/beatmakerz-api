import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'crypto';
import { Model } from 'mongoose';
import {
  Asset,
  AssetDocument,
  AssetTypeEnum,
} from '../database/schemas/asset.schema';
import { FilesService } from '../files/files.service';
import { mp3ToWav } from './wav';

/**
 * Le WAV d'une prod, fabriqué à la première demande : le client choisit MP3 ou WAV, la prod n'a souvent
 * qu'un MP3. Le WAV fabriqué est gardé dans R2 pour les acheteurs suivants, et refait si le MP3 change.
 * Un vrai WAV envoyé par le vendeur passe toujours avant (`derivedFrom` absent).
 */
@Injectable()
export class WavService {
  private readonly logger = new Logger(WavService.name);
  /** Une seule conversion à la fois par prod : deux clics attendent la même. */
  private readonly making = new Map<string, Promise<string>>();

  constructor(
    @InjectModel(Asset.name) private readonly assetModel: Model<AssetDocument>,
    private readonly filesService: FilesService,
  ) {}

  /** La référence du WAV, fabriqué s'il le faut ; null si la prod n'a ni WAV ni MP3. */
  async storageKeyFor(beatId: string): Promise<string | null> {
    const [wav, mp3] = await Promise.all([
      this.assetModel.findOne({ beatId, type: AssetTypeEnum.wav }).lean(),
      this.assetModel.findOne({ beatId, type: AssetTypeEnum.mp3 }).lean(),
    ]);
    if (wav && (!wav.derivedFrom || !mp3 || wav.derivedFrom === mp3.storageKey))
      return wav.storageKey;
    if (!mp3) return null;
    const running = this.making.get(beatId);
    if (running) return running;
    const job = this.make(beatId, mp3.storageKey).finally(() =>
      this.making.delete(beatId),
    );
    this.making.set(beatId, job);
    return job;
  }

  private async make(beatId: string, mp3Key: string): Promise<string> {
    const started = Date.now();
    const res = await fetch(await this.filesService.signedUrl(mp3Key));
    if (!res.ok)
      throw new InternalServerErrorException('Could not read the MP3');
    const mp3 = new Uint8Array(await res.arrayBuffer());
    const { MPEGDecoder } = await import('mpg123-decoder');
    const decoder = new MPEGDecoder();
    try {
      await decoder.ready;
      const { wav, durationSec } = await mp3ToWav(mp3, decoder);
      const { storageKey } = await this.filesService.uploadFile({
        file: {
          buffer: wav,
          originalname: 'prod.wav',
          mimetype: 'audio/wav',
          size: wav.length,
        } as Express.Multer.File,
        filename: `beats/${beatId}/wav/prod.wav`,
      });
      await this.assetModel.updateOne(
        { beatId, type: AssetTypeEnum.wav },
        {
          $set: {
            storageKey,
            sizeBytes: wav.length,
            durationSec,
            derivedFrom: mp3Key,
          },
          $setOnInsert: { _id: randomUUID() },
        },
        { upsert: true },
      );
      this.logger.log(
        `WAV made for beat ${beatId}: ${wav.length} bytes in ${Date.now() - started} ms`,
      );
      return storageKey;
    } finally {
      decoder.free();
    }
  }
}
