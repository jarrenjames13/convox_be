import { Module } from '@nestjs/common';
import { MobileReleasesController } from './mobile-releases.controller';
import { MobileReleasesService } from './mobile-releases.service';

@Module({
  controllers: [MobileReleasesController],
  providers: [MobileReleasesService],
})
export class MobileReleasesModule {}
