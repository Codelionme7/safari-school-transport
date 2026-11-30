import { ValidationError } from '@repo/errors';
import { type HealthcheckMode, runHealthcheck } from './runner.js';

export interface HealthcheckCliArgs {
  mode: HealthcheckMode;
  envFilePath?: string;
}

export function parseHealthcheckArgs(argv: readonly string[]): HealthcheckCliArgs {
  let mode: HealthcheckMode = 'live';
  let envFilePath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;

    if (arg === '--mode=static') {
      mode = 'static';
    } else if (arg === '--mode=live') {
      mode = 'live';
    } else if (arg === '--mode') {
      const value = argv[i + 1];
      if (value !== 'static' && value !== 'live') {
        throw new ValidationError('Invalid --mode value; expected "live" or "static"');
      }
      mode = value;
      i += 1;
    } else if (arg.startsWith('--env-file=')) {
      envFilePath = arg.slice('--env-file='.length);
    } else if (arg === '--env-file') {
      const value = argv[i + 1];
      if (!value) {
        throw new ValidationError('Flag --env-file requires a file path');
      }
      envFilePath = value;
      i += 1;
    } else {
      throw new ValidationError(`Unknown healthcheck flag: ${arg}`);
    }
  }

  return { mode, envFilePath };
}

async function main(): Promise<void> {
  const args = parseHealthcheckArgs(process.argv.slice(2));
  const report = await runHealthcheck({
    mode: args.mode,
    envFilePath: args.envFilePath,
  });

  console.log(JSON.stringify(report, null, 2));
  if (report.status === 'unhealthy') {
    process.exitCode = 1;
  }
}

const isEntrypoint = process.argv[1]?.endsWith('cli.ts') || process.argv[1]?.endsWith('cli.js');
if (isEntrypoint) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
