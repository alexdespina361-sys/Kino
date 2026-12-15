import { describe, expect, it } from "vitest";
import { PLAN_KEEP_AFTER_MS, titleLink, type ActivityItem, type Friend, type FriendLists, type FriendRatings, type FriendsState, type InboxItem, type PlanItem } from "../../shared";
import { formatDay } from "../account/time";
import { getLanguage, t } from "../i18n";
import { bellRows, FRIEND_ROWS, friendGrid, friendOrder, friendRows, watchedLately } from "./pages";
import { planLines } from "./plans";

const NOW = 50_000_000;
const sam: Friend = { id: "pro_sam", name: "Sam", avatar: "fox", since: 1_700_000_000_000, on: true, lists: true, ratings: true, activity: true, inbox: true };
const robin: Friend = { ...sam, id: "pro_robin", name: "Robin" };
const recommendation = (id: string, from = "pro_sam", extra: { note?: string } = {}): InboxItem => ({ kind: "recommend", id, from, at: NOW - 60_000, read: false, title: "Dune", url: "https://filmpire.sc/watch/1", ...extra });
const invitation = (id: string, endsAt = NOW + 3_600_000, from = "pro_sam", open?: boolean): InboxItem => ({ kind: "party", id, from, at: NOW - 60_000, read: false, code: "482731", endsAt, ...(open === undefined ? {} : { open }) });
const request = (id: string, from = "pro_sam"): InboxItem => ({ kind: "together", id, from, at: NOW - 120_000, read: false });
const plan = (id: string, when: number, extra: Partial<PlanItem> = {}, from = "pro_sam"): InboxItem => ({ kind: "plan", id, from, at: NOW - 90_000, read: false, when, ...extra });
const watched = (friend: string, key: string, extra: Partial<ActivityItem> = {}): ActivityItem => ({ friend, key, title: "Alien", url: "https://filmpire.sc/watch/2", at: NOW - 60_000, ...extra });
const state = (changes: Partial<FriendsState> = {}): FriendsState => ({ friends: [sam], inbox: [], activity: [], invites: [], requests: [], sent: [], ...changes });
const since = (friend: Friend) => t("friends.since", { day: formatDay(friend.since, getLanguage()) });

