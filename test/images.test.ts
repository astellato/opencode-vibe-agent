// What a prompt is allowed to carry as an image (ARCHITECTURE §3.2).
//
// `vibe-acp` accepts four media types, at most 10 MiB decoded each and at most eight
// image blocks per prompt (`image_blocks.py`, `utils/images.py`). Anything outside
// those bounds is refused with `-31007` while Vibe is still preparing the prompt, and
// that code is also used for a turn that ran and failed, so this provider cannot tell
// the two apart afterwards. The only safe side of that ambiguity is not to send what
// is provably out of bounds.
//
// These call `transcript` directly: the rule is a pure function of the prompt, so no
// fake runtime, child process or 10 MiB log line is needed to pin it.

import { describe, expect, test } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { MAX_IMAGES_PER_PROMPT, renderUser, transcript } from "../src/model/prompt.ts"

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

/** A base64 payload whose decoded size is exactly `bytes`. */
const sized = (bytes: number): string => {
  const chunks = Math.floor(bytes / 3)
  const rest = bytes % 3
  const tail = rest === 0 ? "" : rest === 1 ? "AA==" : "AAA="
  return "A".repeat(chunks * 4) + tail
}

const message = (parts: ReadonlyArray<Record<string, unknown>>): LanguageModelV3Prompt => [
  { role: "user", content: [{ type: "text", text: "look" }, ...parts] as never },
]

const imagesOf = (prompt: LanguageModelV3Prompt) => transcript(prompt).userImages.flat()

describe("what a prompt may carry as an image", () => {
  test("the four media types Vibe accepts travel as blocks", () => {
    for (const mimeType of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
      const images = imagesOf(message([{ type: "file", mediaType: mimeType, data: PNG }]))
      expect(images.map((image) => image.mimeType)).toEqual([mimeType])
    }
  })

  test("a media type Vibe rejects stays text, and its placeholder says why", () => {
    // OpenCode's composer happily accepts these, so the runtime would be handed a
    // prompt it refuses before any turn runs. The label says the picture was not sent,
    // because the transcript would otherwise read as one the model was shown.
    for (const mimeType of ["image/avif", "image/tiff", "image/svg+xml", "image/heic"]) {
      const rendered = transcript(message([{ type: "file", mediaType: mimeType, data: PNG }]))
      expect(imagesOf(message([{ type: "file", mediaType: mimeType, data: PNG }]))).toEqual([])
      expect(rendered.users[0]).toContain(`[attachment: ${mimeType}, not sent: unsupported type]`)
    }
  })

  test("only an image the runtime refuses says it was not sent", () => {
    // A document is one the runtime was never asked to take, so nothing was dropped and
    // there is nothing to explain. A picture whose type it does take keeps the plain
    // label too, whatever happens to its bytes: a reason drawn from the payload would
    // stop the label rendering the same from a saved history (§3.4).
    const documents = ["application/pdf", "text/markdown", "application/octet-stream"]
    for (const mimeType of documents) {
      const rendered = transcript(message([{ type: "file", mediaType: mimeType, data: PNG }]))
      expect(rendered.users[0]).toContain(`[attachment: ${mimeType}]`)
      expect(rendered.users[0]).not.toContain("not sent")
    }
    for (const mimeType of ["image/png", "image/webp"]) {
      const rendered = transcript(message([{ type: "file", mediaType: mimeType, data: sized(11 * 1024 * 1024) }]))
      expect(rendered.users[0]).toContain(`[attachment: ${mimeType}]`)
      expect(rendered.users[0]).not.toContain("not sent")
    }
  })

  test("the stored history renders the same label, so a fork or a revert still matches", () => {
    // A branch compares the render of the request against the render of what the host
    // saved, so the one label is one function. The payload's fate never enters it: the
    // history keeps the media type and not the bytes.
    for (const mimeType of ["image/avif", "image/png", "application/pdf"]) {
      const request = transcript(message([{ type: "file", mediaType: mimeType, data: PNG }])).users[0]
      const stored = renderUser({ type: "user", text: "look", files: [{ mime: mimeType }] })
      expect(stored).toBe(request)
    }
    // The same, with no media type at all: both sides say `unknown` rather than one of them
    // rendering an empty label.
    expect(renderUser({ type: "user", text: "look", files: [{}] })).toBe(
      transcript(message([{ type: "file" }])).users[0],
    )
  })

  test("a payload past the size the runtime accepts stays text", () => {
    const limit = 10 * 1024 * 1024
    expect(imagesOf(message([{ type: "file", mediaType: "image/png", data: sized(limit) }]))).toHaveLength(1)
    expect(imagesOf(message([{ type: "file", mediaType: "image/png", data: sized(limit + 3) }]))).toEqual([])
  })

  test("raw bytes are measured, not trusted", () => {
    const limit = 10 * 1024 * 1024
    expect(imagesOf(message([{ type: "file", mediaType: "image/png", data: new Uint8Array(limit) }]))).toHaveLength(1)
    expect(imagesOf(message([{ type: "file", mediaType: "image/png", data: new Uint8Array(limit + 1) }]))).toEqual([])
  })

  test("a payload the runtime's strict decoder would reject stays text", () => {
    // Vibe decodes with validation, so these are refused before any turn — with the
    // same code as an out-of-bounds attachment.
    for (const bad of ["not base64!!", "AAA", "AA=A", "A===", "AAAA="]) {
      expect(imagesOf(message([{ type: "file", mediaType: "image/png", data: bad }]))).toEqual([])
    }
    // A canonical payload of the same shape still travels.
    expect(imagesOf(message([{ type: "file", mediaType: "image/png", data: "AAAA" }]))).toHaveLength(1)
  })

  test("the per-prompt image budget is the runtime's own eight", () => {
    expect(MAX_IMAGES_PER_PROMPT).toBe(8)
  })

  test("a URL or an absent payload is never fetched, only labelled", () => {
    const rendered = transcript(
      message([
        { type: "file", mediaType: "image/png", data: new URL("https://example.invalid/a.png") },
        { type: "file", mediaType: "image/png" },
      ]),
    )
    expect(imagesOf(message([
      { type: "file", mediaType: "image/png", data: new URL("https://example.invalid/a.png") },
      { type: "file", mediaType: "image/png" },
    ]))).toEqual([])
    expect(rendered.users[0]).toContain("[attachment: image/png]")
  })

  test("the text render never carries the payload or a fingerprint", () => {
    const rendered = transcript(message([{ type: "file", mediaType: "image/png", data: PNG }]))
    // The model reads prose and a label; the bytes travel beside it and the lineage
    // key carries the fingerprint (§3.4), neither of which belongs in the text.
    expect(rendered.users[0]).not.toContain(PNG)
    expect(rendered.keys[0]).not.toContain(PNG)
    expect(rendered.keys[0]!.startsWith(rendered.users[0]!)).toBe(true)
  })
})
