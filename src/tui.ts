// The plugin's TUI entrypoint (D8, ARCHITECTURE §3.10, §3.11, §3.12).
//
// The server part decides every warning and error and has no surface of its own, so it keeps
// them in a log and publishes them over its own rpc (§3.10). This is the surface that shows
// them: one toast at the top of the session, when they happen and — through `pending` — when
// this process starts after they did.
//
// This is also where `vibe-agent.json` is read, for the same reason the server reads it: the
// host hands a server-reported TUI plugin no plugin options at all
// (`packages/tui/src/plugin/context.tsx`, `serverTuiPlugins`), so an entrypoint that judged only
// `options` judged a different runtime than the server had refused. The file is what both parts
// read, and the reading stays even when the server answers: an unreachable server, or a build
// whose rpc registration failed, must not make this process silent.
//
// Both readings share one `Notifier`, so a problem the server already reported is not toasted a
// second time in the surface's own words: the dedupe key is the notice itself, and the wording
// of the one notice both parts can raise comes from `notices.ts`.

import type { Plugin } from "@opencode/plugin/tui"
import type { PluginOptions } from "@opencode/plugin"
import { PLUGIN_ID } from "./config.ts"
import { LogFile } from "./log.ts"
import {
  COST_EVENT_TYPE,
  NOTICE_EVENT_TYPE,
  NOTICE_TITLE,
  NOTICES_RPC,
  isNotice,
  isSpend,
  runtimePlaceholder,
  type NoticeLevel,
  type PendingOutput,
} from "./notices.ts"
import type { RenderContext } from "@opentui/core"
import { format } from "./model/cost.ts"
import { Notifier, type ToastOptions } from "./notify.ts"
import { binarySetting, readSettings, resolveOptions, settingsPath, settingsWarning } from "./settings.ts"
import { resolveRuntime, type LocateOptions, type RuntimeResolution, type VersionProbe } from "./runtime/locate.ts"

export interface StartupToast {
  readonly title: string
  readonly message: string
}

/** One thing the TUI says at startup, at the level it says it at. */
export interface StartupNotice {
  readonly level: NoticeLevel
  readonly message: string
}

/** What the entrypoint reads besides the environment: the file and the probe, injectable. */
export interface StartupOptions extends LocateOptions {
  /** The settings file to read; the environment's own by default. */
  readonly settings?: string
  /** The `--version` probe; injectable so a test spawns nothing, as `resolveRuntime` takes it. */
  readonly run?: VersionProbe
  readonly probeTimeoutMs?: number
}

/**
 * The two host APIs this entry reads, narrower than the host's own types on purpose: a fake
 * that answers `pending` and hands back a handler is the whole rig a test needs, and nothing
 * here depends on the rest of a TUI context.
 */
export interface NoticeHost {
  /** `ctx.ui.toast`: the one surface a TUI plugin has (§3.10). */
  readonly ui: { readonly toast: { readonly show: (toast: ToastOptions) => void } }
  /** `ctx.client.rpc`: the plugin's `pending` method, over the host's own client. */
  readonly client: {
    readonly rpc: (definition: typeof NOTICES_RPC) => {
      readonly pending: () => Promise<PendingOutput>
    }
  }
  /** `ctx.data.on`: the bus the `rpc.*` events arrive on. */
  readonly data: {
    readonly on: (
      type: typeof NOTICE_EVENT_TYPE,
      handler: (event: { readonly data?: unknown }) => void,
    ) => () => void
  }
}

/**
 * The runtime notice, or `undefined` when a usable runtime resolved. One function, so every
 * surface words the same failure the same way: the wording itself is `runtimePlaceholder`, which
 * the server part raises too (§3.10).
 */
function runtimeNotice(resolved: RuntimeResolution): StartupNotice | undefined {
  if (resolved.runtime !== undefined) return undefined
  return { level: "error", message: runtimePlaceholder(resolved.error) }
}

/**
 * What one TUI startup says, in order: what the settings file had to ignore, what an option
 * this part cannot honour cost, then the runtime. This runs the same `resolveRuntime`
 * activation runs — a second read of the same facts, not a second copy of the rule — and one
 * bounded `--version` spawn at startup.
 */
export async function startupNotices(options: PluginOptions, locate: StartupOptions = {}): Promise<StartupNotice[]> {
  const path = locate.settings ?? settingsPath(locate.env, locate.home)
  const file = readSettings(path)
  const notices: StartupNotice[] = []
  const ignored = settingsWarning(path, file)
  if (ignored !== undefined) notices.push({ level: "warning", message: ignored })
  const merged = resolveOptions({ pluginOptions: options, file, path })
  for (const message of merged.warnings) notices.push({ level: "warning", message })
  const binary = binarySetting(merged.settings.binary)
  const resolved = await resolveRuntime(binary === undefined ? locate : { ...locate, binary })
  const failure = runtimeNotice(resolved)
  if (failure !== undefined) notices.push(failure)
  return notices
}

