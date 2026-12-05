/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { IpcMainInvokeEvent, net } from "electron";
import { rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

export interface HashMediaRequest {
    url: string;
    fallbackUrl?: string;
    cacheKey: string;
    isVideo: boolean;
    ffmpegPath?: string;
}

export interface HashMediaResult {
    hash: string;
    durationSec?: number;
    usedFirstSecond: boolean;
}

const MAX_CACHE_SIZE = 2000;
const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const MAX_CONCURRENT_JOBS = 4;
const FFMPEG_TIMEOUT_MS = 25_000;
const FETCH_TIMEOUT_MS = 20_000;

const hashCache = new Map<string, HashMediaResult | null>();
const inFlight = new Map<string, Promise<HashMediaResult | null>>();

let activeJobs = 0;
const waitQueue: Array<() => void> = [];
let warnedMissingFfmpeg = false;

async function withConcurrencyLimit<T>(fn: () => Promise<T>): Promise<T> {
    if (activeJobs >= MAX_CONCURRENT_JOBS) {
        await new Promise<void>(resolve => waitQueue.push(resolve));
    }

    activeJobs++;
    try {
        return await fn();
    } finally {
        activeJobs--;
        waitQueue.shift()?.();
    }
}

function setCache(key: string, value: HashMediaResult | null) {
    if (hashCache.size >= MAX_CACHE_SIZE) {
        const oldest = hashCache.keys().next().value;
        if (oldest !== undefined) hashCache.delete(oldest);
    }
    hashCache.set(key, value);
}

function validateHttpUrl(rawUrl: string): URL | null {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
        return parsed;
    } catch {
        return null;
    }
}

function parseDurationSeconds(stderr: string): number | null {
    const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
    if (!match) return null;

    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    return hours * 3600 + minutes * 60 + seconds;
}

interface FetchPayload {
    buffer: Uint8Array;
    contentType: string;
}

