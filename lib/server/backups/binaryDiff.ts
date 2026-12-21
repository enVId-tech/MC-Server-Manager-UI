import crypto from 'node:crypto';

/**
 * Compact binary delta patch format (`MCDP` v1):
 *   Header (53 bytes):
 *     - Magic:      4 bytes  ('M', 'C', 'D', 'P')
 *     - Version:    1 byte   (0x01)
 *     - SourceSize: 8 bytes  (uint64 LE)
 *     - TargetSize: 8 bytes  (uint64 LE)
 *     - TargetHash: 32 bytes (SHA-256 of expected reconstructed target)
 *   Operations:
 *     - OP_COPY   (0x01): offset (uint64 LE), length (uint32 LE)
 *     - OP_INSERT (0x02): length (uint32 LE), raw bytes (length)
 */
const MAGIC = Buffer.from('MCDP', 'ascii');
const VERSION = 1;
const HEADER_SIZE = 4 + 1 + 8 + 8 + 32;
const OP_COPY = 0x01;
const OP_INSERT = 0x02;

/** Block size for indexing the source file (1 KB catches sub-sector edits inside 4 KB Minecraft .mca regions). */
const INDEX_BLOCK = 1024;
/** Shorter runs than this are cheaper to keep inline inside OP_INSERT. */
const MIN_COPY_MATCH = 32;
/** Cap per-hash bucket size so sparse/zero-filled Minecraft region files stay O(n). */
const MAX_BUCKET = 8;

function sha256(buf: Buffer): Buffer {
    return crypto.createHash('sha256').update(buf).digest();
}

