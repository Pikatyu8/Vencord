/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { findGroupChildrenByChildId, NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { Card } from "@components/Card";
import { Flex } from "@components/Flex";
import { Heading } from "@components/Heading";
import { CopyIcon, DeleteIcon } from "@components/Icons";
import { Paragraph } from "@components/Paragraph";
import { Span } from "@components/Span";
import {
    addOnRevealListener,
    getAttachmentKey,
    getEmbedKey,
    getEmbedMediaKey,
    getStickerKey,
    hideMediaItems,
    normalizeMediaUrl,
    removeOnRevealListener
} from "@plugins/hideAttachments";
import { Devs } from "@utils/constants";
import { copyWithToast } from "@utils/discord";
import { Logger } from "@utils/Logger";
import { parseUrl } from "@utils/misc";
import definePlugin, { IconComponent, OptionType, PluginNative } from "@utils/types";
import { BasicMessage, Embed, EmbedMedia, Message, MessageAttachment, MessageJSON, StickerItem } from "@vencord/discord-types";
import { StickerFormatType } from "@vencord/discord-types/enums";
import { Menu, MessageStore, SelectedChannelStore, showToast, TextInput, useMemo, useState } from "@webpack/common";

interface BlockedHashEntry {
    hash: string;
    label: string;
    isVideo: boolean;
    addedAt: number;
}

interface MediaTargetItem {
    kind: "attachment" | "embed" | "sticker";
    itemKey: string;
    url: string;
    fallbackUrl?: string;
    matchUrls: string[];
    label: string;
    isVideo: boolean;
    stickerId?: string;
}

interface MessageContextMenuProps {
    message?: Message;
    mediaItem?: {
        url?: string;
        proxyUrl?: string;
        contentType?: string;
    };
    itemHref?: string;
    itemSrc?: string;
    itemSafeSrc?: string;
    favoriteableType?: string | null;
    favoriteableId?: string | null;
    mediaHashBlockerTarget?: HTMLElement;
}

const BlockFileIcon: IconComponent = ({ height = 20, width = 20, className }) => (
    <svg
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        width={width}
        height={height}
        className={className}
    >
        <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.42 0-8-3.58-8-8 0-1.85.63-3.55 1.69-4.9L16.9 18.31C15.55 19.37 13.85 20 12 20zm6.31-3.1L7.1 5.69C8.45 4.63 10.15 4 12 4c4.42 0 8 3.58 8 8 0 1.85-.63 3.55-1.69 4.9z" />
    </svg>
);

const Native = VencordNative.pluginHelpers.MediaHashBlocker as PluginNative<typeof import("./native")>;
const logger = new Logger("MediaHashBlocker");

const VIDEO_EXT_RE = /\.(mp4|webm|mov|mkv|m4v|avi|flv|wmv|ts|3gp)(?:$|\?)/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|apng|bmp|ico|svg)(?:$|\?)/i;
const DIRECT_VIDEO_HOST_RE = /^https:\/\/(?:[^/]+\.)?(?:tenor\.com|giphy\.com|cdn\.discordapp\.com|media\.discordapp\.net)\//i;
const DISCORD_ATTACHMENT_PATH_RE = /\/(?:ephemeral-)?attachments\/(\d+\/\d+)\//;
const BLAKE3_HEX_RE = /^[0-9a-f]{64}$/i;

const StickerExtMap: Record<number, string> = {
    [StickerFormatType.PNG]: "png",
    [StickerFormatType.APNG]: "png",
    [StickerFormatType.LOTTIE]: "json",
    [StickerFormatType.GIF]: "gif"
};

let isRunning = false;

// Tracks "${messageId}:${itemKey}:${normalizedUrl}" so items are checked and auto-hidden only once
const checkedSignatures = new Set<string>();
// Tracks message IDs explicitly revealed by the user via HideMedia "Show Media"
const manuallyRevealedMessages = new Set<string>();

function formatStickerUrl(sticker: StickerItem): string {
    const ext = StickerExtMap[sticker.format_type] ?? "png";
    return `${location.protocol}${window.GLOBAL_ENV.MEDIA_PROXY_ENDPOINT}/stickers/${sticker.id}.${ext}?size=512&lossless=true&animated=true`;
}