describe("the rows of the friends page", () => {
  it("are only the tiles to add a friend and to choose what is shared, before the server has answered", () => {
    const rows = friendRows(null, NOW);
    expect(rows.map((row) => row.id)).toEqual(["friend-people"]);
    expect(rows[0]?.entries.map((entry) => entry.action)).toEqual(["addFriend", "friendSettings"]);
  });

  it("are, with nothing sent and nothing watched, the friends row alone", () => {
    expect(friendRows(state(), NOW).map((row) => row.id)).toEqual(["friend-people"]);
  });

  it("are the friends first, then the parties, what was sent, and a row of what the friend watched", () => {
    const rows = friendRows(state({ inbox: [recommendation("r"), invitation("p")], activity: [watched("pro_sam", "k")] }), NOW);
    expect(rows.map((row) => row.id)).toEqual(["friend-people", "friend-parties", "friend-sent", "friend-watched:pro_sam"]);
    expect(rows.map((row) => row.layout)).toEqual(["categories", "wide", "wide", "wide"]);
  });

  it("put what waits for an answer under one heading, and neither the friends before it nor what friends watched after it", () => {
    const rows = friendRows(state({ requests: [{ from: { id: "pro_kim", name: "Kim", avatar: "cat" as const, tag: 2 }, at: NOW - 1000 }], inbox: [invitation("p")], activity: [watched("pro_sam", "k")] }), NOW);
    expect(rows.map((row) => [row.id, row.group])).toEqual([
      ["friend-people", undefined],
      ["friend-requests", t("bell.waiting")],
      ["friend-parties", t("bell.waiting")],
      ["friend-watched:pro_sam", undefined],
    ]);
  });

  it("come after the friends: the requests to be friends that wait for an answer, a tile for each, with the tag and the picture, that asks yes or no", () => {
    const kim = { id: "pro_kim", name: "Kim", avatar: "cat" as const, tag: 2 };
    const rows = friendRows(state({ requests: [{ from: kim, at: NOW - 1000 }], inbox: [invitation("p")] }), NOW);
    expect(rows.map((row) => row.id)).toEqual(["friend-people", "friend-requests", "friend-parties"]);
    const requests = rows.find((row) => row.id === "friend-requests");
    expect(requests).toMatchObject({ layout: "categories", title: t("friends.requests") });
    expect(requests?.entries).toEqual([{ id: "request:pro_kim", title: "Kim#2", url: "", request: kim, avatar: "cat", note: t("friends.requestWants") }]);
    expect(friendRows(state(), NOW).some((row) => row.id === "friend-requests")).toBe(false);
  });

  it("have a tile for each friend that opens their page (by name, when nothing else orders them), before the tiles to add one and to choose what is shared", () => {
    const rows = friendRows(state({ friends: [sam, robin] }), NOW);
    const people = rows.find((row) => row.id === "friend-people");
    expect(people?.entries.map((entry) => entry.title)).toEqual(["Robin", "Sam", t("friends.add"), t("friends.settingsTile")]);
    expect(people?.entries[1]).toMatchObject({ id: "friend:pro_sam", url: "", opens: { kind: "friend", id: "pro_sam" } });
    expect(people?.entries[2]).toMatchObject({ url: "", action: "addFriend" });
    expect(people?.entries[3]).toMatchObject({ url: "", action: "friendSettings" });
  });

  it("say under a friend's name what they are watching, else since when they are friends, else that they turned friends off", () => {
    const people = (changes: Partial<FriendsState>) => friendRows(state(changes), NOW).find((row) => row.id === "friend-people")?.entries ?? [];
    expect(people({ activity: [watched("pro_sam", "k")] })[0]?.note).toBe(t("friends.line.watching", { title: "Alien" }));
    expect(people({ activity: [watched("pro_sam", "k", { done: true })] })[0]?.note).toBe(t("friends.line.finished", { title: "Alien" }));
    expect(people({})[0]?.note).toBe(since(sam));
    expect(people({ friends: [{ ...sam, on: false }], activity: [watched("pro_sam", "k")] })[0]?.note).toBe(t("friends.paused"));
  });

  it("give a friend's tile their picture, and say they are online when they are (a friend who turned friends off is not)", () => {
    const people = (friend: Friend) => friendRows(state({ friends: [friend] }), NOW).find((row) => row.id === "friend-people")?.entries[0];
    expect(people(sam)).toMatchObject({ avatar: "fox" });
    expect(people(sam)?.online).toBeUndefined();
    expect(people({ ...sam, online: true })).toMatchObject({ avatar: "fox", online: true, note: t("friends.online") });
    expect(people({ ...sam, on: false, online: true })?.online).toBeUndefined();
    const seen = people({ ...sam, lastOnline: NOW - 5 * 60_000 });
    expect(seen).toMatchObject({ note: t("friends.lastOnline", { when: "5 minutes ago" }) });
    expect(seen?.online).toBeUndefined();
  });

  it("show an invitation to a party that is on as a tile that joins it, with the code to read and who invited", () => {
    const rows = friendRows(state({ inbox: [invitation("p1")] }), NOW);
    const parties = rows.find((row) => row.id === "friend-parties");
    expect(parties?.entries).toHaveLength(1);
    expect(parties?.entries[0]).toMatchObject({ id: "party:p1", title: t("friends.partyOf", { name: "Sam" }), url: "", party: "482731", inboxId: "p1" });
    expect(parties?.entries[0]?.note).toContain("482 731");
  });

  it("turn an invitation to a party that is over into a tile that asks the friend to watch together instead", () => {
    const rows = friendRows(state({ inbox: [invitation("old", NOW - 1), invitation("p2")] }), NOW);
    const entries = rows.find((row) => row.id === "friend-parties")?.entries ?? [];
    expect(entries.map((entry) => entry.inboxId)).toEqual(["old", "p2"]);
    expect(entries[0]).toMatchObject({ id: "party:old", title: t("friends.partyOf", { name: "Sam" }), url: "", ask: "pro_sam", inboxId: "old" });
    expect(entries[0]).not.toHaveProperty("party");
    expect(entries[0]?.note).toContain(t("friends.partyOver"));
    expect(entries[1]).toMatchObject({ party: "482731" });
  });

  it("leave out an invitation to a party that is over when the friend cannot be asked: they do not take things, or have turned friends off", () => {
    const over = [invitation("old", NOW - 1)];
    for (const friend of [{ ...sam, inbox: false }, { ...sam, on: false }]) {
      expect(friendRows(state({ friends: [friend], inbox: over }), NOW).map((row) => row.id)).toEqual(["friend-people"]);
    }
    expect(friendRows(state({ friends: [], inbox: over }), NOW).map((row) => row.id)).toEqual(["friend-people"]);
    expect(friendRows(state({ friends: [{ ...sam, activity: false }], inbox: over }), NOW).map((row) => row.id)).toEqual(["friend-people", "friend-parties"]);
  });

  it("say, in a tile that opens the settings, that being told what friends watch is off: only while it is off, with a friend to hear from, and nothing to show", () => {
    const row = (changes: Partial<FriendsState>, iGet: boolean) => friendRows(state(changes), NOW, iGet).find((each) => each.id === "friend-activity-off");
    expect(row({}, false)).toMatchObject({ layout: "categories", title: t("friends.activity") });
    expect(row({}, false)?.entries).toEqual([{ id: "activity-off", title: t("friends.turnOn"), url: "", note: t("friends.switchGive"), action: "friendSettings" }]);
    expect(friendRows(state(), NOW, false).map((each) => each.id)).toEqual(["friend-people", "friend-activity-off"]);
    expect(row({}, true)).toBeUndefined();
    expect(row({ friends: [{ ...sam, on: false }] }, false)).toBeUndefined();
    expect(row({ friends: [] }, false)).toBeUndefined();
    expect(friendRows(state({ activity: [watched("pro_sam", "k")] }), NOW, false).map((each) => each.id)).toEqual(["friend-people", "friend-watched:pro_sam"]);
  });

  it("go by what the server says of a party, when it says: open is open whatever the clock, and over is over", () => {
    const entries = (item: InboxItem) => friendRows(state({ inbox: [item] }), NOW).find((row) => row.id === "friend-parties")?.entries ?? [];
    expect(entries(invitation("a", NOW - 1, "pro_sam", true))[0]).toMatchObject({ party: "482731" });
    expect(entries(invitation("b", NOW + 3_600_000, "pro_sam", false))[0]).toMatchObject({ ask: "pro_sam" });
    expect(entries(invitation("b", NOW + 3_600_000, "pro_sam", false))[0]).not.toHaveProperty("party");
  });

  it("show a friend's request to watch together as a tile that starts a party for them, with who and when", () => {
    const parties = friendRows(state({ inbox: [request("t1")] }), NOW).find((row) => row.id === "friend-parties");
    expect(parties?.entries).toHaveLength(1);
    expect(parties?.entries[0]).toMatchObject({ id: "together:t1", title: t("friends.togetherOf", { name: "Sam" }), url: "", wants: "pro_sam", inboxId: "t1" });
  });

  it("show a plan to watch together as a tile that asks yes or no, with who proposes and when", () => {
    const when = NOW + 3_600_000;
    const rows = friendRows(state({ inbox: [plan("p1", when, { note: "popcorn" })] }), NOW);
    const plans = rows.find((row) => row.id === "friend-plans");
    expect(plans).toMatchObject({ layout: "wide", title: t("friends.plansRow") });
    expect(plans?.entries).toHaveLength(1);
    const { heading, detail } = planLines({ kind: "plan", id: "p1", from: "pro_sam", at: NOW, read: false, when, note: "popcorn" }, "Sam", NOW);
    expect(plans?.entries[0]).toMatchObject({ id: "plan:p1", title: heading, note: detail, url: "", plan: "p1", inboxId: "p1" });
    expect(plans?.entries[0]?.note).toContain("popcorn");
    expect(plans?.entries[0]).not.toHaveProperty("wants");
  });

  it("show a plan whose time has come as a tile that starts the party for them, as a request to watch together does", () => {
    const entry = friendRows(state({ inbox: [plan("p1", NOW - 60_000, { answer: "yes" })] }), NOW).find((row) => row.id === "friend-plans")?.entries[0];
    expect(entry).toMatchObject({ id: "plan:p1", title: t("friends.planDue", { name: "Sam" }), url: "", wants: "pro_sam", inboxId: "p1" });
    expect(entry).not.toHaveProperty("plan");
  });

  it("show a plan that is on, or that a friend cannot make, as a tile that tells it", () => {
    const entries = (item: InboxItem) => friendRows(state({ inbox: [item] }), NOW).find((row) => row.id === "friend-plans")?.entries ?? [];
    expect(entries(plan("on", NOW + 3_600_000, { answer: "yes" }))[0]).toMatchObject({ title: t("friends.planAgreed", { name: "Sam" }), plan: "on" });
    expect(entries(plan("no", NOW + 3_600_000, { answer: "no" }))[0]).toMatchObject({ title: t("friends.planDeclined", { name: "Sam" }), plan: "no" });
  });

  it("order the plans by what asks for something first: the time that has come, the question, the plans that are on (the soonest first), then the news of a no", () => {
    const inbox = [
      plan("no", NOW + 1000, { answer: "no" }),
      plan("later", NOW + 7_200_000, { answer: "yes" }),
      plan("ask", NOW + 3_600_000),
      plan("sooner", NOW + 1_800_000, { answer: "yes" }),
      plan("due", NOW - 1000, { answer: "yes" }),
    ];
    expect(friendRows(state({ inbox }), NOW).find((row) => row.id === "friend-plans")?.entries.map((entry) => entry.inboxId)).toEqual(["due", "ask", "sooner", "later", "no"]);
  });

  it("leave out a plan that is over", () => {
    const inbox = [plan("unanswered", NOW - 1), plan("done", NOW - PLAN_KEEP_AFTER_MS - 1, { answer: "yes" })];
    expect(friendRows(state({ inbox }), NOW).map((row) => row.id)).toEqual(["friend-people"]);
  });

  it("put the plans after the parties and before what friends sent", () => {
    const rows = friendRows(state({ inbox: [recommendation("r"), plan("p", NOW + 3_600_000), invitation("i")], activity: [watched("pro_sam", "k")] }), NOW);
    expect(rows.map((row) => row.id)).toEqual(["friend-people", "friend-parties", "friend-plans", "friend-sent", "friend-watched:pro_sam"]);
  });

  it("show a title a friend sent as a card that plays it, says who sent it, and is taken off the row by its item of the inbox", () => {
    const sent = friendRows(state({ inbox: [recommendation("r1", "pro_sam", { note: "Slow but worth it" })] }), NOW).find((row) => row.id === "friend-sent");
    expect(sent?.entries).toHaveLength(1);
    expect(sent?.entries[0]).toMatchObject({ id: "from:r1", title: "Dune", url: "https://filmpire.sc/watch/1", note: t("friends.from", { name: "Sam" }), description: "Slow but worth it", inboxId: "r1" });
  });

  it("show what each friend watched as a row of its own, named for the friend, of cards that play it with the episode and when (and not who: the row says it)", () => {
    const rows = friendRows(state({ friends: [sam, robin], activity: [watched("pro_sam", "k1"), watched("pro_robin", "k2", { title: "Heat" }), watched("pro_sam", "k3", { title: "Dune", season: 1, episode: 3, at: NOW - 7_200_000 })] }), NOW);
    expect(rows.map((row) => row.id)).toEqual(["friend-people", "friend-watched:pro_sam", "friend-watched:pro_robin"]);
    const [, samRow, robinRow] = rows;
    expect(samRow).toMatchObject({ layout: "wide", title: t("friends.watchedBy", { name: "Sam" }) });
    expect(samRow?.entries.map((entry) => entry.title)).toEqual(["Alien", "Dune"]);
    expect(samRow?.entries[0]?.url).toBe("https://filmpire.sc/watch/2");
    expect(samRow?.entries[1]?.note).toMatch(/^S1:E3 · /);
    expect(robinRow?.entries.map((entry) => entry.title)).toEqual(["Heat"]);
    for (const entry of [...(samRow?.entries ?? []), ...(robinRow?.entries ?? [])]) expect(entry.note).not.toMatch(/Sam|Robin/);
  });

  it("give a row to the first few friends who watched, the newest first, and leave the others to the line under their name and their page", () => {
    const names = ["Ann", "Bo", "Cy", "Di", "Ed"];
    const friends = names.map((name): Friend => ({ ...sam, id: `pro_${name.toLowerCase()}`, name }));
    const activity = friends.map((friend, place) => watched(friend.id, `k${place}`, { title: `Title ${friend.name}`, at: NOW - 60_000 * (place + 1) }));
    const rows = friendRows(state({ friends, activity }), NOW);
    expect(rows.map((row) => row.id)).toEqual(["friend-people", "friend-watched:pro_ann", "friend-watched:pro_bo", "friend-watched:pro_cy"]);
    expect(FRIEND_ROWS).toBe(3);
    const tiles = rows[0]!.entries;
    expect(tiles.find((entry) => entry.id === "friend:pro_ed")?.note).toBe(t("friends.line.watching", { title: "Title Ed" }));
  });

  it("make no row of a friend who is not a friend (any more)", () => {
    expect(friendRows(state({ friends: [sam], activity: [watched("pro_gone", "k")] }), NOW).map((row) => row.id)).toEqual(["friend-people"]);
  });
});

