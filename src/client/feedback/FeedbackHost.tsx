import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { feedbackTitle, type FeedbackArea, type FeedbackKind, FEEDBACK_AREA_GROUPS, FEEDBACK_KINDS } from "../../shared";
import { useAccount } from "../account/AccountProvider";
import { useT, type Key } from "../i18n";
import { roleOfThisPage, thisIsHandHeld } from "../role";
import { useBackToClose } from "../shared/backButton";
import { ChevronIcon, CloseIcon, ScreenshotIcon, CheckIcon, MessageIcon, ShieldIcon, TrashIcon } from "../shared/icons";
import { moveFocus, navItems, type Direction } from "../tv/dpad";
import { actionForKey, isEditable } from "../tv/keys";
import { keepReceipt, refreshUnread, sendReport, type Who, useUnreadFeedback } from "./api";
import { Annotator } from "./Annotator";
import { captureScreen } from "./capture";
import { collectContext, guessArea } from "./diagnostics";
import "./feedback.css";
import { FormScreen, type SendState } from "./Form";
import { buildPayload, fromDraft, hasWords, newForm, toDraft, writtenByThePerson, type FormState } from "./formState";
import { pieceFromFile, pieceFromFitted, release, toAttachments, withMarks, type Piece } from "./images";
import { MineScreen, ThreadScreen } from "./Mine";
import type { AddRole } from "./Pictures";
import { clearDraft, newKey, readDraft, readReceipts, saveDraft, type Draft } from "./receipts";
import type { FeedbackOptions } from "./store";
import { Chip, KindIcon } from "./ui";

interface StartProps {
  onKind: (kind: FeedbackKind) => void;
  draft: Draft | undefined;
  onContinue: () => void;
  onDiscard: () => void;
  hasMessages: boolean;
  onMine: () => void;
}
function StartScreen({ onKind, draft, onContinue, onDiscard, hasMessages, onMine }: StartProps) {
  const t = useT();
  const unread = useUnreadFeedback();
  return (
    <div className="fb-body" data-testid="fb-start">
      <p className="fb-lead">{t("feedback.lead")}</p>
      {draft ? (
        <div className="fb-draft" data-testid="fb-draft">
          <button type="button" className="fb-draft-open" data-nav data-testid="fb-draft-continue" onClick={onContinue}>
            <span className="fb-draft-text">
              <strong>{t("feedback.draft.continue")}</strong>
              <small>{feedbackTitle({ message: draft.text || Object.values(draft.details).find((value) => value?.trim()) || "" }, "…")}</small>
            </span>
            <ChevronIcon />
          </button>
          <button type="button" className="fb-icon-button" data-nav data-testid="fb-draft-discard" aria-label={t("feedback.draft.discard")} onClick={onDiscard}>
            <TrashIcon />
          </button>
        </div>
      ) : null}
      <div className="fb-kinds" role="group" aria-label={t("feedback.title")}>
        {FEEDBACK_KINDS.map((kind) => (
          <button key={kind} type="button" className={`fb-kind fb-kind-${kind}`} data-nav data-testid={`fb-kind-${kind}`} data-autofocus={kind === "bug" ? "" : undefined} onClick={() => onKind(kind)}>
            <span className="fb-kind-icon">
              <KindIcon kind={kind} />
            </span>
            <span className="fb-kind-text">
              <strong>{t(`feedback.kind.${kind}` as Key)}</strong>
              <small>{t(`feedback.kind.${kind}.hint` as Key)}</small>
            </span>
            <ChevronIcon />
          </button>
        ))}
      </div>
      {hasMessages ? (
        <button type="button" className="fb-mine-link" data-nav data-testid="fb-mine" onClick={onMine}>
          <MessageIcon />
          <span className="fb-mine-text">{t("feedback.mine")}</span>
          {unread > 0 ? (
            <span className="fb-badge" data-testid="fb-unread" aria-label={t("feedback.unread", { count: unread })}>
              {unread}
            </span>
          ) : null}
          <ChevronIcon />
        </button>
      ) : null}
      <p className="fb-privacy">
        <ShieldIcon />
        <span>{t("feedback.privacy")}</span>
      </p>
    </div>
  );
}

