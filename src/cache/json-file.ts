import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Undefined when the file is missing or damaged. */
export async function readJsonFile<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/**
 * Replaces the file in one step, so that another CLI never reads half of it.
 * Only for copies of something that can be loaded again: a full disk must not
 * fail the command that wanted to keep them.
 */
export async function keepJsonFile(path: string, value: unknown): Promise<void> {
  const staging = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(staging, JSON.stringify(value));
    await rename(staging, path);
  } catch {
    await rm(staging, { force: true }).catch(() => undefined);
  }
}
