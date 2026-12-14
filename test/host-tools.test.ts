// The opt-in host-tool bridge (ARCHITECTURE §4.6, §3.9): the option surface,
// the bridge attach, the permission admission, the park registry with its
// in-turn resolution, the abandonment paths, and the wake ledger.
//
// Everything is deterministic: the fake agent spawns the real `bridge.mjs`
// from the `mcpServers` it is handed (as Vibe does), speaks MCP to it over
// stdio, and the parked `tools/call` is answered by the test driving the
// continuation request, exactly as OpenCode core would after executing the
// injected native tool.

import { describe, expect, test } from "bun:test"

import { realpathSync } from "node:fs"

import { createServer } from "node:net"

import { tmpdir } from "node:os"

import { join } from "node:path"

import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3ToolResultOutput,
} from "@ai-sdk/provider"

import {
  AGENT_HEADER,
  BRIDGE_SERVER,
  decideHostTools,
  KIND_HEADER,
  ROUTE_HEADER,
  SESSION_HEADER,
  STORAGE_SESSION,
  TOOL_STEERS,
} from "../src/config.ts"
import { bridgeEndpoint } from "../src/acp/bridge.ts"
import { bridgeBinaryOption } from "../src/plugin.ts"

import { VibeLanguageModel } from "../src/model/language-model.ts"

import { MAX_IMAGE_BYTES } from "../src/model/prompt.ts"

import { toolResultOf } from "../src/acp/sessions.ts"

import { register } from "../src/runtime/router.ts"

import {
  conversation,
  finish,
  harness,
  MemoryPermissionWatch,
  MemoryStorage,
  parts,
  PASSED_TOOLS,
  text,
  toolCalls,
  systemPrompt,
  userPrompt,
  waitFor,
  type Harness,
  type HarnessOptions,
  type LiveTurn,
  type Settled,
} from "./lib/harness.ts"

/** The wire name Vibe gives the bridged tool: `mcp_<sanitised server>.<tool>`. */
const BRIDGED = `mcp_${BRIDGE_SERVER.replaceAll(/[^A-Za-z0-9_]/g, "_")}.subagent`

const SUBAGENT_INPUT = { agent: "general", description: "probe", prompt: "do the thing" }

/** The wire name of a second bridged tool, so the park path is proven tool-agnostic. */
const BRIDGED_TODO = `mcp_${BRIDGE_SERVER.replaceAll(/[^A-Za-z0-9_]/g, "_")}.todowrite`
const TODO_INPUT = { todos: [{ content: "ship 0.2.0", status: "pending", priority: "high" }] }

/** One turn in which Vibe calls the bridged tool and the call is parked. */
const DELEGATE_TURN = [
  { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
  { permission: { id: "c1" } },
  { mcpCall: { tool: "subagent", input: SUBAGENT_INPUT } },
  { update: { id: "c1", status: "completed", text: "working in the background" } },
  { text: "delegated" },
]

/**
 * The script preamble of a park that outlives its own request: announce the bridged call,
 * admit it, then make the call without awaiting it — Vibe's own bridged call blocks its
 * turn, and this provider hands the stream off instead.
 */
const BRIDGED_CALL = [
  { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
  { permission: { id: "c1" } },
  { mcpCallAsync: { tool: "subagent", input: SUBAGENT_INPUT } },
]

/** A second, non-subagent tool, as an OpenCode MCP server or a plugin would add one. */
const TODO_TOOL = {
  type: "function" as const,
  name: "todowrite",
  description: "Replace the todo list",
  inputSchema: { type: "object", properties: { todos: { type: "array" } }, required: ["todos"] },
}

/** What a real request carries: native duplicates included, provider tools included. */
const PASSED: LanguageModelV3CallOptions["tools"] = [
  PASSED_TOOLS[0]!,
  { type: "function" as const, name: "bash", description: "shell", inputSchema: { type: "object" } },
  { type: "function" as const, name: "read", description: "read a file", inputSchema: { type: "object" } },
  { type: "function" as const, name: "task", description: "old name", inputSchema: { type: "object" } },
  TODO_TOOL,
  { type: "provider" as const, id: "opencode.docs", name: "docs", args: {} },
]

/**
 * The request OpenCode sends after it executed the injected native tool: the
 * history plus the tool result for the parked call's injected id.
 */
function continuation(userText: string, toolCallId: string, output: LanguageModelV3ToolResultOutput): LanguageModelV3Prompt {
  return [
    { role: "user", content: [{ type: "text", text: userText }] },
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId, toolName: "subagent", input: SUBAGENT_INPUT }],
    },
    { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "subagent", output }] },
  ]
}

/** The option id the fake was answered with for one call. */
function answered(h: Harness, id: string): string | undefined {
  const entry = h.entries("permission-answer").find((candidate) => candidate.id === id)
  if (!entry) return undefined
  const outcome = (entry.answer as { outcome?: { outcome?: string; optionId?: string } }).outcome
  return outcome?.optionId ?? outcome?.outcome
}

/** The injected host tool-call of a live turn. */
function injected(turn: { parts: readonly { type: string; toolCallId?: string }[] }) {
  return turn.parts.find((part) => part.type === "tool-call" && part.toolCallId?.startsWith("host-"))
}

/** How many host tool-calls a turn has injected so far. */
function hostCallCount(turn: { parts: readonly LanguageModelV3StreamPart[] }): number {
  return turn.parts.filter((part) => part.type === "tool-call" && part.toolCallId.startsWith("host-")).length
}

/** How many parks the plugin has injected, as its own notes recorded them. */
function parkInjected(h: Harness): number {
  return h.events.filter((entry) => entry.event === "park.injected").length
}

/**
 * The names the bridge offered Vibe for one request, with the harness still open so a
 * caller can look at its records. Every advertise scenario is this one request.
 */
async function advertised(
  hostTools: readonly string[],
  tools: LanguageModelV3CallOptions["tools"] = PASSED,
): Promise<{ h: Harness; names: string[] }> {
  const h = harness({ turns: [[{ text: "a" }]] }, { hostTools })
  await h.ready()
  await h.drive({ prompt: userPrompt("one"), tools })
  // SAFETY: the fake logs `tools` as the names it was offered, so this is that array.
  const names = await waitFor(() => h.entries("mcp-tools")[0]?.tools as string[] | undefined)
  return { h, names }
}

/**
 * The descriptions the bridge offered Vibe for one request, as the fake logged them for
 * `tools/list`: the harness driven once with `tools`, name → description.
 */
async function descriptions(tools: LanguageModelV3CallOptions["tools"]): Promise<Record<string, string>> {
  const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: [] })
  await h.ready()
  await h.drive({ prompt: userPrompt("one"), tools })
  // SAFETY: the fake logs the descriptions it was handed, name → description.
  const described = await waitFor(() => h.entries("mcp-tools")[0]?.descriptions as Record<string, string> | undefined)
  await h.dispose()
  return described
}

/** Waits for the park to be injected into a live turn. */
async function parked(turn: { parts: Array<{ type: string; toolCallId?: string }> }): Promise<string> {
  // SAFETY: `injected` only matches a `tool-call`, the one part kind whose id is a string.
  await waitFor(() => (injected(turn) ? (injected(turn)!.toolCallId as string) : undefined))
  return injected(turn)!.toolCallId as string
}

/**
 * The diagnostic the plugin sent for the park it abandoned for `reason`, read from
 * its own decision record. The child cannot be the witness here: §3.5 terminates the
 * whole job as soon as a fence does not settle cleanly, and the bridge is a job
 * member, so the MCP reply a failed park carries is cut off before the bridge can
 * hand it back. The decision itself is recorded before any of that runs.
 */
async function abandonedWith(h: Harness, reason: string): Promise<string> {
  const entry = await waitFor(() =>
    h.events.find((event) => event.event === "park.abandoned" && String(event.data?.reason).includes(reason)),
  )
  return String(entry.data?.text ?? "")
}

/**
 * The preamble every admission scenario repeats: ready, one live turn, its injected
 * park. The harness is left open, so each test disposes of it in its own `finally`.
 */
async function parkedTurn(
  script: unknown = { turns: [DELEGATE_TURN] },
  options: HarnessOptions = { hostTools: ["subagent"] },
): Promise<{ h: Harness; turn1: LiveTurn; toolCallId: string }> {
  const h = harness(script, options)
  await h.ready()
  const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
  const toolCallId = await parked(turn1)
  return { h, turn1, toolCallId }
}

/** One `mcp-tools` entry: what the fake was offered, as it logged it. */
interface ToolsEntry {
  readonly tools?: string[]
  readonly schemas?: Record<string, Record<string, unknown>>
  readonly descriptions?: Record<string, string>
}

/** One `mcpServers` descriptor, as the fake logged the params it received. */
interface ServerEntry {
  readonly name?: string
  readonly command?: string
  readonly args?: string[]
  readonly env?: ReadonlyArray<{ readonly name?: string; readonly value?: string }>
}

/** The token the descriptor for one session carries, and nothing else may. */
function bridgeToken(entry: ServerEntry | undefined): string | undefined {
  return entry?.env?.find((variable) => variable.name === "VIBE_AGENT_BRIDGE_TOKEN")?.value
}

/** The MCP result the fake logged for the bridged call, if any. */
function mcpResult(
  h: Harness,
  index = 0,
): {
  content: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>
  isError?: boolean
} {
  const entries = h.entries("mcp-result")
  expect(entries.length).toBeGreaterThan(index)
  return entries[index]!.result as {
    content: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>
    isError?: boolean
  }
}

/**
 * The content blocks one tool-result output becomes, as the park replies with them. The
 * blocking cases are asked here directly: the rule is a pure function of the output, and
 * a byte-limit payload has no business travelling through a whole turn.
 */
function toolResultContent(block: Record<string, unknown>) {
  const prompt: LanguageModelV3Prompt = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "host-1",
          toolName: "shot",
          output: { type: "content", value: [block] } as unknown as LanguageModelV3ToolResultOutput,
        },
      ],
    },
  ]
  return toolResultOf(prompt, "host-1")?.content
}

function wakeBlock(round: string): string {
  return `<background-result kind="subagent" sessionID="ses_child" state="completed" description="probe">${round}</background-result>`
}

/**
 * A restarted host: a second harness over the same storage, host tools off, with its
 * first turn already waiting. What the first host left in the session row is loaded by
 * the first turn this one drives, which is what the ledger cases are about.
 */