function isVideoAttachment(att: MessageAttachment): boolean {
    if (att.content_type?.startsWith("video/")) return true;
    if (att.content_type && !att.content_type.startsWith("video/")) return false;
    return VIDEO_EXT_RE.test(att.filename) || VIDEO_EXT_RE.test(att.url);
}

function isDirectVideoEmbedMedia(embed: Embed, video: EmbedMedia): boolean {
    const url = video.url || video.proxyURL || "";
    if (!url) return false;
    if (IMAGE_EXT_RE.test(url)) return false;
    if (video.contentType?.startsWith("video/")) return true;
    if (VIDEO_EXT_RE.test(url)) return true;
    if (embed.type === "gifv") return true;
    return DIRECT_VIDEO_HOST_RE.test(url);
}

function isMediaVideo(media: EmbedMedia): boolean {
    const url = media.url || media.proxyURL || "";
    if (media.contentType?.startsWith("video/")) return true;
    return VIDEO_EXT_RE.test(url);
}

function getLabelFromUrl(rawUrl: string, fallback: string): string {
    const parsed = parseUrl(rawUrl);
    if (!parsed) return fallback;
    const segment = parsed.pathname.split("/").filter(Boolean).pop();
    if (!segment) return parsed.hostname || fallback;
    try {
        return decodeURIComponent(segment);
    } catch {
        return segment;
    }
}

function collectMediaFromBasicMessage(msg: BasicMessage, includeDisabledCategories: boolean): MediaTargetItem[] {
    const items: MediaTargetItem[] = [];

    if (includeDisabledCategories || settings.store.checkAttachments) {
        for (const att of msg.attachments ?? []) {
            const url = att.url || att.proxy_url;
            if (!url || att.size === 0) continue;

            items.push({
                kind: "attachment",
                itemKey: getAttachmentKey(att),
                url,
                fallbackUrl: att.proxy_url && att.proxy_url !== url ? att.proxy_url : undefined,
                matchUrls: [att.url, att.proxy_url].filter(Boolean),
                label: att.filename || getLabelFromUrl(url, "Attachment"),
                isVideo: isVideoAttachment(att)
            });
        }
    }

    if (includeDisabledCategories || settings.store.checkEmbeds) {
        for (const embed of msg.embeds ?? []) {
            if (embed.video && isDirectVideoEmbedMedia(embed, embed.video)) {
                const url = embed.video.url || embed.video.proxyURL || "";
                const fallbackUrl = embed.video.proxyURL && embed.video.proxyURL !== url ? embed.video.proxyURL : undefined;

                items.push({
                    kind: "embed",
                    itemKey: getEmbedKey(embed),
                    url,
                    fallbackUrl,
                    matchUrls: [
                        embed.video.url,
                        embed.video.proxyURL,
                        embed.thumbnail?.url,
                        embed.thumbnail?.proxyURL,
                        embed.url
                    ].filter((u): u is string => Boolean(u)),
                    label: getLabelFromUrl(url, embed.provider?.name || "Video Embed"),
                    isVideo: true
                });
                continue;
            }

            if (embed.images?.length) {
                const useSingleEmbedKey = embed.images.length === 1;
                for (const img of embed.images) {
                    const url = img.url || img.proxyURL;
                    if (!url) continue;

                    items.push({
                        kind: "embed",
                        itemKey: useSingleEmbedKey ? getEmbedKey(embed) : getEmbedMediaKey(img),
                        url,
                        fallbackUrl: img.proxyURL && img.proxyURL !== url ? img.proxyURL : undefined,
                        matchUrls: [img.url, img.proxyURL, ...(useSingleEmbedKey && embed.url ? [embed.url] : [])]
                            .filter((u): u is string => Boolean(u)),
                        label: getLabelFromUrl(url, "Embed Image"),
                        isVideo: isMediaVideo(img)
                    });
                }
                continue;
            }

            const media = embed.image ?? embed.thumbnail;
            if (media) {
                const url = media.url || media.proxyURL;
                if (url) {
                    items.push({
                        kind: "embed",
                        itemKey: getEmbedKey(embed),
                        url,
                        fallbackUrl: media.proxyURL && media.proxyURL !== url ? media.proxyURL : undefined,
                        matchUrls: [media.url, media.proxyURL, embed.url].filter((u): u is string => Boolean(u)),
                        label: getLabelFromUrl(url, "Embed Media"),
                        isVideo: isMediaVideo(media)
                    });
                }
            }
        }
    }

    if (includeDisabledCategories || settings.store.checkStickers) {
        for (const sticker of msg.stickerItems ?? []) {
            const url = formatStickerUrl(sticker);
            items.push({
                kind: "sticker",
                itemKey: getStickerKey(sticker),
                url,
                matchUrls: [url, `https://cdn.discordapp.com/stickers/${sticker.id}.${StickerExtMap[sticker.format_type] ?? "png"}`],
                label: `${sticker.name} (Sticker)`,
                isVideo: false,
                stickerId: sticker.id
            });
        }
    }

    return items;
}

