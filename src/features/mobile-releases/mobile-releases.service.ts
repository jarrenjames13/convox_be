import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MobilePlatform,
  MobileReleaseChannel,
  MobileReleaseStatus,
  MobileReleaseVerificationState,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../core/database/prisma.service';
import type { AuthenticatedUser } from '../../core/security/current-user.decorator';
import { AuditLogService } from '../audit/audit-log.service';
import {
  MobilePlatformDto,
  MobileReleaseChannelDto,
} from './mobile-releases.dto';
import type {
  CreateMobileReleaseDto,
  MobileReleaseManagementResponseDto,
  MobileReleaseResponseDto,
  MobileUpdatePolicyQueryDto,
  UpdateMobilePolicyDto,
  VerifyMobileReleaseDto,
} from './mobile-releases.dto';

export interface MobileReleaseRequestMetadata {
  ipAddress?: string;
  userAgent?: string;
}

@Injectable()
export class MobileReleasesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
  ) {}

  async listPublished(
    query: MobileUpdatePolicyQueryDto,
  ): Promise<MobileReleaseResponseDto[]> {
    const releases = await this.prisma.mobileRelease.findMany({
      where: {
        platform: toPlatform(query.platform),
        channel: toChannel(query.channel),
        status: MobileReleaseStatus.PUBLISHED,
        verificationState: MobileReleaseVerificationState.VERIFIED_MANUAL,
        externalAccessVerified: true,
      },
      orderBy: [{ publishedAt: 'desc' }, { buildNumber: 'desc' }],
      take: 100,
    });
    return releases.map(toReleaseDto);
  }

  async listManage(
    query: MobileUpdatePolicyQueryDto,
  ): Promise<MobileReleaseManagementResponseDto[]> {
    const releases = await this.prisma.mobileRelease.findMany({
      where: {
        platform: toPlatform(query.platform),
        channel: toChannel(query.channel),
      },
      orderBy: [{ createdAt: 'desc' }, { buildNumber: 'desc' }],
      take: 100,
    });
    return releases.map(toReleaseManagementDto);
  }

  async createDraft(
    input: CreateMobileReleaseDto,
    actor: AuthenticatedUser,
    request: MobileReleaseRequestMetadata,
  ): Promise<MobileReleaseResponseDto> {
    const externalUrl = validateExternalUrl(input.externalUrl);
    const platform = toPlatform(input.platform);
    const channel = toChannel(input.channel);

    try {
      const release = await this.prisma.$transaction(async (tx) => {
        const created = await tx.mobileRelease.create({
          data: {
            platform,
            channel,
            version: input.version.trim(),
            buildNumber: input.buildNumber,
            releaseNotes: input.releaseNotes.trim(),
            minimumOsVersion: input.minimumOsVersion?.trim() || null,
            packageName: input.packageName.trim(),
            sha256: normalizeHex(input.sha256),
            sizeBytes: BigInt(input.sizeBytes),
            signingCertificateSha256: normalizeHex(
              input.signingCertificateSha256,
            ),
            externalUrl,
            createdByUserId: actor.id,
          },
        });
        await this.audit.record(
          {
            actorUserId: actor.id,
            action: 'mobile_release.draft_created',
            resourceType: 'mobile_release',
            resourceId: created.id,
            metadata: {
              platform: input.platform,
              channel: input.channel,
              version: created.version,
              buildNumber: created.buildNumber,
              verificationState: created.verificationState,
            },
            ...request,
          },
          tx,
        );
        return created;
      });
      return toReleaseDto(release);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'A release with this build number already exists for the channel.',
        );
      }
      throw error;
    }
  }

  async verifyDraft(
    releaseId: string,
    input: VerifyMobileReleaseDto,
    actor: AuthenticatedUser,
    request: MobileReleaseRequestMetadata,
  ): Promise<MobileReleaseResponseDto> {
    const release = await this.prisma.mobileRelease.findUnique({
      where: { id: releaseId },
    });
    if (!release) throw new NotFoundException('Mobile release not found.');
    if (release.status !== MobileReleaseStatus.DRAFT)
      throw new ConflictException('Only a draft release can be verified.');
    if (
      release.verificationState ===
      MobileReleaseVerificationState.VERIFIED_MANUAL
    ) {
      return toReleaseDto(release);
    }

    const mismatches = compareObservedArtifact(release, input);
    if (!input.externalAccessVerified)
      mismatches.push('externalAccessVerified');
    if (mismatches.length > 0) {
      await this.audit.record({
        actorUserId: actor.id,
        action: 'mobile_release.verification_rejected',
        resourceType: 'mobile_release',
        resourceId: release.id,
        metadata: {
          platform: fromPlatform(release.platform),
          channel: fromChannel(release.channel),
          mismatchFields: [...new Set(mismatches)],
        },
        ...request,
      });
      throw new BadRequestException(
        'The observed APK details or external access check do not match the draft.',
      );
    }

    const verified = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.mobileRelease.update({
        where: { id: release.id },
        data: {
          verificationState: MobileReleaseVerificationState.VERIFIED_MANUAL,
          externalAccessVerified: true,
          verifiedAt: new Date(),
          verifiedByUserId: actor.id,
        },
      });
      await this.audit.record(
        {
          actorUserId: actor.id,
          action: 'mobile_release.verified_manually',
          resourceType: 'mobile_release',
          resourceId: release.id,
          metadata: {
            platform: fromPlatform(release.platform),
            channel: fromChannel(release.channel),
            version: release.version,
            buildNumber: release.buildNumber,
            sha256: release.sha256,
            sizeBytes: Number(release.sizeBytes),
            signingCertificateSha256: release.signingCertificateSha256,
            externalAccessVerified: true,
            verificationMethod: 'SUPER_ADMIN_ATTESTATION',
          },
          ...request,
        },
        tx,
      );
      return updated;
    });
    return toReleaseDto(verified);
  }

  async publishDraft(
    releaseId: string,
    reason: string,
    actor: AuthenticatedUser,
    request: MobileReleaseRequestMetadata,
  ): Promise<MobileReleaseResponseDto> {
    const release = await this.prisma.mobileRelease.findUnique({
      where: { id: releaseId },
    });
    if (!release) throw new NotFoundException('Mobile release not found.');
    if (release.status !== MobileReleaseStatus.DRAFT)
      throw new ConflictException('Only a draft release can be published.');
    if (
      release.verificationState !==
        MobileReleaseVerificationState.VERIFIED_MANUAL ||
      !release.externalAccessVerified
    ) {
      throw new BadRequestException(
        'Complete the manual artifact and audience-access verification before publishing.',
      );
    }
    validateExternalUrl(release.externalUrl);

    const published = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.mobileRelease.update({
        where: { id: release.id },
        data: {
          status: MobileReleaseStatus.PUBLISHED,
          publishedAt: new Date(),
          publishedByUserId: actor.id,
        },
      });
      await this.audit.record(
        {
          actorUserId: actor.id,
          action: 'mobile_release.published',
          resourceType: 'mobile_release',
          resourceId: release.id,
          metadata: {
            platform: fromPlatform(release.platform),
            channel: fromChannel(release.channel),
            version: release.version,
            buildNumber: release.buildNumber,
            reason: reason.trim(),
          },
          ...request,
        },
        tx,
      );
      return updated;
    });
    return toReleaseDto(published);
  }

  async getUpdatePolicy(query: MobileUpdatePolicyQueryDto): Promise<{
    platform: MobileReleaseResponseDto['platform'];
    channel: MobileReleaseResponseDto['channel'];
    latestRelease: MobileReleaseResponseDto | null;
    requiredUpdate: boolean;
    minimumSupportedBuild: number | null;
    minimumRelease: MobileReleaseResponseDto | null;
  }> {
    const platform = toPlatform(query.platform);
    const channel = toChannel(query.channel);
    const [latestRelease, policy] = await Promise.all([
      this.prisma.mobileRelease.findFirst({
        where: {
          platform,
          channel,
          status: MobileReleaseStatus.PUBLISHED,
          verificationState: MobileReleaseVerificationState.VERIFIED_MANUAL,
          externalAccessVerified: true,
        },
        orderBy: { buildNumber: 'desc' },
      }),
      this.prisma.mobileUpdatePolicy.findUnique({
        where: { platform_channel: { platform, channel } },
        include: { minimumRelease: true },
      }),
    ]);

    const eligibleMinimum =
      policy?.minimumRelease &&
      policy.minimumRelease.platform === platform &&
      policy.minimumRelease.channel === channel &&
      policy.minimumRelease.buildNumber === policy.minimumSupportedBuild &&
      policy.minimumRelease.status === MobileReleaseStatus.PUBLISHED &&
      policy.minimumRelease.verificationState ===
        MobileReleaseVerificationState.VERIFIED_MANUAL &&
      policy.minimumRelease.externalAccessVerified
        ? policy.minimumRelease
        : null;

    return {
      platform: query.platform,
      channel: query.channel,
      latestRelease: latestRelease ? toReleaseDto(latestRelease) : null,
      requiredUpdate: Boolean(
        eligibleMinimum && policy?.minimumSupportedBuild != null,
      ),
      minimumSupportedBuild:
        eligibleMinimum && policy?.minimumSupportedBuild != null
          ? policy.minimumSupportedBuild
          : null,
      minimumRelease: eligibleMinimum ? toReleaseDto(eligibleMinimum) : null,
    };
  }

  async updatePolicy(
    input: UpdateMobilePolicyDto,
    actor: AuthenticatedUser,
    request: MobileReleaseRequestMetadata,
  ): Promise<{
    platform: string;
    channel: string;
    minimumSupportedBuild: number | null;
    reason: string;
  }> {
    if (!Object.prototype.hasOwnProperty.call(input, 'minimumSupportedBuild')) {
      throw new BadRequestException(
        'The minimumSupportedBuild field is required; send null to disable a forced update.',
      );
    }
    const platform = toPlatform(input.platform);
    const channel = toChannel(input.channel);
    const reason = input.reason.trim();
    let minimumReleaseId: string | null = null;

    const minimumSupportedBuild = input.minimumSupportedBuild ?? null;
    if (minimumSupportedBuild !== null) {
      const release = await this.prisma.mobileRelease.findFirst({
        where: {
          platform,
          channel,
          buildNumber: minimumSupportedBuild,
          status: MobileReleaseStatus.PUBLISHED,
          verificationState: MobileReleaseVerificationState.VERIFIED_MANUAL,
          externalAccessVerified: true,
        },
      });
      if (!release) {
        throw new BadRequestException(
          'The minimum build must match a published, manually verified release with an install path.',
        );
      }
      validateExternalUrl(release.externalUrl);
      minimumReleaseId = release.id;
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const key = { platform, channel };
      const current = await tx.mobileUpdatePolicy.findUnique({
        where: { platform_channel: key },
      });
      const updated = await tx.mobileUpdatePolicy.upsert({
        where: { platform_channel: key },
        create: {
          ...key,
          minimumSupportedBuild,
          minimumReleaseId,
          reason,
          changedByUserId: actor.id,
        },
        update: {
          minimumSupportedBuild,
          minimumReleaseId,
          reason,
          changedByUserId: actor.id,
        },
      });
      await this.audit.record(
        {
          actorUserId: actor.id,
          action: 'mobile_update_policy.changed',
          resourceType: 'mobile_update_policy',
          resourceId: `${input.platform}:${input.channel}`,
          metadata: {
            platform: input.platform,
            channel: input.channel,
            previousMinimumSupportedBuild:
              current?.minimumSupportedBuild ?? null,
            minimumSupportedBuild: updated.minimumSupportedBuild,
            reason,
          },
          ...request,
        },
        tx,
      );
      return updated;
    });

    return {
      platform: input.platform,
      channel: input.channel,
      minimumSupportedBuild: result.minimumSupportedBuild,
      reason: result.reason ?? reason,
    };
  }

  async resolveDownload(
    releaseId: string,
    request: MobileReleaseRequestMetadata,
  ): Promise<string> {
    const release = await this.prisma.mobileRelease.findUnique({
      where: { id: releaseId },
    });
    if (
      !release ||
      release.status !== MobileReleaseStatus.PUBLISHED ||
      release.verificationState !==
        MobileReleaseVerificationState.VERIFIED_MANUAL ||
      !release.externalAccessVerified
    ) {
      throw new NotFoundException('Published mobile release not found.');
    }
    const url = validateExternalUrl(release.externalUrl);
    await this.audit.record({
      action: 'mobile_release.download_opened',
      resourceType: 'mobile_release',
      resourceId: release.id,
      metadata: {
        platform: fromPlatform(release.platform),
        channel: fromChannel(release.channel),
        buildNumber: release.buildNumber,
        mode: 'EXTERNAL_REDIRECT',
      },
      ...request,
    });
    return url;
  }
}