async function restarted(storage: MemoryStorage): Promise<Harness> {
  const revived = harness({ turns: [[{ text: "resumed" }], [{ text: "next" }]] }, { hostTools: [], storage })
  await revived.ready()
  return revived
}

describe("the hostTools option", () => {
  test("absent is the default, null and an empty array are off", () => {
    expect(decideHostTools(undefined)).toEqual({ mode: "default" })
    expect(decideHostTools(null)).toEqual({ mode: "off" })
    expect(decideHostTools([])).toEqual({ mode: "off" })
  })

  test("an explicit array is a deduped allowlist", () => {
    expect(decideHostTools(["subagent"])).toEqual({ mode: "allow", tools: ["subagent"] })
    expect(decideHostTools(["subagent", "subagent"])).toEqual({ mode: "allow", tools: ["subagent"] })
    expect(decideHostTools(["todowrite"])).toEqual({ mode: "allow", tools: ["todowrite"] })
  })

  test("a native duplicate can never be bridged, so naming one fails activation", () => {
    expect(() => decideHostTools(["bash"])).toThrow(/never bridged/)
    expect(() => decideHostTools(["subagent", "task"])).toThrow(/never bridged/)
  })

  test("a value that is not an array is refused", () => {
    expect(() => decideHostTools("subagent")).toThrow(/must be an array/)
    expect(() => decideHostTools([""])).toThrow(/non-empty string/)
    expect(() => decideHostTools([7])).toThrow(/non-empty string/)
  })
})

describe("the bridgeBinary option", () => {
  test("an explicit value must be an absolute path to an existing file, and the running process is never a fallback", () => {
    const env = { PATH: "" }
    // Absent: `node` on PATH, and nothing else — never this process's own executable.
    expect(bridgeBinaryOption(undefined, env)).toBeUndefined()
    expect(bridgeBinaryOption(null, env)).toBeUndefined()
    // Relative or nonexistent: refused at activation, not at spawn time deep in a session.
    expect(() => bridgeBinaryOption("node", env)).toThrow(/bridgeBinary.*not an absolute path/)
    expect(() => bridgeBinaryOption(join(tmpdir(), "vibe-agent-no-such-runtime"), env)).toThrow(/not an absolute path/)
    // A real absolute file is accepted, canonicalised exactly like `binary`.
    expect(bridgeBinaryOption(process.execPath, env)).toBe(realpathSync(process.execPath))
  })
})

describe("hostTools off ([] or null) is byte-identical to 0.1.1", () => {
  test("no bridge is attached, the ask keeps the generic relay, and wakes are ignored", async () => {
    const h = harness({
      turns: [
        [
          { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
          { permission: { id: "c1" } },
          { text: "done" },
        ],
      ],
    })
    const parts = await h.drive({ prompt: userPrompt("go"), wakes: ["msg_1"] })
    // The session was opened with the same empty mcpServers as always.
    const created = h.entries("recv").find((entry) => entry.method === "session/new")
    expect(created?.mcpServers).toEqual([])
    expect(h.entries("mcp-spawn")).toHaveLength(0)
    // An mcp_-named tool is not bridged: it keeps the generic `vibe` action.
    expect(h.assertions.map((entry) => entry.input.action)).toEqual(["vibe"])
    expect(h.assertions[0]!.input.resources).toEqual([BRIDGED])
    expect(answered(h, "c1")).toBe("allow_once")
    // The stream is unchanged: providerExecuted on the call, stop on the finish.
    expect(toolCalls(parts)[0]?.providerExecuted).toBe(true)
    expect(finish(parts)?.finishReason.unified).toBe("stop")
    // input.wakes changed nothing: the prompt was sent once, as usual.
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })
})

/** The system block every case below forwards, and the user message that follows it. */
const SYSTEM = "You are OpenCode."

/** The exact seed a fresh session is prompted with: the render, written out. */
function seed(system: string): string {
  return [
    "<opencode-transcript>",
    "<opencode-system>",
    system,
    "</opencode-system>",
    "<user>",
    "hello",
    "</user>",
    "</opencode-transcript>",
  ].join("\n")
}

/**
 * The note every seed's `<opencode-system>` block opens with, as the model reads it: where
 * it runs, then how to reach OpenCode's tools while the bridge is on (§4.6). Written out
 * here because the text is the contract: it is the only place the model is told OpenCode
 * hosts it.
 */
const IDENTITY =
  "You are Mistral Vibe, running inside OpenCode: the user reads your replies and answers your approval requests " +
  "there, not in Vibe's terminal. OpenCode handles session titles, compaction and its own slash commands; Vibe's " +
  "terminal shortcuts do not apply, and Vibe's commands are the user's `/vibe-*` commands."
const BRIDGE_TOOLS =
  "This block's tools and skills are OpenCode's: reach them through your mcp_opencode_host tools, and read a bridged " +
  "tool's description before its first call."
const BRIDGE_SKILL =
  "Load a listed skill with mcp_opencode_host.skill; read vibe-agent-host-tools before delegating, asking, or " +
  "tracking todos."

/** One seed case: what it is, the host tools it passes, the skill it registered, its note. */
type SeedCase = [string, readonly string[] | undefined, string | undefined, string]

const SEED_CASES: SeedCase[] = [
  ["the bridge on, with the skill registered", [], "vibe-agent-host-tools", `${IDENTITY}\n${BRIDGE_TOOLS} ${BRIDGE_SKILL}`],
  // A host whose skill domain has no `transform` still bridges the tools, so the note
  // stays; naming a skill that would not load is the one thing it must not do.
  ["the bridge on, with no skill registered", [], undefined, `${IDENTITY}\n${BRIDGE_TOOLS}`],
  ["no bridge", undefined, undefined, IDENTITY],
]

/** The same split for a seed whose OpenCode system message is empty. */
const EMPTY_SYSTEM_CASES: Array<[string, readonly string[] | undefined, string]> = [
  ["the bridge on", [], `${IDENTITY}\n${BRIDGE_TOOLS} ${BRIDGE_SKILL}`],
  ["no bridge", undefined, IDENTITY],
]

describe("the seed's host note", () => {
  // Live: the first view of the skill was this block's `<available_skills>`, nothing said
  // the ids there load through the bridge, so the parent decided the skill did not exist
  // and never called `mcp_opencode_host.skill`. The note lives in the block because that
  // is what the model reads first (§4.6). Live too, a session that never said OpenCode was
  // the host answered "/usage isn't a command this session supports", so the identity
  // paragraph is there with or without a bridge.
  test.each(SEED_CASES)("%s: the block opens with the note its plan carries", async (_what, hostTools, skill, note) => {
    const h = harness({ turns: [[{ text: "a" }]] }, hostTools === undefined ? {} : { hostTools })
    await h.ready()
    if (skill !== undefined) h.sessions.skillRegistered(skill)
    await h.drive({ prompt: systemPrompt(SYSTEM, "hello") })
    expect(h.prompts()).toEqual([seed(`${note}\n${SYSTEM}`)])
    await h.dispose()
  })

  test.each(EMPTY_SYSTEM_CASES)("%s: an empty OpenCode system message still seeds the note", async (_what, hostTools, note) => {
    // OpenCode forwards an empty system message as one, and 0.1.1 rendered its block with
    // an empty body. The note is the plugin's own paragraph, so the body is never empty
    // now — and a seed whose block says nothing would be the one that says where it runs
    // least.
    const h = harness({ turns: [[{ text: "a" }]] }, hostTools === undefined ? {} : { hostTools })
    await h.ready()
    h.sessions.skillRegistered("vibe-agent-host-tools")
    await h.drive({ prompt: systemPrompt("", "hello") })
    expect(h.prompts()).toEqual([seed(note)])
    await h.dispose()
  })

  test("the note stays out of the lineage: a later turn that extends the conversation is not re-seeded", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { hostTools: [] })
    await h.ready()
    h.sessions.skillRegistered("vibe-agent-host-tools")
    await h.drive({ prompt: systemPrompt(SYSTEM, "hello") })
    await h.drive({
      prompt: [
        { role: "system", content: SYSTEM },
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: [{ type: "text", text: "again" }] },
      ],
    })
    // What the lineage check hashes is `keys` and `users`, and both are built from user
    // messages alone: the second request carries only the message Vibe has not seen.
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[1]).toBe("<user>\nagain\n</user>")
    await h.dispose()
  })
})