function collectMessageMediaItems(msg: Message, includeDisabledCategories = false): MediaTargetItem[] {
    const items = collectMediaFromBasicMessage(msg, includeDisabledCategories);

    for (const snapshot of msg.messageSnapshots ?? []) {
        if (snapshot?.message) {
            items.push(...collectMediaFromBasicMessage(snapshot.message, includeDisabledCategories));
        }
    }

    return items;
}

function urlsMatch(a: string, b: string): boolean {
    if (!a || !b) return false;
    if (a === b) return true;

    const normA = normalizeMediaUrl(a);
    const normB = normalizeMediaUrl(b);
    if (normA && normA === normB) return true;

    const attMatchA = DISCORD_ATTACHMENT_PATH_RE.exec(a);
    const attMatchB = DISCORD_ATTACHMENT_PATH_RE.exec(b);
    if (attMatchA && attMatchB && attMatchA[1] === attMatchB[1]) {
        return true;
    }

    return false;
}

function extractDomCandidateUrls(target?: HTMLElement): { urls: string[]; stickerId?: string; } {
    if (!target) return { urls: [] };

    const urls: string[] = [];
    let stickerId: string | undefined;

    const pushUrl = (u?: string | null) => {
        if (u && (u.startsWith("http://") || u.startsWith("https://"))) {
            urls.push(u);
        }
    };

    const inspectElement = (el: Element) => {
        if (el instanceof HTMLVideoElement) {
            pushUrl(el.currentSrc || el.src);
            pushUrl(el.poster);
        } else if (el instanceof HTMLImageElement) {
            pushUrl(el.currentSrc || el.src);
        } else if (el instanceof HTMLAudioElement || el instanceof HTMLSourceElement) {
            pushUrl(el.src);
        } else if (el instanceof HTMLAnchorElement) {
            pushUrl(el.href);
        }

        pushUrl(el.getAttribute("data-safe-src"));
        const dataId = el.getAttribute("data-id");
        if (!stickerId && dataId && el.getAttribute("data-type") === "sticker") {
            stickerId = dataId;
        }
    };

    inspectElement(target);

    const itemContainer =
        target.closest(
            '[class*="imageWrapper_"], [class*="mosaicItem_"], [class*="nonVisualMediaItem_"], [class*="attachment_"], [class*="stickerAsset_"], [class*="embedMedia_"]'
        ) ?? target.closest('[class*="embedWrapper_"]');

    if (itemContainer) {
        inspectElement(itemContainer);
        for (const el of itemContainer.querySelectorAll("video, img, audio, source, a[href], [data-safe-src], [data-type='sticker']")) {
            inspectElement(el);
        }
    }

    return { urls, stickerId };
}

