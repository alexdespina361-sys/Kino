import { describe, expect, it } from "vitest";
import {
  filterDiverseSubtitles,
  inferSubtitleSource,
  computeTrackScore,
} from "./diversity";

const crowd = (n: number) => `/api/proxy?url=${encodeURIComponent(`https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/${n}`)}&format=vtt`;

describe("diversity subtitle cleanup", () => {
  it("infers source from url and labels correctly", () => {
    expect(inferSubtitleSource({ id: 0, label: "English", url: "/api/subtitles/ro/123.vtt" })).toBe("romanian");
    expect(inferSubtitleSource({ id: 1, label: "English", url: "/api/subtitles/fallback/sakamoto.vtt" })).toBe("tvsubtitles");
    expect(inferSubtitleSource({ id: 2, label: "English", url: "/api/subtitles/official/hash.vtt" })).toBe("official");
    expect(inferSubtitleSource({ id: 3, label: "English", url: "https://opensubtitles-v3.strem.io/sub.srt" })).toBe("opensubtitles");
    expect(inferSubtitleSource({ id: 4, label: "English", url: "https://dl.subdl.com/sub.zip" })).toBe("subdl");
    expect(inferSubtitleSource({ id: 5, label: "English", url: "https://bcdn.hakunaymatata.com/sub.vtt" })).toBe("provider");
    expect(inferSubtitleSource({ id: 6, label: "English · Film.2024.1080p.WEB-DL", url: crowd(1) })).toBe("opensubtitles");
    expect(inferSubtitleSource({ id: 7, label: "English", url: `/api/proxy?url=${encodeURIComponent("https://cdn.example/captions/en.vtt")}&format=vtt` })).toBe("provider");
    expect(inferSubtitleSource({ id: 8, label: "English", url: `/api/proxy?url=${encodeURIComponent("https://vixsrc.to/sub.vtt")}&format=vtt` })).toBe("vixsrc");
    expect(inferSubtitleSource({ id: 9, label: "English", url: `/api/proxy?url=${encodeURIComponent("https://cache.vdrk.site/v3/movie/27205/English.vtt")}&format=vtt` })).toBe("vdrk");
    expect(inferSubtitleSource({ id: 10, label: "English · 0tv", url: "/api/subtitles/fallback/gd_1_s1e1_en-gestdown.vtt" })).toBe("gestdown");
    expect(inferSubtitleSource({ id: 11, label: "English · BluRay", url: "/api/subtitles/fallback/yts_1_en-yts.vtt" })).toBe("yts");
    expect(inferSubtitleSource({ id: 12, label: "Romanian (RegieLive) · Inception", url: "/api/subtitles/ro/regie_1.vtt" })).toBe("romanian");
  });

  it("ranks Kino Official before Romanian community sites for Romanian tracks", () => {
    const tracks = [
      { id: 0, lang: "ro", label: "Română · Subs.ro", url: "/api/subtitles/ro/1.vtt" },
      { id: 1, lang: "ro", label: "Română · Kino Official", url: "/api/subtitles/official/hash.vtt" },
    ];
    const filtered = filterDiverseSubtitles(tracks);
    expect(filtered[0]!.url).toBe("/api/subtitles/official/hash.vtt");
  });

  it("keeps the stream's own caption first, ahead of three well-named crowd files", () => {
    const stream = { id: 0, label: "English", lang: "en", url: `/api/proxy?url=${encodeURIComponent("https://cdn.example/captions/en.vtt")}&format=vtt` };
    const listed = [1, 2, 3, 4].map((n) => ({ id: n, label: `English (${n}) · Film.2024.1080p.WEB-DL`, lang: "en", url: crowd(n) }));
    const result = filterDiverseSubtitles([...listed, stream]);
    expect(result[0]!.url).toBe(stream.url);
    expect(result.map((t) => t.url)).toEqual([stream.url, crowd(1), crowd(2)]);
  });

  it("limits one language from taking all slots: picks top 3 from best source + top 1 from each other", () => {
    const tracks = [
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `os_${i}`,
        url: `https://opensubtitles/en_${i}.srt`,
        label: `English (OS ${i}) · WEB-DL`,
        lang: "en",
        source: "opensubtitles" as const,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        id: `prov_${i}`,
        url: `https://provider/en_${i}.vtt`,
        label: `English (Official Stream ${i}) · WEB-DL`,
        lang: "en",
        source: "provider" as const,
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        id: `tv_${i}`,
        url: `/api/subtitles/fallback/en_${i}.vtt`,
        label: `English (TVSubtitles ${i}) · WEB-DL`,
        lang: "en",
        source: "tvsubtitles" as const,
      })),
    ];

    const result = filterDiverseSubtitles(tracks);
    expect(result).toHaveLength(5);
    const sources = result.map((t) => inferSubtitleSource(t));
    expect(sources.filter((s) => s === "provider")).toHaveLength(3);
    expect(sources.filter((s) => s === "opensubtitles")).toHaveLength(1);
    expect(sources.filter((s) => s === "tvsubtitles")).toHaveLength(1);
  });

  it("preserves multi-language coverage across languages", () => {
    const raw = [
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `en_${i}`,
        url: `https://opensubtitles/en_${i}.srt`,
        label: `English ${i}`,
        lang: "en",
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `ro_${i}`,
        url: `/api/subtitles/ro/sub_${i}.vtt`,
        label: `Romanian ${i}`,
        lang: "ro",
      })),
      { id: "es_0", url: "https://opensubtitles/es_0.srt", label: "Spanish 0", lang: "es" },
      { id: "es_1", url: "https://opensubtitles/es_1.srt", label: "Spanish 1", lang: "es" },
      { id: "de_0", url: "https://opensubtitles/de_0.srt", label: "German", lang: "de" },
    ];

    const filtered = filterDiverseSubtitles(raw);
    const langs = filtered.map((t) => t.lang);
    expect(langs.slice(0, 3)).toEqual(["en", "en", "en"]);
    expect(langs.includes("ro")).toBe(true);
    expect(langs.includes("es")).toBe(true);
    expect(langs.includes("de")).toBe(true);
  });

  it("deduplicates tracks with identical URLs", () => {
    const tracks = [
      { id: 0, url: "https://example.com/sub1.vtt", label: "English 1", lang: "en" },
      { id: 1, url: "https://example.com/sub1.vtt", label: "English 1 Duplicate", lang: "en" },
    ];
    const res = filterDiverseSubtitles(tracks);
    expect(res).toHaveLength(1);
  });
});
