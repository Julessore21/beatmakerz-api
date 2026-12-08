import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, SortOrder } from 'mongoose';
import { ListBeatsDto, BeatsSort } from './dto/list-beats.dto';
import { CreateBeatDto } from './dto/create-beat.dto';
import { UpdateBeatDto } from './dto/update-beat.dto';
import {
  Beat,
  BeatDocument,
  BeatStatusEnum,
  BeatVisibilityEnum,
} from '../database/schemas/beat.schema';
import { Artist, ArtistDocument } from '../database/schemas/artist.schema';
import {
  Asset,
  AssetDocument,
  AssetTypeEnum,
} from '../database/schemas/asset.schema';
import {
  PriceOverride,
  PriceOverrideDocument,
} from '../database/schemas/price-override.schema';
import {
  LicenseCodeEnum,
  LicenseType,
  LicenseTypeDocument,
} from '../database/schemas/license-type.schema';
import { resolveLicensePrice } from '../common/utils/pricing.util';
import {
  canSell,
  deliverable,
  SELLABLE_FORMATS,
} from '../licenses/license-rules';
import { FilesService } from '../files/files.service';
import { AudioProcessingService } from '../audio-processing/audio-processing.service';

@Injectable()
export class BeatsService {
  private readonly logger = new Logger(BeatsService.name);

  constructor(
    @InjectModel(Beat.name) private readonly beatModel: Model<BeatDocument>,
    @InjectModel(Artist.name)
    private readonly artistModel: Model<ArtistDocument>,
    @InjectModel(Asset.name) private readonly assetModel: Model<AssetDocument>,
    @InjectModel(PriceOverride.name)
    private readonly priceOverrideModel: Model<PriceOverrideDocument>,
    @InjectModel(LicenseType.name)
    private readonly licenseTypeModel: Model<LicenseTypeDocument>,
    private readonly filesService: FilesService,
    private readonly audioProcessingService: AudioProcessingService,
  ) {}

  /**
   * Prix affiché d'un beat = prix de la licence Basic (ou son override pour ce beat).
   * Même calcul que le panier, pour que le prix affiché soit celui facturé.
   */
  private async basicPriceResolver() {
    const basic = await this.licenseTypeModel
      .findOne({ code: LicenseCodeEnum.Basic })
      .lean();
    return (beatId: string, overrides: PriceOverride[]) =>
      basic
        ? resolveLicensePrice(
            { id: String(basic._id), priceCents: basic.priceCents },
            overrides.map((o) => ({
              beatId: o.beatId,
              licenseTypeId: o.licenseTypeId,
              priceCents: o.priceCents,
            })),
            beatId,
          )
        : null;
  }

  /**
   * Ce qui se vend pour chaque prod : ses formats (MP3, WAV, pistes) et le prix de chaque licence
   * vendable (une licence dont le fichier requis manque n'est pas proposée). Même calcul que le panier.
   */
  private async salesResolver(beatIds: string[]) {
    const [licenses, files] = await Promise.all([
      this.licenseTypeModel.find().sort({ priceCents: 1 }).lean(),
      this.assetModel
        .find({ beatId: { $in: beatIds }, type: { $in: SELLABLE_FORMATS } })
        .select({ beatId: 1, type: 1 })
        .lean(),
    ]);
    const formats = new Map<string, AssetTypeEnum[]>();
    for (const f of files) {
      const key = String(f.beatId);
      formats.set(key, [...(formats.get(key) ?? []), f.type]);
    }
    return (beatId: string, overrides: PriceOverride[]) => {
      const own = SELLABLE_FORMATS.filter((t) =>
        (formats.get(beatId) ?? []).includes(t),
      );
      return {
        formats: deliverable(own),
        prices: licenses
          .filter((l) => canSell(l.code, own))
          .map((l) => ({
            licenseTypeId: String(l._id),
            code: l.code,
            currency: l.currency,
            priceCents: resolveLicensePrice(
              { id: String(l._id), priceCents: l.priceCents },
              overrides.map((o) => ({
                beatId: o.beatId,
                licenseTypeId: o.licenseTypeId,
                priceCents: o.priceCents,
              })),
              beatId,
            ),
          })),
      };
    };
  }

