import { dirname } from "node:path";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { CorruptDataError } from "../errors.js";

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

/**
 * Reads a json file, transparently gunzipping it. Parse and decompression errors
 * become CorruptDataError with the affected path.
 */
export const readJson = async (
  file: string,
  compression: boolean,
): Promise<any> => {
  try {
    const bytes = await readFile(file);
    const json = compression
      ? (await gunzip(bytes)).toString("utf8")
      : bytes.toString("utf8");
    return JSON.parse(json);
  } catch (error) {
    if (error instanceof CorruptDataError) throw error;
    throw new CorruptDataError(file, error);
  }
};

/**
 * Writes a json file atomically: a unique temporary file is flushed before it
 * is renamed, and failed writes clean up their temporary path.
 */
export const writeJson = async (
  file: string,
  data: unknown,
  compression: boolean,
): Promise<void> => {
  const tempFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    const json = JSON.stringify(data);
    const payload = compression ? await gzip(json) : Buffer.from(json);
    const handle = await open(tempFile, "wx");
    try {
      await handle.writeFile(payload);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    await unlink(tempFile).catch(() => undefined);
    throw error;
  }
  await rename(tempFile, file);
  // Persist the directory entry as well as the file contents where supported.
  try {
    const directory = await open(dirname(file), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch {
    // Some platforms do not allow fsync on directory handles.
  }
};

export const removeFile = async (file: string): Promise<void> => {
  await unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
};
