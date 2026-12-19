import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFilmpireAdapter, listedSubtitles, subtitleQualityScore, finalSubtitles, vdrkSubtitles, type ExtrasAsk, type ExtrasLookup } from "./adapters/filmpire";

/*
 * What the filmpire adapter does around the stream it finds: the extras (the subtitle sites' lists and the Romanian subtitles) are asked for while the
 * stream is being found and do not hold the film up past a moment, and an anime site is asked only about what can be an anime. The sites of the stream
 * are made up here and answer at once; nothing goes anywhere.
 */

const MOVIE = new URL("https://filmpire.sc/movie/603");
const EPISODE = new URL("https://filmpire.sc/watch/1396?s=1&e=1");

/** A fetch for a test: the sites answer as the adapter expects, every address asked is written down, and `over` changes what TMDB says of the title. */
function sites(over: { animated?: boolean } = {}) {
  const asked: URL[] = [];
  const answer = (url: URL): Response => {
    if (url.hostname === "api.themoviedb.org") {
      if (url.pathname.includes("/season/")) return Response.json({ episodes: [] });
      return Response.json({ title: "A Film", name: "A Show", imdb_id: "tt0001", ...(over.animated === undefined ? {} : { genres: [{ id: over.animated ? 16 : 18 }] }) });
    }
    if (url.hostname === "screenfetch4.cyou") return Response.json({ src: "https://container.example/embed/1" });
    if (url.hostname === "container.example") return new Response(JSON.stringify({ playerUrl: "https://player.example/p/1" }));
    if (url.hostname === "player.example") {
      const tv = url.pathname.includes("/p/1") && asked.some((seen) => seen.searchParams.get("type") === "tv");
      const config = tv ? { streamBase: "https://api.player.example/stream?x=1", apiToken: "tok", mediaType: "tv" } : { api: "https://api.player.example/stream?x=1", apiToken: "tok" };
      return new Response(`<script>window.CONFIG = ${JSON.stringify(config)};</script>`);
    }
    if (url.hostname === "api.player.example") {
      if (!url.searchParams.has("stream_urls") && url.searchParams.has("api_token") && asked.some((seen) => seen.searchParams.get("type") === "tv")) {
        return Response.json({ data: { title: "A Show", eps: { "1": [1, 2] } } });
      }
      return Response.json({ data: { stream_urls: ["https://cdn.example/a.m3u8", "https://cdn2.example/b.m3u8"], subtitles: [{ file: "https://player.example/en.vtt", label: "Player English", lang: "en" }] } });
    }
    if (url.pathname === "/generate.php") return new Response("a-token");
    if (url.hostname.endsWith("animeheaven.me")) return new Response("<html></html>");
    return new Response("not found", { status: 404 });
  };
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    asked.push(url);
    return answer(url);
  }) as typeof globalThis.fetch;
  return { fetch, asked, hosts: () => new Set(asked.map((url) => url.hostname)) };
}

