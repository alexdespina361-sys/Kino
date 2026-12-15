import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useLanguage, useT } from "../i18n";
import { BackspaceIcon, CheckIcon, CloseIcon, EyeIcon, EyeOffIcon, KeyboardIcon } from "../shared/icons";
import { moveFocus, navItems, useBackFirst } from "./dpad";
import { actionForKey } from "./keys";

export type TvKeyboardMode = "text" | "email" | "password" | "code" | "tag";

export interface TvKeyboardProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit?: (() => void) | undefined;
  mode?: TvKeyboardMode;
  maxLength?: number | undefined;
  format?: ((raw: string) => string) | undefined;
  placeholder?: string | undefined;
  testId?: string | undefined;
  buttonClassName?: string | undefined;
}

const LETTER_ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"] as const;
const CODE_ROWS = ["1234567890", "QWERTYUIOP", "ASDFGHJKL", "ZXCVBNM"] as const;
const SYMBOL_ROWS = [
  "1234567890",
  "@#$_&-+()/",
  "*\"':;!?.,=",
  "%~^[]{}<>\\",
] as const;

const MODE_EXTRAS: Readonly<Record<Exclude<TvKeyboardMode, "code">, readonly string[]>> = {
  text: [".", ",", "!", "?"],
  email: ["@", ".", "_", "-"],
  password: ["!", "@", "_", "-"],
  tag: ["#", ".", "_"],
};

const DIACRITICS: Partial<Record<string, readonly string[]>> = {
  ro: [..."ăâîșț"],
  it: [..."àèéìòù"],
};

function applyValue(next: string, maxLength?: number, format?: (raw: string) => string): string {
  const formatted = format ? format(next) : next;
  return maxLength !== undefined ? formatted.slice(0, maxLength) : formatted;
}