interface SentProps {
  answerable: boolean;
  rejected: number;
  dropped: number;
  onMine: () => void;
  onAnother: () => void;
  onClose: () => void;
}
function SentScreen({ answerable, rejected, dropped, onMine, onAnother, onClose }: SentProps) {
  const t = useT();
  return (
    <div className="fb-body fb-sent" data-testid="fb-sent">
      <span className="fb-sent-mark" aria-hidden="true">
        <CheckIcon />
      </span>
      <h3 className="fb-sent-title" data-autofocus tabIndex={-1}>
        {t("feedback.sent.title")}
      </h3>
      <p className="fb-lead">{answerable ? t("feedback.sent.answerable") : t("feedback.sent.plain")}</p>
      {rejected > 0 ? <p className="fb-note">{t("feedback.sent.rejected", { count: rejected })}</p> : null}
      {dropped > 0 ? <p className="fb-note">{t("feedback.sent.dropped", { count: dropped })}</p> : null}
      <div className="fb-sent-actions">
        {answerable ? (
          <button type="button" className="fb-primary" data-nav data-testid="fb-sent-mine" onClick={onMine}>
            <MessageIcon />
            <span>{t("feedback.mine")}</span>
          </button>
        ) : null}
        <button type="button" className="fb-secondary" data-nav data-testid="fb-sent-another" onClick={onAnother}>
          {t("feedback.another")}
        </button>
        <button type="button" className="fb-secondary" data-nav data-testid="fb-sent-close" onClick={onClose}>
          {t("common.close")}
        </button>
      </div>
    </div>
  );
}

interface CaptureBarProps {
  counting: number | null;
  onNow: () => void;
  onLater: () => void;
  onCancel: () => void;
}
function CaptureBar({ counting, onNow, onLater, onCancel }: CaptureBarProps) {
  const t = useT();
  return (
    <div className="fb-capture-bar" data-feedback-skip role="group" aria-label={t("feedback.capture.title")} data-testid="fb-capture-bar">
      <p className="fb-capture-text" role="status" aria-live="polite">
        <ScreenshotIcon />
        <span>{counting !== null ? t("feedback.capture.counting", { seconds: counting }) : t("feedback.capture.lead")}</span>
      </p>
      <div className="fb-capture-actions">
        <button type="button" className="fb-primary" data-nav data-testid="fb-capture-now" onClick={onNow}>
          {t("feedback.capture.now")}
        </button>
        {counting === null ? (
          <button type="button" className="fb-secondary" data-nav data-testid="fb-capture-later" onClick={onLater}>
            {t("feedback.capture.later")}
          </button>
        ) : null}
        <button type="button" className="fb-secondary" data-nav data-testid="fb-capture-cancel" onClick={onCancel}>
          {t("common.cancel")}
        </button>
      </div>
    </div>
  );
}
function Shutter() {
  const t = useT();
  return (
    <div className="fb-shutter" data-feedback-skip role="status" data-testid="fb-shutter">
      <span className="spinner" />
      <span>{t("feedback.capture.taking")}</span>
    </div>
  );
}

