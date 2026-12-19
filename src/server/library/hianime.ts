import { createDecipheriv, createHmac } from "node:crypto";
import { remember } from "../boundedMap";
import { providerFetch } from "../resolvers/providerFetch";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
export const HIANIME_BASE = "https://hianime.at";
const XOR_KEY = "otaku-embed-v1";

const MAX_SEARCH_CACHE = 500;
const MAX_EPISODE_CACHE = 500;
const MAX_SERVER_CACHE = 1000;
const MAX_AIRED_CACHE = 500;
const CACHE_TTL_MS = 3600_000;

export interface HiAnimeSearchResult {
  title: string;
  href: string;
  id: string;
}

export interface HiAnimeEpisode {
  num: number;
  id: string;
  title?: string;
}

export interface HiAnimeServerInfo {
  type: "sub" | "dub";
  serverName: string;
  embedUrl: string;
}

export interface HiAnimeSubtitleTrack {
  lang: string;
  label: string;
  src: string;
  default?: boolean;
}

export interface HiAnimeStreamResult {
  src: string;
  alternateSrcs?: string[];
  subtitles: HiAnimeSubtitleTrack[];
  skip?: {
    intro?: { start: number; end: number };
    outro?: { start: number; end: number };
  };
}

export interface ArmEntry {
  myanimelist?: number | null;
  media?: string | null;
  "themoviedb-season"?: number | null;
}

const MAX_ARM_CACHE = 500;
const searchCache = new Map<string, { expires: number; results: HiAnimeSearchResult[] }>();
const episodeCache = new Map<string, { expires: number; episodes: HiAnimeEpisode[] }>();
const serverCache = new Map<string, { expires: number; servers: HiAnimeServerInfo[] }>();
const airedCache = new Map<string, { expires: number; time: number | null }>();
const armCache = new Map<string, { expires: number; entries: ArmEntry[] }>();

export function deobfuscateZokoBlob(blob: string): string {
  const buf = Buffer.from(blob, "base64");
  const keyBuf = Buffer.from(XOR_KEY, "utf8");
  const out = Buffer.alloc(buf.length);
  for (let i = 0; i < buf.length; i++) {
    out[i] = buf[i]! ^ keyBuf[i % keyBuf.length]!;
  }
  return out.toString("utf8");
}

