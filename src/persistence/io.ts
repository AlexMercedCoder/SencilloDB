import { createReadStream, createWriteStream } from "node:fs";
import { rename, unlink } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import bfj from "bfj";
import { CorruptDataError } from "../errors.js";

/**
 * Reads a json file, transparently gunzipping it. Errors from any stage of the
 * pipeline reject the returned promise — a corrupt or truncated file must never
 * leave the caller waiting forever.
 */
export const readJson = async (file: string, compression: boolean): Promise<any> => {
  try {
    if (!compression) return await bfj.read(file);

    const source = createReadStream(file);
    const gunzip = zlib.createGunzip();
    const stream = source.pipe(gunzip);

    const failure = new Promise<never>((_resolve, reject) => {
      source.once("error", reject);
      gunzip.once("error", reject);
    });

    return await Promise.race([bfj.parse(stream), failure]);
  } catch (error) {
    if (error instanceof CorruptDataError) throw error;
    throw new CorruptDataError(file, error);
  }
};

/**
 * Writes a json file atomically: temp file first, then rename. `pipeline`
 * propagates errors across the streamify → gzip → write chain, so a failure
 * rejects instead of hanging (and the temp file is cleaned up).
 */
export const writeJson = async (file: string, data: unknown, compression: boolean): Promise<void> => {
  const tempFile = `${file}.tmp`;
  try {
    if (compression) {
      await pipeline(bfj.streamify(data), zlib.createGzip(), createWriteStream(tempFile));
    } else {
      await bfj.write(tempFile, data);
    }
  } catch (error) {
    await unlink(tempFile).catch(() => undefined);
    throw error;
  }
  await rename(tempFile, file);
};

export const removeFile = async (file: string): Promise<void> => {
  await unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
};
