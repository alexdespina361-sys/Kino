import { lookup } from "node:dns/promises";
import { mkdir, readFile, readdir, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";
import type { SubtitleTrack } from "../../shared";
import { isPublicAddress } from "../resolvers/ip";
import { extractSubtitlesFromArchive } from "./unzip";
import { guardedLookup } from "../resolvers/safe-fetch";

export interface RomanianSubtitle {
  id: string;
  label: string;
  vtt: string;
  source: "subs.ro" | "subtitrari-noi" | "regielive" | "titrari.ro" | "opensubtitles";
  release?: string;
}

export interface SubtitleSearchParams {
  imdbId?: string;
  tmdbId?: string | number;
  title?: string;
  year?: number | string;
  season?: number | string;
  episode?: number | string;
}

export const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
export const MAX_ARCHIVE_FILES = 400;

export const MAX_KEPT_TITLES = 300;
export const MAX_KEPT_CHARS = 64 * 1024 * 1024;

export async function readCapped(res: Response, max: number): Promise<Buffer | undefined> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    return undefined;
  }
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function pageText(res: Response): Promise<string | undefined> {
  return (await readCapped(res, MAX_PAGE_BYTES))?.toString("utf8");
}

export function isListedFile(link: string): boolean {
  try {
    const url = new URL(link);
    return url.protocol === "https:" && !url.username && !url.password && (url.hostname === "strem.io" || url.hostname.endsWith(".strem.io"));
  } catch {
    return false;
  }
}

const sitePools = new WeakMap<(address: string) => boolean, Agent>();
function sitePool(isAllowed: (address: string) => boolean): Agent {
  let pool = sitePools.get(isAllowed);
  if (!pool) {
    pool = new Agent({ connect: { lookup: guardedLookup(isAllowed) } });
    sitePools.set(isAllowed, pool);
  }
  return pool;
}

const guardedSend = (isAllowed: (address: string) => boolean): typeof fetch =>
  ((input: string | URL, init?: RequestInit) =>
    undiciFetch(input, { ...(init as UndiciRequestInit), headers: Object.fromEntries(new Headers(init?.headers)), dispatcher: sitePool(isAllowed) })) as unknown as typeof fetch;

const addressesOf = async (host: string): Promise<string[]> => (await lookup(host, { all: true })).map((found) => found.address);

function within<T>(promise: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function siteFetch(send?: typeof fetch, isAllowed: (address: string) => boolean = isPublicAddress, resolve: (host: string) => Promise<string[]> = addressesOf): typeof fetch {
  const sending = send ?? guardedSend(isAllowed);
  const check = async (url: URL, signal: AbortSignal | null | undefined): Promise<void> => {
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("not a web address");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host) ? [host] : await within(resolve(host), signal);
    if (addresses.length === 0 || addresses.some((address) => !isAllowed(address))) throw new Error("address not allowed");
  };
  return async (input, init) => {
    let url = new URL(input instanceof Request ? input.url : String(input));
    let ask: RequestInit = { ...init, redirect: "manual" };
    for (let hop = 0; hop <= 5; hop++) {
      await check(url, ask.signal);
      const res = await sending(url, ask);
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!location) return res;
      await res.body?.cancel().catch(() => {});
      const next = new URL(location, url);
      const headers = new Headers(ask.headers);
      if (next.origin !== url.origin) headers.delete("cookie");
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && ask.method === "POST")) {
        headers.delete("content-type");
        ask = { ...ask, method: "GET", body: undefined };
      }
      ask = { ...ask, headers };
      url = next;
    }
    throw new Error("too many redirects");
  };
}