export function normalizeAnimeTitle(str: string): string {
  return str
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function searchHiAnime(
  query: string,
  fetcher: typeof fetch = providerFetch(),
): Promise<HiAnimeSearchResult[]> {
  const cleanQuery = query.trim().toLowerCase();
  if (!cleanQuery) return [];

  const cached = searchCache.get(cleanQuery);
  if (cached && cached.expires > Date.now()) {
    return cached.results;
  }

  const searchUrl = `${HIANIME_BASE}/search?keyword=${encodeURIComponent(cleanQuery)}`;
  const res = await fetcher(searchUrl, {
    headers: {
      "user-agent": UA,
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
  });

  if (!res.ok) {
    return [];
  }

  const html = await res.text();
  let searchHtml = html;
  const sidebarIdx = html.indexOf('id="main-sidebar"');
  if (sidebarIdx !== -1) {
    const wrapStart = html.indexOf('class="film_list-wrap"');
    if (wrapStart === -1 || wrapStart > sidebarIdx) {
      remember(searchCache, cleanQuery, { expires: Date.now() + CACHE_TTL_MS, results: [] }, MAX_SEARCH_CACHE);
      return [];
    }
    searchHtml = html.slice(wrapStart, sidebarIdx);
  } else {
    const wrapStart = html.indexOf('class="film_list-wrap"');
    if (wrapStart !== -1) {
      searchHtml = html.slice(wrapStart);
    }
  }
  const matches = [...searchHtml.matchAll(/<h3 class="film-name">\s*<a href="([^"]+)"\s*title="([^"]+)"/g)];
  const results: HiAnimeSearchResult[] = [];
  const seenHrefs = new Set<string>();

  for (const m of matches) {
    const rawHref = m[1]?.trim() || "";
    const rawTitle = m[2]?.trim() || "";
    if (!rawHref || seenHrefs.has(rawHref)) continue;
    seenHrefs.add(rawHref);

    const href = rawHref.startsWith("http") ? rawHref : `${HIANIME_BASE}${rawHref.startsWith("/") ? "" : "/"}${rawHref}`;
    const id = rawHref.split("-").pop() || "";
    if (id) {
      results.push({
        title: rawTitle
          .replace(/&#039;/g, "'")
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, "&"),
        href,
        id,
      });
    }
  }

  remember(searchCache, cleanQuery, { expires: Date.now() + CACHE_TTL_MS, results }, MAX_SEARCH_CACHE);
  return results;
}

export async function getHiAnimeAiredTime(
  href: string,
  fetcher: typeof fetch = providerFetch(),
): Promise<number | null> {
  if (!href) return null;
  const cached = airedCache.get(href);
  if (cached && cached.expires > Date.now()) {
    return cached.time;
  }

  try {
    const res = await fetcher(href, {
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const match = html.match(/Aired:[\s\S]{0,160}?<span[^>]*class="name"[^>]*>([^<]+)<\/span>/i);
    const raw = match?.[1]?.split(/\bto\b/i)[0]?.trim();
    const parsed = raw ? Date.parse(raw) : Number.NaN;
    const time = Number.isFinite(parsed) ? parsed : null;
    remember(airedCache, href, { expires: Date.now() + 6 * CACHE_TTL_MS, time }, MAX_AIRED_CACHE);
    return time;
  } catch {
    return null;
  }
}

export async function getHiAnimeEpisodes(
  animeId: string,
  fetcher: typeof fetch = providerFetch(),
  referer?: string,
): Promise<HiAnimeEpisode[]> {
  const cached = episodeCache.get(animeId);
  if (cached && cached.expires > Date.now()) {
    return cached.episodes;
  }

  const epListUrl = `${HIANIME_BASE}/api/theme/episode/list/${encodeURIComponent(animeId)}`;
  const res = await fetcher(epListUrl, {
    headers: {
      "user-agent": UA,
      "x-requested-with": "XMLHttpRequest",
      referer: referer || `${HIANIME_BASE}/watch/${animeId}`,
    },
  });

  if (!res.ok) {
    return [];
  }

  const json = (await res.json()) as { status?: boolean; html?: string };
  const html = json.html || "";
  const items = html.split("<a ").filter((s) => s.includes("ep-item"));
  const episodes: HiAnimeEpisode[] = [];
  const seenNums = new Set<number>();

  for (const item of items) {
    const numMatch = item.match(/data-number="([^"]+)"/);
    const idMatch = item.match(/data-id="([0-9]+)"/);
    const titleMatch = item.match(/title="([^"]+)"/);
    if (numMatch && idMatch) {
      const epNum = parseInt(numMatch[1]!, 10);
      if (!Number.isNaN(epNum) && !seenNums.has(epNum)) {
        seenNums.add(epNum);
        episodes.push({
          num: epNum,
          id: idMatch[1]!,
          title: titleMatch?.[1]
            ?.replace(/&#039;/g, "'")
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, "&"),
        });
      }
    }
  }

  episodes.sort((a, b) => a.num - b.num);
  remember(episodeCache, animeId, { expires: Date.now() + CACHE_TTL_MS, episodes }, MAX_EPISODE_CACHE);
  return episodes;
}

export async function getHiAnimeServers(
  episodeId: string,
  fetcher: typeof fetch = providerFetch(),
  referer?: string,
): Promise<HiAnimeServerInfo[]> {
  const cached = serverCache.get(episodeId);
  if (cached && cached.expires > Date.now()) {
    return cached.servers;
  }

  const serverUrl = `${HIANIME_BASE}/api/theme/episode/servers?episodeId=${encodeURIComponent(episodeId)}`;
  const res = await fetcher(serverUrl, {
    headers: {
      "user-agent": UA,
      "x-requested-with": "XMLHttpRequest",
      referer: referer || `${HIANIME_BASE}/`,
    },
  });

  if (!res.ok) {
    return [];
  }

  const json = (await res.json()) as { status?: boolean; html?: string };
  const html = json.html || "";
  const matches = [
    ...html.matchAll(/class="[^"]*server-item[^"]*"[^>]*data-type="([^"]+)"[^>]*data-server-name="([^"]+)"[^>]*data-hash="([^"]+)"/g),
  ];

  const servers: HiAnimeServerInfo[] = [];
  for (const m of matches) {
    const type = m[1]?.toLowerCase() === "dub" ? "dub" : "sub";
    const serverName = m[2]?.trim() || "Server";
    const hash = m[3]?.trim();
    if (hash) {
      try {
        const embedUrl = Buffer.from(hash, "base64").toString("utf8");
        if (embedUrl.startsWith("http")) {
          servers.push({ type, serverName, embedUrl });
        }
      } catch {
      }
    }
  }

  remember(serverCache, episodeId, { expires: Date.now() + 1800_000, servers }, MAX_SERVER_CACHE);
  return servers;
}

export async function extractZokoStream(
  embedUrl: string,
  fetcher: typeof fetch = providerFetch(),
): Promise<HiAnimeStreamResult | null> {
  const res = await fetcher(embedUrl, {
    headers: {
      "user-agent": UA,
      referer: `${HIANIME_BASE}/`,
    },
  });

  if (!res.ok) {
    return null;
  }

  const html = await res.text();
  const blobMatch = html.match(/window\.__P\s*=\s*"([^"]+)"/);
  if (!blobMatch?.[1]) {
    return null;
  }

  try {
    const jsonStr = deobfuscateZokoBlob(blobMatch[1]);
    const parsed = JSON.parse(jsonStr) as {
      src?: string;
      backup_src?: string;
      edges?: {
        hosts?: Array<{ base?: string }>;
        known?: string[];
      };
      subtitles?: Array<{ lang?: string; label?: string; src?: string; default?: boolean }>;
      skip?: { intro?: { start: number; end: number }; outro?: { start: number; end: number } };
    };

    if (!parsed.src || !parsed.src.startsWith("http")) {
      return null;
    }

    const alternateSrcs: string[] = [];
    const seenSrcs = new Set<string>([parsed.src]);
    const srcUrl = new URL(parsed.src);
    const edgeBases = [
      ...(parsed.edges?.hosts?.map((h) => h?.base) ?? []),
      ...(parsed.edges?.known ?? []),
    ];
    for (const rawBase of edgeBases) {
      if (typeof rawBase !== "string" || !rawBase.startsWith("http")) continue;
      try {
        const baseUrl = new URL(rawBase);
        if (baseUrl.origin !== srcUrl.origin) {
          const alt = `${baseUrl.origin}${srcUrl.pathname}${srcUrl.search}`;
          if (!seenSrcs.has(alt)) {
            seenSrcs.add(alt);
            alternateSrcs.push(alt);
          }
        }
      } catch {
        // ignore invalid edge base URL
      }
    }
    if (typeof parsed.backup_src === "string" && parsed.backup_src.startsWith("http") && !seenSrcs.has(parsed.backup_src)) {
      seenSrcs.add(parsed.backup_src);
      alternateSrcs.push(parsed.backup_src);
    }

    const subtitles: HiAnimeSubtitleTrack[] = (parsed.subtitles || [])
      .filter((s): s is { lang: string; label?: string; src: string; default?: boolean } => Boolean(s.src && s.lang))
      .map((s) => ({
        lang: s.lang,
        label: s.label || s.lang.toUpperCase(),
        src: s.src,
        default: Boolean(s.default),
      }));

    return {
      src: parsed.src,
      ...(alternateSrcs.length > 0 ? { alternateSrcs } : {}),
      subtitles,
      skip: parsed.skip,
    };
  } catch {
    return null;
  }
}