describe("the friends who watched lately (the rows of the phone as well)", () => {
  it("are each friend who watched, the one with the newest title first, with their titles, the first few only, and never someone who is not a friend (any more)", () => {
    const friends = ["Ann", "Bo", "Cy", "Di"].map((name): Friend => ({ ...sam, id: `pro_${name.toLowerCase()}`, name }));
    const activity = [watched("pro_gone", "g"), watched("pro_bo", "k1"), watched("pro_ann", "k2"), watched("pro_bo", "k3", { title: "Heat" }), watched("pro_cy", "k4"), watched("pro_di", "k5")];
    const lately = watchedLately(friends, activity);
    expect(lately.map((each) => each.friend.name)).toEqual(["Bo", "Ann", "Cy"]);
    expect(lately[0]?.items.map((item) => item.key)).toEqual(["k1", "k3"]);
    expect(watchedLately(friends, [])).toEqual([]);
  });
});

describe("the order of the friends", () => {
  const names = (friends: Friend[]) => friends.map((friend) => friend.name);
  const ann: Friend = { ...sam, id: "pro_ann", name: "Ann" };
  const bo: Friend = { ...sam, id: "pro_bo", name: "Bo" };
  const cy: Friend = { ...sam, id: "pro_cy", name: "Cy" };

  it("is by name when nobody wrote and nobody watched", () => {
    expect(names(friendOrder(state({ friends: [cy, ann, bo] })))).toEqual(["Ann", "Bo", "Cy"]);
    expect(friendOrder(null)).toEqual([]);
  });

  it("puts the ones who watched first, the newest first, then the others by name", () => {
    const activity = [watched("pro_cy", "k1", { at: NOW - 1000 }), watched("pro_bo", "k2", { at: NOW - 5000 })];
    expect(names(friendOrder(state({ friends: [ann, bo, cy], activity })))).toEqual(["Cy", "Bo", "Ann"]);
  });

  it("puts the ones who wrote before everybody, the newest message first", () => {
    const chat = [{ friend: "pro_ann", count: 1, at: NOW - 9000 }, { friend: "pro_bo", count: 3, at: NOW - 2000 }];
    const activity = [watched("pro_cy", "k", { at: NOW - 1000 })];
    expect(names(friendOrder(state({ friends: [ann, bo, cy], activity, chat })))).toEqual(["Bo", "Ann", "Cy"]);
  });

  it("puts a friend who turned friends off last, whatever they did", () => {
    const chat = [{ friend: "pro_ann", count: 1, at: NOW - 1000 }];
    expect(names(friendOrder(state({ friends: [{ ...ann, on: false }, bo, cy], chat })))).toEqual(["Bo", "Cy", "Ann"]);
  });

  it("does not move a friend because they came online or went offline", () => {
    const [offline, online] = [friendOrder(state({ friends: [ann, bo] })), friendOrder(state({ friends: [ann, { ...bo, online: true }] }))];
    expect(names(online)).toEqual(names(offline));
  });
});

