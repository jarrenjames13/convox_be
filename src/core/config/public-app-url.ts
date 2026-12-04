export function publicSignInUrl(
  publicAppUrl: string | undefined,
): string | null {
  return publicAppUrl ? new URL('/login', publicAppUrl).href : null;
}
