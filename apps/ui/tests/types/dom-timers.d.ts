// The tests project loads Node's types next to the DOM's, so that test files
// can use node:test, node:assert, node:fs, Buffer and process. Node declares
// setTimeout and setInterval again, returning a Timeout object; the DOM
// declares them returning a number, and application modules are written
// against the DOM. Without this file, a module with
//
//   const timer: number = setTimeout(tick, 100);
//
// would pass in the app project and fail here, in whichever test file first
// imported it.
//
// Declarations merged later are tried first during overload resolution. This
// file references Node's types, so it is merged after them, and the DOM
// signatures below win: an application module type-checks in the tests project
// exactly as it does in the app project. (A test that wants Node's own Timeout,
// for unref() say, imports setTimeout from "node:timers".)
//
// apps/ui/tests/unit/harness.test.ts fails to type-check if this stops working.

/// <reference types="node" />

export {};

declare global {
  function setTimeout(handler: TimerHandler, timeout?: number, ...arguments: any[]): number;
  function setInterval(handler: TimerHandler, timeout?: number, ...arguments: any[]): number;
}