  async listBeats(query: ListBeatsDto) {
    const take = query.limit ?? 20;
    const filters: Record<string, unknown> = {
      status: BeatStatusEnum.published,
      visibility: BeatVisibilityEnum.public,
    };

    let artistIdsForSearch: string[] = [];
    if (query.query) {
      // Échappe la saisie : sinon elle est interprétée comme une regex (ReDoS, erreurs).
      const search = query.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const artists = await this.artistModel
        .find({ name: { $regex: search, $options: 'i' } })
        .select({ _id: 1 })
        .lean();
      artistIdsForSearch = artists.map((a) => a._id);
      filters.$or = [
        { title: { $regex: search, $options: 'i' } },
        artistIdsForSearch.length
          ? { artistId: { $in: artistIdsForSearch } }
          : undefined,
      ];
      filters.$or = (filters.$or as unknown[]).filter(Boolean);
    }

    if (query.genre) {
      filters.genres = { $in: [query.genre] };
    }

    if (query.bpmMin !== undefined || query.bpmMax !== undefined) {
      filters.bpm = {};
      if (query.bpmMin !== undefined) {
        (filters.bpm as Record<string, number>).$gte = query.bpmMin;
      }
      if (query.bpmMax !== undefined) {
        (filters.bpm as Record<string, number>).$lte = query.bpmMax;
      }
    }

    // Page suivante : le curseur est la première prod de la page (renvoyée par la page d'avant).
    // Ordre stable (date puis identifiant) : aucune prod sautée ni répétée d'une page à l'autre.
    if (query.cursor) {
      const from = await this.beatModel
        .findById(query.cursor)
        .select({ createdAt: 1 })
        .lean();
      const at = (from as { createdAt?: Date } | null)?.createdAt;
      if (at) {
        const page = {
          $or: [
            { createdAt: { $lt: at } },
            { createdAt: at, _id: { $lte: query.cursor } },
          ],
        };
        if (filters.$or) {
          filters.$and = [{ $or: filters.$or }, page];
          delete filters.$or;
        } else {
          Object.assign(filters, page);
        }
      }
    }

    const sort: Record<string, SortOrder> =
      query.sort === BeatsSort.Popular
        ? { createdAt: -1, _id: -1 } // placeholder; popularity can be derived separately
        : { createdAt: -1, _id: -1 };

    const beats = await this.beatModel
      .find(filters)
      .sort(sort)
      .limit(take + 1)
      .lean();

    const beatIds = beats.map((b) => b._id);
    const [artists, previews, overrides] = await Promise.all([
      this.artistModel
        .find({ _id: { $in: beats.map((b) => b.artistId) } })
        .select({ name: 1, verified: 1 })
        .lean(),
      this.assetModel
        .find({ beatId: { $in: beatIds }, type: AssetTypeEnum.preview })
        .select({ beatId: 1, type: 1, storageKey: 1, durationSec: 1 })
        .lean(),
      this.priceOverrideModel.find({ beatId: { $in: beatIds } }).lean(),
    ]);

    const artistMap = new Map(artists.map((a) => [a._id.toString(), a]));
    const previewMap = new Map<string, AssetDocument[]>();
    previews.forEach((p) => {
      const key = p.beatId.toString();
      const arr = previewMap.get(key) ?? [];
      arr.push(p as unknown as AssetDocument);
      previewMap.set(key, arr);
    });

    let nextCursor: string | null = null;
    const trimmed = beats.slice(0, take);
    if (beats.length > take) {
      nextCursor = beats[take]?._id ?? null;
    }

    const priceOf = await this.basicPriceResolver();
    const salesOf = await this.salesResolver(trimmed.map((b) => b._id));
    const items = trimmed.map((b) => {
      const beatOverrides = overrides.filter((o) => o.beatId === b._id);
      return {
        ...b,
        ...salesOf(b._id, beatOverrides),
        artist: artistMap.get(b.artistId.toString()) ?? null,
        assets: previewMap.get(b._id.toString()) ?? [],
        priceOverrides: beatOverrides,
        priceCents: priceOf(b._id, beatOverrides),
      };
    });

    return { items, cursor: nextCursor };
  }

  async getBeatById(id: string) {
    const beat = await this.beatModel.findById(id).lean();
    if (!beat || beat.status !== BeatStatusEnum.published) {
      throw new NotFoundException('Beat not found');
    }

    const [artist, assets, priceOverrides] = await Promise.all([
      this.artistModel
        .findById(beat.artistId)
        .select({ name: 1, verified: 1 })
        .lean(),
      // Endpoint public : seule la preview est exposée, jamais le fichier complet.
      this.assetModel.find({ beatId: id, type: AssetTypeEnum.preview }).lean(),
      this.priceOverrideModel.find({ beatId: id }).lean(),
    ]);

    const priceOf = await this.basicPriceResolver();
    const salesOf = await this.salesResolver([beat._id]);
    return {
      ...beat,
      ...salesOf(beat._id, priceOverrides),
      artist,
      assets,
      priceOverrides,
      priceCents: priceOf(beat._id, priceOverrides),
    };
  }