const track = (label: string) => ({ id: 0, url: `/api/proxy?url=${encodeURIComponent(`https://subs.example/${label}.vtt`)}`, label });
const never = <T,>(): Promise<T> => new Promise<T>(() => {});

beforeEach(() => {
  vi.stubEnv("EDGE_STREAM_PROXY_URL", "");
  vi.stubEnv("EDGE_STREAM_PROXY_KEY", "");
  vi.stubEnv("DIRECT_STREAMING", "");
  vi.stubEnv("PROXY_VIDEO", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("the extras of a film", () => {
  it("are asked for as soon as TMDB has said which title it is, while the sites of the stream are still being asked", async () => {
    const net = sites();
    let askedWhen: Set<string> | undefined;
    let ask: ExtrasAsk | undefined;
    const extras: ExtrasLookup = (asked) => {
      ask = asked;
      askedWhen = net.hosts();
      return { listed: Promise.resolve([track("Listed")]), romanian: Promise.resolve([track("Română")]), dub: Promise.resolve(undefined) };
    };
    const res = await createFilmpireAdapter({ fetch: net.fetch, extras }).resolve(MOVIE);
    expect(res.status).toBe("success");
    expect(ask).toEqual({ imdbId: "tt0001", tmdbId: "603", title: "A Film", isTv: false });
    expect(askedWhen).toEqual(new Set(["api.themoviedb.org"]));
  });

  it("go with the film by language (English, then Romanian, then the rest), the Romanian sites' own first among the Romanian, numbered from zero", async () => {
    const net = sites();
    // (As the Romanian sites' subtitles come: `RomanianSubtitleManager` names their language, and it is the language that says where a subtitle goes.)
    const romanian = [{ ...track("Română"), lang: "ron" }];
    const listed = [{ ...track("Listed French"), lang: "fre" }, { ...track("Listed English"), lang: "eng" }, { ...track("Listed Romanian"), lang: "rum" }, track("Listed")];
    const extras: ExtrasLookup = () => ({ listed: Promise.resolve(listed), romanian: Promise.resolve(romanian), dub: Promise.resolve(undefined) });
    const res = await createFilmpireAdapter({ fetch: net.fetch, extras }).resolve(MOVIE);
    if (res.status !== "success") throw new Error(res.status);
    expect(res.media.subtitles?.map((sub) => [sub.id, sub.label])).toEqual([
      [0, "Player English"],
      [1, "Listed English"],
      [2, "Română"],
      [3, "Listed Romanian"],
      [4, "Listed French"],
      [5, "Listed"],
    ]);
  });

  it("do not hold the film up: what has not come a moment after the stream is known is left for the next look", async () => {
    const net = sites();
    const extras: ExtrasLookup = () => ({ listed: Promise.resolve([track("Listed")]), romanian: never(), dub: never() });
    const started = Date.now();
    const res = await createFilmpireAdapter({ fetch: net.fetch, extras, extrasGraceMs: 50 }).resolve(MOVIE);
    expect(Date.now() - started).toBeLessThan(2000);
    if (res.status !== "success") throw new Error(res.status);
    expect(res.media.stream.directUrl).toContain("https://cdn.example/a.m3u8");
    expect(res.media.subtitles?.map((sub) => sub.label)).toEqual(["Player English", "Listed"]);
  });

  it("that fail are as if they had found nothing", async () => {
    const net = sites();
    const extras: ExtrasLookup = () => ({ listed: Promise.reject(new Error("down")), romanian: Promise.reject(new Error("down")), dub: Promise.reject(new Error("down")) });
    const res = await createFilmpireAdapter({ fetch: net.fetch, extras }).resolve(MOVIE);
    if (res.status !== "success") throw new Error(res.status);
    expect(res.media.subtitles?.map((sub) => sub.label)).toEqual(["Player English"]);
  });

  it("put a Romanian dubbed source, when the catalogue has one, first among the alternates", async () => {
    const net = sites();
    const dub = { label: "Română (Dublat)", stream: { url: "https://dub.example/a.m3u8", type: "hls" as const } };
    const extras: ExtrasLookup = () => ({ listed: Promise.resolve([]), romanian: Promise.resolve([]), dub: Promise.resolve(dub) });
    const res = await createFilmpireAdapter({ fetch: net.fetch, extras }).resolve(MOVIE);
    if (res.status !== "success") throw new Error(res.status);
    expect(res.media.alternates?.[0]).toEqual(dub);
    expect(res.media.alternates?.[1]?.stream.directUrl).toContain("https://cdn2.example/b.m3u8");
  });

  it("that fail after a look-up that found no stream fail to somebody: nothing is left for the server to trip over", async () => {
    const net = sites();
    // (TMDB knows the title; no site of the stream has it.)
    const nothing = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      return url.hostname === "api.themoviedb.org" ? net.fetch(input) : new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;
    const unheard: unknown[] = [];
    const hear = (reason: unknown) => void unheard.push(reason);
    process.on("unhandledRejection", hear);
    try {
      let fail: (reason: Error) => void = () => {};
      const later = <T,>() => new Promise<T>((_, reject) => (fail = reject));
      let asked = 0;
      const extras: ExtrasLookup = () => {
        asked += 1;
        return { listed: later(), romanian: Promise.reject(new Error("down")), dub: never() };
      };
      const res = await createFilmpireAdapter({ fetch: nothing, extras }).resolve(MOVIE);
      expect(res.status).not.toBe("success");
      expect(asked).toBe(1);
      fail(new Error("timed out")); // (the list was still on its way when the look-up ended, and is cut off with it)
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unheard).toEqual([]);
    } finally {
      process.off("unhandledRejection", hear);
    }
  });

  it("are asked for an episode with its season and episode", async () => {
    const net = sites();
    let ask: ExtrasAsk | undefined;
    const extras: ExtrasLookup = (asked) => {
      ask = asked;
      return { listed: Promise.resolve([]), romanian: Promise.resolve([]), dub: Promise.resolve(undefined) };
    };
    const res = await createFilmpireAdapter({ fetch: net.fetch, extras }).resolve(EPISODE);
    expect(res.status).toBe("success");
    expect(ask).toEqual({ imdbId: "tt0001", tmdbId: "1396", title: "A Film", isTv: true, season: 1, episode: 1 });
  });
});

describe("the anime site", () => {
  const none: ExtrasLookup = () => ({ listed: Promise.resolve([]), romanian: Promise.resolve([]), dub: Promise.resolve(undefined) });

  it("is not asked about an episode of a show that TMDB says is not animated, even as another server for it", async () => {
    const net = sites({ animated: false });
    const res = await createFilmpireAdapter({ fetch: net.fetch, extras: none }).resolve(EPISODE);
    expect(res.status).toBe("success");
    expect(net.hosts()).not.toContain("animeheaven.me");
  });

  it("is asked about an episode of an animated show, as another server for it", async () => {
    const net = sites({ animated: true });
    const res = await createFilmpireAdapter({ fetch: net.fetch, extras: none }).resolve(EPISODE);
    expect(res.status).toBe("success");
    expect([...net.hosts()].some((host) => host.endsWith("animeheaven.me"))).toBe(true);
  });

  it("is asked when TMDB said nothing of the genres (as before)", async () => {
    const net = sites();
    const res = await createFilmpireAdapter({ fetch: net.fetch, extras: none }).resolve(EPISODE);
    expect(res.status).toBe("success");
    expect([...net.hosts()].some((host) => host.endsWith("animeheaven.me"))).toBe(true);
  });
});

describe("subtitle quality scoring and ranking", () => {
  it("scores official, WEB-DL, BluRay and Retail releases higher than dvdrip/cam/xvid", () => {
    expect(subtitleQualityScore("Movie.1080p.WEB-DL.DDP5.1.Atmos.H.264-FLUX.srt")).toBeGreaterThanOrEqual(10);
    expect(subtitleQualityScore("Movie.2024.BluRay.Retail.Official.srt")).toBeGreaterThanOrEqual(10);
    expect(subtitleQualityScore("Movie.dvdrip.xvid-orpheus.srt")).toBeLessThan(0);
    expect(subtitleQualityScore("Movie.CAM.HDCAM.x264.srt")).toBeLessThan(0);
    expect(subtitleQualityScore(undefined)).toBe(0);
  });

  it("sorts listed subtitles so higher quality release tracks appear before low-quality rips in the same language", async () => {
    const fakeFetch = (async () =>
      Response.json({
        subtitles: [
          { id: "1", lang: "eng", subtitleFileName: "Show.S01E01.DVDRip.XviD.srt", url: "https://subs.example/dvdrip.srt" },
          { id: "2", lang: "eng", subtitleFileName: "Show.S01E01.1080p.WEB-DL.Official.Retail.srt", url: "https://subs.example/official.srt" },
          { id: "3", lang: "ron", subtitleFileName: "Show.S01E01.RoSub.srt", url: "https://subs.example/ro.srt" },
        ],
      })) as typeof fetch;

    const subs = await listedSubtitles(fakeFetch, "tt0001", 1, 1);
    expect(subs.length).toBe(3);
    // English comes first, with the official/WEB-DL release ranked before DVDRip
    expect(subs[0]?.label).toContain("Show.S01E01.1080p.WEB-DL.Official.Retail");
    expect(subs[1]?.label).toContain("Show.S01E01.DVDRip.XviD");
    expect(subs[2]?.lang).toBe("ro");
  });

  it("keeps the order the screens turn a track on by: WEB, BluRay, DVD, the rest, and a file of only forced lines last, whatever else its name says", async () => {
    const names = ["Film.2024.1080p.BluRay.x264.srt", "Film.2024.1080p.WEB-DL.Forced.srt", "Film.2024.DVDRip.srt", "Film.2024.720p.WEBRip.srt", "Film.2024.HDTV.srt"];
    const fakeFetch = (async () =>
      Response.json({ subtitles: names.map((name, i) => ({ id: String(i), lang: "eng", subtitleFileName: name, url: `https://subs.example/${i}.srt` })) })) as typeof fetch;
    const subs = await listedSubtitles(fakeFetch, "tt0002");
    expect(subs.map((sub) => sub.label.replace(/^English(?: \(\d+\))? · /, ""))).toEqual([
      "Film.2024.720p.WEBRip",
      "Film.2024.1080p.BluRay.x264",
      "Film.2024.DVDRip",
      "Film.2024.HDTV",
      "Film.2024.1080p.WEB-DL.Forced",
    ]);
  });

  describe("finalSubtitles", () => {
    it("keeps a few of each language: the best source's first, then the others' best, at least three when there are", () => {
      const tracks = [
        ...Array.from({ length: 5 }, (_, i) => ({
          id: i,
          url: `https://opensubtitles.example/${i}.srt`,
          label: `English (OS ${i}) · WEB-DL`,
          lang: "en",
        })),
        {
          id: 5,
          url: "https://provider.example/sub.vtt",
          label: "English · Official Stream",
          lang: "en",
        },
      ];

      const res = finalSubtitles(tracks);

      // (The stream's own track first, then the best two of the five crowd files: one language is not cut down to two.)
      expect(res!.map((t) => t.url)).toEqual([
        "https://provider.example/sub.vtt",
        "https://opensubtitles.example/0.srt",
        "https://opensubtitles.example/1.srt",
      ]);
      expect(res!.map((t) => t.id)).toEqual([0, 1, 2]);
    });

    it("is undefined when there is nothing", () => {
      expect(finalSubtitles([])).toBeUndefined();
    });
  });

  it("rejects mismatched episodes, foreign-tagged English files, wrong UK/US editions, penalizes PAL 25fps, and labels unnamed OpenSubtitles tracks", async () => {
    const fakeFetch = (async () =>
      Response.json({
        subtitles: [
          { id: "1", lang: "eng", subtitleFileName: "The.Office.S01E02.WEB-DL.srt", url: "https://subs.example/wrong-ep.srt" },
          { id: "2", lang: "eng", subtitleFileName: "The.Office.S01E01-heb.srt", url: "https://subs.example/heb.srt" },
          { id: "3", lang: "eng", subtitleFileName: "The.Office.UK.S01E01.WEB-DL.srt", url: "https://subs.example/uk.srt" },
          { id: "4", lang: "eng", subtitleFileName: "The.Office.S01E01.WEB-DL.PAL.srt", fpsMilli: 25000, url: "https://subs.example/pal.srt" },
          { id: "5", lang: "eng", subtitleFileName: "The.Office.S01E01.WEB-DL.24fps.srt", fpsMilli: 23976, url: "https://subs.example/ntsc.srt" },
          { id: "6", lang: "eng", url: "https://subs.example/unnamed.srt" },
          { id: "7", lang: "ron", subtitleFileName: "The.Office.UK.S01E01.PAL.srt", url: "https://subs.example/uk-ro.srt" },
        ],
      })) as typeof fetch;

    const subs = await listedSubtitles(fakeFetch, "tt0386676", 1, 1, "The Office");
    expect(subs.map((s) => s.url)).toEqual([
      `/api/proxy?url=${encodeURIComponent("https://subs.example/ntsc.srt")}&format=vtt`,
      `/api/proxy?url=${encodeURIComponent("https://subs.example/pal.srt")}&format=vtt`,
      `/api/proxy?url=${encodeURIComponent("https://subs.example/unnamed.srt")}&format=vtt`,
    ]);
    expect(subs[2]?.label).toBe("English (3) · OpenSubtitles");
  });

  it("falls back from sub.vdrk.site /v2 to /v1 and preserves fast listed English subtitles when fallback hangs", async () => {
    const vdrkFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes("sub.vdrk.site/v2/movie/969681")) {
        return new Response(JSON.stringify({ error: "No subtitles found" }), { status: 404 });
      }
      if (u.includes("sub.vdrk.site/v1/movie/969681")) {
        return Response.json([{ label: "English", file: "https://cache.vdrk.site/v1/vtt/movie/969681/English.vtt" }]);
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const vdrkSubs = await vdrkSubtitles(vdrkFetch, "969681", false);
    expect(vdrkSubs).toEqual([
      {
        id: 6000,
        url: `/api/proxy?url=${encodeURIComponent("https://cache.vdrk.site/v1/vtt/movie/969681/English.vtt")}&format=vtt`,
        label: "English",
        lang: "en",
      },
    ]);

    const net = sites();
    const hangingFallback: ExtrasLookup = () => ({
      listed: Promise.resolve([
        { id: 0, url: "/api/proxy?url=https%3A%2F%2Fsubs.example%2Fen.vtt&format=vtt", label: "English", lang: "en" },
      ]),
      vdrk: new Promise(() => {}),
      fallback: new Promise(() => {}),
      romanian: Promise.resolve([]),
      dub: Promise.resolve(undefined),
    });

    const res = await createFilmpireAdapter({ fetch: net.fetch, extras: hangingFallback, extrasGraceMs: 40 }).resolve(MOVIE);
    expect(res.status).toBe("success");
    if (res.status === "success") {
      expect(res.media.subtitles?.some((s) => s.lang === "en" && s.label === "English")).toBe(true);
    }
  });
});