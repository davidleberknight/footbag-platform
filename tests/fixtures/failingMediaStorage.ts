/**
 * Photo storage that stops answering partway through one photo, for the suites
 * that check what a person is told and what is left behind. A photo is stored
 * as two files, so the first is kept and the second refused: an upload that
 * does not clean up after itself leaves the first one in the returned list.
 */
import type { MediaStorageAdapter } from '../../src/adapters/mediaStorageAdapter';

/** The one operator line a storage failure writes, for `expectLoggedError`. */
export const STORAGE_FAILURE_LOG = 'uploaded files could not be stored';

export async function whileStorageRefuses<T>(run: () => Promise<T>): Promise<{ result: T; stored: string[]; left: string[] }> {
  const mod = await import('../../src/adapters/mediaStorageAdapter');
  const real = mod.getMediaStorageAdapter();
  const stored: string[] = [];
  const held = new Set<string>();
  const adapter: MediaStorageAdapter = {
    ...real,
    async put(key) {
      if (stored.length % 2 === 1) throw new Error('storage is not answering');
      stored.push(key);
      held.add(key);
    },
    async deleteMany(keys) {
      for (const key of keys) held.delete(key);
    },
  };
  mod.setMediaStorageAdapterForTests(adapter);
  try {
    return { result: await run(), stored, left: [...held] };
  } finally {
    mod.setMediaStorageAdapterForTests(real);
  }
}
