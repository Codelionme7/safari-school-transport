import { ValidationError } from '@repo/errors';
import { describe, expect, it } from 'vitest';
import { parseWorkerArgs } from '../src/index.js';

const SCHOOL_ID = '11111111-1111-4111-8111-111111111111';
const SUBJECT_ID = '22222222-2222-4222-8222-222222222222';
const ACTOR_ID = '33333333-3333-4333-8333-333333333333';

describe('@repo/retention-worker CLI parsing', () => {
  it('parses retention subcommand flags', () => {
    expect(
      parseWorkerArgs([
        'retention',
        '--retention-days',
        '30',
        '--overspeed-kmh',
        '90',
        '--dry-run',
      ]),
    ).toEqual({
      command: 'retention',
      retentionDays: 30,
      overspeedThresholdKmh: 90,
      dryRun: true,
      envFilePath: undefined,
    });
  });

  it('parses anonymize subcommand flags and rejects missing required options', () => {
    expect(
      parseWorkerArgs([
        'anonymize',
        '--school-id',
        SCHOOL_ID,
        '--subject-type',
        'STUDENT',
        '--subject-id',
        SUBJECT_ID,
        '--actor-id',
        ACTOR_ID,
        '--reason',
        'Privacy deletion request',
      ]),
    ).toEqual({
      command: 'anonymize',
      schoolId: SCHOOL_ID,
      subjectType: 'STUDENT',
      subjectId: SUBJECT_ID,
      actorUserId: ACTOR_ID,
      actorRole: 'SCHOOL_ADMIN',
      reason: 'Privacy deletion request',
      envFilePath: undefined,
    });

    expect(() => parseWorkerArgs(['anonymize', '--school-id', SCHOOL_ID])).toThrow(ValidationError);
    expect(() => parseWorkerArgs(['unknown'])).toThrow(ValidationError);
  });
});
