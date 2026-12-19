// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import * as config from "../config.js";
import { errorName, log } from "../log.js";
import { Observable } from "../util/observable.js";
import { type AgentMemory, MemoryError, type MemoryHit, type MemoryStats } from "./store.js";
import { decodedText } from "../privacyFilter/storedText.js";

/** An exchange Settings › Memory lists, decoded: what the agent did with its values, never their ids. Its entries stay in
 * the main process. */
export interface MemoryEntry {
  memId: string;
  dateMs: number;
  content: string;
}

/** Settings › Memory, as the window shows it. */
export interface MemoryPageState {
  /** The size limit chosen (bytes); null, "Not set", while the user's limit is unknown
   * (`AppSettings.memorySizeLimit`). */
  sizeLimit: number | null;
  /** What memory holds; null while it is read, or when it couldn't be (`unavailable`). */
  usage: MemoryStats | null;
  /** The memory helper couldn't say what memory holds. */
  unavailable: boolean;
  /** The search typed, empty for the newest exchanges. */
  query: string;
  /** The exchanges listed: the newest first, or the best matches. */
  entries: MemoryEntry[];
  /** The list couldn't be read: `refused`, the helper refused the search (words its search can't
   * take, such as "re: invoice" or "50%"); `failed`, it couldn't answer. What memory holds still
   * shows. */
  searchFailed: "refused" | "failed" | null;
  /** What the last change did ("Size limit set to 100 MB."), until the next. */
  status: string | null;
}

/** `text` in the parts Settings › Memory shows it in, each of `query`'s search words marked (`match`),
 * as Thunderbird's Chat History marks them (#246): the words of at least
 * `config.memoryHighlightMinLength` characters, wherever they occur and whatever their case, the
 * longer word where two start at one place. Without such a word, all of it unmarked. */
export function memoryHighlights(text: string, query: string): { text: string; match: boolean }[] {
  const words = query
    .split(/\s+/)
    .filter((word) => word.length >= config.memoryHighlightMinLength)
    .sort((a, b) => b.length - a.length);
  if (words.length === 0) return [{ text, match: false }];
  const pattern = new RegExp(words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi");
  const parts: { text: string; match: boolean }[] = [];
  let at = 0;
  for (const found of text.matchAll(pattern)) {
    if (found.index > at) parts.push({ text: text.slice(at, found.index), match: false });
    parts.push({ text: found[0], match: true });
    at = found.index + found[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), match: false });
  return parts;
}