describe("the bridge attach", () => {
  test("hostTools on declares the private server with the token in env and the session in argv", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: ["subagent"], storage })
    await h.ready()
    await h.drive({ prompt: userPrompt("one") })
    const created = h.entries("recv").find((entry) => entry.method === "session/new")
    // SAFETY: the fake logs the `mcpServers` it was sent, which are these descriptors.
    const servers = created?.mcpServers as ServerEntry[] | undefined
    expect(servers).toHaveLength(1)
    expect(servers![0]!.name).toBe(BRIDGE_SERVER)
    expect(String(servers![0]!.command)).toBe(process.execPath)
    const args = servers![0]!.args ?? []
    expect(args[0]).toContain("bridge.mjs")
    expect(args.some((arg) => arg.startsWith("--socket="))).toBe(true)
    expect(args.some((arg) => arg.startsWith("--session=session-1"))).toBe(true)
    // The token is a secret: it travels in the entry's environment, which a process
    // listing does not show, and never in argv.
    const token = bridgeToken(servers![0])
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(args.some((arg) => arg.startsWith("--token="))).toBe(false)
    expect(args.join(" ")).not.toContain(token!)
    // Vibe spawned it and was offered exactly the allowlisted tool, real name.
    await waitFor(() => (h.entries("mcp-tools").length > 0 ? true : undefined))
    expect(h.entries("mcp-spawn")).toHaveLength(1)
    expect(h.entries("mcp-tools")[0]!.tools).toEqual(["subagent"])
    await h.dispose()

    // A reload declares the same server on session/load — with a token of that
    // generation, so a descriptor cached from the old one cannot authenticate.
    const revived = harness({ turns: [[{ text: "b" }]] }, { hostTools: ["subagent"], storage })
    await revived.ready()
    await revived.drive({ prompt: conversation("one", "two") })
    const loaded = revived.entries("recv").find((entry) => entry.method === "session/load")
    // SAFETY: as above, for the reload's own descriptor list.
    const loadedServers = loaded?.mcpServers as ServerEntry[] | undefined
    expect(loadedServers).toHaveLength(1)
    expect(loadedServers![0]!.name).toBe(BRIDGE_SERVER)
    expect(bridgeToken(loadedServers![0])).toMatch(/^[0-9a-f]{64}$/)
    expect(bridgeToken(loadedServers![0])).not.toBe(token)
    expect((loadedServers![0]!.args ?? []).some((arg) => arg.startsWith("--token="))).toBe(false)
    await revived.dispose()
  })

  test("a listener that cannot bind is a logged disable, and the turn still runs", async () => {
    // The endpoint is occupied by another listener, which is what a second OpenCode or a
    // stale host would do. The bridge is a capability, not a precondition (§2.4): the
    // reason is reported for the plugin to log, no session declares the server, and the
    // provider keeps serving ordinary requests.
    const name = "taken"
    const path = bridgeEndpoint(process.platform, tmpdir(), name).path
    const occupying = createServer(() => {})
    // Settled either way: a listener that cannot take this path would leave the test
    // hanging instead of failing on what it measured.
    const bound = await new Promise<Error | undefined>((resolve) => {
      occupying.once("error", resolve)
      occupying.listen(path, () => resolve(undefined))
    })
    expect(bound).toBeUndefined()
    try {
      const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: ["subagent"], bridgeName: name })
      const reason = await h.ready()
      expect(reason).toBeDefined()
      expect(reason).toContain("could not listen")
      expect(reason).toContain(path)
      const parts = await h.drive({ prompt: userPrompt("one") })
      // Not one descriptor reached a session, so Vibe cannot call anything and no park can
      // arrive: the declared servers across every `session/new` and `session/load` are empty.
      const declared = h.entries("recv").flatMap((entry) => entry.mcpServers ?? [])
      expect(declared).toEqual([])
      expect(h.entries("mcp-spawn")).toHaveLength(0)
      expect(h.entries("mcp-tools")).toHaveLength(0)
      // The request itself is unaffected: the model answered and the stream ended normally.
      expect(text(parts)).toContain("a")
      expect(finish(parts)?.finishReason.unified).toBe("stop")
      expect(h.prompts()).toHaveLength(1)
      await h.dispose()
    } finally {
      await new Promise<void>((resolve) => occupying.close(() => resolve()))
    }
  })

  test("the bridge advertises what the request carried, minus Vibe's native equivalents", async () => {
    const { h, names } = await advertised([])
    // In the order the host passed them; `bash`, `read`, `task` and the provider tool never appear.
    expect(names).toEqual(["subagent", "todowrite"])
    expect(h.events.some((event) => event.event === "tools.received")).toBe(true)
    await h.dispose()
  })

  test("OpenCode 2.4.3's real tool list is advertised as exactly what Vibe has no native tool for", async () => {
    // The names a live 2.4.3 host passed the provider, in its order. `shell` is its
    // renamed shell tool and Vibe has its own; `execute` is Code Mode, which runs
    // JavaScript against a tool catalog, and Vibe has no counterpart for it.
    const received: LanguageModelV3CallOptions["tools"] = [
      "edit",
      "glob",
      "grep",
      "question",
      "read",
      "shell",
      "skill",
      "subagent",
      "webfetch",
      "websearch",
      "write",
      "execute",
    ].map((name) => ({
      type: "function" as const,
      name,
      description: `the ${name} tool`,
      inputSchema: { type: "object" },
    }))
    const { h, names } = await advertised([], received)
    expect(names).toEqual(["question", "skill", "subagent", "execute"])
    await h.dispose()
  })

  test("an explicit allowlist narrows that set, and names the host does not pass never appear", async () => {
    const { h, names } = await advertised(["todowrite", "codesearch"])
    expect(names).toEqual(["todowrite"])
    await h.dispose()
  })

  test("a tool whose capability Vibe also has natively is steered by its advertised description", async () => {
    const described = await descriptions([
      ...PASSED_TOOLS,
      TODO_TOOL,
      { type: "function" as const, name: "question", description: "Ask the user", inputSchema: { type: "object" } },
      { type: "function" as const, name: "skill", description: "Run a skill", inputSchema: { type: "object" } },
      { type: "function" as const, name: "codesearch", description: "search the codebase", inputSchema: { type: "object" } },
    ])
    // The closed mapping: exactly the four steered tools, nothing else.
    expect(Object.keys(TOOL_STEERS).sort()).toEqual(["question", "skill", "subagent", "todowrite"])
    expect(described.todowrite!.startsWith(TOOL_STEERS.todowrite!)).toBe(true)
    expect(described.question!.startsWith(TOOL_STEERS.question!)).toBe(true)
    expect(described.skill!.startsWith(TOOL_STEERS.skill!)).toBe(true)
    // The host's own words survive behind the steer, and an unrelated tool is untouched.
    expect(described.todowrite).toContain("Replace the todo list")
    expect(described.codesearch).toBe("search the codebase")
  })

  test("the subagent tool's advertised description is exactly its steer followed by the host's words", async () => {
    const described = await descriptions(PASSED)
    // Live: the background child answered at once, yet Vibe parked on its own wait tool
    // for up to 5 minutes because nothing told it the result only arrives after its
    // turn ends. The exact composition is asserted: steer, one space, then the host's
    // own description.
    expect(described.subagent).toBe(`${TOOL_STEERS.subagent!} ${PASSED_TOOLS[0]!.description!}`)
  })

  test("the subagent steer takes one decision path: call at once, look the id up only after the error", () => {
    const steer = TOOL_STEERS.subagent!
    // The background rule survives: it is the reason this steer exists at all.
    expect(steer).toContain("runs in the background")
    expect(steer).toContain("Do not wait or poll for it")
    // `model`: both accepted forms and the pass-as-written rule. Live,
    // `vibe-agent/zai-glm-5-3-flash#high` was recorded exactly, so the variant form is
    // carried verbatim rather than stripped.
    expect(steer).toContain("`provider/model` or `provider/model#variant`")
    expect(steer).toContain("exactly as written")
    expect(steer).toContain("leave `model` out")
    // The lookup is the retry, never the first move. Live, "when an id is unclear ... look
    // it up" sent a parent hunting for a `models` tool although the user had written all
    // three ids; the wording now ties the search to the refusal that earns it.
    const refusal = steer.indexOf("is not available.")
    expect(refusal).toBeGreaterThan(-1)
    expect(steer.indexOf("tools.opencode.models")).toBeGreaterThan(refusal)
    expect(steer).toContain("only then")
    expect(steer).toContain("starts nothing")
    // `agent`: a subagent and never a primary agent, which is what `Agent orchestrator
    // cannot run as a subagent` reported live.
    expect(steer).toContain("a primary agent fails")
    // The host's own words have to stay readable behind this prefix.
    expect(steer.length).toBeLessThan(1000)
    // The skill pointer moved to the seed's note, where the model reads it before it has
    // searched for anything.
    expect(steer).not.toContain("vibe-agent-host-tools")
  })

  test("the skill steer says the skills listed in the instructions load through it", () => {
    // Live: a parent believed a skill listed in OpenCode's instructions was not available
    // to it, because its own registry had no such id. The steer is where it reads otherwise.
    expect(TOOL_STEERS.skill).toContain("listed in these instructions")
    expect(TOOL_STEERS.skill).toContain("your own list does not carry")
  })

  test("a request whose tools carry no `subagent` says so once per session", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { hostTools: [] })
    await h.ready()
    await h.drive({ prompt: userPrompt("one"), tools: [TODO_TOOL] })
    await h.drive({ prompt: conversation("one", "two"), tools: [TODO_TOOL] })
    // Delegation follows the host: without `subagent` in the passed set there is no
    // delegation tool at all, and silence would leave that invisible.
    const notes = h.events.filter((event) => event.event === "tools.no-delegation")
    expect(notes).toHaveLength(1)
    expect(notes[0]!.data).toEqual({ sessionID: "session-1", tools: ["todowrite"] })
    await h.dispose()
  })

  test("each advertised tool keeps the host's schema, and one without a schema gets an empty object", async () => {
    const schema = { type: "object", properties: { q: { type: "string" } }, required: ["q"] }
    const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: [] })
    await h.ready()
    await h.drive({
      prompt: userPrompt("one"),
      tools: [
        { type: "function" as const, name: "codesearch", description: "search", inputSchema: schema },
        // A host descriptor that carries no schema at all: MCP still requires one.
        // SAFETY: a tool the host passes with no schema is the shape under test here.
        { type: "function" as const, name: "question", description: "ask" } as unknown as LanguageModelV3FunctionTool,
        // The same name twice: one entry, the first one wins.
        { type: "function" as const, name: "codesearch", description: "duplicate", inputSchema: schema },
      ],
    })
    // SAFETY: the entry the fake logged for `tools/list` is this shape.
    const listed = await waitFor(() => h.entries("mcp-tools")[0] as ToolsEntry | undefined)
    expect(listed.tools).toEqual(["codesearch", "question"])
    expect(listed.schemas?.codesearch).toEqual(schema)
    expect(listed.schemas?.question).toEqual({ type: "object", properties: {} })
    expect(listed.descriptions?.codesearch).toBe("search")
    await h.dispose()
  })

  test("a tools/call for a name the session does not advertise is refused with an isError result", async () => {
    const h = harness(
      { turns: [[{ text: "a" }], [{ mcpCall: { tool: "nope", input: {} } }, { text: "done" }]] },
      { hostTools: [] },
    )
    await h.ready()
    // The served list is what makes the call a refusal rather than a park: only a call after
    // `tools/list` can name something this session does not advertise.
    await h.drive({ prompt: userPrompt("one"), tools: PASSED })
    await waitFor(() => (h.entries("mcp-tools").length > 0 ? true : undefined))
    await h.drive({ prompt: conversation("one", "two"), tools: PASSED })
    // ARCHITECTURE §4.6: "A call for a tool the session does not advertise is refused with an
    // `isError` result and a diagnostic, so a stale `tools/list` fails closed." A JSON-RPC
    // error becomes `mcp_transport_failed` in Vibe with the text dropped, so the model would
    // be told nothing it can act on.
    const result = await waitFor(() => (h.entries("mcp-result").length > 0 ? mcpResult(h) : undefined))
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain("nope")
    expect(result.content[0]?.text).toContain("not advertised")
    // Nothing carried the call: no native tool ran, and no park can be answered later.
    expect(h.entries("mcp-error")).toHaveLength(0)
    expect(h.sessions.parkCount).toBe(0)
    await h.dispose()
  }, 30_000)

  test("a host descriptor that cannot be an MCP tool is skipped, and the rest are kept", async () => {
    const tools = [
      // OpenCode's own MCP naming: letters, digits and underscores, so it passes.
      { type: "function" as const, name: "playwright_browser_screenshot", inputSchema: { type: "object" } },
      // A dot is not in MCP's name alphabet, so Vibe could never call it back.
      { type: "function" as const, name: "dot.name", inputSchema: { type: "object" } },
      { type: "function" as const, name: "bad_schema", inputSchema: { type: "string" } },
    ]
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { hostTools: [] })
    await h.ready()
    await h.drive({ prompt: userPrompt("one"), tools })
    await h.drive({ prompt: conversation("one", "two"), tools })
    const listed = await waitFor(() => h.entries("mcp-tools")[0]?.tools as string[] | undefined)
    // One bad descriptor must not empty the list, and must not be advertised either.
    expect(listed).toEqual(["playwright_browser_screenshot"])
    const skipped = h.events.filter((event) => event.event === "tools.skipped")
    expect(skipped.map((event) => event.data?.name)).toEqual(["dot.name", "bad_schema"])
    expect(skipped.every((event) => typeof event.data?.reason === "string" && event.data.reason.length > 0)).toBe(true)
    await h.dispose()
  })
})

