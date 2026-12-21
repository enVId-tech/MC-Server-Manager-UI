import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, crc32 as zlibCrc32, deflateRawSync, inflateRawSync } from 'node:zlib';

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
    flags: number;
    modTime: number;
    modDate: number;
    crc32: number;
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
                    const flags = cdBuf.readUInt16LE(pos + 8);
                    const method = cdBuf.readUInt16LE(pos + 10);
                    const modTime = cdBuf.readUInt16LE(pos + 12);
                    const modDate = cdBuf.readUInt16LE(pos + 14);
                    const crc32 = cdBuf.readUInt32LE(pos + 16);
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
                        flags,
                        modTime,
                        modDate,
                        crc32,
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

    public async getEntryDataOffset(entry: ZipEntryInfo): Promise<number> {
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

    /** Creates a read stream over the entry's raw (already-compressed) bytes for zero-recompression copying. */
    public async createRawEntryStream(entry: ZipEntryInfo): Promise<fs.ReadStream> {
        const dataStart = await this.getEntryDataOffset(entry);
        return fs.createReadStream(this.zipPath, {
            start: dataStart,
            end: dataStart + entry.compressedSize - 1,
        });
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

const UINT32_MAX = 0xffffffff;
const UINT16_MAX = 0xffff;
const UTF8_FLAG = 0x0800;

interface WrittenCdEntry {
    nameBuf: Buffer;
    method: number;
    flags: number;
    modTime: number;
    modDate: number;
    crc32: number;
    compressedSize: number;
    uncompressedSize: number;
    localHeaderOffset: number;
}

/**
 * Pure Node.js streaming ZIP / ZIP64 writer that supports raw-copying already-compressed entries
 * straight from a `StreamingZipReader` (zero inflate, zero deflate, zero CRC recomputation, ~64 KB RAM).
 */
export class StreamingZipWriter {
    private readonly cdEntries: WrittenCdEntry[] = [];
    private offset = 0;

    private constructor(private readonly handle: fsp.FileHandle) {}

    public static async open(outPath: string): Promise<StreamingZipWriter> {
        await fsp.mkdir(path.dirname(outPath), { recursive: true });
        const handle = await fsp.open(outPath, 'w');
        return new StreamingZipWriter(handle);
    }

    private async writeAll(buf: Buffer): Promise<void> {
        let written = 0;
        while (written < buf.length) {
            const res = await this.handle.write(buf, written, buf.length - written, this.offset + written);
            written += res.bytesWritten;
        }
        this.offset += buf.length;
    }

    private async writeLocalHeader(
        nameBuf: Buffer,
        method: number,
        flags: number,
        modTime: number,
        modDate: number,
        crc32: number,
        compressedSize: number,
        uncompressedSize: number,
    ): Promise<number> {
        const localHeaderOffset = this.offset;
        const needZip64 = compressedSize >= UINT32_MAX || uncompressedSize >= UINT32_MAX;
        const extra = needZip64 ? Buffer.allocUnsafe(20) : Buffer.alloc(0);
        if (needZip64) {
            extra.writeUInt16LE(ZIP64_EXTRA_ID, 0);
            extra.writeUInt16LE(16, 2);
            extra.writeBigUInt64LE(BigInt(uncompressedSize), 4);
            extra.writeBigUInt64LE(BigInt(compressedSize), 12);
        }

        const lh = Buffer.allocUnsafe(30);
        lh.writeUInt32LE(LOCAL_HEADER_SIG, 0);
        lh.writeUInt16LE(needZip64 ? 45 : 20, 4);
        lh.writeUInt16LE(flags, 6);
        lh.writeUInt16LE(method, 8);
        lh.writeUInt16LE(modTime, 10);
        lh.writeUInt16LE(modDate, 12);
        lh.writeUInt32LE(crc32 >>> 0, 14);
        lh.writeUInt32LE(needZip64 ? UINT32_MAX : compressedSize, 18);
        lh.writeUInt32LE(needZip64 ? UINT32_MAX : uncompressedSize, 22);
        lh.writeUInt16LE(nameBuf.length, 26);
        lh.writeUInt16LE(extra.length, 28);

        await this.writeAll(lh);
        await this.writeAll(nameBuf);
        if (extra.length > 0) await this.writeAll(extra);
        return localHeaderOffset;
    }

    /** Copies an already-compressed entry verbatim from `reader` (no inflate/deflate/CRC work). */
    public async copyRawEntry(reader: StreamingZipReader, entry: ZipEntryInfo, entryName: string = entry.name): Promise<void> {
        const nameBuf = Buffer.from(entryName.replace(/\\/g, '/'), 'utf8');
        // Clear data descriptor bit (bit 3) since we write exact sizes & crc32 directly in the Local File Header
        const flags = (entry.flags & ~0x0008) | UTF8_FLAG;
        const localHeaderOffset = await this.writeLocalHeader(
            nameBuf,
            entry.method,
            flags,
            entry.modTime,
            entry.modDate,
            entry.crc32,
            entry.compressedSize,
            entry.uncompressedSize,
        );

        if (entry.compressedSize > 0) {
            const rawStream = await reader.createRawEntryStream(entry);
            for await (const chunk of rawStream) {
                await this.writeAll(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
            }
        }

        this.cdEntries.push({
            nameBuf,
            method: entry.method,
            flags,
            modTime: entry.modTime,
            modDate: entry.modDate,
            crc32: entry.crc32,
            compressedSize: entry.compressedSize,
            uncompressedSize: entry.uncompressedSize,
            localHeaderOffset,
        });
    }

    /** Deflates and writes a plain Buffer entry (used for reconstructed binary-diff files). */
    public async addBuffer(entryName: string, data: Buffer): Promise<void> {
        const nameBuf = Buffer.from(entryName.replace(/\\/g, '/'), 'utf8');
        const crc = zlibCrc32(data) >>> 0;
        const compressed = data.length > 0 ? deflateRawSync(data, { level: 6 }) : Buffer.alloc(0);
        const method = compressed.length > 0 && compressed.length < data.length ? 8 : 0;
        const payload = method === 8 ? compressed : data;
        const localHeaderOffset = await this.writeLocalHeader(
            nameBuf,
            method,
            UTF8_FLAG,
            0,
            0x0021, // 1980-01-01
            crc,
            payload.length,
            data.length,
        );
        if (payload.length > 0) {
            await this.writeAll(payload);
        }

        this.cdEntries.push({
            nameBuf,
            method,
            flags: UTF8_FLAG,
            modTime: 0,
            modDate: 0x0021,
            crc32: crc,
            compressedSize: payload.length,
            uncompressedSize: data.length,
            localHeaderOffset,
        });
    }

    /** Writes Central Directory (+ ZIP64 records if needed) and closes the output file, returning total zip bytes. */
    public async finalize(): Promise<number> {
        const cdStart = this.offset;
        for (const item of this.cdEntries) {
            const needUncompressed = item.uncompressedSize >= UINT32_MAX;
            const needCompressed = item.compressedSize >= UINT32_MAX;
            const needOffset = item.localHeaderOffset >= UINT32_MAX;
            const extraLen = (needUncompressed ? 8 : 0) + (needCompressed ? 8 : 0) + (needOffset ? 8 : 0);
            const extra = extraLen > 0 ? Buffer.allocUnsafe(4 + extraLen) : Buffer.alloc(0);
            if (extraLen > 0) {
                extra.writeUInt16LE(ZIP64_EXTRA_ID, 0);
                extra.writeUInt16LE(extraLen, 2);
                let p = 4;
                if (needUncompressed) { extra.writeBigUInt64LE(BigInt(item.uncompressedSize), p); p += 8; }
                if (needCompressed) { extra.writeBigUInt64LE(BigInt(item.compressedSize), p); p += 8; }
                if (needOffset) { extra.writeBigUInt64LE(BigInt(item.localHeaderOffset), p); }
            }

            const cd = Buffer.allocUnsafe(46);
            cd.writeUInt32LE(CD_ENTRY_SIG, 0);
            cd.writeUInt16LE(extraLen > 0 ? 45 : 20, 4); // version made by
            cd.writeUInt16LE(extraLen > 0 ? 45 : 20, 6); // version needed
            cd.writeUInt16LE(item.flags, 8);
            cd.writeUInt16LE(item.method, 10);
            cd.writeUInt16LE(item.modTime, 12);
            cd.writeUInt16LE(item.modDate, 14);
            cd.writeUInt32LE(item.crc32 >>> 0, 16);
            cd.writeUInt32LE(needCompressed ? UINT32_MAX : item.compressedSize, 20);
            cd.writeUInt32LE(needUncompressed ? UINT32_MAX : item.uncompressedSize, 24);
            cd.writeUInt16LE(item.nameBuf.length, 28);
            cd.writeUInt16LE(extra.length, 30);
            cd.writeUInt16LE(0, 32); // comment length
            cd.writeUInt16LE(0, 34); // disk number start
            cd.writeUInt16LE(0, 36); // internal attrs
            cd.writeUInt32LE(0, 38); // external attrs
            cd.writeUInt32LE(needOffset ? UINT32_MAX : item.localHeaderOffset, 42);

            await this.writeAll(cd);
            await this.writeAll(item.nameBuf);
            if (extra.length > 0) await this.writeAll(extra);
        }

        const cdSize = this.offset - cdStart;
        const count = this.cdEntries.length;
        const needZip64 = count >= UINT16_MAX || cdSize >= UINT32_MAX || cdStart >= UINT32_MAX;

        if (needZip64) {
            const z64Start = this.offset;
            const z64 = Buffer.allocUnsafe(56);
            z64.writeUInt32LE(ZIP64_EOCD_SIG, 0);
            z64.writeBigUInt64LE(BigInt(44), 4);
            z64.writeUInt16LE(45, 12);
            z64.writeUInt16LE(45, 14);
            z64.writeUInt32LE(0, 16);
            z64.writeUInt32LE(0, 20);
            z64.writeBigUInt64LE(BigInt(count), 24);
            z64.writeBigUInt64LE(BigInt(count), 32);
            z64.writeBigUInt64LE(BigInt(cdSize), 40);
            z64.writeBigUInt64LE(BigInt(cdStart), 48);
            await this.writeAll(z64);

            const loc = Buffer.allocUnsafe(20);
            loc.writeUInt32LE(ZIP64_LOCATOR_SIG, 0);
            loc.writeUInt32LE(0, 4);
            loc.writeBigUInt64LE(BigInt(z64Start), 8);
            loc.writeUInt32LE(1, 16);
            await this.writeAll(loc);
        }

        const eocd = Buffer.allocUnsafe(22);
        eocd.writeUInt32LE(EOCD_SIG, 0);
        eocd.writeUInt16LE(0, 4);
        eocd.writeUInt16LE(0, 6);
        eocd.writeUInt16LE(needZip64 ? UINT16_MAX : count, 8);
        eocd.writeUInt16LE(needZip64 ? UINT16_MAX : count, 10);
        eocd.writeUInt32LE(needZip64 ? UINT32_MAX : cdSize, 12);
        eocd.writeUInt32LE(needZip64 ? UINT32_MAX : cdStart, 16);
        eocd.writeUInt16LE(0, 20);
        await this.writeAll(eocd);

        await this.handle.close();
        return this.offset;
    }

    public async abort(): Promise<void> {
        await this.handle.close().catch(() => undefined);
    }
}
