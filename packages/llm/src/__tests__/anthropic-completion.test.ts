import assert from "node:assert/strict"
import test from "node:test"
import { DEFAULT_ANTHROPIC_MODEL, prompts, runAnthropicCompletion } from "../index.js"

/** Runs one completion against a stubbed Anthropic response. No network access. */
async function complete(stopReason: string, content: unknown[]) {
  const originalFetch = globalThis.fetch
  let body: Record<string, unknown> = {}
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body))
    return new Response(
      JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content, stop_reason: stopReason }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }) as typeof fetch

  try {
    const text = await runAnthropicCompletion({
      system: "system prompt",
      prompt: "user prompt",
      apiKey: "test-key",
      baseUrl: "https://anthropic.example.org",
    })
    return { text, body }
  } finally {
    globalThis.fetch = originalFetch
  }
}

const THINKING = { type: "thinking", thinking: "", signature: "sig" }

test("returns all text after a leading thinking block", async () => {
  const { text, body } = await complete("end_turn", [
    THINKING,
    { type: "text", text: "## Assessment\n" },
    { type: "text", text: "Foot pain" },
  ])

  assert.equal(text, "## Assessment\nFoot pain")
  assert.equal(body.model, DEFAULT_ANTHROPIC_MODEL)
  assert.equal(body.max_tokens, 20_000)
})

test("rejects a response cut off at the token limit, without echoing its text", async () => {
  await assert.rejects(complete("max_tokens", [{ type: "text", text: "partial note" }]), (error: Error) => {
    assert.match(error.message, /cut off at the 20000-token limit/)
    assert.doesNotMatch(error.message, /partial note/)
    return true
  })
})

test("rejects any other unfinished response", async () => {
  await assert.rejects(complete("refusal", [{ type: "text", text: "partial" }]), /stop reason: refusal/)
})

test("rejects a finished response that has no text", async () => {
  await assert.rejects(complete("end_turn", [THINKING]), /No text content/)
})

test("the clinical note prompt asks for the default model", () => {
  assert.equal(prompts.clinicalNote.currentVersion.MODEL_OPTIMIZED_FOR, DEFAULT_ANTHROPIC_MODEL)
})
