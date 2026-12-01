import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  Equals,
  IsBoolean,
  IsDefined,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';

export enum MobilePlatformDto {
  Android = 'android',
}

export enum MobileReleaseChannelDto {
  Preview = 'preview',
  Production = 'production',
}

export class MobileReleaseScopeDto {
  @ApiProperty({ enum: MobilePlatformDto, example: 'android' })
  @IsEnum(MobilePlatformDto)
  platform!: MobilePlatformDto;

  @ApiProperty({ enum: MobileReleaseChannelDto, example: 'production' })
  @IsEnum(MobileReleaseChannelDto)
  channel!: MobileReleaseChannelDto;
}

export class MobileUpdatePolicyQueryDto extends MobileReleaseScopeDto {}

export class CreateMobileReleaseDto extends MobileReleaseScopeDto {
  @ApiProperty({ example: '1.2.0' })
  @IsString()
  @Matches(/^\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?$/)
  @MaxLength(64)
  version!: string;

  @ApiProperty({ example: 42, minimum: 1 })
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  buildNumber!: number;

  @ApiProperty({ example: 'Bug fixes and stability improvements.' })
  @IsString()
  @MaxLength(10_000)
  releaseNotes!: string;

  @ApiPropertyOptional({ example: '24' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  minimumOsVersion?: string;

  @ApiProperty({ example: 'com.convox.messenger' })
  @IsString()
  @Matches(/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/)
  @MaxLength(255)
  packageName!: string;

  @ApiProperty({
    example: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  })
  @IsString()
  @Matches(/^[a-fA-F0-9]{64}$/)
  sha256!: string;

  @ApiProperty({ example: 14_320_128, minimum: 1, maximum: 536_870_912 })
  @IsInt()
  @Min(1)
  @Max(536_870_912)
  sizeBytes!: number;

  @ApiProperty({
    example: 'a9e9c2df4a7b5df78a69c790d9bcfc46c6d66c7b1d4b83c3b968c2f6b86fcb1a',
  })
  @IsString()
  @Matches(/^[a-fA-F0-9]{64}$/)
  signingCertificateSha256!: string;

  @ApiProperty({ example: 'https://downloads.example.com/convox-1.2.0.apk' })
  @IsUrl({ require_protocol: true, protocols: ['https'] })
  @MaxLength(2048)
  externalUrl!: string;
}

export class VerifyMobileReleaseDto {
  @ApiProperty()
  @IsString()
  @Matches(/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/)
  @MaxLength(255)
  packageName!: string;

  @ApiProperty()
  @IsString()
  @Matches(/^\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?$/)
  @MaxLength(64)
  version!: string;

  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  buildNumber!: number;

  @ApiProperty()
  @IsString()
  @Matches(/^[a-fA-F0-9]{64}$/)
  sha256!: string;

  @ApiProperty({ minimum: 1, maximum: 536_870_912 })
  @IsInt()
  @Min(1)
  @Max(536_870_912)
  sizeBytes!: number;

  @ApiProperty()
  @IsString()
  @Matches(/^[a-fA-F0-9]{64}$/)
  signingCertificateSha256!: string;

  @ApiProperty({
    description:
      'Super Admin confirms an audience-equivalent installation/download check was completed.',
  })
  @IsBoolean()
  @Equals(true)
  externalAccessVerified!: boolean;
}

export class PublishMobileReleaseDto {
  @ApiProperty({ example: 'Ready for the Android production channel.' })
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}

export class UpdateMobilePolicyDto extends MobileReleaseScopeDto {
  @ApiProperty({
    nullable: true,
    example: 42,
    description: 'Set null to disable a forced update.',
  })
  @ValidateIf((_object, value) => value !== null)
  @IsDefined()
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  minimumSupportedBuild!: number | null;

  @ApiProperty({
    example: 'The previous build contains a critical authentication defect.',
  })
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}

export class MobileReleaseResponseDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: MobilePlatformDto }) platform!: MobilePlatformDto;
  @ApiProperty({ enum: MobileReleaseChannelDto })
  channel!: MobileReleaseChannelDto;
  @ApiProperty() version!: string;
  @ApiProperty() buildNumber!: number;
  @ApiProperty() releaseNotes!: string;
  @ApiPropertyOptional({ nullable: true }) minimumOsVersion!: string | null;
  @ApiProperty() packageName!: string;
  @ApiProperty() sha256!: string;
  @ApiProperty() sizeBytes!: number;
  @ApiProperty() signingCertificateSha256!: string;
  @ApiProperty({ enum: ['DRAFT', 'PUBLISHED', 'RETIRED'] }) status!: string;
  @ApiProperty({ enum: ['UNVERIFIED', 'VERIFIED_MANUAL'] })
  verificationState!: string;
  @ApiProperty() externalAccessVerified!: boolean;
  @ApiPropertyOptional({ nullable: true }) verifiedAt!: string | null;
  @ApiPropertyOptional({ nullable: true }) publishedAt!: string | null;
  @ApiPropertyOptional({ nullable: true }) downloadPath!: string | null;
  @ApiPropertyOptional({ nullable: true }) verificationMessage!: string | null;
}

export class MobileReleaseManagementResponseDto extends MobileReleaseResponseDto {
  @ApiProperty({
    format: 'uri',
    description: 'Super Admin-only external APK destination.',
  })
  externalUrl!: string;
}

export class MobileUpdatePolicyResponseDto {
  @ApiProperty({ enum: MobilePlatformDto }) platform!: MobilePlatformDto;
  @ApiProperty({ enum: MobileReleaseChannelDto })
  channel!: MobileReleaseChannelDto;
  @ApiProperty({ type: MobileReleaseResponseDto, nullable: true })
  latestRelease!: MobileReleaseResponseDto | null;
  @ApiProperty() requiredUpdate!: boolean;
  @ApiProperty({ nullable: true }) minimumSupportedBuild!: number | null;
  @ApiProperty({ type: MobileReleaseResponseDto, nullable: true })
  minimumRelease!: MobileReleaseResponseDto | null;
}
