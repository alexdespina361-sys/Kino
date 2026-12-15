import { useEffect, useRef, useState, type ReactNode } from "react";
import { canAskTogether, FRIEND_NOTE_MAX, PLAN_MAX_AHEAD_MS, planTimeProblem, friendChoices, friendLink, MAX_OPEN_INVITES, parseTag, partyOpen, ratingsShown, reachable, tagLabel, type Friend, type FriendLists, type FriendProgress, type FriendRatings, type FriendRequest, type InboxItem, type Message, type OpenInvite, type PlanItem } from "../../shared";
import { useAccount } from "../account/AccountProvider";
import { Avatar } from "../account/Avatar";
import { describeError } from "../account/errors";
import { useScores } from "../account/ratings";
import { factLines, scoreOf, scoreWord, sortRatings, storedFacts } from "../account/ratingText";
import { useSettings } from "../account/settings";
import { ago, formatDay } from "../account/time";
import { waitingFrom } from "../chat/notices";
import { PhoneChat } from "../chat/PhoneChat";
import { activityHint, bothWant, entriesOfList, entryOfActivity, entryOfRecommendation, friendHeadline, friendLine, listsOf, myScoreFor, nameOf, progressFor, progressNote, ratedBy, recommendationOf, scoresByTitle, withProgress, type PartyInvitation, type Recommendation, type TogetherRequest } from "../friends/entries";
import { useFriends, useQuickLooks } from "../friends/FriendsProvider";
import { friendOrder, watchedLately } from "../friends/pages";
import { dateValue, defaultPlan, duePlans, inboxToShow, momentOf, planLines, planMoment, planStatus, timeValue, whenLabel } from "../friends/plans";
import { usePeek } from "../friends/usePeek";
import { useAnswerRequests, useTagAsk } from "../friends/useRequests";
import { askLists, askRatings, useShared } from "../friends/useShared";
import { useLanguage, useT } from "../i18n";
import { CopyCode, CopyLink } from "../shared/CopyLink";
import { formatCode } from "../shared/format";
import { ChevronIcon, ClockIcon, CloseIcon, MessageIcon, PlusIcon, StarIcon, UsersIcon } from "../shared/icons";
import { linkCodeOf, partyLink, typedLinkCode } from "../shared/launch";
import { Poster } from "../shared/Poster";
import { QrCode } from "../shared/QrCode";
import { entryOfRating, entryOfSaved, type Entry } from "../tv/pages";
import { useProfileData } from "../account/store";
import { listName } from "../account/cards";
import { Group } from "./AccountPages";
import { Sheet } from "./Sheet";
import { useSwipeAway } from "../shared/swipe";
import { Card, CardRow } from "./Rows";
import "./friends.css";

type OpenTitle = ((entry: Entry) => void) | undefined;

function CodeCard({ code, onDone }: { code: string; onDone: () => void }) {
  const t = useT();
  const account = useAccount();
  const friends = useFriends();
  const { seen, problem: found } = usePeek(code);
  const [refused, setRefused] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const problem = refused ?? found;

  const add = async () => {
    setBusy(true);
    setRefused(null);
    try {
      const friend = await friends.accept(code);
      account.say(t("friends.added", { name: friend.name }));
      onDone();
    } catch (error) {
      setRefused(describeError(error));
      setBusy(false);
    }
  };

  if (problem) {
    return (
      <p className="auth-error" role="alert" data-testid="friend-code-error">
        {problem}
      </p>
    );
  }
  if (!seen) {
    return (
      <p className="muted" role="status">
        <span className="spinner" /> {t("friends.linkLooking")}
      </p>
    );
  }
  return (
    <div className="friend-code-card" data-testid="friend-code-card">
      <Avatar id={seen.from.avatar} className="friend-avatar" />
      <span className="friend-text">
        <b data-testid="friend-code-name">{seen.from.name}</b>
        <small>{t("friends.addAsk")}</small>
      </span>
      <button className="btn btn-red" disabled={busy} onClick={() => void add()} data-testid="friend-code-add">
        {t("friends.addButton")}
      </button>
    </div>
  );
}

function TagCard({ text, onDone }: { text: string; onDone: () => void }) {
  const t = useT();
  const { seen, problem, waiting, busy, send } = useTagAsk(text, onDone);

  if (problem) {
    return (
      <p className="auth-error" role="alert" data-testid="friend-tag-error">
        {problem}
      </p>
    );
  }
  if (!seen) {
    return (
      <p className="muted" role="status">
        <span className="spinner" /> {t("friends.linkLooking")}
      </p>
    );
  }
  return (
    <div className="friend-code-card" data-testid="friend-tag-card">
      <Avatar id={seen.avatar} className="friend-avatar" />
      <span className="friend-text">
        <b data-testid="friend-tag-name">{tagLabel(seen.name, seen.tag)}</b>
        <small>{t("friends.tagAsk")}</small>
      </span>
      <button className="btn btn-red" disabled={busy || waiting} onClick={() => void send()} data-testid="friend-tag-send">
        {waiting ? t("friends.requestPending") : t("friends.requestButton")}
      </button>
    </div>
  );
}

