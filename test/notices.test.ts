// One notice, the contract that carries it, and the log a surface replays
// (ARCHITECTURE §3.10, §3.11).
//
// The server part raises the notice and the surfaces show it, so the contract between them is
// the thing under test here: the event type a surface subscribes to, the method it calls once
// at startup, the shape of what travels, the key that decides a repeat, and the bound that
// keeps a long-lived host from growing a log nobody reads.

import { describe, expect, test } from "bun:test"
import { PLUGIN_ID } from "../src/config.ts"
import {
  NOTICE_EVENT_TYPE,
  NOTICE_LOG_LIMIT,
  NOTICE_SEEN_LIMIT,
  NOTICE_TITLE,
  NOTICES_RPC,
  NoticeChannel,
  COST_EVENT_TYPE,
  NoticeLog,
  isNotice,
  isSpend,
  notice,
  noticeId,
  noticeKey,
  type Notice,
} from "../src/notices.ts"

/**
 * Whether a Standard Schema refused a value. What a case asserts is the decision, not the
 * wording: the schema library owns its messages, and a test that pinned them would fail on an
 * upgrade that changed nothing about the contract.
 */
async function refused(answer: { readonly issues?: unknown } | Promise<{ readonly issues?: unknown }>): Promise<boolean> {
  return (await answer).issues !== undefined
}

/** A notice with only the fields a case cares about spelled out. */
function at(level: Notice["level"], message: string, at = 1): Notice {
  return notice(level, message, at)
}

describe("one notice", () => {
  test("it carries the title every toast this plugin shows is recognised by", () => {
    expect(at("warning", "containment.taskkill kill-on-close is not available")).toEqual({
      id: noticeId("warning", "containment.taskkill kill-on-close is not available"),
      level: "warning",
      title: NOTICE_TITLE,
      message: "containment.taskkill kill-on-close is not available",
      at: 1,
    })
    expect(NOTICE_TITLE).toBe("Vibe Agent")
  })

  test("its id is the same in every process that raises the same notice", () => {
    // Two desktop windows replay the same log and each sends `attention.notify`. The host
    // shows one system notification per id, so the id has to be a function of what the
    // notice says — never of when it was read, which is what `at` is.
    expect(noticeId("error", "runtime.placeholder no runtime")).toBe(noticeId("error", "runtime.placeholder no runtime"))
    expect(notice("error", "runtime.placeholder no runtime", 1).id).toBe(
      notice("error", "runtime.placeholder no runtime", 2).id,
    )
  })

  test("the level is part of the identity", () => {
    // The same sentence promoted from a warning to an error is a different notice, and a
    // notification that already fired for the warning must not swallow the error.
    expect(noticeId("warning", "catalog.empty")).not.toBe(noticeId("error", "catalog.empty"))
  })

  test("a level and a message cannot forge another notice's key", () => {
    // `warning` + " a" and `warning a` are one string under a plain concatenation, which is
    // how a notice about one thing would silently dedupe against a notice about another.
    expect(noticeKey("warning", "a")).toBe("warning\u0000a")
    expect(noticeKey("warning", " a")).not.toBe(noticeKey("warning", "a"))
  })
})