function resolveTargetedMediaItem(message: Message, props: MessageContextMenuProps, items: MediaTargetItem[]): MediaTargetItem | null {
    if (props.favoriteableType === "sticker" && props.favoriteableId) {
        const stickerItem = items.find(i => i.stickerId === props.favoriteableId);
        if (stickerItem) return stickerItem;
    }

    const domCandidates = extractDomCandidateUrls(props.mediaHashBlockerTarget);
    if (domCandidates.stickerId) {
        const stickerItem = items.find(i => i.stickerId === domCandidates.stickerId);
        if (stickerItem) return stickerItem;
    }

    const candidateUrls = [
        props.mediaItem?.url,
        props.mediaItem?.proxyUrl,
        props.itemSrc,
        props.itemHref,
        props.itemSafeSrc,
        ...domCandidates.urls
    ].filter((u): u is string => Boolean(u));

    for (const candidate of candidateUrls) {
        const matched = items.find(item => item.matchUrls.some(m => urlsMatch(candidate, m)));
        if (matched) return matched;
    }

    return null;
}

// Always copy from plain settings to avoid putting SettingsStore Proxies into arrays sent over Electron IPC
function getPlainBlockedHashes(): BlockedHashEntry[] {
    // Touch store getter once so default value is initialized if missing
    void settings.store.blockedHashes;
    const raw = settings.plain.blockedHashes;
    if (!Array.isArray(raw)) return [];

    return raw.map(e => ({
        hash: String(e.hash),
        label: String(e.label ?? ""),
        isVideo: Boolean(e.isVideo),
        addedAt: Number(e.addedAt ?? 0)
    }));
}

function getBlockedHashSet(): Set<string> {
    const entries = settings.plain.blockedHashes;
    const set = new Set<string>();
    if (!Array.isArray(entries)) return set;

    for (const entry of entries) {
        if (entry?.hash) set.add(entry.hash.toLowerCase());
    }
    return set;
}

async function processMessage(message: Message) {
    if (!isRunning || !message?.id || !message.channel_id) return;
    if (manuallyRevealedMessages.has(message.id)) return;

    const blockedSet = getBlockedHashSet();
    if (blockedSet.size === 0) return;

    const items = collectMessageMediaItems(message, false);
    if (!items.length) return;

    const toCheck: Array<{ item: MediaTargetItem; sig: string; }> = [];
    for (const item of items) {
        if (item.isVideo && !settings.store.checkVideos) continue;
        if (!item.isVideo && item.kind !== "sticker" && !settings.store.checkImages) continue;

        const sig = `${message.id}:${item.itemKey}:${normalizeMediaUrl(item.url)}`;
        if (checkedSignatures.has(sig)) continue;

        checkedSignatures.add(sig);
        toCheck.push({ item, sig });
    }

    if (!toCheck.length) return;

    const matchedKeys: string[] = [];

    await Promise.all(toCheck.map(async ({ item }) => {
        try {
            const res = await Native.hashMedia({
                url: item.url,
                fallbackUrl: item.fallbackUrl,
                cacheKey: normalizeMediaUrl(item.url),
                isVideo: item.isVideo,
                ffmpegPath: settings.store.ffmpegPath
            });

            if (!res?.hash) return;
            if (blockedSet.has(res.hash.toLowerCase())) {
                matchedKeys.push(item.itemKey);
            }
        } catch (err) {
            logger.warn(`Failed to check media "${item.label}":`, err);
        }
    }));

    if (!isRunning || !matchedKeys.length || manuallyRevealedMessages.has(message.id)) return;

    await hideMediaItems(message.channel_id, message.id, matchedKeys);
}

function scheduleMessageCheck(channelId?: string, messageId?: string) {
    if (!isRunning || !channelId || !messageId) return;

    queueMicrotask(() => {
        if (!isRunning) return;
        const msg = MessageStore.getMessage(channelId, messageId);
        if (msg) void processMessage(msg);
    });
}

function scanChannel(channelId?: string) {
    if (!isRunning || !channelId) return;
    if (getBlockedHashSet().size === 0) return;

    const channelMessages = MessageStore.getMessages(channelId);
    if (!channelMessages?._array?.length) return;

    for (const msg of channelMessages._array) {
        void processMessage(msg);
    }
}