export function FriendInvite({ code, onClose, onSignIn }: { code: string; onClose: () => void; onSignIn: () => void }) {
  const t = useT();
  const account = useAccount();
  const friends = useFriends();
  const signedIn = account.me !== null && account.profile !== null;

  return (
    <Sheet title={t("friends.linkTitle")} onClose={onClose} testId="friend-link-sheet">
      {!signedIn ? (
        <>
          <p className="muted">{t("friends.linkSignIn")}</p>
          <button className="btn btn-red btn-block" onClick={onSignIn} data-testid="friend-link-signin">
            {t("account.signInPrompt")}
          </button>
        </>
      ) : !friends.on ? (
        <p className="muted" data-testid="friend-link-off">
          {t("friends.off")}
        </p>
      ) : friends.status === "ready" ? (
        <CodeCard code={code} onDone={onClose} />
      ) : friends.status === "offline" ? (
        <p className="auth-error" role="alert">
          {t("friends.offline")}
        </p>
      ) : (
        <p className="muted" role="status">
          <span className="spinner" /> {t("friends.linkLooking")}
        </p>
      )}
      <button className="btn btn-block" onClick={onClose} data-testid="friend-link-later">
        {t("friends.linkNotNow")}
      </button>
    </Sheet>
  );
}

function InviteCard({ invite }: { invite: OpenInvite }) {
  const t = useT();
  const language = useLanguage();
  const friends = useFriends();
  const link = friendLink(invite.code, location.origin);
  const code = typedLinkCode(invite.code);
  const codeText = useRef<HTMLSpanElement>(null);
  const canShare = typeof navigator.share === "function";
  const share = () => navigator.share({ title: t("friends.shareTitle"), url: link }).catch(() => undefined);

  return (
    <div className="code-card" data-testid="friend-invite">
      <div className="code-card-top">
        <div className="friend-code-side">
          <span className="code-card-code friend-code copy-code-text" ref={codeText} data-testid="friend-invite-code">
            {code}
          </span>
          <CopyCode code={code} shown={codeText} testId="friend-invite-code-copy" buttonClass="btn" />
        </div>
        <QrCode value={link} label={t("friends.qrLabel")} />
      </div>
      <p className="muted small">{t("friends.codeHelp", { day: formatDay(invite.expiresAt, language) })}</p>
      <CopyLink link={link} testId="friend-link" buttonClass={canShare ? "btn" : "btn btn-red"} />
      {canShare && (
        <button className="btn btn-red btn-block" onClick={() => void share()} data-testid="friend-share">
          {t("party.share")}
        </button>
      )}
      <button className="btn btn-block" onClick={() => void friends.revoke(invite.code).catch(() => undefined)} data-testid="friend-invite-revoke">
        {t("friends.takeBack")}
      </button>
    </div>
  );
}

export function YourTag({ label, testId = "friend-your-tag", help = true }: { label: string; testId?: string; help?: boolean }) {
  const t = useT();
  const shown = useRef<HTMLElement>(null);
  return (
    <div className="your-tag" data-testid={testId}>
      <span className="your-tag-line">
        <span className="muted small">{t("friends.yourTag")}</span>
        <b className="copy-code-text" ref={shown} data-testid={`${testId}-text`}>
          {label}
        </b>
      </span>
      <CopyCode code={label} shown={shown} testId={`${testId}-copy`} buttonClass="btn" words="tag" />
      {help && <p className="muted small">{t("friends.yourTagHelp")}</p>}
    </div>
  );
}

function AddFriend() {
  const t = useT();
  const account = useAccount();
  const friends = useFriends();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const code = linkCodeOf(typed);
  const [tagTyped, setTagTyped] = useState("");
  const [looked, setLooked] = useState("");
  const mine = account.profile?.tag !== undefined ? tagLabel(account.profile.name, account.profile.tag) : undefined;

  const make = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await friends.invite();
    } catch (error) {
      setProblem(describeError(error));
    } finally {
      setBusy(false);
    }
  };

  const out = friends.state?.invites ?? [];
  useQuickLooks(out.length > 0);

  return (
    <Group title={t("friends.add")}>
      {out.map((invite) => (
        <InviteCard key={invite.code} invite={invite} />
      ))}
      <button className="btn btn-block" disabled={busy} onClick={() => void make()} data-testid="friend-make-code">
        <PlusIcon /> {t("friends.makeCode")}
      </button>
      {out.length >= MAX_OPEN_INVITES && (
        <p className="muted small" data-testid="friend-invites-full">
          {t("friends.codesFull", { count: out.length })}
        </p>
      )}
      {problem && (
        <p className="auth-error" role="alert" data-testid="friend-invite-error">
          {problem}
        </p>
      )}
      <label className="auth-field">
        <span>{t("friends.enterCode")}</span>
        <input
          className="code-input link-code-input"
          data-testid="friend-code-input"
          inputMode="text"
          autoCapitalize="characters"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          maxLength={9}
          placeholder="ABCD-2345"
          aria-label={t("friends.codeLabel")}
          value={typed}
          onChange={(event) => setTyped(typedLinkCode(event.target.value))}
        />
      </label>
      {code && <CodeCard key={code} code={code} onDone={() => setTyped("")} />}
      <form
        className="tag-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (parseTag(tagTyped)) setLooked(tagTyped.trim());
        }}
        noValidate
      >
        <label className="auth-field">
          <span>{t("friends.tagTitle")}</span>
          <span className="tag-row">
            <input
              data-testid="friend-tag-input"
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              maxLength={30}
              placeholder={t("friends.tagPlaceholder")}
              aria-label={t("friends.tagLabel")}
              value={tagTyped}
              onChange={(event) => {
                setTagTyped(event.target.value);
                setLooked("");
              }}
            />
            <button className="btn" type="submit" disabled={!parseTag(tagTyped)} data-testid="friend-tag-find">
              {t("friends.tagFind")}
            </button>
          </span>
        </label>
      </form>
      {looked && <TagCard key={looked} text={looked} onDone={() => { setTagTyped(""); setLooked(""); }} />}
      {mine && <YourTag label={mine} />}
    </Group>
  );
}

