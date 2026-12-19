/**
 * NX16 (Next.js 16) re-pin support — NOT a spec (no .spec suffix): imported by frozen-file pin specs.
 *
 * The Next 16 migration changed frozen route files in exactly one mechanical way: each handler signature
 *   { params }: { params: X }            became   { params: paramsPromise }: { params: Promise<X> }
 * and the line `const params = await paramsPromise;` was added to the handler body. `reverseNx16AsyncParams`
 * undoes exactly that. A re-pinned frozen file is accepted only if reversing the migration reproduces the
 * PREVIOUS pin byte for byte: the migration is then provably the only change, and the old pin stays live.
 */
import { createHash } from "node:crypto";

export function reverseNx16AsyncParams(src: string): string {
  return src
    .replace(/\{ params: paramsPromise \}: \{ params: Promise<(\{[^{}]*\})> \}/g, "{ params }: { params: $1 }")
    .replace(/\n[ \t]*const params = await paramsPromise;(?=\n)/g, "");
}

export const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
export const gitBlobSha1 = (b: Buffer): string =>
  createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest("hex");