describe("the log a surface replays", () => {
  test("it keeps what was accepted, oldest first, so a replay shows the newest last", () => {
    const log = new NoticeLog()
    expect(log.append(at("warning", "first", 1))).toBe(true)
    expect(log.append(at("error", "second", 2))).toBe(true)
    expect(log.list().map((entry) => entry.message)).toEqual(["first", "second"])
    expect(log.size).toBe(2)
  })

  test("a repeat of one level and message is not logged twice", () => {
    const log = new NoticeLog()
    expect(log.append(at("error", "discovery.failed stopped"))).toBe(true)
    expect(log.append(at("error", "discovery.failed stopped"))).toBe(false)
    expect(log.list()).toHaveLength(1)
    // A repeat at another level is another notice, so the promotion is not lost.
    expect(log.append(at("warning", "discovery.failed stopped"))).toBe(true)
    expect(log.size).toBe(2)
  })

  test("it is bounded, and the bound keeps the newest", () => {
    const log = new NoticeLog()
    for (let index = 0; index < NOTICE_LOG_LIMIT + 1; index += 1) log.append(at("warning", `notice ${index}`, index))
    expect(log.size).toBe(NOTICE_LOG_LIMIT)
    expect(log.list()[0]?.message).toBe("notice 1")
    expect(log.list().at(-1)?.message).toBe(`notice ${NOTICE_LOG_LIMIT}`)
    // The dropped notice's key is still known: a notice that came back would only push out
    // one of the newest entries to repeat something the surface has already shown.
    expect(log.append(at("warning", "notice 0", 0))).toBe(false)
  })

  test("the keys it remembers are bounded too, so a forgotten notice is news again", () => {
    const log = new NoticeLog()
    for (let index = 0; index < NOTICE_LOG_LIMIT; index += 1) log.append(at("warning", `notice ${index}`, index))
    expect(log.append(at("warning", "notice 0", 0))).toBe(false)
    // 256 further notices are what forget that key, and only then is it news again: an
    // activation that lives for hours cannot keep every sentence it ever raised.
    for (let index = 0; index < NOTICE_SEEN_LIMIT; index += 1) log.append(at("warning", `empty ${index}`, index))
    expect(log.append(at("warning", "notice 0", 0))).toBe(true)
    // The window is unchanged by either: it is the replay, not the record.
    expect(log.size).toBe(NOTICE_LOG_LIMIT)
  })
})

describe("the contract between the server and a surface", () => {
  test("it is the plugin's own rpc, with the methods and events its surfaces read", () => {
    // Both surfaces hardcode these names: the TUI subscribes to the event types and the GUI
    // reads them off the same strings. A rename here is a silent surface, so the names are
    // pinned rather than derived in a test that would agree with any change.
    expect(NOTICES_RPC.id).toBe(PLUGIN_ID)
    expect(NOTICE_EVENT_TYPE).toBe("rpc.opencode-vibe-agent.notice")
    // The footer's figure (§3.6) travels on this one, beside the notices, so one channel carries
    // everything a surface shows and a surface subscribes to one place.
    expect(COST_EVENT_TYPE).toBe("rpc.opencode-vibe-agent.cost")
    expect(Object.keys(NOTICES_RPC.methods)).toEqual(["pending", "cost"])
    expect(Object.keys(NOTICES_RPC.events)).toEqual(["notice", "cost"])
  })

  test("`cost` asks for one session's figure, and answers nothing when it has none", async () => {
    const input = NOTICES_RPC.methods.cost.input
    expect(await refused(input["~standard"].validate({ sessionID: "ses_1" }))).toBe(false)
    // A call without a session names nothing to look up, so the contract refuses it rather than
    // answering for a session the caller did not ask about.
    expect(await refused(input["~standard"].validate({}))).toBe(true)
    const output = NOTICES_RPC.methods.cost.output
    expect(output["~standard"].validate({ usd: 0.42 })).toEqual({ value: { usd: 0.42 } })
    // "Nothing measured" is a shape, not an absent field a surface has to guess at.
    expect(output["~standard"].validate({})).toEqual({ value: {} })
    expect(await refused(output["~standard"].validate({ usd: "free" }))).toBe(true)
  })

  test("a spend event names its session, and one that does not is not one", () => {
    expect(isSpend({ sessionID: "ses_1", usd: 0.42 })).toBe(true)
    expect(isSpend({ sessionID: "ses_1" })).toBe(false)
    expect(isSpend({ usd: 0.42 })).toBe(false)
    expect(isSpend({ sessionID: "ses_1", usd: Number.NaN })).toBe(false)
    expect(isSpend(undefined)).toBe(false)
  })

  test("`pending` takes no input", async () => {
    const input = NOTICES_RPC.methods.pending.input
    expect(await refused(input["~standard"].validate(undefined))).toBe(false)
    // A caller that sent something would be asking a question the method does not answer, so
    // the contract refuses it instead of ignoring it.
    expect(await refused(input["~standard"].validate({}))).toBe(true)
  })

  test("`pending` answers the log, and nothing else", async () => {
    const output = NOTICES_RPC.methods.pending.output
    const logged = [at("warning", "one"), at("error", "two")]
    expect(await refused(output["~standard"].validate({ notices: logged }))).toBe(false)
    // A bare array is not the contract: a surface reading `value.notices` would read
    // `undefined` and show nothing, which is the failure this test exists to prevent.
    expect(await refused(output["~standard"].validate(logged))).toBe(true)
    expect(await refused(output["~standard"].validate({ notices: [{ level: "warning" }] }))).toBe(true)
  })

  test("the event payload is one notice, and an unknown level is refused", async () => {
    const schema = NOTICES_RPC.events.notice.schema
    const accepted = at("error", "runtime.placeholder no runtime found")
    expect(await refused(schema["~standard"].validate(accepted))).toBe(false)
    expect(await refused(schema["~standard"].validate({ ...accepted, level: "fatal" }))).toBe(true)
    expect(await refused(schema["~standard"].validate("a notice"))).toBe(true)
  })
})

