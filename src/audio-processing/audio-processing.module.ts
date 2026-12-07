import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Asset, AssetSchema } from '../database/schemas/asset.schema';
import { FilesModule } from '../files/files.module';
import { AudioProcessingService } from './audio-processing.service';
import { WavService } from './wav.service';

@Module({
  imports: [
    FilesModule,
    MongooseModule.forFeature([{ name: Asset.name, schema: AssetSchema }]),
  ],
  providers: [AudioProcessingService, WavService],
  exports: [AudioProcessingService, WavService],
})
export class AudioProcessingModule {}
