import { createCipheriv } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decryptMegaPlayEncLocal,
  deobfuscateZokoBlob,
  extractMegaPlayStream,
  extractZokoStream,
  getHiAnimeAiredTime,
  getHiAnimeEpisodes,
  getHiAnimeServers,
  lookupArmMalIds,
  normalizeAnimeTitle,
  resolveHiAnimeEpisodeStream,
  resolveZokoDirectMal,
  searchHiAnime,
} from "./hianime";

function makeZokoBlob(json: object): string {
  const jsonStr = JSON.stringify(json);
  const buf = Buffer.from(jsonStr, "utf8");
  const keyBuf = Buffer.from("otaku-embed-v1", "utf8");
  const out = Buffer.alloc(buf.length);
  for (let i = 0; i < buf.length; i++) {
    out[i] = buf[i]! ^ keyBuf[i % keyBuf.length]!;
  }
  return out.toString("base64");
}

describe("hianime library", () => {
  it("deobfuscates ZokoAnime blob using otaku-embed-v1 key", () => {
    const original = { src: "https://hls.test/master.m3u8", subtitles: [{ lang: "en", label: "English", src: "https://hls.test/subs.vtt" }] };
    const blob = makeZokoBlob(original);
    const decoded = JSON.parse(deobfuscateZokoBlob(blob));
    expect(decoded).toEqual(original);
  });

  it("normalizes anime titles by stripping diacritics and punctuation", () => {
    expect(normalizeAnimeTitle("Pokémon: Ultimate Journeys")).toBe("pokemon ultimate journeys");
    expect(normalizeAnimeTitle("Sousou no Frieren (TV)")).toBe("sousou no frieren tv");
  });

  it("parses search results from HiAnime HTML", async () => {
    const fakeHtml = `
      <div class="film-detail">
        <h3 class="film-name"><a href="/pokemon-journeys-the-series-1879" title="Pokemon Journeys: The Series">Pokemon Journeys</a></h3>
      </div>
      <div class="film-detail">
        <h3 class="film-name"><a href="/pokemon-7102" title="Pokémon">Pokémon</a></h3>
      </div>
    `;

    const fakeFetch = (async () => ({
      ok: true,
      text: async () => fakeHtml,
    })) as unknown as typeof fetch;

    const results = await searchHiAnime("pokemon", fakeFetch);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      id: "1879",
      title: "Pokemon Journeys: The Series",
      href: "https://hianime.at/pokemon-journeys-the-series-1879",
    });
    expect(results[1]).toEqual({
      id: "7102",
      title: "Pokémon",
      href: "https://hianime.at/pokemon-7102",
    });
  });

  it("parses episode list from HiAnime API response", async () => {
    const fakeApiResponse = {
      status: true,
      html: `
        <div class="ss-list">
          <a class="item ep-item" data-id="30871" data-number="1" title="Episode 1"><div class="ssli-order">1</div></a>
          <a class="item ep-item" data-id="30872" data-number="2" title="Episode 2"><div class="ssli-order">2</div></a>
          <a class="item ep-item" data-id="30873" data-number="3" title="Episode 3"><div class="ssli-order">3</div></a>
        </div>
      `,
    };

    const fakeFetch = (async () => ({
      ok: true,
      json: async () => fakeApiResponse,
    })) as unknown as typeof fetch;

    const episodes = await getHiAnimeEpisodes("1879", fakeFetch);
    expect(episodes).toHaveLength(3);
    expect(episodes[0]).toEqual({ num: 1, id: "30871", title: "Episode 1" });
    expect(episodes[2]).toEqual({ num: 3, id: "30873", title: "Episode 3" });
  });

  it("parses servers and decodes base64 hashes", async () => {
    const subEmbed = "https://zokoanime.video/stream/mal/40351/3/sub";
    const dubEmbed = "https://zokoanime.video/stream/mal/40351/3/dub";
    const fakeApiResponse = {
      status: true,
      html: `
        <div class="servers-sub">
          <div class="item server-item" data-type="sub" data-server-name="ZokoAnime" data-hash="${Buffer.from(subEmbed).toString("base64")}"></div>
        </div>
        <div class="servers-dub">
          <div class="item server-item" data-type="dub" data-server-name="ZokoAnime" data-hash="${Buffer.from(dubEmbed).toString("base64")}"></div>
        </div>
      `,
    };

    const fakeFetch = (async () => ({
      ok: true,
      json: async () => fakeApiResponse,
    })) as unknown as typeof fetch;

    const servers = await getHiAnimeServers("30873", fakeFetch);
    expect(servers).toHaveLength(2);
    expect(servers[0]).toEqual({ type: "sub", serverName: "ZokoAnime", embedUrl: subEmbed });
    expect(servers[1]).toEqual({ type: "dub", serverName: "ZokoAnime", embedUrl: dubEmbed });
  });

  it("extracts stream and subtitles from Zoko embed HTML", async () => {
    const streamPayload = {
      src: "https://hls.test/p/master.m3u8",
      subtitles: [
        { lang: "en", label: "English", default: true, src: "https://hls.test/subs/en.vtt" },
      ],
      skip: {
        intro: { start: 90, end: 180 },
        outro: { start: 1300, end: 1380 },
      },
    };
    const blob = makeZokoBlob(streamPayload);
    const fakeHtml = `<html><script>window.__P="${blob}";</script></html>`;

    const fakeFetch = (async () => ({
      ok: true,
      text: async () => fakeHtml,
    })) as unknown as typeof fetch;

    const stream = await extractZokoStream("https://zokoanime.video/stream/mal/40351/3/sub", fakeFetch);
    expect(stream).not.toBeNull();
    expect(stream?.src).toBe("https://hls.test/p/master.m3u8");
    expect(stream?.subtitles).toEqual([
      { lang: "en", label: "English", src: "https://hls.test/subs/en.vtt", default: true },
    ]);
    expect(stream?.skip?.intro).toEqual({ start: 90, end: 180 });
  });

  it("resolves full episode stream with alternate dub", async () => {
    const subEmbed = "https://zokoanime.video/stream/mal/40351/3/sub";
    const dubEmbed = "https://zokoanime.video/stream/mal/40351/3/dub";

    const fakeFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/api/theme/episode/list/")) {
        return {
          ok: true,
          json: async () => ({
            html: '<a class="ep-item" data-id="30873" data-number="3" title="Episode 3"></a>',
          }),
        };
      }
      if (u.includes("/api/theme/episode/servers")) {
        return {
          ok: true,
          json: async () => ({
            html: `
              <div class="server-item" data-type="sub" data-server-name="ZokoAnime" data-hash="${Buffer.from(subEmbed).toString("base64")}"></div>
              <div class="server-item" data-type="dub" data-server-name="ZokoAnime" data-hash="${Buffer.from(dubEmbed).toString("base64")}"></div>
            `,
          }),
        };
      }
      if (u === subEmbed) {
        const blob = makeZokoBlob({ src: "https://hls.test/sub/master.m3u8", subtitles: [{ lang: "en", src: "https://hls.test/sub.vtt" }] });
        return { ok: true, text: async () => `window.__P="${blob}"` };
      }
      if (u === dubEmbed) {
        const blob = makeZokoBlob({ src: "https://hls.test/dub/master.m3u8", subtitles: [] });
        return { ok: true, text: async () => `window.__P="${blob}"` };
      }
      return { ok: false, status: 404 };
    }) as unknown as typeof fetch;

    const result = await resolveHiAnimeEpisodeStream("1879", 3, { mode: "sub", fetcher: fakeFetch });
    expect(result).not.toBeNull();
    expect(result?.stream.src).toBe("https://hls.test/sub/master.m3u8");
    expect(result?.altDubStream?.stream.src).toBe("https://hls.test/dub/master.m3u8");
  });

  it("falls through to ZokoAnime sub when wanted dub only has a non-Zoko server that fails extraction", async () => {
    const megaDub = "https://megaplay.example/embed/9901/dub";
    const zokoSub = "https://zokoanime.video/stream/mal/9901/1/sub";
    const asked: string[] = [];

    const fakeFetch = (async (url: string | URL) => {
      const u = String(url);
      asked.push(u);
      if (u.includes("/api/theme/episode/list/9901")) {
        return {
          ok: true,
          json: async () => ({
            html: '<a class="ep-item" data-id="99011" data-number="1" title="Episode 1"></a>',
          }),
        };
      }
      if (u.includes("/api/theme/episode/servers?episodeId=99011")) {
        return {
          ok: true,
          json: async () => ({
            html: `
              <div class="server-item" data-type="dub" data-server-name="MegaPlay" data-hash="${Buffer.from(megaDub).toString("base64")}"></div>
              <div class="server-item" data-type="sub" data-server-name="ZokoAnime" data-hash="${Buffer.from(zokoSub).toString("base64")}"></div>
            `,
          }),
        };
      }
      if (u === megaDub) {
        return { ok: true, text: async () => "<html><body>no zoko blob here</body></html>" };
      }
      if (u === zokoSub) {
        const blob = makeZokoBlob({ src: "https://hls.test/9901/sub.m3u8", subtitles: [{ lang: "en", src: "https://hls.test/9901/en.vtt" }] });
        return { ok: true, text: async () => `window.__P="${blob}"` };
      }
      return { ok: false, status: 404 };
    }) as unknown as typeof fetch;

    const result = await resolveHiAnimeEpisodeStream("9901", 1, { mode: "dub", fetcher: fakeFetch });
    expect(result).not.toBeNull();
    expect(result?.type).toBe("sub");
    expect(result?.stream.src).toBe("https://hls.test/9901/sub.m3u8");
    expect(asked.filter((u) => u === megaDub)).toHaveLength(0);
  });

  it("returns no results on a HiAnime zero-match page instead of scraping #main-sidebar (One Piece)", async () => {
    const emptySearchHtml = `
      <div id="main-content"><div class="block_area_content"><p>No results found</p></div></div>
      <div id="main-sidebar">
        <div class="film-detail"><h3 class="film-name"><a href="/one-piece-1" title="One Piece">One Piece</a></h3></div>
      </div>
    `;
    const fakeFetch = (async () => ({ ok: true, text: async () => emptySearchHtml })) as unknown as typeof fetch;
    const results = await searchHiAnime("walpurgisnacht-no-match-unique", fakeFetch);
    expect(results).toEqual([]);
  });

  it("parses start air timestamp from HiAnime title pages", async () => {
    const fakeFetch = (async () => ({
      ok: true,
      text: async () => `<div class="item-title"><span class="item-head">Aired:</span> <span class="name">Oct 10, 2022 to Dec 27, 2022</span></div>`,
    })) as unknown as typeof fetch;
    const ts = await getHiAnimeAiredTime("https://hianime.at/bleach-tybw-1234", fakeFetch);
    expect(ts).toBe(Date.parse("Oct 10, 2022"));
  });

  it("moves on to the next server when the first ZokoAnime server fails or throws", async () => {
    const brokenZoko = "https://zokoanime.video/stream/mal/9902/1/sub?broken";
    const workingMirror = "https://zokoanime.video/stream/mal/9902/1/sub?ok";
    const brokenAlt = "https://megaplay.example/embed/9902/dub";
    const workingAlt = "https://zokoanime.video/stream/mal/9902/1/dub";

    const fakeFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/api/theme/episode/list/9902")) {
        return {
          ok: true,
          json: async () => ({
            html: '<a class="ep-item" data-id="99021" data-number="1" title="Episode 1"></a>',
          }),
        };
      }
      if (u.includes("/api/theme/episode/servers?episodeId=99021")) {
        return {
          ok: true,
          json: async () => ({
            html: `
              <div class="server-item" data-type="sub" data-server-name="ZokoAnime" data-hash="${Buffer.from(brokenZoko).toString("base64")}"></div>
              <div class="server-item" data-type="sub" data-server-name="HD-2" data-hash="${Buffer.from(workingMirror).toString("base64")}"></div>
              <div class="server-item" data-type="dub" data-server-name="MegaPlay" data-hash="${Buffer.from(brokenAlt).toString("base64")}"></div>
              <div class="server-item" data-type="dub" data-server-name="ZokoAnime" data-hash="${Buffer.from(workingAlt).toString("base64")}"></div>
            `,
          }),
        };
      }
      if (u === brokenZoko) throw new Error("upstream reset");
      if (u === brokenAlt) return { ok: false, status: 500 };
      if (u === workingMirror) {
        const blob = makeZokoBlob({ src: "https://hls.test/9902/sub.m3u8", subtitles: [] });
        return { ok: true, text: async () => `window.__P="${blob}"` };
      }
      if (u === workingAlt) {
        const blob = makeZokoBlob({ src: "https://hls.test/9902/dub.m3u8", subtitles: [] });
        return { ok: true, text: async () => `window.__P="${blob}"` };
      }
      return { ok: false, status: 404 };
    }) as unknown as typeof fetch;

    const result = await resolveHiAnimeEpisodeStream("9902", 1, { mode: "sub", fetcher: fakeFetch });
    expect(result).not.toBeNull();
    expect(result?.stream.src).toBe("https://hls.test/9902/sub.m3u8");
    expect(result?.alternate?.type).toBe("dub");
    expect(result?.alternate?.stream.src).toBe("https://hls.test/9902/dub.m3u8");
  });

  it("lookupArmMalIds maps movies, seasonal TV, and continuous null-season shows safely", async () => {
    const fakeFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes("id=129")) {
        return {
          ok: true,
          json: async () => [
            { myanimelist: 199, media: "MOVIE", "themoviedb-season": null },
          ],
        };
      }
      if (u.includes("id=1429")) {
        return {
          ok: true,
          json: async () => [
            { myanimelist: 16498, media: "TV", "themoviedb-season": 1 },
            { myanimelist: 18397, media: "OVA", "themoviedb-season": 0 },
            { myanimelist: 40028, media: "TV", "themoviedb-season": 4 },
            { myanimelist: 51535, media: "SPECIAL", "themoviedb-season": 4 },
            { myanimelist: 48583, media: "TV", "themoviedb-season": 4 },
          ],
        };
      }
      if (u.includes("id=37854")) {
        return {
          ok: true,
          json: async () => [
            { myanimelist: 21, media: "TV", "themoviedb-season": null },
          ],
        };
      }
      return { ok: false, status: 500 };
    }) as unknown as typeof fetch;

    expect(await lookupArmMalIds("129", { isTv: false, fetcher: fakeFetch })).toEqual({ malIds: [199], seasonMatched: true });
    expect(await lookupArmMalIds("1429", { isTv: true, season: 4, fetcher: fakeFetch })).toEqual({
      malIds: [40028, 48583, 51535],
      seasonMatched: true,
    });
    expect(await lookupArmMalIds("37854", { isTv: true, season: 23, fetcher: fakeFetch })).toEqual({
      malIds: [21],
      seasonMatched: false,
    });
    expect(await lookupArmMalIds("999999", { isTv: false, fetcher: fakeFetch })).toEqual({
      malIds: [],
      seasonMatched: false,
    });
  });

  it("resolveZokoDirectMal resolves parallel sub+dub directly and promotes alternate on primary miss", async () => {
    const fakeFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u === "https://zokoanime.video/stream/mal/40028/15/sub") {
        return { ok: true, text: async () => `window.__P="${makeZokoBlob({ src: "https://hls.test/aot/sub.m3u8", subtitles: [{ lang: "en", label: "English", src: "https://hls.test/aot/en.vtt" }] })}"` };
      }
      if (u === "https://zokoanime.video/stream/mal/40028/15/dub") {
        return { ok: true, text: async () => `window.__P="${makeZokoBlob({ src: "https://hls.test/aot/dub.m3u8", subtitles: [] })}"` };
      }
      if (u === "https://zokoanime.video/stream/mal/40028/16/sub") {
        return { ok: false, status: 404 };
      }
      if (u === "https://zokoanime.video/stream/mal/40028/16/dub") {
        return { ok: true, text: async () => `window.__P="${makeZokoBlob({ src: "https://hls.test/aot/dub16.m3u8", subtitles: [] })}"` };
      }
      return { ok: false, status: 404 };
    }) as unknown as typeof fetch;

    const hit = await resolveZokoDirectMal(40028, 15, { mode: "sub", fetcher: fakeFetch });
    expect(hit?.type).toBe("sub");
    expect(hit?.stream.src).toBe("https://hls.test/aot/sub.m3u8");
    expect(hit?.alternate?.type).toBe("dub");
    expect(hit?.altDubStream?.stream.src).toBe("https://hls.test/aot/dub.m3u8");

    const fallbackDub = await resolveZokoDirectMal(40028, 16, { mode: "sub", fetcher: fakeFetch });
    expect(fallbackDub?.type).toBe("dub");
    expect(fallbackDub?.stream.src).toBe("https://hls.test/aot/dub16.m3u8");

    const blockedAll = await resolveZokoDirectMal(40028, 15, {
      mode: "sub",
      fetcher: fakeFetch,
      isBlockedHost: async (src) => src.includes("hls.test"),
    });
    expect(blockedAll).toBeNull();
  });

  it("extractMegaPlayStream resolves encrypted sources and subtitles, and falls back from blocked ZokoAnime hosts", async () => {
    const zokoSub = "https://zokoanime.video/stream/mal/40748/1/sub";
    const megaSub = "https://megaplay.buzz/stream/s-2/162345/sub?s=tcdn";
    const megaDub = "https://megaplay.buzz/stream/s-2/162345/dub?s=tcdn";

    const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/api/theme/episode/list/40748")) {
        return {
          ok: true,
          json: async () => ({ html: '<a class="ep-item" data-id="162345" data-number="1" title="Ep 1"></a>' }),
        };
      }
      if (u.includes("/api/theme/episode/servers?episodeId=162345")) {
        return {
          ok: true,
          json: async () => ({
            html: `
              <div class="server-item" data-type="sub" data-server-name="ZokoAnime" data-hash="${Buffer.from(zokoSub).toString("base64")}"></div>
              <div class="server-item" data-type="sub" data-server-name="HD-1" data-hash="${Buffer.from(megaSub).toString("base64")}"></div>
              <div class="server-item" data-type="dub" data-server-name="HD-1" data-hash="${Buffer.from(megaDub).toString("base64")}"></div>
            `,
          }),
        };
      }
      if (u === zokoSub) {
        const blob = makeZokoBlob({ src: "https://hls.dramahot.top/p/master.m3u8", subtitles: [] });
        return { ok: true, text: async () => `window.__P="${blob}"` };
      }
      if (u === megaSub) {
        return { ok: true, text: async () => '<div id="megaplay-player" data-id="171993"></div>' };
      }
      if (u === megaDub) {
        return { ok: true, text: async () => '<div id="megaplay-player" data-id="171994"></div>' };
      }
      if (u === "https://megaplay.buzz/stream/getSources?id=171993") {
        return {
          ok: true,
          json: async () => ({
            enc: "ENC_SUB_BLOB",
            tracks: [
              { file: "https://subs.test/en.vtt", label: "English", kind: "captions", default: true },
              { file: "https://thumbs.test/thumbs.vtt", kind: "thumbnails" },
            ],
            intro: { start: 90, end: 180 },
            outro: { start: 1300, end: 1390 },
          }),
        };
      }
      if (u === "https://megaplay.buzz/stream/getSources?id=171994") {
        return {
          ok: true,
          json: async () => ({
            sources: [{ file: "https://fetch1.nexabloom.top/dub/master.m3u8", type: "hls" }],
            tracks: [],
          }),
        };
      }
      if (u === "https://enc-dec.app/api/dec-megaplay" && init?.method === "POST") {
        return {
          ok: true,
          json: async () => ({ status: 200, result: { file: "https://fetch1.nexabloom.top/sub/master.m3u8" } }),
        };
      }
      return { ok: false, status: 404 };
    }) as unknown as typeof fetch;

    const extracted = await extractMegaPlayStream(megaSub, fakeFetch);
    expect(extracted).toEqual({
      src: "https://fetch1.nexabloom.top/sub/master.m3u8",
      subtitles: [{ lang: "English", label: "English", src: "https://subs.test/en.vtt", default: true }],
      skip: { intro: { start: 90, end: 180 }, outro: { start: 1300, end: 1390 } },
    });

    const seenBlockedReferers: string[] = [];
    const resolved = await resolveHiAnimeEpisodeStream("40748", 1, {
      mode: "sub",
      fetcher: fakeFetch,
      isBlockedHost: async (src, referer) => {
        if (src.includes("nexabloom.top")) seenBlockedReferers.push(referer);
        return src.includes("dramahot.top");
      },
    });
    expect(resolved?.type).toBe("sub");
    expect(resolved?.embedUrl).toBe("https://megaplay.buzz/");
    expect(seenBlockedReferers).toEqual(["https://megaplay.buzz/", "https://megaplay.buzz/"]);
    expect(resolved?.stream.src).toBe("https://fetch1.nexabloom.top/sub/master.m3u8");
    expect(resolved?.altDubStream?.stream.src).toBe("https://fetch1.nexabloom.top/dub/master.m3u8");
  });

  it("falls back to ZokoAnime edge mirrors when primary host is blocked and promotes dub when sub fails", async () => {
    const zokoSub = "https://zokoanime.video/stream/mal/40748/1/sub";
    const zokoDub = "https://zokoanime.video/stream/mal/40748/1/dub";

    const fakeFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/api/theme/episode/list/237")) {
        return {
          ok: true,
          json: async () => ({ html: '<a class="ep-item" data-id="4365" data-number="1" title="Ep 1"></a>' }),
        };
      }
      if (u.includes("/api/theme/episode/servers?episodeId=4365")) {
        return {
          ok: true,
          json: async () => ({
            html: `
              <div class="server-item" data-type="sub" data-server-name="ZokoAnime" data-hash="${Buffer.from(zokoSub).toString("base64")}"></div>
              <div class="server-item" data-type="dub" data-server-name="ZokoAnime" data-hash="${Buffer.from(zokoDub).toString("base64")}"></div>
            `,
          }),
        };
      }
      if (u === zokoSub) {
        const blob = makeZokoBlob({
          src: "https://hls.dramahot.top/p/master.m3u8?v=1",
          edges: { hosts: [{ key: "1", base: "https://hls1.drama1.cfd" }] },
          subtitles: [],
        });
        return { ok: true, text: async () => `window.__P="${blob}"` };
      }
      if (u === zokoDub) {
        const blob = makeZokoBlob({
          src: "https://hls.dramahot.top/p/dub.m3u8?v=2",
          edges: { hosts: [{ key: "1", base: "https://hls1.drama1.cfd" }] },
          subtitles: [],
        });
        return { ok: true, text: async () => `window.__P="${blob}"` };
      }
      return { ok: false, status: 404 };
    }) as unknown as typeof fetch;

    const blockPrimaryOnly = async (src: string) => src.includes("hls.dramahot.top");
    const directMirror = await resolveZokoDirectMal(40748, 1, { mode: "sub", fetcher: fakeFetch, isBlockedHost: blockPrimaryOnly });
    expect(directMirror?.stream.src).toBe("https://hls1.drama1.cfd/p/master.m3u8?v=1");

    const epMirror = await resolveHiAnimeEpisodeStream("237", 1, { mode: "sub", fetcher: fakeFetch, isBlockedHost: blockPrimaryOnly });
    expect(epMirror?.stream.src).toBe("https://hls1.drama1.cfd/p/master.m3u8?v=1");

    const blockSubPromoteDub = await resolveHiAnimeEpisodeStream("237", 1, {
      mode: "sub",
      fetcher: fakeFetch,
      isBlockedHost: async (src) => src.includes("dramahot.top") || src.includes("master.m3u8"),
    });
    expect(blockSubPromoteDub?.type).toBe("dub");
    expect(blockSubPromoteDub?.stream.src).toBe("https://hls1.drama1.cfd/p/dub.m3u8?v=2");
  });

  it("decrypts MegaPlay enc payloads locally with HMAC token signing and falls back to enc-dec.app only on local failure", async () => {
    const keyBuf = Buffer.alloc(32);
    Buffer.from("i?LMTAx0Q6,:}50U", "utf8").copy(keyBuf);
    const ivBuf = Buffer.alloc(16);
    Buffer.from("W0;27ToaUpl_P%'c", "utf8").copy(ivBuf);
    const encryptEnc = (plain: string) => {
      const cipher = createCipheriv("aes-256-cbc", keyBuf, ivBuf);
      return Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]).toString("base64url");
    };

    const rawM3u8 = "https://fetch1.nexabloom.top/anime/0123456789abcdef0123456789abcdef/fedcba9876543210fedcba9876543210/master.m3u8";
    const encValid = encryptEnc(JSON.stringify({ file: rawM3u8 }));
    const localOut = decryptMegaPlayEncLocal(encValid, 1_700_000_000);
    expect(localOut?.startsWith(`${rawM3u8}?token=`)).toBe(true);
    expect(decryptMegaPlayEncLocal("not-valid-enc")).toBeNull();

    let encDecCalls = 0;
    const fakeFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u === "https://megaplay.buzz/stream/s-2/10789/sub?s=tcdn") {
        return { ok: true, text: async () => '<div data-id="555"></div>' };
      }
      if (u === "https://megaplay.buzz/stream/getSources?id=555") {
        return { ok: true, json: async () => ({ enc: encValid, tracks: [] }) };
      }
      if (u === "https://megaplay.buzz/stream/s-2/99999/sub?s=tcdn") {
        return { ok: true, text: async () => '<div data-id="666"></div>' };
      }
      if (u === "https://megaplay.buzz/stream/getSources?id=666") {
        return { ok: true, json: async () => ({ enc: "ROTATED_KEY_BLOB", tracks: [] }) };
      }
      if (u === "https://enc-dec.app/api/dec-megaplay") {
        encDecCalls += 1;
        return { ok: true, json: async () => ({ status: 200, result: { file: "https://fetch1.nexabloom.top/fallback/master.m3u8" } }) };
      }
      return { ok: false, status: 404 };
    }) as unknown as typeof fetch;

    const localRes = await extractMegaPlayStream("https://megaplay.buzz/stream/s-2/10789/sub?s=tcdn", fakeFetch);
    expect(localRes?.src.startsWith(`${rawM3u8}?token=`)).toBe(true);
    expect(encDecCalls).toBe(0);

    const fallbackRes = await extractMegaPlayStream("https://megaplay.buzz/stream/s-2/99999/sub?s=tcdn", fakeFetch);
    expect(fallbackRes?.src).toBe("https://fetch1.nexabloom.top/fallback/master.m3u8");
    expect(encDecCalls).toBe(1);
  });
});