function fnv1aBlock(buf: Buffer, offset: number, len: number): number {
    let hash = 0x811c9dc5;
    const end = offset + len;
    for (let i = offset; i < end; i += 1) {
        hash ^= buf[i];
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
}

function indexSource(source: Buffer): Map<number, number[]> {
    const map = new Map<number, number[]>();
    const limit = source.length - INDEX_BLOCK;
    for (let pos = 0; pos <= limit; pos += INDEX_BLOCK) {
        const key = fnv1aBlock(source, pos, INDEX_BLOCK);
        let bucket = map.get(key);
        if (!bucket) {
            bucket = [pos];
            map.set(key, bucket);
        } else if (bucket.length < MAX_BUCKET) {
            bucket.push(pos);
        }
    }
    return map;
}

function extendMatch(source: Buffer, sPos: number, target: Buffer, tPos: number): number {
    const maxLen = Math.min(source.length - sPos, target.length - tPos);
    let len = 0;
    // Fast word-sized comparison when aligned / within bounds
    while (len + 8 <= maxLen && source.readBigUInt64LE(sPos + len) === target.readBigUInt64LE(tPos + len)) {
        len += 8;
    }
    while (len < maxLen && source[sPos + len] === target[tPos + len]) {
        len += 1;
    }
    return len;
}

/**
 * Generates an MCDP v1 binary patch transforming `source` into `target`.
 * Unchanged regions (even when shifted by insertions/deletions) become tiny COPY instructions.
 */
export function createBinaryPatch(source: Buffer, target: Buffer): Buffer {
    const header = Buffer.allocUnsafe(HEADER_SIZE);
    MAGIC.copy(header, 0);
    header[4] = VERSION;
    header.writeBigUInt64LE(BigInt(source.length), 5);
    header.writeBigUInt64LE(BigInt(target.length), 13);
    sha256(target).copy(header, 21);

    if (target.length === 0) {
        return header;
    }

    const index = source.length >= INDEX_BLOCK ? indexSource(source) : null;
    const parts: Buffer[] = [header];

    let pendingInsertStart = -1;
    let pendingInsertLen = 0;
    let lastCopyOffset = -1;
    let lastCopyLen = 0;

    const flushInsert = () => {
        if (pendingInsertLen <= 0) return;
        const op = Buffer.allocUnsafe(5);
        op[0] = OP_INSERT;
        op.writeUInt32LE(pendingInsertLen, 1);
        parts.push(op, target.subarray(pendingInsertStart, pendingInsertStart + pendingInsertLen));
        pendingInsertStart = -1;
        pendingInsertLen = 0;
    };

    const flushCopy = () => {
        if (lastCopyLen <= 0) return;
        const op = Buffer.allocUnsafe(13);
        op[0] = OP_COPY;
        op.writeBigUInt64LE(BigInt(lastCopyOffset), 1);
        op.writeUInt32LE(lastCopyLen, 9);
        parts.push(op);
        lastCopyOffset = -1;
        lastCopyLen = 0;
    };

    const pushLiteral = (start: number, length: number) => {
        flushCopy();
        if (pendingInsertLen === 0) {
            pendingInsertStart = start;
            pendingInsertLen = length;
        } else if (pendingInsertStart + pendingInsertLen === start) {
            pendingInsertLen += length;
        } else {
            flushInsert();
            pendingInsertStart = start;
            pendingInsertLen = length;
        }
    };

    const pushCopy = (srcOffset: number, length: number) => {
        flushInsert();
        if (lastCopyLen > 0 && lastCopyOffset + lastCopyLen === srcOffset && lastCopyLen + length <= 0xffffffff) {
            lastCopyLen += length;
        } else {
            flushCopy();
            lastCopyOffset = srcOffset;
            lastCopyLen = length;
        }
    };

    let t = 0;
    let consecutiveMisses = 0;

    while (t < target.length) {
        // Fast check: same-offset continuation (handles unchanged prefixes/suffixes of Minecraft .mca files directly)
        if (t < source.length && source[t] === target[t]) {
            const directLen = extendMatch(source, t, target, t);
            if (directLen >= MIN_COPY_MATCH) {
                pushCopy(t, directLen);
                t += directLen;
                consecutiveMisses = 0;
                continue;
            }
        }

        // Indexed block lookup for shifted matches
        let bestOffset = -1;
        let bestLen = 0;
        if (index && t + INDEX_BLOCK <= target.length) {
            const key = fnv1aBlock(target, t, INDEX_BLOCK);
            const bucket = index.get(key);
            if (bucket) {
                for (const candidate of bucket) {
                    const matchLen = extendMatch(source, candidate, target, t);
                    if (matchLen > bestLen) {
                        bestLen = matchLen;
                        bestOffset = candidate;
                    }
                }
            }
        }

        if (bestLen >= MIN_COPY_MATCH && bestOffset >= 0) {
            pushCopy(bestOffset, bestLen);
            t += bestLen;
            consecutiveMisses = 0;
            continue;
        }

        // Speed up over completely new/unmatched regions
        const step = consecutiveMisses >= 256 ? Math.min(64, target.length - t) : 1;
        pushLiteral(t, step);
        t += step;
        consecutiveMisses += step;
    }

    flushInsert();
    flushCopy();

    return Buffer.concat(parts);
}

/** Checks if a buffer begins with the MCDP patch header. */
export function isBinaryPatch(buf: Buffer): boolean {
    return buf.length >= HEADER_SIZE && buf.subarray(0, 4).equals(MAGIC) && buf[4] === VERSION;
}

/**
 * Applies an MCDP v1 binary patch onto `source` and verifies both expected output length
 * and SHA-256 checksum. Throws on any format error, bounds violation, or checksum mismatch.
 */
export function applyBinaryPatch(source: Buffer, patch: Buffer): Buffer {
    if (!isBinaryPatch(patch)) {
        throw new Error('Invalid binary patch header.');
    }

    const expectedSourceSize = Number(patch.readBigUInt64LE(5));
    const expectedTargetSize = Number(patch.readBigUInt64LE(13));
    const expectedHash = patch.subarray(21, 53);

    if (source.length !== expectedSourceSize) {
        throw new Error(`Binary patch source size mismatch: expected ${expectedSourceSize}, got ${source.length}.`);
    }
    if (!Number.isSafeInteger(expectedTargetSize) || expectedTargetSize < 0) {
        throw new Error('Invalid binary patch target size.');
    }

    const output = Buffer.allocUnsafe(expectedTargetSize);
    let pos = HEADER_SIZE;
    let outPos = 0;

    while (pos < patch.length) {
        const op = patch[pos];
        pos += 1;

        if (op === OP_COPY) {
            if (pos + 12 > patch.length) {
                throw new Error('Truncated COPY operation in binary patch.');
            }
            const srcOffset = Number(patch.readBigUInt64LE(pos));
            const length = patch.readUInt32LE(pos + 8);
            pos += 12;

            if (srcOffset < 0 || srcOffset + length > source.length || outPos + length > expectedTargetSize) {
                throw new Error('Out-of-bounds COPY operation in binary patch.');
            }
            source.copy(output, outPos, srcOffset, srcOffset + length);
            outPos += length;
        } else if (op === OP_INSERT) {
            if (pos + 4 > patch.length) {
                throw new Error('Truncated INSERT operation in binary patch.');
            }
            const length = patch.readUInt32LE(pos);
            pos += 4;

            if (pos + length > patch.length || outPos + length > expectedTargetSize) {
                throw new Error('Out-of-bounds INSERT operation in binary patch.');
            }
            patch.copy(output, outPos, pos, pos + length);
            pos += length;
            outPos += length;
        } else {
            throw new Error(`Unknown binary patch opcode: ${op}.`);
        }
    }

    if (outPos !== expectedTargetSize) {
        throw new Error(`Binary patch target size mismatch: expected ${expectedTargetSize}, produced ${outPos}.`);
    }
    const actualHash = sha256(output);
    if (!actualHash.equals(expectedHash)) {
        throw new Error('Binary patch checksum verification failed.');
    }

    return output;
}

/**
 * Returns a patch if it saves meaningfully over storing `target` whole; otherwise returns null
 * so the caller stores `target` directly with no patch overhead.
 */
export function createPatchIfSmaller(source: Buffer, target: Buffer, maxRatio = 0.9): Buffer | null {
    if (source.length === 0 || target.length < 128) return null;
    const patch = createBinaryPatch(source, target);
    return patch.length < target.length * maxRatio ? patch : null;
}
