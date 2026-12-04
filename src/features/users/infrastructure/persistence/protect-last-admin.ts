import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

export async function protectLastAdmin(
  tx: Prisma.TransactionClient,
  id: string,
) {
  // Serialize deletions and disablements across API instances.
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(145316112, 1)`;
  const target = await tx.user.findFirst({
    where: { id, role: 'ADMIN', deletedAt: null },
    select: { isActive: true },
  });
  if (!target?.isActive) return;
  const otherAdmins = await tx.user.count({
    where: {
      id: { not: id },
      role: { in: ['ADMIN', 'SUPER_ADMIN'] },
      deletedAt: null,
      isActive: true,
    },
  });
  if (otherAdmins === 0)
    throw new ConflictException(
      'Keep at least one active Admin or Super Admin.',
    );
}