/**
 * What one TUI startup says about the runtime alone, or `undefined` when there is nothing to
 * say. Kept apart from `startupNotices` so a caller with no settings file in hand reads the
 * same sentence without reading one.
 */
export async function startupToast(
  options: PluginOptions,
  locate: StartupOptions = {},
): Promise<StartupToast | undefined> {
  const binary = binarySetting(options.binary)
  const resolved = await resolveRuntime(binary === undefined ? locate : { ...locate, binary })
  const notice = runtimeNotice(resolved)
  return notice === undefined ? undefined : { title: NOTICE_TITLE, message: notice.message }
}

/**
 * Shows every notice the server part has raised, now and as it raises them, and answers the way
 * to stop.
 *
 * The subscription comes first, so a notice raised while `pending` is being answered is not
 * lost; the replay after it is what that subscription cannot cover, and the notifier's dedupe is
 * what keeps the overlap from arriving twice. A host that cannot answer — an older build, a
 * failed registration, a server that went away — costs the replay and not the surface.
 */
export async function followNotices(notifier: Notifier, host: NoticeHost): Promise<() => void> {
  let stop = () => {}
  try {
    stop = host.data.on(NOTICE_EVENT_TYPE, (event) => {
      if (isNotice(event.data)) notifier.show(event.data)
    })
    const answered = await host.client.rpc(NOTICES_RPC).pending()
    for (const entry of answered.notices) if (isNotice(entry)) notifier.show(entry)
  } catch {
    // The surface this process has is the toast below (§2.4): nothing to report, and nothing
    // to fail a startup for.
  }
  return stop
}

/**
 * One TUI startup: the surface, the server's notices, and this process's own reading of the
 * same facts, all through one notifier. Returns the cleanup the host runs when the plugin goes
 * away.
 *
 * The notifier writes the plugin's own log file as well as stderr (§3.11): what this process
 * raises on its own — a runtime it could not resolve while no server answered — is the notice a
 * report needs most, and a line that only reached this process's stderr is a line the host did
 * not record. What the server already raised arrives through `show`, which writes nothing.
 */
export async function startupSurface(
  host: NoticeHost,
  options: PluginOptions,
  locate: StartupOptions = {},
): Promise<() => void> {
  const log = new LogFile()
  const notifier = new Notifier({ surface: { show: (toast) => host.ui.toast.show(toast) }, write: (line) => log.line(line) })
  const stop = await followNotices(notifier, host)
  for (const notice of await startupNotices(options, locate)) notifier.notify(notice.level, notice.message)
  return stop
}

/**
 * What the footer claim reads besides the plugin: the slot tree, the plugin's own rpc and the
 * bus. Narrower than the host's own types on purpose, so a fake that answers `cost` and hands
 * back a store is the whole rig a test needs.
 *
 * The figure is a plain string. Solid's `JSX.Element` includes `string`, so a claim needs no JSX
 * and no `solid-js` import — which is what lets this module keep the constraint above: the peer
 * exists only inside the host.
 */
export interface CostHost {
  /** `ctx.ui.slot`: the footer boundary this claim appends to. */
  readonly ui: {
    readonly slot: (claim: {
      readonly append: "prompt.footer.status"
      readonly render: (input: { readonly sessionID?: string }) => Renderable | undefined
    }) => () => void
  }
  /** `ctx.client.rpc`: the `cost` method, for a session that moved before this process started. */
  readonly client: {
    readonly rpc: (definition: typeof NOTICES_RPC) => {
      readonly cost: (input: { readonly sessionID: string }) => Promise<{ readonly usd?: number }>
    }
  }
  /** `ctx.data.on`: the live channel. */
  readonly data: {
    readonly on: (
      type: typeof COST_EVENT_TYPE,
      handler: (event: { readonly data?: unknown }) => void,
    ) => () => void
  }
  /**
   * `ctx.renderer`: the CLI renderer the host draws with. A slot's element has to be one of its
   * renderables — a bare string is refused (`rendered bare text; wrap it in <text>`) — so the
   * footer builds its text node here rather than returning a string.
   */
  readonly renderer: RenderContext
  /** The host's text class, or undefined when its module could not be loaded. */
  readonly text: TextElement | undefined
  /**
   * `ctx.storage.store`: the host's own reactive store. Reading it inside `render` is what makes
   * the footer follow the figure without owning a signal, because the host re-runs the claim when
   * what it read changes.
   */
  readonly storage: {
    readonly store: (
      key: string,
      options: { readonly initial: Record<string, number> },
    ) => readonly [Record<string, number>, (mutation: (draft: Record<string, number>) => void) => Promise<void>]
  }
}