function addBlockedHash(entry: BlockedHashEntry): boolean {
    const normalized = entry.hash.toLowerCase();
    const plainList = getPlainBlockedHashes();
    if (plainList.some(e => e.hash.toLowerCase() === normalized)) {
        return false;
    }

    settings.store.blockedHashes = [{ ...entry, hash: normalized }, ...plainList];
    return true;
}

async function blockMediaTarget(message: Message, item: MediaTargetItem) {
    try {
        const res = await Native.hashMedia({
            url: item.url,
            fallbackUrl: item.fallbackUrl,
            cacheKey: normalizeMediaUrl(item.url),
            isVideo: item.isVideo,
            ffmpegPath: settings.store.ffmpegPath
        });

        if (!res?.hash) {
            showToast({ text: `Failed to compute BLAKE3 hash for ${item.label}.`, variant: "critical" });
            return;
        }

        // Explicit user block should hide the targeted item immediately even if previously revealed
        manuallyRevealedMessages.delete(message.id);
        await hideMediaItems(message.channel_id, message.id, [item.itemKey]);

        const added = addBlockedHash({
            hash: res.hash,
            label: item.label,
            isVideo: res.usedFirstSecond,
            addedAt: Date.now()
        });

        checkedSignatures.add(`${message.id}:${item.itemKey}:${normalizeMediaUrl(item.url)}`);

        if (settings.store.showToasts) {
            const clipNote = res.usedFirstSecond ? " (1s clip)" : "";
            showToast({
                text: added
                    ? `Blocked ${item.label}${clipNote} [${res.hash.slice(0, 12)}...]`
                    : `Already blocked: ${item.label} [${res.hash.slice(0, 12)}...]`,
                variant: "success"
            });
        }
    } catch (err) {
        logger.error("Failed to block file:", err);
        showToast({ text: `Error blocking ${item.label}.`, variant: "critical" });
    }
}

const messageContextMenuPatch: NavContextMenuPatchCallback = (children, props: MessageContextMenuProps) => {
    const { message } = props ?? {};
    if (!message) return;

    const items = collectMessageMediaItems(message, true);
    if (!items.length) return;

    const targeted = resolveTargetedMediaItem(message, props, items);
    const singleItem = targeted ?? (items.length === 1 ? items[0] : null);

    const menuItem = singleItem ? (
        <Menu.MenuItem
            id="vc-mhb-block-file"
            key="vc-mhb-block-file"
            label="Block File"
            color="danger"
            leadingAccessory={{ type: "icon", icon: BlockFileIcon }}
            action={() => void blockMediaTarget(message, singleItem)}
        />
    ) : (
        <Menu.MenuItem
            id="vc-mhb-block-file"
            key="vc-mhb-block-file"
            label="Block File"
            color="danger"
            leadingAccessory={{ type: "icon", icon: BlockFileIcon }}
        >
            {items.map((item, idx) => (
                <Menu.MenuItem
                    id={`vc-mhb-block-file-${idx}`}
                    key={`${item.itemKey}-${idx}`}
                    label={item.label}
                    color="danger"
                    action={() => void blockMediaTarget(message, item)}
                />
            ))}
        </Menu.MenuItem>
    );

    const mediaGroup = findGroupChildrenByChildId(["save-image", "copy-native-link", "copy-link"], children);
    if (mediaGroup) {
        mediaGroup.push(menuItem);
        return;
    }

    const deleteGroup = findGroupChildrenByChildId("delete", children);
    if (deleteGroup) {
        const deleteIndex = deleteGroup.findIndex(i => i?.props?.id === "delete");
        if (deleteIndex !== -1) {
            deleteGroup.splice(deleteIndex, 0, menuItem);
            return;
        }
    }

    children.push(menuItem);
};

