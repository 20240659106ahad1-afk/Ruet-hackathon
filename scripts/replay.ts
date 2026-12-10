/**
 * CLI: replay a night file against the in-process app or a deployed URL.
 *
 *   npx tsx scripts/replay.ts
 *   npx tsx scripts/replay.ts --url https://your-host
 *   npx tsx scripts/replay.ts --file path/to/night.json
 */

import { formatResult, loadNight, replayNight, replayNightOverHttp } from './replay-lib';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const urlIndex = args.indexOf('--url');
  const url = urlIndex !== -1 ? args[urlIndex + 1] : undefined;
  const fileIndex = args.indexOf('--file');
  const file = fileIndex !== -1 ? args[fileIndex + 1] : undefined;

  const night = loadNight(file);
  const result = url
    ? await replayNightOverHttp(url, night)
    : await replayNight(night);

  console.log(formatResult(night, result));
  process.exit(result.failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
