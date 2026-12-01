import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { UnauthorizedError, ValidationError } from '@repo/errors';
import {
  type AccessTokenClaims,
  AccessTokenClaimsSchema,
  type DbUserRole,
  JWT_AUDIENCE,
  JWT_ISSUER,
} from '@repo/types';
import { SignJWT, jwtVerify } from 'jose';

export interface AuthPrincipalScopes {
  readonly userId: string;
  readonly role: DbUserRole;
  readonly schoolId: string | null;
  readonly assignedRouteIds?: readonly string[];
  readonly assignedBusIds?: readonly string[];
  readonly consentedStudentIds?: readonly string[];
}

export interface SignedAccessToken {
  readonly token: string;
  readonly claims: AccessTokenClaims;
  readonly expiresInSeconds: number;
}

export interface JwtTokenServiceOptions {
  readonly secret: string;
  readonly accessTtlSeconds?: number;
}

/**
 * Generates an opaque, high-entropy 384-bit base64url refresh token.
 */
export function generateOpaqueRefreshToken(): string {
  return randomBytes(48).toString('base64url');
}

/**
 * Computes the hex SHA-256 digest of an opaque refresh token for at-rest storage.
 */
export function hashOpaqueToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function buildScopeString(role: DbUserRole): string {
  switch (role) {
    case 'PARENT':
      return 'parent:trips:read parent:eta:read';
    case 'DRIVER':
      return 'driver:hud:read';
    case 'ATTENDANT':
      return 'attendant:roster:read attendant:boarding:write';
    case 'SCHOOL_ADMIN':
      return 'school:fleet:read school:roster:read school:audit:read school:consents:write';
    case 'PLATFORM_ADMIN':
      return 'platform:metrics:read';
  }
}

export class JwtTokenService {
  private readonly secretKey: Uint8Array;
  public readonly accessTtlSeconds: number;

  constructor(options: JwtTokenServiceOptions) {
    if (!options.secret || options.secret.length < 32) {
      throw new ValidationError('JWT secret must be at least 32 characters');
    }
    this.secretKey = new TextEncoder().encode(options.secret);
    this.accessTtlSeconds = options.accessTtlSeconds ?? 900;
  }

  public async signAccessToken(principal: AuthPrincipalScopes): Promise<SignedAccessToken> {
    const jti = randomUUID();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const expSeconds = nowSeconds + this.accessTtlSeconds;

    const claims = AccessTokenClaimsSchema.parse({
      sub: principal.userId,
      role: principal.role,
      school_id: principal.schoolId,
      assigned_route_ids: [...(principal.assignedRouteIds ?? [])],
      assigned_bus_ids: [...(principal.assignedBusIds ?? [])],
      consented_student_ids: [...(principal.consentedStudentIds ?? [])],
      jti,
      iss: JWT_ISSUER,
      aud: JWT_AUDIENCE,
      iat: nowSeconds,
      exp: expSeconds,
    });

    const token = await new SignJWT({
      role: claims.role,
      school_id: claims.school_id,
      assigned_route_ids: claims.assigned_route_ids,
      assigned_bus_ids: claims.assigned_bus_ids,
      consented_student_ids: claims.consented_student_ids,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(claims.sub)
      .setIssuer(JWT_ISSUER)
      .setAudience(JWT_AUDIENCE)
      .setJti(claims.jti)
      .setIssuedAt(nowSeconds)
      .setExpirationTime(expSeconds)
      .sign(this.secretKey);

    return {
      token,
      claims,
      expiresInSeconds: this.accessTtlSeconds,
    };
  }

  public async verifyAccessToken(rawToken: string): Promise<AccessTokenClaims> {
    if (!rawToken || rawToken.trim().length === 0) {
      throw new UnauthorizedError('Missing bearer access token');
    }

    try {
      const { payload } = await jwtVerify(rawToken, this.secretKey, {
        algorithms: ['HS256'],
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      });

      const parsed = AccessTokenClaimsSchema.safeParse(payload);
      if (!parsed.success) {
        throw new UnauthorizedError('Invalid access token claims');
      }
      return parsed.data;
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        throw error;
      }
      throw new UnauthorizedError('Invalid or expired access token');
    }
  }
}