  /**
   * Liste tous les beats pour l'admin (tous statuts, toutes visibilités)
   */
  async listAllBeats() {
    const beats = await this.beatModel
      .find({})
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();

    const beatIds = beats.map((b) => b._id);
    const [artists, assets] = await Promise.all([
      this.artistModel
        .find({ _id: { $in: beats.map((b) => b.artistId) } })
        .select({ name: 1, verified: 1 })
        .lean(),
      this.assetModel
        .find({ beatId: { $in: beatIds } })
        .select({ beatId: 1, type: 1, storageKey: 1, durationSec: 1 })
        .lean(),
    ]);

    const artistMap = new Map(artists.map((a) => [a._id.toString(), a]));
    const assetsMap = new Map<string, typeof assets>();
    assets.forEach((a) => {
      const key = a.beatId.toString();
      const arr = assetsMap.get(key) ?? [];
      arr.push(a);
      assetsMap.set(key, arr);
    });

    return beats.map((b) => ({
      ...b,
      artist: artistMap.get(b.artistId.toString()) ?? null,
      assets: assetsMap.get(b._id.toString()) ?? [],
    }));
  }

  /**
   * Créer un nouveau beat (admin)
   */
  async createBeat(dto: CreateBeatDto) {
    // Vérifier que l'artist existe
    const artist = await this.artistModel.findById(dto.artistId).lean();
    if (!artist) {
      throw new BadRequestException('Artist not found');
    }

    const beat = await this.beatModel.create({
      artistId: dto.artistId,
      title: dto.title,
      bpm: dto.bpm,
      key: dto.key,
      genres: dto.genres ?? [],
      moods: dto.moods ?? [],
      status: dto.status ?? BeatStatusEnum.draft,
      visibility: dto.visibility ?? BeatVisibilityEnum.public,
    });

    return beat.toObject();
  }

  /**
   * Mettre à jour un beat existant (admin)
   */
  async updateBeat(id: string, dto: UpdateBeatDto) {
    const beat = await this.beatModel.findByIdAndUpdate(
      id,
      { $set: dto },
      { new: true, runValidators: true },
    );

    if (!beat) {
      throw new NotFoundException('Beat not found');
    }

    return beat.toObject();
  }

  /**
   * Upload cover image pour un beat dans R2
   */
  async uploadCover(id: string, file: Express.Multer.File) {
    const beat = await this.beatModel.findById(id);
    if (!beat) {
      throw new NotFoundException('Beat not found');
    }

    // Envoi dans R2 — viewLink = adresse publique de la pochette (/files/public/…)
    const { viewLink } = await this.filesService.uploadFile({
      file,
      filename: `beats/${id}/cover.${file.originalname.split('.').pop()}`,
    });

    // Mettre à jour le beat avec l'URL de la cover
    beat.coverUrl = viewLink;
    await beat.save();

    return { coverUrl: viewLink };
  }

  /**
   * Upload un asset (preview, mp3, wav, stems) pour un beat dans R2
   */
  async uploadAsset(
    id: string,
    type: AssetTypeEnum,
    file: Express.Multer.File,
    durationSec?: number,
  ) {
    const beat = await this.beatModel.findById(id);
    if (!beat) {
      throw new NotFoundException('Beat not found');
    }

    // Envoi dans R2 — downloadLink = référence privée r2:<clé>
    // Le streaming audio est géré par le proxy /beats/:id/stream/preview
    const links = await this.filesService.uploadFile({
      file,
      filename: `beats/${id}/${type}/${file.originalname}`,
    });
    const storageKey = links.downloadLink;

    // Créer ou mettre à jour l'asset dans la base de données
    const existingAsset = await this.assetModel.findOne({ beatId: id, type });
    if (existingAsset) {
      existingAsset.storageKey = storageKey;
      existingAsset.sizeBytes = file.size;
      // Un fichier envoyé par le vendeur remplace celui qu'on avait fabriqué.
      existingAsset.derivedFrom = undefined;
      if (durationSec !== undefined) {
        existingAsset.durationSec = durationSec;
      }
      await existingAsset.save();
      return existingAsset.toObject();
    }

    const asset = await this.assetModel.create({
      beatId: id,
      type,
      storageKey,
      sizeBytes: file.size,
      durationSec,
    });

    return asset.toObject();
  }