describe("a parked bridged call", () => {
  test("admission reads no policy, the call is injected without providerExecuted, and the in-turn continuation resolves it", async () => {
    const { h, turn1, toolCallId } = await parkedTurn()
    const call = toolCalls(turn1.parts).find((part) => part.toolCallId === toolCallId)!
    expect(call.providerExecuted).toBeUndefined()
    expect(call.toolName).toBe("subagent")
    expect(finish(turn1.parts)?.finishReason.unified).toBe("tool-calls")
    // The admission path performed zero policy reads and answered allow_once.
    expect(h.assertions).toHaveLength(0)
    expect(answered(h, "c1")).toBe("allow_once")
    expect(h.events.some((entry) => entry.event === "permission.admitted")).toBe(true)

    // OpenCode executed the native tool; the next request carries its result.
    const turn2 = await h.settle({
      prompt: continuation("delegate this", toolCallId, {
        type: "text",
        value: "child ses_123 is working in the background",
      }),
    })
    const first = await turn1.done
    expect(first.error).toBeUndefined()
    // The park resolved with exactly the native result, as an MCP result.
    const result = mcpResult(h)
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toContain("ses_123")
    expect(h.events.some((entry) => entry.event === "park.resolved")).toBe(true)
    // The continuation stream carried the rest of the turn and its real finish.
    expect(text(turn2.parts)).toContain("delegated")
    expect(finish(turn2.parts)?.finishReason.unified).toBe("stop")
    // One session/prompt in all: the continuation never re-entered the queue.
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("a steer while a bridged call is parked does not cancel", async () => {
    // The continuation delivers a steer the same request also carries (§4.6), so the
    // parked turn must be left to answer it: cancelling here would drop the result.
    const { h, turn1, toolCallId } = await parkedTurn()
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "in_park",
      item: { type: "user", delivery: "steer", payload: {} },
    })
    expect(h.entries("cancel")).toHaveLength(0)
    expect(h.events.some((entry) => entry.event === "turn.steered")).toBe(false)
    const turn2 = await h.settle({
      prompt: continuation("delegate this", toolCallId, { type: "text", value: "child ses_9 is working" }),
    })
    await turn1.done
    expect(text(turn2.parts)).toContain("delegated")
    expect(h.entries("cancel")).toHaveLength(0)
    await h.dispose()
  })

  test("a revert while a bridged call is parked leaves the park to finish", async () => {
    // The running turn still holds the session queue, so a revert cannot cut the
    // journal under the parked call: the result must arrive, and the revert is
    // deferred to the next ordinary turn.
    const { h, turn1, toolCallId } = await parkedTurn()
    h.sessions.observeContext("session-1", [
      { id: "m1", role: "user", content: [{ type: "text", text: "delegate this" }] },
    ])
    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })
    expect(h.entries("recv").filter((entry) => entry.method === "_rewind/to")).toHaveLength(0)

    const turn2 = await h.settle({
      prompt: continuation("delegate this", toolCallId, { type: "text", value: "child done" }),
    })
    await turn1.done
    expect(text(turn2.parts)).toContain("delegated")
    expect(h.events.some((entry) => entry.event === "park.resolved")).toBe(true)
    expect(h.prompts()).toHaveLength(1)
    expect(h.entries("recv").filter((entry) => entry.method === "_rewind/to")).toHaveLength(0)
    await h.dispose()
  })

  test("a call that passed its ask is refused once a steer has closed the turn", async () => {
    // The steer lands between the admitted ask and the `tools/call` that would park it, so
    // the turn is already closing when the call arrives: injecting it would end a stream
    // the host is abandoning (§3.5, §4.6).
    const h = harness(
      {
        // A hung cancel is what keeps the fake's step list running past its own
        // cancelled check, so the call can arrive after the steer.
        onCancel: "hang",
        turns: [
          [
            { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
            { permission: { id: "c1" } },
            { gate: "park" },
            { mcpCallAsync: { tool: "subagent", input: SUBAGENT_INPUT } },
            { text: "a tail behind the steer" },
          ],
        ],
      },
      { hostTools: ["subagent"], cancelSettleMs: 100 },
    )
    await h.ready()
    const turn = h.driveLive({ prompt: userPrompt("delegate this") })
    await waitFor(() => h.entries("permission-answer")[0])
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "in_before_park",
      item: { type: "user", delivery: "steer", payload: {} },
    })
    expect(h.events.some((entry) => entry.event === "turn.steered")).toBe(true)
    // Released only after the turn started closing, so the ordering is the test's.
    h.open("park")
    // Whichever way the plugin decided, it decided once the call arrived.
    await waitFor(() =>
      h.events.some((entry) => entry.event === "park.refused" || entry.event === "park.injected") ? true : undefined,
    )
    expect(h.events.some((entry) => entry.event === "park.refused")).toBe(true)
    expect(hostCallCount(turn)).toBe(0)
    await h.dispose()
    await turn.done
  })

  test("the tool-calls finish carries the usage so far, and the continuation only the remainder", async () => {
    // One model call before the park and one after it. The stream that ends at the park
    // reports what the turn has already used, and the continuation reports its own
    // growth, so the turn is counted once (ARCHITECTURE §3.6, §4.6).
    const h = harness(
      {
        usages: [{ inputTokens: 3_000, outputTokens: 80 }],
        turns: [
          [
            { usage: { promptTokens: 1_000, completionTokens: 50, used: 1_050 } },
            { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
            { permission: { id: "c1" } },
            { mcpCall: { tool: "subagent", input: SUBAGENT_INPUT } },
            { usage: { promptTokens: 3_000, completionTokens: 80, used: 2_030 } },
            { text: "delegated" },
          ],
        ],
      },
      { hostTools: ["subagent"] },
    )
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
    const toolCallId = await parked(turn1)
    const turn2 = await h.settle({
      prompt: continuation("delegate this", toolCallId, {
        type: "text",
        value: "child ses_123 is working in the background",
      }),
    })
    await turn1.done
    const ended = finish(turn1.parts)!
    expect(ended.finishReason.unified).toBe("tool-calls")
    // What the turn had already used when its stream ended at the park.
    expect(ended.usage.inputTokens.total).toBe(1_000)
    expect(ended.usage.outputTokens.total).toBe(50)
    // The continuation reports only what Vibe did after the park returned.
    expect(finish(turn2.parts)!.usage.inputTokens.total).toBe(2_000)
    expect(finish(turn2.parts)!.usage.outputTokens.total).toBe(30)
    // Neither snapshot carries a cache read, so each side states its whole prompt as the
    // non-cached part and the meter reads 3000 over the two streams — the turn once, with
    // no input counted twice and none reported as an empty context.
    expect(ended.usage.inputTokens.noCache).toBe(1_000)
    expect(finish(turn2.parts)!.usage.inputTokens.noCache).toBe(2_000)
    expect((ended.usage.inputTokens.noCache ?? 0) + (finish(turn2.parts)!.usage.inputTokens.noCache ?? 0)).toBe(3_000)
    await h.dispose()
  })

  test("a tool that is not `subagent` parks, injects and resolves through the same path", async () => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: BRIDGED_TODO, input: TODO_INPUT } },
            { permission: { id: "c1" } },
            { mcpCall: { tool: "todowrite", input: TODO_INPUT } },
            { text: "noted" },
          ],
        ],
      },
      { hostTools: [] },
    )
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("plan it"), tools: PASSED })
    const toolCallId = await parked(turn1)
    const call = toolCalls(turn1.parts).find((part) => part.toolCallId === toolCallId)!
    expect(call.toolName).toBe("todowrite")
    expect(call.providerExecuted).toBeUndefined()
    expect(answered(h, "c1")).toBe("allow_once")
    expect(h.assertions).toHaveLength(0)

    const turn2 = await h.settle({
      prompt: [
        { role: "user", content: [{ type: "text", text: "plan it" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId, toolName: "todowrite", input: TODO_INPUT }],
        },
        {
          role: "tool",
          content: [
            { type: "tool-result", toolCallId, toolName: "todowrite", output: { type: "text", value: "2 todos" } },
          ],
        },
      ],
      tools: PASSED,
    })
    await turn1.done
    const result = mcpResult(h)
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toBe("2 todos")
    expect(text(turn2.parts)).toContain("noted")
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("an image in a tool result crosses as an MCP image block", async () => {
    const { h, turn1, toolCallId } = await parkedTurn()
    await h.settle({
      prompt: continuation("delegate this", toolCallId, {
        type: "content",
        value: [
          { type: "text", text: "the screenshot" },
          { type: "file-data", data: "aGk=", mediaType: "image/png" },
        ],
      }),
    })
    await turn1.done
    const result = mcpResult(h)
    expect(result.content).toHaveLength(2)
    expect(result.content[1]).toEqual({ type: "image", data: "aGk=", mimeType: "image/png" })
    await h.dispose()
  })

  test("an `image-data` block crosses as an MCP image block", async () => {
    const { h, turn1, toolCallId } = await parkedTurn()
    await h.settle({
      prompt: continuation("delegate this", toolCallId, {
        type: "content",
        value: [{ type: "image-data", data: "aGk=", mediaType: "image/webp" }],
      }),
    })
    await turn1.done
    // The other base64 image shape in the AI SDK's union is the same bytes: it crosses too.
    expect(mcpResult(h).content[0]).toEqual({ type: "image", data: "aGk=", mimeType: "image/webp" })
    await h.dispose()
  })

  test("a tool-result image the prompt path would refuse keeps the placeholder", () => {
    // One quantum over the limit the prompt path enforces: Vibe would reject it there, and
    // a bridged call must degrade to a placeholder rather than fail whole.
    const oversized = "A".repeat(Math.ceil((MAX_IMAGE_BYTES + 3) / 3) * 4)
    expect(toolResultContent({ type: "file-data", data: oversized, mediaType: "image/png" })).toEqual([
      { type: "text", text: "[attachment: image/png]" },
    ])
    // 76-column wrapping is the common shape; Vibe's decoder refuses it, so it never
    // crosses as an image block either.
    expect(toolResultContent({ type: "file-data", data: "aGk=\naGk=", mediaType: "image/png" })).toEqual([
      { type: "text", text: "[attachment: image/png]" },
    ])
    // A URL is never fetched: the placeholder says what it is.
    expect(toolResultContent({ type: "image-url", url: "https://example.test/a.png" })).toEqual([
      { type: "text", text: "[attachment: https://example.test/a.png]" },
    ])
  })

  test("an ask that carries a different action than the tool still fails the park at once", async () => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: BRIDGED_TODO, input: TODO_INPUT } },
            { permission: { id: "c1" } },
            { mcpCallAsync: { tool: "todowrite", input: TODO_INPUT } },
            // The turn stays open until the ask has been raised: a fixed wait here
            // would end it first on a loaded machine, and the bridged call would
            // reach a turn that is already over.
            { gate: "after-the-ask" },
            { text: "done" },
          ],
        ],
      },
      { hostTools: [], cancelSettleMs: 300 },
    )
    await h.ready()
    try {
      const turn1 = h.driveLive({ prompt: userPrompt("plan it"), tools: PASSED })
      const toolCallId = await parked(turn1)
      // The park is matched by the call the ask names, never by action: a tool whose native
      // action differs from its name would otherwise wait out Vibe's MCP cap.
      await h.sessions.permissionAsked({
        sessionID: "session-1",
        action: "edit",
        requestID: "per_1",
        toolCallId,
      })
      const diagnostic = await abandonedWith(h, "unattended permission ask")
      expect(diagnostic).toContain("todowrite")
      // The ask's own action is what the diagnostic reports and suggests a policy for.
      expect(diagnostic).toContain('action:"edit"')
      expect(h.sessions.parkCount).toBe(0)
      h.open("after-the-ask")
      await turn1.done
    } finally {
      await h.dispose()
    }
  })

  test("a subagent call that names no agent is reported under `general`", async () => {
    const input = { description: "probe", prompt: "do the thing" }
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: BRIDGED, input } },
            { permission: { id: "c1" } },
            { mcpCallAsync: { tool: "subagent", input } },
            // As above: the turn must outlive the ask, not the machine's load.
            { gate: "after-the-ask" },
            { text: "done" },
          ],
        ],
      },
      { hostTools: ["subagent"], cancelSettleMs: 300 },
    )
    await h.ready()
    try {
      const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
      const toolCallId = await parked(turn1)
      await h.sessions.permissionAsked({
        sessionID: "session-1",
        action: "subagent",
        requestID: "per_1",
        toolCallId,
      })
      // No agent named: the resource falls back to the one OpenCode uses for a plain child.
      expect(await abandonedWith(h, "unattended permission ask")).toContain('resource:"general"')
      expect(h.sessions.parkCount).toBe(0)
      h.open("after-the-ask")
      await turn1.done
    } finally {
      await h.dispose()
    }
  })

  test("a stale call under the bridge prefix is refused, never streamed as a native call", async () => {
    const stale = `mcp_${BRIDGE_SERVER.replaceAll(/[^A-Za-z0-9_]/g, "_")}.stale`
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: stale, input: { x: 1 } } },
            { permission: { id: "c1" } },
            { text: "done" },
          ],
        ],
      },
      { hostTools: [] },
    )
    await h.ready()
    // The bridge's list is frozen at connect, so this tool is still in Vibe's hands even
    // though this request no longer passes it. Nothing may run, and it may not surface as
    // a provider-executed native call either.
    const parts = await h.drive({ prompt: userPrompt("one"), tools: PASSED })
    expect(toolCalls(parts).filter((part) => part.toolName === stale)).toHaveLength(0)
    expect(parts.some((part) => part.type === "tool-call" && part.providerExecuted === true)).toBe(false)
    expect(parts.some((part) => part.type === "tool-result")).toBe(false)
    expect(h.events.some((event) => event.event === "permission.refused")).toBe(true)
    expect(finish(parts)?.finishReason.unified).toBe("stop")
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("a native deny crosses back as an isError result, not a JSON-RPC error", async () => {
    const h = harness({ turns: [DELEGATE_TURN, DELEGATE_TURN] }, { hostTools: ["subagent"] })
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
    const toolCallId = await parked(turn1)
    await h.settle({
      prompt: continuation("delegate this", toolCallId, { type: "error-text", value: "Subagent denied: no rule allows it" }),
    })
    await turn1.done
    const denied = mcpResult(h)
    expect(denied.isError).toBe(true)
    expect(denied.content[0]!.text).toContain("Subagent denied")

    // A user decline (execution-denied) keeps the same shape on the next round.
    const turn2 = h.driveLive({ prompt: conversation("delegate this", "delegate again") })
    const secondId = await parked(turn2)
    await h.settle({
      prompt: continuation2("delegate this", "delegate again", secondId, {
        type: "execution-denied",
        reason: "The user declined this tool call",
      }),
    })
    await turn2.done
    const declined = mcpResult(h, 1)
    expect(declined.isError).toBe(true)
    expect(declined.content[0]!.text).toContain("declined")
    await h.dispose()
  })

  test("a cancel mid-park fails the park closed and aborts the step", async () => {
    const h = harness({ turns: [DELEGATE_TURN] }, { hostTools: ["subagent"], cancelSettleMs: 300 })
    await h.ready()
    const abort = new AbortController()
    const turn1 = h.driveLive({ prompt: userPrompt("go"), signal: abort.signal })
    await parked(turn1)
    abort.abort()
    const settled: Settled = await turn1.done
    // The step was aborted: the request's own signal reached the fence, and the park
    // failed closed there. Vibe's `session/cancel` notice is deliberately not asserted:
    // it is best effort, and §3.5 terminates the job in this very window — the bridge is
    // a member — so the child can die before it reads what it was told.
    expect(await abandonedWith(h, "fenced: aborted")).toContain("abandoned")
    expect(h.sessions.parkCount).toBe(0)
    // The stream's one finish is the park's `tool-calls` — the step had already ended
    // there for the host.
    expect(finish(settled.parts)?.finishReason.unified).toBe("tool-calls")
    await h.dispose()
  })

  test("a transport close abandons the park and a late result is discarded, never replayed", async () => {
    const h = harness(
      {
        turns: [
          [
            ...BRIDGED_CALL,
            // The park must reach the plugin before the transport is closed, and only the
            // test can say when that is: a fixed hold here ends the turn first under load.
            { gate: "close-the-transport" },
            { mcpKill: true },
            { afterMs: 200 },
            { text: "done" },
          ],
        ],
      },
      { hostTools: ["subagent"], cancelSettleMs: 300 },
    )
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("go") })
    const toolCallId = await parked(turn1)
    h.open("close-the-transport")
    // The script really was held on the marker, so the close below happens after the park.
    await waitFor(() => (h.entries("gate-open").length > 0 ? true : undefined))
    await waitFor(() => (h.entries("mcp-kill").length > 0 ? true : undefined))
    await waitFor(() =>
      h.events.some((entry) => entry.event === "park.abandoned" && entry.data?.reason === "client_disconnect")
        ? true
        : undefined,
    )
    await turn1.done
    // No MCP result was ever delivered for the dead transport.
    expect(h.entries("mcp-result")).toHaveLength(0)
    // The late continuation is recognised, discarded, and sends nothing.
    const late = await h.settle({
      prompt: continuation("go", toolCallId, { type: "text", value: "late native result" }),
    })
    expect(h.events.some((entry) => entry.event === "park.late_result")).toBe(true)
    expect(finish(late.parts)?.finishReason.raw).toBe("abandoned")
    expect(h.prompts()).toHaveLength(1)
    expect(h.entries("mcp-result")).toHaveLength(0)
    await h.dispose()
  })

  test("the ask its own call raised is rejected as published and fails the park with the diagnostic", async () => {
    const watch = new MemoryPermissionWatch()
    const h = harness({ turns: [DELEGATE_TURN] }, {
      hostTools: ["subagent"],
      permissionWatch: watch,
      cancelSettleMs: 300,
    })
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("go") })
    const toolCallId = await parked(turn1)
    // The native tool's assert published a pending ask for the call the park injected; a
    // Vibe-hosted session has nobody to answer it.
    await h.sessions.permissionAsked({
      sessionID: "session-1",
      action: "subagent",
      resources: ["general"],
      requestID: "per_1",
      toolCallId,
    })
    const diagnostic = await abandonedWith(h, "unattended permission ask")
    expect(diagnostic).toContain("subagent")
    expect(diagnostic).toContain('action:"subagent"')
    expect(diagnostic).toContain('resource:"general"')
    expect(diagnostic).toContain('effect:"allow"')
    expect(diagnostic).toContain("run the subagent call from OpenCode directly")
    // The reason is the closed step and Vibe's fixed MCP bound, not a missing UI:
    // §4.1 relays Vibe's own asks to OpenCode's prompt in this same session.
    expect(diagnostic).toContain("60 s")
    expect(diagnostic).not.toContain("no OpenCode UI")
    // Exactly that request was rejected, and the park failed closed.
    expect(watch.replies).toHaveLength(1)
    expect(watch.replies[0]).toMatchObject({ sessionID: "session-1", requestID: "per_1", decision: "reject" })
    expect(h.sessions.parkCount).toBe(0)
    await turn1.done
    // An ask for another session, or for another tool of the same one, is never touched.
    await h.sessions.permissionAsked({
      sessionID: "session-1",
      action: "edit",
      resources: ["a.txt"],
      requestID: "per_2",
      toolCallId: "call-somebody-else",
    })
    await h.sessions.permissionAsked({
      sessionID: "session-other",
      action: "subagent",
      resources: ["general"],
      requestID: "per_3",
      toolCallId,
    })
    expect(watch.replies).toHaveLength(1)
    await h.dispose()
  })

  test("an ask that names another call, or none, leaves the park alone", async () => {
    const { h, turn1, toolCallId } = await parkedTurn()
    try {
      // Another tool of the same session asks for the same action while the park waits: the
      // request is the user's to answer, and rejecting it by action alone would swallow it
      // and abandon a park nobody asked about.
      await h.sessions.permissionAsked({
        sessionID: "session-1",
        action: "subagent",
        requestID: "per_other",
        toolCallId: "call-of-another-tool",
      })
      expect(h.sessions.parkCount).toBe(1)
      // A payload naming no call at all is not evidence about this one either.
      await h.sessions.permissionAsked({ sessionID: "session-1", action: "subagent", requestID: "per_bare" })
      expect(h.sessions.parkCount).toBe(1)
      expect(h.events.some((entry) => entry.event === "park.abandoned")).toBe(false)
      // The park is still live: its own continuation resolves it normally.
      await h.settle({ prompt: continuation("delegate this", toolCallId, { type: "text", value: "done" }) })
      await turn1.done
      expect(h.events.some((entry) => entry.event === "park.abandoned")).toBe(false)
    } finally {
      await h.dispose()
    }
  })

  test("parks are bound to their own session", async () => {
    const h = harness({ turns: [DELEGATE_TURN, DELEGATE_TURN] }, { hostTools: ["subagent"] })
    await h.ready()
    const a = h.driveLive({ prompt: userPrompt("a"), sessionID: "session-a" })
    const b = h.driveLive({ prompt: userPrompt("b"), sessionID: "session-b" })
    const callA = await parked(a)
    const callB = await parked(b)
    expect(callA).not.toBe(callB)
    // Resolving one session's park leaves the other untouched.
    await h.settle({
      prompt: continuation("a", callA, { type: "text", value: "A result" }),
      sessionID: "session-a",
    })
    await a.done
    expect(mcpResult(h).content[0]!.text).toContain("A result")
    expect(h.events.some((entry) => entry.event === "park.abandoned")).toBe(false)
    await h.settle({
      prompt: continuation("b", callB, { type: "text", value: "B result" }),
      sessionID: "session-b",
    })
    await b.done
    expect(h.entries("mcp-result")).toHaveLength(2)
    expect(mcpResult(h, 1).content[0]!.text).toContain("B result")
    await h.dispose()
  })

  test("a resolved park is forgotten: a follow-up that replays the history still reaches Vibe", async () => {
    const h = harness({ turns: [DELEGATE_TURN, [{ text: "next answer" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
    const toolCallId = await parked(turn1)
    await h.settle({
      prompt: continuation("delegate this", toolCallId, { type: "text", value: "child ses_123 is working" }),
    })
    await turn1.done

    // The host keeps the injected call and its native result in session history, so
    // every later request replays them; the last message being the new user message
    // is what makes this a new prompt, not a continuation of the retired park.
    const followUp = await h.settle({
      prompt: [
        { role: "user", content: [{ type: "text", text: "delegate this" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId, toolName: "subagent", input: SUBAGENT_INPUT }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId,
              toolName: "subagent",
              output: { type: "text", value: "child ses_123 is working" },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "what next" }] },
      ],
    })
    expect(followUp.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[1]).toContain("what next")
    expect(h.sessions.parkCount).toBe(0)
    await h.dispose()
  })

  test("a steer-carrying continuation resolves the park and delivers the steer to Vibe in the same request", async () => {
    const h = harness({ turns: [DELEGATE_TURN, [{ text: "steered answer" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
    const toolCallId = await parked(turn1)
    // OpenCode promotes a steer typed while the native tool runs into the running
    // turn, recording it as a user message after the just-written tool result — so
    // the continuation's last tool message carries the result, but its last
    // message is the steer.
    const steered = h.settle({
      prompt: [
        { role: "user", content: [{ type: "text", text: "delegate this" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId, toolName: "subagent", input: SUBAGENT_INPUT }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId,
              toolName: "subagent",
              output: { type: "text", value: "child ses_123 is working in the background" },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "while it runs: focus on the tests" }] },
      ],
    })
    // Red before the widened match: the request queues behind the blocked turn and
    // the park is never resolved, so the MCP call never answers.
    await waitFor(
      () => (h.events.some((entry) => entry.event === "turn.continuation" || entry.event === "turn.queued") ? true : undefined),
      3_000,
    )
    expect(h.events.some((entry) => entry.event === "park.resolved")).toBe(true)
    const settled = await steered
    const first = await turn1.done
    expect(first.error).toBeUndefined()
    // The park resolved with the native result carried by that same tool message.
    const result = mcpResult(h)
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toContain("ses_123")
    expect(h.sessions.parkCount).toBe(0)
    // The steer reached Vibe in the same request: one follow-up prompt carrying it,
    // run to completion inside this very request — not a fresh turn queued behind
    // the blocked one.
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[1]).toContain("while it runs: focus on the tests")
    expect(h.events.filter((entry) => entry.event === "turn.ended")).toHaveLength(2)
    expect(text(settled.parts)).toContain("delegated")
    expect(finish(settled.parts)?.finishReason.unified).toBe("stop")
    expect(settled.error).toBeUndefined()
    await h.dispose()
  })

  test("a historical tool result does not resolve a live park; the correct result wins", async () => {
    const h = harness(
      { turns: [DELEGATE_TURN, DELEGATE_TURN, [{ text: "after" }]] },
      { hostTools: ["subagent"] },
    )
    await h.ready()
    // Round one parks and resolves, so its result becomes replayed history.
    const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
    const firstId = await parked(turn1)
    await h.settle({
      prompt: continuation("delegate this", firstId, { type: "text", value: "first round result" }),
    })
    await turn1.done
    expect(mcpResult(h, 0).content[0]!.text).toContain("first round result")
    const resolvedBefore = h.events.filter((entry) => entry.event === "park.resolved").length
    expect(resolvedBefore).toBe(1)

    // Round two parks a new call whose id is live in the registry.
    const turn2 = h.driveLive({ prompt: conversation("delegate this", "delegate again") })
    const secondId = await parked(turn2)
    expect(h.sessions.parkCount).toBe(1)

    // A request whose last tool message replays the retired round's result — with a
    // stale duplicate of the live call's result in an earlier tool message — is not
    // a continuation of the live park.
    const stale = h.driveLive({
      prompt: [
        { role: "user", content: [{ type: "text", text: "delegate this" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: firstId, toolName: "subagent", input: SUBAGENT_INPUT }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: firstId,
              toolName: "subagent",
              output: { type: "text", value: "first round result" },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "delegate again" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: secondId, toolName: "subagent", input: SUBAGENT_INPUT }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: secondId,
              toolName: "subagent",
              output: { type: "text", value: "STALE duplicate" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: firstId,
              toolName: "subagent",
              output: { type: "text", value: "first round result" },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "while it runs" }] },
      ],
    })
    await waitFor(
      () => (h.events.some((entry) => entry.event === "turn.continuation" || entry.event === "turn.queued") ? true : undefined),
      3_000,
    )
    // The live park survives: nothing resolved it with the historical or stale result.
    expect(h.sessions.parkCount).toBe(1)
    expect(h.events.filter((entry) => entry.event === "park.resolved").length).toBe(resolvedBefore)
    expect(h.entries("mcp-result")).toHaveLength(1)

    // The real continuation — its last tool message carries the live park's result —
    // resolves it, with the correct result rather than any earlier one.
    await h.settle({
      prompt: [
        { role: "user", content: [{ type: "text", text: "delegate this" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: firstId, toolName: "subagent", input: SUBAGENT_INPUT }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: firstId,
              toolName: "subagent",
              output: { type: "text", value: "first round result" },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "delegate again" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: secondId, toolName: "subagent", input: SUBAGENT_INPUT }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: secondId,
              toolName: "subagent",
              output: { type: "text", value: "correct second round result" },
            },
          ],
        },
      ],
    })
    await turn2.done
    const second = mcpResult(h, 1)
    expect(second.content[0]!.text).toContain("correct second round result")
    expect(second.content[0]!.text).not.toContain("STALE")
    expect(h.sessions.parkCount).toBe(0)
    // The stale-shaped request was not swallowed either: it queued and reached Vibe.
    const staleSettled = await stale.done
    expect(staleSettled.error).toBeUndefined()
    expect(h.prompts().some((prompt) => prompt.includes("while it runs"))).toBe(true)
    await h.dispose()
  })

  test("an abandoned park leaves the registry, so retained parks stay bounded", async () => {
    const h = harness({ turns: [DELEGATE_TURN] }, { hostTools: ["subagent"], cancelSettleMs: 300 })
    await h.ready()
    const abort = new AbortController()
    const turn1 = h.driveLive({ prompt: userPrompt("go"), signal: abort.signal })
    await parked(turn1)
    expect(h.sessions.parkCount).toBe(1)
    abort.abort()
    await turn1.done
    await waitFor(() => (h.entries("mcp-result").length > 0 ? true : undefined))
    expect(h.sessions.parkCount).toBe(0)
    await h.dispose()
  })

  test("a second bridged call in the same live turn is refused with an isError result, not injected", async () => {
    const h = harness(
      {
        turns: [
          [
            ...BRIDGED_CALL,
            { mcpCallAsync: { tool: "subagent", input: SUBAGENT_INPUT } },
            // The turn ends when the test says so, after the refusal was read and the
            // continuation resolved the first park: a fixed hold races both.
            { gate: "end-the-turn" },
            { text: "done" },
          ],
        ],
      },
      { hostTools: ["subagent"] },
    )
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("go") })
    const toolCallId = await parked(turn1)
    // Green: the second call is refused as an MCP result. Red: it is parked as well.
    await waitFor(() => (h.entries("mcp-result").length > 0 || parkInjected(h) > 1 ? true : undefined))
    expect(parkInjected(h)).toBe(1)
    expect(hostCallCount(turn1)).toBe(1)
    expect(parts(turn1.parts, "finish")).toHaveLength(1)
    const refused = mcpResult(h)
    expect(refused.isError).toBe(true)
    expect(refused.content[0]!.text).toContain("already parked")
    expect(h.sessions.parkCount).toBe(1)
    // The first park still resolves normally on its continuation.
    const settling = h.settle({
      prompt: continuation("go", toolCallId, { type: "text", value: "child ses_9 is working" }),
    })
    await waitFor(() => (h.sessions.parkCount === 0 ? true : undefined))
    h.open("end-the-turn")
    await settling
    await turn1.done
    // The continuation's result has to cross the bridge and the child's log after the turn
    // ends, so it is waited for, not assumed: one result is the refusal, two the delivery.
    await waitFor(() => (h.entries("mcp-result").length > 1 ? true : undefined))
    expect(mcpResult(h, 1).content[0]!.text).toContain("ses_9")
    expect(h.sessions.parkCount).toBe(0)
    await h.dispose()
  })
})

