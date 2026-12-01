import { UnauthorizedError } from '@repo/errors';
import { describe, expect, it } from 'vitest';
import {
  AuthSessionService,
  InMemoryTokenSessionStore,
  JwtTokenService,
  computeRelativeEtaMinutes,
  hashPassword,
  projectAttendantRosterDto,
  projectDriverHudDto,
  projectParentActiveTripsDto,
  projectPlatformHealthMetricsDto,
  projectSchoolAdminRosterDto,
  verifyPassword,
} from '../src/index.js';

const SCHOOL_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const STUDENT_A = '33333333-3333-4333-8333-333333333333';
const STUDENT_B = '44444444-4444-4444-8444-444444444444';
const TRIP_ID = '55555555-5555-4555-8555-555555555555';
const ROUTE_ID = '66666666-6666-4666-8666-666666666666';
const BUS_ID = '77777777-7777-4777-8777-777777777777';
const STOP_1 = '88888888-8888-4888-8888-888888888888';
const STOP_2 = '99999999-9999-4999-8999-999999999999';

const SECRET = 'unit-test-jwt-secret-with-at-least-32-chars!!';
const PEPPER = 'unit-test-pepper-16chars';

describe('@repo/auth password, JWT & refresh rotation', () => {
  it('hashes and verifies passwords in constant time with pepper protection', async () => {
    const hash = await hashPassword('CorrectHorseBattery9!', PEPPER);
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('CorrectHorseBattery9!', hash, PEPPER)).toBe(true);
    expect(await verifyPassword('WrongPassword9!', hash, PEPPER)).toBe(false);
    expect(await verifyPassword('CorrectHorseBattery9!', hash, 'wrong-pepper-16chars')).toBe(false);
  });

  it('rotates refresh tokens, revokes JTI, and revokes entire family on replay theft', async () => {
    const jwtService = new JwtTokenService({ secret: SECRET, accessTtlSeconds: 300 });
    const store = new InMemoryTokenSessionStore();
    const reuseAlerts: string[] = [];

    const sessions = new AuthSessionService({
      jwtService,
      store,
      refreshTtlDays: 7,
      onReuseDetected: async (rec) => {
        reuseAlerts.push(rec.familyId);
      },
    });

    const initial = await sessions.issueSession({
      userId: USER_ID,
      role: 'PARENT',
      schoolId: SCHOOL_ID,
      consentedStudentIds: [STUDENT_A],
    });

    const claims = await sessions.verifyActiveAccessToken(initial.response.access_token);
    expect(claims.sub).toBe(USER_ID);
    expect(claims.school_id).toBe(SCHOOL_ID);
    expect(claims.consented_student_ids).toEqual([STUDENT_A]);

    // Rotate once legitimately (consent dropped to empty on refresh)
    const rotated = await sessions.rotateRefreshToken(initial.response.refresh_token, async () => ({
      userId: USER_ID,
      role: 'PARENT',
      schoolId: SCHOOL_ID,
      consentedStudentIds: [],
    }));
    expect(rotated.response.refresh_token).not.toBe(initial.response.refresh_token);
    expect(rotated.claims.consented_student_ids).toEqual([]);

    // Replay the already-consumed initial refresh token -> revokes entire family!
    await expect(
      sessions.rotateRefreshToken(initial.response.refresh_token, async () => ({
        userId: USER_ID,
        role: 'PARENT',
        schoolId: SCHOOL_ID,
      })),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    expect(reuseAlerts).toEqual([initial.familyId]);

    // Even the latest rotated refresh token is now dead because its family was compromised
    await expect(
      sessions.rotateRefreshToken(rotated.response.refresh_token, async () => ({
        userId: USER_ID,
        role: 'PARENT',
        schoolId: SCHOOL_ID,
      })),
    ).rejects.toBeInstanceOf(UnauthorizedError);

    // Revoking an access token JTI immediately blocks further bearer verification
    await sessions.revokeAccessToken(rotated.claims);
    await expect(
      sessions.verifyActiveAccessToken(rotated.response.access_token),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });
});

describe('@repo/auth privacy-scoped DTO projectors ("Visibility Without Exposure")', () => {
  it('filters unconsented/other children and strips coordinates/addresses from PARENT view', () => {
    const projected = projectParentActiveTripsDto(
      [
        {
          studentId: STUDENT_A,
          studentDisplayName: 'Consented Child A',
          consentStatus: 'GRANTED',
          tripId: TRIP_ID,
          tripStatus: 'IN_PROGRESS',
          stopId: STOP_1,
          stopName: 'Oak Corner',
          stopSequenceOrder: 2,
          stopScheduledOffsetMinutes: 12,
          distanceToStopMeters: 2500,
          latestSpeedKmh: 30,
          boardingStatus: 'BOARDED',
          lastTelemetryAt: '2026-01-15T07:20:00.000Z',
          homeAddress: '742 Evergreen Terrace',
          lat: -1.2921,
          lng: 36.8219,
          otherSiblingName: 'Hidden Sibling',
        },
        {
          studentId: STUDENT_B,
          studentDisplayName: 'Unconsented Child B',
          consentStatus: 'REVOKED',
          tripId: TRIP_ID,
          tripStatus: 'IN_PROGRESS',
          stopId: STOP_2,
          stopName: 'Maple Ave',
          stopSequenceOrder: 3,
          stopScheduledOffsetMinutes: 18,
          distanceToStopMeters: 5000,
          latestSpeedKmh: 30,
          boardingStatus: 'ASSIGNED',
          lastTelemetryAt: '2026-01-15T07:20:00.000Z',
        },
      ],
      new Set([STUDENT_A, STUDENT_B]),
    );

    expect(projected.childrenTrips).toHaveLength(1);
    expect(projected.childrenTrips[0]?.studentId).toBe(STUDENT_A);
    expect(projected.childrenTrips[0]?.relativeEtaMinutes).toBe(5);

    const raw = JSON.stringify(projected);
    expect(raw).not.toContain('Unconsented Child B');
    expect(raw).not.toContain('Maple Ave');
    expect(raw).not.toContain('742 Evergreen Terrace');
    expect(raw).not.toContain('-1.2921');
    expect(raw).not.toContain('Hidden Sibling');
  });

  it('strips student names, guardian contacts, and hashes from DRIVER, ATTENDANT, ADMIN, and PLATFORM views', () => {
    const driverHud = projectDriverHudDto({
      tripId: TRIP_ID,
      tripStatus: 'IN_PROGRESS',
      busId: BUS_ID,
      registrationNumber: 'KAA-100A',
      fleetCode: 'BUS-1',
      capacity: 40,
      routeId: ROUTE_ID,
      routeName: 'Morning North',
      direction: 'MORNING',
      stops: [
        {
          stopId: STOP_1,
          stopName: 'Oak Corner',
          sequenceOrder: 1,
          scheduledOffsetMinutes: 5,
          geofenceRadiusMeters: 75,
          expectedBoardingsCount: 3,
          studentNamesAtStop: ['Secret Kid 1', 'Secret Kid 2'],
          homeAddresses: ['Private House 9'],
        },
        {
          stopId: STOP_2,
          stopName: 'School Gate',
          sequenceOrder: 2,
          scheduledOffsetMinutes: 20,
          geofenceRadiusMeters: 100,
          expectedBoardingsCount: 0,
        },
      ],
    });

    const driverJson = JSON.stringify(driverHud);
    expect(driverHud.nextStop?.stopName).toBe('Oak Corner');
    expect(driverHud.upcomingStops).toHaveLength(1);
    expect(driverJson).not.toContain('Secret Kid');
    expect(driverJson).not.toContain('Private House');

    const attendantRoster = projectAttendantRosterDto({
      tripId: TRIP_ID,
      routeId: ROUTE_ID,
      routeName: 'Morning North',
      tripStatus: 'IN_PROGRESS',
      stops: [
        { stopId: STOP_1, stopName: 'Oak Corner', sequenceOrder: 1, scheduledOffsetMinutes: 5 },
      ],
      students: [
        {
          studentId: STUDENT_A,
          studentCode: 'STU-1',
          displayName: 'Child A',
          gradeLevel: 'G3',
          pickupStopId: STOP_1,
          dropoffStopId: STOP_2,
          assignmentStatus: 'ASSIGNED',
          guardianPhone: '+254700111222',
          rfidTagHash: 'secret_rfid_hash',
        },
      ],
    });
    const attendantJson = JSON.stringify(attendantRoster);
    expect(attendantJson).not.toContain('+254700111222');
    expect(attendantJson).not.toContain('secret_rfid_hash');

    const adminRoster = projectSchoolAdminRosterDto({
      schoolId: SCHOOL_ID,
      students: [
        {
          studentId: STUDENT_A,
          studentCode: 'STU-1',
          displayName: 'Child A',
          gradeLevel: 'G3',
          isActive: true,
          consentedGuardiansCount: 1,
          rfidTagHash: 'secret_rfid_hash',
        },
      ],
    });
    expect(JSON.stringify(adminRoster)).not.toContain('secret_rfid_hash');

    const platform = projectPlatformHealthMetricsDto({
      activeSchoolsCount: 4,
      activeBusesCount: 22,
      tripsInProgressCount: 9,
      telemetryPointsLast24h: 18400,
      overspeedEventsLast7d: 3,
      panicEventsLast7d: 0,
      avgFleetSpeedKmhLast7d: 36.789,
    });
    expect(platform.avgFleetSpeedKmhLast7d).toBe(36.79);
    expect(
      computeRelativeEtaMinutes({
        distanceMeters: 20,
        currentSpeedKmh: 0,
        fallbackScheduledOffsetMinutes: 10,
      }),
    ).toBe(0);
  });
});