  /**
   * Upload audio with automatic preview generation
   * Uses pure JS mp3-cutter (no ffmpeg needed)
   */
  async uploadAudioWithPreview(
    id: string,
    file: Express.Multer.File,
    generatePreview: boolean = true,
    previewDurationSec: number = 45,
  ) {
    const beat = await this.beatModel.findById(id);
    if (!beat) {
      throw new NotFoundException('Beat not found');
    }

    this.logger.log(`Starting audio upload for beat ${id}`);

    // 1. Get audio info (duration)
    const audioInfo = await this.audioProcessingService.getAudioInfo(
      file.buffer,
      file.originalname,
    );
    this.logger.log(
      `Audio info: duration=${audioInfo.durationSec}s, format=${audioInfo.format}`,
    );

    // 2. Upload full track to R2 (privé) — servi aux acheteurs par une adresse signée
    const mp3Links = await this.filesService.uploadFile({
      file,
      filename: `beats/${id}/mp3/${file.originalname}`,
    });
    this.logger.log(`Full track uploaded: ${mp3Links.downloadLink}`);

    // 3. Create or update mp3 asset
    const existingMp3Asset = await this.assetModel.findOne({
      beatId: id,
      type: AssetTypeEnum.mp3,
    });

    let mp3Asset;
    if (existingMp3Asset) {
      existingMp3Asset.storageKey = mp3Links.downloadLink;
      existingMp3Asset.sizeBytes = file.size;
      existingMp3Asset.durationSec = audioInfo.durationSec;
      await existingMp3Asset.save();
      mp3Asset = existingMp3Asset.toObject();
    } else {
      mp3Asset = await this.assetModel.create({
        beatId: id,
        type: AssetTypeEnum.mp3,
        storageKey: mp3Links.downloadLink,
        sizeBytes: file.size,
        durationSec: audioInfo.durationSec,
      });
      mp3Asset = mp3Asset.toObject();
    }

    // 4. Generate and upload preview if requested
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let previewAsset: any = null;
    if (generatePreview) {
      // Si le track est plus court que la durée cible, plafonner à 50% pour ne pas livrer le son entier
      const actualPreviewDuration =
        audioInfo.durationSec <= previewDurationSec
          ? Math.floor(audioInfo.durationSec * 0.5)
          : previewDurationSec;

      // Generate preview using pure JS (no ffmpeg)
      const previewResult = await this.audioProcessingService.generatePreview(
        file.buffer,
        actualPreviewDuration,
        file.originalname,
      );
      this.logger.log(
        `Preview generated: ${previewResult.buffer.length} bytes`,
      );

      // Create fake Multer file for upload
      const previewFile = {
        buffer: previewResult.buffer,
        originalname: `preview_${file.originalname}`,
        mimetype: 'audio/mpeg',
        size: previewResult.buffer.length,
      } as Express.Multer.File;

      // Upload preview to R2 — extension .mp3 forcée
      // On stocke le downloadLink (URL directe vers le fichier binaire)
      // Le streaming est proxifié par /beats/:id/stream/preview
      const previewBasename = file.originalname.replace(/\.[^/.]+$/, '');
      const previewLinks = await this.filesService.uploadFile({
        file: previewFile,
        filename: `beats/${id}/preview/${previewBasename}_preview.mp3`,
      });
      this.logger.log(`Preview uploaded: ${previewLinks.downloadLink}`);

      // Create or update preview asset
      const existingPreviewAsset = await this.assetModel.findOne({
        beatId: id,
        type: AssetTypeEnum.preview,
      });

      if (existingPreviewAsset) {
        existingPreviewAsset.storageKey = previewLinks.downloadLink;
        existingPreviewAsset.sizeBytes = previewResult.buffer.length;
        existingPreviewAsset.durationSec = actualPreviewDuration;
        await existingPreviewAsset.save();
        previewAsset = existingPreviewAsset.toObject();
      } else {
        const newPreviewAsset = await this.assetModel.create({
          beatId: id,
          type: AssetTypeEnum.preview,
          storageKey: previewLinks.downloadLink,
          sizeBytes: previewResult.buffer.length,
          durationSec: actualPreviewDuration,
        });
        previewAsset = newPreviewAsset.toObject();
      }
    }

    this.logger.log(`Audio upload completed for beat ${id}`);

    return {
      success: true,
      assets: {
        preview: previewAsset,
        mp3: mp3Asset,
      },
      message: 'Audio uploaded and preview generated successfully',
    };
  }

  /**
   * Récupère l'URL de téléchargement direct du preview pour le proxy de streaming
   */
  async getPreviewStorageKey(id: string): Promise<string> {
    const asset = await this.assetModel
      .findOne({ beatId: id, type: AssetTypeEnum.preview })
      .lean();
    if (!asset) {
      throw new NotFoundException('Preview not found for this beat');
    }
    return asset.storageKey;
  }

  /**
   * Supprimer un beat (admin)
   */
  async deleteBeat(id: string) {
    const beat = await this.beatModel.findById(id);
    if (!beat) {
      throw new NotFoundException('Beat not found');
    }

    // Supprimer les assets associés
    await this.assetModel.deleteMany({ beatId: id });

    // Supprimer le beat
    await beat.deleteOne();

    return { message: 'Beat deleted successfully' };
  }
}