describe("the channel the server part keeps", () => {
  test("a notice raised before a surface starts is kept, and replayed when it asks", () => {
    // Activation raises the settings warnings and the runtime line before anything can be
    // listening: no surface exists yet. The log is what makes the replay possible, and it is
    // the only way a warning raised at startup reaches a window that opened a second later.
    const channel = new NoticeChannel()
    const published: Notice[] = []
    channel.accept(at("warning", "vibe-agent: the plugin option \"containment\" is ignored", 1))
    expect(published).toEqual([])
    channel.attach((entry) => published.push(entry))
    channel.accept(at("error", "vibe-agent: no runtime was found", 2))
    expect(published.map((entry) => entry.message)).toEqual(["vibe-agent: no runtime was found"])
    expect(channel.pending().notices.map((entry) => entry.message)).toEqual([
      "vibe-agent: the plugin option \"containment\" is ignored",
      "vibe-agent: no runtime was found",
    ])
  })

  test("a repeat reaches the log and the channel once", () => {
    const channel = new NoticeChannel()
    const published: Notice[] = []
    channel.attach((entry) => published.push(entry))
    channel.accept(at("error", "discovery.failed stopped", 1))
    channel.accept(at("error", "discovery.failed stopped", 2))
    expect(channel.pending().notices).toHaveLength(1)
    expect(published).toHaveLength(1)
  })

  test("a detached channel keeps logging and stops publishing", () => {
    // Teardown clears the registration, and the notice that arrives during it must still be
    // logged: the line is the record, the event is the convenience.
    const channel = new NoticeChannel()
    const published: Notice[] = []
    const detach = channel.attach((entry) => published.push(entry))
    detach()
    channel.accept(at("error", "teardown.failed the child did not exit", 1))
    expect(published).toEqual([])
    expect(channel.pending().notices).toHaveLength(1)
  })
})

describe("the shape guard a surface reads an event with", () => {
  test("it accepts a complete notice and refuses everything else", () => {
    expect(isNotice(at("warning", "one"))).toBe(true)
    // The event arrives as an unvalidated object on the TUI's bus: a `data` field that is
    // not a notice must be dropped, not shown as `undefined`.
    expect(isNotice(undefined)).toBe(false)
    expect(isNotice(null)).toBe(false)
    expect(isNotice([])).toBe(false)
    expect(isNotice({ level: "warning", message: "one" })).toBe(false)
    expect(isNotice({ ...at("warning", "one"), at: "now" })).toBe(false)
    expect(isNotice({ ...at("warning", "one"), title: 1 })).toBe(false)
  })
})
