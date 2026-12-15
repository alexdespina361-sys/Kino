import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { loadLanguage, setLanguage } from "../i18n";
import { TvKeyboardButton, TvKeyboardModal } from "./TvKeyboard";

afterEach(async () => {
  await loadLanguage("en");
  setLanguage("en", false);
});

describe("the TV on-screen keyboard trigger and modal", () => {
  it("renders a keyboard icon trigger button with the configured testId and aria-label", () => {
    const html = renderToStaticMarkup(
      createElement(TvKeyboardButton, {
        label: "Email",
        value: "",
        onChange: () => {},
        mode: "email",
        testId: "auth-email-kbd",
      }),
    );
    expect(html).toContain('data-testid="auth-email-kbd"');
    expect(html).toContain('data-nav="true"');
    expect(html).toContain("<svg");
  });

  it("renders the modal for text mode with controls, preview, count, and Romanian diacritics when language is ro", async () => {
    await loadLanguage("ro");
    setLanguage("ro", false);
    const html = renderToStaticMarkup(
      createElement(TvKeyboardModal, {
        label: "Mesaj",
        value: "salut",
        onChange: () => {},
        onClose: () => {},
        mode: "text",
        maxLength: 500,
      }),
    );
    expect(html).toContain('data-testid="tv-keyboard"');
    expect(html).toContain("5/500");
    expect(html).toContain("salut");
    for (const id of ["tv-kbd-close", "tv-kbd-mode", "tv-kbd-shift", "tv-kbd-space", "tv-kbd-backspace", "tv-kbd-clear", "tv-kbd-done"]) {
      expect(html, id).toContain(`data-testid="${id}"`);
    }
    for (const char of ["ă", "â", "î", "ș", "ț"]) {
      expect(html, char).toContain(`data-testid="tv-kbd-key-${char}"`);
    }
  });

  it("masks password values, includes reveal toggle, and omits diacritics/space in email and code modes", async () => {
    await loadLanguage("ro");
    setLanguage("ro", false);
    const pwd = renderToStaticMarkup(
      createElement(TvKeyboardModal, {
        label: "Password",
        value: "secret",
        onChange: () => {},
        onClose: () => {},
        mode: "password",
      }),
    );
    expect(pwd).not.toContain(">secret<");
    expect(pwd).toContain("••••••");
    expect(pwd).toContain('data-testid="tv-kbd-reveal"');

    const code = renderToStaticMarkup(
      createElement(TvKeyboardModal, {
        label: "Code",
        value: "AB",
        onChange: () => {},
        onClose: () => {},
        mode: "code",
        maxLength: 9,
      }),
    );
    expect(code).not.toContain('data-testid="tv-kbd-mode"');
    expect(code).not.toContain('data-testid="tv-kbd-shift"');
    expect(code).not.toContain('data-testid="tv-kbd-space"');
    expect(code).toContain('data-testid="tv-kbd-key-Q"');

    const email = renderToStaticMarkup(
      createElement(TvKeyboardModal, {
        label: "Email",
        value: "",
        onChange: () => {},
        onClose: () => {},
        mode: "email",
      }),
    );
    expect(email).toContain('data-testid="tv-kbd-key-@"');
    expect(email).not.toContain('data-testid="tv-kbd-key-ă"');
  });
});