export function episodeId(id: string, season: number | undefined, episode: number | undefined): string {
  if (!season || !episode) return id;
  const suffix = `_s${season}e${episode}`;
  return id.endsWith(suffix) ? id : `${id}${suffix}`;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const win1250Decoder = new TextDecoder("windows-1250", { fatal: false });

export function normalizeRomanianText(text: string): string {
  return text
    .replace(/\u015E/g, "Ș")
    .replace(/\u015F/g, "ș")
    .replace(/\u0162/g, "Ț")
    .replace(/\u0163/g, "ț");
}

export function decodeSubtitleBytes(buf: Buffer | Uint8Array): string {
  const nodeBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const utf8 = utf8Decoder.decode(nodeBuf);
  if (utf8.includes("\uFFFD") || (/[\x80-\xFF]/.test(utf8) && !/[ăîâșțĂÎÂȘȚşţŞŢ]/.test(utf8))) {
    try {
      const win = win1250Decoder.decode(nodeBuf);
      if (/[ăîâșțĂÎÂȘȚşţŞŢ]/.test(win)) {
        return normalizeRomanianText(win);
      }
    } catch {
    }
  }
  return normalizeRomanianText(utf8);
}

export function srtToVtt(srt: string): string {
  let clean = srt.replace(/^\uFEFF/, "").trim();
  if (clean.startsWith("WEBVTT")) return clean;
  clean = clean.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
  return `WEBVTT\n\n${clean}`;
}

export function extractSrtFromZip(zipBuf: Buffer): Array<{ name: string; content: string }> {
  const files: Array<{ name: string; content: string }> = [];
  let pos = 0;
  while (pos < zipBuf.length - 4) {
    if (zipBuf.readUInt32LE(pos) === 0x04034b50) {
      if (pos + 30 > zipBuf.length || files.length >= MAX_ARCHIVE_FILES) break;
      const method = zipBuf.readUInt16LE(pos + 8);
      const cSize = zipBuf.readUInt32LE(pos + 18);
      const fnLen = zipBuf.readUInt16LE(pos + 26);
      const extraLen = zipBuf.readUInt16LE(pos + 28);
      const name = zipBuf.subarray(pos + 30, pos + 30 + fnLen).toString("utf8");
      const dataStart = pos + 30 + fnLen + extraLen;
      const data = zipBuf.subarray(dataStart, dataStart + cSize);
      if (name.toLowerCase().endsWith(".srt")) {
        try {
          if (method !== 8 && data.length > MAX_FILE_BYTES) throw new Error("too large");
          const raw = method === 8 ? zlib.inflateRawSync(data, { maxOutputLength: MAX_FILE_BYTES }) : data;
          const text = decodeSubtitleBytes(raw);
          if (text.length > 10) {
            files.push({ name, content: text });
          }
        } catch {
        }
      }
      pos = dataStart + cSize;
    } else {
      pos++;
    }
  }
  return files;
}

export const wordsOf = (text: string): string[] =>
  text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/['’`]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

export const isEnglishFile = (name: string): boolean => {
  const words = wordsOf(name);
  return words.some((word) => word === "english" || word === "eng") && !words.some((word) => ["ro", "rom", "romana", "romanian", "romaneste"].includes(word));
};

export function matchesEpisode(fileName: string, season: number, episode: number): boolean {
  const base = (fileName.split("/").pop() ?? fileName).toLowerCase();
  const sePairs = [...base.matchAll(/\bs0*(\d{1,2})\s*[.\-_]?\s*e0*(\d{1,3})\b|\b0*(\d{1,2})\s*x\s*0*(\d{1,3})\b/gi)];
  if (sePairs.length > 0) {
    return sePairs.some((m) => Number(m[1] ?? m[3]) === season && Number(m[2] ?? m[4]) === episode);
  }
  const seasonMarkers = [...base.matchAll(/(?:^|[^a-z0-9])(?:season|sezonul|sezon|s)[\s._-]*0*(\d{1,2})(?=[^a-z0-9]|$)/gi)].map((m) => Number(m[1]));
  if (seasonMarkers.length > 0 && !seasonMarkers.includes(season)) {
    return false;
  }
  if (seasonMarkers.includes(season)) {
    return new RegExp(`(?:^|[^a-z0-9])(?:episodul|episod|episode|ep|e)[\\s._-]*0*${episode}(?!\\d)`, "i").test(base);
  }
  return new RegExp(`(?:^|[^a-z0-9])(?:episodul|episod|episode|ep|e)[\\s._-]*0*${episode}(?!\\d)`, "i").test(base);
}

function isArchiveMagic(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
  const isRar = buf[0] === 0x52 && buf[1] === 0x61 && buf[2] === 0x72 && buf[3] === 0x21;
  return isZip || isRar;
}

function matchesSubsRoSeason(slug: string, season?: number): boolean {
  if (!season) return true;
  const rangeMatch = slug.match(/sezon(?:ul|ele)?[-_\s]+(\d+)[-_\s]+(\d+)(?!\d)/i);
  if (rangeMatch) {
    const startS = Number(rangeMatch[1]);
    const endS = Number(rangeMatch[2]);
    return season >= startS && season <= endS;
  }
  const singleMatch = slug.match(/sezon(?:ul)?[-_\s]+(\d+)(?!\d)/i);
  if (singleMatch) {
    return Number(singleMatch[1]) === season;
  }
  return !slug.includes("sezon");
}

export class RomanianSubtitleManager {
  private cache = new Map<string, RomanianSubtitle[]>();
  private subtitleById = new Map<string, string>();
  private keptChars = 0;
  private pending = new Map<string, Promise<RomanianSubtitle[]>>();
  private dataDir?: string;
  private readonly get: typeof fetch;

  constructor(dataDir?: string, get: typeof fetch = siteFetch()) {
    this.dataDir = dataDir;
    this.get = get;
  }

  getVtt(subId: string): string | undefined {
    return this.subtitleById.get(subId);
  }

  async getSubtitles(params: SubtitleSearchParams): Promise<SubtitleTrack[]> {
    const s = params.season ? Number(params.season) : undefined;
    const e = params.episode ? Number(params.episode) : undefined;
    const key = `${params.imdbId || params.tmdbId || params.title}:${s || 0}:${e || 0}`;

    let cached = this.cache.get(key);
    if (cached) this.keep(key, cached);
    if (!cached) {
      let underway = this.pending.get(key);
      if (!underway) {
        underway = this.find(key, params).finally(() => this.pending.delete(key));
        this.pending.set(key, underway);
      }
      cached = await underway;
    }

    return cached.map((sub, idx) => ({
      id: 9000 + idx,
      url: `/api/subtitles/ro/${sub.id}.vtt`,
      label: sub.label.slice(0, 100),
      lang: "ron",
    }));
  }

  private async find(key: string, params: SubtitleSearchParams): Promise<RomanianSubtitle[]> {
    let subs = this.dataDir ? await this.loadFromDisk(key) : undefined;
    if (!subs) {
      subs = await this.fetchAll(params);
      if (this.dataDir && subs.length > 0) void this.saveToDisk(key, subs);
    }
    const season = params.season ? Number(params.season) : undefined;
    const episode = params.episode ? Number(params.episode) : undefined;
    subs = subs.map((sub) => ({ ...sub, id: episodeId(sub.id, season, episode) }));
    this.keep(key, subs);
    return subs;
  }

  private keep(key: string, subs: RomanianSubtitle[]): void {
    this.forget(key);
    this.cache.set(key, subs);
    for (const sub of subs) {
      if (!this.subtitleById.has(sub.id)) this.keptChars += sub.vtt.length;
      this.subtitleById.set(sub.id, sub.vtt);
    }
    for (const oldest of this.cache.keys()) {
      if (oldest === key || (this.cache.size <= MAX_KEPT_TITLES && this.keptChars <= MAX_KEPT_CHARS)) break;
      this.forget(oldest);
    }
  }

  private forget(key: string): void {
    const subs = this.cache.get(key);
    if (!subs) return;
    this.cache.delete(key);
    for (const sub of subs) {
      let heldElsewhere = false;
      for (const others of this.cache.values()) if (others.some((other) => other.id === sub.id)) heldElsewhere = true;
      if (heldElsewhere) continue;
      const vtt = this.subtitleById.get(sub.id);
      if (vtt !== undefined && this.subtitleById.delete(sub.id)) this.keptChars -= vtt.length;
    }
  }

  private async fetchAll(params: SubtitleSearchParams): Promise<RomanianSubtitle[]> {
    const results: RomanianSubtitle[] = [];
    const seenHashes = new Set<string>();

    const addSub = (sub: RomanianSubtitle) => {
      const hash = `${sub.vtt.length}_${sub.vtt.slice(50, 150)}`;
      if (!seenHashes.has(hash)) {
        seenHashes.add(hash);
        results.push(sub);
      }
    };
    const quietly = (found: Promise<RomanianSubtitle[]>): Promise<RomanianSubtitle[]> => found.catch(() => []);

    const [subsRoSubs, subtNoiSubs, regieSubs, osSubs] = await Promise.all([
      quietly(this.fetchFromSubsRo(params)),
      quietly(this.fetchFromSubtitrariNoi(params)),
      params.title ? quietly(this.fetchFromRegieLive(params)) : Promise.resolve([]),
      params.imdbId ? quietly(this.fetchFromOpenSubtitles(params)) : Promise.resolve([]),
    ]);
    for (const s of subsRoSubs) addSub(s);
    for (const s of subtNoiSubs) addSub(s);
    for (const s of regieSubs) addSub(s);
    for (const s of osSubs) addSub(s);

    if (false) {
      for (const s of await quietly(this.fetchFromOpenSubtitles(params))) addSub(s);
    }

    return results.slice(0, 10);
  }

  private async fetchFromSubsRo(params: SubtitleSearchParams): Promise<RomanianSubtitle[]> {
    const list: RomanianSubtitle[] = [];
    const imdbId = params.imdbId ? (params.imdbId.startsWith("tt") ? params.imdbId : `tt${params.imdbId}`) : undefined;
    const season = params.season ? Number(params.season) : undefined;
    const episode = params.episode ? Number(params.episode) : undefined;

    let matches: Array<[string, string, string]> = [];

    if (imdbId) {
      try {
        const directRes = await this.get(`https://subs.ro/subtitrari/imdbid/${encodeURIComponent(imdbId.replace(/^tt/i, ""))}`, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            Referer: "https://subs.ro/",
          },
          signal: AbortSignal.timeout(3_500),
        });
        if (directRes.ok) {
          const directHtml = (await pageText(directRes)) ?? "";
          const seenIds = new Set<string>();
          for (const m of directHtml.matchAll(/href="(?:https:\/\/subs\.ro)?\/subtitrare\/descarca\/([^\/"]+)\/(\d+)"/g)) {
            const slug = m[1]!;
            const id = m[2]!;
            if (!seenIds.has(id)) {
              seenIds.add(id);
              matches.push([m[0], slug, id]);
            }
          }
          for (const m of directHtml.matchAll(/href="(?:https:\/\/subs\.ro)?\/subtitrare\/([^\/"]+)\/(\d+)"/g)) {
            const slug = m[1]!;
            const id = m[2]!;
            if (slug !== "descarca" && !seenIds.has(id)) {
              seenIds.add(id);
              matches.push([m[0], slug, id]);
            }
          }
        }
      } catch {
        // Fall through to legacy antispam ajax search
      }
    }

    if (matches.length === 0) {
      const pageRes = await this.get("https://subs.ro/cautare", {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
        signal: AbortSignal.timeout(6_000),
      });
      if (!pageRes.ok) return list;
      const pageHtml = (await pageText(pageRes)) ?? "";
      const antispamMatch = pageHtml.match(/name="antispam"\s+value="([^"]+)"/);
      if (!antispamMatch) return list;
      const cookies = pageRes.headers.get("set-cookie") || "";

      const form = new URLSearchParams();
      form.set("antispam", antispamMatch[1]!);
      form.set("type", "subtitrari");
      if (imdbId) form.set("external_id", imdbId);
      if (params.title) form.set("titlu-film", params.title);
      form.set("limba", "ro");

      const searchRes = await this.get("https://subs.ro/ajax/search", {
        method: "POST",
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          "Content-Type": "application/x-www-form-urlencoded",
          "X-Requested-With": "XMLHttpRequest",
          Referer: "https://subs.ro/cautare",
          Cookie: cookies,
        },
        body: form.toString(),
        signal: AbortSignal.timeout(3_000),
      });
      if (!searchRes.ok) return list;
      const text = (await pageText(searchRes)) ?? "";

      matches = [...text.matchAll(/href="https:\/\/subs\.ro\/subtitrare\/([^\/]+)\/(\d+)"/g)].map(
        (m) => [m[0], m[1]!, m[2]!] as [string, string, string],
      );
    }

    const year = params.year ? Number(params.year) : NaN;
    const targetYear = Number.isFinite(year) ? year : undefined;
    const targets = params.title ? [wordsOf(params.title), wordsOf(params.title.replace(/['’`]/g, " "))] : [];

    const filteredMatches = matches.filter((m) => {
      const slug = m[1]!;
      if (season && !matchesSubsRoSeason(slug, season)) return false;
      if (imdbId) return true;
      if (targets.length === 0 || targets[0]!.length === 0) return true;
      const yMatch = slug.match(/-(\d{4})$/);
      const slugYear = yMatch ? Number(yMatch[1]) : undefined;
      if (targetYear && slugYear && Math.abs(slugYear - targetYear) > 1) return false;
      const slugBase = yMatch ? slug.slice(0, yMatch.index) : slug;
      const words = wordsOf(slugBase);
      return targets.some((target) => {
        const from = (at: number) => at >= 0 && target.every((word, n) => words[at + n] === word);
        const after = words[target.length];
        const atEnd = (target.length >= 2 || (targetYear !== undefined && slugYear !== undefined)) && from(words.length - target.length);
        return (from(0) && (after === undefined || /^(sezon|sezonul|season|seria|s\d+)$/.test(after))) || atEnd;
      });
    });
    const seasonScoped = season ? matches.filter((m) => matchesSubsRoSeason(m[1]!, season)) : matches;
    const chosenMatches = (filteredMatches.length > 0 ? filteredMatches : (imdbId ? seasonScoped : [])).slice(0, 3);

    const archives = await Promise.all(
      chosenMatches.map(async (m): Promise<RomanianSubtitle[]> => {
        const slug = m[1]!;
        const id = m[2]!;
        if (season && !matchesSubsRoSeason(slug, season)) return [];
        try {
          const dlUrl = `https://subs.ro/subtitrare/descarca/${slug}/${id}`;
          const dlRes = await this.get(dlUrl, {
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
              Referer: `https://subs.ro/subtitrare/${slug}/${id}`,
            },
            signal: AbortSignal.timeout(4_000),
          });
          if (!dlRes.ok) return [];
          const buf = await readCapped(dlRes, MAX_ARCHIVE_BYTES);
          if (!buf || !isArchiveMagic(buf)) return [];
          const found: RomanianSubtitle[] = [];
          const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
          const items = isZip
            ? extractSrtFromZip(buf).map((i) => ({ name: i.name, text: i.content }))
            : await extractSubtitlesFromArchive(buf);
          for (const item of items) {
            if (season && episode && !matchesEpisode(item.name, season, episode)) continue;
            const baseName = item.name.split("/").pop()?.replace(/\.(srt|vtt)$/i, "") || item.name;
            found.push({
              id: `subsro_${id}_${found.length + 1}`,
              label: `Romanian (Subs.ro) · ${baseName}`.slice(0, 100),
              vtt: srtToVtt(item.text),
              source: "subs.ro",
              release: baseName,
            });
          }
          return found;
        } catch {
          return [];
        }
      }),
    );
    for (const found of archives) list.push(...found);
    return list;
  }

  private async fetchFromSubtitrariNoi(params: SubtitleSearchParams): Promise<RomanianSubtitle[]> {
    const list: RomanianSubtitle[] = [];
    const query = params.title || (params.imdbId ? params.imdbId.replace(/^tt/, "") : undefined);
    if (!query) return list;

    const season = params.season ? Number(params.season) : undefined;
    const episode = params.episode ? Number(params.episode) : undefined;
    const isTv = Boolean(season && episode);

    const body = new URLSearchParams({
      search_q: "1",
      query_q: query,
      cautare: query,
      tip: isTv ? "1" : "2",
    });

    const res = await this.get("https://www.subtitrari-noi.ro/paginare_filme.php", {
      method: "POST",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Requested-With": "XMLHttpRequest",
        Referer: "https://www.subtitrari-noi.ro/",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return list;
    const html = (await pageText(res)) ?? "";

    const cardSlices = [...html.matchAll(/<a[^>]*href=['"][^'"]*id=(\d+)['"][^>]*>([^<]+)<\/a>([\s\S]*?)(?=<a[^>]*href=['"][^'"]*id=\d+|$)/g)];
    const targetYear = params.year ? Number(params.year) : undefined;
    const targetNorm = params.title ? wordsOf(params.title).join("") : "";
    const targetImdb = params.imdbId ? (params.imdbId.startsWith("tt") ? params.imdbId.toLowerCase() : `tt${params.imdbId.toLowerCase()}`) : undefined;
    const hasImdbLinks = Boolean(targetImdb && cardSlices.some((em) => /imdb\.com\/title\/tt\d+/i.test(em[3] ?? "")));

    const validZips: string[] = [];
    for (const em of cardSlices) {
      const entryTitle = em[2]!.trim();
      const cardBody = em[3] ?? "";
      const zipMatch = cardBody.match(/href="(?:\d+-)?((?:https?:\/\/(?:www\.)?subtitrari-noi\.ro)?\/Arhive\/[^"]+\.zip)"/);
      if (!zipMatch?.[1]) continue;
      const rawZip = zipMatch[1];
      const zipUrl = rawZip.startsWith("http") ? rawZip : new URL(rawZip, "https://www.subtitrari-noi.ro/").href;

      const cardImdb = cardBody.match(/imdb\.com\/title\/(tt\d+)/i)?.[1]?.toLowerCase();
      if (hasImdbLinks) {
        if (cardImdb && cardImdb === targetImdb) {
          validZips.push(zipUrl);
          if (validZips.length >= 2) break;
          continue;
        }
        if (cardImdb && cardImdb !== targetImdb) continue;
      }

      const yMatch = entryTitle.match(/\((\d{4})\)/);
      const entryYear = yMatch ? Number(yMatch[1]) : undefined;
      const cleanTitle = wordsOf(entryTitle.replace(/\(\d{4}\)/, "")).join("");

      if (targetNorm && cleanTitle !== targetNorm) continue;
      if (targetYear && entryYear && Math.abs(entryYear - targetYear) > 1) continue;
      validZips.push(zipUrl);
      if (validZips.length >= 2) break;
    }

    const chosenZips = validZips.length > 0
      ? validZips
      : (cardSlices.length === 0 && !/<div\b/i.test(html)
          ? [...html.matchAll(/href="(?:\d+-)?((?:https?:\/\/(?:www\.)?subtitrari-noi\.ro)?\/Arhive\/[^"]+\.zip)"/g)]
              .slice(0, 2)
              .map((m) => (m[1]!.startsWith("http") ? m[1]! : new URL(m[1]!, "https://www.subtitrari-noi.ro/").href))
          : []);

    const archives = await Promise.all(
      chosenZips.map(async (zipUrl, n): Promise<RomanianSubtitle[]> => {
        try {
          const dlRes = await this.get(zipUrl, {
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
              Referer: "https://www.subtitrari-noi.ro/",
            },
            signal: AbortSignal.timeout(4_000),
          });
          if (!dlRes.ok) return [];
          const buf = await readCapped(dlRes, MAX_ARCHIVE_BYTES);
          if (!buf || !isArchiveMagic(buf)) return [];
          const found: RomanianSubtitle[] = [];
          const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
          const items = isZip
            ? extractSrtFromZip(buf).map((i) => ({ name: i.name, text: i.content }))
            : await extractSubtitlesFromArchive(buf);
          for (const item of items) {
            if (season && episode && !matchesEpisode(item.name, season, episode)) continue;
            const baseName = item.name.split("/").pop()?.replace(/\.(srt|vtt)$/i, "") || item.name;
            found.push({
              id: `subtnoi_${n + 1}_${found.length + 1}_${Math.random().toString(36).slice(2, 6)}`,
              label: `Romanian (Retail / Subtitrari-Noi) · ${baseName}`.slice(0, 100),
              vtt: srtToVtt(item.text),
              source: "subtitrari-noi",
              release: baseName,
            });
          }
          return found;
        } catch {
          return [];
        }
      }),
    );
    for (const found of archives) list.push(...found);
    return list;
  }

  private async fetchFromRegieLive(params: SubtitleSearchParams): Promise<RomanianSubtitle[]> {
    const list: RomanianSubtitle[] = [];
    if (!params.title) return list;

    const season = params.season ? Number(params.season) : undefined;
    const episode = params.episode ? Number(params.episode) : undefined;
    const targetYear = params.year ? Number(params.year) : undefined;
    const titleWords = wordsOf(params.title);
    if (titleWords.length === 0) return list;
    const titleSlug = titleWords.join("-");

    const searchUrl = `https://subtitrari.regielive.ro/cauta.html?s=${encodeURIComponent(params.title)}`;
    const res = await this.get(searchUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Referer: "https://subtitrari.regielive.ro/",
      },
      signal: AbortSignal.timeout(3_500),
    });
    if (!res.ok) return list;
    const html = (await pageText(res)) ?? "";

    const rankedPages: Array<{ url: string; priority: number }> = [];
    const seenPages = new Set<string>();
    const yearSuffixRegex = new RegExp(`^${titleSlug}-(\\d{4})$`);

    for (const m of html.matchAll(/href=['"]((?:https?:\/\/subtitrari\.regielive\.ro)?\/([a-z0-9-]+)-(\d+)\/?)['"]/gi)) {
      const rawUrl = m[1]!;
      const candSlug = m[2]!.toLowerCase();
      let priority = -1;
      if (candSlug === titleSlug) {
        priority = 0;
      } else if (season && (candSlug === `${titleSlug}-sezonul-${season}` || candSlug === `${titleSlug}-sezon-${season}` || candSlug === `${titleSlug}-season-${season}` || candSlug === `${titleSlug}-sezonul-${String(season).padStart(2, "0")}`)) {
        priority = 0;
      } else {
        const yMatch = candSlug.match(yearSuffixRegex);
        if (yMatch) {
          const candYear = Number(yMatch[1]);
          if (targetYear && Math.abs(candYear - targetYear) <= 1) priority = 0;
          else if (!targetYear && !season) priority = 1;
        }
      }
      if (priority < 0) continue;
      const fullUrl = rawUrl.startsWith("http") ? rawUrl : new URL(rawUrl, "https://subtitrari.regielive.ro/").href;
      if (!seenPages.has(fullUrl)) {
        seenPages.add(fullUrl);
        rankedPages.push({ url: fullUrl, priority });
      }
    }

    if (rankedPages.length === 0) return list;
    rankedPages.sort((a, b) => a.priority - b.priority);
    const chosenPages = rankedPages.slice(0, 2).map((p) => p.url);

    const dlTargets: Array<{ zipUrl: string; pageUrl: string; key: string }> = [];
    const seenZips = new Set<string>();
    await Promise.all(
      chosenPages.map(async (pageUrl) => {
        try {
          const pageRes = await this.get(pageUrl, {
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
              Referer: searchUrl,
            },
            signal: AbortSignal.timeout(3_500),
          });
          if (!pageRes.ok) return;
          const pageHtml = (await pageText(pageRes)) ?? "";
          let countForPage = 0;
          for (const dlMatch of pageHtml.matchAll(/href=['"]([^'"]*descarca-[^'"]+\.zip)['"]/gi)) {
            const zipUrl = dlMatch[1]!.startsWith("http") ? dlMatch[1]! : new URL(dlMatch[1]!, pageUrl).href;
            if (!seenZips.has(zipUrl)) {
              seenZips.add(zipUrl);
              const keyMatch = zipUrl.match(/descarca-([^./]+)\.zip/i);
              dlTargets.push({ zipUrl, pageUrl, key: (keyMatch?.[1] ?? String(dlTargets.length + 1)).replace(/[^a-zA-Z0-9_-]/g, "_") });
              countForPage += 1;
              if (countForPage >= 2) break;
            }
          }
        } catch {
          // ignore
        }
      }),
    );

    if (dlTargets.length === 0) return list;

    const downloads = await Promise.all(
      dlTargets.slice(0, 3).map(async ({ zipUrl, pageUrl, key }): Promise<RomanianSubtitle[]> => {
        try {
          const dlRes = await this.get(zipUrl, {
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
              Referer: pageUrl,
            },
            signal: AbortSignal.timeout(4_000),
          });
          if (!dlRes.ok) return [];
          const buf = await readCapped(dlRes, MAX_ARCHIVE_BYTES);
          if (!buf || !isArchiveMagic(buf)) return [];

          const found: RomanianSubtitle[] = [];
          const items = await extractSubtitlesFromArchive(buf);
          for (const item of items) {
            if (season && episode && !matchesEpisode(item.name, season, episode)) continue;
            if (isEnglishFile(item.name)) continue;
            const baseName = item.name.split("/").pop()?.replace(/\.(srt|vtt)$/i, "") || item.name;
            found.push({
              id: `regielive_${key}_${found.length + 1}`,
              label: `Romanian (RegieLive) · ${baseName}`.slice(0, 100),
              vtt: srtToVtt(item.text),
              source: "regielive",
              release: baseName,
            });
            if (found.length >= 2) break;
          }
          return found;
        } catch {
          return [];
        }
      }),
    );

    for (const d of downloads) list.push(...d);
    return list;
  }

  private async fetchFromOpenSubtitles(params: SubtitleSearchParams): Promise<RomanianSubtitle[]> {
    const list: RomanianSubtitle[] = [];
    const imdbId = params.imdbId ? (params.imdbId.startsWith("tt") ? params.imdbId : `tt${params.imdbId}`) : undefined;
    if (!imdbId) return list;

    const season = params.season ? Number(params.season) : undefined;
    const episode = params.episode ? Number(params.episode) : undefined;

    const endpoint = season && episode
      ? `https://opensubtitles-v3.strem.io/subtitles/series/${imdbId}:${season}:${episode}.json`
      : `https://opensubtitles-v3.strem.io/subtitles/movie/${imdbId}.json`;

    const res = await this.get(endpoint, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return list;
    const answer = await readCapped(res, MAX_FILE_BYTES);
    if (answer === undefined) return list;
    const data = JSON.parse(answer.toString("utf8")) as {
      subtitles?: Array<{ id: string; url: string; lang: string; subtitleFileName?: string }>;
    };

    const roSubs = (data.subtitles || []).filter((s) => (s.lang === "ron" || s.lang === "ro" || s.lang === "rum") && typeof s.url === "string" && isListedFile(s.url));

    const files = await Promise.all(
      roSubs.slice(0, 3).map(async (item, n): Promise<RomanianSubtitle | undefined> => {
        try {
          const subRes = await this.get(item.url, { signal: AbortSignal.timeout(6_000) });
          if (!subRes.ok) return undefined;
          const buf = await readCapped(subRes, MAX_FILE_BYTES);
          if (!buf) return undefined;
          const text = decodeSubtitleBytes(buf);
          const release = item.subtitleFileName?.replace(/\.(srt|vtt)$/i, "") || "OpenSubtitles";
          const name = String(item.id ?? "").replace(/[^\w-]/g, "").slice(0, 40);
          return { id: `os_${name || n + 1}`, label: `Romanian · ${release}`.slice(0, 100), vtt: srtToVtt(text), source: "opensubtitles", release };
        } catch {
          return undefined;
        }
      }),
    );
    for (const file of files) if (file) list.push(file);
    return list;
  }

  private async loadFromDisk(key: string): Promise<RomanianSubtitle[] | undefined> {
    if (!this.dataDir) return undefined;
    try {
      const safeKey = Buffer.from(key).toString("hex");
      const filePath = path.join(this.dataDir, "subtitles", "ro", `${safeKey}.json`);
      const raw = await readFile(filePath, "utf8");
      const now = new Date();
      await utimes(filePath, now, now).catch(() => {});
      return JSON.parse(raw) as RomanianSubtitle[];
    } catch {
      return undefined;
    }
  }

  private async saveToDisk(key: string, subs: RomanianSubtitle[]): Promise<void> {
    if (!this.dataDir) return;
    try {
      const safeKey = Buffer.from(key).toString("hex");
      const dir = path.join(this.dataDir, "subtitles", "ro");
      await mkdir(dir, { recursive: true });
      const filePath = path.join(dir, `${safeKey}.json`);
      const text = JSON.stringify(subs);
      if (Buffer.byteLength(text) > MAX_DISK_BYTES) return;
      await writeFile(filePath, text, "utf8");
      await trimKept(dir);
    } catch {
    }
  }
}

export const MAX_DISK_TITLES = 3000;
export const MAX_DISK_BYTES = 1024 * 1024 * 1024;

export async function trimKept(dir: string, titles = MAX_DISK_TITLES, bytes = MAX_DISK_BYTES): Promise<void> {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".json"));
  const files = await Promise.all(
    names.map(async (name) => {
      const found = await stat(path.join(dir, name)).catch(() => undefined);
      return found?.isFile() ? { name, size: found.size, at: found.mtimeMs } : undefined;
    }),
  );
  let count = 0;
  let total = 0;
  for (const file of files.filter((file) => file !== undefined).sort((a, b) => b.at - a.at)) {
    count += 1;
    total += file.size;
    if (count > titles || total > bytes) await unlink(path.join(dir, file.name)).catch(() => {});
  }
}

let defaultManager: RomanianSubtitleManager | undefined;
export function getRomanianSubtitleManager(dataDir?: string): RomanianSubtitleManager {
  if (!defaultManager) {
    const home = dataDir ?? process.env.DATA_DIR;
    defaultManager = new RomanianSubtitleManager(home === "memory" ? undefined : home);
  }
  return defaultManager;
}