function HashManagerComponent() {
    const { blockedHashes } = settings.use(["blockedHashes"]);
    const [manualHash, setManualHash] = useState("");
    const [manualLabel, setManualLabel] = useState("");
    const [search, setSearch] = useState("");
    const [error, setError] = useState<string | null>(null);

    const entries = blockedHashes ?? [];

    const filteredEntries = useMemo(() => {
        const q = search.trim().toLowerCase();
        if (!q) return entries;
        return entries.filter(e =>
            e.hash.toLowerCase().includes(q) ||
            e.label.toLowerCase().includes(q)
        );
    }, [entries, search]);

    const handleAddManual = () => {
        const normalized = manualHash.trim().toLowerCase();
        if (!BLAKE3_HEX_RE.test(normalized)) {
            setError("Enter a valid 64-character hexadecimal BLAKE3 hash.");
            return;
        }

        const added = addBlockedHash({
            hash: normalized,
            label: manualLabel.trim() || "Manual Hash",
            isVideo: false,
            addedAt: Date.now()
        });

        if (!added) {
            setError("This hash is already in the blocklist.");
            return;
        }

        setError(null);
        setManualHash("");
        setManualLabel("");
    };

    const handleRemove = (hash: string) => {
        const target = hash.toLowerCase();
        settings.store.blockedHashes = getPlainBlockedHashes().filter(
            e => e.hash.toLowerCase() !== target
        );
    };

    return (
        <Card variant="normal" className="vc-mhb-card">
            <Heading tag="h4">Blocked BLAKE3 Hashes ({entries.length})</Heading>
            <Paragraph>
                Videos longer than 1 second are hashed using a deterministic 1-second clip via FFmpeg.
                Other media and videos up to 1 second are hashed from raw bytes.
            </Paragraph>

            <Flex flexDirection="column" gap="6px">
                <TextInput
                    placeholder="Add 64-char BLAKE3 hex hash..."
                    value={manualHash}
                    onChange={v => {
                        setManualHash(v);
                        if (error) setError(null);
                    }}
                    spellCheck={false}
                />
                <Flex gap="8px" alignItems="center">
                    <div style={{ flex: 1 }}>
                        <TextInput
                            placeholder="Optional label (e.g. filename)..."
                            value={manualLabel}
                            onChange={setManualLabel}
                        />
                    </div>
                    <Button size="small" onClick={handleAddManual}>
                        Add Hash
                    </Button>
                </Flex>
                {error && <Span size="xs" className="vc-mhb-error">{error}</Span>}
            </Flex>

            {entries.length > 0 && (
                <>
                    <Flex gap="8px" alignItems="center">
                        <div style={{ flex: 1 }}>
                            <TextInput
                                placeholder="Filter hashes or labels..."
                                value={search}
                                onChange={setSearch}
                                spellCheck={false}
                            />
                        </div>
                        <Button
                            size="small"
                            variant="dangerSecondary"
                            onClick={() => {
                                settings.store.blockedHashes = [];
                                checkedSignatures.clear();
                            }}
                        >
                            Clear All
                        </Button>
                    </Flex>

                    <div className="vc-mhb-list">
                        {filteredEntries.map(entry => (
                            <div key={entry.hash} className="vc-mhb-row">
                                <div className="vc-mhb-meta">
                                    <Span size="sm" weight="medium">
                                        {entry.label} {entry.isVideo ? "(1s Video)" : "(Raw Media)"}
                                    </Span>
                                    <span className="vc-mhb-hash" title={entry.hash}>
                                        {entry.hash}
                                    </span>
                                </div>
                                <Flex gap="4px">
                                    <Button
                                        size="iconOnly"
                                        variant="secondary"
                                        title="Copy Hash"
                                        onClick={() => copyWithToast(entry.hash, "BLAKE3 hash copied!")}
                                    >
                                        <CopyIcon width={16} height={16} />
                                    </Button>
                                    <Button
                                        size="iconOnly"
                                        variant="dangerPrimary"
                                        title="Remove"
                                        onClick={() => handleRemove(entry.hash)}
                                    >
                                        <DeleteIcon width={16} height={16} />
                                    </Button>
                                </Flex>
                            </div>
                        ))}
                    </div>
                </>
            )}
        </Card>
    );
}

