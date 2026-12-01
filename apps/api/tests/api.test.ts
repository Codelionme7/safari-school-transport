import { Writable } from 'node:stream';
import { InMemoryTokenSessionStore, hashPassword } from '@repo/auth';
import { createLogger } from '@repo/logger';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApiServer, type ApiServerBundle } from '../src/index.js';
import { InMemoryGatewayRepository } from './helpers/in-memory-repository.js';

const SCHOOL_A = '11111111-1111-4111-8111-111111111111';
const PARENT_ID = '22222222-2222-4222-8222-222222222201';
const DRIVER_ID = '22222222-2222-4222-8222-222222222202';
const ATTENDANT_ID = '22222222-2222-4222-8222-222222222203';
const SCHOOL_ADMIN_ID = '22222222-2222-4222-8222-222222222204';
const PLATFORM_ADMIN_ID = '22222222-2222-4222-8222-222222222205';

const CHILD_CONSENTED = '33333333-3333-4333-8333-333333333301';
const CHILD_UNCONSENTED = '33333333-3333-4333-8333-333333333302';
const OTHER_STUDENT = '33333333-3333-4333-8333-333333333303';

const TRIP_ASSIGNED = '44444444-4444-4444-8444-444444444401';
const TRIP_UNASSIGNED = '44444444-4444-4444-8444-444444444402';
const ROUTE_A = '55555555-5555-4555-8555-555555555501';
const BUS_A = '66666666-6666-4666-8666-666666666601';
const STOP_1 = '77777777-7777-4777-8777-777777777701';
const STOP_2 = '77777777-7777-4777-8777-777777777702';

const PEPPER = 'api-unit-test-pepper-16chars';
const PASSWORD = 'SafeSchoolPassword123!';

function createSilentLogger() {
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: 'api-test', destination: sink });
}

