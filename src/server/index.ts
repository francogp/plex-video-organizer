import http from 'node:http';
import path from 'node:path';

import { loadConfig, validateMountDirectories } from './config.ts';
import { createRequestHandler } from './routes.ts';
import { JobRunner } from './services/jobRunner.ts';

const SHUTDOWN_FORCE_EXIT_MS = 3000;

async function main(): Promise<void> {
  const config = loadConfig();
  const runner = new JobRunner(config);

  const distDir = path.resolve(process.cwd(), 'dist');
  const server = http.createServer(createRequestHandler(runner, distDir));

  let shuttingDown = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    runner.handleShutdownSignal(signal);
    process.stdout.write(`Received ${signal}, shutting down...\n`);
    const forceTimer = setTimeout(() => {
      process.exit(0);
    }, SHUTDOWN_FORCE_EXIT_MS);
    forceTimer.unref();
    server.close(() => {
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => {
    onSignal('SIGTERM');
  });
  process.on('SIGINT', () => {
    onSignal('SIGINT');
  });
  process.on('uncaughtException', (err: Error) => {
    const detail = err.stack ?? err.message;
    runner.handleFatalError('Uncaught exception', detail);
    process.stderr.write(`Uncaught exception: ${detail}\n`);
    process.exit(1);
  });
  process.on('unhandledRejection', (reason: unknown) => {
    const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    runner.handleFatalError('Unhandled promise rejection', detail);
    process.stderr.write(`Unhandled promise rejection: ${detail}\n`);
    process.exit(1);
  });

  server.listen(config.appPort, '0.0.0.0', (): void => {
    process.stdout.write(
      `Plex Video Organizer listening on http://0.0.0.0:${String(config.appPort)}\n`
    );
  });

  const mountErrors = await validateMountDirectories(config);
  if (mountErrors.length > 0) {
    process.stderr.write(`Mount warnings:\n${mountErrors.join('\n')}\n`);
  }

  await runner.init(mountErrors);
  if (mountErrors.length > 0) {
    runner.logServerEvent('warn', `Mount warnings: ${mountErrors.join('; ')}`);
  }
}

void main();
