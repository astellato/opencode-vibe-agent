// The one temp root every test in this run writes under (CONTRIBUTING "Tests and the fake runtime").
//
// `bunfig.toml` preloads this before any test module loads, so the redirect reaches
// every `tmpdir()` call there is — the harness's, each fixture's, the fake agent's and
// the bridge's — without a line of per-test code.
//
// `XDG_DATA_HOME` is redirected with it, because the plugin's own log file lives in
// OpenCode's data directory (ARCHITECTURE §3.11): an activation in a test writes one line per
// notice, and without this a run would append to the log directory of whoever started it.
//
// The removal at the end is a detached janitor (`./temp-root-janitor.ts`): under
// `bun test` Bun runs no `process.on("exit")` listener (verified) and a preload's
// top-level `afterAll` fires on registration, so nothing in this process can remove the
// root when the run ends. The janitor covers a run that ends normally and one killed by
// anything outside its own process tree; a run whose own parent kills it can take the
// janitor with it, and that root is swept at the start of the next run instead.
//
// Nothing outside `<os temp>/ova-tests/` is ever touched.

import { spawn } from "node:child_process"
import { mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RUN_ROOT_PARENT, runRootName, runRootSuffix, sweepRunRoots } from "./run-roots.ts"

/** How long the janitor watches a run before leaving its root to the next run. */
const JANITOR_CAP_MS = 60 * 60 * 1000

// A preload can be loaded again by a re-executed worker, and a second root would only
// add a directory to clean: the first one stays this process's temp directory.
const scope = globalThis as typeof globalThis & { vibeAgentTestTempRoot?: string }

/** A root name nobody holds yet: `mkdirSync` is atomic, so a collision is simply retried. */
function makeRoot(parent: string): string {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const path = join(parent, runRootName(process.pid, runRootSuffix()))
    try {
      mkdirSync(path)
      return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
  }
  throw new Error(`a run root could not be created under ${parent}`)
}

function install(): void {
  // The inherited temp directory, read before the redirect below moves it.
  const parent = join(tmpdir(), RUN_ROOT_PARENT)
  mkdirSync(parent, { recursive: true })
  sweepRunRoots(parent)
  const root = makeRoot(parent)
  const janitor = join(import.meta.dir, "temp-root-janitor.ts")
  // Started before the environment moves: the janitor owes no temp directory of its own.
  // Its cwd is the parent rather than the caller's: an inherited cwd would keep that
  // directory locked for as long as the janitor lives, and the parent is never removed.
  // A janitor that cannot start is not the suite's problem — the next run sweeps the root.
  try {
    spawn(process.execPath, [janitor, root, String(process.pid), String(JANITOR_CAP_MS)], {
      cwd: parent,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref()
  } catch {
    // The run goes ahead with a root the next run will sweep.
  }
  process.env.TMPDIR = root
  process.env.TEMP = root
  process.env.TMP = root
  // The plugin's log directory is `<XDG_DATA_HOME>/opencode/log`, so an activation in a test
  // appends under this root rather than to the log directory of the machine running the suite.
  process.env.XDG_DATA_HOME = root
  scope.vibeAgentTestTempRoot = root
}

if (scope.vibeAgentTestTempRoot === undefined) install()