async function fetchUrlBuffer(rawUrl: string): Promise<FetchPayload | null> {
    const parsed = validateHttpUrl(rawUrl);
    if (!parsed) return null;

    const res = await net.fetch(parsed.toString(), {
        cache: "force-cache",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });

    if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${parsed.hostname}`);
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.startsWith("text/html") || contentType.startsWith("application/xhtml")) {
        return { buffer: new Uint8Array(0), contentType };
    }

    const contentLengthHeader = res.headers.get("content-length");
    if (contentLengthHeader && Number(contentLengthHeader) > MAX_MEDIA_BYTES) {
        await res.body?.cancel();
        throw new Error(`Media exceeds max size limit (${MAX_MEDIA_BYTES} bytes)`);
    }

    if (!res.body) {
        const arr = new Uint8Array(await res.arrayBuffer());
        return { buffer: arr, contentType };
    }

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;

        total += value.byteLength;
        if (total > MAX_MEDIA_BYTES) {
            await reader.cancel();
            throw new Error(`Media exceeds max size limit (${MAX_MEDIA_BYTES} bytes)`);
        }

        chunks.push(value);
    }

    const buffer = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        buffer.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return { buffer, contentType };
}

async function fetchFirstValidBuffer(url: string, fallbackUrl?: string): Promise<FetchPayload | null> {
    try {
        return await fetchUrlBuffer(url);
    } catch (err) {
        if (fallbackUrl && fallbackUrl !== url) {
            return fetchUrlBuffer(fallbackUrl);
        }
        throw err;
    }
}

interface FfmpegClipResult {
    ok: boolean;
    hash: string;
    byteCount: number;
    durationSec: number | null;
}

function runFfmpegFirstSecond(input: string, ffmpegPath: string, isRemoteUrl: boolean): Promise<FfmpegClipResult> {
    return new Promise(resolve => {
        const args = [
            "-hide_banner",
            "-loglevel", "info",
            "-nostdin",
            ...(isRemoteUrl ? ["-seekable", "1", "-rw_timeout", "15000000"] : []),
            "-i", input,
            "-map", "0:v?",
            "-map", "0:a?",
            "-c", "copy",
            "-t", "1",
            "-bitexact",
            "-flags", "+bitexact",
            "-fflags", "+bitexact",
            "-map_metadata", "-1",
            "-f", "matroska",
            "pipe:1"
        ];

        const proc = spawn(ffmpegPath || "ffmpeg", args, {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"]
        });

        const hasher = blake3.create();
        let byteCount = 0;
        let stderr = "";
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            proc.kill("SIGKILL");
        }, FFMPEG_TIMEOUT_MS);

        proc.stdout.on("data", (chunk: Buffer) => {
            byteCount += chunk.byteLength;
            hasher.update(chunk);
        });

        proc.stderr.on("data", (chunk: Buffer) => {
            if (stderr.length < 16_384) {
                stderr += chunk.toString("utf8");
            }
        });

        proc.on("error", err => {
            clearTimeout(timer);
            hasher.destroy();

            if ((err as NodeJS.ErrnoException).code === "ENOENT" && !warnedMissingFfmpeg) {
                warnedMissingFfmpeg = true;
                console.error(`[MediaHashBlocker] FFmpeg executable not found ("${ffmpegPath || "ffmpeg"}")`);
            }

            resolve({ ok: false, hash: "", byteCount: 0, durationSec: null });
        });

        proc.on("close", code => {
            clearTimeout(timer);

            const durationSec = parseDurationSeconds(stderr);
            if (timedOut || code !== 0 || byteCount === 0) {
                hasher.destroy();
                resolve({ ok: false, hash: "", byteCount: 0, durationSec });
                return;
            }

            const digest = bytesToHex(hasher.digest());
            resolve({ ok: true, hash: digest, byteCount, durationSec });
        });
    });
}

async function computeVideoHash(req: HashMediaRequest): Promise<HashMediaResult | null> {
    const ffmpegPath = req.ffmpegPath?.trim() || "ffmpeg";
    const candidates = [req.url, req.fallbackUrl].filter((u): u is string => Boolean(u && validateHttpUrl(u)));

    for (const candidate of candidates) {
        const res = await runFfmpegFirstSecond(candidate, ffmpegPath, true);
        if (res.ok) {
            if (res.durationSec !== null && res.durationSec <= 1.0) {
                const payload = await fetchFirstValidBuffer(req.url, req.fallbackUrl).catch(() => null);
                if (payload && payload.buffer.byteLength > 0 && !payload.contentType.startsWith("text/html")) {
                    return {
                        hash: bytesToHex(blake3(payload.buffer)),
                        durationSec: res.durationSec,
                        usedFirstSecond: false
                    };
                }
            }

            return {
                hash: res.hash,
                durationSec: res.durationSec ?? undefined,
                usedFirstSecond: true
            };
        }
    }

    // Fallback: download through Chromium's network/cache stack and process via temp file
    const payload = await fetchFirstValidBuffer(req.url, req.fallbackUrl);
    if (!payload || payload.buffer.byteLength === 0 || payload.contentType.startsWith("text/html")) {
        return null;
    }

    if (payload.contentType.startsWith("image/")) {
        return {
            hash: bytesToHex(blake3(payload.buffer)),
            usedFirstSecond: false
        };
    }

    const tempFile = join(tmpdir(), `vc-mhb-${randomUUID()}.bin`);
    try {
        await writeFile(tempFile, payload.buffer);
        const res = await runFfmpegFirstSecond(tempFile, ffmpegPath, false);

        if (res.ok && (res.durationSec === null || res.durationSec > 1.0)) {
            return {
                hash: res.hash,
                durationSec: res.durationSec ?? undefined,
                usedFirstSecond: true
            };
        }

        return {
            hash: bytesToHex(blake3(payload.buffer)),
            durationSec: res.durationSec ?? undefined,
            usedFirstSecond: false
        };
    } finally {
        await rm(tempFile, { force: true }).catch(() => { });
    }
}

async function computeMediaHash(req: HashMediaRequest): Promise<HashMediaResult | null> {
    if (req.isVideo) {
        return computeVideoHash(req);
    }

    const payload = await fetchFirstValidBuffer(req.url, req.fallbackUrl);
    if (!payload || payload.buffer.byteLength === 0) {
        return null;
    }

    if (payload.contentType.startsWith("text/html") || payload.contentType.startsWith("application/xhtml")) {
        return null;
    }

    if (payload.contentType.startsWith("video/")) {
        const tempFile = join(tmpdir(), `vc-mhb-${randomUUID()}.bin`);
        const ffmpegPath = req.ffmpegPath?.trim() || "ffmpeg";
        try {
            await writeFile(tempFile, payload.buffer);
            const res = await runFfmpegFirstSecond(tempFile, ffmpegPath, false);
            if (res.ok && (res.durationSec === null || res.durationSec > 1.0)) {
                return {
                    hash: res.hash,
                    durationSec: res.durationSec ?? undefined,
                    usedFirstSecond: true
                };
            }
        } finally {
            await rm(tempFile, { force: true }).catch(() => { });
        }
    }

    return {
        hash: bytesToHex(blake3(payload.buffer)),
        usedFirstSecond: false
    };
}

export async function hashMedia(_: IpcMainInvokeEvent, req: HashMediaRequest): Promise<HashMediaResult | null> {
    const ffmpegKey = req.ffmpegPath?.trim() || "ffmpeg";
    const fullCacheKey = `${req.isVideo ? `v:${ffmpegKey}` : "m"}:${req.cacheKey}`;

    if (hashCache.has(fullCacheKey)) {
        return hashCache.get(fullCacheKey) ?? null;
    }

    const existing = inFlight.get(fullCacheKey);
    if (existing) {
        return existing;
    }

    const promise = withConcurrencyLimit(async () => {
        try {
            const result = await computeMediaHash(req);
            if (result) {
                setCache(fullCacheKey, result);
            }
            return result;
        } catch (err) {
            console.warn(`[MediaHashBlocker] Failed to hash ${req.url}:`, err);
            return null;
        } finally {
            inFlight.delete(fullCacheKey);
        }
    });

    inFlight.set(fullCacheKey, promise);
    return promise;
}

export async function clearHashCache(_: IpcMainInvokeEvent) {
    hashCache.clear();
}
