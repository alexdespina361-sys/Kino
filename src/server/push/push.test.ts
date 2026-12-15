import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app";
import { MemoryPersistence } from "../accounts/persistence";
import { AccountStore, SESSION_TTL_MS } from "../accounts/store";
import { createNameBook } from "../library/names";
import { AppReleases, readRelease } from "./appRelease";
import { FcmSender, fcmFromEnv, serviceJwt, type FcmConfig, type PushMessage, type PushResult, type PushSender } from "./fcm";
import {
  LIVE_PUSH_MAX_PER_DAY,
  LIVE_PUSH_TTL_S,
  ONLINE_PUSH_COOLDOWN_MS,
  PushHub,
  QUIET_MS,
  UPDATE_TOPIC,
  WATCHING_PUSH_COOLDOWN_MS,
  WATCHING_SAME_TITLE_COOLDOWN_MS,
} from "./push";

const cheap = { N: 1024, r: 8, p: 1 } as const;
const clock = { now: 1_800_000_000_000 };
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

class FakeFirebase {
  server!: Server;
  origin = "";
  tokens: URLSearchParams[] = [];
  sent: Array<{ auth: string; body: any }> = [];
  answers: Array<number | { status: number; body: unknown }> = [];
  tokenStatus = 200;

  async start() {
    this.server = createServer(async (request: IncomingMessage, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const text = Buffer.concat(chunks).toString("utf8");
      if (request.url === "/token") {
        this.tokens.push(new URLSearchParams(text));
        response.writeHead(this.tokenStatus, { "content-type": "application/json" });
        return response.end(JSON.stringify({ access_token: `access-${this.tokens.length}`, expires_in: 3600, token_type: "Bearer" }));
      }
      this.sent.push({ auth: String(request.headers.authorization), body: JSON.parse(text) });
      const answer = this.answers.shift() ?? 200;
      const status = typeof answer === "number" ? answer : answer.status;
      const fcm = (errorCode: string) => ({ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode });
      const body =
        typeof answer !== "number"
          ? answer.body
          : status === 200
            ? { name: "projects/kino-test/messages/1" }
            : { error: { code: status, message: "Requested entity was not found.", status: status === 404 ? "NOT_FOUND" : "INTERNAL", details: [fcm(status === 404 ? "UNREGISTERED" : "INTERNAL")] } };
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  reset() {
    this.tokens = [];
    this.sent = [];
    this.answers = [];
    this.tokenStatus = 200;
  }
}

const firebase = new FakeFirebase();
beforeAll(() => firebase.start());
afterAll(() => new Promise<void>((resolve) => firebase.server.close(() => resolve())));
beforeEach(() => {
  firebase.reset();
  clock.now = 1_800_000_000_000;
});

const config = (): FcmConfig => ({ projectId: "kino-test", clientEmail: "push@kino-test.iam.gserviceaccount.example", privateKey, tokenUrl: `${firebase.origin}/token`, sendUrl: `${firebase.origin}/send`, timeoutMs: 2000 });

describe("the Firebase sender", () => {
  it("proves itself with a JWT signed by the service account's key, for Firebase messaging only and an hour at most", () => {
    const jwt = serviceJwt(config(), clock.now);
    const [head, body, signature] = jwt.split(".") as [string, string, string];
    expect(JSON.parse(Buffer.from(head, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(body, "base64url").toString())).toEqual({
      iss: "push@kino-test.iam.gserviceaccount.example",
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: `${firebase.origin}/token`,
      iat: clock.now / 1000,
      exp: clock.now / 1000 + 3600,
    });
    expect(createVerify("RSA-SHA256").update(`${head}.${body}`).verify(createPublicKey(publicKey), Buffer.from(signature, "base64url"))).toBe(true);
  });

  it("trades it for an access token once, keeps it while it lasts, and sends a data message with the high priority Android wakes the app for", async () => {
    const sender = new FcmSender(config(), () => clock.now);
    expect(await sender.send({ token: "device-1", data: { kind: "chat", name: "Sam" }, collapseKey: "chat-pro_sam", ttlSeconds: 60 })).toBe("sent");
    expect(await sender.send({ topic: UPDATE_TOPIC, data: { kind: "update", version: "2" } })).toBe("sent");
    expect(firebase.tokens).toHaveLength(1);
    expect(firebase.tokens[0]!.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(firebase.sent.map((each) => each.auth)).toEqual(["Bearer access-1", "Bearer access-1"]);
    expect(firebase.sent[0]!.body).toEqual({ message: { token: "device-1", data: { kind: "chat", name: "Sam" }, android: { priority: "high", ttl: "60s", collapse_key: "chat-pro_sam" } } });
    expect(firebase.sent[1]!.body.message.topic).toBe(UPDATE_TOPIC);
    clock.now += 56 * 60_000;
    await sender.send({ token: "device-1", data: {} });
    expect(firebase.tokens).toHaveLength(2);
  });

  it("says a token Firebase does not know is gone, and anything else failed (keeping the token); a refused access token is asked for again", async () => {
    const sender = new FcmSender(config(), () => clock.now);
    firebase.answers = [404, 500, 401];
    expect(await sender.send({ token: "device-old", data: {} })).toBe("gone");
    expect(await sender.send({ token: "device-1", data: {} })).toBe("failed");
    expect(await sender.send({ token: "device-1", data: {} })).toBe("failed");
    expect(await sender.send({ token: "device-1", data: {} })).toBe("sent");
    expect(firebase.tokens).toHaveLength(2);
    firebase.tokenStatus = 400;
    expect(await new FcmSender(config(), () => clock.now).send({ token: "device-1", data: {} })).toBe("failed");
  });

  it("lets a token go only when Firebase says it is no phone's: a 404 of a wrong project's address keeps every token (the judge, 17 Nov), a token that is not one is let go", async () => {
    const sender = new FcmSender(config(), () => clock.now);
    firebase.answers = [
      { status: 404, body: { error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } } },
      { status: 404, body: "<html>Not Found</html>" },
      { status: 403, body: { error: { code: 403, message: "SenderId mismatch", status: "PERMISSION_DENIED", details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "SENDER_ID_MISMATCH" }] } } },
      { status: 400, body: { error: { code: 400, message: "The registration token is not a valid FCM registration token", status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "INVALID_ARGUMENT" }] } } },
      { status: 400, body: { error: { code: 400, message: "Invalid JSON payload received.", status: "INVALID_ARGUMENT" } } },
    ];
    expect(await sender.send({ token: "device-1", data: {} })).toBe("failed");
    expect(await sender.send({ token: "device-1", data: {} })).toBe("failed");
    expect(await sender.send({ token: "device-1", data: {} })).toBe("failed");
    expect(await sender.send({ token: "device-2", data: {} })).toBe("gone");
    expect(await sender.send({ token: "device-1", data: {} })).toBe("failed");
    firebase.answers = [404];
    expect(await sender.send({ topic: UPDATE_TOPIC, data: {} })).toBe("failed");
  });

  it("is on only with a readable key of a service account, and a fake Firebase only on this machine for tests", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kino-fcm-"));
    try {
      const file = path.join(dir, "key.json");
      writeFileSync(file, JSON.stringify({ type: "service_account", project_id: "kino-513800", client_email: "a@b.example", private_key: privateKey }));
      const warned: string[] = [];
      const on = fcmFromEnv({ FCM_SERVICE_ACCOUNT_FILE: file, FCM_SEND_URL: "http://127.0.0.1:9/send" }, (message) => warned.push(message));
      expect(on?.sendUrl).toBe("https://fcm.googleapis.com/v1/projects/kino-513800/messages:send");
      expect(on?.tokenUrl).toBe("https://oauth2.googleapis.com/token");
      expect(warned.join(" ")).not.toContain("PRIVATE KEY");
      expect(fcmFromEnv({ FCM_SERVICE_ACCOUNT_FILE: file, FCM_SEND_URL: "http://127.0.0.1:9/send", ALLOW_PRIVATE_NETWORK: "1" })?.sendUrl).toBe("http://127.0.0.1:9/send");
      expect(fcmFromEnv({ FCM_SERVICE_ACCOUNT_FILE: file, FCM_SEND_URL: "https://evil.example/send", ALLOW_PRIVATE_NETWORK: "1" })?.sendUrl).toContain("fcm.googleapis.com");
      expect(fcmFromEnv({})).toBeUndefined();
      expect(fcmFromEnv({ FCM_SERVICE_ACCOUNT_FILE: path.join(dir, "none.json") })).toBeUndefined();
      writeFileSync(file, JSON.stringify({ project_id: "kino-513800" }));
      expect(fcmFromEnv({ FCM_SERVICE_ACCOUNT_FILE: file })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

class KeptSender implements PushSender {
  sent: PushMessage[] = [];
  answer: PushResult = "sent";
  async send(message: PushMessage): Promise<PushResult> {
    this.sent.push(message);
    return this.answer;
  }
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function friends(sender: PushSender | null = new KeptSender()) {
  const store = await AccountStore.open({ persistence: new MemoryPersistence(), flushMs: 0, now: () => clock.now });
  const hub = new PushHub(store, sender ?? undefined);
  const anaAccount = store.createAccount("ana", "x");
  const samAccount = store.createAccount("sam", "x");
  if (!anaAccount.ok || !samAccount.ok) throw new Error("accounts");
  const ana = store.profilesOf(anaAccount.value.id)[0]!.id;
  const sam = store.profilesOf(samAccount.value.id)[0]!.id;
  const code = store.friends.createInvite(sam);
  expect(store.friends.redeem(ana, code.code).ok).toBe(true);
  const phone = store.createSession(anaAccount.value.id, "remote", "Ana's phone");
  expect(store.setPush(phone.session.id, "ana-phone-token-0000000000", ana)).toBe(true);
  return { store, hub, ana, sam, phone, anaAccount: anaAccount.value.id };
}

describe("what the app is told of", () => {
  it("a friend's message, once in a while for the same friend, with their name and nothing of what they wrote", async () => {
    const sender = new KeptSender();
    const { store, hub, ana, sam } = await friends(sender);
    expect(store.chats.send(sam, ana, "the secret plan").ok).toBe(true);
    await hub.settled();
    expect(sender.sent).toEqual([{ token: "ana-phone-token-0000000000", data: { kind: "chat", name: store.profileCard(sam)!.name, friend: sam, profile: ana }, collapseKey: `chat-${sam}`, ttlSeconds: 86_400 }]);
    expect(JSON.stringify(sender.sent)).not.toContain("secret plan");
    clock.now += 1000;
    store.chats.send(sam, ana, "and another");
    await hub.settled();
    expect(sender.sent).toHaveLength(1);
    clock.now += QUIET_MS;
    store.chats.send(sam, ana, "still there?");
    await hub.settled();
    expect(sender.sent).toHaveLength(2);
    clock.now += QUIET_MS;
    store.chats.send(ana, sam, "yes");
    await hub.settled();
    expect(sender.sent).toHaveLength(2);
  });

  it("nothing of a friend Ana muted, and nothing once the phone signed out or is on another profile", async () => {
    const sender = new KeptSender();
    const { store, hub, ana, sam, phone, anaAccount } = await friends(sender);
    expect(store.chats.mute(ana, sam, true).ok).toBe(true);
    store.chats.send(sam, ana, "hello?");
    await hub.settled();
    expect(sender.sent).toHaveLength(0);
    store.chats.mute(ana, sam, false);
    const other = store.addProfile(anaAccount, "Kid", "fox");
    if (!other.ok) throw new Error("profile");
    store.setPush(phone.session.id, "ana-phone-token-0000000000", other.value.id);
    clock.now += QUIET_MS;
    store.chats.send(sam, ana, "hello?");
    await hub.settled();
    expect(sender.sent).toHaveLength(0);
    store.setPush(phone.session.id, "ana-phone-token-0000000000", ana);
    store.endSessionByToken(phone.token);
    clock.now += QUIET_MS;
    store.chats.send(sam, ana, "hello?");
    await hub.settled();
    expect(sender.sent).toHaveLength(0);
    expect(store.pushTokensOf(ana)).toEqual([]);
  });

  it("an inbox item, the same one again only once it was read; a token Firebase no longer knows is let go", async () => {
    const sender = new KeptSender();
    const { store, hub, ana, sam } = await friends(sender);
    store.friends.deliver(ana, sam, { kind: "together" });
    await hub.settled();
    expect(sender.sent.map((message) => message.data.kind)).toEqual(["together"]);
    clock.now += QUIET_MS;
    store.friends.deliver(ana, sam, { kind: "together" });
    await hub.settled();
    expect(sender.sent).toHaveLength(1);
    sender.answer = "gone";
    store.friends.deliver(ana, sam, { kind: "recommend", title: "Dune", url: "https://filmpire.sc/watch/438631" });
    await hub.settled();
    expect(sender.sent.at(-1)!.data).toEqual({ kind: "recommend", name: store.profileCard(sam)!.name, friend: sam, profile: ana });
    expect(JSON.stringify(sender.sent.at(-1))).not.toContain("Dune");
    expect(store.pushTokensOf(ana)).toEqual([]);
    expect(hub.counts.gone).toBe(1);
  });

  it("forgets a deleted profile's phones, and counts only the phones that would be told (the judge, 17 Nov)", async () => {
    const { store, ana, anaAccount } = await friends();
    const kid = store.addProfile(anaAccount, "Kid", "fox");
    if (!kid.ok) throw new Error("profile");
    const tablet = store.createSession(anaAccount, "remote", "Ana's tablet");
    expect(store.setPush(tablet.session.id, "ana-tablet-token-000000000", kid.value.id)).toBe(true);
    expect(store.countPushDevices()).toBe(2);
    expect(store.deleteProfile(anaAccount, kid.value.id).ok).toBe(true);
    expect(store.pushTokensOf(kid.value.id)).toEqual([]);
    expect(store.countPushDevices()).toBe(1);
    await store.flush();
    const kept = JSON.stringify([...(store as unknown as { options: { persistence: MemoryPersistence } }).options.persistence.docs.values()]);
    expect(kept, "nothing kept of where the tablet was reached, nor of the profile").not.toContain("ana-tablet-token");
    expect(kept).not.toContain(kid.value.id);
    expect(store.pushTokensOf(ana)).toHaveLength(1);
    clock.now += SESSION_TTL_MS + 1;
    expect(store.countPushDevices()).toBe(0);
  });

  it("lets a sign-in that ran out a week ago or more go when the server starts, with where its phone was reached; one that ran out since is only not used", async () => {
    const persistence = new MemoryPersistence();
    const first = await AccountStore.open({ persistence, flushMs: 0, now: () => clock.now });
    const account = first.createAccount("ana", "x");
    if (!account.ok) throw new Error("account");
    const profile = first.profilesOf(account.value.id)[0]!.id;
    const old = first.createSession(account.value.id, "remote", "an old phone");
    first.setPush(old.session.id, "old-phone-token-0000000000", profile);
    clock.now += 5 * 86_400_000;
    const recent = first.createSession(account.value.id, "remote", "a newer phone");
    first.setPush(recent.session.id, "new-phone-token-0000000000", profile);
    await first.close();
    clock.now += SESSION_TTL_MS + 3 * 86_400_000;
    const again = await AccountStore.open({ persistence, flushMs: 0, now: () => clock.now });
    await again.flush();
    expect(persistence.docs.has(`session:${old.session.id}`)).toBe(false);
    expect(persistence.docs.has(`session:${recent.session.id}`)).toBe(true);
    expect(again.pushTokensOf(profile)).toEqual([]);
    expect(again.countPushDevices()).toBe(0);
  });

  it("is nothing at all without a sender", async () => {
    const { store, hub, ana, sam } = await friends(null);
    expect(hub.on).toBe(false);
    expect(store.chats.send(sam, ana, "hi").ok).toBe(true);
    expect(await hub.appUpdate(3)).toBe(false);
  });
});

async function site(options: { push?: PushSender; androidAppDir?: string } = {}) {
  const store = await AccountStore.open({ persistence: new MemoryPersistence(), flushMs: 0, now: () => clock.now });
  const app = await buildApp({ accounts: store, passwordCost: cheap, ...options });
  apps.push(app);
  return { app, store };
}

describe("the routes of the app", () => {
  it("PUT /api/push keeps the device with its sign-in for one of the account's profiles, DELETE forgets it, and signing out does too", async () => {
    const { app, store } = await site({ push: new KeptSender() });
    const signedUp = await app.inject({ method: "POST", url: "/api/auth/register", payload: { email: "ana", password: "correct horse", device: "remote" } });
    const cookie = String(signedUp.headers["set-cookie"]).split(";")[0]!;
    const profile = signedUp.json().profiles[0].id;
    const put = (payload: object) => app.inject({ method: "PUT", url: "/api/push", headers: { cookie }, payload });
    expect((await put({ token: "ana-phone-token-0000000000", profileId: profile })).statusCode).toBe(204);
    expect(store.pushTokensOf(profile)).toEqual(["ana-phone-token-0000000000"]);
    expect((await put({ token: "ana-phone-token-0000000000", profileId: "pro_nobody" })).statusCode).toBe(404);
    expect((await put({ token: "bad token!", profileId: profile })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url: "/api/push", payload: { token: "ana-phone-token-0000000000", profileId: profile } })).statusCode).toBe(401);
    expect((await app.inject({ method: "DELETE", url: "/api/push", headers: { cookie } })).statusCode).toBe(204);
    expect(store.pushTokensOf(profile)).toEqual([]);
    await put({ token: "ana-phone-token-0000000000", profileId: profile });
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie } });
    expect(store.pushTokensOf(profile)).toEqual([]);
    expect((await app.inject({ method: "GET", url: "/api/features" })).json().push).toBe(true);
  });

  it("lets an account say where its phones are reached only so many times in ten minutes (each saying walks every sign-in of the site)", async () => {
    const { app } = await site({ push: new KeptSender() });
    const signedUp = await app.inject({ method: "POST", url: "/api/auth/register", payload: { email: "bo", password: "correct horse", device: "remote" } });
    const cookie = String(signedUp.headers["set-cookie"]).split(";")[0]!;
    const profile = signedUp.json().profiles[0].id;
    const codes: number[] = [];
    for (let n = 0; n < 32; n++) {
      const asked = n % 2 === 0 ? { method: "PUT" as const, payload: { token: "bo-phone-token-00000000000", profileId: profile } } : { method: "DELETE" as const };
      codes.push((await app.inject({ ...asked, url: "/api/push", headers: { cookie } })).statusCode);
    }
    expect(codes.filter((code) => code === 204)).toHaveLength(30);
    expect(codes.slice(30)).toEqual([429, 429]);
  });

  it("offers the newest build from the folder, tells the apps of it once (also after a restart), and serves the APK", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kino-app-"));
    try {
      const apk = Buffer.from("PK\u0003\u0004 not really an apk");
      writeFileSync(path.join(dir, "kino-3.apk"), apk);
      const release = { versionCode: 3, versionName: "0.1.2", file: "kino-3.apk", sha256: "a".repeat(64), size: apk.length, notes: "Chat notifications" };
      writeFileSync(path.join(dir, "android.json"), JSON.stringify(release));
      const sender = new KeptSender();
      const { app } = await site({ push: sender, androidAppDir: dir });
      expect((await app.inject({ method: "GET", url: "/api/app/android" })).json()).toEqual({ versionCode: 3, versionName: "0.1.2", size: apk.length, sha256: "a".repeat(64), url: "/app/android/kino-3.apk", notes: "Chat notifications" });
      const file = await app.inject({ method: "GET", url: "/app/android/kino-3.apk" });
      expect(file.statusCode).toBe(200);
      expect(file.headers["content-type"]).toBe("application/vnd.android.package-archive");
      expect(file.rawPayload.equals(apk)).toBe(true);
      expect((await app.inject({ method: "GET", url: "/app/android/kino-2.apk" })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: "/app/android/..%2Fandroid.json" })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: "/app/kino.apk" })).headers.location).toBe("/app/android/kino-3.apk");
      expect(sender.sent, "nothing told before the site listens (an app that hears it asks at once)").toEqual([]);
      await app.listen({ port: 0, host: "127.0.0.1" });
      await vi.waitFor(() => expect(sender.sent).toEqual([{ topic: UPDATE_TOPIC, data: { kind: "update", version: "3" }, collapseKey: "update", ttlSeconds: 7 * 86_400 }]));
      const again = new KeptSender();
      const restarted = new AppReleases(dir, new PushHub(await AccountStore.open({ persistence: new MemoryPersistence(), flushMs: 0 }), again));
      await restarted.start();
      await restarted.listening();
      restarted.stop();
      expect(again.sent).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("offers nothing when the folder has no release, or an APK that is not the one the release says", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kino-app-"));
    try {
      writeFileSync(path.join(dir, "kino-3.apk"), "short");
      writeFileSync(path.join(dir, "android.json"), JSON.stringify({ versionCode: 3, versionName: "0.1.2", file: "kino-3.apk", sha256: "a".repeat(64), size: 9999 }));
      const { app } = await site({ androidAppDir: dir });
      expect((await app.inject({ method: "GET", url: "/api/app/android" })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: "/app/android/kino-3.apk" })).statusCode).toBe(404);
      expect(readRelease({ versionCode: 3, versionName: "x", file: "../kino-3.apk", sha256: "a".repeat(64), size: 1 })).toBeUndefined();
      expect(readRelease({ versionCode: 0, versionName: "x", file: "kino-3.apk", sha256: "a".repeat(64), size: 1 })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("specific title notifications", () => {
  it("formats single episodes, batches, new seasons, and films with cache-only localization and legacy fallback", async () => {
    const sender = new KeptSender();
    const store = await AccountStore.open({ persistence: new MemoryPersistence(), flushMs: 0, now: () => clock.now });
    const fetches: string[] = [];
    const names = createNameBook({
      apiKey: "test",
      now: () => clock.now,
      fetch: (async (url: string) => {
        fetches.push(String(url));
        return new Response(JSON.stringify({ name: "Separare", original_name: "Severance" }), { status: 200 });
      }) as typeof fetch,
    });
    await names.of("ro", ["tv-95"]);
    expect(fetches).toHaveLength(1);

    const hub = new PushHub(store, sender, undefined, names);
    const account = store.createAccount("ana", "x");
    if (!account.ok) throw new Error("account");
    const ana = store.profilesOf(account.value.id)[0]!.id;
    const phone = store.createSession(account.value.id, "remote", "Ana's phone");
    expect(store.setPush(phone.session.id, "ana-phone-token-0000000000", ana)).toBe(true);

    await hub.titleNotice(ana, [
      { id: "tv-7", at: clock.now, what: "episode", title: "The Show", url: "https://filmpire.sc/watch/7?s=1&e=1", season: 2, episode: 5, read: false },
      { id: "tv-8", at: clock.now, what: "episode", title: "Dark", url: "https://filmpire.sc/watch/8?s=1&e=1", season: 1, episode: 8, count: 3, read: false },
    ]);
    await hub.settled();
    expect(sender.sent[0]).toMatchObject({
      collapseKey: "title-tv-7",
      data: { kind: "title", name: "The Show · S2 E5", title: "The Show", body: "New episode: Season 2, Episode 5", noticeId: "tv-7", friend: "title-tv-7", profile: ana },
    });
    expect(sender.sent[1]).toMatchObject({
      collapseKey: "title-tv-8",
      data: { kind: "title", name: "Dark · 3 new episodes", title: "Dark", body: "3 new episodes (up to S1 E8)", noticeId: "tv-8", friend: "title-tv-8", profile: ana },
    });

    store.sync(ana, { since: 0, settings: [{ key: "lang", at: clock.now, value: "ro" }] });
    await hub.titleNotice(ana, [
      { id: "tv-95", at: clock.now, what: "season", title: "Severance", url: "https://filmpire.sc/watch/95?s=1&e=1", season: 2, read: false },
      { id: "movie-603", at: clock.now, what: "film", title: "The Matrix Resurrections", url: "https://filmpire.sc/watch/603", like: "The Matrix", read: false },
    ]);
    expect(fetches, "names are read from cache without network calls").toHaveLength(1);
    expect(sender.sent[2]!.data).toMatchObject({
      kind: "title",
      name: "Separare · S2",
      title: "Separare",
      body: "Sezon nou disponibil: Sezonul 2",
      noticeId: "tv-95",
    });
    expect(sender.sent[3]!.data).toMatchObject({
      kind: "title",
      name: "The Matrix Resurrections",
      title: "The Matrix Resurrections",
      body: "Film nou în seria The Matrix",
      noticeId: "movie-603",
    });

    await hub.titleNotice(ana);
    expect(sender.sent.at(-1)).toMatchObject({ collapseKey: "title", data: { kind: "title", name: "", friend: "", profile: ana } });
  });
});

describe("friend online and watching live notifications", () => {
  const enableLive = (store: AccountStore, ...ids: string[]) => {
    for (const id of ids) {
      store.sync(id, {
        since: 0,
        settings: [
          { key: "friends", at: clock.now, value: true },
          { key: "friendsGive", at: clock.now, value: true },
        ],
      });
    }
  };

  it("notifies when a friend comes online with a cooldown, and respects settings and mute", async () => {
    const sender = new KeptSender();
    const { store, hub, ana, sam } = await friends(sender);
    enableLive(store, ana, sam);
    const samName = store.profileCard(sam)!.name;

    store.notifyOnline(sam);
    await hub.settled();
    expect(sender.sent).toEqual([
      {
        token: "ana-phone-token-0000000000",
        data: { kind: "online", name: samName, title: samName, body: `${samName} is online`, friend: `${sam}:live`, profile: ana },
        collapseKey: `live-${sam}`,
        ttlSeconds: LIVE_PUSH_TTL_S,
      },
    ]);

    clock.now += 10 * 60_000;
    store.notifyOnline(sam);
    await hub.settled();
    expect(sender.sent).toHaveLength(1);

    clock.now += ONLINE_PUSH_COOLDOWN_MS;
    store.notifyOnline(sam);
    await hub.settled();
    expect(sender.sent).toHaveLength(2);

    store.chats.mute(ana, sam, true);
    clock.now += ONLINE_PUSH_COOLDOWN_MS;
    store.notifyOnline(sam);
    await hub.settled();
    expect(sender.sent).toHaveLength(2);
    store.chats.mute(ana, sam, false);

    store.sync(ana, { since: 0, settings: [{ key: "friendsLivePush", at: clock.now, value: false }] });
    clock.now += ONLINE_PUSH_COOLDOWN_MS;
    store.notifyOnline(sam);
    await hub.settled();
    expect(sender.sent).toHaveLength(2);
    store.sync(ana, { since: 0, settings: [{ key: "friendsLivePush", at: clock.now, value: true }] });

    store.sync(sam, { since: 0, settings: [{ key: "friendsPresence", at: clock.now, value: false }] });
    clock.now += ONLINE_PUSH_COOLDOWN_MS;
    store.notifyOnline(sam);
    await hub.settled();
    expect(sender.sent).toHaveLength(2);
  });

  it("ignores quick previews, avoids spamming across 50 shows or repeating one title, and enforces the daily budget", async () => {
    clock.now = Date.parse("2026-11-10T01:00:00Z");
    const sender = new KeptSender();
    const { store, hub, ana, sam } = await friends(sender);
    enableLive(store, ana, sam);
    const samName = store.profileCard(sam)!.name;
    const play = (id: number, position: number, extra: Record<string, unknown> = {}) => {
      clock.now += 1000;
      store.sync(sam, {
        since: 0,
        progress: [{ key: `url:https://filmpire.sc/watch/${id}`, at: clock.now, title: `Title ${id}`, url: `https://filmpire.sc/watch/${id}`, position, duration: 3600, ...extra }],
      });
    };

    play(1, 60);
    await hub.settled();
    expect(sender.sent).toHaveLength(0);

    play(1, 200, { season: 2, episode: 5 });
    await hub.settled();
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]).toMatchObject({
      collapseKey: `live-${sam}`,
      ttlSeconds: LIVE_PUSH_TTL_S,
      data: { kind: "watching", name: samName, title: samName, body: "Watching Title 1 · S2 E5", friend: `${sam}:live`, profile: ana },
    });

    // Surfing 50 different titles within cooldown produces zero extra pushes.
    for (let id = 2; id <= 51; id++) {
      clock.now += 1000;
      play(id, 200);
    }
    await hub.settled();
    expect(sender.sent).toHaveLength(1);

    // After per-friend watching cooldown, re-syncing the SAME title is still suppressed until same-title cooldown passes.
    clock.now += WATCHING_PUSH_COOLDOWN_MS;
    play(1, 210, { season: 2, episode: 6 });
    await hub.settled();
    expect(sender.sent).toHaveLength(1);

    // Another title is allowed once per-friend cooldown has passed.
    play(99, 200);
    await hub.settled();
    expect(sender.sent).toHaveLength(2);
    expect(sender.sent[1]!.data.body).toBe("Watching Title 99");

    // Same title is allowed again after WATCHING_SAME_TITLE_COOLDOWN_MS.
    clock.now += WATCHING_SAME_TITLE_COOLDOWN_MS;
    play(1, 220, { season: 2, episode: 7 });
    await hub.settled();
    expect(sender.sent).toHaveLength(3);

    // Daily budget caps total live alerts across all friends at LIVE_PUSH_MAX_PER_DAY.
    for (let i = 0; i < 20; i++) {
      clock.now += WATCHING_PUSH_COOLDOWN_MS;
      play(200 + i, 200);
    }
    await hub.settled();
    expect(sender.sent).toHaveLength(LIVE_PUSH_MAX_PER_DAY);

    // Advancing to the next UTC day resets the daily budget.
    clock.now += 24 * 60 * 60_000;
    play(500, 200);
    await hub.settled();
    expect(sender.sent).toHaveLength(LIVE_PUSH_MAX_PER_DAY + 1);
  });
});
