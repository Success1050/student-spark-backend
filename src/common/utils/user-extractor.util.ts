/** Shared HS256 secret used to sign/verify access tokens (same as AuthService / SuperAdminGuard). */
export function getJwtSecretKey(): Uint8Array {
  const secret =
    process.env.JWT_SECRET ||
    process.env.JWT_ACCESS_SECRET ||
    'studentspark-default-secret-key';
  return new TextEncoder().encode(secret);
}

/**
 * Global User ID Extraction Utility
 *
 * SECURITY: identity comes ONLY from a token that UserContextMiddleware has cryptographically
 * verified (req.authVerified). Anonymous requests can no longer claim an identity through
 * x-user-id headers, ?userId= query params or body.userId. Only an authenticated SUPER_ADMIN
 * may act on behalf of another user via those explicit parameters.
 */
export function extractUserId(req: any, explicit?: string): string {
  if (req?.authVerified !== true) {
    return '';
  }

  const authenticatedUserId =
    (req?.user?.id && String(req.user.id).trim()) ||
    (req?.user?.sub && String(req.user.sub).trim()) ||
    '';
  if (!authenticatedUserId) return '';

  const authenticatedRole = String(req?.user?.role || '').toUpperCase();
  if (authenticatedRole !== 'SUPER_ADMIN') {
    return authenticatedUserId;
  }

  const candidates = [
    explicit,
    req?.headers?.['x-user-id'],
    req?.query?.userId,
    req?.query?.user_id,
    req?.body?.userId,
    req?.body?.user_id,
  ];
  for (const c of candidates) {
    if (c && String(c).trim() && c !== 'undefined' && c !== 'null') {
      return String(c).trim();
    }
  }
  return authenticatedUserId;
}