export function RequestRow({ request }: { request: FriendRequest }) {
  const t = useT();
  const answer = useAnswerRequests();
  const [busy, setBusy] = useState(false);
  const name = tagLabel(request.from.name, request.from.tag);
  const answered = (work: Promise<void>) => {
    setBusy(true);
    void work.finally(() => setBusy(false));
  };
  return (
    <li className="inbox-item" data-testid="friend-request" data-from={request.from.id}>
      <Avatar id={request.from.avatar} className="friend-avatar" />
      <span className="inbox-text">
        <b data-testid="friend-request-name">{name}</b>
        <small>{t("friends.requestWants")}</small>
      </span>
      <span className="inbox-actions">
        <button className="btn btn-red" disabled={busy} onClick={() => answered(answer.accept(request.from))} data-testid="friend-request-accept">
          {t("friends.accept")}
        </button>
        <button className="mini" disabled={busy} onClick={() => answered(answer.decline(request.from))} aria-label={t("friends.decline")} title={t("friends.decline")} data-testid="friend-request-decline">
          <CloseIcon />
        </button>
      </span>
    </li>
  );
}

function FriendPic({ friend, size }: { friend: Friend; size?: "big" }) {
  return (
    <span className={size ? `friend-pic ${size}` : "friend-pic"} data-online={friend.on && friend.online === true}>
      <Avatar id={friend.avatar} />
    </span>
  );
}

function useAskTogether(): (friendId: string, ended?: string) => Promise<void> {
  const t = useT();
  const account = useAccount();
  const friends = useFriends();
  return async (friendId, ended) => {
    const name = nameOf(friends.state?.friends ?? [], friendId);
    try {
      const answer = await friends.send([friendId], { kind: "together" });
      account.say(answer.sent.length > 0 ? t("friends.askSent", { name }) : t("friends.declined", { names: name }));
      if (answer.sent.length > 0 && ended) await friends.dismiss(ended);
    } catch (error) {
      account.say(describeError(error));
    }
  };
}