/** The store key this process keeps the figures under. */
const COST_STORE = "cost"

/**
 * The footer's reading of §3.6: what each session spent, shown beside the prompt.
 *
 * A session that moved while this process was not listening is asked about once, on its first
 * render, because a claim renders synchronously and cannot await. The answer is written into the
 * host's store, which is what re-renders the claim.
 */
/**
 * The sentence the footer shows. Named and exported because it is the one part of the claim that
 * decides what a user reads, and it is worth testing without a renderer.
 */
export function costLabel(usd: number): string {
  return `Vibe ≈ ${format(usd)}`
}

/** A slot element: the host's own text renderable, built from its own class. */
type Renderable = object

/** The host's `TextRenderable`, as the class this build constructs with. */
export type TextElement = new (context: RenderContext, options: { readonly content: string }) => Renderable

/**
 * The host's own text class, from the module its renderer was built with.
 *
 * A TUI plugin's modules are loaded through the host's Bun plugin, which maps `@opentui/core` to
 * the instance the host renders with (`createRuntimePlugin`), so this import reaches that class
 * rather than a second copy. It is resolved before the claim is made, because a claim renders
 * synchronously and cannot await; a host that cannot answer costs the figure, never the entry.
 */
async function loadText(): Promise<TextElement | undefined> {
  try {
    const module: { TextRenderable?: TextElement } = await import("@opentui/core")
    return module.TextRenderable
  } catch {
    return undefined
  }
}

/** One figure as the element the host draws, or nothing when this host cannot build one. */
function textFor(content: string, renderer: RenderContext, Text: TextElement | undefined): Renderable | undefined {
  if (Text === undefined) return undefined
  try {
    return new Text(renderer, { content })
  } catch {
    // A host whose renderer refuses the options shows no figure rather than a broken claim.
    return undefined
  }
}

export function followCost(host: CostHost): () => void {
  const [spent, setSpent] = host.storage.store(COST_STORE, { initial: {} })
  const asked = new Set<string>()
  const ask = (sessionID: string) => {
    asked.add(sessionID)
    void host
      .client.rpc(NOTICES_RPC)
      .cost({ sessionID })
      .then((answer) => {
        // A figure the server could not name is no figure: nothing is written for a session
        // whose model has no published price.
        const usd = answer?.usd
        if (usd === undefined || !Number.isFinite(usd)) return
        void setSpent((draft) => {
          draft[sessionID] = usd
        })
      })
      .catch(() => {
        // A surface that cannot reach the server shows no figure rather than a wrong one, and
        // asks again on the next mount.
        asked.delete(sessionID)
      })
  }
  // The element for the figure on screen, and the figure it was built from: a claim renders on
  // every store change, and rebuilding an identical text node each time would leak one per render.
  let shown: { readonly text: string; readonly element: Renderable | undefined } | undefined
  const elementFor = (text: string) => {
    if (shown?.text === text) return shown.element
    const element = textFor(text, host.renderer, host.text)
    shown = { text, element }
    return element
  }
  const stop = host.ui.slot({
    append: "prompt.footer.status",
    render: (input) => {
      const sessionID = input.sessionID
      if (sessionID === undefined) return undefined
      const usd = spent[sessionID]
      if (usd === undefined && !asked.has(sessionID)) ask(sessionID)
      if (usd === undefined) return undefined
      return elementFor(costLabel(usd))
    },
  })
  const detach = host.data.on(COST_EVENT_TYPE, (event) => {
    const payload = event.data
    if (!isSpend(payload)) return
    void setSpent((draft) => {
      draft[payload.sessionID] = payload.usd
    })
  })
  return () => {
    detach()
    stop()
  }
}

// Written against `Definition` rather than through `Plugin.define`, which only returns its
// argument: the package's TUI entry re-exports Solid helpers, and their `solid-js` peer exists
// only inside the host, so importing it here would make this module demand the host's
// dependencies.
const plugin: Plugin.Definition = {
  id: PLUGIN_ID,
  setup: ({ ui, options, client, data, storage, renderer }) =>
    loadText().then((text) => {
      const cost = followCost({ ui, client, data, storage, renderer, text })
      return startupSurface({ ui, client, data }, options).then((stop: () => void) => () => {
        cost()
        stop()
      })
    }),
}

export default plugin
