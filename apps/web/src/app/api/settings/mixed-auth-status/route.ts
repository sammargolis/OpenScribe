import { NextResponse } from "next/server"
import { isLocalNoteModel, resolveNoteModelConfig } from "@llm"
import { getAnthropicApiKeyStatus } from "@storage/server-api-keys"

export async function GET() {
  try {
    const status = getAnthropicApiKeyStatus()
    return NextResponse.json({
      hasAnthropicKeyConfigured: status.hasAnthropicKeyConfigured,
      source: status.source,
      usesLocalNoteModel: isLocalNoteModel(resolveNoteModelConfig()),
    })
  } catch {
    return NextResponse.json(
      {
        hasAnthropicKeyConfigured: false,
        source: "none",
        usesLocalNoteModel: false,
      },
      { status: 200 },
    )
  }
}
