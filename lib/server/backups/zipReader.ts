import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_ENTRY_SIG = 0x02014b50;
const LOCAL_HEADER_SIG = 0x04034b50;
const ZIP64_EXTRA_ID = 0x0001;

const MAX_EOCD_SEARCH = 65557; // 22-byte EOCD + max 65535-byte comment

export interface ZipEntryInfo {
    name: string;
    method: number;
    compressedSize: number;
    uncompressedSize: number;
    localHeaderOffset: number;
    isDirectory: boolean;
}

async function readExact(handle: fsp.FileHandle, buffer: Buffer, position: number): Promise<void> {
    let offset = 0;
    while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset);
        if (bytesRead === 0) {
            throw new Error('Unexpected end of zip file.');
        }
        offset += bytesRead;
    }
}

function parseZip64Extra(
    extra: Buffer,
    needUncompressed: boolean,
    needCompressed: boolean,
    needOffset: boolean,
): { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } {
    const out: { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } = {};
    let pos = 0;
    while (pos + 4 <= extra.length) {
        const id = extra.readUInt16LE(pos);
        const size = extra.readUInt16LE(pos + 2);
        pos += 4;
        if (pos + size > extra.length) break;
        if (id === ZIP64_EXTRA_ID) {
            let fieldPos = pos;
            if (needUncompressed && fieldPos + 8 <= pos + size) {
                out.uncompressedSize = Number(extra.readBigUInt64LE(fieldPos));
                fieldPos += 8;
            }
            if (needCompressed && fieldPos + 8 <= pos + size) {
                out.compressedSize = Number(extra.readBigUInt64LE(fieldPos));
                fieldPos += 8;
            }
            if (needOffset && fieldPos + 8 <= pos + size) {
                out.localHeaderOffset = Number(extra.readBigUInt64LE(fieldPos));
            }
            break;
        }
        pos += size;
    }
    return out;
}

/**
 * Pure Node.js streaming ZIP / ZIP64 reader that reads directly from the Central Directory on disk.
 * Never loads the entire zip archive into memory, so it works on multi-GB archives (including > 2 GiB
 * and > 4 GiB ZIP64 files) without Node Buffer size limits or `extract-zip` deadlocks.
 */
export class StreamingZipReader {
    private constructor(
        private readonly zipPath: string,
        private readonly entriesMap: Map<string, ZipEntryInfo>,
        public readonly entries: ZipEntryInfo[],
    ) {}

