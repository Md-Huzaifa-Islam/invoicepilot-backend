import { config } from '../config.js';
import { HttpError } from './http.js';

export async function readUpload(file: File): Promise<Buffer> {
  const limit = config().MAX_UPLOAD_MB * 1024 * 1024;
  if (file.size > limit)
    throw new HttpError(413, 'TOO_LARGE', `Files must be under ${config().MAX_UPLOAD_MB} MB`);
  if (file.size === 0)
    throw new HttpError(400, 'EMPTY_FILE', `${file.name || 'The file'} is empty`);
  return Buffer.from(await file.arrayBuffer());
}
