import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { PrismaModule } from '../../core/database/prisma.module';
import { PASSWORD_RECOVERY_EMAILER } from './application/password-recovery-emailer.port';
import { PasswordRecoveryService } from './application/password-recovery.service';
import { ResendPasswordRecoveryEmailer } from './infrastructure/adapters/resend-password-recovery-emailer';
import { PasswordRecoveryController } from './presentation/http/password-recovery.controller';

@Module({
  imports: [PrismaModule, AuditModule],
  controllers: [PasswordRecoveryController],
  providers: [
    PasswordRecoveryService,
    ResendPasswordRecoveryEmailer,
    {
      provide: PASSWORD_RECOVERY_EMAILER,
      useExisting: ResendPasswordRecoveryEmailer,
    },
  ],
  exports: [PasswordRecoveryService],
})
export class PasswordRecoveryModule {}