describe("what waits in the chats, on a TV", () => {
  const waiting = (count: number, friend = "pro_sam") => ({ chat: [{ friend, count, at: NOW - 1000 }] });
  const tileOf = (rows: ReturnType<typeof friendRows>, friend: Friend) => rows.find((row) => row.id === "friend-people")!.entries.find((entry) => entry.id === `friend:${friend.id}`)!;

  it("is a quiet line under the name of the friend who wrote, in place of what they are doing, and not a row of its own", () => {
    const rows = friendRows(state({ ...waiting(2), activity: [watched("pro_sam", "k")] }), NOW);
    expect(rows.map((row) => row.id)).toEqual(["friend-people", "friend-watched:pro_sam"]);
    expect(tileOf(rows, sam).note).toBe(t("chat.unreadShort", { count: 2 }));
    expect(tileOf(friendRows(state({ activity: [watched("pro_sam", "k")] }), NOW), sam).note).toBe(t("friends.line.watching", { title: "Alien" }));
  });

  it("leaves the other friends as they were, and a friend who wrote and has been read is the same as one who did not", () => {
    const rows = friendRows(state({ friends: [sam, robin], ...waiting(1) }), NOW);
    expect(tileOf(rows, sam).note).toBe(t("chat.unreadShort", { count: 1 }));
    expect(tileOf(rows, robin).note).toBe(since(robin));
    expect(tileOf(friendRows(state({ friends: [sam, robin] }), NOW), sam).note).toBe(since(sam));
  });
});

