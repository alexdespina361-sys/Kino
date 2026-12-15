import { isNameLanguage, titleLink, type TitleNotice, type UiLanguage } from "../../shared";
import type { AccountStore, StoreNotice } from "../accounts/store";
import type { NameBook } from "../library/names";
import type { PushSender } from "./fcm";

export const UPDATE_TOPIC = "app-updates";
export const QUIET_MS = 20_000;
export const ONLINE_PUSH_COOLDOWN_MS = 2 * 60 * 60_000;
export const WATCHING_PUSH_COOLDOWN_MS = 45 * 60_000;
export const WATCHING_SAME_TITLE_COOLDOWN_MS = 6 * 60 * 60_000;
export const LIVE_PUSH_MAX_PER_DAY = 12;
export const LIVE_PUSH_TTL_S = 1800;
const DAY_S = 86_400;
const MAX_QUIET = 5000;

export function formatTitlePush(notice: TitleNotice, rawTitle: string, lang: UiLanguage): { headline: string; title: string; body: string } {
  const title = rawTitle.trim() || "Kino";
  if (notice.what === "episode") {
    if (notice.count !== undefined && notice.count >= 2) {
      const ep = notice.season !== undefined && notice.episode !== undefined ? `S${notice.season} E${notice.episode}` : "";
      const countText =
        lang === "ro" ? `${notice.count} episoade noi` : lang === "it" ? `${notice.count} nuovi episodi` : `${notice.count} new episodes`;
      const upTo = lang === "ro" ? `până la ${ep}` : lang === "it" ? `fino a ${ep}` : `up to ${ep}`;
      return {
        headline: `${title} · ${countText}`,
        title,
        body: ep ? `${countText} (${upTo})` : countText,
      };
    }
    if (notice.season !== undefined && notice.episode !== undefined) {
      return {
        headline: `${title} · S${notice.season} E${notice.episode}`,
        title,
        body:
          lang === "ro"
            ? `Episod nou: Sezonul ${notice.season}, Episodul ${notice.episode}`
            : lang === "it"
              ? `Nuovo episodio: Stagione ${notice.season}, Episodio ${notice.episode}`
              : `New episode: Season ${notice.season}, Episode ${notice.episode}`,
      };
    }
    return {
      headline: title,
      title,
      body: lang === "ro" ? "Episod nou disponibil" : lang === "it" ? "Nuovo episodio disponibile" : "New episode available",
    };
  }
  if (notice.what === "season") {
    if (notice.season !== undefined) {
      return {
        headline: `${title} · S${notice.season}`,
        title,
        body:
          lang === "ro"
            ? `Sezon nou disponibil: Sezonul ${notice.season}`
            : lang === "it"
              ? `Nuova stagione disponibile: Stagione ${notice.season}`
              : `New season available: Season ${notice.season}`,
      };
    }
    return {
      headline: title,
      title,
      body: lang === "ro" ? "Sezon nou disponibil" : lang === "it" ? "Nuova stagione disponibile" : "New season available",
    };
  }
  return {
    headline: title,
    title,
    body: notice.like
      ? lang === "ro"
        ? `Film nou în seria ${notice.like}`
        : lang === "it"
          ? `Nuovo film nella serie ${notice.like}`
          : `New film in the ${notice.like} series`
      : lang === "ro"
        ? "Film nou disponibil"
        : lang === "it"
          ? "Nuovo film disponibile"
          : "New film available",
  };
}

export class PushHub {
  private readonly last = new Map<string, number>();
  private readonly liveAt = new Map<string, number>();
  private readonly liveDay = new Map<string, { day: string; count: number }>();
  readonly counts = { sent: 0, gone: 0, failed: 0 };

  constructor(
    private readonly store: AccountStore,
    private readonly sender: PushSender | undefined,
    private readonly log: { warn(message: string): void } = { warn: () => {} },
    private readonly names?: NameBook,
  ) {
    if (sender) store.onNotice((notice) => void this.notice(notice));
  }

  get on(): boolean {
    return this.sender !== undefined;
  }

