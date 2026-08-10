/**
 * Minimal ambient declaration for `bfj`, which ships no types.
 * Only the surface SencilloDB actually uses is described here.
 */
declare module "bfj" {
  import type { Readable } from "node:stream";

  export interface BfjOptions {
    [option: string]: unknown;
  }

  export function read(path: string, options?: BfjOptions): Promise<any>;
  export function parse(stream: Readable, options?: BfjOptions): Promise<any>;
  export function write(path: string, data: unknown, options?: BfjOptions): Promise<void>;
  export function streamify(data: unknown, options?: BfjOptions): Readable;
  export function stringify(data: unknown, options?: BfjOptions): Promise<string>;

  const bfj: {
    read: typeof read;
    parse: typeof parse;
    write: typeof write;
    streamify: typeof streamify;
    stringify: typeof stringify;
  };

  export default bfj;
}
