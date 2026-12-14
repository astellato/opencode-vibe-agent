// The title bridge (ARCHITECTURE §3.3).
//
// OpenCode asks a provider for a title before Vibe has a session to name: the
// title request is built from the first user message and runs beside the primary
// turn. Vibe does name its own sessions, but only after that turn has started.
// This module turns OpenCode's title request into a deterministic first title,
// and the session registry later replaces it with the title Vibe reports. A
// non-Vibe `agents.title.model` keeps its own answer: the plugin's title hook is
// provider-scoped, so it is never called for that request.

import type { SessionTitle } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import { CONTROL } from "./redact.ts"

/** The slice of the session registry the title hook reads and writes. */
export interface TitleSessions {
  /** The last title Vibe reported for this OpenCode session, if one arrived. */
  title(sessionID: string): string | undefined
  /** Records the title this plugin wrote to the OpenCode session. */
  claim(sessionID: string, title: string): void
}

/**
 * Whether a Vibe title may replace what the OpenCode session carries (§3.3): only a
 * title this plugin wrote, or no title at all. OpenCode publishes a title hook's
 * `result` after the hook returns, so a session that is still untitled, or still
 * carries that result, is the plugin's to name; anything else is a rename and stands.
 */
export function mayAdopt(current: string | undefined, owned: ReadonlyArray<string>): boolean {
  return current === undefined || owned.includes(current)
}

/** OpenCode's own title limit (`packages/core/src/session/title.ts:20`). */
const MAX_TITLE_LENGTH = 100

/** Lines the title request adds around the message it asks to name. */
const PROMPT_LINE =
  /^(Here is (the first message|the conversation so far)|Reply with only|Current title:|Original request:|Recent conversation:)/i

const GENERIC = new Set(["new session", "untitled session", "untitled"])
/**
 * Vibe previews the first message it received, and this provider always wraps the
 * OpenCode transcript in `<opencode-transcript>` / `<opencode-system>` blocks.
 * Such a preview is not a title: only a generated Vibe title comes back as prose.
 */
const PROVIDER_WRAPPER = /<opencode-(transcript|system)>/i


/**
 * The title the plugin supplies when Vibe has not named the session yet: the
 * first line of the first user message the title request carries. The request
 * wraps that message in `<message>` or `<conversation>`, so the wrapper is read
 * first and the prompt's own lines are skipped. Never empty: a title request
 * OpenCode is waiting on must be answered, and "Vibe session" is honest about
 * what is known.
 */
export function fallbackTitle(messages: SessionTitle["messages"]): string {
  const text = userText(messages)
  const source = tagged(text, "message") ?? tagged(text, "conversation") ?? text
  const line = source
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.length > 0 && !PROMPT_LINE.test(item))
  return cleanTitle(line ?? "") ?? "Vibe session"
}

/**
 * One title as OpenCode stores it: one line, no wrapping quotes, at most 100
 * characters. Vibe's own titles are already short; a first-message preview can
 * be the whole prompt, so the limit is applied here too. An empty or generic
 * value is not a title and returns undefined.
 *
 * The title is stored by the host and printed by a TUI, so the control characters
 * `\s` leaves alone are stripped first: a first message may carry a terminal escape,
 * and a surface that renders one obeys it.
 */
export function cleanTitle(value: string): string | undefined {
  const text = value
    .replace(CONTROL, "")
    .replace(/^#{1,6}\s*/, "")
    .replace(/^[-*>\s]+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim()
  if (text.length === 0 || GENERIC.has(text.toLowerCase())) return undefined
  if (PROVIDER_WRAPPER.test(text)) return undefined
  return text.length <= MAX_TITLE_LENGTH ? text : `${text.slice(0, MAX_TITLE_LENGTH - 3)}...`
}

/**
 * The `title` hook callback. It sets `event.result`, which is what makes
 * OpenCode skip the title model call (`SessionTitle.result`), then records the
 * title as this plugin's so a later Vibe title may replace exactly that title
 * and never a user's rename.
 */
export function titleRequest(sessions: TitleSessions): (event: SessionTitle) => Effect.Effect<void> {
  return (event) =>
    Effect.sync(() => {
      const title = cleanTitle(sessions.title(event.sessionID) ?? "") ?? fallbackTitle(event.messages)
      event.result = title
      sessions.claim(event.sessionID, title)
    })
}

function userText(messages: SessionTitle["messages"]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role !== "user") continue
    const text = message.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n")
    if (text.length > 0) return text
  }
  return ""
}

function tagged(text: string, tag: "message" | "conversation"): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i").exec(text)
  return match?.[1]?.trim()
}
