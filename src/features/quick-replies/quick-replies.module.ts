import { Module } from '@nestjs/common';
import { QuickRepliesService } from './application/quick-replies.service';
import {
  QuickRepliesController,
  WorkspaceQuickRepliesController,
} from './presentation/http/quick-replies.controller';

@Module({
  controllers: [QuickRepliesController, WorkspaceQuickRepliesController],
  providers: [QuickRepliesService],
  exports: [QuickRepliesService],
})
export class QuickRepliesModule {}
