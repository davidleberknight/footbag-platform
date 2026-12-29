import type { MediaStorageAdapter } from '../adapters/mediaStorageAdapter';
import { logger } from '../config/logger';
import { PhotoStorageUnavailableError } from './serviceErrors';

export interface FileToStore {
  key: string;
  data: Buffer;
  /** Left out for a photo rendition, which the adapter stores as a JPEG. */
  contentType?: string;
}

/**
 * Stores every file of one upload, or none of them. One upload is several
 * files, and no database row exists yet to lead anyone to a file left behind,
 * so when one is refused the ones already stored are removed before the error
 * leaves here. The cause is logged once, here, where it is known; a caller
 * decides only what the person is shown.
 */
export async function storeUploadedFiles(storage: MediaStorageAdapter, files: FileToStore[]): Promise<void> {
  const stored: string[] = [];
  for (const file of files) {
    try {
      if (file.contentType === undefined) await storage.put(file.key, file.data);
      else await storage.put(file.key, file.data, file.contentType);
      stored.push(file.key);
    } catch (err) {
      logger.error('uploaded files could not be stored', {
        key: file.key,
        error: err instanceof Error ? err.message : String(err),
      });
      await removeStored(storage, stored);
      throw new PhotoStorageUnavailableError('Uploaded files could not be stored');
    }
  }
}

async function removeStored(storage: MediaStorageAdapter, keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  try {
    await storage.deleteMany(keys);
  } catch (err) {
    logger.error('files of a failed upload could not be removed; objects orphaned', {
      keys,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
