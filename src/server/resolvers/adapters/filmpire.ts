import { createDecipheriv, createHash, randomBytes } from "node:crypto";
import { isHttpUrl, languageName, normalizeLang, releaseRank, MAX_ALTERNATES, type AlternateSource, type EpisodeRef, type NextEpisode, type SeriesInfo, type SubtitleTrack } from "../../../shared";
import { withAnimeHint, sourceSkipTimes, type AnimeFacts } from "../../anime/hint";
import { remember } from "../../boundedMap";
import { FILMPIRE_TMDB_API_KEY, playerSeasonCounts, probePlayback, type ProbeRecord } from "../../library/filmpire";
import { noteExtrasWait } from "../lookup";
import { providerFetch } from "../providerFetch";
import type { ResolveResult, SiteAdapter } from "../types";
import { signedRelayUrl } from "../../streamRelay/links";
import { streamAddress } from "./streamAddress";
import { decryptInThread } from "./wasmDecrypt";
import nacl from "tweetnacl";
import { filterDiverseSubtitles } from "../../subtitles/diversity";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** What is taken of a player's answer: no more streams, subtitles or episodes than a screen can use, however many the answer lists. */
const MAX_STREAMS = 12;
const MAX_SUBTITLES = 40;
const MAX_EPISODES = 400;

async function getJson<T = Record<string, unknown>>(get: typeof fetch, url: string, headers: Record<string, string> = {}): Promise<T> {
  const res = await get(url, {
    headers: { "user-agent": UA, accept: "application/json", ...headers },
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} from ${url}`);
    (err as { status?: number }).status = res.status;
    throw err;
  }
  return res.json() as Promise<T>;
}

async function getText(get: typeof fetch, url: string, headers: Record<string, string> = {}): Promise<string> {
  const res = await get(url, {
    headers: {
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      ...headers,
    },
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} from ${url}`);
    (err as { status?: number }).status = res.status;
    throw err;
  }
  return res.text();
}

const wasmCache = new Map<string, Uint8Array>();

export async function decryptWasm(get: typeof fetch, encBase64: string, wasmUrl: string, referer: string): Promise<string[]> {
  let wasm = wasmCache.get(wasmUrl);
  if (!wasm) {
    const wasmRes = await get(wasmUrl, {
      headers: { "user-agent": UA, referer },
    });
    if (!wasmRes.ok) throw new Error(`Failed to fetch wasm from ${wasmUrl}`);
    wasm = new Uint8Array(await wasmRes.arrayBuffer());
    remember(wasmCache, wasmUrl, wasm, 10);
  }
  const decrypted = await decryptInThread(wasm, Buffer.from(encBase64, "base64"));
  return decrypted.split("\n").map((s) => s.trim()).filter(isHttpUrl);
}

const LANG_NAMES: Record<string, string> = {
  eng: "English", en: "English",
  ron: "Romanian", rum: "Romanian", ro: "Romanian",
  spa: "Spanish", es: "Spanish",
  fre: "French", fra: "French", fr: "French",
  deu: "German", ger: "German", de: "German",
  ita: "Italian", it: "Italian",
  por: "Portuguese", pt: "Portuguese", pob: "Portuguese (BR)",
  rus: "Russian", ru: "Russian",
  ara: "Arabic", ar: "Arabic",
  tur: "Turkish", tr: "Turkish",
  pol: "Polish", pl: "Polish",
  nld: "Dutch", nl: "Dutch",
  alb: "Albanian", sqi: "Albanian", sq: "Albanian",
  gre: "Greek", ell: "Greek", el: "Greek",
  hun: "Hungarian", hu: "Hungarian",
  cze: "Czech", ces: "Czech", cs: "Czech",
  srp: "Serbian", scc: "Serbian", sr: "Serbian",
  hrv: "Croatian", hr: "Croatian",
  bul: "Bulgarian", bg: "Bulgarian",
  heb: "Hebrew", he: "Hebrew",
  hin: "Hindi", hi: "Hindi",
  chi: "Chinese", zho: "Chinese", zh: "Chinese",
  jpn: "Japanese", ja: "Japanese",
  kor: "Korean", ko: "Korean",
  swe: "Swedish", sv: "Swedish",
  nor: "Norwegian", no: "Norwegian",
  dan: "Danish", da: "Danish",
  fin: "Finnish", fi: "Finnish",
  ukr: "Ukrainian", uk: "Ukrainian",
  ind: "Indonesian", id: "Indonesian",
  vie: "Vietnamese", vi: "Vietnamese",
  tha: "Thai", th: "Thai",
};

interface CachedHostToken {
  token: string;
  expiresAt: number;
}
const hostTokenCache = new Map<string, CachedHostToken>();
/** The tokens are kept by the origin of a stream's address, which the site chooses: no more than this many are kept (the oldest go first). */
const MAX_HOST_TOKENS = 100;
/** A token longer than this cannot be part of an address that a screen takes (2048 characters). */
const MAX_TOKEN_CHARS = 1900;