test("a native call settles before a waiting bridged call closes the stream", async () => {
  const h = harness(
    {
      turns: [
        [
          { call: { id: "n1", tool: "bash", input: { command: "git status" } } },
          ...BRIDGED_CALL,
          { gate: "native-done" },
          { update: { id: "n1", status: "completed", text: "clean" } },
          { gate: "end-the-turn" },
          { text: "done" },
        ],
      ],
    },
    { hostTools: ["subagent"] },
  )
  try {
    await h.ready()
    const turn = h.driveLive({ prompt: userPrompt("go") })
    await waitFor(() =>
      h.events.some((event) => event.event === "park.waiting" || event.event === "park.injected") || undefined,
    )
    expect(parkInjected(h)).toBe(0)
    h.open("native-done")
    const toolCallId = await parked(turn)
    const order = turn.parts.flatMap((part) => {
      if (part.type === "tool-call" || part.type === "tool-result") return [`${part.type}:${part.toolCallId}`]
      return part.type === "finish" ? [part.type] : []
    })
    expect(order).toEqual(["tool-call:n1", "tool-result:n1", `tool-call:${toolCallId}`, "finish"])
    const settling = h.settle({ prompt: continuation("go", toolCallId, { type: "text", value: "resolved" }) })
    await waitFor(() => (h.sessions.parkCount === 0 ? true : undefined))
    h.open("end-the-turn")
    await settling
    await turn.done
  } finally {
    h.open("native-done")
    h.open("end-the-turn")
    await h.dispose()
  }
})

