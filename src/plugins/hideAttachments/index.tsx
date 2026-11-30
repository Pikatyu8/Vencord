/*
 * Vencord, a modification for Discord's desktop app
 * Copyright (c) 2022 Vendicated and contributors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import "./styles.css";

import { get, set } from "@api/DataStore";
import { updateMessage } from "@api/MessageUpdater";
import { migratePluginSettings } from "@api/Settings";
import { ImageInvisible, ImageVisible } from "@components/Icons";
import { Devs } from "@utils/constants";
import { Logger } from "@utils/Logger";
import { classes, parseUrl } from "@utils/misc";
import definePlugin from "@utils/types";
import { BasicMessage, Embed, EmbedMedia, MessageAttachment, StickerItem } from "@vencord/discord-types";
import type { ReactNode } from "react";

const KEY = "HideAttachments_HiddenIds";
const ITEMS_KEY = "HideAttachments_HiddenItems";

const logger = new Logger("HideMedia");

let hiddenMessages = new Set<string>();
let hiddenItems = new Map<string, Set<string>>();
let snapshotHiddenKeys = new Set<string>();
let loadPromise: Promise<void> | null = null;

type RevealListener = (messageId: string) => void;
const revealListeners = new Set<RevealListener>();

export function addOnRevealListener(listener: RevealListener) {
    revealListeners.add(listener);
}

export function removeOnRevealListener(listener: RevealListener) {
    revealListeners.delete(listener);
}

function notifyRevealed(messageId: string) {
    for (const listener of revealListeners) {
        try {
            listener(messageId);
        } catch (e) {
            logger.error("Reveal listener failed:", e);
        }
    }
}

export function normalizeMediaUrl(rawUrl?: string): string {
    if (!rawUrl) return "";

    const parsed = parseUrl(rawUrl);
    if (!parsed) return rawUrl;

    const host = parsed.hostname.toLowerCase();
    if (host === "cdn.discordapp.com" || host === "media.discordapp.net") {
        if (parsed.pathname.startsWith("/attachments/") || parsed.pathname.startsWith("/ephemeral-attachments/")) {
            return `discord-att:${parsed.pathname}`;
        }
        return `discord-cdn:${parsed.pathname}`;
    }

    if (/^images-ext-\d+\.discordapp\.net$/.test(host)) {
        const httpsIdx = parsed.pathname.indexOf("/https/");
        const httpIdx = parsed.pathname.indexOf("/http/");
        const idx = httpsIdx !== -1 ? httpsIdx + 1 : httpIdx !== -1 ? httpIdx + 1 : -1;
        if (idx !== -1) {
            return parsed.pathname.slice(idx).replace(/^(https?)\//, "$1://");
        }
    }

    for (const param of ["ex", "is", "hm", "width", "height", "format", "quality", "size", "animated", "passthrough"]) {
        parsed.searchParams.delete(param);
    }

    parsed.hash = "";
    return parsed.toString();
}

export const getAttachmentKey = (att: Pick<MessageAttachment, "id">) => `att:${att.id}`;
export const getStickerKey = (sticker: Pick<StickerItem, "id">) => `stk:${sticker.id}`;

export function getEmbedMediaKey(media: Pick<EmbedMedia, "url" | "proxyURL">): string {
    return `emb-img:${normalizeMediaUrl(media.url || media.proxyURL)}`;
}

export function getEmbedKey(embed: Embed): string {
    const primaryUrl =
        embed.video?.url ||
        embed.video?.proxyURL ||
        embed.image?.url ||
        embed.image?.proxyURL ||
        embed.images?.[0]?.url ||
        embed.images?.[0]?.proxyURL ||
        embed.thumbnail?.url ||
        embed.thumbnail?.proxyURL ||
        embed.url;

    const norm = normalizeMediaUrl(primaryUrl);
    return norm ? `emb:${norm}` : `emb-id:${embed.id}`;
}

function getEmbedCandidateKeys(embed: Embed): string[] {
    const keys = [getEmbedKey(embed)];
    const medias = [embed.video, embed.image, embed.thumbnail];
    for (const media of medias) {
        if (!media) continue;
        const norm = normalizeMediaUrl(media.url || media.proxyURL);
        if (norm) keys.push(`emb:${norm}`);
    }
    return keys;
}

function rebuildSnapshotKeys() {
    const next = new Set<string>();
    for (const keys of hiddenItems.values()) {
        for (const key of keys) {
            next.add(key);
        }
    }
    snapshotHiddenKeys = next;
}

function ensureLoaded() {
    if (!loadPromise) {
        loadPromise = (async () => {
            const [rawIds, rawItems] = await Promise.all([
                get<Set<string>>(KEY),
                get<Map<string, Set<string>>>(ITEMS_KEY)
            ]);

            hiddenMessages = rawIds instanceof Set ? rawIds : new Set();
            hiddenItems = rawItems instanceof Map ? rawItems : new Map();
            rebuildSnapshotKeys();
        })();
    }

    return loadPromise;
}

const saveHiddenMessages = (ids: Set<string>) => set(KEY, ids);
const saveHiddenItems = (items: Map<string, Set<string>>) => set(ITEMS_KEY, items);

migratePluginSettings("HideMedia", "HideAttachments");

const hasMedia = (msg: BasicMessage) =>
    msg.attachments.length > 0 ||
    msg.embeds.length > 0 ||
    msg.stickerItems.length > 0 ||
    msg.components.length > 0;

function getEffectiveMessageId(msg: BasicMessage | undefined, rootMessageId?: string): string | undefined {
    return rootMessageId ?? (msg as { id?: string; } | undefined)?.id;
}

function getHiddenKeySet(messageId?: string): Set<string> | undefined {
    if (messageId) return hiddenItems.get(messageId);
    return snapshotHiddenKeys.size > 0 ? snapshotHiddenKeys : undefined;
}

function isAttachmentHidden(hiddenSet: Set<string>, att: MessageAttachment): boolean {
    return hiddenSet.has(getAttachmentKey(att));
}

function isStickerHidden(hiddenSet: Set<string>, sticker: StickerItem): boolean {
    return hiddenSet.has(getStickerKey(sticker));
}

function isEmbedHidden(hiddenSet: Set<string>, embed: Embed): boolean {
    if (getEmbedCandidateKeys(embed).some(key => hiddenSet.has(key))) {
        return true;
    }

    if (embed.images?.length === 1) {
        const single = embed.images[0];
        const norm = normalizeMediaUrl(single.url || single.proxyURL);
        return hiddenSet.has(getEmbedMediaKey(single)) || (!!norm && hiddenSet.has(`emb:${norm}`));
    }

    return false;
}

function filterSingleEmbed(hiddenSet: Set<string>, embed: Embed): Embed | null {
    if (isEmbedHidden(hiddenSet, embed)) return null;

    if (embed.images && embed.images.length > 1) {
        const filteredImages = embed.images.filter(img => {
            const norm = normalizeMediaUrl(img.url || img.proxyURL);
            return !hiddenSet.has(getEmbedMediaKey(img)) && (!norm || !hiddenSet.has(`emb:${norm}`));
        });

        if (filteredImages.length === 0) return null;
        if (filteredImages.length < embed.images.length) {
            return {
                ...embed,
                images: filteredImages,
                image: filteredImages[0]
            };
        }
    }

    return embed;
}

function setMessageProp<T extends BasicMessage>(msg: T, key: string, value: any): T {
    if (typeof (msg as any).set === "function") {
        return (msg as any).set(key, value);
    }
    return { ...msg, [key]: value };
}

export function isMessageHidden(messageId: string): boolean {
    return hiddenMessages.has(messageId) || (hiddenItems.get(messageId)?.size ?? 0) > 0;
}

export async function hideMessage(channelId: string, messageId: string) {
    await ensureLoaded();
    if (hiddenMessages.has(messageId)) return;

    hiddenMessages.add(messageId);
    await saveHiddenMessages(hiddenMessages);
    updateMessage(channelId, messageId);
}

export async function showMessage(channelId: string, messageId: string) {
    await ensureLoaded();

    const changedMessages = hiddenMessages.delete(messageId);
    const changedItems = hiddenItems.delete(messageId);

    if (!changedMessages && !changedItems) return;

    if (changedMessages) await saveHiddenMessages(hiddenMessages);
    if (changedItems) {
        rebuildSnapshotKeys();
        await saveHiddenItems(hiddenItems);
    }

    notifyRevealed(messageId);
    updateMessage(channelId, messageId);
}

export async function hideMediaItems(channelId: string, messageId: string, itemKeys: string[]) {
    if (!itemKeys.length) return;
    await ensureLoaded();

    let setForMsg = hiddenItems.get(messageId);
    if (!setForMsg) {
        setForMsg = new Set();
        hiddenItems.set(messageId, setForMsg);
    }

    let changed = false;
    for (const key of itemKeys) {
        if (!setForMsg.has(key)) {
            setForMsg.add(key);
            snapshotHiddenKeys.add(key);
            changed = true;
        }
    }

    if (!changed) return;

    await saveHiddenItems(hiddenItems);
    updateMessage(channelId, messageId);
}

export function hideMediaItem(channelId: string, messageId: string, itemKey: string) {
    return hideMediaItems(channelId, messageId, [itemKey]);
}

async function toggleHide(channelId: string, messageId: string) {
    await ensureLoaded();
    if (isMessageHidden(messageId)) {
        await showMessage(channelId, messageId);
    } else {
        await hideMessage(channelId, messageId);
    }
}

function countHiddenAndVisibleMedia(msg: BasicMessage, hiddenSet: Set<string>) {
    let hiddenCount = 0;
    let visibleCount = 0;

    for (const att of msg.attachments) {
        if (isAttachmentHidden(hiddenSet, att)) hiddenCount++;
        else visibleCount++;
    }

    for (const embed of msg.embeds) {
        if (embed.images && embed.images.length > 1) {
            if (isEmbedHidden(hiddenSet, embed)) {
                hiddenCount += embed.images.length;
                continue;
            }
            for (const img of embed.images) {
                const norm = normalizeMediaUrl(img.url || img.proxyURL);
                if (hiddenSet.has(getEmbedMediaKey(img)) || (norm && hiddenSet.has(`emb:${norm}`))) {
                    hiddenCount++;
                } else {
                    visibleCount++;
                }
            }
        } else {
            if (isEmbedHidden(hiddenSet, embed)) hiddenCount++;
            else visibleCount++;
        }
    }

    for (const sticker of msg.stickerItems) {
        if (isStickerHidden(hiddenSet, sticker)) hiddenCount++;
        else visibleCount++;
    }

    return { hiddenCount, visibleCount };
}

export default definePlugin({
    name: "HideMedia",
    description: "Hide attachments and embeds for individual messages via hover button",
    tags: ["Chat", "Appearance"],
    authors: [Devs.Ven, Devs.c0nnorgg],
    dependencies: ["MessageUpdaterAPI"],

    patches: [{
        find: "this.renderAttachments(",
        replacement: [
            {
                match: /(?<=\i=)this\.render(Attachments|Embeds|StickersAccessories)\((\i)\)/g,
                replace: "$self.shouldHide($2,this?.props?.message?.id)?null:this.render$1($self.filter$1($2,this?.props?.message?.id))"
            },
            {
                match: /(?<=\i=)this\.renderComponentAccessories\((\i)\)/,
                replace: "$self.renderComponentOrHidden($1,this?.props?.message?.id,()=>$&)"
            }
        ]
    }],

    messagePopoverButton: {
        icon: ImageInvisible,
        render(msg) {
            if (!hasMedia(msg) && !msg.messageSnapshots?.some(s => hasMedia(s.message))) return null;

            const isHidden = isMessageHidden(msg.id);

            return {
                label: isHidden ? "Show Media" : "Hide Media",
                icon: isHidden ? ImageVisible : ImageInvisible,
                onClick: () => toggleHide(msg.channel_id, msg.id)
            };
        },
    },

    renderMediaHidden(message: BasicMessage) {
        return (
            <span className={classes("vc-hideAttachments-accessory", !message.content && "vc-hideAttachments-no-content")}>
                Media Hidden
            </span>
        );
    },

    renderPartialMediaHidden(hiddenCount: number) {
        return (
            <span className="vc-hideAttachments-accessory">
                {hiddenCount} Media Hidden
            </span>
        );
    },

    renderComponentOrHidden(message: BasicMessage, rootMessageId: string | undefined, renderOriginal: () => ReactNode): ReactNode {
        try {
            const messageId = getEffectiveMessageId(message, rootMessageId);
            if (messageId && hiddenMessages.has(messageId)) {
                return this.renderMediaHidden(message);
            }

            const hiddenSet = getHiddenKeySet(messageId);
            if (!hiddenSet?.size || !message) {
                return renderOriginal();
            }

            const { hiddenCount, visibleCount } = countHiddenAndVisibleMedia(message, hiddenSet);
            if (hiddenCount === 0) {
                return renderOriginal();
            }

            if (visibleCount === 0) {
                if (!message.components?.length) {
                    return this.renderMediaHidden(message);
                }
                return (
                    <>
                        {renderOriginal()}
                        {this.renderMediaHidden(message)}
                    </>
                );
            }

            return (
                <>
                    {renderOriginal()}
                    {this.renderPartialMediaHidden(hiddenCount)}
                </>
            );
        } catch (e) {
            logger.error("Failed to render component or hidden accessory:", e);
            return renderOriginal();
        }
    },

    filterAttachments(message: BasicMessage, rootMessageId?: string) {
        try {
            if (!message?.attachments?.length) return message;
            const hiddenSet = getHiddenKeySet(getEffectiveMessageId(message, rootMessageId));
            if (!hiddenSet?.size) return message;

            const filtered = message.attachments.filter(att => !isAttachmentHidden(hiddenSet, att));
            if (filtered.length === message.attachments.length) return message;

            return setMessageProp(message, "attachments", filtered);
        } catch (e) {
            logger.error("Failed to filter attachments:", e);
            return message;
        }
    },

    filterEmbeds(message: BasicMessage, rootMessageId?: string) {
        try {
            if (!message?.embeds?.length) return message;
            const hiddenSet = getHiddenKeySet(getEffectiveMessageId(message, rootMessageId));
            if (!hiddenSet?.size) return message;

            let changed = false;
            const filtered: Embed[] = [];

            for (const embed of message.embeds) {
                const nextEmbed = filterSingleEmbed(hiddenSet, embed);
                if (nextEmbed !== embed) changed = true;
                if (nextEmbed) filtered.push(nextEmbed);
            }

            if (!changed) return message;
            return setMessageProp(message, "embeds", filtered);
        } catch (e) {
            logger.error("Failed to filter embeds:", e);
            return message;
        }
    },

    filterStickersAccessories(message: BasicMessage, rootMessageId?: string) {
        try {
            if (!message?.stickerItems?.length) return message;
            const hiddenSet = getHiddenKeySet(getEffectiveMessageId(message, rootMessageId));
            if (!hiddenSet?.size) return message;

            const filtered = message.stickerItems.filter(stk => !isStickerHidden(hiddenSet, stk));
            if (filtered.length === message.stickerItems.length) return message;

            return setMessageProp(message, "stickerItems", filtered);
        } catch (e) {
            logger.error("Failed to filter stickers:", e);
            return message;
        }
    },

    async start() {
        await ensureLoaded();
    },

    stop() {
        hiddenMessages.clear();
        hiddenItems.clear();
        snapshotHiddenKeys.clear();
        loadPromise = null;
    },

    shouldHide(messageOrId?: BasicMessage | string, rootMessageId?: string) {
        try {
            if (typeof messageOrId === "string") {
                return hiddenMessages.has(messageOrId);
            }

            const messageId = getEffectiveMessageId(messageOrId, rootMessageId);
            return !!messageId && hiddenMessages.has(messageId);
        } catch {
            return false;
        }
    },

    hideMessage,
    showMessage,
    hideMediaItem,
    hideMediaItems,
    isMessageHidden,
});