type MobileReleaseRecord = Prisma.MobileReleaseGetPayload<object>;

function toReleaseDto(release: MobileReleaseRecord): MobileReleaseResponseDto {
  return {
    id: release.id,
    platform: fromPlatform(release.platform),
    channel: fromChannel(release.channel),
    version: release.version,
    buildNumber: release.buildNumber,
    releaseNotes: release.releaseNotes,
    minimumOsVersion: release.minimumOsVersion,
    packageName: release.packageName,
    sha256: release.sha256,
    sizeBytes: Number(release.sizeBytes),
    signingCertificateSha256: release.signingCertificateSha256,
    status: release.status,
    verificationState: release.verificationState,
    externalAccessVerified: release.externalAccessVerified,
    verifiedAt: release.verifiedAt?.toISOString() ?? null,
    publishedAt: release.publishedAt?.toISOString() ?? null,
    downloadPath:
      release.status === MobileReleaseStatus.PUBLISHED &&
      release.verificationState ===
        MobileReleaseVerificationState.VERIFIED_MANUAL &&
      release.externalAccessVerified
        ? `/api/v1/mobile/releases/${release.id}/download`
        : null,
    verificationMessage:
      release.verificationState ===
      MobileReleaseVerificationState.VERIFIED_MANUAL
        ? 'A Super Admin attested the package metadata and audience-access check. The server did not cryptographically inspect APK bytes or signatures.'
        : 'This draft is unverified. A Super Admin must compare the downloaded APK metadata, package signature fingerprint, checksum, size, and audience-accessible link before publishing.',
  };
}