    public static async open(zipPath: string): Promise<StreamingZipReader> {
        const stat = await fsp.stat(zipPath);
        const fileSize = stat.size;
        if (fileSize < 22) {
            throw new Error('Zip file is too small to be valid.');
        }

        const handle = await fsp.open(zipPath, 'r');
        try {
            const tailSize = Math.min(fileSize, MAX_EOCD_SEARCH);
            const tailPos = fileSize - tailSize;
            const tail = Buffer.allocUnsafe(tailSize);
            await readExact(handle, tail, tailPos);

            let eocdRel = -1;
            for (let i = tail.length - 22; i >= 0; i -= 1) {
                if (tail.readUInt32LE(i) === EOCD_SIG) {
                    eocdRel = i;
                    break;
                }
            }
            if (eocdRel === -1) {
                throw new Error('End of central directory record not found.');
            }

            let totalEntries = tail.readUInt16LE(eocdRel + 10);
            let cdSize = tail.readUInt32LE(eocdRel + 12);
            let cdOffset = tail.readUInt32LE(eocdRel + 16);

            // Handle ZIP64 archives (> 4 GiB or > 65535 entries)
            if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
                const locatorRel = eocdRel - 20;
                if (locatorRel >= 0 && tail.readUInt32LE(locatorRel) === ZIP64_LOCATOR_SIG) {
                    const zip64EocdOffset = Number(tail.readBigUInt64LE(locatorRel + 8));
                    const z64 = Buffer.allocUnsafe(56);
                    await readExact(handle, z64, zip64EocdOffset);
                    if (z64.readUInt32LE(0) !== ZIP64_EOCD_SIG) {
                        throw new Error('Invalid ZIP64 end of central directory signature.');
                    }
                    totalEntries = Number(z64.readBigUInt64LE(32));
                    cdSize = Number(z64.readBigUInt64LE(40));
                    cdOffset = Number(z64.readBigUInt64LE(48));
                }
            }

            const entries: ZipEntryInfo[] = [];
            const entriesMap = new Map<string, ZipEntryInfo>();
            if (cdSize > 0 && totalEntries > 0) {
                const cdBuf = Buffer.allocUnsafe(cdSize);
                await readExact(handle, cdBuf, cdOffset);

                let pos = 0;
                for (let i = 0; i < totalEntries && pos + 46 <= cdBuf.length; i += 1) {
                    if (cdBuf.readUInt32LE(pos) !== CD_ENTRY_SIG) {
                        throw new Error('Invalid central directory entry signature.');
                    }
                    const method = cdBuf.readUInt16LE(pos + 10);
                    let compressedSize = cdBuf.readUInt32LE(pos + 20);
                    let uncompressedSize = cdBuf.readUInt32LE(pos + 24);
                    const nameLen = cdBuf.readUInt16LE(pos + 28);
                    const extraLen = cdBuf.readUInt16LE(pos + 30);
                    const commentLen = cdBuf.readUInt16LE(pos + 32);
                    let localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

                    const nameStart = pos + 46;
                    const name = cdBuf.subarray(nameStart, nameStart + nameLen).toString('utf8').replace(/\\/g, '/');
                    const extraStart = nameStart + nameLen;
                    const extra = cdBuf.subarray(extraStart, extraStart + extraLen);

                    const needUncompressed = uncompressedSize === 0xffffffff;
                    const needCompressed = compressedSize === 0xffffffff;
                    const needOffset = localHeaderOffset === 0xffffffff;
                    if (needUncompressed || needCompressed || needOffset) {
                        const z64Extra = parseZip64Extra(extra, needUncompressed, needCompressed, needOffset);
                        if (z64Extra.uncompressedSize !== undefined) uncompressedSize = z64Extra.uncompressedSize;
                        if (z64Extra.compressedSize !== undefined) compressedSize = z64Extra.compressedSize;
                        if (z64Extra.localHeaderOffset !== undefined) localHeaderOffset = z64Extra.localHeaderOffset;
                    }

                    const info: ZipEntryInfo = {
                        name,
                        method,
                        compressedSize,
                        uncompressedSize,
                        localHeaderOffset,
                        isDirectory: name.endsWith('/'),
                    };
                    entries.push(info);
                    if (!info.isDirectory) {
                        entriesMap.set(name, info);
                    }

                    pos = extraStart + extraLen + commentLen;
                }
            }

            return new StreamingZipReader(zipPath, entriesMap, entries);
        } finally {
            await handle.close();
        }
    }

    public getEntry(entryName: string): ZipEntryInfo | undefined {
        return this.entriesMap.get(entryName.replace(/\\/g, '/'));
    }

    private async getEntryDataOffset(entry: ZipEntryInfo): Promise<number> {
        const handle = await fsp.open(this.zipPath, 'r');
        try {
            const lh = Buffer.allocUnsafe(30);
            await readExact(handle, lh, entry.localHeaderOffset);
            if (lh.readUInt32LE(0) !== LOCAL_HEADER_SIG) {
                throw new Error(`Invalid local file header for "${entry.name}".`);
            }
            const nameLen = lh.readUInt16LE(26);
            const extraLen = lh.readUInt16LE(28);
            return entry.localHeaderOffset + 30 + nameLen + extraLen;
        } finally {
            await handle.close();
        }
    }

    /** Reads a single entry's uncompressed contents directly into a Buffer (zero extraction of unrelated files). */
    public async readEntryBuffer(entryName: string): Promise<Buffer | null> {
        const entry = this.getEntry(entryName);
        if (!entry) return null;
        if (entry.compressedSize === 0 && entry.uncompressedSize === 0) {
            return Buffer.alloc(0);
        }

        const dataStart = await this.getEntryDataOffset(entry);
        const handle = await fsp.open(this.zipPath, 'r');
        try {
            const compressed = Buffer.allocUnsafe(entry.compressedSize);
            await readExact(handle, compressed, dataStart);
            if (entry.method === 0) {
                return compressed;
            }
            if (entry.method === 8) {
                return inflateRawSync(compressed);
            }
            throw new Error(`Unsupported zip compression method ${entry.method} for "${entry.name}".`);
        } finally {
            await handle.close();
        }
    }

    /** Streams a single entry directly to `destPath` using constant memory. */
    public async extractEntryToFile(entry: ZipEntryInfo, destPath: string): Promise<void> {
        await fsp.mkdir(path.dirname(destPath), { recursive: true });
        if (entry.compressedSize === 0 && entry.uncompressedSize === 0) {
            await fsp.writeFile(destPath, Buffer.alloc(0));
            return;
        }

        const dataStart = await this.getEntryDataOffset(entry);
        const readStream = fs.createReadStream(this.zipPath, {
            start: dataStart,
            end: dataStart + entry.compressedSize - 1,
        });
        const writeStream = fs.createWriteStream(destPath);

        if (entry.method === 0) {
            await pipeline(readStream, writeStream);
            return;
        }
        if (entry.method === 8) {
            await pipeline(readStream, createInflateRaw(), writeStream);
            return;
        }
        readStream.destroy();
        writeStream.destroy();
        throw new Error(`Unsupported zip compression method ${entry.method} for "${entry.name}".`);
    }
}
