// What the Linux cases of local.test.ts run in a container, bundled whole: `node entry.cjs <step>...` on $HOME/.damocles, one
// `<step> <JSON>` line per step.
import { createInProcessLauncher } from '../../process-launcher/in-process';
import { installProcessLauncher } from '../../process-launcher';
import { checkDamoclesHome, ensurePrivateDamoclesHome, privatizeHome, quarantineHome } from '..';

const log = (line: string): void => void process.stderr.write(`${line}\n`);
const STEPS: Readonly<Record<string, () => Promise<unknown>>> = {
  ensure: () => ensurePrivateDamoclesHome({ log }),
  check: () => checkDamoclesHome({ log }),
  privatize: () => privatizeHome({ log }),
  quarantine: () => quarantineHome({ log }),
};

async function main(): Promise<void> {
  installProcessLauncher(createInProcessLauncher());
  for (const step of process.argv.slice(2)) process.stdout.write(`${step} ${JSON.stringify((await STEPS[step]!()) ?? null)}\n`);
}

main().then(() => process.exit(0), (err: unknown) => {
  log(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
