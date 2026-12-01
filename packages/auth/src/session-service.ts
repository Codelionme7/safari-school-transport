import { randomUUID } from 'node:crypto';
import { UnauthorizedError } from '@repo/errors';
import {
  type AccessTokenClaims,
  type DbUserRole,
  type OAuthTokenResponse,
  OAuthTokenResponseSchema,
} from '@repo/types';
import {
  type AuthPrincipalScopes,
  type JwtTokenService,
  buildScopeString,
  generateOpaqueRefreshToken,
  hashOpaqueToken,
} from './jwt.js';

export interface RefreshTokenRecord {
  readonly id: string;
  readonly familyId: string;
  readonly userId: string;
  readonly schoolId: string | null;
  readonly role: DbUserRole;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly consumedAt: Date | null;
  readonly replacedById: string | null;
  readonly revokedAt: Date | null;
  readonly revokeReason: string | null;
}

export interface NewRefreshTokenRecord {
  readonly id: string;
  readonly familyId: string;
  readonly userId: string;
  readonly schoolId: string | null;
  readonly role: DbUserRole;
  readonly tokenHash: string;
  readonly expiresAt: Date;
}

export interface TokenSessionStore {
  createRefreshToken(record: NewRefreshTokenRecord): Promise<void>;
  findRefreshTokenByHash(tokenHash: string): Promise<RefreshTokenRecord | null>;
  consumeAndReplaceRefreshToken(params: {
    oldTokenId: string;
    newRecord: NewRefreshTokenRecord;
    consumedAt: Date;
  }): Promise<boolean>;
  revokeFamily(familyId: string, reason: string, revokedAt: Date): Promise<number>;
  revokeAllForUser(userId: string, reason: string, revokedAt: Date): Promise<number>;
  revokeAccessTokenJti(jti: string, expiresAtEpochSeconds: number): Promise<void>;
  isAccessTokenRevoked(jti: string): Promise<boolean>;
}

/**
 * Deterministic in-memory session & JTI revocation store for fast unit/API tests.
 */
export class InMemoryTokenSessionStore implements TokenSessionStore {
  private readonly byId = new Map<string, RefreshTokenRecord>();
  private readonly idByHash = new Map<string, string>();
  private readonly revokedJtis = new Map<string, number>();

  public async createRefreshToken(record: NewRefreshTokenRecord): Promise<void> {
    const stored: RefreshTokenRecord = {
      ...record,
      consumedAt: null,
      replacedById: null,
      revokedAt: null,
      revokeReason: null,
    };
    this.byId.set(record.id, stored);
    this.idByHash.set(record.tokenHash, record.id);
  }

  public async findRefreshTokenByHash(tokenHash: string): Promise<RefreshTokenRecord | null> {
    const id = this.idByHash.get(tokenHash);
    if (!id) return null;
    return this.byId.get(id) ?? null;
  }

  public async consumeAndReplaceRefreshToken(params: {
    oldTokenId: string;
    newRecord: NewRefreshTokenRecord;
    consumedAt: Date;
  }): Promise<boolean> {
    const existing = this.byId.get(params.oldTokenId);
    if (!existing || existing.consumedAt !== null || existing.revokedAt !== null) {
      return false;
    }

    await this.createRefreshToken(params.newRecord);
    this.byId.set(params.oldTokenId, {
      ...existing,
      consumedAt: params.consumedAt,
      replacedById: params.newRecord.id,
    });
    return true;
  }

  public async revokeFamily(familyId: string, reason: string, revokedAt: Date): Promise<number> {
    let count = 0;
    for (const [id, rec] of this.byId.entries()) {
      if (rec.familyId === familyId && rec.revokedAt === null) {
        this.byId.set(id, { ...rec, revokedAt, revokeReason: reason });
        count += 1;
      }
    }
    return count;
  }

  public async revokeAllForUser(userId: string, reason: string, revokedAt: Date): Promise<number> {
    let count = 0;
    for (const [id, rec] of this.byId.entries()) {
      if (rec.userId === userId && rec.revokedAt === null) {
        this.byId.set(id, { ...rec, revokedAt, revokeReason: reason });
        count += 1;
      }
    }
    return count;
  }

  public async revokeAccessTokenJti(jti: string, expiresAtEpochSeconds: number): Promise<void> {
    this.revokedJtis.set(jti, expiresAtEpochSeconds);
  }

  public async isAccessTokenRevoked(jti: string): Promise<boolean> {
    const exp = this.revokedJtis.get(jti);
    if (exp === undefined) {
      return false;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (exp <= nowSec) {
      this.revokedJtis.delete(jti);
      return false;
    }
    return true;
  }
}

export interface IssuedSessionBundle {
  readonly response: OAuthTokenResponse;
  readonly claims: AccessTokenClaims;
  readonly familyId: string;
}

export interface AuthSessionServiceOptions {
  readonly jwtService: JwtTokenService;
  readonly store: TokenSessionStore;
  readonly refreshTtlDays?: number;
  readonly onReuseDetected?: (record: RefreshTokenRecord) => Promise<void>;
}

/**
 * Coordinates OAuth2 access + refresh token issuance, rotation, family replay-theft revocation,
 * and immediate access-token JTI denylisting.
 */
export class AuthSessionService {
  private readonly jwtService: JwtTokenService;
  private readonly store: TokenSessionStore;
  private readonly refreshTtlMs: number;
  private readonly onReuseDetected?: (record: RefreshTokenRecord) => Promise<void>;

