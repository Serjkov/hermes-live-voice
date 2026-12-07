import { label, record, rows } from "./music-assistant-contract.js";

interface QueueItem {
  id?: string;
  uri?: string;
  name?: string;
  artist?: string;
  index?: number;
}

export interface MusicQueue {
  id?: string;
  ownerName?: string;
  index?: number;
  count?: number;
  shuffle?: boolean;
  repeat?: string;
  current?: QueueItem;
  upcoming: QueueItem[];
}

export function readMusicQueue(value: unknown, isBuiltin: boolean): MusicQueue | undefined {
  const queue = record(value);
  if (!queue || queue.available === false) return undefined;
  const index = readInteger(queue.current_index);
  const items = rows(queue, "items").map(readQueueItem);
  return {
    id: typeof queue.queue_id === "string" ? queue.queue_id : undefined,
    ownerName: isBuiltin && typeof queue.queue === "string" ? queue.queue : undefined,
    index,
    count: readInteger(queue.item_count),
    shuffle: typeof queue.shuffle === "boolean" ? queue.shuffle : undefined,
    repeat: typeof queue.repeat === "string" ? queue.repeat : undefined,
    current: isBuiltin ? readQueueItem(record(queue.current_item)) : items.find((item) => item?.index === index && index !== undefined),
    upcoming: isBuiltin ? rows(queue, "next_items").flatMap((item) => readQueueItem(item) ?? [])
      : items.filter((item): item is QueueItem => item !== undefined && item.index !== index),
  };
}

function readQueueItem(item: Record<string, unknown> | undefined): QueueItem | undefined {
  if (!item) return undefined;
  return {
    id: typeof item.item_id === "string" ? item.item_id : undefined,
    uri: typeof item.uri === "string" ? item.uri : undefined,
    name: label(item.name),
    artist: label(Array.isArray(item.artists) ? item.artists.join(", ") : undefined),
    index: readInteger(item.index),
  };
}

function readInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function getQueueItemKey(item: QueueItem | undefined): string | undefined {
  return item?.id ?? item?.uri ?? (item?.name ? JSON.stringify([item.name, item.artist]) : undefined);
}

export function listQueueItems(queue: MusicQueue | undefined): QueueItem[] {
  return queue?.current ? [queue.current, ...queue.upcoming] : queue?.upcoming ?? [];
}

export function projectMusicQueue(queue: MusicQueue | undefined) {
  const project = ({ name, artist }: QueueItem) => ({ title: name, artist });
  return queue ? {
    current: queue.current && project(queue.current), upcoming: queue.upcoming.map(project),
    count: queue.count, shuffle: queue.shuffle, repeat: queue.repeat,
  } : null;
}