function parseJwtExp(jwt: string): number | null {
  try {
    const parts = jwt.split(".");
    if (parts.length >= 2) {
      const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf-8"));
      if (typeof payload.exp === "number") {
        return payload.exp * 1000;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export async function getHostToken(
  get: typeof fetch,
  streamOrigin: string,
  playerUrl: string,
  apiToken?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const cached = hostTokenCache.get(streamOrigin);
  const now = Date.now();
  if (cached && cached.expiresAt > now + 60_000) {
    return cached.token;
  }

  try {
    const genUrl = apiToken
      ? `${streamOrigin}/generate.php?api_token=${encodeURIComponent(apiToken)}`
      : `${streamOrigin}/generate.php`;

    let rawToken = "";
    const relay = env.EDGE_STREAM_PROXY_URL?.trim();
    const key = env.EDGE_STREAM_PROXY_KEY;

    if (relay && key && key.length >= 32) {
      try {
        const relayGenUrl = signedRelayUrl(
          relay,
          { url: genUrl, referer: playerUrl, expires: now + 300_000, hostToken: false },
          key,
        );
        const relayed = (await getText(get, relayGenUrl)).trim();
        let extracted = "";
        try {
          const parsed = JSON.parse(relayed) as Record<string, string>;
          extracted = parsed.token || parsed.data || relayed;
        } catch {
          extracted = relayed;
        }
        if (extracted && extracted.includes(".")) {
          rawToken = extracted;
        }
      } catch {
        // Fall back to direct fetch if relay fails
      }
    }

    if (!rawToken) {
      rawToken = await getText(get, genUrl, { referer: playerUrl });
    }

    let token = "";
    try {
      const parsed = JSON.parse(rawToken.trim()) as Record<string, string>;
      token = parsed.token || parsed.data || rawToken.trim();
    } catch {
      token = rawToken.trim();
    }
    if (token && token.length <= MAX_TOKEN_CHARS) {
      const exp = parseJwtExp(token) ?? (now + 2 * 3600 * 1000);
      remember(hostTokenCache, streamOrigin, { token, expiresAt: exp }, MAX_HOST_TOKENS);
      return token;
    }
  } catch {
    // If rate-limited or fetch failed, fallback to existing cached token if any
    if (cached?.token) {
      return cached.token;
    }
  }
  return cached?.token || "";
}

export interface VixSrcResolvedStream {
  streamUrl: string;
  embedUrl: string;
  type: "hls";
  subtitles: SubtitleTrack[];
}

function isSecurityBlock(err: unknown): boolean {
  if (!err) return false;
  if ((err as { code?: string }).code === "blocked") return true;
  const msg = String(err);
  return msg.includes("not permitted") || msg.includes("loopback") || msg.includes("private network") || msg.includes("Private address");
}

export interface VidLinkResolvedStream {
  streamUrl: string;
  type: "mp4" | "hls";
  qualities: Array<{ label: string; url: string; type: "mp4" | "hls"; referer?: string; codec?: string }>;
  captions: Array<{ label: string; url: string; lang?: string }>;
}

const VIDLINK_KEY = Buffer.from("c75136c5668bbfe65a7ecad431a745db68b5f381555b38d8f6c699449cf11fcd", "hex");
const ZERO_NONCE = new Uint8Array(24);

export function encryptVidLinkToken(mediaId: string): string {
  const timestamp = BigInt(Math.floor(Date.now() / 1000) + 480);
  const mediaIdBuf = Buffer.from(mediaId, "utf-8");
  const tsBuf = Buffer.alloc(8);
  tsBuf.writeBigUInt64BE(timestamp);
  const message = Buffer.concat([mediaIdBuf, tsBuf]);
  const ciphertext = nacl.secretbox(message, ZERO_NONCE, VIDLINK_KEY);
  const fullPayload = Buffer.concat([Buffer.from(ZERO_NONCE), Buffer.from(ciphertext)]);
  return fullPayload.toString("base64url");
}

/**
 * How long to wait for VidLink on anime titles before aborting and letting the fallback chain proceed.
 * Live upstream measurements show VidLink responds in <250ms when it has streams; when it lacks streams,
 * it hangs while scraping external providers until aborted. A 2.5s budget gives ample margin for normal hits
 * without stalling playback for 12 seconds when the title is absent.
 */
export const VIDLINK_ANIME_TIMEOUT_MS = 2500;

export async function resolveVidLinkStream(
  get: typeof fetch,
  tmdbId: string,
  isTv: boolean,
  season?: string | null,
  episode?: string | null,
  timeoutMs?: number,
): Promise<VidLinkResolvedStream | null> {
  try {
    const token = encryptVidLinkToken(tmdbId);
    const s = season || "1";
    const e = episode || "1";
    const url = isTv
      ? `https://vidlink.pro/api/b/tv/${token}/${encodeURIComponent(s)}/${encodeURIComponent(e)}?multiLang=1`
      : `https://vidlink.pro/api/b/movie/${token}?multiLang=1`;

    const res = await get(url, {
      headers: {
        "user-agent": UA,
        origin: "https://vidlink.pro",
        referer: "https://vidlink.pro/",
        "X-Playback-Environment": "standard",
      },
      signal: AbortSignal.timeout(timeoutMs ?? 6000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      sourceId?: string;
      linkType?: number;
      stream?: {
        linkType?: number;
        type?: string;
        playlist?: string;
        qualities?: Record<string, { url?: string; type?: string; codecName?: string; linkType?: number; headers?: { referer?: string } }>;
        headers?: { referer?: string };
        captions?: Array<{ url?: string; language?: string; type?: string }>;
      };
    };
    if (!data?.stream) return null;

    const isDeadOrDashUrl = (raw: string, type?: string): boolean => {
      if (type?.toLowerCase() === "dash") return true;
      try {
        const parsed = new URL(raw);
        const host = parsed.hostname.toLowerCase();
        if (/(?:^|\.)fzmovies\./i.test(host)) return true;
        if (host === "ailok.pe" || host.endsWith(".ailok.pe")) return true;
        const path = parsed.pathname.toLowerCase();
        if (path.endsWith(".mpd") || /\.html?(?:$|[?#_-])/i.test(path) || path.includes(".html") || path.includes("/info/")) return true;
        return false;
      } catch {
        return true;
      }
    };

    const normalizeCdnUrl = (u: string) => u.replace(/^https?:\/\/bcdn\d+\.hakunaymatata\.com/i, "https://bcdn.hakunaymatata.com");
    const streamHeaders = data.stream.headers;

    const qualities: Array<{ label: string; url: string; type: "mp4" | "hls"; referer?: string; codec?: string }> = [];
    if (data.stream.playlist && isHttpUrl(data.stream.playlist) && !isDeadOrDashUrl(data.stream.playlist, data.stream.type)) {
      const cleanUrl = normalizeCdnUrl(data.stream.playlist);
      qualities.push({ label: "Auto (HLS)", url: cleanUrl, type: "hls", referer: streamHeaders?.referer });
    }
    if (data.stream.qualities) {
      const isHevcQuality = (qKey: string): boolean => {
        const c = data.stream?.qualities?.[qKey]?.codecName?.toLowerCase() ?? "";
        return c.includes("hevc") || c.includes("h265") || c.includes("h.265");
      };
      const qKeys = Object.keys(data.stream.qualities).sort((a, b) => {
        const hevcDiff = Number(isHevcQuality(a)) - Number(isHevcQuality(b));
        if (hevcDiff !== 0) return hevcDiff;
        return Number(b) - Number(a);
      });
      for (const q of qKeys) {
        const item = data.stream.qualities[q];
        if (item?.url && isHttpUrl(item.url) && !isDeadOrDashUrl(item.url, item.type)) {
          const cleanUrl = normalizeCdnUrl(item.url);
          qualities.push({
            label: `${q}p`,
            url: cleanUrl,
            type: item.type === "hls" || cleanUrl.includes(".m3u8") ? "hls" : "mp4",
            referer: item.headers?.referer || streamHeaders?.referer,
            ...(item.codecName ? { codec: item.codecName } : {}),
          });
        }
      }
    }
    if (qualities.length === 0) return null;

    const humanSubs: Array<{ label: string; url: string; lang?: string }> = [];
    const otherSubs: Array<{ label: string; url: string; lang?: string }> = [];
    const autoSubs: Array<{ label: string; url: string; lang?: string }> = [];
    for (const cap of data.stream.captions || []) {
      if (cap.url && isHttpUrl(cap.url)) {
        const baseLabel = cap.language || "Subtitle";
        if (cap.url.includes("/msubt/")) {
          autoSubs.push({
            label: `${baseLabel} · Auto`,
            url: cap.url,
            lang: cap.language,
          });
        } else if (cap.url.includes("/subtitle/")) {
          humanSubs.push({
            label: baseLabel,
            url: cap.url,
            lang: cap.language,
          });
        } else {
          otherSubs.push({
            label: baseLabel,
            url: cap.url,
            lang: cap.language,
          });
        }
      }
    }
    const captions = [...humanSubs, ...otherSubs, ...autoSubs];

    return {
      streamUrl: qualities[0]!.url,
      type: qualities[0]!.type,
      qualities,
      captions,
    };
  } catch {
    return null;
  }
}

export async function resolveVixSrcStream(
  get: typeof fetch,
  tmdbId: string,
  isTv: boolean,
  season?: string | null,
  episode?: string | null,
  timeoutMs: number = 5000,
  originalLang?: string,
): Promise<VixSrcResolvedStream | null> {
  const s = season || "1";
  const e = episode || "1";
  const apiUrl = isTv
    ? `https://vixsrc.to/api/tv/${encodeURIComponent(tmdbId)}/${encodeURIComponent(s)}/${encodeURIComponent(e)}`
    : `https://vixsrc.to/api/movie/${encodeURIComponent(tmdbId)}`;

  try {
    const apiRes = await get(apiUrl, {
      headers: {
        "user-agent": UA,
        referer: "https://vixsrc.to/",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!apiRes.ok) return null;
    const apiData = (await apiRes.json().catch(() => null)) as { src?: string } | null;
    if (!apiData?.src) return null;

    const embedUrl = new URL(apiData.src, "https://vixsrc.to").href;
    const embedRes = await get(embedUrl, {
      headers: {
        "user-agent": UA,
        referer: "https://vixsrc.to/",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!embedRes.ok) return null;
    const html = await embedRes.text();

    const masterMatch = html.match(/window\.masterPlaylist\s*=\s*(\{[\s\S]*?\});/);
    if (!masterMatch?.[1]) return null;

    let playlistBase = "";
    let token = "";
    let expires = "";

    const urlMatch = masterMatch[1].match(/(?:['"]?url['"]?)\s*:\s*['"]([^'"]+)['"]/);
    if (urlMatch?.[1]) playlistBase = urlMatch[1];

    const tokenMatch = masterMatch[1].match(/(?:['"]?token['"]?)\s*:\s*['"]([^'"]+)['"]/);
    if (tokenMatch?.[1]) token = tokenMatch[1];

    const expiresMatch = masterMatch[1].match(/(?:['"]?expires['"]?)\s*:\s*['"]([^'"]+)['"]/);
    if (expiresMatch?.[1]) expires = expiresMatch[1];

    if (!playlistBase || !token || !expires) return null;

    const canPlayFhd = /window\.canPlayFHD\s*=\s*true\b/i.test(html);
    const sep = playlistBase.includes("?") ? "&" : "?";
    const masterPlaylistUrl = `${playlistBase}${sep}token=${encodeURIComponent(token)}&expires=${encodeURIComponent(expires)}${canPlayFhd ? "&h=1" : ""}`;
    if (!isHttpUrl(masterPlaylistUrl)) return null;

    const subtitles: SubtitleTrack[] = [];
    let blockedItalian = false;
    let unavailable = false;

    try {
      const plRes = await get(masterPlaylistUrl, {
        headers: {
          "user-agent": UA,
          referer: embedUrl,
          Origin: "https://vixsrc.to",
        },
        signal: AbortSignal.timeout(Math.min(timeoutMs, 2500)),
      });
      if (plRes.status === 403 || plRes.status === 404 || plRes.status === 503) {
        void plRes.body?.cancel().catch(() => {});
        unavailable = true;
      } else if (plRes.ok) {
        const m3u8 = await plRes.text();
        if (m3u8.includes("#EXTM3U")) {
          const subLines = m3u8.match(/#EXT-X-MEDIA:TYPE=SUBTITLES[^\r\n]*/g) ?? [];
          const audioLangs = [...m3u8.matchAll(/#EXT-X-MEDIA:TYPE=AUDIO[^\r\n]*?LANGUAGE="([^"]+)"/gi)]
            .map((m) => (normalizeLang(m[1] ?? "") || m[1] || "").toLowerCase())
            .filter(Boolean);

          const orig = normalizeLang(originalLang);
          if (orig && orig !== "it") {
            if (audioLangs.length > 0 && audioLangs.every((l) => l === "it")) {
              blockedItalian = true;
            } else if (
              audioLangs.length === 0 &&
              subLines.some((line) => {
                const name = line.match(/NAME="([^"]+)"/)?.[1] ?? "";
                const rawLang = line.match(/LANGUAGE="([^"]+)"/)?.[1] ?? "";
                const langCode = (normalizeLang(rawLang) || rawLang).toLowerCase();
                return /(?:^|[^a-z])it(?:a)?[-_\s]?forced\b/i.test(name) || (langCode === "it" && /\bFORCED=YES\b|\bforced\b/i.test(line));
              })
            ) {
              blockedItalian = true;
            }
          }

          if (!blockedItalian) {
            const unwrapVixSubUrl = async (subUri: string): Promise<string | null> => {
              try {
                const parsed = new URL(subUri);
                const pathLower = parsed.pathname.toLowerCase();
                const isDirectSub =
                  (pathLower.endsWith(".vtt") || pathLower.endsWith(".srt")) &&
                  !subUri.includes(".m3u8") &&
                  !/[?&]type=subtitle\b/i.test(subUri);
                if (isDirectSub) return subUri;

                const subRes = await get(subUri, {
                  headers: { "user-agent": UA, referer: embedUrl },
                  signal: AbortSignal.timeout(Math.min(timeoutMs, 2000)),
                });
                if (!subRes.ok) return null;
                const body = await subRes.text();
                if (/^WEBVTT/i.test(body.trimStart())) return subUri;
                if (!body.includes("#EXTM3U")) return null;
                const lines = body
                  .split(/\r?\n/)
                  .map((l) => l.trim())
                  .filter((l) => l && !l.startsWith("#"));
                const directLine = lines.find((l) => /\.vtt(?:$|[?#])|\.srt(?:$|[?#])/i.test(l)) ?? lines[0];
                if (!directLine) return null;
                const resolved = new URL(directLine, subUri).href;
                if (resolved.includes(".m3u8")) return null;
                return resolved;
              } catch {
                return null;
              }
            };

            const rawSubEntries = subLines
              .slice(0, 30)
              .map((line) => {
                const name = line.match(/NAME="([^"]+)"/)?.[1] ?? "";
                const rawLang = line.match(/LANGUAGE="([^"]+)"/)?.[1] ?? "";
                const uri = line.match(/URI="([^"]+)"/)?.[1] ?? "";
                return { name, rawLang, uri };
              })
              .filter((entry) => Boolean(entry.uri && entry.name));

            const unwrappedSubs = await Promise.all(
              rawSubEntries.map(async ({ name, rawLang, uri }) => {
                const fullUri = new URL(uri, playlistBase).href;
                const unwrapped = await unwrapVixSubUrl(fullUri);
                if (!unwrapped) return null;
                return { name, rawLang, unwrapped };
              }),
            );

            let subIdx = 0;
            for (const entry of unwrappedSubs) {
              if (!entry) continue;
              const normLang = normalizeLang(entry.rawLang) || entry.rawLang;
              subtitles.push({
                id: 7000 + subIdx++,
                url: `/api/proxy?url=${encodeURIComponent(entry.unwrapped)}&referer=${encodeURIComponent(embedUrl)}&format=vtt`,
                label: entry.name,
                lang: normLang,
              });
            }
          }
        }
      }
    } catch {
      // Subtitle parse failure should not block video playback
    }

    if (blockedItalian || unavailable) return null;

    return {
      streamUrl: masterPlaylistUrl,
      embedUrl,
      type: "hls",
      subtitles,
    };
  } catch {
    return null;
  }
}

export interface VidRockResolvedStream {
  streamUrl: string;
  referer: string;
  type: "hls";
  alternates: Array<{ label: string; url: string; referer: string; type: "hls" }>;
}

const VIDROCK_KEY = Buffer.from("7f3e9c2a8b5d1f4e6a9c3b7d2e5f8a1c4b6d9e2f5a8c1b4d7e9f2a5c8b1d4e7f", "hex");

export function decryptVidRockUrl(encoded: string): string | null {
  try {
    const buf = Buffer.from(encoded, "base64url");
    if (buf.length < 28) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(buf.length - 16);
    const data = buf.subarray(12, buf.length - 16);
    const decipher = createDecipheriv("aes-256-gcm", VIDROCK_KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

const VIDROCK_SERVER_ORDER = ["atlas", "lyra", "elara", "vega", "aether", "solara", "altair"] as const;
const VIDROCK_INCOMPATIBLE_HOST_RE = /(?:^|\.)(?:planetaryodyssey\.xyz|cdn\.ngcloud\.app|tiktokcdn\.com)$/i;

function isIncompatibleVidRockUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return VIDROCK_INCOMPATIBLE_HOST_RE.test(parsed.hostname);
  } catch {
    return true;
  }
}

export async function resolveVidRockStream(
  get: typeof fetch,
  tmdbId: string,
  isTv: boolean,
  season?: string | null,
  episode?: string | null,
  timeoutMs: number = 4000,
  originalLang?: string,
  isBlockedHost?: (src: string, referer: string) => Promise<boolean>,
): Promise<VidRockResolvedStream | null> {
  const s = season || "1";
  const e = episode || "1";
  const referer = "https://vidrock.net/";
  const apiUrl = isTv
    ? `https://vidrock.net/api/tv/${encodeURIComponent(tmdbId)}/${encodeURIComponent(s)}/${encodeURIComponent(e)}`
    : `https://vidrock.net/api/movie/${encodeURIComponent(tmdbId)}`;

  try {
    const res = await get(apiUrl, {
      headers: { "user-agent": UA, referer },
      signal: AbortSignal.timeout(Math.min(timeoutMs, 3500)),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as Record<
      string,
      { url?: string; language?: string; flag?: string; type?: string }
    > | null;
    if (!data || typeof data !== "object") return null;

    const orig = normalizeLang(originalLang) || "en";
    const matchesLanguage = (lang?: string): boolean => {
      if (!lang || /original/i.test(lang)) return orig === "en" || !originalLang;
      const norm = normalizeLang(lang);
      return norm === orig;
    };
    const isEnglishOrOriginal = (lang?: string): boolean => {
      if (!lang || /original/i.test(lang)) return true;
      return normalizeLang(lang) === "en";
    };

    const usable = Object.entries(data).filter(
      ([name, entry]) => Boolean(entry && typeof entry.url === "string" && entry.url) && !/^(?:nova|astra)$/i.test(name),
    );
    const exactMatches = usable.filter(([, entry]) => matchesLanguage(entry.language));
    const fallbackEnglish =
      exactMatches.length === 0 && orig !== "en"
        ? usable.filter(([, entry]) => isEnglishOrOriginal(entry.language))
        : [];
    const candidates = (exactMatches.length > 0 ? exactMatches : fallbackEnglish).sort(([a], [b]) => {
      const ia = VIDROCK_SERVER_ORDER.indexOf(a.toLowerCase() as (typeof VIDROCK_SERVER_ORDER)[number]);
      const ib = VIDROCK_SERVER_ORDER.indexOf(b.toLowerCase() as (typeof VIDROCK_SERVER_ORDER)[number]);
      const ra = ia >= 0 ? ia : VIDROCK_SERVER_ORDER.length;
      const rb = ib >= 0 ? ib : VIDROCK_SERVER_ORDER.length;
      return ra - rb;
    });

    const verified: Array<{ name: string; url: string; referer: string }> = [];
    for (const [name, entry] of candidates.slice(0, 4)) {
      const decrypted = decryptVidRockUrl(entry.url!);
      if (!decrypted || !isHttpUrl(decrypted) || isIncompatibleVidRockUrl(decrypted)) continue;
      if (isBlockedHost && (await isBlockedHost(decrypted, referer))) continue;

      try {
        const checkRes = await get(decrypted, {
          headers: { "user-agent": UA, referer, accept: "*/*" },
          signal: AbortSignal.timeout(Math.min(timeoutMs, 3000)),
        });
        if (!checkRes.ok) {
          void checkRes.body?.cancel().catch(() => {});
          continue;
        }
        const ct = (checkRes.headers.get("content-type") || "").toLowerCase();
        const body = await checkRes.text();
        let resolvedUrl: string | undefined;

        if (ct.includes("application/json")) {
          const parsed = JSON.parse(body) as Array<{ resolution?: number; url?: string }>;
          if (Array.isArray(parsed)) {
            const best = parsed
              .filter((item) => typeof item?.url === "string" && isHttpUrl(item.url) && !isIncompatibleVidRockUrl(item.url))
              .sort((a, b) => (b.resolution ?? 0) - (a.resolution ?? 0))[0];
            if (best?.url && (!isBlockedHost || !(await isBlockedHost(best.url, referer)))) {
              resolvedUrl = best.url;
            }
          }
        } else if (body.includes("#EXTM3U") && !body.includes("tiktokcdn.com")) {
          resolvedUrl = decrypted;
        }

        if (resolvedUrl && !verified.some((v) => v.url === resolvedUrl)) {
          verified.push({ name, url: resolvedUrl, referer });
          if (verified.length >= 2) break;
        }
      } catch {
        // ignore failed VidRock candidate
      }
    }

    if (verified.length === 0) return null;
    return {
      streamUrl: verified[0]!.url,
      referer,
      type: "hls",
      alternates: verified.slice(1).map((v) => ({
        label: `Server 2 (VidRock ${v.name})`.slice(0, 60),
        url: v.url,
        referer: v.referer,
        type: "hls",
      })),
    };
  } catch {
    return null;
  }
}

export interface VidNestResolvedStream {
  streamUrl: string;
  referer: string;
  type: "hls";
  subtitles: SubtitleTrack[];
  alternates: Array<{ label: string; url: string; referer: string; type: "hls" }>;
}

const VIDNEST_SECRET = "K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2";
const VIDNEST_SERVERS = ["flixhq", "yflix", "rogflix"] as const;

export function decryptVidNestPayload(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const obj = raw as { v?: unknown; d?: unknown; n?: unknown };
  if (obj.v !== 2 || typeof obj.d !== "string" || typeof obj.n !== "string") return raw;
  try {
    const key = createHash("sha256").update(`${obj.n}|${VIDNEST_SECRET}`).digest();
    const buf = Buffer.from(obj.d, "base64url");
    if (buf.length < 28) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(buf.length - 16);
    const data = buf.subarray(12, buf.length - 16);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    return JSON.parse(plain);
  } catch {
    return null;
  }
}

export async function resolveVidNestStream(
  get: typeof fetch,
  tmdbId: string,
  isTv: boolean,
  season?: string | null,
  episode?: string | null,
  timeoutMs: number = 4500,
  isBlockedHost?: (src: string, referer: string) => Promise<boolean>,
): Promise<VidNestResolvedStream | null> {
  const s = season || "1";
  const e = episode || "1";
  const verified: Array<{ srv: string; url: string; referer: string; subtitles: SubtitleTrack[] }> = [];
  const seenUrls = new Set<string>();

  for (const srv of VIDNEST_SERVERS) {
    try {
      const base = isTv
        ? `https://promox.vidnest.fun/${srv}/tv/${encodeURIComponent(tmdbId)}/${encodeURIComponent(s)}/${encodeURIComponent(e)}`
        : `https://promox.vidnest.fun/${srv}/movie/${encodeURIComponent(tmdbId)}`;
      const apiUrl = `${base}?_n=${encodeURIComponent(randomBytes(16).toString("base64url"))}`;
      const res = await get(apiUrl, {
        headers: { "user-agent": UA, referer: "https://vidnest.fun/", origin: "https://vidnest.fun" },
        signal: AbortSignal.timeout(Math.min(timeoutMs, 3500)),
      });
      if (!res.ok) continue;
      const rawJson = await res.json().catch(() => null);
      const dec = decryptVidNestPayload(rawJson) as {
        url?: string;
        streams?: Array<{ url?: string; headers?: { Referer?: string; referer?: string } }>;
        sources?: Array<{ url?: string }>;
        headers?: { Referer?: string; referer?: string };
        subtitles?: Array<{ lang?: string; label?: string; url?: string }>;
      } | null;
      if (!dec || typeof dec !== "object") continue;

      const candidateUrl =
        (typeof dec.url === "string" && dec.url) ||
        (typeof dec.streams?.[0]?.url === "string" && dec.streams[0].url) ||
        (typeof dec.sources?.[0]?.url === "string" && dec.sources[0].url) ||
        undefined;
      if (!candidateUrl || !isHttpUrl(candidateUrl) || seenUrls.has(candidateUrl)) continue;
      const streamReferer =
        dec.headers?.Referer ||
        dec.headers?.referer ||
        dec.streams?.[0]?.headers?.Referer ||
        dec.streams?.[0]?.headers?.referer ||
        "https://vidnest.fun/";
      if (isBlockedHost && (await isBlockedHost(candidateUrl, streamReferer))) continue;

      const checkRes = await get(candidateUrl, {
        headers: { "user-agent": UA, referer: streamReferer, accept: "*/*" },
        signal: AbortSignal.timeout(Math.min(timeoutMs, 3000)),
      });
      if (!checkRes.ok) {
        void checkRes.body?.cancel().catch(() => {});
        continue;
      }
      const m3u8 = await checkRes.text();
      if (!m3u8.includes("#EXTM3U")) continue;

      const subtitles: SubtitleTrack[] = [];
      let subIdx = 0;
      for (const sub of dec.subtitles ?? []) {
        if (!sub?.url || !isHttpUrl(sub.url)) continue;
        const rawLabel = (sub.label || sub.lang || "en").trim();
        const baseWord = rawLabel.split(/\s*[\(\[\-–—:]/)[0]?.trim() || rawLabel;
        const lang = normalizeLang(baseWord) || "en";
        subtitles.push({
          id: 5000 + subIdx++,
          url: `/api/proxy?url=${encodeURIComponent(sub.url)}&referer=${encodeURIComponent(streamReferer)}&format=vtt`,
          label: (LANG_NAMES[lang] || languageName(lang, "en") || rawLabel).slice(0, 100),
          lang,
        });
      }

      seenUrls.add(candidateUrl);
      verified.push({ srv, url: candidateUrl, referer: streamReferer, subtitles });
      if (verified.length >= 2) break;
    } catch {
      // ignore failed VidNest server and try next
    }
  }

  if (verified.length === 0) return null;
  const primary = verified[0]!;
  return {
    streamUrl: primary.url,
    referer: primary.referer,
    type: "hls",
    subtitles: primary.subtitles,
    alternates: verified.slice(1).map((v) => ({
      label: `Server 2 (VidNest ${v.srv})`.slice(0, 60),
      url: v.url,
      referer: v.referer,
      type: "hls",
    })),
  };
}

export interface FilmpireAdapterOptions {
  /** How the sites are asked. Default: `providerFetch()`, which goes to public addresses only and reads no more than a bounded answer. */
  fetch?: typeof fetch;
  /** What is looked for beside the stream (see `ExtrasLookup`). Default: the subtitle sites and the Romanian dub catalogue. */
  extras?: ExtrasLookup;
  /** How long the film waits for the extras once its stream is known (see `EXTRAS_GRACE_MS`). Tests shorten it. */
  extrasGraceMs?: number;
  /** Whether to probe candidate stream CDNs (e.g. Cloudflare-gated anime hosts) before returning them. Default: enabled when using live `fetch`. */
  probeStreamHost?: boolean;
}

/** The title whose extras are wanted: its numbers, its name, and the episode when it is a series. */
export interface ExtrasAsk {
  imdbId?: string;
  tmdbId: string;
  title?: string;
  isTv: boolean;
  season?: number;
  episode?: number;
}

/**
 * What is looked for beside the stream, each on its own: the subtitles the subtitle site lists (through the proxy), the Romanian subtitles the Romanian
 * sites have (fetched and kept by `RomanianSubtitleManager`), and a Romanian dubbed source when the catalogue knows one. They are asked while the stream
 * is being found, not after it, and the film does not wait for them past a moment (see `EXTRAS_GRACE_MS`).
 */
export interface Extras {
  listed: Promise<SubtitleTrack[]>;
  vdrk?: Promise<SubtitleTrack[]>;
  fallback?: Promise<SubtitleTrack[]>;
  romanian: Promise<SubtitleTrack[]>;
  dub: Promise<AlternateSource | undefined>;
}
export type ExtrasLookup = (ask: ExtrasAsk, get: typeof fetch) => Extras;

/**
 * How long after the stream is known the look-up waits for the extras. A viewer waits for the film, not for a fourth subtitle site; what has come by then
 * goes with the film, and the rest is for the next look (the Romanian sites' answers are kept once they come, so the next episode has them from the start).
 * The subtitle site's list takes a fraction of a second; the Romanian sites, which send whole archives, a few seconds when the title is new to them.
 */
export const EXTRAS_GRACE_MS = 900;

/**
 * Ranks a subtitle file by release quality keywords.
 * Official/Retail/WEB-DL/BluRay/SDH releases score higher than low-quality cam/dvdrip/xvid rips.
 * Second to `releaseRank` (shared/tracks.ts), the order the screens turn a track on by: WEB, then BluRay, then DVD, then the rest, and a file of
 * only songs or forced lines last, as measured against the site's streams. This only tells apart files that order puts level.
 */
export function subtitleQualityScore(fileName?: string, fpsMilli?: number): number {
  if (!fileName && !fpsMilli) return 0;
  const f = (fileName ?? "").toLowerCase();
  let score = 0;
  if (f) {
    if (/\b(?:web-?dl|webrip|bluray|bdrip|remux|retail|official|sdh|proper)\b/i.test(f)) score += 10;
    if (/\b(?:netflix|amazon|disney|apple|hulu|hbo)\b/i.test(f)) score += 5;
    if (/\b(?:1080p|2160p|4k|720p)\b/i.test(f)) score += 3;
    if (/\b(?:dvdrip|xvid|divx|tvrip|cam|hdcam|camrip|r[456]cam|r[456]|ts|hdts|telesync|tc|telecine|workprint|dvdscr|screener)\b/i.test(f)) score -= 10;
    if (/\bpal\b/i.test(f)) score -= 10;
    if (/\bcd[.\s_-]*[12]\b/i.test(f)) score -= 15;
  }
  if (fpsMilli !== undefined) {
    if (fpsMilli >= 24900 && fpsMilli <= 25100) score -= 12;
    else if (fpsMilli >= 23900 && fpsMilli <= 24100) score += 4;
  }
  return score;
}

/** The subtitles the subtitle site (OpenSubtitles, through strem.io) lists for a title, as tracks through the proxy: no more than twelve in one language. */
export async function listedSubtitles(get: typeof fetch, imdbId: string, season?: number, episode?: number, showTitle?: string): Promise<SubtitleTrack[]> {
  const endpoint =
    season && episode
      ? `https://opensubtitles-v3.strem.io/subtitles/series/${imdbId}:${season}:${episode}.json`
      : `https://opensubtitles-v3.strem.io/subtitles/movie/${imdbId}.json`;
  const subData = await getJson<{
    subtitles?: Array<{
      id: string;
      url: string;
      lang: string;
      subtitleFileName?: string;
      movieReleaseName?: string;
      fpsMilli?: number;
      season?: number;
      episode?: number;
    }>;
  }>(get, endpoint);
  const rawList = subData?.subtitles ?? [];

  const conflictingForeignTag = /[-._\s](?:heb|hebrew|ara|arabic|tur|turkish|pol|polish|por|brazilian|spa|esp|fre|fra|ger|deu|rus|ita|gre|ell|hun|cze|bul|srp|hrv|rum|ron)(?:\.(?:srt|vtt))?$/i;
  const sePairRegex = /\bs0*(\d{1,2})\s*[.\-_]?\s*e0*(\d{1,3})\b|\b0*(\d{1,2})\s*x\s*0*(\d{1,3})\b/gi;
  const ukTagRegex = /(?:^|[^a-z0-9])uk(?![a-z0-9])/i;
  const usTagRegex = /(?:^|[^a-z0-9])usa?(?![a-z0-9])/i;

  const filtered = rawList
    .map((item) => {
      const rawLang = (item.lang || "en").toLowerCase();
      const normalizedLang = ["ro", "ron", "rum"].includes(rawLang) ? "ro" : (["en", "eng"].includes(rawLang) ? "en" : rawLang);
      const releaseText = (item.subtitleFileName || item.movieReleaseName || "").trim();
      return { item, rawLang, normalizedLang, releaseText };
    })
    .filter(({ item, rawLang, normalizedLang, releaseText }) => {
      if (!item.url) return false;
      if (season && episode) {
        if (typeof item.season === "number" && item.season > 0 && item.season !== season) return false;
        if (typeof item.episode === "number" && item.episode > 0 && item.episode !== episode) return false;
        if (releaseText) {
          const pairs = [...releaseText.matchAll(sePairRegex)];
          if (pairs.length > 0) {
            const anyMatch = pairs.some((m) => Number(m[1] ?? m[3]) === season && Number(m[2] ?? m[4]) === episode);
            if (!anyMatch) return false;
          }
        }
      }
      if ((normalizedLang === "en" || rawLang === "eng") && releaseText && conflictingForeignTag.test(releaseText)) {
        return false;
      }
      return true;
    });

  // Reject wrong UK vs US edition within each language when the opposite edition is also available
  let countryFiltered = filtered;
  if (showTitle) {
    const wantsUk = ukTagRegex.test(showTitle);
    const hasNonUk = new Set<string>();
    const hasUk = new Set<string>();
    for (const entry of filtered) {
      if (ukTagRegex.test(entry.releaseText)) hasUk.add(entry.normalizedLang);
      else hasNonUk.add(entry.normalizedLang);
    }
    countryFiltered = filtered.filter((entry) => {
      if (!wantsUk && ukTagRegex.test(entry.releaseText)) {
        if (season && episode) return false;
        if (hasNonUk.has(entry.normalizedLang)) return false;
      }
      if (wantsUk && hasUk.has(entry.normalizedLang) && usTagRegex.test(entry.releaseText) && !ukTagRegex.test(entry.releaseText)) return false;
      return true;
    });
  }

  // English (en, eng) and then Romanian (ro, ron, rum) at the top, so both are always included.
  // Within the same language, higher quality releases (Retail, WEB-DL, BluRay) come first.
  const sortedSubs = [...countryFiltered].sort((a, b) => {
    const prioA = a.normalizedLang === "en" ? 0 : a.normalizedLang === "ro" ? 1 : 2;
    const prioB = b.normalizedLang === "en" ? 0 : b.normalizedLang === "ro" ? 1 : 2;
    if (prioA !== prioB) return prioA - prioB;
    const rank = releaseRank(a.releaseText) - releaseRank(b.releaseText);
    if (rank !== 0) return rank;
    return subtitleQualityScore(b.releaseText, b.item.fpsMilli) - subtitleQualityScore(a.releaseText, a.item.fpsMilli);
  });

  const tracks: SubtitleTrack[] = [];
  const seenLangs = new Set<string>();
  for (const { item, rawLang, normalizedLang, releaseText } of sortedSubs) {
    if (tracks.length >= MAX_SUBTITLES) break;
    const count = [...seenLangs].filter((l) => l.startsWith(`${normalizedLang}_`)).length;
    if (count >= 12) continue;
    seenLangs.add(`${normalizedLang}_${count}`);

    const langName = LANG_NAMES[rawLang] || LANG_NAMES[normalizedLang] || normalizedLang.toUpperCase();
    let label: string;
    if (releaseText) {
      const clean = releaseText.replace(/\.(srt|vtt)$/i, "").trim();
      label = count === 0 ? `${langName} · ${clean}` : `${langName} (${count + 1}) · ${clean}`;
    } else {
      label = count === 0 ? `${langName} · OpenSubtitles` : `${langName} (${count + 1}) · OpenSubtitles`;
    }
    tracks.push({
      id: tracks.length,
      url: `/api/proxy?url=${encodeURIComponent(item.url)}&format=vtt`,
      label: label.slice(0, 100),
      lang: normalizedLang,
    });
  }
  return tracks;
}
/**
 * The subtitles that go with the film: a few of each language from each source (see `filterDiverseSubtitles`), English first, then Romanian, with
 * clean numbers. Undefined when there are none. (The season-pack sites are asked as one of the extras, see `lookForExtras`: never a wait of their own.)
 */
export function finalSubtitles(tracks: SubtitleTrack[]): SubtitleTrack[] | undefined {
  const diverse = filterDiverseSubtitles(tracks, { maxTotal: MAX_SUBTITLES });
  return diverse.length > 0 ? diverse : undefined;
}

/**
 * The season-pack sites (TVSubtitles, and SubDL when it has a key), for an episode the subtitle site listed nothing for. They are asked only then, and
 * only for a series: a film of the same name as a show must not get the show's lines. They answer within the same moment as the other extras or not
 * at all for this look; what they send is kept, so the next episode of the season has it from the start.
 */
async function seasonPackSubtitles(ask: ExtrasAsk): Promise<SubtitleTrack[]> {
  if (!ask.isTv || !ask.title || ask.season === undefined || ask.episode === undefined) return [];
  const { getFallbackSubtitleManager } = await import("../../subtitles/fallbackSubtitles");
  return getFallbackSubtitleManager().getSubtitles({ title: ask.title, season: ask.season, episode: ask.episode, imdbId: ask.imdbId, tmdbId: ask.tmdbId });
}

async function movieFallbackSubtitles(ask: ExtrasAsk): Promise<SubtitleTrack[]> {
  if (ask.isTv || !ask.imdbId) return [];
  const { getFallbackSubtitleManager } = await import("../../subtitles/fallbackSubtitles");
  return getFallbackSubtitleManager().getMovieSubtitles(ask.imdbId, ask.title);
}

/** Keyless multi-language TMDB VTT subtitle source (sub.vdrk.site, /v2 and /v1 in parallel, preferring /v2). */
export async function vdrkSubtitles(
  get: typeof fetch,
  tmdbId: string,
  isTv: boolean,
  season?: number,
  episode?: number,
): Promise<SubtitleTrack[]> {
  const pathPart =
    isTv && season && episode
      ? `tv/${encodeURIComponent(tmdbId)}/${season}/${episode}`
      : `movie/${encodeURIComponent(tmdbId)}`;

  const fetchVersion = async (version: "v2" | "v1"): Promise<Array<{ label?: string; file?: string }> | null> => {
    try {
      const res = await get(`https://sub.vdrk.site/${version}/${pathPart}`, {
        headers: { Accept: "application/json", "user-agent": UA },
        signal: AbortSignal.timeout(1200),
      });
      if (!res.ok) return null;
      const parsed = (await res.json().catch(() => null)) as Array<{ label?: string; file?: string }> | null;
      return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
    } catch {
      return null;
    }
  };

  const [v2Res, v1Res] = await Promise.all([fetchVersion("v2"), fetchVersion("v1")]);
  const data = v2Res ?? v1Res;
  if (!data || data.length === 0) return [];

  const candidates: Array<{ lang: string; label: string; url: string }> = [];
  const seenUrls = new Set<string>();
  const perLangCount = new Map<string, number>();

  for (const entry of data) {
    if (!entry?.file || !entry?.label || !isHttpUrl(entry.file)) continue;
    if (seenUrls.has(entry.file)) continue;
    const baseWord = entry.label.split(/\s*[-–—(:]/)[0]?.replace(/\d+$/, "").trim() || entry.label.trim();
    const code = normalizeLang(baseWord);
    if (!code || !/^[a-z]{2}$/.test(code) || !languageName(code, "en")) continue;
    const count = perLangCount.get(code) ?? 0;
    if (count >= 2) continue;
    seenUrls.add(entry.file);
    perLangCount.set(code, count + 1);

    const langName = LANG_NAMES[code] || languageName(code, "en") || code.toUpperCase();
    const suffix = /\bsdh\b|\bhi\b/i.test(entry.label) ? " · SDH" : "";
    const label = count === 0 ? `${langName}${suffix}` : `${langName} (${count + 1})${suffix}`;
    candidates.push({
      lang: code,
      label: label.slice(0, 100),
      url: `/api/proxy?url=${encodeURIComponent(entry.file)}&format=vtt`,
    });
  }

  candidates.sort((a, b) => {
    const pA = a.lang === "en" ? 0 : a.lang === "ro" ? 1 : 2;
    const pB = b.lang === "en" ? 0 : b.lang === "ro" ? 1 : 2;
    return pA - pB;
  });

  return candidates.slice(0, MAX_SUBTITLES).map((c, idx) => ({
    id: 6000 + idx,
    url: c.url,
    label: c.label,
    lang: c.lang,
  }));
}

/** The extras as the server looks for them: OpenSubtitles, VDRK, independent YTS/TVSubtitles fallback, Romanian sites, and Romanian dub catalogue, all at once. */
export const lookForExtras: ExtrasLookup = (ask, get) => {
  const osListed = (ask.imdbId
    ? listedSubtitles(get, ask.imdbId, ask.isTv ? ask.season : undefined, ask.isTv ? ask.episode : undefined, ask.title).catch((): SubtitleTrack[] => [])
    : Promise.resolve([] as SubtitleTrack[]));

  const vdrkListed = vdrkSubtitles(get, ask.tmdbId, ask.isTv, ask.season, ask.episode).catch((): SubtitleTrack[] => []);

  const fallback = Promise.all([osListed, vdrkListed])
    .then(async ([osSubs, vdrkSubs]) => {
      const fast = [...vdrkSubs, ...osSubs];
      const hasGoodEn = fast.some((s) => (s.lang === "en" || s.lang === "eng") && releaseRank(s.label) <= 3);
      const hasGoodRo = fast.some((s) => (s.lang === "ro" || s.lang === "ron" || s.lang === "rum") && releaseRank(s.label) <= 3);
      if (ask.isTv && (!hasGoodEn || !hasGoodRo || fast.length === 0)) {
        return await seasonPackSubtitles(ask).catch((): SubtitleTrack[] => []);
      }
      if (!ask.isTv && ask.imdbId && !hasGoodEn) {
        return await movieFallbackSubtitles(ask).catch((): SubtitleTrack[] => []);
      }
      return [];
    })
    .catch((): SubtitleTrack[] => []);

  return {
    listed: osListed,
    vdrk: vdrkListed,
    fallback,
    romanian: (async () => {
      const { getRomanianSubtitleManager } = await import("../../subtitles/romanian");
      return getRomanianSubtitleManager().getSubtitles({ imdbId: ask.imdbId, tmdbId: ask.tmdbId, title: ask.title, season: ask.season, episode: ask.episode });
    })(),
    dub: (async () => {
      const { getRomanianDubSource } = await import("../../dubs/romanian");
      const roDub = await getRomanianDubSource({ tmdbId: ask.tmdbId, imdbId: ask.imdbId, title: ask.title ?? "", type: ask.isTv ? "tv" : "movie", season: ask.season, episode: ask.episode });
      return roDub ? { label: "Română (Dublat)", stream: roDub.stream, subtitles: roDub.subtitles } : undefined;
    })(),
  };
};

/** What of the extras has come within `graceMs`: each that has not (or that failed) is as if it had found nothing. */
async function extrasByThen(extras: Extras, graceMs: number): Promise<[SubtitleTrack[], SubtitleTrack[], AlternateSource | undefined]> {
  let timer: NodeJS.Timeout | undefined;
  let earlyTimer: NodeJS.Timeout | undefined;
  let doneEarly: (() => void) | undefined;
  const over = new Promise<void>((done) => {
    doneEarly = done;
    timer = setTimeout(done, graceMs);
  });
  const byThen = <T>(value: Promise<T>, fallback: T): Promise<T> => Promise.race([value.catch(() => fallback), over.then(() => fallback)]);

  // If listed subtitles arrive with both English and Romanian (or ample tracks), don't stall for external archive scrapers
  void extras.listed
    .then((tracks) => {
      const hasEn = tracks.some((s) => s.lang === "en" || s.lang === "eng");
      const hasRo = tracks.some((s) => s.lang === "ro" || s.lang === "ron" || s.lang === "rum");
      if ((hasEn && hasRo) || tracks.length >= 8) {
        earlyTimer = setTimeout(() => doneEarly?.(), 100);
      }
    })
    .catch(() => {});

  const began = performance.now();
  try {
    const [listed, vdrk, fallback, romanian, dub] = await Promise.all([
      byThen(extras.listed, []),
      byThen(extras.vdrk ?? Promise.resolve([]), []),
      byThen(extras.fallback ?? Promise.resolve([]), []),
      byThen(extras.romanian, []),
      byThen(extras.dub, undefined),
    ]);
    return [[...vdrk, ...listed, ...fallback], romanian, dub];
  } finally {
    clearTimeout(timer);
    clearTimeout(earlyTimer);
    noteExtrasWait(performance.now() - began); // (the part of a slow look-up that is the extras' and not the stream's, on its `resolve` line)
  }
}

type TmdbSeasonCount = { season_number?: number; name?: string; episode_count?: number };
type TmdbEpisodeMark = { season_number?: number; episode_number?: number } | null;
type TmdbTitle = {
  title?: string;
  name?: string;
  imdb_id?: string;
  external_ids?: { imdb_id?: string };
  genres?: Array<{ id?: number }>;
  original_language?: string;
  seasons?: TmdbSeasonCount[];
  last_episode_to_air?: TmdbEpisodeMark;
};

export interface ShowShape {
  seasons?: readonly TmdbSeasonCount[] | undefined;
  lastAired?: TmdbEpisodeMark | undefined;
  parts?: Readonly<Record<number, number>> | null | undefined;
}

const watchLink = (id: string, season: number, episode: number): NextEpisode => ({ season, episode, url: `https://filmpire.sc/watch/${id}?s=${season}&e=${episode}` });

function earlierEpisodes(seasons: readonly TmdbSeasonCount[], season: number): number | undefined {
  let total = 0;
  for (let sn = 1; sn < season; sn++) {
    const count = seasons.find((one) => one.season_number === sn)?.episode_count;
    if (typeof count !== "number") return undefined;
    total += count;
  }
  return total;
}

const numberedFromStart = (seasons: readonly TmdbSeasonCount[], season: number, episode: number, before: number): boolean => {
  const own = seasons.find((one) => one.season_number === season)?.episode_count ?? 0;
  return before > 0 && own > 0 && episode > own && episode > before && episode <= before + own;
};

export function absoluteEpisodeOf(seasons: readonly TmdbSeasonCount[], season: number, episode: number): number | undefined {
  if (season <= 1) return undefined;
  const before = earlierEpisodes(seasons, season);
  if (!before) return undefined;
  return numberedFromStart(seasons, season, episode, before) ? episode : before + episode;
}

export function nextEpisodeOf(id: string, season: number, episode: number, show: ShowShape): NextEpisode | undefined {
  const lastSeason = show.lastAired?.season_number ?? 0;
  const lastEpisode = show.lastAired?.episode_number ?? 0;
  const aired = lastSeason >= 1 && lastEpisode >= 1;
  if (show.parts !== undefined) {
    const counts = show.parts ?? {};
    let before = 0;
    for (let part = 1; part < season; part++) before += counts[part] ?? 24;
    if (aired && lastSeason === 1 && before + episode >= lastEpisode) return undefined;
    return episode >= (counts[season] ?? 24) ? watchLink(id, season + 1, 1) : watchLink(id, season, episode + 1);
  }
  if (aired && (season > lastSeason || (season === lastSeason && episode >= lastEpisode))) return undefined;
  const seasons = show.seasons ?? [];
  const count = seasons.find((one) => one.season_number === season)?.episode_count ?? 0;
  const before = season > 1 ? (earlierEpisodes(seasons, season) ?? 0) : 0;
  const fromStart = numberedFromStart(seasons, season, episode, before);
  if (count <= 0 || episode < (fromStart ? before + count : count)) return watchLink(id, season, episode + 1);
  const later = seasons.flatMap((one) => ((one.season_number ?? 0) > season && (one.episode_count ?? 0) > 0 ? [one.season_number!] : []));
  return later.length > 0 ? watchLink(id, Math.min(...later), fromStart ? episode + 1 : 1) : undefined;
}

export function createFilmpireAdapter(options: FilmpireAdapterOptions = {}): SiteAdapter {
  const get = options.fetch ?? providerFetch();
  const extras = options.extras ?? lookForExtras;
  const extrasGraceMs = options.extrasGraceMs ?? EXTRAS_GRACE_MS;
  const shouldProbeStreamHost = options.probeStreamHost ?? (options.fetch === undefined);
  const resolverProbeCache = new Map<string, ProbeRecord>();
  const tmdbTitleCache = new Map<string, { data: TmdbTitle; isTv?: boolean }>();
  const blockedStreamHosts = new Map<string, { expires: number; blocked: boolean }>();
  const inFlightHostProbes = new Map<string, Promise<boolean>>();
  const BLOCKED_HOST_TTL_MS = 5 * 60_000;
  const OK_HOST_TTL_MS = 2 * 60_000;
  const SCREENFETCH_TURNSTILE_TTL_MS = 5 * 60_000;
  let screenfetchTurnstileUntil = 0;
  const isBlockedHost = async (streamUrl: string, referer: string): Promise<boolean> => {
    let hostname: string;
    try {
      hostname = new URL(streamUrl).hostname.toLowerCase();
    } catch {
      return false;
    }
    const now = Date.now();
    const cached = blockedStreamHosts.get(hostname);
    if (cached && cached.expires > now) return cached.blocked;
    const existingProbe = inFlightHostProbes.get(hostname);
    if (existingProbe) return existingProbe;
    const probe = (async () => {
      try {
        const isPlaylist = /\.m3u8(?:$|[?#])/i.test(streamUrl);
        const res = await get(streamUrl, {
          headers: { "user-agent": UA, referer, accept: "*/*", ...(isPlaylist ? {} : { range: "bytes=0-0" }) },
          signal: AbortSignal.timeout(2000),
        });
        void res.body?.cancel().catch(() => {});
        if (res.status === 403 || res.status === 503) {
          remember(blockedStreamHosts, hostname, { expires: Date.now() + BLOCKED_HOST_TTL_MS, blocked: true }, 200);
          return true;
        }
        if (res.ok || res.status === 206) {
          remember(blockedStreamHosts, hostname, { expires: Date.now() + OK_HOST_TTL_MS, blocked: false }, 200);
          return false;
        }
      } catch {
        // Do not cache transient network timeouts or fetch errors
      } finally {
        inFlightHostProbes.delete(hostname);
      }
      return false;
    })();
    inFlightHostProbes.set(hostname, probe);
    return probe;
  };
  const fetchJson = <T = Record<string, unknown>>(url: string, headers: Record<string, string> = {}): Promise<T> => getJson<T>(get, url, headers);
  const fetchText = (url: string, headers: Record<string, string> = {}): Promise<string> => getText(get, url, headers);
  return {
    id: "filmpire",
    domains: ["filmpire.sc", "filmpire.cc", "www.filmpire.cc", "filmpire.net", "filmpire.to", "filmpire.vip", "vidsrc.me", "screenfetch4.cyou"],
    async resolve(url: URL): Promise<ResolveResult> {
      // (What the look-up learnt from TMDB of an anime rides on the film it found, whichever way it found it, for the player's Skip button: see `withAnimeHint`.)
      const facts: AnimeFacts = {};
      return withAnimeHint(await resolveTitle(url, facts), facts.anime);
    },
  };

  async function resolveTitle(url: URL, facts: AnimeFacts): Promise<ResolveResult> {
      // 1. Parse movie / series info
      const pathMatch = url.pathname.match(/\/(?:watch|movie|tv|series|embed)\/([a-zA-Z0-9_-]+)/i);
      const queryId = url.searchParams.get("tmdb") || url.searchParams.get("id");
      const id = pathMatch?.[1] || queryId;

      if (!id) {
        return { status: "invalid_url" };
      }

      let s = url.searchParams.get("s") || url.searchParams.get("season");
      let e = url.searchParams.get("e") || url.searchParams.get("episode");
      let isTv = Boolean(
        (s && e) ||
        url.pathname.includes("/tv") ||
        url.pathname.includes("/series") ||
        url.searchParams.get("type") === "series" ||
        url.searchParams.get("type") === "tv"
      );
      let contentType = isTv ? "tv" : "movie";
      const isKino = url.hostname.includes("filmpire.sc") || url.hostname.includes("kino4tv.com") || url.hostname.includes("24-7.ro");

      // 2. Fetch metadata from TMDB
      let title = "Filmpire Video";
      let tmdbImdbId: string | undefined;
      let rawShowTitle: string | undefined;
      let tmdbSeasons: TmdbSeasonCount[] | undefined;
      let tmdbLastAired: TmdbEpisodeMark | undefined;
      /** Whether TMDB says the title is animated (genre 16); unknown when TMDB did not answer, or said nothing of its genres. */
      let animated: boolean | undefined;
      let originalLang: string | undefined;
      try {
        const cached = tmdbTitleCache.get(id);
        let tmdbData: TmdbTitle | undefined = cached?.data;
        if (cached?.isTv !== undefined && cached.isTv !== isTv) {
          isTv = cached.isTv;
          contentType = isTv ? "tv" : "movie";
        }
        if (!tmdbData) {
          const tmdbUrl = (cType: string) =>
            `https://api.themoviedb.org/3/${cType}/${id}?append_to_response=external_ids&api_key=${FILMPIRE_TMDB_API_KEY}`;
          try {
            tmdbData = await fetchJson<TmdbTitle>(tmdbUrl(contentType));
          } catch (initialErr) {
            const is404 = (initialErr as { status?: number })?.status === 404 || String(initialErr).includes("HTTP 404");
            const isExplicitMovie = url.pathname.includes("/movie") || url.searchParams.get("type") === "movie";
            if (!isTv && is404 && !isExplicitMovie) {
              tmdbData = await fetchJson<TmdbTitle>(tmdbUrl("tv"));
              isTv = true;
              contentType = "tv";
              s = s || "1";
              e = e || "1";
            } else {
              throw initialErr;
            }
          }
          if (tmdbData) remember(tmdbTitleCache, id, { data: tmdbData, isTv }, 500);
        }
        if (tmdbData.title || tmdbData.name) {
          rawShowTitle = tmdbData.title || tmdbData.name;
          title = rawShowTitle || title;
          if (s && e) title += ` · S${s} E${e}`;
        }
        if (tmdbData.imdb_id) tmdbImdbId = tmdbData.imdb_id;
        else if (tmdbData.external_ids?.imdb_id) tmdbImdbId = tmdbData.external_ids.imdb_id;
        if (Array.isArray(tmdbData.genres)) animated = tmdbData.genres.some((genre) => genre?.id === 16);
        if (tmdbData.original_language) originalLang = tmdbData.original_language;
        if (Array.isArray(tmdbData.seasons)) tmdbSeasons = tmdbData.seasons;
        if (tmdbData.last_episode_to_air && typeof tmdbData.last_episode_to_air === "object") tmdbLastAired = tmdbData.last_episode_to_air;
      } catch {
        // Non-fatal if TMDB is unreachable
      }
      // An animation from Japan, China or Korea (TMDB says so: nothing is asked for it) is an anime the player may ask AniSkip about once it plays.
      if (rawShowTitle && animated === true && (originalLang === "ja" || originalLang === "zh" || originalLang === "ko")) {
        facts.anime = { title: rawShowTitle, season: isTv ? Number(s || "1") : 1, episode: isTv ? Number(e || "1") : 1 };
      }

      const sectionHint = url.searchParams.get("section") || url.searchParams.get("type");
      const isAnimeOrCartoon =
        animated === true ||
        originalLang === "ja" ||
        sectionHint === "anime" ||
        sectionHint === "cartoon" ||
        Boolean(url.searchParams.get("category")?.match(/anime|cartoon/i));

      // The extras (see `ExtrasLookup`) are asked for now, while the sites of the stream are asked, when TMDB has said which title this is; otherwise once
      // the stream's answer has said (below). The season and episode are the link's: a series without them is at its first.
      const askExtras = (imdbId: string | undefined): Extras => {
        const asked = extras({ imdbId, tmdbId: id, title: rawShowTitle, isTv, ...(isTv ? { season: Number(s || "1"), episode: Number(e || "1") } : {}) }, get);
        // (They are waited for only when a stream is found. A look-up that ends without one leaves them, and one of them that fails then, cut off with the
        // look-up, has to have somebody to fail to: a promise that fails with nobody waiting is an error of the whole server's.)
        for (const each of [asked.listed, asked.romanian, asked.dub]) each.catch(() => {});
        return asked;
      };
      let pendingExtras: Extras | undefined = tmdbImdbId ? askExtras(tmdbImdbId) : undefined;

      // Mirror library/filmpire.ts `partsOf` when TMDB keeps a long show as season 1 alone (>30 eps):
      // map `?s=k&e=n` back to the absolute episode within TMDB's season 1, and note whether the cut matches provider seasons.
      const validTmdbSeasons = (tmdbSeasons ?? []).filter((sn) => (sn.season_number ?? 0) >= 1 && (sn.episode_count ?? 0) > 0);
      const isSingleLongTmdbSeason =
        isTv &&
        validTmdbSeasons.length === 1 &&
        validTmdbSeasons[0]!.season_number === 1 &&
        (validTmdbSeasons[0]!.episode_count ?? 0) > 30;

      const seriesAt = (season: number, episode: number): SeriesInfo => {
        const next = isTv && nextEpisodeOf(id, season, episode, {
          seasons: tmdbSeasons,
          lastAired: tmdbLastAired,
          ...(isSingleLongTmdbSeason ? { parts: playerSeasonCounts(Number(id)) ?? null } : {}),
        });
        return next ? { season, episode, next } : { season, episode };
      };

      let partMappingPromise: Promise<{ absoluteEpisode: number; cutByProvider: boolean } | null> | undefined;
      const getSingleSeasonPartMapping = (): Promise<{ absoluteEpisode: number; cutByProvider: boolean } | null> => {
        if (!isSingleLongTmdbSeason) return Promise.resolve(null);
        const reqS = Number(s || "1");
        const reqE = Number(e || "1");
        if (reqS <= 1) return Promise.resolve({ absoluteEpisode: reqE, cutByProvider: true });
        partMappingPromise ??= (async () => {
          let counts: Record<number, number> | undefined;
          try {
            const probe = await probePlayback(Number(id), "tv", get, resolverProbeCache, Date.now, 2000);
            if (probe.ok) counts = probe.seasonCounts;
          } catch {
            // (no answer: the seasons the library's check last told of, as the list was cut by them; else 24-episode parts)
          }
          counts ??= playerSeasonCounts(Number(id));
          const told = Object.entries(counts ?? {})
            .map(([seasonNum, episodes]) => ({ season: Number(seasonNum), episodes }))
            .filter((part) => Number.isInteger(part.season) && part.season >= 1 && Number.isInteger(part.episodes) && part.episodes > 0)
            .sort((a, b) => a.season - b.season);
          const hasContiguousProviderParts = told.length > 1 && told.every((part, idx) => part.season === idx + 1);
          if (hasContiguousProviderParts) {
            let prevCount = 0;
            for (let sn = 1; sn < reqS; sn++) {
              prevCount += counts?.[sn] ?? 24;
            }
            return { absoluteEpisode: prevCount + reqE, cutByProvider: reqS <= told.length };
          }
          return { absoluteEpisode: (reqS - 1) * 24 + reqE, cutByProvider: false };
        })();
        return partMappingPromise;
      };

      // (An anime site is asked only for what can be an anime: a show that TMDB says is not animated or has a Western original language is not looked for there.)
      const fallbackAnime = async (preferredProvider?: "hianime" | "animeheaven"): Promise<ResolveResult | null> => {
        if (!rawShowTitle || animated === false) return null;
        if (originalLang && originalLang !== "ja" && originalLang !== "zh") return null;
        try {
          const targetSeason = Number(s || "1");
          const targetEpisode = Number(e || "1");

          // Normalize strings: remove diacritics (e.g. "Pokémon" -> "Pokemon"), lowercase, strip punctuation
          const normalizeTitle = (str: string): string =>
            str
              .normalize("NFD")
              .replace(/[\u0300-\u036f]/g, "")
              .toLowerCase()
              .replace(/[^a-z0-9\s]/g, " ")
              .replace(/\s+/g, " ")
              .trim();

          const cleanShow = normalizeTitle(rawShowTitle);
          const targetSeasonObj = tmdbSeasons?.find((sn) => sn.season_number === targetSeason);
          const targetSeasonName = targetSeasonObj?.name?.trim();
          const normSeasonName = targetSeasonName ? normalizeTitle(targetSeasonName) : undefined;
          const isGenericSeasonName =
            !normSeasonName ||
            /^season\s*\d+$/i.test(normSeasonName) ||
            normSeasonName === "specials";

          // Calculate absolute episode number:
          // - For single-season TMDB shows cut into parts (e.g. JJK), use the part cut (never TMDB's whole S1 count!).
          // - For multi-season TMDB shows (e.g. Pokémon, Yu Yu Hakusho), sum earlier seasons' episode counts,
          //   unless TMDB already numbers the season from the show's start (One Piece: S23 is E1156-E1180).
          let absoluteEpisode: number | undefined;
          const partMapping = await getSingleSeasonPartMapping();
          if (partMapping && targetSeason > 1) {
            absoluteEpisode = partMapping.absoluteEpisode;
          } else if (tmdbSeasons && targetSeason > 1 && !isSingleLongTmdbSeason) {
            absoluteEpisode = absoluteEpisodeOf(tmdbSeasons, targetSeason, targetEpisode);
          }

          // Build search queries: show title, clean show title, show title + season name
          const searchQueries = new Set<string>();
          searchQueries.add(rawShowTitle);
          if (cleanShow && cleanShow !== rawShowTitle.toLowerCase()) {
            searchQueries.add(cleanShow);
          }
          if (targetSeasonName && !isGenericSeasonName) {
            searchQueries.add(`${cleanShow} ${targetSeasonName}`);
          }
          if (cleanShow.includes("jujutsu")) {
            searchQueries.add("sorcery fight");
          }

          const extractAnimeSeason = (tTitle: string): number => {
            const t = tTitle.toLowerCase();
            // Check explicit season markers BEFORE any "part" word so "Season 3 Part 2" or "Final Season Part 2" are never misclassified as Season 2.
            const explicitNum = t.match(/\bseason\s*(\d+)\b/i) || t.match(/\b(\d+)(?:st|nd|rd|th)\s*season\b/i);
            if (explicitNum) return Number(explicitNum[1]);
            if (/\bsecond\s*season\b/i.test(t)) return 2;
            if (/\b(?:third\s*season|culling\s*game)\b/i.test(t)) return 3;
            if (/\bfourth\s*season\b/i.test(t)) return 4;
            if (/\bfinal\s*season\b|\bthe\s+final\b/i.test(t)) {
              const maxS = validTmdbSeasons.length > 0 ? Math.max(...validTmdbSeasons.map((sn) => sn.season_number ?? 0)) : 0;
              return maxS >= 2 ? maxS : 4;
            }
            if (/\bfifth\s*season\b/i.test(t)) return 5;
            if (/\b(?:movie|film|special|ova)\b/i.test(t) || /\b0\b/.test(t)) return 0;
            return 1;
          };

          const extractCourPart = (tTitle: string): number => {
            const m = tTitle.match(/\b(?:part|cour)\s*(\d+)\b/i) || tTitle.match(/\b(\d+)(?:st|nd|rd|th)\s*(?:part|cour)\b/i);
            return m ? Number(m[1]) : 1;
          };

          const namedSeasons = (tmdbSeasons ?? []).flatMap((sn) => {
            const number = sn.season_number;
            const name = sn.name ? normalizeTitle(sn.name) : "";
            if (!number || number < 1 || !name || /^season\s*\d+$/.test(name) || name === "specials" || ` ${cleanShow} `.includes(` ${name} `)) return [];
            const words = name.replace(/\b(?:the\s*series|part\s*\d+|arc)\b/g, "").replace(/\s+/g, " ").trim();
            return [{ number, names: words.length >= 3 && words !== name ? [name, words] : [name] }];
          });
          const seasonOfTitle = (tTitle: string): number | undefined => {
            const norm = ` ${normalizeTitle(tTitle)} `;
            if (!norm.includes(` ${cleanShow} `)) return undefined;
            let best: { number: number; length: number } | undefined;
            for (const { number, names } of namedSeasons) {
              for (const name of names) if (norm.includes(` ${name} `) && (!best || name.length > best.length)) best = { number, length: name.length };
            }
            return best?.number;
          };
          /** A title that is another of the show's named seasons than the one asked for. */
          const otherSeason = (tTitle: string): boolean => {
            const named = seasonOfTitle(tTitle);
            return named !== undefined && named !== targetSeason;
          };

          const primaryPrefix = rawShowTitle.split(/[:\-–—]/)[0]?.trim() || "";
          const cleanPrimary = normalizeTitle(primaryPrefix);
          const GENERIC_WORDS = new Set(["the", "a", "an", "my", "our", "new", "one", "black", "dark", "red", "blue", "white", "last", "final", "super", "season", "series", "movie", "film", "part"]);

          const belongsToShow = (tTitle: string): boolean => {
            const norm = normalizeTitle(tTitle);
            if (!norm || !cleanShow) return false;
            if (norm === cleanShow) return true;
            if (norm.startsWith(`${cleanShow} `) || cleanShow.startsWith(`${norm} `)) return true;
            for (const q of searchQueries) {
              const nq = normalizeTitle(q);
              if (nq && (norm === nq || norm.startsWith(`${nq} `) || nq.startsWith(`${norm} `))) return true;
            }
            // Match romaji/localized variants sharing the distinctive main title before a colon/dash (e.g. "Frieren: Beyond Journey's End" <-> "Sousou no Frieren").
            if (cleanPrimary && cleanPrimary !== cleanShow && cleanPrimary.length >= 4 && !GENERIC_WORDS.has(cleanPrimary)) {
              if (` ${norm} `.includes(` ${cleanPrimary} `)) return true;
            }
            return false;
          };

          /** Strict movie title matcher: never matches a franchise's TV series or a different numbered film. */
          const matchesAnimeMovie = (tTitle: string): boolean => {
            const norm = normalizeTitle(tTitle);
            if (!norm || !cleanShow) return false;
            if (norm === cleanShow) return true;
            const stripMovieNoise = (sVal: string) =>
              sVal.replace(/\b(?:the\s+movie|movie|film|the)\b/g, " ").replace(/\s+/g, " ").trim();
            const wantedCore = stripMovieNoise(cleanShow);
            const candCore = stripMovieNoise(norm);
            if (!wantedCore || !candCore) return false;
            if (candCore === wantedCore) return true;
            const wantedWords = wantedCore.split(" ").filter((w) => w.length >= 3);
            const candWords = new Set(candCore.split(" "));
            if (wantedWords.length >= 2 && wantedWords.every((w) => candWords.has(w))) return true;
            return false;
          };

          const itself = (name: string): boolean => {
            if (!belongsToShow(name)) return false;
            const norm = normalizeTitle(name);
            if (norm === cleanShow) return true;
            if (norm.startsWith(`${cleanShow} `)) {
              const suffix = norm.slice(cleanShow.length + 1);
              if (/^(?:tv|(?:tv )?(?:19|20)\d\d|uncut|dub|sub|the animation|ghost files|brotherhood)$/.test(suffix)) return true;
            }
            return false;
          };
          const sequel = (name: string): boolean => belongsToShow(name) && normalizeTitle(name).startsWith(`${cleanShow} `) && !itself(name);

          // Calculates episode offset if the show has grouped seasons under an umbrella title (e.g. "Pokemon Journeys" covering S23-S25)
          const umbrellaSeasonOffset = (matchedTitle: string): number => {
            if (!tmdbSeasons || targetSeason <= 1) return 0;
            const normMatched = normalizeTitle(matchedTitle);
            const keywords = normMatched.split(" ").filter((w) => w.length > 3 && !["series", "season", "anime"].includes(w) && w !== cleanShow);
            const matchingKeyword = keywords.find((w) => normSeasonName?.includes(w));
            if (!matchingKeyword) return 0;
            let offset = 0;
            for (const sn of tmdbSeasons) {
              if (sn.season_number && sn.season_number < targetSeason) {
                const sName = sn.name ? normalizeTitle(sn.name) : "";
                if (sName.includes(matchingKeyword) && typeof sn.episode_count === "number") {
                  offset += sn.episode_count;
                }
              }
            }
            return offset;
          };

          // 1. Try AnimeHeaven
          const tryAnimeHeaven = async (): Promise<ResolveResult | null> => {
            try {
              const { animeHeavenSource } = await import("../../library/animeheaven");
              const { createAnimeHeavenAdapter } = await import("./animeheaven");
              const ah = animeHeavenSource({ fetch: get });
              if (!ah.search || !ah.episodes) return null;

              const results: Array<{ title: string; url: string }> = [];
              const seenUrls = new Set<string>();
              const queryList = Array.from(searchQueries);
              const searchSets = await Promise.all(
                queryList.map((query) => ah.search!(query).catch(() => []))
              );
              for (const found of searchSets) {
                for (const item of found) {
                  if (!seenUrls.has(item.url)) {
                    seenUrls.add(item.url);
                    results.push(item);
                  }
                }
              }

              if (results.length === 0) return null;

              let matched: { title: string; url: string } | undefined;
              let episodeToFind = targetEpisode;

              if (!isTv) {
                matched = results.find((r) => matchesAnimeMovie(r.title));
                episodeToFind = 1;
              } else {
                if (targetSeasonName && !isGenericSeasonName && normSeasonName) {
                  matched = results.find((r) => belongsToShow(r.title) && seasonOfTitle(r.title) === targetSeason && !/\b(?:movie|film|special|ova)\b/i.test(r.title));
                  if (matched) episodeToFind = targetEpisode;
                }

                if (!matched && targetSeason > 1) {
                  const matchedSeasonList = results.filter((r) => belongsToShow(r.title) && extractAnimeSeason(r.title) === targetSeason && !otherSeason(r.title));
                  matched = matchedSeasonList[0];
                  if (!matched) {
                    matched = results.find(
                      (r) =>
                        belongsToShow(r.title) &&
                        !otherSeason(r.title) &&
                        (r.title.toLowerCase().includes(`season ${targetSeason}`) ||
                          r.title.toLowerCase().includes(`${targetSeason}nd season`) ||
                          r.title.toLowerCase().includes(`${targetSeason}rd season`) ||
                          r.title.toLowerCase().includes(`${targetSeason}th season`)),
                    );
                  }
                  if (matched) episodeToFind = targetEpisode;
                }

                if (!matched) {
                  if (targetSeason === 1) {
                    const first = (r: { title: string }) => belongsToShow(r.title) && extractAnimeSeason(r.title) === 1 && !otherSeason(r.title) && !/\b(?:movie|film|special|ova)\b/i.test(r.title);
                    matched = results.find((r) => first(r) && itself(r.title)) ?? results.find((r) => first(r) && !sequel(r.title));
                    if (matched) episodeToFind = targetEpisode;
                  } else if (absoluteEpisode) {
                    const baseMatch = results.find((r) => belongsToShow(r.title) && (normalizeTitle(r.title) === cleanShow || itself(r.title)));
                    if (baseMatch) {
                      matched = baseMatch;
                      episodeToFind = absoluteEpisode;
                    }
                  }
                }
              }

              if (!matched) return null;

              const eps = await ah.episodes(matched.url, 1);
              if (!isTv && eps.length !== 1) return null;
              const targetEp = eps.find((ep) => ep.episode === episodeToFind);
              if (!targetEp?.url) return null;

              const ahAdapter = createAnimeHeavenAdapter({ fetch: get });
              const res = await ahAdapter.resolve(new URL(targetEp.url));
              if (res.status === "success") {
                const { series: found, ...media } = res.media;
                return {
                  ...res,
                  media: {
                    ...media,
                    title,
                    page: url.href,
                    ...(found
                      ? { series: isTv ? { ...(found.episodes ? { episodes: found.episodes } : {}), ...seriesAt(targetSeason, targetEpisode) } : { ...found, season: targetSeason, episode: targetEpisode } }
                      : {}),
                  },
                };
              }
              return null;
            } catch {
              return null;
            }
          };

          // 2. Try HiAnime / ZokoAnime (ARM -> direct ZokoAnime MAL fast path first, then HiAnime search)
          const tryHiAnime = async (): Promise<ResolveResult | null> => {
            try {
              const {
                getHiAnimeAiredTime,
                getHiAnimeEpisodes,
                lookupArmMalIds,
                resolveHiAnimeEpisodeStream,
                resolveZokoDirectMal,
                searchHiAnime,
              } = await import("../../library/hianime");

              const prefAudio = url.searchParams.get("audio") || (url.searchParams.get("mode") === "dub" ? "eng" : undefined);
              const hiMode: "sub" | "dub" = prefAudio === "eng" ? "dub" : "sub";

              const normalizeHiSubLang = (raw: string): string => {
                const base = raw.split(/\s*[\(\[\-–—]/)[0]?.trim() || raw;
                return normalizeLang(base) || "en";
              };

              const buildHiAnimeResult = async (resolved: Awaited<ReturnType<typeof resolveHiAnimeEpisodeStream>>): Promise<ResolveResult | null> => {
                if (!resolved) return null;
                const proxiedUrl = streamAddress(resolved.stream.src, resolved.embedUrl, process.env, false);

                const subGroups: Array<{ tracks: typeof resolved.stream.subtitles; referer: string }> =
                  resolved.type === "dub"
                    ? [
                        ...(resolved.alternate?.type === "sub"
                          ? [{ tracks: resolved.alternate.stream.subtitles, referer: resolved.alternate.embedUrl }]
                          : []),
                        { tracks: resolved.stream.subtitles, referer: resolved.embedUrl },
                      ]
                    : [
                        { tracks: resolved.stream.subtitles, referer: resolved.embedUrl },
                        ...(resolved.alternate
                          ? [{ tracks: resolved.alternate.stream.subtitles, referer: resolved.alternate.embedUrl }]
                          : []),
                      ];

                const seenHiSubs = new Set<string>();
                const hiSubs: SubtitleTrack[] = [];
                for (const group of subGroups) {
                  for (const sub of group.tracks) {
                    if (seenHiSubs.has(sub.src)) continue;
                    seenHiSubs.add(sub.src);
                    hiSubs.push({
                      id: hiSubs.length,
                      url: `/api/proxy?url=${encodeURIComponent(sub.src)}&referer=${encodeURIComponent(group.referer)}&format=vtt`,
                      label: (sub.label || sub.lang).slice(0, 100),
                      lang: normalizeHiSubLang(sub.lang),
                    });
                  }
                }

                pendingExtras ??= askExtras(tmdbImdbId);
                const [listed, roSubs] = pendingExtras
                  ? await extrasByThen(pendingExtras, hiSubs.length > 0 ? Math.min(extrasGraceMs, 300) : extrasGraceMs)
                  : [[], []];

                const subList = finalSubtitles([...roSubs, ...hiSubs, ...listed]);

                const primaryLabel = resolved.type === "dub" ? "English Dub" : "Japanese (Sub)";
                const alternates: AlternateSource[] = [];
                if (resolved.alternate) {
                  const altLabel = resolved.alternate.type === "dub" ? "English Dub" : "Japanese (Sub)";
                  alternates.push({
                    label: altLabel,
                    stream: {
                      url: streamAddress(resolved.alternate.stream.src, resolved.alternate.embedUrl, process.env, false),
                      type: "hls",
                      directUrl: resolved.alternate.stream.src,
                    },
                    ...(subList ? { subtitles: subList } : {}),
                  });
                } else if (resolved.altDubStream) {
                  alternates.push({
                    label: "English Dub",
                    stream: {
                      url: streamAddress(resolved.altDubStream.stream.src, resolved.altDubStream.embedUrl, process.env, false),
                      type: "hls",
                      directUrl: resolved.altDubStream.stream.src,
                    },
                    ...(subList ? { subtitles: subList } : {}),
                  });
                }

                return {
                  status: "success",
                  resolver: "filmpire",
                  media: {
                    title,
                    sourceLabel: alternates.length > 0 ? primaryLabel : undefined,
                    stream: {
                      url: proxiedUrl,
                      type: "hls",
                      directUrl: resolved.stream.src,
                    },
                    ...(subList ? { subtitles: subList } : {}),
                    ...(alternates.length > 0 ? { alternates } : {}),
                    // (HiAnime's own times for its own stream, the main one: the player takes them over AniSkip's, and only while it plays this stream.)
                    ...sourceSkipTimes(resolved.stream.skip),
                    page: url.href,
                    ...(isTv ? { series: seriesAt(targetSeason, targetEpisode) } : {}),
                  },
                };
              };

              // Direct ARM (TMDB -> MAL) + ZokoAnime MAL fast path (~150-300 ms, bypasses HiAnime search/episodes/servers hops)
              try {
                const arm = await lookupArmMalIds(id, { isTv, season: targetSeason, fetcher: get });
                if (arm.malIds.length >= 1) {
                  const directEp = !isTv
                    ? 1
                    : arm.seasonMatched
                      ? targetEpisode
                      : arm.malIds.length === 1
                        ? (targetSeason === 1 ? targetEpisode : absoluteEpisode)
                        : undefined;
                  if (directEp !== undefined) {
                    const directResolved = await resolveZokoDirectMal(arm.malIds[0]!, directEp, {
                      mode: hiMode,
                      fetcher: get,
                      ...(shouldProbeStreamHost ? { isBlockedHost } : {}),
                    });
                    if (directResolved) {
                      const directResult = await buildHiAnimeResult(directResolved);
                      if (directResult) return directResult;
                    }
                  }
                }
              } catch {
                // ignore ARM/direct-Zoko failure and fall back to HiAnime catalog search
              }

              const hiResults: Array<{ title: string; href: string; id: string }> = [];
              const seenHiIds = new Set<string>();
              const queryList = Array.from(searchQueries);
              const searchSets = await Promise.all(
                queryList.map((query) => searchHiAnime(query, get).catch(() => []))
              );
              for (const found of searchSets) {
                for (const item of found) {
                  if (!seenHiIds.has(item.id)) {
                    seenHiIds.add(item.id);
                    hiResults.push(item);
                  }
                }
              }
              if (hiResults.length === 0) return null;

              let hiMatched: { title: string; href: string; id: string } | undefined;
              let hiCours: Array<{ title: string; href: string; id: string }> = [];
              let hiEpisodeToFind = targetEpisode;

              const isExtra = (t: string) => /\b(?:movie|film|special|ova|recap|omake|anniversary)\b/i.test(t);
              const dedupByTitle = (list: Array<{ title: string; href: string; id: string }>) => {
                const seen = new Set<string>();
                return list.filter((r) => {
                  const nt = normalizeTitle(r.title);
                  if (seen.has(nt)) return false;
                  seen.add(nt);
                  return true;
                });
              };

              if (!isTv) {
                hiMatched = hiResults.find((r) => matchesAnimeMovie(r.title));
                hiEpisodeToFind = 1;
              } else {
                if (targetSeasonName && !isGenericSeasonName && normSeasonName) {
                  hiCours = dedupByTitle(
                    hiResults.filter((r) => belongsToShow(r.title) && seasonOfTitle(r.title) === targetSeason && !isExtra(r.title)),
                  );
                  if (hiCours.length > 0) {
                    hiMatched = hiCours[0];
                    hiEpisodeToFind = targetEpisode;
                  } else {
                    for (const r of hiResults) {
                      if (!belongsToShow(r.title) || isExtra(r.title)) continue;
                      const offset = umbrellaSeasonOffset(r.title);
                      if (offset > 0) {
                        hiMatched = r;
                        hiEpisodeToFind = offset + targetEpisode;
                        break;
                      }
                    }
                  }
                }

                if (!hiMatched && targetSeason > 1) {
                  const matchedSeasonList = dedupByTitle(
                    hiResults.filter((r) => belongsToShow(r.title) && extractAnimeSeason(r.title) === targetSeason && !otherSeason(r.title) && !isExtra(r.title)),
                  );
                  if (matchedSeasonList.length > 0) {
                    hiCours = matchedSeasonList;
                    hiMatched = matchedSeasonList[0];
                  }
                  if (!hiMatched) {
                    hiMatched = hiResults.find(
                      (r) =>
                        belongsToShow(r.title) &&
                        !otherSeason(r.title) &&
                        !isExtra(r.title) &&
                        (r.title.toLowerCase().includes(`season ${targetSeason}`) ||
                          r.title.toLowerCase().includes(`${targetSeason}nd season`) ||
                          r.title.toLowerCase().includes(`${targetSeason}rd season`) ||
                          r.title.toLowerCase().includes(`${targetSeason}th season`)),
                    );
                  }
                  if (hiMatched) hiEpisodeToFind = targetEpisode;
                }

                if (!hiMatched) {
                  if (targetSeason === 1) {
                    const first = (r: { title: string }) => belongsToShow(r.title) && extractAnimeSeason(r.title) === 1 && !otherSeason(r.title) && !isExtra(r.title);
                    hiMatched = hiResults.find((r) => first(r) && itself(r.title)) ?? hiResults.find((r) => first(r) && !sequel(r.title));
                    if (hiMatched) hiEpisodeToFind = targetEpisode;
                  } else if (absoluteEpisode) {
                    const baseMatch = hiResults.find((r) => belongsToShow(r.title) && (normalizeTitle(r.title) === cleanShow || itself(r.title)));
                    if (baseMatch) {
                      hiMatched = baseMatch;
                      hiEpisodeToFind = absoluteEpisode;
                    }
                  }
                }
              }

              if (!hiMatched) return null;

              let targetEp: { num: number; id: string; title?: string } | undefined;
              if (hiCours.length > 1) {
                // Sort cours chronologically by HiAnime air date (then explicit Part/Cour number, then original order).
                const airedTimes = await Promise.all(hiCours.map((c) => getHiAnimeAiredTime(c.href, get)));
                const orderedCours = hiCours
                  .map((cour, idx) => ({ cour, idx, aired: airedTimes[idx] ?? null, part: extractCourPart(cour.title) }))
                  .sort((a, b) => {
                    if (a.aired !== null && b.aired !== null && a.aired !== b.aired) return a.aired - b.aired;
                    if (a.part !== b.part) return a.part - b.part;
                    return a.idx - b.idx;
                  })
                  .map((entry) => entry.cour);

                let remaining = hiEpisodeToFind;
                for (const cour of orderedCours) {
                  const courEps = await getHiAnimeEpisodes(cour.id, get);
                  // Never skip an empty/failed cour without knowing its episode count — doing so would shift later cours to the wrong episode.
                  if (courEps.length === 0) break;
                  const found = courEps.find((ep) => ep.num === remaining);
                  if (found) {
                    hiMatched = cour;
                    targetEp = found;
                    break;
                  }
                  if (remaining > courEps.length) {
                    remaining -= courEps.length;
                  } else {
                    break;
                  }
                }
              } else {
                const eps = await getHiAnimeEpisodes(hiMatched.id, get);
                if (!isTv && eps.length !== 1) return null;
                targetEp = eps.find((ep) => ep.num === hiEpisodeToFind) ?? (eps.length === 1 && hiEpisodeToFind === 1 ? eps[0] : undefined);
              }
              if (!targetEp) return null;

              const resolved = await resolveHiAnimeEpisodeStream(hiMatched.id, targetEp.num, {
                mode: hiMode,
                fetcher: get,
                ...(shouldProbeStreamHost ? { isBlockedHost } : {}),
              });
              return await buildHiAnimeResult(resolved);
            } catch {
              return null;
            }
          };

          if (preferredProvider === "hianime") {
            return await tryHiAnime();
          }
          if (preferredProvider === "animeheaven") {
            return await tryAnimeHeaven();
          }
          const hi = await tryHiAnime();
          if (hi && hi.status === "success") return hi;
          const ah = await tryAnimeHeaven();
          if (ah && ah.status === "success") return ah;
          return null;
        } catch {
          return null;
        }
      };

      const buildVixSrcResult = async (vx: VixSrcResolvedStream): Promise<ResolveResult> => {
        const imdbId = tmdbImdbId;
        pendingExtras ??= askExtras(imdbId);
        const [listed, roSubs, dub] = pendingExtras
          ? await extrasByThen(pendingExtras, vx.subtitles.length > 0 ? Math.min(extrasGraceMs, 300) : extrasGraceMs)
          : [[], [], undefined];
        const subList = finalSubtitles([...roSubs, ...vx.subtitles, ...listed]);

        const sInfo = isTv ? seriesAt(Number(s || "1"), Number(e || "1")) : undefined;

        const proxiedUrl = streamAddress(vx.streamUrl, vx.embedUrl, process.env, false);
        const alternates: AlternateSource[] = [];

        if (dub) alternates.unshift(dub);
        const cappedAlternates = alternates.slice(0, MAX_ALTERNATES);

        return {
          status: "success",
          resolver: "filmpire",
          media: {
            title: title.slice(0, 300),
            stream: {
              url: proxiedUrl,
              type: "hls",
              directUrl: vx.streamUrl,
            },
            ...(subList ? { subtitles: subList } : {}),
            ...(cappedAlternates.length > 0 ? { alternates: cappedAlternates } : {}),
            ...(sInfo ? { series: sInfo } : {}),
            page: url.href,
          },
        };
      };

      const buildVidRockResult = async (vr: VidRockResolvedStream): Promise<ResolveResult> => {
        const imdbId = tmdbImdbId;
        pendingExtras ??= askExtras(imdbId);
        const [listed, roSubs, dub] = pendingExtras
          ? await extrasByThen(pendingExtras, extrasGraceMs)
          : [[], [], undefined];
        const subList = finalSubtitles([...roSubs, ...listed]);

        const sInfo = isTv ? seriesAt(Number(s || "1"), Number(e || "1")) : undefined;

        const proxiedUrl = streamAddress(vr.streamUrl, vr.referer, process.env, false);
        const alternates: AlternateSource[] = vr.alternates.map((alt) => ({
          label: alt.label,
          stream: {
            url: streamAddress(alt.url, alt.referer, process.env, false),
            type: alt.type,
            directUrl: alt.url,
          },
          ...(subList ? { subtitles: subList } : {}),
        }));

        if (dub) alternates.unshift(dub);
        const cappedAlternates = alternates.slice(0, MAX_ALTERNATES);

        return {
          status: "success",
          resolver: "filmpire",
          media: {
            title: title.slice(0, 300),
            stream: {
              url: proxiedUrl,
              type: vr.type,
              directUrl: vr.streamUrl,
            },
            ...(subList ? { subtitles: subList } : {}),
            ...(cappedAlternates.length > 0 ? { alternates: cappedAlternates } : {}),
            ...(sInfo ? { series: sInfo } : {}),
            page: url.href,
          },
        };
      };

      const buildVidNestResult = async (vn: VidNestResolvedStream): Promise<ResolveResult> => {
        const imdbId = tmdbImdbId;
        pendingExtras ??= askExtras(imdbId);
        const [listed, roSubs, dub] = pendingExtras
          ? await extrasByThen(pendingExtras, vn.subtitles.length > 0 ? Math.min(extrasGraceMs, 300) : extrasGraceMs)
          : [[], [], undefined];
        const subList = finalSubtitles([...roSubs, ...vn.subtitles, ...listed]);

        const sInfo = isTv ? seriesAt(Number(s || "1"), Number(e || "1")) : undefined;

        const proxiedUrl = streamAddress(vn.streamUrl, vn.referer, process.env, false);
        const alternates: AlternateSource[] = vn.alternates.map((alt) => ({
          label: alt.label,
          stream: {
            url: streamAddress(alt.url, alt.referer, process.env, false),
            type: alt.type,
            directUrl: alt.url,
          },
          ...(subList ? { subtitles: subList } : {}),
        }));

        if (dub) alternates.unshift(dub);
        const cappedAlternates = alternates.slice(0, MAX_ALTERNATES);

        return {
          status: "success",
          resolver: "filmpire",
          media: {
            title: title.slice(0, 300),
            stream: {
              url: proxiedUrl,
              type: vn.type,
              directUrl: vn.streamUrl,
            },
            ...(subList ? { subtitles: subList } : {}),
            ...(cappedAlternates.length > 0 ? { alternates: cappedAlternates } : {}),
            ...(sInfo ? { series: sInfo } : {}),
            page: url.href,
          },
        };
      };

      const buildVidLinkResult = async (vl: VidLinkResolvedStream, reqS: string | null = s, reqE: string | null = e): Promise<ResolveResult> => {
        const imdbId = tmdbImdbId;
        pendingExtras ??= askExtras(imdbId);
        const [listed, roSubs, dub] = pendingExtras
          ? await extrasByThen(pendingExtras, (vl.captions?.length ?? 0) > 0 ? Math.min(extrasGraceMs, 300) : extrasGraceMs)
          : [[], [], undefined];

        const vlSubs: SubtitleTrack[] = (vl.captions || []).map((c, i) => {
          const normLang = normalizeLang(c.lang) || "en";
          return {
            id: i,
            url: `/api/proxy?url=${encodeURIComponent(c.url)}&format=vtt`,
            label: (c.label || normLang.toUpperCase()).slice(0, 100),
            lang: normLang.slice(0, 20),
          };
        });

        const subList = finalSubtitles([...roSubs, ...vlSubs, ...listed]);

        const sInfo = isTv ? seriesAt(Number(s || "1"), Number(e || "1")) : undefined;

        const primary = vl.qualities[0]!;
        const proxiedUrl = streamAddress(primary.url, primary.referer || "none", process.env, false);
        const alternates: AlternateSource[] = vl.qualities.slice(1).map((q) => ({
          label: q.label.slice(0, 60),
          quality: q.label.slice(0, 20), // (the same stream in another quality, not another source: the screen lists it under Quality)
          stream: {
            url: streamAddress(q.url, q.referer || "none", process.env, false),
            type: q.type,
            directUrl: q.url,
          },
          subtitles: subList,
        }));

        const isJaOrZh = !originalLang || originalLang === "ja" || originalLang === "zh" || sectionHint === "anime";
        if (rawShowTitle && isTv && alternates.length < 2 && isJaOrZh) {
          try {
            const altAnime = await fallbackAnime();
            if (altAnime?.status === "success") {
              alternates.push({
                label: `Server ${alternates.length + 2} (AnimeHeaven)`.slice(0, 60),
                stream: altAnime.media.stream,
              });
            }
          } catch {
            // ignore
          }
        }

        // For hotlink-sensitive bcdnxw streams or H.265/HEVC MP4s, also attach VixSrc or VidRock (H.264 HLS) as a backup server
        // so browsers without HEVC or relays blocked by bcdnxw can seamlessly switch servers.
        const allHevc = vl.qualities.length > 0 && vl.qualities.every((q) => /hevc|h265|h\.265/i.test(q.codec || ""));
        const needsVixBackup = /bcdnxw\.hakunaymatata\.com|\/h265\//i.test(primary.url) || allHevc;
        if (needsVixBackup) {
          let backupAdded = false;
          try {
            const vx = await resolveVixSrcStream(get, id, isTv, reqS, reqE, 2500, originalLang);
            if (vx) {
              backupAdded = true;
              alternates.push({
                label: "Server 2 (VixSrc)",
                stream: {
                  url: streamAddress(vx.streamUrl, vx.embedUrl, process.env, false),
                  type: "hls",
                  directUrl: vx.streamUrl,
                },
                ...(subList ? { subtitles: subList } : {}),
              });
            }
          } catch {
            // ignore
          }
          if (!backupAdded) {
            try {
              const vr = await runVidRock(3000);
              if (vr) {
                backupAdded = true;
                alternates.push({
                  label: "Server 2 (VidRock)",
                  stream: {
                    url: streamAddress(vr.streamUrl, vr.referer, process.env, false),
                    type: vr.type,
                    directUrl: vr.streamUrl,
                  },
                  ...(subList ? { subtitles: subList } : {}),
                });
              }
            } catch {
              // ignore
            }
          }
          if (!backupAdded) {
            try {
              const vn = await runVidNest(3000);
              if (vn) {
                alternates.push({
                  label: "Server 2 (VidNest)",
                  stream: {
                    url: streamAddress(vn.streamUrl, vn.referer, process.env, false),
                    type: vn.type,
                    directUrl: vn.streamUrl,
                  },
                  ...(subList ? { subtitles: subList } : {}),
                });
              }
            } catch {
              // ignore
            }
          }
        }

        if (dub) alternates.unshift(dub);
        const cappedAlternates = alternates.slice(0, MAX_ALTERNATES);

        return {
          status: "success",
          resolver: "filmpire",
          media: {
            title: title.slice(0, 300),
            ...(vl.qualities.length > 1 ? { quality: primary.label.slice(0, 20) } : {}),
            stream: {
              url: proxiedUrl,
              type: primary.type,
              directUrl: primary.url,
            },
            ...(subList ? { subtitles: subList } : {}),
            ...(cappedAlternates.length > 0 ? { alternates: cappedAlternates } : {}),
            ...(sInfo ? { series: sInfo } : {}),
            page: url.href,
          },
        };
      };

      const isAnime = Boolean(
        originalLang === "ja" ||
        originalLang === "zh" ||
        sectionHint === "anime" ||
        (animated === true && (originalLang === "ja" || originalLang === "zh" || originalLang === "ko")) ||
        url.searchParams.get("category")?.match(/anime/i)
      );

      const getPlayerSeasonEpisode = async (): Promise<[string | null, string | null]> => {
        // For synthetic 24-cut parts of a single-season TMDB show, map ?s=k&e=n back to TMDB's season 1 absolute episode for players.
        const partMap = await getSingleSeasonPartMapping();
        return [
          partMap && !partMap.cutByProvider ? "1" : s,
          partMap && !partMap.cutByProvider ? String(partMap.absoluteEpisode) : e,
        ];
      };

      let vidlinkPromise: Promise<VidLinkResolvedStream | null> | undefined;
      const runVidLink = (timeoutMs = 3000): Promise<VidLinkResolvedStream | null> => {
        vidlinkPromise ??= getPlayerSeasonEpisode()
          .then(([playerS, playerE]) => resolveVidLinkStream(get, id, isTv, playerS, playerE, timeoutMs))
          .catch(() => null);
        return vidlinkPromise;
      };

      let vixPromise: Promise<VixSrcResolvedStream | null> | undefined;
      const runVixSrc = (timeoutMs = 5000): Promise<VixSrcResolvedStream | null> => {
        vixPromise ??= getPlayerSeasonEpisode()
          .then(([playerS, playerE]) => resolveVixSrcStream(get, id, isTv, playerS, playerE, timeoutMs, originalLang))
          .catch(() => null);
        return vixPromise;
      };

      let vidrockPromise: Promise<VidRockResolvedStream | null> | undefined;
      const runVidRock = (timeoutMs = 4000): Promise<VidRockResolvedStream | null> => {
        vidrockPromise ??= getPlayerSeasonEpisode()
          .then(([playerS, playerE]) =>
            resolveVidRockStream(get, id, isTv, playerS, playerE, timeoutMs, originalLang, shouldProbeStreamHost ? isBlockedHost : undefined),
          )
          .catch(() => null);
        return vidrockPromise;
      };

      let vidnestPromise: Promise<VidNestResolvedStream | null> | undefined;
      const runVidNest = (timeoutMs = 4500): Promise<VidNestResolvedStream | null> => {
        vidnestPromise ??= getPlayerSeasonEpisode()
          .then(([playerS, playerE]) =>
            resolveVidNestStream(get, id, isTv, playerS, playerE, timeoutMs, shouldProbeStreamHost ? isBlockedHost : undefined),
          )
          .catch(() => null);
        return vidnestPromise;
      };

      const fallbackStreams = async (): Promise<ResolveResult | null> => {
        const [playerS, playerE] = await getPlayerSeasonEpisode();

        if (isAnime) {
          // Priority #1 for Anime: HiAnime / ZokoAnime / MegaPlay (1080p master HLS, embedded subtitles, skip times)
          try {
            const hi = await fallbackAnime("hianime");
            if (hi && hi.status === "success") return hi;
          } catch {
            // ignore
          }

          // Priority #2 for Anime: VidLink fallback
          try {
            const vl = await runVidLink(VIDLINK_ANIME_TIMEOUT_MS);
            if (vl) return await buildVidLinkResult(vl, playerS, playerE);
          } catch {
            // ignore
          }

          // Priority #3 for Anime: AnimeHeaven
          try {
            const ah = await fallbackAnime("animeheaven");
            if (ah && ah.status === "success") return ah;
          } catch {
            // ignore
          }

          // Priority #4 for Anime: VixSrc fallback
          try {
            const vx = await runVixSrc(5000);
            if (vx) return await buildVixSrcResult(vx);
          } catch {
            // ignore
          }

          // Priority #5 for Anime: VidRock fallback
          try {
            const vr = await runVidRock(4000);
            if (vr) return await buildVidRockResult(vr);
          } catch {
            // ignore
          }

          // Priority #6 for Anime: VidNest fallback
          try {
            const vn = await runVidNest(4500);
            if (vn) return await buildVidNestResult(vn);
          } catch {
            // ignore
          }

          return null;
        }

        // Priority #1 for Western Movies & Series: VidLink (memoized)
        try {
          const vl = await runVidLink(3000);
          if (vl) return await buildVidLinkResult(vl, playerS, playerE);
        } catch {
          // ignore
        }

        // Priority #2 for Western Movies & Series: VixSrc (already in parallel when Screenfetch4 was attempted)
        try {
          const vx = await runVixSrc(5000);
          if (vx) return await buildVixSrcResult(vx);
        } catch {
          // ignore
        }

        // Priority #3 for Western Movies & Series: VidRock (direct AES-GCM HLS)
        try {
          const vr = await runVidRock(4000);
          if (vr) return await buildVidRockResult(vr);
        } catch {
          // ignore
        }

        // Priority #4 for Western Movies & Series: VidNest (AES-GCM HLS via flixhq/yflix/rogflix)
        try {
          const vn = await runVidNest(4500);
          if (vn) return await buildVidNestResult(vn);
        } catch {
          // ignore
        }

        // Secondary fallback only for anime-language titles
        if (animated === true && (!originalLang || originalLang === "ja" || originalLang === "zh" || sectionHint === "anime")) {
          try {
            const alt = await fallbackAnime();
            if (alt && alt.status === "success") return alt;
          } catch {
            // ignore
          }
        }

        return null;
      };

      let fallbackPromise: Promise<ResolveResult | null> | undefined;
      const runFallback = (): Promise<ResolveResult | null> => {
        fallbackPromise ??= fallbackStreams();
        return fallbackPromise;
      };

      // Special-case titles and fast-path resolution:
      // For anime: resolve immediately via HiAnime -> VidLink -> AnimeHeaven -> VixSrc before slow Screenfetch4 retries.
      // For Kino Western titles/cartoons: try fast VidLink first; if it misses, race VixSrc in parallel with Screenfetch4
      // so Screenfetch4 (100% coverage, 1080p original audio) wins as primary while VixSrc attaches as Server 2 (or rescues failures).
      if (isAnime) {
        const fastResult = await runFallback();
        if (fastResult) return fastResult;
      } else if (id === "1400837" || isAnimeOrCartoon || isKino) {
        const vl = await runVidLink(3000);
        if (vl) {
          const [playerS, playerE] = await getPlayerSeasonEpisode();
          return await buildVidLinkResult(vl, playerS, playerE);
        }
        runVixSrc(5000);
        runVidRock(4000);
      }

      // 3. Request embed player from screenfetch4 / vidsrc
      if (Date.now() < screenfetchTurnstileUntil) {
        const fb = await runFallback();
        if (fb) return fb;
        return { status: "unsupported", reason: "No video stream is currently available for this title." };
      }
      const tvQuery = s && e ? `&s=${encodeURIComponent(s)}&e=${encodeURIComponent(e)}` : "";
      let containerUrl: string | undefined;

      try {
        const sfData = await fetchJson<{ src?: string }>(
          `https://screenfetch4.cyou/vs_src.php?type=${contentType}&id=${id}${tvQuery}`,
          { referer: `https://screenfetch4.cyou/embed/${contentType}?tmdb=${id}&o=https%3A%2F%2Ffilmpire.sc` },
        );
        containerUrl = sfData.src;
      } catch {
        // Fallback to vidsrc.me
        try {
          const vsData = await fetchJson<{ src?: string }>(
            `https://vidsrc.me/vs_src.php?type=${contentType}&id=${id}${tvQuery}`,
            { referer: `https://vidsrc.me/embed/${contentType}/${id}` },
          );
          containerUrl = vsData.src;
        } catch (err) {
          if (isSecurityBlock(err)) {
            return { status: "temporary_failure", reason: "Could not reach streaming server." };
          }
          const fb = await runFallback();
          if (fb) return fb;
          return { status: "temporary_failure", reason: "Could not reach streaming server." };
        }
      }

      if (!containerUrl) {
        const fb = await runFallback();
        if (fb) return fb;
        return { status: "unsupported", reason: "Video source currently unavailable." };
      }

      // 4. Fetch container page (stellarconductornexus)
      let playerUrl: string;
      try {
        let landingHtml = "";
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            landingHtml = await fetchText(containerUrl, { referer: "https://screenfetch4.cyou/" });
            if (landingHtml) break;
          } catch (err) {
            if (isSecurityBlock(err)) throw err;
            if (attempt === 1) throw err;
            await new Promise((r) => setTimeout(r, 150));
          }
        }
        const playerMatch = landingHtml.match(/"playerUrl"\s*:\s*"([^"]+)"/i);
        if (!playerMatch?.[1]) {
          throw new Error(`Missing playerUrl in container (len ${landingHtml.length})`);
        }
        playerUrl = new URL(playerMatch[1].replace(/\\u0026/g, "&"), containerUrl).href;
      } catch (err) {
        if (isSecurityBlock(err)) {
          const msg = err instanceof Error ? err.message : String(err);
          return { status: "temporary_failure", reason: `Could not load video player: ${msg}` };
        }
        const fb = await runFallback();
        if (fb) return fb;
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "temporary_failure", reason: `Could not load video player: ${msg}` };
      }

      // 5. Fetch player page and extract CONFIG
      let streamApiUrl: string;
      let playerHtml = "";
      let seriesInfo: SeriesInfo | undefined;
      let tvMetaPromise: Promise<{ seriesInfo: SeriesInfo; epsTitle?: string }> | undefined;
      let playerConfig: { api?: string; apiToken: string; mediaType?: string; streamBase?: string } | undefined;
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            playerHtml = await fetchText(playerUrl, { referer: containerUrl });
            if (playerHtml) break;
          } catch (err) {
            if (attempt === 1) throw err;
            await new Promise((r) => setTimeout(r, 150));
          }
        }
        const configMatch = playerHtml.match(/window\.CONFIG\s*=\s*(\{[\s\S]*?\});/);
        if (!configMatch?.[1]) {
          const titleTag = playerHtml.match(/<title>([^<]+)<\/title>/i)?.[1] || "";
          throw new Error(`Missing window.CONFIG (title: "${titleTag}", len ${playerHtml.length})`);
        }
        const config = JSON.parse(configMatch[1]) as {
          api?: string;
          apiToken?: string;
          rateLimited?: boolean;
          turnstile?: boolean;
          mediaType?: string;
          streamBase?: string;
        };

        if (config.turnstile && !config.apiToken) {
          screenfetchTurnstileUntil = Date.now() + SCREENFETCH_TURNSTILE_TTL_MS;
        }

        if (config.rateLimited || !config.apiToken) {
          const fb = await runFallback();
          if (fb) return fb;
          return {
            status: config.rateLimited ? "temporary_failure" : "unsupported",
            reason: config.rateLimited
              ? "Upstream video provider is temporarily rate-limiting requests. Please wait a moment and try again."
              : "No video stream is currently available for this title.",
          };
        }

        playerConfig = config as { api?: string; apiToken: string; mediaType?: string; streamBase?: string };
        if (config.mediaType === "tv" || config.streamBase || isTv) {
          const targetSeason = s || "1";
          const targetEpisode = e || "1";
          const streamBase = (config.streamBase || config.api || "").replace(/\\u0026/g, "&");
          streamApiUrl = `${streamBase}&season=${encodeURIComponent(targetSeason)}&episode=${encodeURIComponent(targetEpisode)}&stream_urls&api_token=${config.apiToken}`;

          // Kick off seasons/episodes map and TMDB episode names in parallel with Step 6 stream API & WASM decryption
          const currS = Number(targetSeason);
          const currE = Number(targetEpisode);
          tvMetaPromise = (async () => {
            const [epsJson, tmdbSeason] = await Promise.all([
              fetchJson<{ data?: { title?: string; eps?: Record<string, string[] | number[]> } }>(
                `${streamBase}&api_token=${config.apiToken}`,
                { referer: playerUrl },
              ).catch(() => null),
              fetchJson<{ episodes?: Array<{ episode_number?: number; name?: string }> }>(
                `https://api.themoviedb.org/3/tv/${id}/season/${currS}?api_key=${FILMPIRE_TMDB_API_KEY}`,
              ).catch(() => null),
            ]);

            const tmdbNames = new Map<number, string>();
            if (tmdbSeason?.episodes) {
              for (const ep of tmdbSeason.episodes) {
                if (ep.episode_number && ep.name) {
                  tmdbNames.set(ep.episode_number, ep.name);
                }
              }
            }

            const epsTitle = epsJson?.data?.title;
            const epsMap = epsJson?.data?.eps;
            if (epsMap) {
              const seasonNums = Object.keys(epsMap).map(Number).filter((n) => !isNaN(n)).sort((a, b) => a - b);
              let nextS: number | undefined;
              let nextE: number | undefined;

              if (seasonNums.includes(currS)) {
                const epNums = (epsMap[String(currS)] || []).map(Number).filter((n) => !isNaN(n)).sort((a, b) => a - b);
                const eIdx = epNums.indexOf(currE);
                if (eIdx !== -1 && eIdx < epNums.length - 1) {
                  nextS = currS;
                  nextE = epNums[eIdx + 1];
                } else {
                  const sIdx = seasonNums.indexOf(currS);
                  if (sIdx !== -1 && sIdx < seasonNums.length - 1) {
                    const nextSeasonNum = seasonNums[sIdx + 1]!;
                    const nextSeasonEps = (epsMap[String(nextSeasonNum)] || []).map(Number).filter((n) => !isNaN(n)).sort((a, b) => a - b);
                    if (nextSeasonEps.length > 0) {
                      nextS = nextSeasonNum;
                      nextE = nextSeasonEps[0];
                    }
                  }
                }
              }

              const allEpisodes: EpisodeRef[] = [];
              for (const sNum of seasonNums) {
                const epNums = (epsMap[String(sNum)] || []).map(Number).filter((n) => !isNaN(n)).sort((a, b) => a - b);
                for (const epNum of epNums) {
                  if (allEpisodes.length >= MAX_EPISODES) break;
                  const epTitle = sNum === currS && tmdbNames.has(epNum)
                    ? tmdbNames.get(epNum)
                    : `S${sNum}:E${epNum}`;
                  allEpisodes.push({
                    season: sNum,
                    episode: epNum,
                    title: epTitle,
                    url: `https://filmpire.sc/watch/${id}?s=${sNum}&e=${epNum}`,
                  });
                }
              }

              const nextTitle = nextS !== undefined && nextE !== undefined
                ? (nextS === currS && tmdbNames.has(nextE) ? tmdbNames.get(nextE) : `S${nextS}:E${nextE}`)
                : undefined;

              return {
                epsTitle,
                seriesInfo: {
                  season: currS,
                  episode: currE,
                  next: nextS !== undefined && nextE !== undefined ? {
                    season: nextS,
                    episode: nextE,
                    url: `https://filmpire.sc/watch/${id}?s=${nextS}&e=${nextE}`,
                    title: nextTitle,
                  } : undefined,
                  episodes: allEpisodes.length > 0 ? allEpisodes : undefined,
                },
              };
            }

            return {
              epsTitle,
              seriesInfo: {
                season: currS,
                episode: currE,
                next: {
                  season: currS,
                  episode: currE + 1,
                  url: `https://filmpire.sc/watch/${id}?s=${currS}&e=${currE + 1}`,
                  title: `S${currS}:E${currE + 1}`,
                },
              },
            };
          })();
        } else {
          const cleanApi = (config.api || "").replace(/\\u0026/g, "&");
          streamApiUrl = `${cleanApi}&api_token=${config.apiToken}`;
        }
      } catch (err) {
        if (isSecurityBlock(err)) {
          const msg = err instanceof Error ? err.message : String(err);
          return { status: "temporary_failure", reason: `Could not parse video player config: ${msg}` };
        }
        const fb = await runFallback();
        if (fb) return fb;
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "temporary_failure", reason: `Could not parse video player config: ${msg}` };
      }

      // 6. Fetch stream API and decrypt URLs
      let streamUrls: string[] = [];
      let subtitles: SubtitleTrack[] = [];
      let apiImdbId: string | undefined;
      try {
        const apiData = await fetchJson<{
          data?: {
            title?: string;
            imdb_id?: string;
            stream_urls?: string | string[];
            subtitles?: Array<{ file?: string; url?: string; label?: string; lang?: string }>;
            tracks?: Array<{ file?: string; url?: string; label?: string; lang?: string }>;
          };
          subtitles?: Array<{ file?: string; url?: string; label?: string; lang?: string }>;
          tracks?: Array<{ file?: string; url?: string; label?: string; lang?: string }>;
          vs?: { wasm_url?: string };
        }>(streamApiUrl, { referer: playerUrl });

        apiImdbId = apiData.data?.imdb_id;
        const raw = apiData.data?.stream_urls;
        const decryptPromise = typeof raw === "string" && apiData.vs?.wasm_url
          ? decryptWasm(get, raw, apiData.vs.wasm_url, playerUrl)
          : Promise.resolve(Array.isArray(raw) ? raw.filter((u): u is string => typeof u === "string" && isHttpUrl(u)) : []);

        const [decryptedUrls, tvMeta] = await Promise.all([decryptPromise, tvMetaPromise ?? Promise.resolve(undefined)]);
        if (tvMeta) {
          seriesInfo = tvMeta.seriesInfo;
          if (tvMeta.epsTitle && title === "Filmpire Video") {
            title = `${tvMeta.epsTitle} · S${s || "1"} E${e || "1"}`;
          }
        }
        if (apiData.data?.title && (title === "Filmpire Video" || !title)) {
          title = apiData.data.title;
          if (seriesInfo) title += ` · S${seriesInfo.season} E${seriesInfo.episode}`;
        }
        streamUrls = decryptedUrls.slice(0, MAX_STREAMS);

        const rawSubs =
          apiData.data?.subtitles ||
          apiData.subtitles ||
          apiData.data?.tracks ||
          apiData.tracks ||
          [];
        for (const sub of rawSubs) {
          if (subtitles.length >= MAX_SUBTITLES) break;
          const subUrl = sub.file || sub.url;
          if (subUrl && typeof subUrl === "string") {
            const absSub = subUrl.startsWith("http") ? subUrl : new URL(subUrl, playerUrl).href;
            subtitles.push({
              id: subtitles.length,
              url: `/api/proxy?url=${encodeURIComponent(absSub)}&referer=${encodeURIComponent(playerUrl)}`,
              label: sub.label || sub.lang || `Subtitle ${subtitles.length + 1}`,
              lang: sub.lang,
            });
          }
        }
      } catch (err) {
        if (isSecurityBlock(err)) {
          const msg = err instanceof Error ? err.message : String(err);
          return { status: "temporary_failure", reason: `Could not retrieve video stream: ${msg}` };
        }
        const fb = await runFallback();
        if (fb) return fb;
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "temporary_failure", reason: `Could not retrieve video stream: ${msg}` };
      }

      if (subtitles.length === 0) {
        try {
          const trackMatch = playerHtml.match(/tracks\s*:\s*(\[[^\]]+\])/i);
          if (trackMatch?.[1]) {
            const parsed = JSON.parse(trackMatch[1]) as Array<{ file?: string; url?: string; label?: string; lang?: string; kind?: string }>;
            for (const t of parsed) {
              if (subtitles.length >= MAX_SUBTITLES) break;
              if (t.kind && t.kind !== "captions" && t.kind !== "subtitles") continue;
              const subUrl = t.file || t.url;
              if (subUrl && typeof subUrl === "string") {
                const absSub = subUrl.startsWith("http") ? subUrl : new URL(subUrl, playerUrl).href;
                subtitles.push({
                  id: subtitles.length,
                  url: `/api/proxy?url=${encodeURIComponent(absSub)}&referer=${encodeURIComponent(playerUrl)}`,
                  label: t.label || t.lang || `Subtitle ${subtitles.length + 1}`,
                  lang: t.lang,
                });
              }
            }
          }
        } catch {
          // ignore track parse failures
        }
      }

      // Prioritize clean streams over intrusive watermarks like "cinemacity"
      const cleanStreams = streamUrls.filter((u) => !u.toLowerCase().includes("cinemacity"));
      const watermarked = streamUrls.filter((u) => u.toLowerCase().includes("cinemacity"));
      streamUrls = cleanStreams.length > 0 ? [...cleanStreams, ...watermarked] : streamUrls;

      if (streamUrls.length === 0) {
        const fb = await runFallback();
        if (fb) return fb;
        return { status: "unsupported", reason: "No video streams found." };
      }

      // 6.5. The extras: the subtitle site's list, the Romanian sites' subtitles and a dubbed source, as far as they have come a moment after the stream
      // (started earlier when TMDB knew the title; now, with what the stream's answer says of it, otherwise). Then by language: English first, then Romanian, then the rest, each in the order it came (the Romanian sites' own before the player's and the list's).
      const imdbId = apiImdbId || tmdbImdbId;
      pendingExtras ??= askExtras(imdbId);
      const [listed, romanian, dub] = await extrasByThen(pendingExtras, extrasGraceMs);
      const resolvedBaseSubs = finalSubtitles([...romanian, ...subtitles, ...listed]);
      subtitles = resolvedBaseSubs ?? [];

      // 7. Request host tokens in parallel with cache across all stream origins
      let chosenStream = streamUrls[0]!;
      let chosenToken = "";
      // The dedicated relay obtains its own IP-bound token. A website-issued token cannot authorize another machine's media requests.
      const relayOwnsToken = Boolean(process.env.EDGE_STREAM_PROXY_URL?.trim() && process.env.EDGE_STREAM_PROXY_KEY);
      const tokenByOrigin = new Map<string, string>();

      if (!relayOwnsToken) {
        const uniqueOrigins: string[] = [];
        const seenOrigins = new Set<string>();
        for (const sUrl of streamUrls) {
          try {
            const origin = new URL(sUrl).origin;
            if (!seenOrigins.has(origin)) {
              seenOrigins.add(origin);
              uniqueOrigins.push(origin);
            }
          } catch {
            // ignore invalid stream URL
          }
        }
        const settledTokens = await Promise.allSettled(
          uniqueOrigins.map(async (origin) => [origin, await getHostToken(get, origin, playerUrl, playerConfig?.apiToken)] as const),
        );
        for (const item of settledTokens) {
          if (item.status === "fulfilled" && item.value[1]) {
            tokenByOrigin.set(item.value[0], item.value[1]);
          }
        }
        for (const sUrl of streamUrls) {
          try {
            const tok = tokenByOrigin.get(new URL(sUrl).origin);
            if (tok) {
              chosenStream = sUrl;
              chosenToken = tok;
              break;
            }
          } catch {
            // try next stream
          }
        }
      }

      // 8. Stream delivery:
      // When a dedicated relay is configured (EDGE_STREAM_PROXY_URL), the relay streams media chunks using its own IP-bound token (hostToken: true).
      // Video bandwidth stays entirely on the dedicated relay (Oracle Cloud), keeping website bandwidth (Render) near zero.
      const relayReferer = relayOwnsToken
        ? playerUrl
        : playerConfig?.apiToken
          ? `${playerUrl}${playerUrl.includes("?") ? "&" : "?"}api_token=${encodeURIComponent(playerConfig.apiToken)}`
          : playerUrl;
      const delim = chosenStream.includes("?") ? "&" : "?";
      const finalStreamUrl = chosenToken
        ? `${chosenStream}${delim}token=${encodeURIComponent(chosenToken)}&bypass_localize=true`
        : chosenStream;
      const proxiedUrl = streamAddress(finalStreamUrl, relayReferer, process.env, relayOwnsToken);

      // 9. Generate alternates for the other decrypted stream URLs (multiple sources support)
      const alternates: AlternateSource[] = [];
      for (const sUrl of streamUrls) {
        if (sUrl === chosenStream) continue;
        if (alternates.length >= 4) break;
        try {
          const origin = new URL(sUrl).origin;
          const hostName = new URL(sUrl).hostname.split(".")[0] || "Server";
          const altToken = relayOwnsToken ? "" : (tokenByOrigin.get(origin) || "");
          const altDelim = sUrl.includes("?") ? "&" : "?";
          const altFinalUrl = altToken
            ? `${sUrl}${altDelim}token=${encodeURIComponent(altToken)}&bypass_localize=true`
            : sUrl;
          alternates.push({
            label: `Server ${alternates.length + 2} (${hostName})`.slice(0, 60),
            stream: {
              url: streamAddress(altFinalUrl, relayReferer, process.env, relayOwnsToken),
              type: "hls",
              directUrl: altFinalUrl,
            },
            subtitles,
          });
        } catch {
          // ignore failed alternate
        }
      }

      const isJaOrZhScreenfetch = !originalLang || originalLang === "ja" || originalLang === "zh" || sectionHint === "anime";
      if (rawShowTitle && isTv && alternates.length < 4 && isJaOrZhScreenfetch) {
        try {
          const altAnime = await fallbackAnime();
          if (altAnime?.status === "success") {
            alternates.push({
              label: `Server ${alternates.length + 2} (AnimeHeaven)`.slice(0, 60),
              stream: altAnime.media.stream,
            });
          }
        } catch {
          // ignore
        }
      }

      let vixAttached = false;
      if (vixPromise && alternates.length < MAX_ALTERNATES) {
        try {
          const vx = await Promise.race([
            vixPromise,
            new Promise<null>((r) => setTimeout(() => r(null), 250)),
          ]);
          if (vx) {
            vixAttached = true;
            alternates.push({
              label: `Server ${alternates.length + 2} (VixSrc)`.slice(0, 60),
              stream: {
                url: streamAddress(vx.streamUrl, vx.embedUrl, process.env, false),
                type: "hls",
                directUrl: vx.streamUrl,
              },
              ...(subtitles.length > 0 ? { subtitles } : vx.subtitles.length > 0 ? { subtitles: vx.subtitles } : {}),
            });
          }
        } catch {
          // ignore
        }
      }

      if (!vixAttached && vidrockPromise && alternates.length < MAX_ALTERNATES) {
        try {
          const vr = await Promise.race([
            vidrockPromise,
            new Promise<null>((r) => setTimeout(() => r(null), 250)),
          ]);
          if (vr) {
            alternates.push({
              label: `Server ${alternates.length + 2} (VidRock)`.slice(0, 60),
              stream: {
                url: streamAddress(vr.streamUrl, vr.referer, process.env, false),
                type: vr.type,
                directUrl: vr.streamUrl,
              },
              ...(subtitles.length > 0 ? { subtitles } : {}),
            });
          }
        } catch {
          // ignore
        }
      }

      // A Romanian dubbed source, when the catalogue knows one (see `lookForExtras`), is the first alternate.
      if (dub) alternates.unshift(dub);
      const cappedAlternates = alternates.slice(0, MAX_ALTERNATES);

      return {
        status: "success",
        resolver: "filmpire",
        media: {
          title: title.slice(0, 300),
          stream: {
            url: proxiedUrl,
            type: "hls",
            directUrl: finalStreamUrl,
          },
          subtitles: subtitles.length ? subtitles : undefined,
          series: seriesInfo,
          alternates: cappedAlternates.length ? cappedAlternates : undefined,
          page: url.href,
        },
      };
  }
}