  constructor(options: AuthSessionServiceOptions) {
    this.jwtService = options.jwtService;
    this.store = options.store;
    this.refreshTtlMs = (options.refreshTtlDays ?? 14) * 86_400_000;
    this.onReuseDetected = options.onReuseDetected;
  }

  public async issueSession(principal: AuthPrincipalScopes): Promise<IssuedSessionBundle> {
    const signed = await this.jwtService.signAccessToken(principal);
    const rawRefresh = generateOpaqueRefreshToken();
    const familyId = randomUUID();

    await this.store.createRefreshToken({
      id: randomUUID(),
      familyId,
      userId: principal.userId,
      schoolId: principal.schoolId,
      role: principal.role,
      tokenHash: hashOpaqueToken(rawRefresh),
      expiresAt: new Date(Date.now() + this.refreshTtlMs),
    });

    const response = OAuthTokenResponseSchema.parse({
      access_token: signed.token,
      token_type: 'Bearer',
      expires_in: signed.expiresInSeconds,
      refresh_token: rawRefresh,
      scope: buildScopeString(principal.role),
    });

    return {
      response,
      claims: signed.claims,
      familyId,
    };
  }

  public async rotateRefreshToken(
    rawRefreshToken: string,
    resolvePrincipal: (
      userId: string,
      schoolId: string | null,
    ) => Promise<AuthPrincipalScopes | null>,
  ): Promise<IssuedSessionBundle> {
    const now = new Date();
    const tokenHash = hashOpaqueToken(rawRefreshToken);
    const existing = await this.store.findRefreshTokenByHash(tokenHash);

    if (!existing) {
      throw new UnauthorizedError('Invalid refresh token');
    }

    if (existing.consumedAt !== null) {
      await this.store.revokeFamily(existing.familyId, 'REUSE_DETECTED', now);
      if (this.onReuseDetected) {
        await this.onReuseDetected(existing);
      }
      throw new UnauthorizedError('Refresh token reuse detected; session family revoked');
    }

    if (existing.revokedAt !== null || existing.expiresAt.getTime() <= now.getTime()) {
      throw new UnauthorizedError('Refresh token is expired or revoked');
    }

    const freshPrincipal = await resolvePrincipal(existing.userId, existing.schoolId);
    if (!freshPrincipal) {
      await this.store.revokeFamily(existing.familyId, 'PRINCIPAL_INACTIVE', now);
      throw new UnauthorizedError('Account is no longer active');
    }

    const nextRawRefresh = generateOpaqueRefreshToken();
    const nextRecord: NewRefreshTokenRecord = {
      id: randomUUID(),
      familyId: existing.familyId,
      userId: freshPrincipal.userId,
      schoolId: freshPrincipal.schoolId,
      role: freshPrincipal.role,
      tokenHash: hashOpaqueToken(nextRawRefresh),
      expiresAt: new Date(now.getTime() + this.refreshTtlMs),
    };

    const rotated = await this.store.consumeAndReplaceRefreshToken({
      oldTokenId: existing.id,
      newRecord: nextRecord,
      consumedAt: now,
    });

    if (!rotated) {
      await this.store.revokeFamily(existing.familyId, 'CONCURRENT_REUSE_DETECTED', now);
      throw new UnauthorizedError('Refresh token reuse detected; session family revoked');
    }

    const signed = await this.jwtService.signAccessToken(freshPrincipal);
    const response = OAuthTokenResponseSchema.parse({
      access_token: signed.token,
      token_type: 'Bearer',
      expires_in: signed.expiresInSeconds,
      refresh_token: nextRawRefresh,
      scope: buildScopeString(freshPrincipal.role),
    });

    return {
      response,
      claims: signed.claims,
      familyId: existing.familyId,
    };
  }

  public async verifyActiveAccessToken(rawAccessToken: string): Promise<AccessTokenClaims> {
    const claims = await this.jwtService.verifyAccessToken(rawAccessToken);
    if (await this.store.isAccessTokenRevoked(claims.jti)) {
      throw new UnauthorizedError('Access token has been revoked');
    }
    return claims;
  }

  public async revokeRefreshToken(rawRefreshToken: string): Promise<boolean> {
    const existing = await this.store.findRefreshTokenByHash(hashOpaqueToken(rawRefreshToken));
    if (!existing) {
      return false;
    }
    const count = await this.store.revokeFamily(existing.familyId, 'USER_LOGOUT', new Date());
    return count > 0;
  }

  public async revokeAllUserSessions(userId: string): Promise<number> {
    return this.store.revokeAllForUser(userId, 'REVOKE_ALL', new Date());
  }

  public async revokeAccessToken(claims: AccessTokenClaims): Promise<void> {
    const expSec = claims.exp ?? Math.floor(Date.now() / 1000) + this.jwtService.accessTtlSeconds;
    await this.store.revokeAccessTokenJti(claims.jti, expSec);
  }
}