describe("the bell on a TV", () => {
  it("is nothing before the server has answered", () => {
    expect(bellRows(null, NOW)).toEqual({ waiting: [], joined: [], lately: [], more: 0 });
  });

  it("lists a plan among what waits for an answer, with who proposes and when, between the request to watch together and what was sent", () => {
    const { waiting } = bellRows(state({ inbox: [recommendation("r"), plan("p", NOW + 3_600_000), request("w")] }), NOW);
    expect(waiting.map((row) => row.entry.id)).toEqual(["together:w", "plan:p", "from:r"]);
    const line = waiting[1]!;
    expect(line.heading).toBe(t("friends.planOf", { name: "Sam" }));
    expect(line.detail).toBe(line.entry.note);
    expect(line.entry).toMatchObject({ plan: "p", inboxId: "p" });
  });

  it("lists the friends who wrote after what asks for an answer, a line for each that opens the chat with them, the newest first", () => {
    const view = state({ friends: [sam, robin], inbox: [recommendation("r")], chat: [{ friend: "pro_sam", count: 2, at: NOW - 5000 }, { friend: "pro_robin", count: 1, at: NOW - 1000 }] });
    const { waiting } = bellRows(view, NOW);
    expect(waiting.map((row) => row.entry.id)).toEqual(["from:r", "chat:pro_robin", "chat:pro_sam"]);
    expect(waiting[2]).toMatchObject({ heading: t("chat.unread", { count: 2, name: "Sam" }), avatar: "fox" });
    expect(waiting[2]!.entry).toMatchObject({ chat: "pro_sam", url: "" });
    expect(waiting[1]!.heading).toBe(t("chat.unread", { count: 1, name: "Robin" }));
  });

  it("keeps the same few places for them, and counts the rest as left for the friends page", () => {
    const inbox = Array.from({ length: 7 }, (_, at) => recommendation(`t${at}`));
    const view = state({ friends: [sam, robin], inbox, chat: [{ friend: "pro_sam", count: 2, at: NOW - 5000 }, { friend: "pro_robin", count: 1, at: NOW - 1000 }] });
    const bell = bellRows(view, NOW);
    expect(bell.waiting).toHaveLength(8);
    expect(bell.waiting.at(-1)?.entry.id).toBe("chat:pro_robin");
    expect(bell.more).toBe(1);
  });

  it("says nothing of a friend who is gone", () => {
    expect(bellRows(state({ chat: [{ friend: "pro_gone", count: 4, at: NOW }] }), NOW).waiting).toEqual([]);
  });
});

