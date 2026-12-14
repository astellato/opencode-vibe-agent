// Removes one finished run's temp root (CONTRIBUTING "Tests and the fake runtime").
//
// `bun test` runs no `process.on("exit")` listener, so the suite cannot remove its own
// root; this janitor is started detached by the preload and removes the root once the
// run's pid is gone. That covers a run that ended normally and one killed from outside
// (observed: a `taskkill` on the run left no root a second later). A run whose own parent
// kills it, tree included, can take this process with it; that root waits for the next
// run's sweep instead, which `test/temp-root.test.ts` pins.
//
// It removes exactly the one path it was given, and gives up after the cap: a root that
// outlives the janitor is the next run's sweep, never this process's guess.

import { rmWithRetry } from "../../src/temp.ts"

const [root, pidText, capText] = process.argv.slice(2)
const watched = Number(pidText)
const cap = Number(capText)
const started = Date.now()

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === "EPERM"
  }
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

if (root !== undefined && Number.isInteger(watched) && Number.isInteger(cap)) {
  while (alive(watched) && Date.now() - started < cap) sleep(100)
  // A run that outlived the cap keeps its root rather than lose it mid-test.
  if (!alive(watched)) {
    try {
      await rmWithRetry(root)
    } catch {
      // The next run sweeps it.
    }
  }
}