describe('@repo/api Fastify Gateway — Auth, RBAC & Privacy Sanitization', () => {
  let server: ApiServerBundle;
  let repo: InMemoryGatewayRepository;

  beforeEach(async () => {
    repo = new InMemoryGatewayRepository(PEPPER);
    const pwdHash = await hashPassword(PASSWORD, PEPPER);

    repo.seedUser({
      id: PARENT_ID,
      schoolId: SCHOOL_A,
      schoolSlug: 'alpha-academy',
      email: 'parent@alpha.test',
      passwordHash: pwdHash,
      role: 'PARENT',
      isActive: true,
    });
    repo.seedUser({
      id: DRIVER_ID,
      schoolId: SCHOOL_A,
      schoolSlug: 'alpha-academy',
      email: 'driver@alpha.test',
      passwordHash: pwdHash,
      role: 'DRIVER',
      isActive: true,
      assignedRouteIds: [ROUTE_A],
      assignedBusIds: [BUS_A],
    });
    repo.seedUser({
      id: ATTENDANT_ID,
      schoolId: SCHOOL_A,
      schoolSlug: 'alpha-academy',
      email: 'attendant@alpha.test',
      passwordHash: pwdHash,
      role: 'ATTENDANT',
      isActive: true,
      assignedRouteIds: [ROUTE_A],
      assignedBusIds: [BUS_A],
    });
    repo.seedUser({
      id: SCHOOL_ADMIN_ID,
      schoolId: SCHOOL_A,
      schoolSlug: 'alpha-academy',
      email: 'admin@alpha.test',
      passwordHash: pwdHash,
      role: 'SCHOOL_ADMIN',
      isActive: true,
    });
    repo.seedUser({
      id: PLATFORM_ADMIN_ID,
      schoolId: null,
      email: 'ops@safari-platform.test',
      passwordHash: pwdHash,
      role: 'PLATFORM_ADMIN',
      isActive: true,
    });

    repo.setGuardianConsent(SCHOOL_A, PARENT_ID, CHILD_CONSENTED, 'GRANTED');
    repo.setGuardianConsent(SCHOOL_A, PARENT_ID, CHILD_UNCONSENTED, 'PENDING');

    repo.seedParentTrips(PARENT_ID, [
      {
        studentId: CHILD_CONSENTED,
        studentDisplayName: 'Amina Consented',
        consentStatus: 'GRANTED',
        tripId: TRIP_ASSIGNED,
        tripStatus: 'IN_PROGRESS',
        stopId: STOP_1,
        stopName: 'Westlands Stage',
        stopSequenceOrder: 2,
        stopScheduledOffsetMinutes: 10,
        distanceToStopMeters: 3000,
        latestSpeedKmh: 36,
        boardingStatus: 'BOARDED',
        lastTelemetryAt: '2026-01-15T07:20:00.000Z',
        homeAddress: 'Plot 44 Secret Home Rd',
        otherStudentName: 'Baraka Neighbor',
        guardianPhone: '+254700999888',
      },
      {
        studentId: CHILD_UNCONSENTED,
        studentDisplayName: 'Pending Sibling Secret',
        consentStatus: 'PENDING',
        tripId: TRIP_ASSIGNED,
        tripStatus: 'IN_PROGRESS',
        stopId: STOP_2,
        stopName: 'Hidden Sibling Stop',
        stopSequenceOrder: 4,
        stopScheduledOffsetMinutes: 18,
        distanceToStopMeters: 6000,
        latestSpeedKmh: 36,
        boardingStatus: 'ASSIGNED',
        lastTelemetryAt: '2026-01-15T07:20:00.000Z',
      },
    ]);

    repo.seedDriverHud(DRIVER_ID, {
      tripId: TRIP_ASSIGNED,
      tripStatus: 'IN_PROGRESS',
      busId: BUS_A,
      registrationNumber: 'KAA-100A',
      fleetCode: 'BUS-1',
      capacity: 40,
      routeId: ROUTE_A,
      routeName: 'Morning North',
      direction: 'MORNING',
      stops: [
        {
          stopId: STOP_1,
          stopName: 'Westlands Stage',
          sequenceOrder: 1,
          scheduledOffsetMinutes: 5,
          geofenceRadiusMeters: 75,
          expectedBoardingsCount: 2,
          studentNames: ['Amina Consented', 'Baraka Neighbor'],
          homeAddress: 'Plot 44 Secret Home Rd',
        },
        {
          stopId: STOP_2,
          stopName: 'Academy Main Gate',
          sequenceOrder: 2,
          scheduledOffsetMinutes: 25,
          geofenceRadiusMeters: 100,
          expectedBoardingsCount: 0,
        },
      ],
    });

    repo.seedAttendantRoster({
      tripId: TRIP_ASSIGNED,
      schoolId: SCHOOL_A,
      attendantUserId: ATTENDANT_ID,
      source: {
        tripId: TRIP_ASSIGNED,
        routeId: ROUTE_A,
        routeName: 'Morning North',
        tripStatus: 'IN_PROGRESS',
        stops: [
          {
            stopId: STOP_1,
            stopName: 'Westlands Stage',
            sequenceOrder: 1,
            scheduledOffsetMinutes: 5,
          },
        ],
        students: [
          {
            studentId: CHILD_CONSENTED,
            studentCode: 'STU-001',
            displayName: 'Amina Consented',
            gradeLevel: 'Grade 4',
            pickupStopId: STOP_1,
            dropoffStopId: STOP_2,
            assignmentStatus: 'ASSIGNED',
            guardianPhone: '+254700999888',
            homeAddress: 'Plot 44 Secret Home Rd',
          },
        ],
      },
    });

    server = createApiServer({
      config: {
        app: {
          env: 'test',
          serviceName: 'safari-api',
          serviceVersion: '0.1.0',
          host: '127.0.0.1',
          port: 0,
          logLevel: 'silent',
          logPretty: false,
        },
        security: {
          jwtSecret: 'test-jwt-secret-key-with-at-least-32-chars!!',
          encryptionKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          webhookSigningSecret: 'test-webhook-secret-with-at-least-32-chars!!',
          apiKeyPepper: PEPPER,
        },
        api: {
          corsAllowedOrigins: ['http://localhost:3000'],
          jwtAccessTtlSeconds: 900,
          jwtRefreshTtlDays: 14,
          rateLimitMaxPerMinute: 60,
          authRateLimitMaxPerMinute: 4,
        },
      },
      logger: createSilentLogger(),
      repository: repo,
      tokenStore: new InMemoryTokenSessionStore(),
    });
  });

  afterEach(async () => {
    await server.app.close();
  });

  async function loginAs(email: string, schoolSlug?: string) {
    const res = await server.app.inject({
      method: 'POST',
      url: '/oauth/token',
      payload: {
        grant_type: 'password',
        email,
        password: PASSWORD,
        ...(schoolSlug ? { school_slug: schoolSlug } : {}),
      },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
      scope: string;
    };
  }

  it('issues scoped JWTs, rotates refresh tokens, detects replay theft, and revokes JTI', async () => {
    const tokens = await loginAs('parent@alpha.test', 'alpha-academy');
    expect(tokens.scope).toContain('parent:trips:read');

    const meRes = await server.app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json()).toMatchObject({
      userId: PARENT_ID,
      role: 'PARENT',
      schoolId: SCHOOL_A,
      consentedStudentIds: [CHILD_CONSENTED],
    });

    // Rotate refresh token legitimately
    const rotRes = await server.app.inject({
      method: 'POST',
      url: '/oauth/token',
      payload: {
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
      },
    });
    expect(rotRes.statusCode).toBe(200);
    const rotated = rotRes.json() as { access_token: string; refresh_token: string };

    // Replaying the consumed refresh token revokes the entire token family and audits theft
    const replayRes = await server.app.inject({
      method: 'POST',
      url: '/oauth/token',
      payload: {
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
      },
    });
    expect(replayRes.statusCode).toBe(401);
    expect(repo.auditLogs.some((l) => l.action === 'REFRESH_TOKEN_REUSE_DETECTED')).toBe(true);

    // Rotated refresh token from the same family is now also rejected
    const afterTheftRes = await server.app.inject({
      method: 'POST',
      url: '/oauth/token',
      payload: {
        grant_type: 'refresh_token',
        refresh_token: rotated.refresh_token,
      },
    });
    expect(afterTheftRes.statusCode).toBe(401);

    // Revoking access token blocks immediate reuse of that JTI
    const revokeRes = await server.app.inject({
      method: 'POST',
      url: '/oauth/revoke',
      headers: { authorization: `Bearer ${rotated.access_token}` },
      payload: { revoke_all: true },
    });
    expect(revokeRes.statusCode).toBe(200);

    const revokedMe = await server.app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { authorization: `Bearer ${rotated.access_token}` },
    });
    expect(revokedMe.statusCode).toBe(401);
  });

  it('enforces PARENT privacy projection, blocks unconsented/other students, and responds immediately to consent revocation', async () => {
    const parentTokens = await loginAs('parent@alpha.test', 'alpha-academy');
    const adminTokens = await loginAs('admin@alpha.test', 'alpha-academy');

    const tripsRes = await server.app.inject({
      method: 'GET',
      url: '/api/v1/parent/children/trips',
      headers: { authorization: `Bearer ${parentTokens.access_token}` },
    });
    expect(tripsRes.statusCode).toBe(200);
    const bodyText = tripsRes.body;
    const parsed = tripsRes.json() as {
      childrenTrips: Array<{ studentId: string; relativeEtaMinutes: number }>;
    };

    expect(parsed.childrenTrips).toHaveLength(1);
    expect(parsed.childrenTrips[0]?.studentId).toBe(CHILD_CONSENTED);
    expect(parsed.childrenTrips[0]?.relativeEtaMinutes).toBe(5);

    // Strict non-leakage assertions: no pending sibling, no neighbor student, no home address, no phone
    expect(bodyText).not.toContain('Pending Sibling Secret');
    expect(bodyText).not.toContain('Hidden Sibling Stop');
    expect(bodyText).not.toContain('Baraka Neighbor');
    expect(bodyText).not.toContain('Plot 44 Secret Home Rd');
    expect(bodyText).not.toContain('+254700999888');

    // Requesting ETA for unconsented sibling or other student is 403
    const unconsentedEta = await server.app.inject({
      method: 'GET',
      url: `/api/v1/parent/children/${CHILD_UNCONSENTED}/eta`,
      headers: { authorization: `Bearer ${parentTokens.access_token}` },
    });
    expect(unconsentedEta.statusCode).toBe(403);

    const otherEta = await server.app.inject({
      method: 'GET',
      url: `/api/v1/parent/children/${OTHER_STUDENT}/eta`,
      headers: { authorization: `Bearer ${parentTokens.access_token}` },
    });
    expect(otherEta.statusCode).toBe(403);

    // School Admin revokes consent -> parent's existing access token immediately sees 0 children
    const revokeConsent = await server.app.inject({
      method: 'POST',
      url: '/api/v1/admin/consents',
      headers: { authorization: `Bearer ${adminTokens.access_token}` },
      payload: {
        guardianUserId: PARENT_ID,
        studentId: CHILD_CONSENTED,
        consentStatus: 'REVOKED',
      },
    });
    expect(revokeConsent.statusCode).toBe(200);

    const afterRevoke = await server.app.inject({
      method: 'GET',
      url: '/api/v1/parent/children/trips',
      headers: { authorization: `Bearer ${parentTokens.access_token}` },
    });
    expect(afterRevoke.statusCode).toBe(200);
    expect(afterRevoke.json()).toEqual({ childrenTrips: [] });
  });

  it('enforces DRIVER, ATTENDANT, SCHOOL_ADMIN, and PLATFORM_ADMIN RBAC boundaries & sanitization', async () => {
    const driverTokens = await loginAs('driver@alpha.test', 'alpha-academy');
    const attendantTokens = await loginAs('attendant@alpha.test', 'alpha-academy');
    const adminTokens = await loginAs('admin@alpha.test', 'alpha-academy');
    const platformTokens = await loginAs('ops@safari-platform.test');

    // DRIVER sees HUD stop names & vehicle only — zero student names/addresses — and is blocked from roster
    const hudRes = await server.app.inject({
      method: 'GET',
      url: '/api/v1/driver/hud',
      headers: { authorization: `Bearer ${driverTokens.access_token}` },
    });
    expect(hudRes.statusCode).toBe(200);
    expect(hudRes.body).toContain('Westlands Stage');
    expect(hudRes.body).not.toContain('Amina Consented');
    expect(hudRes.body).not.toContain('Plot 44 Secret Home Rd');

    const driverRosterAttempt = await server.app.inject({
      method: 'GET',
      url: `/api/v1/attendant/trips/${TRIP_ASSIGNED}/roster`,
      headers: { authorization: `Bearer ${driverTokens.access_token}` },
    });
    expect(driverRosterAttempt.statusCode).toBe(403);

    // ATTENDANT sees assigned trip roster (without guardian phone/home address), blocked from unassigned trip
    const rosterRes = await server.app.inject({
      method: 'GET',
      url: `/api/v1/attendant/trips/${TRIP_ASSIGNED}/roster`,
      headers: { authorization: `Bearer ${attendantTokens.access_token}` },
    });
    expect(rosterRes.statusCode).toBe(200);
    expect(rosterRes.body).toContain('Amina Consented');
    expect(rosterRes.body).not.toContain('+254700999888');
    expect(rosterRes.body).not.toContain('Plot 44 Secret Home Rd');

    const unassignedTripRes = await server.app.inject({
      method: 'GET',
      url: `/api/v1/attendant/trips/${TRIP_UNASSIGNED}/roster`,
      headers: { authorization: `Bearer ${attendantTokens.access_token}` },
    });
    expect(unassignedTripRes.statusCode).toBe(403);

    // ATTENDANT idempotent boarding + override reason enforcement
    const badOverride = await server.app.inject({
      method: 'POST',
      url: `/api/v1/attendant/trips/${TRIP_ASSIGNED}/boarding-events`,
      headers: { authorization: `Bearer ${attendantTokens.access_token}` },
      payload: {
        studentId: CHILD_CONSENTED,
        stopId: STOP_1,
        idempotencyKey: 'idem-override-1',
        action: 'BOARDED',
        verificationMethod: 'MANUAL_PIN',
        verified: true,
        overrideFlag: true,
        deviceTs: '2026-01-15T07:25:00.000Z',
      },
    });
    expect(badOverride.statusCode).toBe(400);

    const goodBoarding = await server.app.inject({
      method: 'POST',
      url: `/api/v1/attendant/trips/${TRIP_ASSIGNED}/boarding-events`,
      headers: { authorization: `Bearer ${attendantTokens.access_token}` },
      payload: {
        studentId: CHILD_CONSENTED,
        stopId: STOP_1,
        idempotencyKey: 'idem-board-1',
        action: 'BOARDED',
        verificationMethod: 'RFID',
        verified: true,
        overrideFlag: false,
        deviceTs: '2026-01-15T07:25:00.000Z',
      },
    });
    expect(goodBoarding.statusCode).toBe(201);

    const dupBoarding = await server.app.inject({
      method: 'POST',
      url: `/api/v1/attendant/trips/${TRIP_ASSIGNED}/boarding-events`,
      headers: { authorization: `Bearer ${attendantTokens.access_token}` },
      payload: {
        studentId: CHILD_CONSENTED,
        stopId: STOP_1,
        idempotencyKey: 'idem-board-1',
        action: 'BOARDED',
        verificationMethod: 'RFID',
        verified: true,
        overrideFlag: false,
        deviceTs: '2026-01-15T07:25:00.000Z',
      },
    });
    expect(dupBoarding.statusCode).toBe(200);
    expect((dupBoarding.json() as { deduplicated: boolean }).deduplicated).toBe(true);

    // SCHOOL_ADMIN sees fleet, roster (no rfidTagHash), and audit logs; blocked from platform metrics
    const adminRoster = await server.app.inject({
      method: 'GET',
      url: '/api/v1/admin/roster',
      headers: { authorization: `Bearer ${adminTokens.access_token}` },
    });
    expect(adminRoster.statusCode).toBe(200);
    expect(adminRoster.body).not.toContain('secret_rfid_hash_never_leak');

    const adminPlatformAttempt = await server.app.inject({
      method: 'GET',
      url: '/api/v1/platform/metrics',
      headers: { authorization: `Bearer ${adminTokens.access_token}` },
    });
    expect(adminPlatformAttempt.statusCode).toBe(403);

    // PLATFORM_ADMIN sees aggregated metrics ONLY and is explicitly blocked from raw minor PII endpoints
    const platformMetrics = await server.app.inject({
      method: 'GET',
      url: '/api/v1/platform/metrics',
      headers: { authorization: `Bearer ${platformTokens.access_token}` },
    });
    expect(platformMetrics.statusCode).toBe(200);
    expect(platformMetrics.json()).toMatchObject({
      activeSchoolsCount: 2,
      activeBusesCount: 8,
    });

    for (const piiUrl of [
      '/api/v1/admin/roster',
      '/api/v1/parent/children/trips',
      `/api/v1/attendant/trips/${TRIP_ASSIGNED}/roster`,
    ]) {
      const blocked = await server.app.inject({
        method: 'GET',
        url: piiUrl,
        headers: { authorization: `Bearer ${platformTokens.access_token}` },
      });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.body).toContain('blocked from raw minor PII');
    }
  });

  it('applies security headers, CORS allowlist, request IDs, standardized errors, and auth rate limiting', async () => {
    const healthRes = await server.app.inject({
      method: 'GET',
      url: '/healthz',
      headers: {
        'x-request-id': 'req-custom-12345',
        origin: 'http://localhost:3000',
      },
    });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.headers['x-request-id']).toBe('req-custom-12345');
    expect(healthRes.headers['x-content-type-options']).toBe('nosniff');
    expect(healthRes.headers['x-frame-options']).toBe('DENY');
    expect(healthRes.headers['content-security-policy']).toContain("default-src 'none'");
    expect(healthRes.headers['access-control-allow-origin']).toBe('http://localhost:3000');

    // Disallowed CORS preflight is rejected with 403
    const badPreflight = await server.app.inject({
      method: 'OPTIONS',
      url: '/oauth/token',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(badPreflight.statusCode).toBe(403);

    // Standardized 404 envelope
    const notFound = await server.app.inject({ method: 'GET', url: '/unknown-route' });
    expect(notFound.statusCode).toBe(404);
    expect((notFound.json() as { error: { code: string } }).error.code).toBe('NOT_FOUND');

    // Auth rate limit triggers 429 after 4 attempts/minute
    for (let i = 0; i < 4; i++) {
      await server.app.inject({
        method: 'POST',
        url: '/oauth/token',
        payload: {
          grant_type: 'password',
          email: 'nobody@alpha.test',
          password: 'WrongPassword1!',
        },
      });
    }
    const limited = await server.app.inject({
      method: 'POST',
      url: '/oauth/token',
      payload: { grant_type: 'password', email: 'nobody@alpha.test', password: 'WrongPassword1!' },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
    expect((limited.json() as { error: { code: string } }).error.code).toBe('RATE_LIMITED');
  });
});
