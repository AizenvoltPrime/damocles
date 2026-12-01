import { homedir } from "node:os";
import { join } from "node:path";

/** The folder the voice runtime is installed in: its Python, its virtualenv and its models. */
export const DEFAULT_RUNTIME_DIR: string = join(homedir(), ".damocles", "voice");
