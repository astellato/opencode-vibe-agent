// What the harness owes the file that uses it (CONTRIBUTING "Tests and the fake runtime").
//
// Every case drives a real contained child, and `running()` counts the process registry the
// whole run shares. A case that throws before its own `h.dispose()` — the failure mode of
// every assertion about a turn — used to leave its children there and fail every later
// `running()` assertion in the run, so one honest failure read as all of them. The net is the
// `afterEach` in `./lib/harness-net.ts` that `bunfig.toml` preloads, and these two cases are
// what say it is one: the first proves a case still sees its own children while it runs, the
// second proves the next case starts from none.

import { describe, expect, test } from "bun:test"
import { running } from "../src/runtime/process.ts"
import { driveTurn, harness, text, userPrompt } from "./lib/harness.ts"

describe("the harness's cleanup net", () => {
  // What the file started with, so the pair states a delta and not an absolute: the run's
  // registry is shared, and only what these cases add is theirs to account for.
  let before = 0

  test("a case that never disposes still sees the child it started", async () => {
    before = running()
    const h = harness({ turns: [[{ text: "a" }]] })
    expect(text(await driveTurn(h.sessions, { prompt: userPrompt("one") }))).toBe("a")
    // Deliberately not disposed: the next case reads what `afterEach` did with it.
    expect(running()).toBe(before + 1)
  })

  test("the next case starts from no child at all", () => {
    expect(running()).toBe(before)
  })
})