async function pickAllowedStream(
  extracted: HiAnimeStreamResult,
  referer: string,
  isBlockedHost?: (src: string, referer: string) => Promise<boolean>,
): Promise<HiAnimeStreamResult | null> {
  if (!isBlockedHost) return extracted;
  for (const candidate of [extracted.src, ...(extracted.alternateSrcs ?? [])]) {
    if (!(await isBlockedHost(candidate, referer))) {
      return candidate === extracted.src ? extracted : { ...extracted, src: candidate };
    }
  }
  return null;
}

export interface ResolvedHiAnimeStream {
  stream: HiAnimeStreamResult;
  embedUrl: string;
  type: "sub" | "dub";
  alternate?: { stream: HiAnimeStreamResult; embedUrl: string; type: "sub" | "dub" };
  altDubStream?: { stream: HiAnimeStreamResult; embedUrl: string };
}

export interface HiAnimeResolveOptions {
  mode?: "sub" | "dub";
  fetcher?: typeof fetch;
  isBlockedHost?: ((src: string, referer: string) => Promise<boolean>) | undefined;
}

const MEGAPLAY_SOURCE_ENC_KEY = (() => {
  const buf = Buffer.alloc(32);
  Buffer.from("i?LMTAx0Q6,:}50U", "utf8").copy(buf);
  return buf;
})();
const MEGAPLAY_SOURCE_ENC_IV = (() => {
  const buf = Buffer.alloc(16);
  Buffer.from("W0;27ToaUpl_P%'c", "utf8").copy(buf);
  return buf;
})();
const MEGAPLAY_CDN_TOKEN_SECRET = "MpCdnT0k3n!9f2K#xQ7vL5mR8wN1pY4s";

