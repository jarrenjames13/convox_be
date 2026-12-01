import 'dotenv/config';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { validateEnvironment } from '../src/core/config/configuration';
import { PageCredentialCipher } from '../src/features/facebook-pages/infrastructure/adapters/page-credential-cipher';

const batchSize = 100;

async function main(): Promise<void> {
  const apply = process.argv.slice(2).includes('--apply');
  if (process.argv.slice(2).some((argument) => argument !== '--apply')) {
    throw new Error('Unsupported argument.');
  }

  const environment = validateEnvironment(process.env);
  if (!environment.PAGE_CREDENTIAL_ENCRYPTION_KEY) {
    throw new Error('The active Page credential encryption key is required.');
  }
  const activeKeyId = environment.PAGE_CREDENTIAL_ENCRYPTION_KEY_ID;
  const cipher = new PageCredentialCipher(new ConfigService(environment));
  cipher.seal('');
  const prisma = new PrismaClient({
    datasources: { db: { url: environment.DATABASE_URL } },
  });

  try {
    if (!apply) {
      const count = await prisma.pageCredential.count({
        where: { keyId: { not: activeKeyId } },
      });
      let cursor: string | undefined;
      let verified = 0;
      while (true) {
        const batch = await findBatch(prisma, activeKeyId, cursor);
        if (batch.length === 0) break;
        for (const credential of batch) {
          cipher.rekey(credential);
          verified += 1;
        }
        cursor = batch[batch.length - 1].secretRef;
      }
      const activeVerified = await verifyActiveCredentials(
        prisma,
        cipher,
        activeKeyId,
      );
      console.info(
        `Dry run: validated ${verified} of ${count} credential(s) on older keys and decrypted ${activeVerified} active-key credential(s). No rows changed. Rerun with --apply to update PostgreSQL.`,
      );
      return;
    }

    let reencrypted = 0;
    let conflicts = 0;
    while (true) {
      const batch = await findBatch(prisma, activeKeyId);
      if (batch.length === 0) break;
      for (const credential of batch) {
        const updated = await prisma.pageCredential.updateMany({
          where: {
            secretRef: credential.secretRef,
            keyId: credential.keyId,
            encryptedToken: credential.encryptedToken,
            nonce: credential.nonce,
            authTag: credential.authTag,
          },
          data: cipher.rekey(credential),
        });
        if (updated.count === 1) reencrypted += 1;
        else conflicts += 1;
      }
      if (conflicts > 0) break;
    }

    const remaining = await prisma.pageCredential.count({
      where: { keyId: { not: activeKeyId } },
    });
    const verified = await verifyActiveCredentials(prisma, cipher, activeKeyId);
    console.info(
      `Re-encrypted ${reencrypted} Page credential(s); verified ${verified} active-key credential(s); concurrent changes: ${conflicts}; remaining on another key: ${remaining}.`,
    );
    if (conflicts > 0 || remaining > 0) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

async function findBatch(
  prisma: PrismaClient,
  activeKeyId: string,
  afterSecretRef?: string,
) {
  return prisma.pageCredential.findMany({
    where: {
      keyId: { not: activeKeyId },
      ...(afterSecretRef ? { secretRef: { gt: afterSecretRef } } : {}),
    },
    orderBy: { secretRef: 'asc' },
    take: batchSize,
    select: {
      secretRef: true,
      keyId: true,
      encryptedToken: true,
      nonce: true,
      authTag: true,
    },
  });
}

async function verifyActiveCredentials(
  prisma: PrismaClient,
  cipher: PageCredentialCipher,
  activeKeyId: string,
): Promise<number> {
  let cursor: string | undefined;
  let verified = 0;
  while (true) {
    const batch = await prisma.pageCredential.findMany({
      where: {
        keyId: activeKeyId,
        ...(cursor ? { secretRef: { gt: cursor } } : {}),
      },
      orderBy: { secretRef: 'asc' },
      take: batchSize,
      select: {
        secretRef: true,
        keyId: true,
        encryptedToken: true,
        nonce: true,
        authTag: true,
      },
    });
    if (batch.length === 0) break;
    for (const credential of batch) cipher.open(credential);
    verified += batch.length;
    cursor = batch[batch.length - 1].secretRef;
  }
  return verified;
}

void main().catch(() => {
  console.error(
    'Page credential re-encryption failed. No token or key material was written to output.',
  );
  process.exitCode = 1;
});
