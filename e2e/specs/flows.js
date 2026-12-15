// The main flows of the real window: create and unlock a vault, add a host,
// open a local tab and an SSH tab, run a command block, copy it, re-run it,
// and lock. What each step checks is the thing a person would see.

import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PASSWORD = "e2e-vault-password";
const MARK = "e2e-hello";
const HOST = "e2e-host";

const here = path.dirname(fileURLToPath(import.meta.url));

async function labeled(name) {
  const input = await $(`//label[contains(normalize-space(.), ${xpathLiteral(name)})]//input`);
  await input.waitForExist({ timeout: 20_000 });
  return input;
}

// WebKit's WebDriver delivers a modified chord as separate keys, and the editor
// drops the repeat, so a chord is one keydown with its modifiers set.
async function press(key, code, mods = []) {
  await browser.execute(
    (key, code, mods) => {
      const prompt = document.querySelector("textarea[data-tethra-prompt-input]");
      const active = document.activeElement;
      const inOverlay = active instanceof HTMLElement && active.closest(".tethra-block-overlay-root");
      const target = inOverlay ? active : prompt;
      window.getSelection()?.removeAllRanges();
      if (prompt instanceof HTMLTextAreaElement && prompt.selectionStart !== prompt.selectionEnd) {
        const at = prompt.selectionStart;
        prompt.setSelectionRange(at, at);
      }
      target?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          code,
          bubbles: true,
          cancelable: true,
          ctrlKey: mods.includes("Control"),
          shiftKey: mods.includes("Shift"),
        }),
      );
    },
    key,
    code,
    mods,
  );
}

function xpathLiteral(text) {
  if (!text.includes('"')) return `"${text}"`;
  return `concat('${text.replace(/'/g, `', "'", '`)}')`;
}

async function clickText(text) {
  const button = await $(`button=${text}`);
  await button.waitForClickable({ timeout: 20_000 });
  await button.click();
}

describe("the real app", () => {
  it("creates a vault, locks it, and unlocks it", async () => {
    const password = await $("input[name='vault-password']");
    await password.waitForExist({ timeout: 30_000 });
    await password.setValue(PASSWORD);
    await (await labeled("Confirm password")).setValue(PASSWORD);
    const recovery = await $("input[type='checkbox']");
    if (await recovery.isSelected()) await recovery.click();
    await clickText("Create vault");
    await (await $("button=Local terminal")).waitForExist({ timeout: 60_000 });

    await (await $("[aria-label='Lock vault']")).click();
    const unlock = await $("input[name='vault-password']");
    await unlock.waitForExist({ timeout: 20_000 });
    await unlock.setValue(PASSWORD);
    await clickText("Unlock");
    await (await $("button=Local terminal")).waitForExist({ timeout: 30_000 });
  });

  it("adds a host that this machine's sshd will accept", async () => {
    await clickText("Add host manually");
    await (await labeled("Label")).setValue(HOST);
    await (await labeled("Hostname")).setValue("127.0.0.1");
    await (await labeled("Port")).setValue("2222");
    await (await labeled("Username")).setValue(userInfo().username);
    await clickText("None");
    await clickText("Create host");
    await (await $("[data-tethra-host-card]")).waitForExist({ timeout: 20_000 });
  });

  it("opens a local tab, runs a command, copies its output, and re-runs it", async () => {
    await clickText("Local terminal");
    const prompt = () => $("textarea[data-tethra-prompt-input]");
    await browser.waitUntil(
      async () => {
        const box = await prompt();
        return (await box.isExisting()) && !(await box.getProperty("readOnly"));
      },
      { timeout: 30_000, timeoutMsg: "the local prompt never took keys" },
    );
    // The line is drawn in .tin-layer. The textarea stays empty: its key
    // handler prevents the browser from writing the character itself.
    await (await prompt()).click();
    // One press at a time. A second identical key in the same action arrives
    // as a repeat, and the editor drops it, so "hello" would lose an l.
    for (const ch of `echo ${MARK}`) {
      await browser.keys(ch);
      await browser.pause(30);
    }
    const layer = () => $(".tin-layer");
    try {
      await browser.waitUntil(async () => (await (await layer()).getText()).includes(MARK), {
        timeout: 10_000,
      });
    } catch (error) {
      const seen = await (await layer()).getText().catch(() => "");
      const page = (await $("body").getText()).slice(0, 800);
      throw new Error(`the command never landed on the line\nlayer=${JSON.stringify(seen)}\npage=${page}\n${error}`);
    }
    await browser.keys("Enter");

    // The output is drawn on a canvas. The command's name is in the block.
    await browser.waitUntil(async () => (await $("body").getText()).includes(`echo ${MARK}`), {
      timeout: 30_000,
      timeoutMsg: "the command never became a block",
    });

    // On Linux the block keys are Control+Shift. Up chooses the command and
    // C copies it. Enter on the chosen block puts that command back on the line.
    await (await prompt()).click();
    await press("ArrowUp", "ArrowUp", ["Control", "Shift"]);
    await press("c", "KeyC", ["Control", "Shift"]);
    try {
      await browser.waitUntil(
        async () => {
          const said = await browser.execute(() =>
            [...document.querySelectorAll("[data-notice-key]")].map((el) => el.textContent ?? "").join("\n"),
          );
          return said.includes("Copied");
        },
        { timeout: 10_000 },
      );
    } catch (error) {
      const said = await browser.execute(() =>
        [...document.querySelectorAll("[data-notice-key]")].map((el) => el.textContent ?? "").join("\n"),
      );
      throw new Error(`copy did not say what it copied (${said || "no notice"})\n${error}`);
    }

    // Enter on the chosen block puts that command back on the line.
    await press("Enter", "Enter");
    await browser.waitUntil(
      async () => {
        const lines = await browser.execute(() =>
          [...document.querySelectorAll(".tin-layer")].map((el) => el.textContent ?? "").join("\n"),
        );
        return lines.includes(`echo ${MARK}`);
      },
      { timeout: 10_000, timeoutMsg: "re-run did not put the command back on the line" },
    );
  });

  it("opens an SSH tab to the host it just added", async () => {
    await (await $("[aria-label='Home']")).click();
    const card = await $("[data-tethra-host-card]");
    await card.waitForExist({ timeout: 20_000 });
    // The card is a div. A pointer click lands on the buttons that appear
    // over it, so Enter on the card itself is what opens the host.
    await browser.execute(() => {
      const host = document.querySelector("[data-tethra-host-card]");
      if (!(host instanceof HTMLElement)) return;
      host.focus();
      host.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    const trust = await $("button=Trust and connect");
    await trust.waitForExist({ timeout: 30_000 });
    await trust.click();
    const box = await $("textarea[data-tethra-prompt-input]");
    await box.waitForExist({ timeout: 40_000 });
    await browser.waitUntil(
      async () => !(await box.getProperty("readOnly")),
      { timeout: 40_000, timeoutMsg: "the SSH prompt never took keys" },
    );
  });

  it("locks again", async () => {
    await (await $("[aria-label='Lock vault']")).click();
    await (await $("button=Unlock")).waitForExist({ timeout: 20_000 });
    const home = readFileSync(path.join(here, "..", "..", "target", "dev", "e2e-home.txt"), "utf8").trim();
    if (!home.startsWith(path.sep)) throw new Error("the vault was not kept in the throwaway home");
  });
});
