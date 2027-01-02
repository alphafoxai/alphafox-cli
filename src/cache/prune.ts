import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

const DAY_MS = 86_400_000;

/**
 * Removes downloaded versions except the newest `keep`, and what interrupted
 * downloads left behind. Every release adds tens of megabytes, and nothing
 * else deletes them. Files in use on Windows stay until the next time.
 */
export async function pruneVersions(
  directory: string,
  isVersion: RegExp,
  keep: number
): Promise<void> {
  const names = await readdir(directory).catch((): string[] => []);
  const entries = await Promise.all(
    names.map(async (name) => ({
      path: join(directory, name),
      version: isVersion.test(name),
      abandoned: name.endsWith(".tmp"),
      changed: await stat(join(directory, name)).then(
        (info) => info.mtimeMs,
        () => 0
      ),
    }))
  );
  const old = entries
    .filter((entry) => entry.version)
    .sort((left, right) => right.changed - left.changed)
    .slice(keep);
  const abandoned = entries.filter(
    (entry) => entry.abandoned && entry.changed < Date.now() - DAY_MS
  );
  for (const { path } of [...old, ...abandoned]) {
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
}
