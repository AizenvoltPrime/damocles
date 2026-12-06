// The imported notice bars the user dismissed with Got it, per (authority, artifact), under userData, so each shows once.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { jsonConfigWritesSettled, writeJsonConfig } from '../../../core/config/json-config-write';
import { isArtifactId } from '../../../shared/types/artifacts';

const SCHEMA_VERSION = 1;
export const IMPORTED_NOTICES_FILE = 'artifact-imported-notices.json';
// an authority key ('local', 'ssh:<host>', …) longer than this is never recorded, so its notice shows again next launch
const MAX_AUTHORITY_CHARS = 512;
// the newest dismissals kept; an older one's notice may show once more
export const MAX_IMPORTED_NOTICES = 1000;

interface Dismissed {
  readonly authority: string;
  readonly artifactId: string;
}

const keyOf = (authority: string, artifactId: string): string => `${authority}\n${artifactId}`;

function parseDismissed(raw: unknown): Dismissed | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const { authority, artifactId } = raw as Record<string, unknown>;
  if (typeof authority !== 'string' || authority.length === 0 || authority.length > MAX_AUTHORITY_CHARS || !isArtifactId(artifactId)) return undefined;
  return { authority, artifactId };
}

export class ImportedNotices {
  private readonly filePath: string;
  private readonly log: (line: string) => void;
  private dismissed: readonly Dismissed[] = [];
  private keys: ReadonlySet<string> | undefined;
  private readonly loading: Promise<void>;

  /** Reads the file in the background; `loaded` runs once `has` knows every dismissal. */
  constructor(userDataDir: string, log: (line: string) => void, loaded: () => void) {
    this.filePath = path.join(userDataDir, IMPORTED_NOTICES_FILE);
    this.log = log;
    this.loading = this.read().then((dismissed) => {
      this.set(dismissed);
      loaded();
    });
  }

  /** Whether the user dismissed the artifact's notice; undefined until the file was read. */
  has(authority: string, artifactId: string): boolean | undefined {
    return this.keys?.has(keyOf(authority, artifactId));
  }

  /** Records a Got it; memory changes only once the write landed. Never rejects. */
  async dismiss(authority: string, artifactId: string): Promise<void> {
    await this.loading;
    const record = parseDismissed({ authority, artifactId });
    if (!record || this.has(authority, artifactId)) return;
    let next = this.dismissed;
    try {
      await writeJsonConfig(this.filePath, () => {
        next = [...this.dismissed, record].slice(-MAX_IMPORTED_NOTICES);
        return `${JSON.stringify({ version: SCHEMA_VERSION, dismissed: next }, null, 2)}\n`;
      });
    } catch (err) {
      this.log(`[artifacts] failed to write ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.set(next);
  }

  /** Settles once every write to the file has landed or failed; a quit awaits it. */
  flush(): Promise<void> {
    return jsonConfigWritesSettled(this.filePath);
  }

  // A missing or unreadable file dismisses nothing; the next Got it rewrites it.
  private async read(): Promise<Dismissed[]> {
    let text: string;
    try {
      text = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`[artifacts] ignoring ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
    try {
      const parsed = JSON.parse(text) as { version?: unknown; dismissed?: unknown };
      if (parsed?.version !== SCHEMA_VERSION || !Array.isArray(parsed.dismissed)) throw new Error('unknown schema');
      return (parsed.dismissed as unknown[]).flatMap((raw) => parseDismissed(raw) ?? []).slice(-MAX_IMPORTED_NOTICES);
    } catch (err) {
      this.log(`[artifacts] ignoring ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  private set(dismissed: readonly Dismissed[]): void {
    this.dismissed = dismissed;
    this.keys = new Set(dismissed.map((entry) => keyOf(entry.authority, entry.artifactId)));
  }
}
