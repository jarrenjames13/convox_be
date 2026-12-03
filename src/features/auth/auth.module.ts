import { Module } from '@nestjs/common';
import { AuthController } from './presentation/http/auth.controller';
import { LoginRateLimiter } from './infrastructure/login-rate-limiter';
import { AuthService } from './application/auth.service';
import { AUTH_REPOSITORY } from './application/auth-repository.port';
import { PrismaAuthRepository } from './infrastructure/persistence/prisma-auth.repository';
import { FacebookOAuthController } from './presentation/http/facebook-oauth.controller';
import { FacebookOAuthService } from './application/facebook-oauth.service';
import { FACEBOOK_AUTH_REPOSITORY } from './application/facebook-auth-repository.port';
import { FACEBOOK_OAUTH_PROVIDER } from './application/facebook-oauth-provider.port';
import { MetaFacebookOAuthProvider } from './infrastructure/adapters/meta-facebook-oauth.provider';
import { PrismaFacebookAuthRepository } from './infrastructure/persistence/prisma-facebook-auth.repository';

@Module({
  controllers: [AuthController, FacebookOAuthController],
  providers: [
    AuthService,
    LoginRateLimiter,
    PrismaAuthRepository,
    { provide: AUTH_REPOSITORY, useExisting: PrismaAuthRepository },
    FacebookOAuthService,
    PrismaFacebookAuthRepository,
    {
      provide: FACEBOOK_AUTH_REPOSITORY,
      useExisting: PrismaFacebookAuthRepository,
    },
    MetaFacebookOAuthProvider,
    {
      provide: FACEBOOK_OAUTH_PROVIDER,
      useExisting: MetaFacebookOAuthProvider,
    },
  ],
})
export class AuthModule {}
