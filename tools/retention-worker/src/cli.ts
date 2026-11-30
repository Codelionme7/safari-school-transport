import { loadConfig } from '@repo/config';
import {
  type DataSubjectType,
  anonymizeDataSubject,
  closeDatabasePool,
  createDatabasePool,
  runTelemetryRetentionJob,
} from '@repo/db';
import { ValidationError } from '@repo/errors';
import { createLogger } from '@repo/logger';
import { UuidSchema } from '@repo/types';

export interface RetentionCommandArgs {
  readonly command: 'retention';
  readonly retentionDays: number;
  readonly overspeedThresholdKmh?: number;
  readonly dryRun: boolean;
  readonly envFilePath?: string;
}

export interface AnonymizeCommandArgs {
  readonly command: 'anonymize';
  readonly schoolId: string;
  readonly subjectType: DataSubjectType;
  readonly subjectId: string;
  readonly actorUserId: string;
  readonly actorRole: 'SCHOOL_ADMIN' | 'PLATFORM_ADMIN';
  readonly reason: string;
  readonly envFilePath?: string;
}

export interface HelpCommandArgs {
  readonly command: 'help';
}

export type WorkerCliArgs = RetentionCommandArgs | AnonymizeCommandArgs | HelpCommandArgs;

function readFlagValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new ValidationError(`Flag ${flag} requires a value`);
  }
  return value;
}

export function parseWorkerArgs(argv: readonly string[]): WorkerCliArgs {
  const first = argv[0];
  if (!first || first === '--help' || first === '-h') {
    return { command: 'help' };
  }

  if (first === 'retention') {
    let retentionDays = 30;
    let overspeedThresholdKmh: number | undefined;
    let dryRun = false;
    let envFilePath: string | undefined;

    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i];
      if (!arg) continue;

      switch (arg) {
        case '--help':
        case '-h':
          return { command: 'help' };
        case '--dry-run':
          dryRun = true;
          break;
        case '--retention-days':
          retentionDays = Number(readFlagValue(argv, i, arg));
          i += 1;
          break;
        case '--overspeed-kmh':
          overspeedThresholdKmh = Number(readFlagValue(argv, i, arg));
          i += 1;
          break;
        case '--env-file':
          envFilePath = readFlagValue(argv, i, arg);
          i += 1;
          break;
        default:
          throw new ValidationError(`Unknown retention flag: ${arg}`);
      }
    }

    return {
      command: 'retention',
      retentionDays,
      overspeedThresholdKmh,
      dryRun,
      envFilePath,
    };
  }

  if (first === 'anonymize') {
    let schoolId: string | undefined;
    let subjectType: DataSubjectType | undefined;
    let subjectId: string | undefined;
    let actorUserId: string | undefined;
    let actorRole: 'SCHOOL_ADMIN' | 'PLATFORM_ADMIN' = 'SCHOOL_ADMIN';
    let reason: string | undefined;
    let envFilePath: string | undefined;

    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i];
      if (!arg) continue;

      switch (arg) {
        case '--help':
        case '-h':
          return { command: 'help' };
        case '--school-id':
          schoolId = UuidSchema.parse(readFlagValue(argv, i, arg));
          i += 1;
          break;
        case '--subject-type': {
          const val = readFlagValue(argv, i, arg);
          if (val !== 'STUDENT' && val !== 'USER') {
            throw new ValidationError('--subject-type must be "STUDENT" or "USER"');
          }
          subjectType = val;
          i += 1;
          break;
        }
        case '--subject-id':
          subjectId = UuidSchema.parse(readFlagValue(argv, i, arg));
          i += 1;
          break;
        case '--actor-id':
          actorUserId = UuidSchema.parse(readFlagValue(argv, i, arg));
          i += 1;
          break;
        case '--actor-role': {
          const val = readFlagValue(argv, i, arg);
          if (val !== 'SCHOOL_ADMIN' && val !== 'PLATFORM_ADMIN') {
            throw new ValidationError('--actor-role must be "SCHOOL_ADMIN" or "PLATFORM_ADMIN"');
          }
          actorRole = val;
          i += 1;
          break;
        }
        case '--reason':
          reason = readFlagValue(argv, i, arg);
          i += 1;
          break;
        case '--env-file':
          envFilePath = readFlagValue(argv, i, arg);
          i += 1;
          break;
        default:
          throw new ValidationError(`Unknown anonymize flag: ${arg}`);
      }
    }

    if (!schoolId || !subjectType || !subjectId || !actorUserId || !reason) {
      throw new ValidationError(
        'anonymize requires --school-id, --subject-type, --subject-id, --actor-id, and --reason',
      );
    }

    return {
      command: 'anonymize',
      schoolId,
      subjectType,
      subjectId,
      actorUserId,
      actorRole,
      reason,
      envFilePath,
    };
  }

  throw new ValidationError(`Unknown subcommand "${first}"; expected "retention" or "anonymize"`);
}

function printHelp(): void {
  console.log(
    [
      'Safari School Transport — Retention & Privacy Worker',
      '',
      'Usage:',
      '  tsx src/cli.ts retention [--retention-days 30] [--overspeed-kmh 80] [--dry-run] [--env-file .env]',
      '  tsx src/cli.ts anonymize --school-id <uuid> --subject-type <STUDENT|USER> --subject-id <uuid> --actor-id <uuid> --reason "<text>" [--actor-role SCHOOL_ADMIN|PLATFORM_ADMIN]',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const args = parseWorkerArgs(process.argv.slice(2));
  if (args.command === 'help') {
    printHelp();
    return;
  }

  const config = loadConfig({ envFilePath: args.envFilePath });
  const logger = createLogger({
    service: 'retention-worker',
    version: config.app.serviceVersion,
    env: config.app.env,
    level: config.app.logLevel,
    pretty: config.app.logPretty,
  });

  const pool = createDatabasePool(config.database, { applicationName: 'safari-retention-worker' });
  try {
    if (args.command === 'retention') {
      const summary = await runTelemetryRetentionJob({
        pool,
        retentionDays: args.retentionDays,
        overspeedThresholdKmh: args.overspeedThresholdKmh ?? config.telemetry.maxSpeedKmh,
        dryRun: args.dryRun,
        logger,
      });
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    const result = await anonymizeDataSubject({
      pool,
      schoolId: args.schoolId,
      subjectType: args.subjectType,
      subjectId: args.subjectId,
      actorUserId: args.actorUserId,
      actorRole: args.actorRole,
      reason: args.reason,
      logger,
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await closeDatabasePool(pool);
  }
}

const isEntrypoint = process.argv[1]?.endsWith('cli.ts') || process.argv[1]?.endsWith('cli.js');
if (isEntrypoint) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