const settings = definePluginSettings({
    ffmpegPath: {
        type: OptionType.STRING,
        description: "Path or command name for FFmpeg (used to extract the first second of videos > 1s)",
        default: "ffmpeg",
        onChange: () => {
            void Native.clearHashCache().catch(() => { });
        }
    },
    checkAttachments: {
        type: OptionType.BOOLEAN,
        description: "Check message file attachments",
        default: true
    },
    checkEmbeds: {
        type: OptionType.BOOLEAN,
        description: "Check embeds (GIFs, images, embedded videos)",
        default: true
    },
    checkStickers: {
        type: OptionType.BOOLEAN,
        description: "Check stickers",
        default: true
    },
    checkVideos: {
        type: OptionType.BOOLEAN,
        description: "Check videos (extracts first 1 second if longer than 1s)",
        default: true
    },
    checkImages: {
        type: OptionType.BOOLEAN,
        description: "Check images, GIFs, and non-video attachments",
        default: true
    },
    showToasts: {
        type: OptionType.BOOLEAN,
        description: "Show toast notification when blocking a file",
        default: true
    },
    blockedHashes: {
        type: OptionType.CUSTOM,
        default: [] as BlockedHashEntry[],
        onChange: () => {
            checkedSignatures.clear();
            scanChannel(SelectedChannelStore.getChannelId());
        }
    },
    hashManager: {
        type: OptionType.COMPONENT,
        component: HashManagerComponent
    }
});

const onMessageRevealed = (messageId: string) => {
    manuallyRevealedMessages.add(messageId);
};

export default definePlugin({
    name: "MediaHashBlocker",
    description: "Computes BLAKE3 hashes for media (or first second of videos > 1s) and hides matching files via HideMedia",
    tags: ["Media", "Privacy", "Utility"],
    authors: [Devs.Local],
    dependencies: ["HideMedia", "MessageUpdaterAPI"],
    settings,

    patches: [
        {
            // Expose the clicked DOM element to the message context menu so specific mosaic items / videos can be resolved
            find: "#{intl::MESSAGE_ACTIONS_MENU_LABEL}),shouldHideMediaOptions:",
            replacement: {
                match: /favoriteableType:\i,(?<=(\i)\.getAttribute\("data-type"\).+?)/,
                replace: (m, target) => `${m}mediaHashBlockerTarget:${target},`
            }
        }
    ],

    contextMenus: {
        "message": messageContextMenuPatch
    },

    flux: {
        MESSAGE_CREATE(event: { message?: MessageJSON; optimistic?: boolean; }) {
            if (event.optimistic || !event.message) return;
            scheduleMessageCheck(event.message.channel_id, event.message.id);
        },

        MESSAGE_UPDATE(event: { message?: Partial<MessageJSON> & { id?: string; channel_id?: string; }; }) {
            if (!event.message) return;
            scheduleMessageCheck(event.message.channel_id, event.message.id);
        },

        LOAD_MESSAGES_SUCCESS(event: { channelId?: string; messages?: MessageJSON[]; }) {
            if (!event.channelId || event.channelId !== SelectedChannelStore.getChannelId()) return;
            queueMicrotask(() => scanChannel(event.channelId));
        },

        LOAD_MESSAGES_AROUND_SUCCESS(event: { channelId?: string; }) {
            if (!event.channelId || event.channelId !== SelectedChannelStore.getChannelId()) return;
            queueMicrotask(() => scanChannel(event.channelId));
        },

        LOAD_MESSAGES_SUCCESS_CACHED(event: { channelId?: string; }) {
            if (!event.channelId || event.channelId !== SelectedChannelStore.getChannelId()) return;
            queueMicrotask(() => scanChannel(event.channelId));
        },

        LOCAL_MESSAGES_LOADED(event: { channelId?: string; }) {
            if (!event.channelId || event.channelId !== SelectedChannelStore.getChannelId()) return;
            queueMicrotask(() => scanChannel(event.channelId));
        },

        CHANNEL_SELECT(event: { channelId?: string; }) {
            if (!event.channelId) return;
            queueMicrotask(() => scanChannel(event.channelId));
        }
    },

    start() {
        isRunning = true;
        addOnRevealListener(onMessageRevealed);
        scanChannel(SelectedChannelStore.getChannelId());
    },

    stop() {
        isRunning = false;
        removeOnRevealListener(onMessageRevealed);
        checkedSignatures.clear();
        manuallyRevealedMessages.clear();
    }
});