  private pending = new Set<Promise<unknown>>();
  settled(): Promise<void> {
    return Promise.all([...this.pending]).then(() => {});
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise));
    return promise;
  }

  private sendToTokens(tokens: readonly string[], data: Record<string, string>, collapseKey: string, ttlSeconds: number): Promise<void> {
    if (!this.sender || tokens.length === 0) return Promise.resolve();
    return Promise.all(
      tokens.map((token) =>
        this.track(this.sender!.send({ token, data, collapseKey, ttlSeconds })).then((result) => {
          this.counts[result]++;
          if (result === "gone") this.store.dropPushToken(token);
        }),
      ),
    ).then(() => {});
  }

  private quiet(key: string): boolean {
    const now = this.store.clock();
    const at = this.last.get(key);
    if (at !== undefined && now - at < QUIET_MS) return true;
    this.last.delete(key);
    this.last.set(key, now);
    while (this.last.size > MAX_QUIET) this.last.delete(this.last.keys().next().value!);
    return false;
  }

  private liveCooldownActive(key: string, windowMs: number, now: number): boolean {
    const at = this.liveAt.get(key);
    return at !== undefined && now - at < windowMs;
  }

  private touchLive(key: string, now: number): void {
    this.liveAt.delete(key);
    this.liveAt.set(key, now);
    while (this.liveAt.size > MAX_QUIET) this.liveAt.delete(this.liveAt.keys().next().value!);
  }

  private todayUtc(now: number): string {
    return new Date(now).toISOString().slice(0, 10);
  }

  private liveBudgetExceeded(profileId: string, now: number): boolean {
    const entry = this.liveDay.get(profileId);
    const today = this.todayUtc(now);
    return entry !== undefined && entry.day === today && entry.count >= LIVE_PUSH_MAX_PER_DAY;
  }

  private spendLiveBudget(profileId: string, now: number): void {
    const today = this.todayUtc(now);
    const entry = this.liveDay.get(profileId);
    const count = entry && entry.day === today ? entry.count + 1 : 1;
    this.liveDay.delete(profileId);
    this.liveDay.set(profileId, { day: today, count });
    while (this.liveDay.size > MAX_QUIET) this.liveDay.delete(this.liveDay.keys().next().value!);
  }

  private formatLiveBody(notice: Extract<StoreNotice, { kind: "online" | "watching" }>, who: string, lang: UiLanguage): string {
    if (notice.kind === "online") {
      return lang === "ro" ? `${who} e online` : lang === "it" ? `${who} è online` : `${who} is online`;
    }
    const ep = notice.season !== undefined && notice.episode !== undefined ? ` · S${notice.season} E${notice.episode}` : "";
    const title = `${notice.title.trim() || "Kino"}${ep}`;
    return lang === "ro" ? `Se uită la ${title}` : lang === "it" ? `Sta guardando ${title}` : `Watching ${title}`;
  }

  private async notice(notice: StoreNotice): Promise<void> {
    if (!this.sender) return;
    const tokens = this.store.pushTokensOf(notice.to);
    if (tokens.length === 0) return;
    if (notice.kind === "online" || notice.kind === "watching") {
      const now = this.store.clock();
      if (this.liveBudgetExceeded(notice.to, now)) return;
      if (notice.kind === "online") {
        const onlineKey = `${notice.to}|${notice.from}|online`;
        if (this.liveCooldownActive(onlineKey, ONLINE_PUSH_COOLDOWN_MS, now)) return;
        this.spendLiveBudget(notice.to, now);
        this.touchLive(onlineKey, now);
      } else {
        const watchingKey = `${notice.to}|${notice.from}|watching`;
        const titleKey = `${notice.to}|${notice.from}|title|${titleLink(notice.url)}`;
        if (
          this.liveCooldownActive(watchingKey, WATCHING_PUSH_COOLDOWN_MS, now) ||
          this.liveCooldownActive(titleKey, WATCHING_SAME_TITLE_COOLDOWN_MS, now)
        ) {
          return;
        }
        this.spendLiveBudget(notice.to, now);
        this.touchLive(watchingKey, now);
        this.touchLive(titleKey, now);
        this.touchLive(`${notice.to}|${notice.from}|online`, now);
      }
      const who = this.store.profileCard(notice.from)?.name.trim() || "Kino";
      const lang: UiLanguage = this.store.settingsOf(notice.to).lang ?? "en";
      const body = this.formatLiveBody(notice, who, lang);
      await this.sendToTokens(
        tokens,
        {
          kind: notice.kind,
          name: who,
          title: who,
          body,
          friend: `${notice.from}:live`,
          profile: notice.to,
        },
        `live-${notice.from}`,
        LIVE_PUSH_TTL_S,
      );
      return;
    }
    const what = notice.kind === "chat" ? "chat" : notice.what;
    if (this.quiet(`${notice.to}|${notice.from}|${what}`)) return;
    const name = this.store.profileCard(notice.from)?.name ?? "";
    const data = { kind: what, name, friend: notice.from, profile: notice.to };
    await this.sendToTokens(tokens, data, `${what === "chat" ? "chat" : "inbox"}-${notice.from}`, DAY_S);
  }

  async titleNotice(profile: string, notices: readonly TitleNotice[] = []): Promise<void> {
    if (!this.sender) return;
    const tokens = this.store.pushTokensOf(profile);
    if (tokens.length === 0) return;
    if (notices.length === 0) {
      await this.sendToTokens(tokens, { kind: "title", name: "", friend: "", profile }, "title", DAY_S);
      return;
    }
    const lang: UiLanguage = this.store.settingsOf(profile).lang ?? "en";
    const localized =
      this.names && isNameLanguage(lang)
        ? await this.names.of(
            lang,
            notices.map((notice) => notice.id),
            () => false,
          )
        : {};
    for (const notice of notices) {
      const title = localized[notice.id]?.title || notice.title;
      const formatted = formatTitlePush(notice, title, lang);
      await this.sendToTokens(
        tokens,
        {
          kind: "title",
          name: formatted.headline,
          title: formatted.title,
          body: formatted.body,
          noticeId: notice.id,
          friend: `title-${notice.id}`,
          profile,
        },
        `title-${notice.id}`,
        DAY_S,
      );
    }
  }

  async appUpdate(versionCode: number): Promise<boolean> {
    if (!this.sender) return false;
    const result = await this.track(this.sender.send({ topic: UPDATE_TOPIC, data: { kind: "update", version: String(versionCode) }, collapseKey: "update", ttlSeconds: 7 * DAY_S }));
    if (result !== "sent") this.log.warn(`The news of version ${versionCode} of the app was not sent (${result}).`);
    return result === "sent";
  }
}