describe("a friend's page", () => {
  const view = { kind: "friend", id: "pro_sam" } as const;
  const lists = (): FriendLists => ({
    listNames: [{ key: "horror", at: 1, name: "Horror" }],
    list: [
      { key: "k1", at: 1, id: "k1", title: "Alien", url: "https://x.example/alien" },
      { key: "k2", at: 2, list: "horror", id: "k2", title: "It", url: "https://x.example/it", image: "poster-it" },
      { key: "k3", at: 3, deleted: true },
    ],
  });
  const ratings = (): FriendRatings => ({
    ratings: [
      { key: "rate:a", at: 1, title: "Alien", url: "https://x.example/alien", score: 9, ratedAt: 100, kind: "movie" },
      { key: "rate:b", at: 3, title: "Heat", url: "https://x.example/heat", score: 8, ratedAt: 300 },
      { key: "rate:c|s2", at: 2, title: "Dark", url: "https://x.example/dark", score: 7, ratedAt: 200, season: 2, kind: "series" },
      { key: "rate:gone", at: 4, deleted: true },
    ],
  });

  it("is none for anything that is not a friend's page, and for a friend who is gone", () => {
    expect(friendGrid({ kind: "home" }, state(), null, null)).toBeNull();
    expect(friendGrid({ kind: "friend", id: "pro_nobody" }, state(), null, null)).toBeNull();
    expect(friendGrid(view, null, null, null)).toBeNull();
  });

  it("is headed by the friend's name and since when they are friends", () => {
    const grid = friendGrid(view, state(), { data: lists() }, null);
    expect(grid).toMatchObject({ title: "Sam", meta: since(sam), layout: "wide" });
  });

  it("says under the name what the friend is doing: watching, when it is told, else online", () => {
    const doing = state({ activity: [watched("pro_sam", "k")] });
    expect(friendGrid(view, doing, { data: lists() }, null, true, NOW)?.meta).toBe(`${t("friends.line.watching", { title: "Alien" })}  ·  ${since(sam)}`);
    expect(friendGrid(view, { ...doing, friends: [{ ...sam, online: true }] }, { data: lists() }, null, true, NOW)?.meta).toContain(t("friends.line.watching", { title: "Alien" }));
  });

  it("says, when what a friend watches is not shown, why: this profile is not told, else the friend does not tell", () => {
    const quiet = state({ friends: [{ ...sam, activity: false }] });
    expect(friendGrid(view, quiet, { data: lists() }, null, false)?.hint).toBe(t("friends.hintMine", { name: "Sam", switch: t("friends.switchGive") }));
    expect(friendGrid(view, quiet, { data: lists() }, null, true)?.hint).toBe(t("friends.hintTheirs", { name: "Sam" }));
    expect(friendGrid(view, state(), { data: lists() }, null, false)).not.toHaveProperty("hint");
    expect(friendGrid(view, state({ friends: [{ ...sam, on: false, activity: false }] }), null, null, false)).not.toHaveProperty("hint");
  });

  it("shows the titles in the lists they keep, a section to each list under its name, one under the other, and none that were taken out", () => {
    const grid = friendGrid(view, state(), { data: lists() }, null);
    expect(grid?.entries.map((entry) => entry.title)).toEqual(["Alien", "It"]);
    expect(grid?.sections).toEqual([{ title: t("list.favourites"), count: 1 }, { title: "Horror", count: 1 }]);
    expect(grid?.entries.map((entry) => entry.note)).toEqual([undefined, undefined]);
    expect(grid?.entries[1]).toMatchObject({ url: "https://x.example/it", image: "poster-it" });
  });

  it("has a title that is in two lists in both sections, as two tiles that are told apart", () => {
    const twice: FriendLists = {
      listNames: [{ key: "horror", at: 1, name: "Horror" }],
      list: [
        { key: "k1", at: 1, id: "k1", title: "Alien", url: "https://x.example/alien" },
        { key: "horror|k1", at: 2, list: "horror", id: "k1", title: "Alien", url: "https://x.example/alien" },
      ],
    };
    const grid = friendGrid(view, state(), { data: twice }, null);
    expect(grid?.sections).toEqual([{ title: t("list.favourites"), count: 1 }, { title: "Horror", count: 1 }]);
    expect(new Set(grid?.entries.map((entry) => entry.id)).size).toBe(2);
  });

  it("puts first, as a section of its own, the titles both keep in a list (whichever lists those are), each once, and leaves the friend's lists as they are", () => {
    const twice: FriendLists = {
      listNames: [{ key: "horror", at: 1, name: "Horror" }],
      list: [
        { key: "k1", at: 1, id: "k1", title: "Alien", url: "https://x.example/alien" },
        { key: "k2", at: 2, list: "horror", id: "k2", title: "It", url: "https://x.example/it" },
        { key: "horror|k1", at: 3, list: "horror", id: "k1", title: "Alien", url: "https://x.example/alien" },
      ],
    };
    const mine = { list: [{ url: "https://x.example/alien" }, { url: "https://x.example/heat" }], ratings: [] };
    const grid = friendGrid(view, state(), { data: twice }, null, true, NOW, mine);
    expect(grid?.sections).toEqual([{ title: t("friends.bothWant"), count: 1 }, { title: t("list.favourites"), count: 1 }, { title: "Horror", count: 2 }]);
    expect(grid?.entries.map((entry) => entry.title)).toEqual(["Alien", "Alien", "It", "Alien"]);
    expect(new Set(grid?.entries.map((entry) => entry.id)).size).toBe(4);
    expect(grid?.entries[0]).toMatchObject({ url: "https://x.example/alien" });
  });

  it("has no such section when nothing is kept by both", () => {
    const grid = friendGrid(view, state(), { data: lists() }, null, true, NOW, { list: [{ url: "https://x.example/heat" }], ratings: [] });
    expect(grid?.sections?.map((section) => section.title)).toEqual([t("list.favourites"), "Horror"]);
  });

  it("says this profile's score after the friend's on a title (or a season) both rated, and nothing on the others", () => {
    const mine = {
      list: [],
      ratings: [
        { url: "https://x.example/alien", score: 6 },
        { url: "https://x.example/dark", season: 2, score: 9 },
        { url: "https://x.example/dark", score: 4 },
      ],
    };
    const grid = friendGrid({ ...view, tab: "ratings" }, state(), null, { data: ratings() }, true, NOW, mine);
    const notes = new Map(grid?.entries.map((entry) => [entry.title, entry.note]));
    expect(notes.get("Alien")).toBe(`9/10 · ${t("friends.yourScore", { score: 6 })}`);
    expect(notes.get("Dark")).toBe(`${t("player.season", { n: 2 })} · 7/10 · ${t("friends.yourScore", { score: 9 })}`);
    expect(notes.get("Heat")).toBe("8/10");
  });

  it("makes no section of a list with no titles, and none at all of the ratings", () => {
    const empty: FriendLists = { ...lists(), listNames: [{ key: "horror", at: 1, name: "Horror" }, { key: "later", at: 2, name: "Later" }] };
    expect(friendGrid(view, state(), { data: empty }, null)?.sections?.map((section) => section.title)).toEqual([t("list.favourites"), "Horror"]);
    expect(friendGrid({ ...view, tab: "ratings" }, state(), null, { data: ratings() })).not.toHaveProperty("sections");
  });

  it("says that the friend is online, and puts how far they got on the titles they kept and rated", () => {
    expect(friendGrid(view, state({ friends: [{ ...sam, online: true }] }), { data: lists() }, null)?.meta).toBe(`${t("friends.online")}  ·  ${since(sam)}`);
    const seen = { ...sam, lastOnline: NOW - 5 * 60_000 };
    expect(friendGrid(view, state({ friends: [seen] }), { data: lists() }, null, true, NOW)?.meta).toBe(`${t("friends.lastOnline", { when: "5 minutes ago" })}  ·  ${since(sam)}`);
    expect(friendGrid(view, { ...state({ friends: [seen] }), activity: [watched("pro_sam", "k")] }, { data: lists() }, null, true, NOW)?.meta).toBe(
      `${t("friends.line.watching", { title: "Alien" })}  ·  ${t("friends.lastOnline", { when: "5 minutes ago" })}  ·  ${since(sam)}`,
    );
    const progress = [{ link: titleLink("https://x.example/alien"), season: 2, episode: 5, percent: 63 }];
    const kept = friendGrid(view, state(), { data: { ...lists(), progress } }, null);
    expect(kept?.entries[0]).toMatchObject({ title: "Alien", progress: 0.63, note: "S2:E5 · 63%" });
    expect(kept?.entries[1]?.progress).toBeUndefined();
    const rated = friendGrid({ ...view, tab: "ratings" }, state(), null, { data: { ...ratings(), progress } });
    expect(rated?.entries.find((entry) => entry.title === "Alien")).toMatchObject({ progress: 0.63, note: "S2:E5 · 63% · 9/10" });
  });

  it("has lists as its first tab, and says there is nothing when they have no titles", () => {
    const grid = friendGrid({ kind: "friend", id: "pro_sam", tab: "lists" }, state(), { data: { listNames: [], list: [] } }, null);
    expect(grid).toMatchObject({ entries: [], empty: t("friends.noLists", { name: "Sam" }) });
  });

  it("shows what they rated, the latest first, with the score (and the season) under each", () => {
    const grid = friendGrid({ ...view, tab: "ratings" }, state(), null, { data: ratings() });
    expect(grid?.entries.map((entry) => entry.title)).toEqual(["Heat", "Dark", "Alien"]);
    expect(grid?.entries.map((entry) => entry.note)).toEqual(["8/10", `${t("player.season", { n: 2 })} · 7/10`, "9/10"]);
    expect(grid?.entries[2]).toMatchObject({ url: "https://x.example/alien", kind: "movie" });
  });

  it("says there is nothing when they have not rated anything", () => {
    const grid = friendGrid({ ...view, tab: "ratings" }, state(), null, { data: { ratings: [] } });
    expect(grid).toMatchObject({ entries: [], empty: t("friends.noRatings", { name: "Sam" }) });
  });

  it("says why there is nothing to see when the friend does not share it", () => {
    const quiet = state({ friends: [{ ...sam, lists: false, ratings: false }] });
    expect(friendGrid(view, quiet, { data: lists() }, null)).toMatchObject({ entries: [], empty: t("friends.notSharingLists", { name: "Sam" }) });
    expect(friendGrid({ ...view, tab: "ratings" }, quiet, null, { data: ratings() })).toMatchObject({ entries: [], empty: t("friends.notSharingRatings", { name: "Sam" }) });
  });

  it("says friends are off for a friend who turned them off, whichever tab is open", () => {
    const off = state({ friends: [{ ...sam, on: false }] });
    const said = { entries: [], empty: t("friends.theirsOff", { name: "Sam" }), meta: t("friends.paused") };
    expect(friendGrid(view, off, { data: lists() }, null)).toMatchObject(said);
    expect(friendGrid({ ...view, tab: "ratings" }, off, null, { data: ratings() })).toMatchObject(said);
  });

  it("says it is loading until the server has answered, and what went wrong if it could not", () => {
    expect(friendGrid(view, state(), null, null)).toMatchObject({ entries: [], empty: t("common.loading") });
    expect(friendGrid(view, state(), { problem: "not_shared" }, null)).toMatchObject({ entries: [], empty: "not_shared" });
    expect(friendGrid({ ...view, tab: "ratings" }, state(), null, null)).toMatchObject({ entries: [], empty: t("common.loading") });
    expect(friendGrid({ ...view, tab: "ratings" }, state(), null, { problem: "offline" })).toMatchObject({ entries: [], empty: "offline" });
  });

  it("shows what the friend watched (including non-list and watch-party titles) on the Watched tab, or why it cannot", () => {
    const grid = friendGrid({ ...view, tab: "watched" }, state({ activity: [watched("pro_sam", "k", { season: 1, episode: 4, percent: 55 })] }), null, null, true, NOW);
    expect(grid?.entries).toHaveLength(1);
    expect(grid?.entries[0]).toMatchObject({ title: "Alien", url: "https://filmpire.sc/watch/2", progress: 0.55 });
    expect(grid?.entries[0]?.note).toContain("S1:E4");

    expect(friendGrid({ ...view, tab: "watched" }, state(), null, null, true, NOW)).toMatchObject({
      entries: [],
      empty: t("friends.noWatched", { name: "Sam" }),
    });

    const quiet = state({ friends: [{ ...sam, activity: false }] });
    expect(friendGrid({ ...view, tab: "watched" }, quiet, null, null, true, NOW)).toMatchObject({
      entries: [],
      empty: t("friends.hintTheirs", { name: "Sam" }),
    });
    expect(friendGrid({ ...view, tab: "watched" }, quiet, null, null, false, NOW)).toMatchObject({
      entries: [],
      empty: t("friends.hintMine", { name: "Sam", switch: t("friends.switchGive") }),
    });
  });
});
