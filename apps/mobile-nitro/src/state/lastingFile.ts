/** Fork: files of the fork that the system must not empty. */
import { t3Platform } from "../platform/native.ts";

/**
 * Reads the documents file `name`. Earlier builds kept it in the cache directory, which the system
 * can purge, so what is still there moves over once.
 */
export async function readLastingFile(name: string): Promise<string | undefined> {
  const platform = t3Platform();
  const text = await platform.readDocumentFile(name);
  if (text !== undefined) return text;
  const cached = await platform.readCacheFile(name);
  if (cached === undefined) return undefined;
  await platform.writeDocumentFile(name, cached);
  await platform.removeCacheFiles(name);
  return cached;
}
