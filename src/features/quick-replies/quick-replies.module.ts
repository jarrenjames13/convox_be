import { Module } from '@nestjs/common';
import { QuickRepliesService } from './application/quick-replies.service';
import { QuickRepliesController } from './presentation/http/quick-replies.controller';

@Module({
  controllers: [QuickRepliesController],
  providers: [QuickRepliesService],
  exports: [QuickRepliesService],
})
export class QuickRepliesModule {}
