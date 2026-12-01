import { Module } from '@nestjs/common';
import { AgentInboxController } from './agent-inbox.controller';
import { AgentInboxService } from './agent-inbox.service';

@Module({
  controllers: [AgentInboxController],
  providers: [AgentInboxService],
  exports: [AgentInboxService],
})
export class AgentInboxModule {}