function PlanRow({ item, from, onStartParty, dismiss, swipe }: { item: PlanItem; from: string; onStartParty: ((friendId: string) => void) | undefined; dismiss: ReactNode; swipe: ReturnType<typeof useSwipeAway> }) {
  const t = useT();
  const account = useAccount();
  const friends = useFriends();
  const [busy, setBusy] = useState(false);
  const now = Date.now();
  const status = planStatus(item, now);
  const lines = planLines(item, from, now);
  const answer = async (yes: boolean) => {
    setBusy(true);
    try {
      await friends.answerPlan(item.id, yes);
    } catch (error) {
      account.say(describeError(error));
      void friends.refresh();
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="inbox-item" data-testid="inbox-plan" data-status={status} {...swipe}>
      <span className="inbox-text">
        <b data-testid="inbox-plan-heading">{lines.heading}</b>
        <small data-testid="inbox-plan-detail">{lines.detail}</small>
      </span>
      <span className="inbox-actions">
        {status === "asks" && (
          <>
            <button className="btn btn-red" disabled={busy} onClick={() => void answer(true)} data-testid="plan-accept">
              {t("friends.accept")}
            </button>
            <button className="mini" disabled={busy} onClick={() => void answer(false)} aria-label={t("friends.decline")} title={t("friends.decline")} data-testid="plan-decline">
              <CloseIcon />
            </button>
          </>
        )}
        {status === "due" && onStartParty && (
          <button className="btn btn-red" onClick={() => onStartParty(item.from)} data-testid="plan-start">
            {t("friends.startParty")}
          </button>
        )}
        {status !== "asks" && dismiss}
      </span>
    </li>
  );
}

export function InboxRow({ item, friend, onOpenTitle, onStartParty, onDismiss }: { item: InboxItem; friend: Friend | undefined; onOpenTitle: OpenTitle; onStartParty: ((friendId: string) => void) | undefined; onDismiss: () => void }) {
  const t = useT();
  const language = useLanguage();
  const ask = useAskTogether();
  const swipe = useSwipeAway(onDismiss);
  const now = Date.now();
  const from = friend?.name ?? "";
  const dismiss = (
    <button className="mini" onClick={onDismiss} aria-label={t("friends.dismiss")} data-testid="inbox-dismiss">
      <CloseIcon />
    </button>
  );

  if (item.kind === "party") {
    const live = partyOpen(item, now);
    return (
      <li className="inbox-item" data-testid="inbox-party" {...swipe}>
        <span className="inbox-text">
          <b>{t("friends.partyInvite", { name: from })}</b>
          <small>{live ? `${formatCode(item.code)} · ${ago(item.at, now, language)}` : t("friends.partyOver")}</small>
        </span>
        <span className="inbox-actions">
          {live && (
            <a className="btn btn-red" href={partyLink(item.code)} data-testid="inbox-join">
              {t("friends.join")}
            </a>
          )}
          {!live && friend && canAskTogether(friend) && (
            <button className="btn btn-red" onClick={() => void ask(friend.id, item.id)} data-testid="inbox-ask">
              {t("friends.askTogether")}
            </button>
          )}
          {dismiss}
        </span>
      </li>
    );
  }
  if (item.kind === "together") {
    return (
      <li className="inbox-item" data-testid="inbox-together" {...swipe}>
        <span className="inbox-text">
          <b>{t("friends.togetherOf", { name: from })}</b>
          <small>{ago(item.at, now, language)}</small>
        </span>
        <span className="inbox-actions">
          {onStartParty && (
            <button className="btn btn-red" onClick={() => onStartParty(item.from)} data-testid="inbox-start">
              {t("friends.startParty")}
            </button>
          )}
          {dismiss}
        </span>
      </li>
    );
  }
  if (item.kind === "plan") return <PlanRow item={item} from={from} onStartParty={onStartParty} dismiss={dismiss} swipe={swipe} />;
  const entry = entryOfRecommendation(item, from);
  return (
    <li className="inbox-item" data-testid="inbox-recommendation" {...swipe}>
      <button className="rating-item inbox-open" onClick={() => onOpenTitle?.(entry)} aria-label={`${t("rows.open")} ${item.title}`} data-testid="inbox-open">
        <Poster className="lib-result-art" title={item.title} image={item.backdrop ?? item.image} />
        <span className="rating-text">
          <span className="rating-name">{item.title}</span>
          <span className="muted small">{`${t("friends.from", { name: from })} · ${ago(item.at, now, language)}`}</span>
          {item.note && <span className="rating-quote">{item.note}</span>}
        </span>
      </button>
      {dismiss}
    </li>
  );
}

export function FriendsPage({ onOpenFriend, onOpenTitle, onStartParty, onOpenSettings }: { onOpenFriend: (id: string) => void; onOpenTitle: OpenTitle; onStartParty?: (friendId: string) => void; onOpenSettings?: () => void }) {
  const t = useT();
  const friends = useFriends();
  const { settings } = useSettings();
  const iGet = friendChoices(settings).friendsGet;
  const { state } = friends;

  useEffect(() => {
    void friends.refresh();
  }, []);
  useEffect(() => {
    if (friends.unread > 0) void friends.markRead().catch(() => undefined);
  }, [friends.unread]);

  if (!friends.on) {
    return (
      <p className="muted" data-testid="friends-off">
        {t("friends.off")}
      </p>
    );
  }
  if (!state) {
    return friends.status === "offline" ? (
      <p className="auth-error" role="alert">
        {t("friends.offline")}
      </p>
    ) : (
      <p className="muted" role="status">
        <span className="spinner" /> {t("common.loading")}
      </p>
    );
  }

  const now = Date.now();
  const inbox = inboxToShow(state.inbox, now);
  const open: (entry: Entry) => void = onOpenTitle ?? (() => undefined);
  return (
    <div className="page-stack" data-testid="friends-page">
      {friends.status === "offline" && <p className="muted small">{t("friends.offline")}</p>}
      <Group title={t("friends.yours")}>
        {state.friends.length === 0 ? (
          <p className="muted" data-testid="friends-none">
            {t("friends.none")}
          </p>
        ) : (
          <ul className="friend-list" data-testid="friends-list">
            {friendOrder(state).map((friend) => {
              const line = friendLine(friend, state.activity, now);
              const unread = waitingFrom(state, friend.id);
              return (
                <li key={friend.id}>
                  <button className="friend-row" onClick={() => onOpenFriend(friend.id)} data-testid="friend-row" data-friend={friend.id}>
                    <FriendPic friend={friend} />
                    <span className="friend-text">
                      <b>{friend.name}</b>
                      {line && <small>{line}</small>}
                      {unread > 0 && (
                        <small className="friend-unread" data-testid="friend-unread">
                          {t("chat.unreadShort", { count: unread })}
                        </small>
                      )}
                    </span>
                    <ChevronIcon />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Group>
      {state.requests.length > 0 && (
        <Group title={t("friends.requests")}>
          <ul className="inbox-list" data-testid="friends-requests">
            {state.requests.map((request) => (
              <RequestRow key={request.from.id} request={request} />
            ))}
          </ul>
        </Group>
      )}
      {inbox.length > 0 && (
        <Group title={t("friends.inbox")}>
          <ul className="inbox-list" data-testid="friends-inbox">
            {inbox.map((item) => (
              <InboxRow key={item.id} item={item} friend={state.friends.find((each) => each.id === item.from)} onOpenTitle={onOpenTitle} onStartParty={onStartParty} onDismiss={() => void friends.dismiss(item.id).catch(() => undefined)} />
            ))}
          </ul>
        </Group>
      )}
      {watchedLately(state.friends, state.activity).map(({ friend, items }) => (
        <CardRow key={friend.id} title={t("friends.watchedBy", { name: friend.name })} testId="friends-activity">
          {items.map((item) => {
            const entry = entryOfActivity(item, "", now);
            return <Card key={entry.id} testId="activity" title={entry.title} image={entry.image ?? entry.backdrop} note={entry.note} progress={entry.progress ?? 0} playLabel={`${t("rows.open")} ${entry.title}`} onPlay={() => open(entry)} />;
          })}
        </CardRow>
      ))}
      {state.activity.length === 0 && !iGet && onOpenSettings && state.friends.some((friend) => friend.on) && (
        <Group title={t("friends.activity")}>
          <p className="muted" data-testid="friends-activity-off">
            {t("friends.activityOff", { switch: t("friends.switchGive") })}
          </p>
          <button className="btn btn-block" onClick={onOpenSettings} data-testid="friends-activity-settings">
            {t("friends.settingsTile")}
          </button>
        </Group>
      )}
      <AddFriend />
    </div>
  );
}

function SharedLists({ friend, onOpenTitle }: { friend: Friend; onOpenTitle: OpenTitle }) {
  const t = useT();
  const { list: mine } = useProfileData();
  const answer = useShared<FriendLists>(friend.id, friend.lists, askLists, friend.activity);
  const open: (entry: Entry) => void = onOpenTitle ?? (() => undefined);
  if (!friend.lists) return <p className="muted" data-testid="friend-not-sharing">{friend.on ? t("friends.notSharingLists", { name: friend.name }) : t("friends.theirsOff", { name: friend.name })}</p>;
  if (!answer) return <p className="muted" role="status"><span className="spinner" /> {t("common.loading")}</p>;
  if (answer.problem || !answer.data) return <p className="auth-error" role="alert">{answer.problem}</p>;
  const lists = listsOf(answer.data);
  const progress = answer.data.progress;
  if (lists.length === 0) return <p className="muted" data-testid="friend-empty">{t("friends.noLists", { name: friend.name })}</p>;
  const both = bothWant(lists, mine);
  return (
    <div className="page-stack" data-testid="friend-lists">
      {both.length > 0 && (
        <CardRow title={t("friends.bothWant")} testId="friend-both">
          {withProgress(both.map(entryOfSaved), progress).map((entry) => (
            <Card key={entry.id} testId="friend-both-card" title={entry.title} image={entry.image ?? entry.backdrop} note={entry.note ?? (entry.year ? String(entry.year) : undefined)} progress={entry.progress ?? 0} playLabel={`${t("rows.open")} ${entry.title}`} onPlay={() => open(entry)} />
          ))}
        </CardRow>
      )}
      {lists.map((list) => (
        <CardRow key={list.info.id} title={listName(list.info)} testId="friend-list">
          {withProgress(entriesOfList(list), progress).map((entry) => (
            <Card key={entry.id} testId="friend-list-card" title={entry.title} image={entry.image ?? entry.backdrop} note={entry.note ?? (entry.year ? String(entry.year) : undefined)} progress={entry.progress ?? 0} playLabel={`${t("rows.open")} ${entry.title}`} onPlay={() => open(entry)} />
          ))}
        </CardRow>
      ))}
    </div>
  );
}

function HowFar({ progress }: { progress: FriendProgress | undefined }) {
  const how = progress && progressNote(progress);
  if (!progress || !how) return null;
  const fraction = progress.done ? 1 : (progress.percent ?? 0) / 100;
  return (
    <span className="rating-progress" data-testid="friend-rating-progress">
      <span>{how}</span>
      {fraction > 0 && (
        <i aria-hidden="true">
          <b style={{ width: `${Math.round(fraction * 100)}%` }} />
        </i>
      )}
    </span>
  );
}

function SharedRatings({ friend, onOpenTitle }: { friend: Friend; onOpenTitle: OpenTitle }) {
  const t = useT();
  const language = useLanguage();
  const answer = useShared<FriendRatings>(friend.id, friend.ratings, askRatings, friend.activity);
  const { ratings: mine, settings } = useProfileData();
  const open: (entry: Entry) => void = onOpenTitle ?? (() => undefined);
  if (!friend.ratings) return <p className="muted" data-testid="friend-not-sharing">{friend.on ? t("friends.notSharingRatings", { name: friend.name }) : t("friends.theirsOff", { name: friend.name })}</p>;
  if (!answer) return <p className="muted" role="status"><span className="spinner" /> {t("common.loading")}</p>;
  if (answer.problem || !answer.data) return <p className="auth-error" role="alert">{answer.problem}</p>;
  const ratings = sortRatings(ratedBy(answer.data), "new");
  const progress = answer.data.progress;
  const scores = scoresByTitle(ratingsShown(settings) ? mine : []);
  if (ratings.length === 0) return <p className="muted" data-testid="friend-empty">{t("friends.noRatings", { name: friend.name })}</p>;
  return (
    <ul className="rating-list" data-testid="friend-ratings">
      {ratings.map((rating) => (
        <li key={rating.key}>
          <button className="rating-item" data-testid="friend-rating" data-score={rating.score} data-season={rating.season} onClick={() => open(entryOfRating(rating))}>
            <Poster className="lib-result-art" title={rating.title} image={rating.backdrop ?? rating.image} />
            <span className="rating-text">
              <span className="rating-name">{rating.season ? `${rating.title} · ${t("player.season", { n: rating.season })}` : rating.title}</span>
              <span className="rating-line">
                <span className="rating-badge">
                  <StarIcon filled /> {rating.score}/10
                </span>
                <span className="muted">{scoreWord(t, rating.score)}</span>
                {myScoreFor(scores, rating) !== undefined && (
                  <span className="muted" data-testid="friend-rating-mine">
                    {t("friends.yourScore", { score: myScoreFor(scores, rating)! })}
                  </span>
                )}
              </span>
              <HowFar progress={progressFor(progress, rating.url)} />
              {rating.note && <span className="rating-quote">{rating.note}</span>}
              <span className="rating-facts">
                {factLines(t, language, rating.ratedAt, storedFacts(rating)).map((line) => (
                  <span key={line}>{line}</span>
                ))}
              </span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function SharedWatched({ friend, onOpenTitle }: { friend: Friend; onOpenTitle: OpenTitle }) {
  const t = useT();
  const friends = useFriends();
  const scores = useScores();
  const { settings } = useSettings();
  const open: (entry: Entry) => void = onOpenTitle ?? (() => undefined);
  if (!friend.on) return <p className="muted" data-testid="friend-not-sharing">{t("friends.theirsOff", { name: friend.name })}</p>;
  if (!friend.activity) {
    return <p className="muted" data-testid="friend-not-sharing">{activityHint(friend, friendChoices(settings).friendsGet) ?? t("friends.notSharingActivity", { name: friend.name })}</p>;
  }
  const now = Date.now();
  const items = (friends.state?.activity ?? []).filter((item) => item.friend === friend.id);
  if (items.length === 0) return <p className="muted" data-testid="friend-empty">{t("friends.noWatched", { name: friend.name })}</p>;
  return (
    <CardRow title={t("friends.tabWatched")} testId="friend-watched">
      {items.map((item) => {
        const entry = entryOfActivity(item, friend.name, now);
        return (
          <Card
            key={entry.id}
            testId="friend-watched-card"
            title={entry.title}
            image={entry.image ?? entry.backdrop}
            note={entry.note}
            progress={entry.progress ?? 0}
            score={scoreOf(scores, entry.url)}
            playLabel={`${t("rows.open")} ${entry.title}`}
            onPlay={() => open(entry)}
          />
        );
      })}
    </CardRow>
  );
}

function PlanSheet({ friend, onClose }: { friend: Friend; onClose: () => void }) {
  const t = useT();
  const account = useAccount();
  const friends = useFriends();
  const begin = useRef<number | null>(null);
  if (begin.current === null) {
    const now = Date.now();
    const start = defaultPlan(now);
    begin.current = planMoment(now, start.day, start.hour);
  }
  const [date, setDate] = useState(dateValue(begin.current));
  const [time, setTime] = useState(timeValue(begin.current));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const now = Date.now();
  const when = momentOf(date, time);

  const send = async () => {
    const wrong = planTimeProblem(when, Date.now());
    if (wrong) return setProblem(t(wrong === "too_soon" ? "error.plan_soon" : "error.plan_far"));
    setBusy(true);
    setProblem(null);
    try {
      const answer = await friends.send([friend.id], { kind: "plan", when, ...(note.trim() ? { note: note.trim() } : {}) });
      if (answer.sent.length === 0) {
        setProblem(t("friends.declined", { names: friend.name }));
        void friends.refresh();
        setBusy(false);
        return;
      }
      account.say(t("friends.planSent", { name: friend.name }));
      onClose();
    } catch (error) {
      setProblem(describeError(error));
      setBusy(false);
    }
  };

  return (
    <Sheet title={t("friends.planTitle", { name: friend.name })} onClose={onClose} testId="plan-sheet">
      <label className="auth-field">
        <span>{t("friends.planDay")}</span>
        <input type="date" value={date} min={dateValue(now)} max={dateValue(now + PLAN_MAX_AHEAD_MS)} onChange={(event) => setDate(event.target.value)} data-testid="plan-date" />
      </label>
      <label className="auth-field">
        <span>{t("friends.planTime")}</span>
        <input type="time" value={time} onChange={(event) => setTime(event.target.value)} data-testid="plan-time" />
      </label>
      {!Number.isNaN(when) && (
        <p className="plan-when" data-testid="plan-summary">
          <ClockIcon /> {whenLabel(when, now)}
        </p>
      )}
      <label className="auth-field">
        <span>{t("friends.planNoteLabel")}</span>
        <textarea className="rating-note" rows={2} maxLength={FRIEND_NOTE_MAX} value={note} autoCapitalize="sentences" enterKeyHint="done" onChange={(event) => setNote(event.target.value)} data-testid="plan-note" />
      </label>
      <p className="muted small" data-testid="plan-notice">
        {t("friends.planNotice", { name: friend.name })}
      </p>
      <button className="btn btn-red btn-block" disabled={busy || Number.isNaN(when)} onClick={() => void send()} data-testid="plan-send">
        {t("friends.planSend")}
      </button>
      {problem && (
        <p className="auth-error" role="alert" data-testid="plan-error">
          {problem}
        </p>
      )}
    </Sheet>
  );
}

export function FriendPage({ friendId, onOpenTitle, onGone }: { friendId: string; onOpenTitle: OpenTitle; onGone: () => void }) {
  const t = useT();
  const language = useLanguage();
  const account = useAccount();
  const friends = useFriends();
  const { settings } = useSettings();
  const friend = friends.state?.friends.find((each) => each.id === friendId);
  const ask = useAskTogether();
  const scores = useScores();
  const [tab, setTab] = useState<"lists" | "ratings" | "watched">("lists");
  const [asking, setAsking] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [chatting, setChatting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!friends.on || (friends.state && !friend)) onGone();
  }, [friends.on, friends.state, friend, onGone]);

  if (!friend) return null;
  const hint = activityHint(friend, friendChoices(settings).friendsGet);
  const unread = waitingFrom(friends.state, friend.id);
  const recentActivity = (friends.state?.activity ?? []).filter((item) => item.friend === friend.id);
  const open: (entry: Entry) => void = onOpenTitle ?? (() => undefined);

  const remove = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await friends.remove(friend.id);
      account.say(t("friends.removed", { name: friend.name }));
      onGone();
    } catch (error) {
      setProblem(describeError(error));
      setBusy(false);
    }
  };

  return (
    <div className="page-stack" data-testid="friend-page" data-friend={friend.id}>
      <section className="account-card">
        <FriendPic friend={friend} size="big" />
        <div className="account-who">
          <h1 data-testid="friend-name">{friend.name}</h1>
          {friend.on && friendHeadline(friend, friends.state?.activity ?? [], Date.now()) && (
            <p className="friend-now" data-online={friend.online === true} data-testid="friend-now">
              {friendHeadline(friend, friends.state?.activity ?? [], Date.now())}
            </p>
          )}
          <p className="muted" data-testid="friend-status">{t("friends.since", { day: formatDay(friend.since, language) })}</p>
        </div>
      </section>
      {!friend.on && <p className="banner" data-testid="friend-off">{t("friends.theirsOff", { name: friend.name })}</p>}
      {hint && (
        <p className="muted small" data-testid="friend-hint">
          {hint}
        </p>
      )}
      <button className="btn btn-block" onClick={() => setChatting(true)} data-testid="friend-chat">
        <MessageIcon /> {t("chat.open")}
        {unread > 0 && <small data-testid="friend-chat-unread">{t("chat.unreadShort", { count: unread })}</small>}
      </button>
      {chatting && <PhoneChat friendId={friend.id} onClose={() => setChatting(false)} onOpenTitle={onOpenTitle} />}
      {canAskTogether(friend) && (
        <>
          <button className="btn btn-block" onClick={() => void ask(friend.id)} data-testid="friend-together">
            <UsersIcon /> {t("friends.askTogether")}
          </button>
          <button className="btn btn-block" onClick={() => setPlanning(true)} data-testid="friend-plan">
            <ClockIcon /> {t("friends.planButton")}
          </button>
        </>
      )}
      {planning && <PlanSheet friend={friend} onClose={() => setPlanning(false)} />}
      {friend.on && friend.activity && tab !== "watched" && recentActivity.length > 0 && (
        <CardRow title={t("friends.activity")} testId="friend-recent-activity">
          {recentActivity.map((item) => {
            const entry = entryOfActivity(item, friend.name, Date.now());
            return (
              <Card
                key={entry.id}
                testId="friend-recent-card"
                title={entry.title}
                image={entry.image ?? entry.backdrop}
                note={entry.note}
                progress={entry.progress ?? 0}
                score={scoreOf(scores, entry.url)}
                playLabel={`${t("rows.open")} ${entry.title}`}
                onPlay={() => open(entry)}
              />
            );
          })}
        </CardRow>
      )}
      <div className="segmented compact" role="radiogroup" aria-label={friend.name}>
        {(["lists", "ratings", "watched"] as const).map((value) => (
          <button key={value} role="radio" aria-checked={tab === value} onClick={() => setTab(value)} data-testid={`friend-tab-${value}`}>
            {t(value === "lists" ? "friends.tabLists" : value === "ratings" ? "friends.tabRatings" : "friends.tabWatched")}
          </button>
        ))}
      </div>
      {tab === "lists" ? (
        <SharedLists friend={friend} onOpenTitle={onOpenTitle} />
      ) : tab === "ratings" ? (
        <SharedRatings friend={friend} onOpenTitle={onOpenTitle} />
      ) : (
        <SharedWatched friend={friend} onOpenTitle={onOpenTitle} />
      )}
      <button className="btn btn-danger btn-block" onClick={() => setAsking(true)} data-testid="friend-remove">
        {t("friends.remove")}
      </button>
      {asking && (
        <Sheet title={t("friends.removeTitle", { name: friend.name })} onClose={() => setAsking(false)} testId="friend-unfriend">
          <p className="muted">{t("friends.removeHelp")}</p>
          <button className="btn btn-danger btn-block" disabled={busy} onClick={() => void remove()} data-testid="friend-unfriend-yes">
            {t("friends.removeYes")}
          </button>
          <button className="btn btn-block" onClick={() => setAsking(false)} data-testid="friend-unfriend-cancel">
            {t("common.cancel")}
          </button>
          {problem && (
            <p className="auth-error" role="alert">
              {problem}
            </p>
          )}
        </Sheet>
      )}
    </div>
  );
}

export function FriendPicker({ title, withNote, build, onClose }: { title: string; withNote?: boolean; build: (note: string | undefined) => Message; onClose: () => void }) {
  const t = useT();
  const account = useAccount();
  const friends = useFriends();
  const all = friends.state?.friends ?? [];
  const takers = reachable(all);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(takers.length === 1 ? [takers[0]!.id] : []));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    void friends.refresh();
  }, []);

  const toggle = (id: string) =>
    setPicked((now) => {
      const next = new Set(now);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const send = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const answer = await friends.send([...picked], build(note.trim() || undefined));
      const names = (ids: readonly string[]) => ids.map((id) => nameOf(all, id)).filter(Boolean).join(", ");
      const told: string[] = [];
      if (answer.sent.length > 0) told.push(t(withNote ? "friends.sent" : "friends.inviteSent", { names: names(answer.sent) }));
      if (answer.declined.length > 0) {
        told.push(t(answer.declined.length > 1 ? "friends.declinedMany" : "friends.declined", { names: names(answer.declined) }));
        void friends.refresh();
      }
      if (answer.sent.length === 0) {
        setPicked((now) => new Set([...now].filter((id) => !answer.declined.includes(id))));
        setProblem(told.join(". "));
        setBusy(false);
        return;
      }
      if (told.length > 0) account.say(told.join(". "));
      onClose();
    } catch (error) {
      setProblem(describeError(error));
      setBusy(false);
    }
  };

  return (
    <Sheet title={title} onClose={onClose} testId="friend-picker">
      {takers.length === 0 ? (
        <p className="muted" data-testid="friend-picker-none">
          {all.length === 0 ? t("friends.noFriends") : t("friends.nobody")}
        </p>
      ) : (
        <>
          <div className="choices" role="group" aria-label={t("friends.sendTitle")}>
            {takers.map((friend) => (
              <button key={friend.id} className={`choice${picked.has(friend.id) ? " active" : ""}`} role="checkbox" aria-checked={picked.has(friend.id)} onClick={() => toggle(friend.id)} data-testid="friend-pick" data-friend={friend.id}>
                <span className="choice-label">
                  <Avatar id={friend.avatar} className="friend-avatar small" /> {friend.name}
                </span>
                <span className="choice-dot" aria-hidden="true" />
              </button>
            ))}
          </div>
          {withNote && (
            <label className="auth-field">
              <span>{t("friends.noteLabel")}</span>
              <textarea className="rating-note" rows={2} maxLength={FRIEND_NOTE_MAX} value={note} autoCapitalize="sentences" enterKeyHint="done" onChange={(event) => setNote(event.target.value)} data-testid="friend-note" />
            </label>
          )}
          <button className="btn btn-red btn-block" disabled={busy || picked.size === 0} onClick={() => void send()} data-testid="friend-send">
            {t("friends.send")}
          </button>
          {problem && (
            <p className="auth-error" role="alert">
              {problem}
            </p>
          )}
        </>
      )}
    </Sheet>
  );
}

export function RecommendButton({ entry }: { entry: Entry }) {
  const t = useT();
  const friends = useFriends();
  const [picking, setPicking] = useState(false);
  if (!friends.on || !entry.url) return null;
  return (
    <>
      <button className="btn btn-block" onClick={() => setPicking(true)} data-testid="title-recommend">
        <UsersIcon /> {t("friends.recommend")}
      </button>
      {picking && (
        <FriendPicker
          title={t("friends.sendTitle")}
          withNote
          build={(note) => recommendationOf(entry, note)}
          onClose={() => setPicking(false)}
        />
      )}
    </>
  );
}

export function InviteFriendsButton({ code, endsAt }: { code: string; endsAt: number }) {
  const t = useT();
  const friends = useFriends();
  const [picking, setPicking] = useState(false);
  if (!friends.on) return null;
  return (
    <>
      <button className="btn btn-block" onClick={() => setPicking(true)} data-testid="party-invite-friends">
        <UsersIcon /> {t("friends.inviteFriends")}
      </button>
      {picking && <FriendPicker title={t("friends.inviteFriends")} build={() => ({ kind: "party", code, endsAt })} onClose={() => setPicking(false)} />}
    </>
  );
}

export function FriendsHome({ onOpenTitle, onStartParty }: { onOpenTitle: OpenTitle; onStartParty: (friendId: string) => void }) {
  const t = useT();
  const friends = useFriends();
  const scores = useScores();
  const now = Date.now();
  if (!friends.on || !friends.state) return null;
  const { state } = friends;
  const parties = state.inbox.filter((item): item is PartyInvitation => item.kind === "party" && partyOpen(item, now));
  const requests = state.inbox.filter((item): item is TogetherRequest => item.kind === "together");
  const due = duePlans(state.inbox, now);
  const recommended = state.inbox.filter((item): item is Recommendation => item.kind === "recommend");
  const open: (entry: Entry) => void = onOpenTitle ?? (() => undefined);
  const dismiss = (id: string) => void friends.dismiss(id).catch(() => undefined);
  return (
    <>
      {parties.map((item) => (
        <div className="banner friend-party" key={item.id} data-testid="friend-party-banner">
          <span>{t("friends.partyInvite", { name: nameOf(state.friends, item.from) })}</span>
          <a className="btn btn-red" href={partyLink(item.code)} data-testid="friend-party-join">
            {t("friends.join")}
          </a>
          <button className="mini" onClick={() => dismiss(item.id)} aria-label={t("friends.dismiss")} data-testid="friend-party-dismiss">
            <CloseIcon />
          </button>
        </div>
      ))}
      {requests.map((item) => (
        <div className="banner friend-party" key={item.id} data-testid="friend-together-banner">
          <span>{t("friends.togetherOf", { name: nameOf(state.friends, item.from) })}</span>
          <button className="btn btn-red" onClick={() => onStartParty(item.from)} data-testid="friend-together-start">
            {t("friends.startParty")}
          </button>
          <button className="mini" onClick={() => dismiss(item.id)} aria-label={t("friends.dismiss")} data-testid="friend-together-dismiss">
            <CloseIcon />
          </button>
        </div>
      ))}
      {due.map((item) => (
        <div className="banner friend-party" key={item.id} data-testid="friend-plan-banner">
          <span>
            <b>{t("friends.planDue", { name: nameOf(state.friends, item.from) })}</b> · {whenLabel(item.when, now)}
          </span>
          <button className="btn btn-red" onClick={() => onStartParty(item.from)} data-testid="friend-plan-start">
            {t("friends.startParty")}
          </button>
          <button className="mini" onClick={() => dismiss(item.id)} aria-label={t("friends.dismiss")} data-testid="friend-plan-dismiss">
            <CloseIcon />
          </button>
        </div>
      ))}
      {recommended.length > 0 && (
        <CardRow title={t("friends.inbox")} testId="friends-row">
          {recommended.map((item) => {
            const entry = entryOfRecommendation(item, nameOf(state.friends, item.from));
            return (
              <Card
                key={item.id}
                testId="friends"
                title={entry.title}
                image={entry.image ?? entry.backdrop}
                note={entry.note}
                score={scoreOf(scores, entry.url)}
                playLabel={`${t("rows.open")} ${entry.title}`}
                removeLabel={`${t("friends.dismiss")}: ${entry.title}`}
                onPlay={() => open(entry)}
                onRemove={() => dismiss(item.id)}
              />
            );
          })}
        </CardRow>
      )}
      {state.activity.length > 0 && (
        <CardRow title={t("friends.watchingRow")} testId="friends-home-activity">
          {state.activity.flatMap((item) => {
            const friendName = nameOf(state.friends, item.friend);
            if (!friendName) return [];
            const entry = entryOfActivity(item, friendName, now);
            return [
              <Card
                key={entry.id}
                testId="friends-activity-card"
                title={entry.title}
                image={entry.image ?? entry.backdrop}
                note={entry.note}
                progress={entry.progress ?? 0}
                score={scoreOf(scores, entry.url)}
                playLabel={`${t("rows.open")} ${entry.title}`}
                onPlay={() => open(entry)}
              />,
            ];
          })}
        </CardRow>
      )}
    </>
  );
}