export function TvKeyboardModal({
  label,
  value,
  onChange,
  onSubmit,
  onClose,
  mode = "text",
  maxLength,
  format,
  placeholder,
}: TvKeyboardProps & { onClose: () => void }) {
  const t = useT();
  const language = useLanguage();
  const headingId = useId();
  const modalRef = useRef<HTMLDivElement>(null);
  const valueRef = useRef(value);
  valueRef.current = value;

  const [upper, setUpper] = useState(mode === "code");
  const [symbols, setSymbols] = useState(false);
  const [revealed, setRevealed] = useState(false);

  const finish = useCallback(() => {
    onClose();
    onSubmit?.();
  }, [onClose, onSubmit]);

  useBackFirst(onClose);

  useEffect(() => {
    const node = modalRef.current;
    if (!node) return;
    (node.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)") ?? navItems(node)[0])?.focus({ preventScroll: true });
  }, []);

  const pushChar = useCallback(
    (char: string) => {
      const current = valueRef.current;
      if (maxLength !== undefined && !format && current.length >= maxLength) return;
      const next = applyValue(current + char, maxLength, format);
      onChange(next);
    },
    [onChange, maxLength, format],
  );

  const backspace = useCallback(() => {
    const chars = Array.from(valueRef.current);
    if (chars.length === 0) return;
    chars.pop();
    onChange(applyValue(chars.join(""), maxLength, format));
  }, [onChange, maxLength, format]);

  const clear = useCallback(() => {
    onChange("");
  }, [onChange]);

  useEffect(() => {
    const onCaptureKey = (event: KeyboardEvent) => {
      const root = modalRef.current;
      if (!root) return;
      if (event.key === "Tab") {
        const focusables = [...root.querySelectorAll<HTMLElement>("button:not(:disabled)")].filter((el) => el.getClientRects().length > 0);
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (!first || !last) return;
        const active = document.activeElement;
        if (!root.contains(active) || (event.shiftKey ? active === first : active === last)) {
          event.preventDefault();
          event.stopPropagation();
          (event.shiftKey ? last : first).focus({ preventScroll: true });
        }
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === "Delete") {
        event.preventDefault();
        event.stopPropagation();
        backspace();
        return;
      }
      const action = actionForKey({ key: event.key, keyCode: event.keyCode, target: null });
      if (action === "up" || action === "down" || action === "left" || action === "right") {
        event.preventDefault();
        event.stopImmediatePropagation();
        event.stopPropagation();
        moveFocus(root, action);
        return;
      }
      if (action === "select" && !root.contains(document.activeElement)) {
        event.preventDefault();
        event.stopPropagation();
        navItems(root)[0]?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onCaptureKey, true);
    return () => window.removeEventListener("keydown", onCaptureKey, true);
  }, [backspace]);

  const isCode = mode === "code";
  const cased = (char: string) => (isCode || upper ? char.toLocaleUpperCase(language) : char);
  const localLetters = !isCode && !symbols && mode !== "email" ? (DIACRITICS[language] ?? []) : [];
  const rows: string[][] = isCode
    ? CODE_ROWS.map((row) => [...row])
    : symbols
      ? SYMBOL_ROWS.map((row) => [...row])
      : [
          ...LETTER_ROWS.map((row) => [...row].map(cased)),
          [...localLetters.map(cased), ...MODE_EXTRAS[mode]],
        ].filter((row) => row.length > 0);

  const shownValue = mode === "password" && !revealed ? "•".repeat(Array.from(value).length) : value;
  const charsCount = Array.from(value).length;

  return (
    <div
      className="tv-kbd-overlay"
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
      data-testid="tv-keyboard"
      onClick={(event) => event.target === event.currentTarget && onClose()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="tv-kbd-card">
        <div className="tv-kbd-head">
          <h2 id={headingId} className="tv-kbd-title">
            {label}
          </h2>
          {maxLength !== undefined && (
            <span className="tv-kbd-count" aria-hidden="true">
              {charsCount}/{maxLength}
            </span>
          )}
          {mode === "password" && (
            <button
              type="button"
              className="tv-key tv-kbd-mini"
              aria-pressed={revealed}
              aria-label={t(revealed ? "auth.hidePassword" : "auth.showPassword")}
              title={t(revealed ? "auth.hidePassword" : "auth.showPassword")}
              onClick={() => setRevealed((was) => !was)}
              data-nav
              data-testid="tv-kbd-reveal"
            >
              {revealed ? <EyeOffIcon /> : <EyeIcon />}
            </button>
          )}
          <button
            type="button"
            className="tv-key tv-kbd-mini"
            aria-label={t("common.close")}
            title={t("common.close")}
            onClick={onClose}
            data-nav
            data-testid="tv-kbd-close"
          >
            <CloseIcon />
          </button>
        </div>

        <div className="tv-kbd-preview" data-testid="tv-keyboard-value" aria-live="polite">
          {shownValue ? <span>{shownValue}</span> : <span className="tv-kbd-placeholder">{placeholder || label}</span>}
          <span className="tv-kbd-caret" aria-hidden="true" />
        </div>

        <div className="tv-kbd-rows" role="group" aria-label={t("tv.keyboard")}>
          {rows.map((row, rowIndex) => (
            <div className="tv-kbd-row" key={rowIndex}>
              {row.map((key, colIndex) => (
                <button
                  key={`${rowIndex}:${key}`}
                  type="button"
                  className="tv-key tv-kbd-char"
                  onClick={() => pushChar(key)}
                  data-nav
                  {...(rowIndex === 0 && colIndex === 0 ? { "data-autofocus": true } : {})}
                  data-testid={`tv-kbd-key-${key}`}
                >
                  {key}
                </button>
              ))}
            </div>
          ))}
        </div>

        <div className="tv-kbd-actions">
          {!isCode && (
            <button
              type="button"
              className="tv-key tv-kbd-fn"
              aria-pressed={symbols}
              onClick={() => setSymbols((was) => !was)}
              data-nav
              data-testid="tv-kbd-mode"
            >
              {t(symbols ? "tv.kbdLetters" : "tv.kbdSymbols")}
            </button>
          )}
          {!isCode && !symbols && (
            <button
              type="button"
              className="tv-key tv-kbd-fn"
              aria-pressed={upper}
              onClick={() => setUpper((was) => !was)}
              data-nav
              data-testid="tv-kbd-shift"
            >
              {t("tv.kbdShift")}
            </button>
          )}
          {mode !== "code" && mode !== "email" && (
            <button type="button" className="tv-key tv-kbd-fn tv-kbd-space" onClick={() => pushChar(" ")} data-nav data-testid="tv-kbd-space">
              {t("tv.space")}
            </button>
          )}
          <button type="button" className="tv-key tv-kbd-fn" onClick={backspace} data-nav data-testid="tv-kbd-backspace">
            <BackspaceIcon /> {t("tv.delete")}
          </button>
          <button type="button" className="tv-key tv-kbd-fn" onClick={clear} data-nav data-testid="tv-kbd-clear">
            {t("tv.clear")}
          </button>
          <button type="button" className="tv-action tv-action-primary tv-kbd-done" onClick={finish} data-nav data-testid="tv-kbd-done">
            <CheckIcon /> {t("common.done")}
          </button>
        </div>
      </div>
    </div>
  );
}

export function TvKeyboardButton(props: TvKeyboardProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);

  const openKeyboard = () => {
    restoreRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : buttonRef.current;
    setOpen(true);
  };

  const closeKeyboard = useCallback(() => {
    setOpen(false);
    const target = restoreRef.current?.isConnected ? restoreRef.current : buttonRef.current;
    restoreRef.current = null;
    queueMicrotask(() => {
      if (target?.isConnected) target.focus({ preventScroll: true });
    });
  }, []);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={props.buttonClassName ?? "tv-kbd-btn"}
        onClick={openKeyboard}
        aria-label={t("tv.openKeyboard")}
        title={t("tv.openKeyboard")}
        data-nav
        data-testid={props.testId ?? "tv-open-keyboard"}
      >
        <KeyboardIcon />
      </button>
      {open && <TvKeyboardModal {...props} onClose={closeKeyboard} />}
    </>
  );
}
