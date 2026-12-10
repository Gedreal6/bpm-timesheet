// zstd 解压 helper：node:zlib 命名空间导入（zstdDecompressSync 在 zlib 命名空间上）
import * as zlibNs from 'node:zlib';
export const zlib = zlibNs;