/** A size as Settings shows it, as Thunderbird's Chat History does: "1.9 MB", "1 GB". */
export function formatBytes(bytes: number): string {
  const units = ["KB", "MB", "GB"];
  let value = Math.max(0, bytes) / 1_024;
  let unit = 0;
  while (value >= 1_024 && unit < units.length - 1) {
    value /= 1_024;
    unit += 1;
  }
  const rounded = value >= 100 || Number.isInteger(value) ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[unit] ?? ""}`;
}

/**
 * Settings › Memory (ADR-DESK-061), a port of Thunderbird's Chat History tab: how much memory holds
 * against the size limit, the limit to choose, the exchanges (searchable), each removable, and a
 * Clear All. Read when the page shows; before the helper first ran (agent mode never chosen) there is
 * nothing to read, and the helper isn't started for it (its first start downloads its model).
 */
export class MemoryPage extends Observable {
  private current: MemoryPageState;
  /** Counts the reads, so only the latest one shows. */
  private reads = 0;

  constructor(
    private readonly store: AgentMemory,
    /** Whether memory's database exists on this computer (the helper has ever run). */
    private readonly exists: () => boolean,
    private readonly settings: { readonly memorySizeLimit: number | null; setMemorySizeLimit(value: number): boolean },
    /** The keyed ids a search may stand under in stored AI text (`searchIds`), so a search of a value finds the
     * exchanges that keep it as an id. */
    private readonly ids: (query: string) => string[],
  ) {
    super();
    this.current = { sizeLimit: settings.memorySizeLimit, usage: null, unavailable: false, query: "", entries: [], searchFailed: null, status: null };
  }

  get state(): MemoryPageState {
    return this.current;
  }

  /** Reads memory afresh, for the search shown (`query`; the one shown when omitted). What memory
   * holds and the list are read apart: a search the helper refuses empties only the list. */
  async load(query = this.current.query): Promise<void> {
    this.reads += 1;
    const read = this.reads;
    this.update({ query, sizeLimit: this.settings.memorySizeLimit });
    if (!this.exists()) {
      this.update({ usage: { docs: 0, usedBytes: 0 }, unavailable: false, entries: [], searchFailed: null });
      return;
    }
    const search = async (): Promise<MemoryHit[]> => {
      const words = query.trim();
      return this.store.search({ query: words, from: "", to: "", limit: config.memoryListLimit, ...(words === "" ? {} : { ids: this.ids(words) }) });
    };
    const [usage, hits] = await Promise.allSettled([this.store.stats(), search()]);
    if (read !== this.reads) return;
    if (usage.status === "rejected") log.error(`MemoryPage: memory couldn't be read: ${errorName(usage.reason)}`);
    if (hits.status === "rejected") log.error(`MemoryPage: memory couldn't be searched: ${errorName(hits.reason)}`);
    this.update({
      usage: usage.status === "fulfilled" ? usage.value : null,
      unavailable: usage.status === "rejected",
      entries: hits.status === "fulfilled" ? hits.value.map(({ memId, dateMs, content, privacyValues }) => ({ memId, dateMs, content: decodedText(content, privacyValues ?? []) })) : [],
      searchFailed: hits.status === "fulfilled" ? null : hits.reason instanceof MemoryError ? "refused" : "failed",
    });
  }

  /** Keeps `value` as the size limit, and applies it now: the oldest exchanges go until memory fits,
   * or as many as the helper's time allows, and the helper goes on deleting the rest while idle. */
  async setSizeLimit(value: number): Promise<void> {
    if (!this.settings.setMemorySizeLimit(value)) throw new Error("That size limit couldn't be saved. Try again.");
    const size = formatBytes(value);
    let status = `Size limit set to ${size}.`;
    if (this.exists()) {
      try {
        const { removed, withinLimit } = await this.store.trim(value);
        if (removed > 0) status += removed === 1 ? " Removed the oldest request." : ` Removed the ${removed} oldest requests.`;
        if (!withinLimit) status += " Deleting older memory…";
      } catch (error) {
        log.error(`MemoryPage: the size limit couldn't be applied: ${errorName(error)}`);
        status = `Size limit set to ${size}. It applies with the next request kept.`;
      }
    }
    this.update({ status });
    await this.load();
  }

  /** Removes one exchange, then reads the list for `query` (the one shown when omitted). */
  async remove(memID: string, query?: string): Promise<void> {
    await this.store.remove([memID]);
    this.update({ status: null });
    await this.load(query);
  }

  /** Removes every exchange older than `days` days (#247), as Thunderbird's Delete Old: the newest of
   * them listed by date `config.memoryRemoveOldFetchRows` at a time, with the shortest preview (only
   * their ids are read), and each page removed before the next is listed, so the next listing is the
   * next page; until a page comes short, or one removes nothing (what is left can't be removed). Says
   * how many went; stopped by a failure, says how many went before it. The list is read again for
   * `query` (the one shown when omitted). */
  async removeOlderThan(days: number, query?: string): Promise<void> {
    const to = new Date(Date.now() - days * 24 * 60 * 60 * 1_000 - 1).toISOString();
    const older = `older than ${days} ${days === 1 ? "day" : "days"}`;
    let removed = 0;
    try {
      while (this.exists()) {
        const limit = config.memoryRemoveOldFetchRows;
        const page = await this.store.search({ query: "", from: "", to, limit, previewChars: config.memoryRemoveOldPreviewChars });
        const count = page.length === 0 ? 0 : await this.store.remove(page.map((hit) => hit.memId));
        removed += count;
        if (page.length < limit) break;
        if (count === 0) throw new Error("nothing removed");
      }
    } catch (error) {
      log.error(`MemoryPage: old requests couldn't be removed: ${errorName(error)}`);
      this.update({ status: null });
      await this.load(query);
      throw new Error(removed === 0 ? `Requests ${older} couldn't be removed. Try again.` : `Removed ${requests(removed)} ${older}, then stopped. Try again.`, { cause: error });
    }
    this.update({ status: removed === 0 ? `No requests ${older}.` : `Removed ${requests(removed)} ${older}.` });
    await this.load(query);
  }

  /** Removes everything memory holds; says so only once it is done. Asked of memory whether or not
   * its database exists: a clear cut short can have deleted the database file and left its
   * write-ahead log, which holds the latest exchanges, and the next Clear All must remove it. The list
   * is read again for `query` (the one shown when omitted). */
  async clear(query?: string): Promise<void> {
    try {
      await this.store.clear();
    } catch (error) {
      log.error(`MemoryPage: memory couldn't be cleared: ${errorName(error)}`);
      this.update({ status: null });
      await this.load(query);
      throw new Error("Memory couldn't be cleared. Try again.", { cause: error });
    }
    this.update({ status: "Memory cleared." });
    await this.load(query);
  }

  private update(change: Partial<MemoryPageState>): void {
    this.current = { ...this.current, ...change };
    this.changed();
  }
}

/** "1 request", "12 requests". */
function requests(count: number): string {
  return `${count} ${count === 1 ? "request" : "requests"}`;
}