export function decryptMegaPlayEncLocal(enc: string, nowSec = Math.floor(Date.now() / 1000)): string | null {
  try {
    const cipherBytes = Buffer.from(enc, "base64url");
    const decipher = createDecipheriv("aes-256-cbc", MEGAPLAY_SOURCE_ENC_KEY, MEGAPLAY_SOURCE_ENC_IV);
    const plain = Buffer.concat([decipher.update(cipherBytes), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(plain) as { file?: unknown };
    if (typeof parsed?.file !== "string" || !/^https?:\/\//i.test(parsed.file)) return null;
    let file = parsed.file;
    const match = file.match(/\/([a-f0-9]{32})\/([a-f0-9]{32})\//i);
    if (match && !/[?&]token=/.test(file)) {
      const pathKey = `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}`;
      const payload = `${nowSec + 3600}|${pathKey}`;
      const sig = createHmac("sha256", MEGAPLAY_CDN_TOKEN_SECRET).update(payload).digest("base64url");
      const token = `${Buffer.from(payload, "utf8").toString("base64url")}.${sig}`;
      file += `${file.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
    }
    return file;
  } catch {
    return null;
  }
}

export async function extractMegaPlayStream(
  embedUrl: string,
  fetcher: typeof fetch = providerFetch(),
): Promise<HiAnimeStreamResult | null> {
  try {
    const pageRes = await fetcher(embedUrl, {
      headers: {
        "user-agent": UA,
        referer: `${HIANIME_BASE}/`,
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!pageRes.ok) return null;
    const html = await pageRes.text();
    const idMatch = html.match(/data-id="(\d+)"/i);
    if (!idMatch?.[1]) return null;

    const origin = new URL(embedUrl).origin;
    const srcRes = await fetcher(`${origin}/stream/getSources?id=${encodeURIComponent(idMatch[1])}`, {
      headers: {
        "user-agent": UA,
        referer: embedUrl,
        "x-requested-with": "XMLHttpRequest",
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!srcRes.ok) return null;

    const data = (await srcRes.json().catch(() => null)) as {
      enc?: string;
      sources?: Array<{ file?: string; type?: string }>;
      tracks?: Array<{ file?: string; label?: string; kind?: string; default?: boolean }>;
      intro?: { start: number; end: number };
      outro?: { start: number; end: number };
    } | null;
    if (!data) return null;

    let src = data.sources?.find((s) => typeof s.file === "string" && s.file.startsWith("http"))?.file;
    if (!src && typeof data.enc === "string" && data.enc) {
      src = decryptMegaPlayEncLocal(data.enc) ?? undefined;
      if (!src) {
        const decRes = await fetcher("https://enc-dec.app/api/dec-megaplay", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: data.enc, agent: UA }),
          signal: AbortSignal.timeout(7000),
        });
        if (decRes.ok) {
          const decData = (await decRes.json().catch(() => null)) as { result?: { file?: string } } | null;
          src = decData?.result?.file;
        }
      }
    }
    if (!src || !src.startsWith("http")) return null;

    const subtitles: HiAnimeSubtitleTrack[] = (data.tracks || [])
      .filter((t): t is { file: string; label?: string; kind?: string; default?: boolean } =>
        Boolean(
          t.file &&
            t.file.startsWith("http") &&
            t.kind !== "thumbnails" &&
            (t.kind === "captions" || t.kind === "subtitles" || (!t.kind && /\.(?:vtt|srt)(?:$|[?#])/i.test(t.file))),
        ),
      )
      .map((t) => ({
        lang: t.label || "en",
        label: t.label || "English",
        src: t.file,
        default: Boolean(t.default),
      }));

    const skip =
      data.intro || data.outro
        ? {
            ...(data.intro ? { intro: data.intro } : {}),
            ...(data.outro ? { outro: data.outro } : {}),
          }
        : undefined;

    return {
      src,
      subtitles,
      ...(skip ? { skip } : {}),
    };
  } catch {
    return null;
  }
}

export async function resolveHiAnimeEpisodeStream(
  animeId: string,
  episodeNum: number,
  options: HiAnimeResolveOptions = {},
): Promise<ResolvedHiAnimeStream | null> {
  const fetcher = options.fetcher ?? providerFetch();
  const mode = options.mode ?? "sub";
  const isBlockedHost = options.isBlockedHost;

  const episodes = await getHiAnimeEpisodes(animeId, fetcher);
  const targetEp = episodes.find((ep) => ep.num === episodeNum);
  if (!targetEp) {
    return null;
  }

  const servers = await getHiAnimeServers(targetEp.id, fetcher);
  if (servers.length === 0) {
    return null;
  }

  const isZokoServer = (s: HiAnimeServerInfo): boolean => {
    if (s.serverName.toLowerCase() === "zokoanime") return true;
    try {
      return /(^|\.)zokoanime\./i.test(new URL(s.embedUrl).hostname);
    } catch {
      return false;
    }
  };

  const isMegaPlayServer = (s: HiAnimeServerInfo): boolean => {
    if (s.serverName.toLowerCase().includes("megaplay")) return true;
    try {
      return /(^|\.)megaplay\./i.test(new URL(s.embedUrl).hostname);
    } catch {
      return false;
    }
  };

  const refererForServer = (s: HiAnimeServerInfo): string => {
    if (isMegaPlayServer(s)) {
      try {
        return `${new URL(s.embedUrl).origin}/`;
      } catch {
        return s.embedUrl;
      }
    }
    return s.embedUrl;
  };

  const tryExtract = async (
    server: HiAnimeServerInfo,
    extractFn: (url: string, f: typeof fetch) => Promise<HiAnimeStreamResult | null>,
  ): Promise<HiAnimeStreamResult | null> => {
    try {
      const extracted = await extractFn(server.embedUrl, fetcher);
      if (!extracted) return null;
      return await pickAllowedStream(extracted, refererForServer(server), isBlockedHost);
    } catch {
      return null;
    }
  };

  const zokoServers = servers.filter(isZokoServer);
  const megaPlayServers = servers.filter(isMegaPlayServer);
  const extractServerList = async (
    serverList: HiAnimeServerInfo[],
    extractFn: (url: string, f: typeof fetch) => Promise<HiAnimeStreamResult | null>,
  ): Promise<ResolvedHiAnimeStream | null> => {
    if (serverList.length === 0) return null;
    const rankedPrimary = [
      ...serverList.filter((s) => s.type === mode),
      ...serverList.filter((s) => s.type !== mode),
    ];

    let primaryServer: HiAnimeServerInfo | undefined;
    let primaryResult: HiAnimeStreamResult | null = null;
    let alternate: { stream: HiAnimeStreamResult; embedUrl: string; type: "sub" | "dub" } | undefined;
    const triedUrls = new Set<string>();

    const primaryCandidate = rankedPrimary[0];
    const otherCandidate = serverList.find((s) => s.type !== mode && s.embedUrl !== primaryCandidate?.embedUrl);

    if (primaryCandidate) {
      triedUrls.add(primaryCandidate.embedUrl);
      if (otherCandidate) triedUrls.add(otherCandidate.embedUrl);

      const [primRes, altRes] = await Promise.all([
        tryExtract(primaryCandidate, extractFn),
        otherCandidate ? tryExtract(otherCandidate, extractFn) : Promise.resolve(null),
      ]);

      if (primRes) {
        primaryServer = primaryCandidate;
        primaryResult = primRes;
      }
      if (altRes && otherCandidate) {
        alternate = { stream: altRes, embedUrl: refererForServer(otherCandidate), type: otherCandidate.type };
      }
    }

    if (!primaryServer || !primaryResult) {
      for (const candidate of rankedPrimary) {
        if (triedUrls.has(candidate.embedUrl)) continue;
        triedUrls.add(candidate.embedUrl);
        const extracted = await tryExtract(candidate, extractFn);
        if (extracted) {
          primaryServer = candidate;
          primaryResult = extracted;
          break;
        }
      }
    }

    if (!primaryServer || !primaryResult) {
      if (alternate) {
        return {
          stream: alternate.stream,
          embedUrl: alternate.embedUrl,
          type: alternate.type,
        };
      }
      return null;
    }

    const otherMode = primaryServer.type === "dub" ? "sub" : "dub";
    if (!alternate) {
      const rankedOther = serverList.filter((s) => s.type === otherMode);
      for (const otherServer of rankedOther) {
        if (triedUrls.has(otherServer.embedUrl)) continue;
        triedUrls.add(otherServer.embedUrl);
        const otherRes = await tryExtract(otherServer, extractFn);
        if (otherRes) {
          alternate = { stream: otherRes, embedUrl: refererForServer(otherServer), type: otherMode };
          break;
        }
      }
    }

    const altDubStream =
      primaryServer.type === "sub" && alternate?.type === "dub"
        ? { stream: alternate.stream, embedUrl: alternate.embedUrl }
        : undefined;

    return {
      stream: primaryResult,
      embedUrl: refererForServer(primaryServer),
      type: primaryServer.type,
      alternate,
      altDubStream,
    };
  };

  return (
    (await extractServerList(zokoServers, extractZokoStream)) ??
    (await extractServerList(megaPlayServers, extractMegaPlayStream))
  );
}

export async function lookupArmMalIds(
  tmdbId: string,
  options: { isTv: boolean; season?: number; fetcher?: typeof fetch },
): Promise<{ malIds: number[]; seasonMatched: boolean }> {
  const fetcher = options.fetcher ?? providerFetch();
  const cached = armCache.get(tmdbId);
  let entries: ArmEntry[];
  if (cached && cached.expires > Date.now()) {
    entries = cached.entries;
  } else {
    try {
      const res = await fetcher(`https://arm.haglund.dev/api/v2/themoviedb?id=${encodeURIComponent(tmdbId)}`, {
        headers: { Accept: "application/json", "User-Agent": UA },
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) return { malIds: [], seasonMatched: false };
      const parsed = await res.json();
      entries = Array.isArray(parsed) ? (parsed as ArmEntry[]) : [];
      remember(armCache, tmdbId, { expires: Date.now() + 6 * CACHE_TTL_MS, entries }, MAX_ARM_CACHE);
    } catch {
      return { malIds: [], seasonMatched: false };
    }
  }

  const valid = entries.filter((e): e is ArmEntry & { myanimelist: number } => typeof e.myanimelist === "number" && e.myanimelist > 0);
  if (valid.length === 0) return { malIds: [], seasonMatched: false };

  const dedupIds = (list: Array<ArmEntry & { myanimelist: number }>) => {
    const out: number[] = [];
    const seen = new Set<number>();
    for (const item of list) {
      if (!seen.has(item.myanimelist)) {
        seen.add(item.myanimelist);
        out.push(item.myanimelist);
      }
    }
    return out;
  };

  if (!options.isTv) {
    const movies = valid.filter((e) => (e.media || "").toUpperCase() === "MOVIE");
    const chosen = dedupIds(movies.length > 0 ? movies : valid);
    return { malIds: chosen, seasonMatched: chosen.length > 0 };
  }

  const season = options.season ?? 1;
  const seasonMatches = valid
    .filter((e) => {
      const m = (e.media || "").toUpperCase();
      return e["themoviedb-season"] === season && m !== "OVA" && m !== "MOVIE" && m !== "ONA";
    })
    .sort((a, b) => {
      const aTv = (a.media || "").toUpperCase() === "TV" ? 0 : 1;
      const bTv = (b.media || "").toUpperCase() === "TV" ? 0 : 1;
      return aTv - bTv;
    });

  if (seasonMatches.length > 0) {
    return { malIds: dedupIds(seasonMatches), seasonMatched: true };
  }

  const hasAnyNumericSeason = entries.some(
    (e) => (e.media || "").toUpperCase() === "TV" && typeof e["themoviedb-season"] === "number",
  );
  if (!hasAnyNumericSeason) {
    const continuousTv = valid.filter((e) => (e.media || "").toUpperCase() === "TV" && e["themoviedb-season"] == null);
    if (continuousTv.length > 0) {
      return { malIds: dedupIds(continuousTv), seasonMatched: false };
    }
  }

  return { malIds: [], seasonMatched: false };
}

export async function resolveZokoDirectMal(
  malId: number,
  episodeNum: number,
  options: HiAnimeResolveOptions = {},
): Promise<ResolvedHiAnimeStream | null> {
  const fetcher = options.fetcher ?? providerFetch();
  const mode = options.mode ?? "sub";
  const isBlockedHost = options.isBlockedHost;
  const subUrl = `https://zokoanime.video/stream/mal/${malId}/${episodeNum}/sub`;
  const dubUrl = `https://zokoanime.video/stream/mal/${malId}/${episodeNum}/dub`;
  const primaryType: "sub" | "dub" = mode;
  const altType: "sub" | "dub" = mode === "dub" ? "sub" : "dub";
  const primaryUrl = primaryType === "dub" ? dubUrl : subUrl;
  const altUrl = altType === "dub" ? dubUrl : subUrl;

  const extractIfAllowed = async (embedUrl: string): Promise<HiAnimeStreamResult | null> => {
    const extracted = await extractZokoStream(embedUrl, fetcher).catch(() => null);
    if (!extracted) return null;
    return await pickAllowedStream(extracted, embedUrl, isBlockedHost);
  };

  const [primaryRes, altRes] = await Promise.all([
    extractIfAllowed(primaryUrl),
    extractIfAllowed(altUrl),
  ]);

  if (primaryRes) {
    const alternate = altRes ? { stream: altRes, embedUrl: altUrl, type: altType } : undefined;
    const altDubStream =
      primaryType === "sub" && altRes ? { stream: altRes, embedUrl: altUrl } : undefined;
    return {
      stream: primaryRes,
      embedUrl: primaryUrl,
      type: primaryType,
      alternate,
      altDubStream,
    };
  }

  if (altRes) {
    return {
      stream: altRes,
      embedUrl: altUrl,
      type: altType,
    };
  }

  return null;
}