function WhereScreen({ value, guessed, onPick }: { value: FeedbackArea; guessed: boolean; onPick: (area: FeedbackArea) => void }) {
  const t = useT();
  return (
    <div className="fb-body" data-testid="fb-where-screen">
      <p className="fb-lead">{t("feedback.whereLead")}</p>
      {guessed ? <p className="fb-note">{t("feedback.whereGuessNote", { place: t(`feedback.area.${value}` as Key) })}</p> : null}
      {FEEDBACK_AREA_GROUPS.map((group) => (
        <section key={group.id} className="fb-section" aria-labelledby={`fb-group-${group.id}`}>
          <h3 id={`fb-group-${group.id}`}>{t(`feedback.group.${group.id}` as Key)}</h3>
          <div className="fb-choice" role="radiogroup" aria-labelledby={`fb-group-${group.id}`}>
            {group.areas.map((area) => (
              <Chip key={area} selected={value === area} testId={`fb-area-${area}`} onClick={() => onPick(area)}>
                {t(`feedback.area.${area}` as Key)}
              </Chip>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

type Screen =
  | { name: "start" }
  | { name: "form" }
  | { name: "where" }
  | { name: "annotate"; id: string }
  | { name: "sent"; answerable: boolean; rejected: number; dropped: number }
  | { name: "mine" }
  | { name: "thread"; who: Who };

const initialScreen = (options: FeedbackOptions): Screen => (options.screen === "mine" ? { name: "mine" } : options.kind ? { name: "form" } : { name: "start" });

const guess = (options: FeedbackOptions, remote: boolean): { area: FeedbackArea; chosen: boolean } =>
  options.area ? { area: options.area, chosen: true } : { area: guessArea() ?? (remote ? "remote" : "unsure"), chosen: false };

const drawn = () =>
  Promise.race([
    new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    new Promise<void>((resolve) => setTimeout(resolve, 300)),
  ]);

const COUNTDOWN = 5;
const DRAFT_SAVE_MS = 600;

function keepInside(panel: HTMLElement, event: KeyboardEvent): void {
  const items = [...panel.querySelectorAll<HTMLElement>("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])")].filter((item) => !item.hasAttribute("disabled") && item.getClientRects().length > 0);
  const first = items[0];
  const last = items[items.length - 1];
  if (!first || !last) return void event.preventDefault();
  const at = document.activeElement;
  if (!panel.contains(at) || at === panel || (event.shiftKey ? at === first : at === last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

export interface HostProps {
  options: FeedbackOptions;
  onClose: () => void;
}

export function FeedbackHost({ options, onClose }: HostProps) {
  const t = useT();
  const account = useAccount();
  const signedIn = account.me !== null;
  const role = useMemo(() => roleOfThisPage(), []);
  const handHeld = useMemo(() => thisIsHandHeld(), []);
  const picturesHere = useMemo(() => handHeld || !(role === "tv" && !(typeof matchMedia === "function" && matchMedia("(pointer: fine)").matches)), [handHeld, role]);

  const start = useMemo(() => guess(options, role === "remote"), [options, role]);
  const [screen, setScreen] = useState<Screen>(() => initialScreen(options));
  const [form, setForm] = useState<FormState>(() => newForm(options.kind ?? "bug", start.area, start.chosen, options.text ?? ""));
  const [pieces, setPieces] = useState<Piece[]>([]);
  const piecesRef = useRef(pieces);
  piecesRef.current = pieces;
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [send, setSend] = useState<SendState>({ phase: "idle" });
  const [confirming, setConfirming] = useState(false);
  const [draft, setDraft] = useState(() => (options.kind || options.screen ? undefined : readDraft()));
  const [capture, setCapture] = useState<null | "ready" | "shooting" | number>(null);
  const captureRef = useRef(capture);
  captureRef.current = capture;
  const key = useRef(newKey());
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(typeof document === "undefined" ? null : document.activeElement);
  const sent = screen.name === "sent";
  const sentRef = useRef(sent);
  sentRef.current = sent;
  const formRef = useRef(form);
  formRef.current = form;

  useEffect(() => {
    document.documentElement.classList.add("fb-open");
    return () => document.documentElement.classList.remove("fb-open");
  }, []);
  useEffect(
    () => () => {
      piecesRef.current.forEach(release);
      const back = opener.current;
      if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true });
    },
    [],
  );
  useEffect(() => {
    if (readReceipts().length > 0 || signedIn) void refreshUnread(signedIn);
  }, [signedIn]);

  const go = useCallback((next: Screen) => {
    setConfirming(false);
    setScreen(next);
  }, []);

  const change = useCallback((patch: Partial<FormState>) => {
    setSend((now) => (now.phase === "failed" ? { phase: "idle" } : now));
    setForm((now) => ({ ...now, ...patch }));
  }, []);

  const needsToAsk = pieces.length > 0 && !sent;
  const close = useCallback(() => {
    if (needsToAsk && !confirming) return setConfirming(true);
    onClose();
  }, [needsToAsk, confirming, onClose]);

  const back = useCallback(() => {
    if (confirming) return setConfirming(false);
    if (captureRef.current !== null) return setCapture(null);
    switch (screen.name) {
      case "annotate":
      case "where":
        return go({ name: "form" });
      case "form":
        return go({ name: "start" });
      case "thread":
        return go({ name: "mine" });
      case "mine":
        return options.screen === "mine" ? close() : go({ name: "start" });
      default:
        return close();
    }
  }, [confirming, screen.name, options.screen, go, close]);
  useBackToClose(back);

  const opened = Boolean(options.kind || options.screen);
  const wroteDraft = useRef(false);
  const keepDraft = (now: FormState) => {
    if (opened && !writtenByThePerson(now, options.text ?? "")) return;
    wroteDraft.current = true;
    saveDraft(toDraft(now, Date.now()));
  };
  const keepDraftRef = useRef(keepDraft);
  keepDraftRef.current = keepDraft;
  useEffect(() => {
    if (sent) return;
    const timer = window.setTimeout(() => keepDraftRef.current(form), DRAFT_SAVE_MS);
    return () => window.clearTimeout(timer);
  }, [form, sent]);
  useEffect(
    () => () => {
      if (!sentRef.current) keepDraftRef.current(formRef.current);
    },
    [],
  );

  const addFiles = useCallback(
    async (files: File[], role: AddRole) => {
      setProblem(null);
      setBusy(true);
      let now = piecesRef.current;
      for (const file of files) {
        const added = await pieceFromFile(file, role, now);
        if (added.ok) {
          now = [...now, added.piece];
          piecesRef.current = now;
          setPieces(now);
        } else {
          setProblem(t(`feedback.pic.${added.reason}` as Key));
          if (added.reason === "full") break;
        }
      }
      setBusy(false);
    },
    [t],
  );

  const shoot = useCallback(async () => {
    setCapture("shooting");
    await drawn();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const result = await captureScreen();
    setCapture(null);
    if (!result.ok) {
      setProblem(t(result.reason === "timeout" ? "feedback.capture.timeout" : "feedback.capture.failed"));
      return;
    }
    const added = pieceFromFitted(result.fitted, `screen-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}.${result.fitted.mime === "image/png" ? "png" : "jpg"}`, piecesRef.current);
    if (!added.ok) {
      setProblem(t(`feedback.pic.${added.reason}` as Key));
      return;
    }
    const next = [...piecesRef.current, added.piece];
    piecesRef.current = next;
    setPieces(next);
    go({ name: "annotate", id: added.piece.id });
  }, [go, t]);

  useEffect(() => {
    if (typeof capture !== "number") return;
    const timer = window.setTimeout(() => (capture <= 1 ? void shoot() : setCapture(capture - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [capture, shoot]);

  const updatePiece = (id: string, patch: Partial<Piece>) => setPieces((all) => all.map((piece) => (piece.id === id ? { ...piece, ...patch } : piece)));
  const removePiece = (id: string) => {
    const gone = piecesRef.current.find((piece) => piece.id === id);
    if (gone) release(gone);
    setPieces((all) => all.filter((piece) => piece.id !== id));
  };

  const submit = async () => {
    if (send.phase === "sending") return;
    setSend({ phase: "sending", waking: false });
    const { attachments, dropped } = await toAttachments(piecesRef.current);
    const payload = buildPayload(formRef.current, key.current, attachments, collectContext(formRef.current.include, { signedIn }));
    const result = await sendReport(payload, () => setSend((now) => (now.phase === "sending" ? { phase: "sending", waking: true } : now)));
    if (!result.ok) return setSend({ phase: "failed", reason: result.reason, ...(result.retryAfter ? { retryAfter: result.retryAfter } : {}) });
    keepReceipt(payload, result.id, feedbackTitle({ message: payload.message }, t(`feedback.kind.${payload.kind}` as Key)));
    if (!opened || wroteDraft.current) clearDraft();
    setDraft(undefined);
    piecesRef.current.forEach(release);
    piecesRef.current = [];
    setPieces([]);
    key.current = newKey();
    setForm(newForm("bug", start.area, false));
    setSend({ phase: "idle" });
    go({ name: "sent", answerable: payload.answer, rejected: result.rejected.length, dropped });
    if (payload.answer) void refreshUnread(signedIn, true);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (captureRef.current !== null) return;
    event.stopPropagation();
    if (event.altKey || event.ctrlKey || event.metaKey || !panel.current) return;
    if (event.key === "Tab") return keepInside(panel.current, event.nativeEvent);
    const action = actionForKey(event);
    const target = event.target as HTMLElement;
    if (action === "back") {
      event.preventDefault();
      return back();
    }
    if (action === "up" || action === "down" || action === "left" || action === "right") {
      if (target.tagName === "TEXTAREA" && (action === "up" || action === "down")) {
        const area = target as HTMLTextAreaElement;
        const before = [area.selectionStart, area.selectionEnd];
        requestAnimationFrame(() => {
          if (document.activeElement === area && area.selectionStart === before[0] && area.selectionEnd === before[1] && panel.current) moveFocus(panel.current, action as Direction);
        });
        return;
      }
      if (moveFocus(panel.current, action)) event.preventDefault();
    } else if (action === "select" && panel.current) {
      const items = navItems(panel.current);
      if (items.length > 0 && !items.includes(document.activeElement as HTMLElement) && !isEditable(target)) {
        items[0]!.focus();
        event.preventDefault();
      }
    }
  };

  useEffect(() => {
    const catchStray = (event: KeyboardEvent) => {
      if (captureRef.current !== null || event.altKey || event.ctrlKey || event.metaKey) return;
      const inside = root.current;
      if (!inside || (event.target instanceof Node && inside.contains(event.target)) || actionForKey(event) === null) return;
      event.stopPropagation();
      event.preventDefault();
      if (event.type === "keydown") (panel.current && (navItems(panel.current)[0] ?? panel.current))?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", catchStray, true);
    window.addEventListener("keyup", catchStray, true);
    return () => {
      window.removeEventListener("keydown", catchStray, true);
      window.removeEventListener("keyup", catchStray, true);
    };
  }, []);
  useEffect(() => {
    if (capture === null) return;
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && capture !== "shooting" && (event.preventDefault(), setCapture(null));
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [capture]);

  const where = `${screen.name}${screen.name === "annotate" ? screen.id : ""}${confirming}${capture === null}`;
  useEffect(() => {
    const inside = panel.current;
    if (!inside || capture !== null) return;
    (inside.querySelector<HTMLElement>(".fb-body") ?? inside).scrollTo?.(0, 0);
    const wanted = inside.querySelector<HTMLElement>("[data-autofocus]") ?? navItems(inside)[0];
    const typed = wanted && (wanted.tagName === "TEXTAREA" || wanted.tagName === "INPUT");
    (wanted && !(typed && handHeld) ? wanted : inside).focus({ preventScroll: true });
  }, [where]); // eslint-disable-line react-hooks/exhaustive-deps

  const marking = screen.name === "annotate" ? pieces.find((piece) => piece.id === screen.id) : undefined;
  const title =
    screen.name === "form"
      ? t(`feedback.kind.${form.kind}` as Key)
      : screen.name === "where"
        ? t("feedback.where")
        : screen.name === "mine" || screen.name === "thread"
          ? t("feedback.mine")
          : screen.name === "sent"
            ? t("feedback.sent.heading")
            : t("feedback.title");
  const hasBack = screen.name !== "start" && screen.name !== "sent";

  const pick = (kind: FeedbackKind) => {
    change({ kind });
    go({ name: "form" });
  };

  return (
    <div
      ref={root}
      className={`fb-root${role === "tv" ? " is-tv" : ""}${capture !== null ? " is-capturing" : ""}`}
      data-feedback-skip
      data-testid="feedback"
      role="dialog"
      aria-modal="true"
      aria-labelledby="fb-title"
      onKeyDown={onKeyDown}
      onPaste={(event) => {
        const files = [...event.clipboardData.files];
        if (files.length === 0 || !picturesHere || screen.name !== "form") return;
        event.preventDefault();
        void addFiles(files, "screenshot");
      }}
      onDragOver={(event) => picturesHere && screen.name === "form" && event.dataTransfer.types.includes("Files") && event.preventDefault()}
      onDrop={(event) => {
        if (!picturesHere || screen.name !== "form") return;
        event.preventDefault();
        void addFiles([...event.dataTransfer.files], "screenshot");
      }}
    >
      <div className="fb-scrim" onClick={close} aria-hidden="true" />
      <div className={`fb-panel${screen.name === "annotate" ? " is-marking" : ""}`} ref={panel} tabIndex={-1}>
        {marking ? (
          <Annotator
            piece={marking}
            onCancel={() => go({ name: "form" })}
            onDone={(shapes) => {
              setBusy(true);
              go({ name: "form" });
              void withMarks(marking, shapes).then((next) => {
                updatePiece(marking.id, next);
                setBusy(false);
              });
            }}
          />
        ) : (
          <>
            <header className="fb-head">
              {hasBack ? (
                <button type="button" className="fb-icon-button" data-nav data-testid="fb-back" aria-label={t("common.back")} onClick={back}>
                  <ChevronIcon className="fb-flip" />
                </button>
              ) : (
                <span className="fb-head-space" />
              )}
              <h2 id="fb-title">{title}</h2>
              <button type="button" className="fb-icon-button" data-nav data-testid="fb-close" aria-label={t("common.close")} onClick={close}>
                <CloseIcon />
              </button>
            </header>
            {screen.name === "start" ? (
              <StartScreen
                onKind={pick}
                draft={draft}
                onContinue={() => {
                  if (draft) setForm(fromDraft(draft));
                  setDraft(undefined);
                  go({ name: "form" });
                }}
                onDiscard={() => {
                  clearDraft();
                  setDraft(undefined);
                }}
                hasMessages={signedIn || readReceipts().length > 0}
                onMine={() => go({ name: "mine" })}
              />
            ) : null}
            {screen.name === "form" ? (
              <FormScreen
                form={form}
                onChange={change}
                pieces={pieces}
                pictures={{
                  available: picturesHere,
                  camera: handHeld,
                  paste: !handHeld,
                  busy,
                  problem,
                  onCapture: () => {
                    setProblem(null);
                    setCapture("ready");
                  },
                  onFiles: (files, how) => void addFiles(files, how),
                  onMark: (id) => go({ name: "annotate", id }),
                  onRemove: removePiece,
                  onNote: (id, note) => updatePiece(id, { note }),
                }}
                send={send}
                onSend={() => void submit()}
                onWhere={() => go({ name: "where" })}
                signedIn={signedIn}
                tv={role === "tv"}
              />
            ) : null}
            {screen.name === "where" ? (
              <WhereScreen
                value={form.area}
                guessed={!form.areaChosen}
                onPick={(area) => {
                  change({ area, areaChosen: true });
                  go({ name: "form" });
                }}
              />
            ) : null}
            {screen.name === "sent" ? (
              <SentScreen answerable={screen.answerable} rejected={screen.rejected} dropped={screen.dropped} onMine={() => go({ name: "mine" })} onAnother={() => go({ name: "start" })} onClose={onClose} />
            ) : null}
            {screen.name === "mine" ? <MineScreen signedIn={signedIn} onOpen={(who) => go({ name: "thread", who })} onNew={() => go({ name: "start" })} /> : null}
            {screen.name === "thread" ? <ThreadScreen who={screen.who} signedIn={signedIn} tv={role === "tv"} /> : null}
            {confirming ? (
              <div className="fb-confirm" role="alertdialog" aria-modal="true" aria-labelledby="fb-confirm-title" data-testid="fb-confirm">
                <div className="fb-confirm-box">
                  <h3 id="fb-confirm-title">{t("feedback.leave.title")}</h3>
                  <p>{t("feedback.leave.text", { count: pieces.length })}</p>
                  <div className="fb-confirm-actions">
                    <button type="button" className="fb-primary" data-nav data-autofocus data-testid="fb-leave-stay" onClick={() => setConfirming(false)}>
                      {t("feedback.leave.stay")}
                    </button>
                    <button type="button" className="fb-secondary" data-nav data-testid="fb-leave-go" onClick={onClose}>
                      {t("feedback.leave.go")}
                    </button>
                  </div>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>
      {capture !== null && capture !== "shooting" ? (
        <CaptureBar counting={typeof capture === "number" ? capture : null} onNow={() => void shoot()} onLater={() => setCapture(COUNTDOWN)} onCancel={() => setCapture(null)} />
      ) : null}
      {capture === "shooting" ? <Shutter /> : null}
    </div>
  );
}
