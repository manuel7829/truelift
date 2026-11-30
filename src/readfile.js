// Reads a transcript as text. Codex CLI may store rollouts zstd-compressed (*.jsonl.zst).
import fs from 'node:fs';
import zlib from 'node:zlib';

export class UnsupportedCompression extends Error {}

export function readText(file) {
  const buf = fs.readFileSync(file);
  if (!file.endsWith('.zst')) return buf.toString('utf8');
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new UnsupportedCompression(`${file} is zstd-compressed; reading it needs Node.js 22.15 or newer (you have ${process.version})`);
  }
  return zlib.zstdDecompressSync(buf).toString('utf8');
}
