import assert from "node:assert/strict";
import test from "node:test";
import type { ReactElement } from "react";

import { LeftRail, type RailRunningItem } from "../LeftRail";
import { RailDrawer, staysInDrawer } from "../RailDrawer";

type RailProps = Parameters<typeof LeftRail>[0];

/** A rail whose every act is written down in the order it happens. */
function rail(drawer: boolean): { element: ReactElement; acts: string[] } {
  const acts: string[] = [];
  const does =
    (name: string) =>
    (...args: unknown[]) =>
      void acts.push([name, ...args.filter((arg) => typeof arg === "string")].join(" "));
  const element = LeftRail({
    variant: "sessions",
    collapsed: true,
    drawer: drawer ? { open: true, onClose: does("close") } : undefined,
    vaultStatus: {} as RailProps["vaultStatus"],
    hostCount: 0,
    activeTunnelCount: 0,
    runningItems: [],
    hosts: [],
    activeNav: null,
    onNav: does("nav"),
    onGoHome: does("home"),
    onOpenVault: does("vault"),
    onSettings: does("settings"),
    onOpenRunning: does("open"),
    onCloseSession: does("end"),
    onNewSession: does("new"),
  });
  return { element, acts };
}

test("in a wide window the rail stands in the layout and closes nothing", () => {
  const { element, acts } = rail(false);
  assert.notEqual(element.type, RailDrawer);
  const props = element.props as RailProps;
  assert.equal(props.collapsed, true);
  props.onNav("hosts");
  assert.deepEqual(acts, ["nav hosts"]);
});

test("in a narrow window the rail is a drawer with its labels", () => {
  const { element } = rail(true);
  assert.equal(element.type, RailDrawer);
  const inside = (element.props as { children: ReactElement<RailProps> }).children;
  assert.equal(inside.props.collapsed, false);
});

test("whatever is chosen in the drawer closes it, after the choice was made", () => {
  const { element, acts } = rail(true);
  const { props } = (element.props as { children: ReactElement<RailProps> }).children;
  props.onNav("files");
  props.onGoHome();
  props.onOpenVault();
  props.onSettings();
  props.onOpenRunning({} as RailRunningItem);
  props.onNewSession?.();
  assert.deepEqual(acts, [
    "nav files", "close",
    "home", "close",
    "vault", "close",
    "settings", "close",
    "open", "close",
    "new", "close",
  ]);
});

test("ending a session leaves the drawer open for the next one", () => {
  const { element, acts } = rail(true);
  const { props } = (element.props as { children: ReactElement<RailProps> }).children;
  props.onCloseSession?.("s1");
  assert.deepEqual(acts, ["end s1"]);
});

test("a command whose result is under the drawer closes it", () => {
  for (const id of ["edit.copy", "edit.paste", "view.text_bigger", "view.toggle_sidebar"]) {
    assert.ok(staysInDrawer(id), id);
  }
  for (const id of [
    "file.new_local",
    "file.new_terminal",
    "file.close_tab",
    "terminal.find",
    "terminal.assist",
    "view.split_right",
    "view.launcher",
    "go.next_tab",
  ]) {
    assert.ok(!staysInDrawer(id), id);
  }
});