describe("the wake ledger", () => {
  test("two rounds of the same child, distinct notification ids, are both delivered", async () => {
    const h = harness({ turns: [[{ text: "one" }], [{ text: "two" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    const round = wakeBlock("the same round")
    await h.drive({ prompt: userPrompt(round), wakes: ["msg_round1"] })
    // Identical content, a new id: content is never the identity, so the second
    // round still delivers even though its text is byte-identical to the first.
    await h.drive({ prompt: conversation(round, round), wakes: ["msg_round2"] })
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[0]).toContain("the same round")
    expect(h.prompts()[1]).toContain("the same round")
    const row = h.storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[] }
    expect(row.wakes).toEqual(["msg_round1", "msg_round2"])
    await h.dispose()
  })

  test("two notifications in one request become one prompt carrying both, and the count advances by one", async () => {
    const h = harness({ turns: [[{ text: "both" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    await h.drive({
      prompt: conversation(wakeBlock("first"), wakeBlock("second")),
      wakes: ["msg_1", "msg_2"],
    })
    expect(h.prompts()).toHaveLength(1)
    expect(h.prompts()[0]).toContain("first")
    expect(h.prompts()[0]).toContain("second")
    const row = h.storage.values.get(STORAGE_SESSION + "session-1") as {
      seen?: { count: number }
      messages?: number
      wakes?: string[]
    }
    // One prompt carried both blocks: two delivered messages, one accepted prompt.
    expect(row.seen?.count).toBe(2)
    expect(row.messages).toBe(1)
    expect(row.wakes).toEqual(["msg_1", "msg_2"])
    await h.dispose()
  })

  test("a committed notification id is refused after a reload, and nothing is sent", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "wake" }]] }, { hostTools: ["subagent"], storage })
    await h.ready()
    await h.drive({ prompt: userPrompt(wakeBlock("done")), wakes: ["msg_r"] })
    const row = storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[] }
    expect(row.wakes).toEqual(["msg_r"])
    await h.dispose()

    // The plugin is reloaded on the same storage and the same notification arrives again.
    const revived = harness({ turns: [[{ text: "never" }]] }, { hostTools: ["subagent"], storage })
    await revived.ready()
    const second = await revived.settle({ prompt: conversation(wakeBlock("done")), wakes: ["msg_r"] })
    expect(String(second.error)).toContain("already delivered")
    expect(revived.prompts()).toHaveLength(0)
    await revived.dispose()
  })

  test("the pending set is fed by inbox events and drained by delivery", async () => {
    const h = harness({ turns: [[{ text: "woken" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "msg_in",
      item: { type: "synthetic", payload: { metadata: { source: "subagent" } } },
    })
    // Not a subagent synthetic: never enters the pending set.
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "msg_other",
      item: { type: "synthetic", payload: { metadata: { source: "shell" } } },
    })
    expect(h.sessions.wakeIdsFor("session-1", ["msg_in", "msg_other", "msg_x"])).toEqual(["msg_in"])
    await h.drive({ prompt: userPrompt(wakeBlock("woken")), wakes: ["msg_in"] })
    // Delivered: out of the pending set, committed in the row.
    expect(h.sessions.wakeIdsFor("session-1", ["msg_in"])).toEqual([])
    const row = h.storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[] }
    expect(row.wakes).toEqual(["msg_in"])
    await h.dispose()
  })

  test("a cancelled notification id leaves the pending set and never the row's committed ones", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "one" }], [{ text: "two" }]] }, { hostTools: [], storage })
    await h.ready()
    const enqueued = (inboxID: string) => ({
      sessionID: "session-1",
      inboxID,
      item: { type: "synthetic", payload: { metadata: { source: "subagent" } } },
    })
    h.sessions.inboxEvent("session.inbox.enqueued", enqueued("msg_pending"))
    h.sessions.inboxEvent("session.inbox.enqueued", enqueued("msg_delivered"))
    expect(h.sessions.wakeIdsFor("session-1", ["msg_pending", "msg_delivered"])).toEqual([
      "msg_pending",
      "msg_delivered",
    ])
    // One request carries the second id, so the row commits it.
    await h.drive({ prompt: userPrompt(wakeBlock("delivered")), wakes: ["msg_delivered"] })
    // The host cancels both messages. The one no request carried must not be published:
    // its result was withdrawn, and the `context` hook reads the pending set alone.
    h.sessions.inboxEvent("session.inbox.cancelled", { sessionID: "session-1", inboxID: "msg_pending" })
    h.sessions.inboxEvent("session.inbox.cancelled", { sessionID: "session-1", inboxID: "msg_delivered" })
    expect(h.sessions.wakeIdsFor("session-1", ["msg_pending", "msg_delivered"])).toEqual([])
    // The committed id is the row's, not the pending set's, so the cancellation cannot
    // take it back: the row the next turn writes still lists it, and the withdrawn id is
    // in no row at all.
    await h.drive({ prompt: conversation(wakeBlock("delivered"), "next") })
    // SAFETY: the row is this plugin's own session record, written by the turn above.
    const row = storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[]; pending?: string[] }
    expect(row.wakes).toEqual(["msg_delivered"])
    expect(row.pending ?? []).toEqual([])
    await h.dispose()
  })

  test("an enqueued notification that no request carried survives a reload", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { hostTools: [], storage })
    await h.ready()
    // A first turn, so a session row exists at all.
    await h.drive({ prompt: userPrompt("hello") })
    // The child's result lands between two requests, which is the case a reload loses.
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "msg_after",
      item: { type: "synthetic", payload: { metadata: { source: "subagent" } } },
    })
    // An ordinary turn, carrying no wake, still writes the row.
    await h.drive({ prompt: conversation("hello", "two") })
    const row = storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[]; pending?: string[] }
    // Neither delivered nor committed: it must not look unread from Vibe's side…
    expect(row.wakes).toBeUndefined()
    // …but it must be on disk, or the reload has nothing to restore.
    expect(row.pending).toEqual(["msg_after"])
    await h.dispose()

    const revived = harness({ turns: [[{ text: "resumed" }], [{ text: "woken" }]] }, { hostTools: [], storage })
    await revived.ready()
    // Nothing is loaded yet: `restore()` is called from `turn()`, and the `context`
    // hook that reads `wakeIdsFor` runs before the request reaches `turn()` — so the
    // first request after a reload cannot publish a restored id.
    expect(revived.sessions.wakeIdsFor("session-1", ["msg_after"])).toEqual([])
    // One ordinary request loads the row. It extends the delivered history, so it
    // continues the same Vibe session instead of reseeding it.
    await revived.drive({ prompt: conversation("hello", "two", "resume") })
    // Now the pending set is in memory, so the context hook can publish the id.
    expect(revived.sessions.wakeIdsFor("session-1", ["msg_after", "msg_other"])).toEqual(["msg_after"])
    // And it is delivered rather than refused as already committed.
    await revived.drive({ prompt: conversation("hello", "two", "resume", wakeBlock("late")), wakes: ["msg_after"] })
    expect(revived.prompts()).toHaveLength(2)
    const after = storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[]; pending?: string[] }
    expect(after.wakes).toEqual(["msg_after"])
    expect(after.pending ?? []).toEqual([])
    await revived.dispose()
  })

  test("a delivered id leaves the pending set on acceptance, and stays out of it afterwards", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { hostTools: [] })
    await h.ready()
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "msg_one",
      item: { type: "synthetic", payload: { metadata: { source: "subagent" } } },
    })
    expect(h.sessions.wakeIdsFor("session-1", ["msg_one"])).toEqual(["msg_one"])
    await h.drive({ prompt: userPrompt(wakeBlock("one")), wakes: ["msg_one"] })
    expect(h.sessions.wakeIdsFor("session-1", ["msg_one"])).toEqual([])
    const row = h.storage.values.get(STORAGE_SESSION + "session-1") as { pending?: string[] }
    expect(row.pending ?? []).toEqual([])
    await h.dispose()
  })

  test("an id the row already commits is never restored as pending, so the session is not wedged", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "wake" }]] }, { hostTools: [], storage })
    await h.ready()
    await h.drive({ prompt: userPrompt(wakeBlock("done")), wakes: ["msg_x"] })
    // The row a stale writer would leave: the id is committed, and still listed as never
    // carried. Only the ledger decides; the pending list cannot contradict it.
    const delivered = storage.values.get(STORAGE_SESSION + "session-1") as Record<string, unknown>
    expect(delivered.wakes).toEqual(["msg_x"])
    storage.values.set(STORAGE_SESSION + "session-1", { ...delivered, pending: ["msg_x"] })
    await h.dispose()

    const revived = await restarted(storage)
    // One ordinary turn loads the row.
    await revived.drive({ prompt: conversation(wakeBlock("done"), "next") })
    // A delivered id is not undelivered, so the `context` hook must publish nothing: an
    // id in both sets is refused by the admission gate on every request that carries it.
    expect(revived.sessions.wakeIdsFor("session-1", ["msg_x"])).toEqual([])
    // With nothing published, the next request goes through instead of being refused.
    const following = await revived.settle({ prompt: conversation(wakeBlock("done"), "next", "again") })
    expect(following.error).toBeUndefined()
    expect(revived.prompts()).toHaveLength(2)
    await revived.dispose()
  })

  test("an id the ledger already commits is never enqueued again, in memory or in the row", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "one" }], [{ text: "two" }]] }, { hostTools: [], storage })
    await h.ready()
    await h.drive({ prompt: userPrompt(wakeBlock("dup")), wakes: ["msg_dup"] })
    // The same notification id arrives again after it was delivered.
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "msg_dup",
      item: { type: "synthetic", payload: { metadata: { source: "subagent" } } },
    })
    // Delivered already, so it cannot also be pending.
    expect(h.sessions.wakeIdsFor("session-1", ["msg_dup"])).toEqual([])
    // An ordinary turn carries that reading into the row.
    await h.drive({ prompt: conversation(wakeBlock("dup"), "two") })
    const row = storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[]; pending?: string[] }
    expect(row.wakes).toEqual(["msg_dup"])
    expect(row.pending ?? []).toEqual([])
    await h.dispose()

    const revived = await restarted(storage)
    await revived.drive({ prompt: conversation(wakeBlock("dup"), "two", "resume") })
    // Nothing was restored as pending, and the session accepts the next request instead
    // of refusing it as an already-delivered notification.
    expect(revived.sessions.wakeIdsFor("session-1", ["msg_dup"])).toEqual([])
    const next = await revived.settle({ prompt: conversation(wakeBlock("dup"), "two", "resume", "again") })
    expect(next.error).toBeUndefined()
    expect(revived.prompts()).toHaveLength(2)
    await revived.dispose()
  })
})

