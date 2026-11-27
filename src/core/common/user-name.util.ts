export interface UserNameParts {
  firstName: string | null;
  lastName: string | null;
  fullName: string | null;
}

export function splitFullName(
  fullName: string | null | undefined,
): UserNameParts {
  const normalized = fullName?.trim().replace(/\s+/g, ' ') ?? '';
  if (!normalized) {
    return { firstName: null, lastName: null, fullName: null };
  }

  const [firstName, ...remaining] = normalized.split(' ');
  const lastName = remaining.join(' ') || null;
  return { firstName, lastName, fullName: normalized };
}

export function composeFullName(
  firstName: string | null | undefined,
  lastName: string | null | undefined,
): string | null {
  const normalizedFirstName = firstName?.trim() ?? '';
  const normalizedLastName = lastName?.trim() ?? '';
  const fullName = [normalizedFirstName, normalizedLastName]
    .filter(Boolean)
    .join(' ');
  return fullName || null;
}
