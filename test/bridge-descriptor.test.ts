// The descriptor `servers()` declares for one open (ARCHITECTURE §4.6). vibe-acp
// caches MCP tool descriptors on disk, keyed by the server's config, so an open that
// declares the config an earlier open declared never spawns `bridge.mjs` and its
// session gets no hello — the turn is refused. Every open must therefore declare a
// config no earlier open of the same generation declared, while the pipe, the session
// binding and the token stay exactly what they were.

import { describe, expect, test } from "bun:test"

import { Bridge, BRIDGE_TOKEN_ENV, type McpServerEntry } from "../src/acp/bridge.ts"

const SCRIPT = "C:/plugin/src/bridge.mjs"

/** One bridge that never listens: the descriptor needs no endpoint bound. */
function bridge(): Bridge {
  return new Bridge(
    { binary: "C:/node/node.exe", script: SCRIPT },
    { onHello: () => {}, onCall: () => {}, onCancel: () => {}, onClose: () => {} },
  )
}

/** The value of one `--name=value` argv entry, if the entry carries it. */
function arg(entry: McpServerEntry, name: string): string | undefined {
  const prefix = `--${name}=`
  const found = entry.args.find((candidate) => candidate.startsWith(prefix))
  return found === undefined ? undefined : found.slice(prefix.length)
}

/** The token the entry carries in its environment. */
function tokenOf(entry: McpServerEntry): string | undefined {
  return entry.env.find((variable) => variable.name === BRIDGE_TOKEN_ENV)?.value
}

describe("the bridge descriptor", () => {
  test("two opens of one session declare configs the descriptor cache cannot confuse", () => {
    const b = bridge()
    const first = b.servers("session-a")[0]!
    const second = b.servers("session-a")[0]!

    // The cache keys on the whole entry, so two opens of the same session must not
    // declare the same entry...
    expect(second).not.toEqual(first)
    // ...and the difference must be in argv, the only part a per-open value can
    // travel in: the name, the command and the environment are unchanged.
    expect(second.name).toBe(first.name)
    expect(second.command).toBe(first.command)
    expect(second.env).toEqual(first.env)
    expect(second.args).not.toEqual(first.args)

    // The binding semantics are unchanged: the same pipe, the same session in argv,
    // and the same token in the environment — which still never travels in argv,
    // where a process listing would show it.
    for (const entry of [first, second]) {
      expect(arg(entry, "socket")).toBe(b.path)
      expect(arg(entry, "session")).toBe("session-a")
      expect(tokenOf(entry)).toMatch(/^[0-9a-f]{64}$/)
      expect(entry.args.join(" ")).not.toContain(tokenOf(entry)!)
    }
    expect(tokenOf(second)).toBe(tokenOf(first))
  })
})