/** The two-message continuation for the second-round deny test. */
function continuation2(
  first: string,
  second: string,
  toolCallId: string,
  output: LanguageModelV3ToolResultOutput,
): LanguageModelV3Prompt {
  return [
    { role: "user", content: [{ type: "text", text: first }] },
    { role: "user", content: [{ type: "text", text: second }] },
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId, toolName: "subagent", input: SUBAGENT_INPUT }],
    },
    { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "subagent", output }] },
  ]
}

describe("the provider stream hand-off", () => {
  /** Reads one provider stream to its end, the way the host consumes it. */
  async function collect(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
    const list: LanguageModelV3StreamPart[] = []
    const reader = stream.getReader()
    for (;;) {
      const next = await reader.read()
      if (next.done) return list
      list.push(next.value)
    }
  }

  /** The headers the `model.request` hook wrote, routed to this harness's runtime. */
  function headersFor(h: Harness): Record<string, string> {
    return {
      [SESSION_HEADER]: "session-1",
      [KIND_HEADER]: "primary",
      [AGENT_HEADER]: "build",
      [ROUTE_HEADER]: h.dir,
    }
  }

  /** Registers this harness's runtime and opens one injecting request's stream. */
  async function injecting(h: Harness, signal?: AbortSignal) {
    register(h.dir, h.sessions)
    const model = new VibeLanguageModel("test-model")
    const head = headersFor(h)
    const first = (
      await model.doStream({
        prompt: userPrompt("delegate this"),
        tools: [...PASSED_TOOLS],
        headers: head,
        ...(signal === undefined ? {} : { abortSignal: signal }),
      })
    ).stream
    return { model, head, first }
  }

  /**
   * Reads one provider stream to its end and fails loudly when it never closes. The
   * budget is only the guard that turns that hang into a failed assertion: the close
   * itself is event-driven, and the turn cannot end while its park is outstanding.
   */
  async function closedAtOnce(stream: ReadableStream<LanguageModelV3StreamPart>) {
    const closed = await Promise.race([
      collect(stream).then((list) => ({ list, closed: true as const })),
      new Promise<{ list: undefined; closed: false }>((resolve) =>
        setTimeout(() => resolve({ list: undefined, closed: false }), 20_000),
      ),
    ])
    expect(closed.closed).toBe(true)
    return closed.list ?? []
  }

  /** The shape every hand-off closes with: the injected call, one `tool-calls` finish. */
  function handOff(h: Harness, delivered: ReadonlyArray<LanguageModelV3StreamPart>) {
    const call = toolCalls(delivered).find((part) => part.toolCallId.startsWith("host-"))
    expect(call).toBeDefined()
    expect(h.sessions.parkCount).toBe(1)
    expect(finish(delivered)?.finishReason.unified).toBe("tool-calls")
    return call!
  }

  test("the injecting request's stream closes while the park is still injected; the continuation request finishes the turn", async () => {
    const h = harness({ turns: [DELEGATE_TURN] }, { hostTools: ["subagent"] })
    await h.ready()
    try {
      const { model, head, first } = await injecting(h)
      // Red before the hand-off: the stream was welded to the whole ACP turn, so it
      // cannot complete while the park is still injected — the turn waits on the park,
      // the park on the continuation, the continuation on this very stream closing.
      const firstParts = await closedAtOnce(first)
      // The stream ended with the injected host call and a `tool-calls` finish
      // while the park is still injected: the turn keeps running, detached.
      handOff(h, firstParts)
      const call = toolCalls(firstParts).find((part) => part.toolCallId.startsWith("host-"))
      expect(call?.providerExecuted).toBeUndefined()
      expect(finish(firstParts)?.finishReason.unified).toBe("tool-calls")
      // The rest of the turn is not in the closed stream.
      expect(text(firstParts)).not.toContain("delegated")

      // The continuation request carries the native result; its own stream is
      // what the rest of the turn — and its real finish — lands in.
      const second = (
        await model.doStream({
          prompt: continuation("delegate this", call!.toolCallId, {
            type: "text",
            value: "child ses_123 is working in the background",
          }),
          headers: head,
        })
      ).stream
      const rest = await collect(second)
      expect(h.sessions.parkCount).toBe(0)
      expect(mcpResult(h).content[0]!.text).toContain("ses_123")
      expect(h.events.some((entry) => entry.event === "park.resolved")).toBe(true)
      expect(text(rest)).toContain("delegated")
      expect(finish(rest)?.finishReason.unified).toBe("stop")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test("a detached turn the continuation never reaches fails its park closed at turn end, and the closed stream takes nothing more", async () => {
    const h = harness(
      {
        turns: [
          [
            ...BRIDGED_CALL,
            // The park is injected and this request's stream closes; then the test lets
            // the turn end on its own with the park still outstanding: no continuation
            // is ever sent.
            { gate: "end-the-turn" },
            { text: "a tail no open stream can carry" },
          ],
        ],
      },
      { hostTools: ["subagent"] },
    )
    await h.ready()
    try {
      const { first } = await injecting(h)
      const delivered = await collect(first)
      handOff(h, delivered)

      // The detached turn ends with its park still injected. The park is failed
      // closed there — the bridge answers the waiting tools/call instead of
      // leaving it to Vibe's MCP bound — and leaves the registry.
      h.open("end-the-turn")
      await waitFor(() => (h.entries("mcp-result").length > 0 ? true : undefined))
      const abandoned = mcpResult(h)
      expect(abandoned.isError).toBe(true)
      expect(abandoned.content[0]!.text).toContain("abandoned")
      expect(abandoned.content[0]!.text).toContain("turn ended")
      expect(
        h.events.some((entry) => entry.event === "park.abandoned" && String(entry.data?.reason) === "turn ended"),
      ).toBe(true)
      expect(h.sessions.parkCount).toBe(0)
      expect(h.events.some((entry) => entry.event === "turn.ended")).toBe(true)

      // That completion reached the stream closed at the hand-off as nothing: no
      // second close, no error part, no part after the finish, and no tail.
      expect(parts(delivered, "finish")).toHaveLength(1)
      expect(parts(delivered, "error")).toHaveLength(0)
      expect(delivered[delivered.length - 1]?.type).toBe("finish")
      expect(text(delivered)).not.toContain("a tail no open stream can carry")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test("a cancel landing in the hand-off window, after the close and before the rebind, fails the park closed", async () => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
            { permission: { id: "c1" } },
            // Awaited, as Vibe's own bridged call blocks its turn, so the park is
            // certainly injected by the time the stream closes at the hand-off.
            { mcpCall: { tool: "subagent", input: SUBAGENT_INPUT } },
            { text: "a tail behind the cancel" },
          ],
        ],
      },
      { hostTools: ["subagent"], cancelSettleMs: 300 },
    )
    await h.ready()
    try {
      const abort = new AbortController()
      const { model, head, first } = await injecting(h, abort.signal)
      // Returns only once the hand-off closed the stream, so the abort below is
      // strictly inside the window: closed stream, park injected, no rebind yet.
      const delivered = await collect(first)
      const call = handOff(h, delivered)

      // The cancel of the step that just ended. The stream it would have cancelled
      // is closed, so only the request's own signal can carry it — and it must
      // still reach the detached turn, or the park outlives every way to answer it.
      abort.abort()
      // The abort reached the detached turn and failed its park closed there. Vibe's
      // notice is best effort and §3.5 terminates the job in this window, so whether the
      // child read it is not observable — the plugin's own record is what is pinned.
      expect(await abandonedWith(h, "fenced: aborted")).toContain("abandoned")
      expect(h.sessions.parkCount).toBe(0)

      // The close the cancel provoked, and the turn's own end, never touched the
      // already-closed stream.
      expect(parts(delivered, "finish")).toHaveLength(1)
      expect(parts(delivered, "error")).toHaveLength(0)
      expect(text(delivered)).not.toContain("a tail behind the cancel")

      // A continuation that arrives after the abandonment is discarded, never
      // replayed, and no prompt is sent for it.
      const late = (
        await model.doStream({
          prompt: continuation("delegate this", call!.toolCallId, { type: "text", value: "late native result" }),
          headers: head,
        })
      ).stream
      const lateParts = await collect(late)
      expect(finish(lateParts)?.finishReason.raw).toBe("abandoned")
      // Discarded, and no prompt for it: a replayed result would have sent one. Whether
      // Vibe got the first answer at all is not observable — §3.5 killed it — and a second
      // one is impossible from the bridge's side, which drops a park on its first answer.
      expect(h.events.some((entry) => entry.event === "park.late_result")).toBe(true)
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })
})