function toReleaseManagementDto(
  release: MobileReleaseRecord,
): MobileReleaseManagementResponseDto {
  return { ...toReleaseDto(release), externalUrl: release.externalUrl };
}

function compareObservedArtifact(
  release: MobileReleaseRecord,
  observed: VerifyMobileReleaseDto,
): string[] {
  const mismatches: string[] = [];
  if (release.packageName !== observed.packageName.trim())
    mismatches.push('packageName');
  if (release.version !== observed.version.trim()) mismatches.push('version');
  if (release.buildNumber !== observed.buildNumber)
    mismatches.push('buildNumber');
  if (release.sha256 !== normalizeHex(observed.sha256))
    mismatches.push('sha256');
  if (release.sizeBytes !== BigInt(observed.sizeBytes))
    mismatches.push('sizeBytes');
  if (
    release.signingCertificateSha256 !==
    normalizeHex(observed.signingCertificateSha256)
  ) {
    mismatches.push('signingCertificateSha256');
  }
  return mismatches;
}

function validateExternalUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BadRequestException('The external APK link is invalid.');
  }
  if (
    url.protocol !== 'https:' ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    throw new BadRequestException(
      'External APK links must use HTTPS and cannot contain credentials.',
    );
  }
  return url.toString();
}

function normalizeHex(value: string): string {
  return value.trim().toLowerCase();
}

function toPlatform(
  platform: MobileReleaseResponseDto['platform'],
): MobilePlatform {
  switch (platform) {
    case MobilePlatformDto.Android:
      return MobilePlatform.ANDROID;
  }
}

function toChannel(channel: MobileReleaseChannelDto): MobileReleaseChannel {
  switch (channel) {
    case MobileReleaseChannelDto.Production:
      return MobileReleaseChannel.PRODUCTION;
    case MobileReleaseChannelDto.Preview:
      return MobileReleaseChannel.PREVIEW;
  }
}

function fromPlatform(
  platform: MobilePlatform,
): MobileReleaseResponseDto['platform'] {
  switch (platform) {
    case MobilePlatform.ANDROID:
      return MobilePlatformDto.Android;
  }
}

function fromChannel(channel: MobileReleaseChannel): MobileReleaseChannelDto {
  switch (channel) {
    case MobileReleaseChannel.PRODUCTION:
      return MobileReleaseChannelDto.Production;
    case MobileReleaseChannel.PREVIEW:
      return MobileReleaseChannelDto.Preview;
  }
}
