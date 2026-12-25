"use client"

import { useState, useCallback, useRef, useEffect } from "react"
import {
  createFinalUploadFailure,
  createPipelineError,
  toFinalUploadWorkflowError,
  toPipelineError,
  type PipelineError,
} from "@pipeline-errors"
import type { Encounter } from "@storage/types"
import { useEncounters, EncounterList, IdleView, NewEncounterForm, RecordingView, ProcessingView, ErrorBoundary, PermissionsDialog, SettingsDialog, SettingsBar, ModelIndicator, LocalSetupWizard, useHttpsWarning, useOnlineStatus, resolveCapabilityStatus, OfflineBlockedDialog } from "@ui"
import { AUTO_TRANSCRIPTION_LANGUAGE, normalizeTranscriptionLanguage } from "@ui/lib/transcription-languages"
import { NoteEditor } from "@note-rendering"
import { useAudioRecorder, type RecordedSegment, warmupMicrophonePermission, warmupSystemAudioPermission } from "@audio"
import { useSegmentUpload, type UploadError } from "@transcription";
import { WorkflowErrorDisplay } from "./workflow-error-display"
import { generateClinicalNote } from "@/app/actions"
import { resolveTemplate } from "@llm/prompts/clinical-note/templates"
import {
  getPreferences,
  setPreferences,
  getApiKeys,
  getMixedModeAuthStatus,
  setApiKeys,
  type NoteLength,
  type ProcessingMode,
  type NoteTemplateId,
  debugLog,
  debugLogPHI,
  debugError,
  debugWarn,
  initializeAuditLog,
} from "@storage"
// OpenClaw experimental POC (issue #35). Separate imports so the POC can be
// removed in one pass. Nothing here may affect the note workflow.
import { ClawReportPanel } from "@ui"
import { runOpenClaw, createBrowserClawStore, type ClawReport, type OpenClawMode } from "@openclaw"
import { writeAuditEntry } from "@storage/audit-log"
import { planOpenClawActions } from "@/app/openclaw-actions"

/**
 * Fire-and-forget OpenClaw run. Reads the mode from preferences, so "off"
 * (the default) does nothing at all. Every failure path is swallowed here: the
 * clinical note has already been saved before this is called.
 */
async function runOpenClawForNote(
  encounterId: string,
  noteText: string,
  setReport: (report: ClawReport | null) => void,
): Promise<void> {
  try {
    const mode: OpenClawMode = getPreferences().openClawMode ?? "off"
    if (mode === "off") return

    const report = await runOpenClaw({
      note: noteText,
      mode,
      encounterId,
      planner: planOpenClawActions,
      store: createBrowserClawStore(),
      audit: writeAuditEntry,
    })
    setReport(report)
  } catch (error) {
    debugWarn("OpenClaw POC run failed; clinical note is unaffected", error)
  }
}

type ViewState =
  | { type: "idle" }
  | { type: "new-form" }
  | { type: "recording"; encounterId: string }
  | { type: "processing"; encounterId: string }
  | { type: "viewing"; encounterId: string }

type StepStatus = "pending" | "in-progress" | "done" | "failed"
type ProcessingMetrics = {
  processingStartedAt?: number
  processingEndedAt?: number
  transcriptionStartedAt?: number
  transcriptionEndedAt?: number
  noteGenerationStartedAt?: number
  noteGenerationEndedAt?: number
}

const SEGMENT_DURATION_MS = 10000
const OVERLAP_MS = 250

type BackendProcessingEvent = {
  success?: boolean
  sessionName?: string
  message?: string
  error?: string
  meetingData?: {
    session_info?: {
      name?: string
      summary_file?: string
      transcript_file?: string
      duration_seconds?: number
      duration_minutes?: number
      note_type?: string
    }
    summary?: string
    participants?: string[]
    key_points?: string[]
    action_items?: string[]
    clinical_note?: string
    transcript?: string
  }
}

type SetupStatus = {
  setup_completed?: boolean
  selected_model?: string
}

type LocalRuntimeReadiness = {
  success?: boolean
  code?: string
  errorCode?: string
  userMessage?: string
  error?: string
  details?: unknown
}

type MixedRuntimeReadiness = {
  success?: boolean
  code?: string
  errorCode?: string
  userMessage?: string
  error?: string
  details?: unknown
}

type MicReadinessResult = {
  success: boolean
  code?: string
  userMessage?: string
  metrics?: {
    rms: number
    peak: number
  }
  activeDeviceId?: string
}

function templateForVisitReason(visitReason?: string): "default" | "soap" {
  if (!visitReason) return "default"
  const normalized = visitReason.toLowerCase()
  if (normalized === "problem_visit" || normalized === "soap") return "soap"
  return "default"
}

/**
 * Decide which template id to use for an encounter.
 * An explicit non-default user selection always wins; "default" (the preference
 * default) keeps the legacy visit-type mapping so existing flows are unchanged.
 */
function effectiveTemplateId(preferredTemplateId: NoteTemplateId | undefined, visitReason?: string): NoteTemplateId {
  if (preferredTemplateId && preferredTemplateId !== "default") return preferredTemplateId
  return templateForVisitReason(visitReason)
}

/**
 * Install-level whisper failures. These are not transient, so telling the user
 * to "retry in a few seconds" is actively misleading -- the sidecar is missing,
 * not executable, quarantined by Gatekeeper, or built for the wrong arch, and
 * nothing improves until they act. The shell reports `retryable: false` for
 * these; see docs/WHISPER-TROUBLESHOOTING.md.
 */
const WHISPER_INSTALL_FAILURE_CODES = new Set([
  "WHISPER_BACKEND_MISSING",
  "WHISPER_BACKEND_NOT_EXECUTABLE",
  "WHISPER_BACKEND_QUARANTINED",
  "WHISPER_BACKEND_ARCH_MISMATCH",
])

interface RuntimeReadinessPayload {
  code?: string
  errorCode?: string
  userMessage?: string
  error?: string
  retryable?: boolean
  details?: {
    reason?: string
    retryable?: boolean
    whisperStatus?: { reason?: string; retryable?: boolean }
  }
}

/**
 * Turn a runtime readiness failure into a code, a user-facing message, and
 * whether retrying could plausibly help.
 *
 * The shell's own userMessage is preferred when present -- it is the most
 * specific thing available (it names the failing path or the xattr command).
 * The explicit cases below only cover codes where the shell has historically
 * sent a bare code with no message.
 */
function describeRuntimeFailure(
  payload: RuntimeReadinessPayload | null | undefined,
  fallbackCode: string,
  fallbackMessage: string,
): { code: string; message: string; retryable: boolean } {
  const code = payload?.code || payload?.errorCode || fallbackCode
  const reason =
    payload?.details?.reason || payload?.details?.whisperStatus?.reason
  const isInstallFailure =
    WHISPER_INSTALL_FAILURE_CODES.has(code) ||
    (reason ? WHISPER_INSTALL_FAILURE_CODES.has(reason) : false)

  const declaredRetryable =
    payload?.retryable ??
    payload?.details?.retryable ??
    payload?.details?.whisperStatus?.retryable

  let message = payload?.userMessage || payload?.error || fallbackMessage
  if (!payload?.userMessage) {
    if (code === "STARTING" || reason === "STARTING") {
      message = "Whisper is still initializing in the background. Retry in a few seconds."
    } else if (code === "MODEL_DOWNLOAD_FAILED" || reason === "MODEL_DOWNLOAD_FAILED") {
      message = "Whisper model download failed. Check your network connection and retry setup."
    }
  }

  return {
    code,
    message,
    retryable: declaredRetryable ?? !isInstallFailure,
  }
}

function resolveApiBaseUrl(): string {
  if (typeof window === "undefined") return ""
  const configured = process.env.NEXT_PUBLIC_API_BASE_URL?.trim()
  if (configured) {
    return configured.replace(/\/+$/, "")
  }
  const origin = window.location?.origin
  if (origin && origin !== "null") {
    return origin
  }
  return "http://localhost:3001"
}

function HomePageContent() {
  const { encounters, addEncounter, updateEncounter, deleteEncounter: removeEncounter, refresh } = useEncounters()
  
  // HIPAA Compliance: Warn if production build is served over HTTP
  const httpsWarning = useHttpsWarning()

  const [view, setView] = useState<ViewState>({ type: "idle" })
  const [transcriptionStatus, setTranscriptionStatus] = useState<StepStatus>("pending")
  const [noteGenerationStatus, setNoteGenerationStatus] = useState<StepStatus>("pending")
  const [transcriptionErrorMessage, setTranscriptionErrorMessage] = useState("")
  const [, setProcessingMetrics] = useState<ProcessingMetrics>({})
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [workflowError, setWorkflowError] = useState<PipelineError | null>(null)

  const currentEncounterIdRef = useRef<string | null>(null)
  const sessionIdRef = useRef<string | null>(null)
  const eventSourceRef = useRef<EventSource | null>(null)
  const finalTranscriptRef = useRef<string>("")
  const finalRecordingRef = useRef<Blob | null>(null)
  const apiBaseUrlRef = useRef<string>(resolveApiBaseUrl())
  const lastMeetingDataRef = useRef<BackendProcessingEvent["meetingData"] | null>(null)

  const [showPermissionsDialog, setShowPermissionsDialog] = useState(false)
  const permissionCheckInProgressRef = useRef(false)

  const [showSettingsDialog, setShowSettingsDialog] = useState(false)
  const [showMixedKeyPrompt, setShowMixedKeyPrompt] = useState(false)
  const [showMixedRuntimePrompt, setShowMixedRuntimePrompt] = useState(false)
  const [mixedRuntimePromptMessage, setMixedRuntimePromptMessage] = useState("")
  const [mixedRuntimePromptCode, setMixedRuntimePromptCode] = useState("")
  const [mixedRuntimePromptRetryable, setMixedRuntimePromptRetryable] = useState(true)
  const [showLocalRuntimePrompt, setShowLocalRuntimePrompt] = useState(false)
  const [localRuntimePromptMessage, setLocalRuntimePromptMessage] = useState("")
  const [localRuntimePromptCode, setLocalRuntimePromptCode] = useState("")
  const [localRuntimePromptRetryable, setLocalRuntimePromptRetryable] = useState(true)
  const [anthropicApiKeyInput, setAnthropicApiKeyInput] = useState("")
  const [hasAnthropicApiKey, setHasAnthropicApiKey] = useState(false)
  // NOTE_MODEL_* points at a model server on this machine, so notes need no key and no network.
  const [usesLocalNoteModel, setUsesLocalNoteModel] = useState(false)
  const canGenerateNotes = hasAnthropicApiKey || usesLocalNoteModel
  const [mixedAuthStatusLoaded, setMixedAuthStatusLoaded] = useState(false)
  const [mixedAuthSource, setMixedAuthSource] = useState<"server_file" | "env" | "none">("none")
  const [preferredInputDeviceId, setPreferredInputDeviceId] = useState("")
  const [audioInputDevices, setAudioInputDevices] = useState<Array<{ id: string; label: string }>>([])
  const [micPermissionStatus, setMicPermissionStatus] = useState("unknown")
  const [lastMicReadiness, setLastMicReadiness] = useState<MicReadinessResult | null>(null)
  const [lastFailureCode, setLastFailureCode] = useState("")
  const [noteLength, setNoteLengthState] = useState<NoteLength>("long")
  const [noteTemplateId, setNoteTemplateIdState] = useState<NoteTemplateId>("default")
  const [customNoteTemplate, setCustomNoteTemplateState] = useState("")
  const [transcriptionLanguage, setTranscriptionLanguageState] = useState<string>(AUTO_TRANSCRIPTION_LANGUAGE)
  const transcriptionLanguageRef = useRef<string>(AUTO_TRANSCRIPTION_LANGUAGE)
  const [processingMode, setProcessingModeState] = useState<ProcessingMode>("mixed")
  // OpenClaw experimental POC (issue #35)
  const [openClawMode, setOpenClawModeState] = useState<OpenClawMode>("off")
  const [clawReport, setClawReport] = useState<ClawReport | null>(null)
  const [localBackendAvailable, setLocalBackendAvailable] = useState(false)
  const [localDurationMs, setLocalDurationMs] = useState(0)
  const [localPaused, setLocalPaused] = useState(false)
  const [showLocalSetupWizard, setShowLocalSetupWizard] = useState(false)
  const [setupChecks, setSetupChecks] = useState<[string, string][]>([])
  const [setupBusy, setSetupBusy] = useState(false)
  const [setupStatusMessage, setSetupStatusMessage] = useState("")
  const [supportedModels, setSupportedModels] = useState<string[]>(["llama3.2:1b"])
  const [selectedSetupModel, setSelectedSetupModel] = useState("llama3.2:1b")
  const localSessionNameRef = useRef<string | null>(null)
  const localBackendRef = useRef<Window["desktop"]["openscribeBackend"] | null>(null)
  const localLastTickRef = useRef<number | null>(null)
  const mixedWarmupStartedRef = useRef(false)

  useEffect(() => {
    const prefs = getPreferences()
    setNoteLengthState(prefs.noteLength)
    setNoteTemplateIdState(prefs.noteTemplateId || "default")
    setCustomNoteTemplateState(prefs.customNoteTemplate || "")
    setProcessingModeState(prefs.processingMode)
    setPreferredInputDeviceId(prefs.preferredInputDeviceId || "")
    const storedLanguage = normalizeTranscriptionLanguage(prefs.transcriptionLanguage)
    setTranscriptionLanguageState(storedLanguage)
    transcriptionLanguageRef.current = storedLanguage
    setOpenClawModeState(prefs.openClawMode ?? "off")

    // Initialize audit logging system (cleanup old entries, setup periodic cleanup)
    void initializeAuditLog()
  }, [])

  useEffect(() => {
    const loadApiKeys = async () => {
      try {
        const [keys, mixedAuthStatus] = await Promise.all([getApiKeys(), getMixedModeAuthStatus()])
        const anthropicKey = (keys.anthropicApiKey || "").trim()
        setAnthropicApiKeyInput(anthropicKey)
        setHasAnthropicApiKey(mixedAuthStatus.hasAnthropicKeyConfigured)
        setMixedAuthSource(mixedAuthStatus.source)
        setUsesLocalNoteModel(mixedAuthStatus.usesLocalNoteModel)
        if (mixedAuthStatus.hasAnthropicKeyConfigured) {
          setShowMixedKeyPrompt(false)
        }
      } catch (error) {
        debugWarn("Failed to load API keys", error)
        setAnthropicApiKeyInput("")
        setHasAnthropicApiKey(false)
        setMixedAuthSource("none")
      } finally {
        setMixedAuthStatusLoaded(true)
      }
    }
    void loadApiKeys()
  }, [])

  useEffect(() => {
    if (typeof window === "undefined") return
    const backend = window.desktop?.openscribeBackend
    localBackendRef.current = backend ?? null
    setLocalBackendAvailable(!!backend)
  }, [])

  useEffect(() => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) return

    const refreshAudioDevices = async () => {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices()
        const inputs = devices
          .filter((device) => device.kind === "audioinput")
          .map((device, index) => ({
            id: device.deviceId,
            label: device.label || `Microphone ${index + 1}`,
          }))
        setAudioInputDevices(inputs)
      } catch (error) {
        debugWarn("Failed to enumerate audio input devices", error)
      }
    }

    void refreshAudioDevices()
    navigator.mediaDevices.addEventListener?.("devicechange", refreshAudioDevices)
    return () => navigator.mediaDevices.removeEventListener?.("devicechange", refreshAudioDevices)
  }, [])

  useEffect(() => {
    if (!localBackendAvailable || !localBackendRef.current) return

    const loadSetup = async () => {
      try {
        const status = await localBackendRef.current!.invoke("get-setup-status")
        const models = await localBackendRef.current!.invoke("list-models")
        const setupData = status as SetupStatus & { success?: boolean }
        const modelData = models as { success?: boolean; supported_models?: Record<string, unknown>; current_model?: string }
        const modelNames = modelData?.supported_models ? Object.keys(modelData.supported_models) : ["llama3.2:1b"]
        setSupportedModels(modelNames)
        const preferredModel = setupData?.selected_model || modelData?.current_model || modelNames[0] || "llama3.2:1b"
        setSelectedSetupModel(preferredModel)
      } catch (error) {
        debugWarn("Local setup status load failed", error)
      }
    }

    void loadSetup()
  }, [localBackendAvailable])

  useEffect(() => {
    if (processingMode !== "local") return
    if (localBackendAvailable) return
    debugWarn("Local-only mode selected but desktop backend is unavailable; falling back to mixed mode")
    setProcessingModeState("mixed")
    void setPreferences({ processingMode: "mixed" })
  }, [localBackendAvailable, processingMode])

  useEffect(() => {
    setShowMixedKeyPrompt(mixedAuthStatusLoaded && processingMode === "mixed" && !canGenerateNotes)
  }, [mixedAuthStatusLoaded, processingMode, canGenerateNotes])

  useEffect(() => {
    if (typeof window === "undefined") return
    if (window.__openscribePermissionsPrimed) return
    if (permissionCheckInProgressRef.current) return
    
    window.__openscribePermissionsPrimed = true
    permissionCheckInProgressRef.current = true

    const checkPermissions = async () => {
      try {
        const desktop = window.desktop
        debugLog("[Main Page] Desktop object available:", !!desktop)
        debugLog("[Main Page] Desktop API methods:", desktop ? Object.keys(desktop) : "none")
        
        if (!desktop?.getMediaAccessStatus) {
          // Not in desktop environment, just warmup browser permissions
          debugLog("[Main Page] Not in desktop environment, skipping permission dialog")
          void warmupMicrophonePermission()
          return
        }

        debugLog("[Main Page] Checking microphone permission...")
        const micStatus = await desktop.getMediaAccessStatus("microphone")
        setMicPermissionStatus(micStatus)
        debugLog("[Main Page] Microphone status:", micStatus)
        
        if (micStatus !== "granted") {
          debugLog("[Main Page] Missing microphone permission, showing dialog")
          setShowPermissionsDialog(true)
        } else {
          const readiness = desktop.checkMicrophoneReadiness
            ? ((await desktop.checkMicrophoneReadiness(preferredInputDeviceId || "")) as MicReadinessResult)
            : ({ success: await warmupMicrophonePermission() } as MicReadinessResult)
          setLastMicReadiness(readiness)
          const micReady = !!readiness.success
          if (!micReady) {
            debugLog("[Main Page] Microphone permission granted but readiness failed")
            setShowPermissionsDialog(true)
          } else {
            debugLog("[Main Page] All permissions granted, warmup only")
            void warmupMicrophonePermission()
            void warmupSystemAudioPermission()
          }
        }
      } catch (error) {
        debugError("[Main Page] Permission check failed:", error)
      } finally {
        permissionCheckInProgressRef.current = false
      }
    }

    void checkPermissions()
  }, [preferredInputDeviceId])

  const handlePermissionsComplete = async () => {
    const ready = await runMicReadinessCheck(false)
    if (ready) {
      setShowPermissionsDialog(false)
      void warmupMicrophonePermission()
      void warmupSystemAudioPermission()
    }
  }

  const handleOpenSettings = () => {
    setShowSettingsDialog(true)
  }

  const handleCloseSettings = () => {
    setShowSettingsDialog(false)
  }

  const handleNoteLengthChange = (length: NoteLength) => {
    setNoteLengthState(length)
    setPreferences({ noteLength: length })
  }

  const handleNoteTemplateIdChange = (templateId: NoteTemplateId) => {
    setNoteTemplateIdState(templateId)
    void setPreferences({ noteTemplateId: templateId })
  }

  const handleCustomNoteTemplateChange = (template: string) => {
    setCustomNoteTemplateState(template)
    void setPreferences({ customNoteTemplate: template })
  }
  // Transcription language: normalized against the shared allowlist before it is
  // persisted or sent to the API, so an unsupported value can never reach Whisper.
  const handleTranscriptionLanguageChange = useCallback((value: string) => {
    const normalized = normalizeTranscriptionLanguage(value)
    setTranscriptionLanguageState(normalized)
    transcriptionLanguageRef.current = normalized
    void setPreferences({ transcriptionLanguage: normalized }).catch((error) => {
      debugWarn("Failed to persist transcription language", error)
    })
  }, [])

  /** Register the selected language for the capture session so segment uploads use it too. */
  const registerSessionTranscriptionLanguage = useCallback(async (activeSessionId: string) => {
    try {
      const baseUrl = apiBaseUrlRef.current
      const url = baseUrl
        ? `${baseUrl.replace(/\/+$/, "")}/api/transcription/language`
        : "/api/transcription/language"
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: activeSessionId, language: transcriptionLanguageRef.current }),
      })
      if (!response.ok) {
        debugWarn("Failed to register transcription language", response.status)
      }
    } catch (error) {
      debugWarn("Failed to register transcription language", error)
    }
  }, [])

  // OpenClaw experimental POC (issue #35)
  const handleOpenClawModeChange = (mode: OpenClawMode) => {
    setOpenClawModeState(mode)
    void setPreferences({ openClawMode: mode })
    if (mode === "off") setClawReport(null)
  }

  const refreshMicPermissionStatus = useCallback(async () => {
    try {
      const desktop = window.desktop
      if (desktop?.getMediaAccessStatus) {
        const status = await desktop.getMediaAccessStatus("microphone")
        setMicPermissionStatus(status)
      } else {
        setMicPermissionStatus("unknown")
      }
    } catch {
      setMicPermissionStatus("unknown")
    }
  }, [])

  const runMicReadinessCheck = useCallback(
    async (showPromptOnFailure = true): Promise<boolean> => {
      try {
        await refreshMicPermissionStatus()
        const desktop = window.desktop
        let result: MicReadinessResult
        if (desktop?.checkMicrophoneReadiness) {
          result = await desktop.checkMicrophoneReadiness(preferredInputDeviceId || "")
        } else {
          const warmed = await warmupMicrophonePermission()
          result = warmed
            ? { success: true }
            : {
                success: false,
                code: "MIC_STREAM_UNAVAILABLE",
                userMessage: "Unable to access microphone. Check permission and selected input device.",
              }
        }
        setLastMicReadiness(result)
        if (!result.success && showPromptOnFailure) {
          setLastFailureCode(result.code || "MIC_STREAM_UNAVAILABLE")
          setTranscriptionErrorMessage(
            result.userMessage || "Microphone is not ready. Check permission and selected input device.",
          )
          setShowPermissionsDialog(true)
          return false
        }
        return !!result.success
      } catch {
        if (showPromptOnFailure) {
          setLastFailureCode("MIC_STREAM_UNAVAILABLE")
          setTranscriptionErrorMessage("Microphone readiness check failed. Please verify permission and retry.")
          setShowPermissionsDialog(true)
        }
        return false
      }
    },
    [preferredInputDeviceId, refreshMicPermissionStatus],
  )

  const handlePreferredInputDeviceChange = useCallback((value: string) => {
    setPreferredInputDeviceId(value)
    void setPreferences({ preferredInputDeviceId: value })
  }, [])

  const isBlankTranscriptText = useCallback((value: string): boolean => {
    const normalized = value.trim().toLowerCase()
    return (
      normalized.length === 0 ||
      normalized === "[blank_audio]" ||
      normalized === "audio file too small or empty" ||
      normalized === "no speech detected in audio" ||
      normalized === "none"
    )
  }, [])

  const ensureMixedRuntimeReady = useCallback(async (showPromptOnFailure = true): Promise<{ ok: boolean; payload?: MixedRuntimeReadiness }> => {
    if (!localBackendRef.current) {
      return { ok: true }
    }

    try {
      const result = (await localBackendRef.current.invoke("ensure-mixed-runtime-ready")) as MixedRuntimeReadiness
      if (result?.success) {
        setShowMixedRuntimePrompt(false)
        setMixedRuntimePromptCode("")
        setMixedRuntimePromptMessage("")
        return { ok: true, payload: result }
      }

      if (showPromptOnFailure) {
        const { code, message, retryable } = describeRuntimeFailure(
          result as RuntimeReadinessPayload,
          "MIXED_RUNTIME_NOT_READY",
          "Mixed runtime is not ready.",
        )
        setMixedRuntimePromptCode(code)
        setMixedRuntimePromptMessage(message)
        setMixedRuntimePromptRetryable(retryable)
        setShowMixedRuntimePrompt(true)
      }
      return { ok: false, payload: result }
    } catch (error) {
      if (showPromptOnFailure) {
        const message = error instanceof Error ? error.message : "Mixed runtime readiness check failed."
        setMixedRuntimePromptCode("MIXED_RUNTIME_CHECK_FAILED")
        setMixedRuntimePromptMessage(message)
        setShowMixedRuntimePrompt(true)
      }
      return { ok: false }
    }
  }, [])

  const ensureLocalRuntimeReady = useCallback(async (): Promise<{ ok: boolean; payload?: LocalRuntimeReadiness }> => {
    if (!localBackendRef.current) {
      const payload: LocalRuntimeReadiness = {
        success: false,
        code: "LOCAL_BACKEND_UNAVAILABLE",
        userMessage: "Local backend is unavailable on this machine.",
      }
      setLocalRuntimePromptCode(payload.code || "LOCAL_BACKEND_UNAVAILABLE")
      setLocalRuntimePromptMessage(payload.userMessage || "Local runtime is unavailable.")
      setShowLocalRuntimePrompt(true)
      return { ok: false, payload }
    }

    try {
      const result = (await localBackendRef.current.invoke("ensure-local-runtime-ready")) as LocalRuntimeReadiness
      if (result?.success) {
        setShowLocalRuntimePrompt(false)
        setLocalRuntimePromptMessage("")
        setLocalRuntimePromptCode("")
        return { ok: true, payload: result }
      }
      const { code, message, retryable } = describeRuntimeFailure(
        result as RuntimeReadinessPayload,
        "LOCAL_RUNTIME_NOT_READY",
        "Local runtime is not ready.",
      )
      setLocalRuntimePromptCode(code)
      setLocalRuntimePromptMessage(message)
      setLocalRuntimePromptRetryable(retryable)
      setShowLocalRuntimePrompt(true)
      return { ok: false, payload: result }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Local runtime readiness check failed."
      setLocalRuntimePromptCode("LOCAL_RUNTIME_CHECK_FAILED")
      setLocalRuntimePromptMessage(message)
      setShowLocalRuntimePrompt(true)
      return { ok: false }
    }
  }, [])

  useEffect(() => {
    if (!localBackendAvailable || !localBackendRef.current) return
    if (mixedWarmupStartedRef.current) return
    mixedWarmupStartedRef.current = true
    void ensureMixedRuntimeReady(false)
  }, [ensureMixedRuntimeReady, localBackendAvailable])

  const handleProcessingModeChange = useCallback(async (mode: ProcessingMode) => {
    if (mode === "local") {
      const readiness = await ensureLocalRuntimeReady()
      if (!readiness.ok) {
        return false
      }
      setProcessingModeState("local")
      setPreferences({ processingMode: "local" })
      void localBackendRef.current?.invoke("set-runtime-preference", "local")
      setShowMixedKeyPrompt(false)
      return true
    }

    setProcessingModeState("mixed")
    setPreferences({ processingMode: "mixed" })
    void localBackendRef.current?.invoke("set-runtime-preference", "mixed")
    if (!canGenerateNotes) {
      setShowMixedKeyPrompt(true)
    }
    return true
  }, [ensureLocalRuntimeReady, canGenerateNotes])

  const handleSaveAnthropicApiKey = useCallback(async (value: string) => {
    const trimmed = value.trim()
    await setApiKeys({ anthropicApiKey: trimmed })
    const status = await getMixedModeAuthStatus()
    setHasAnthropicApiKey(status.hasAnthropicKeyConfigured)
    setMixedAuthSource(status.source)
    if (status.hasAnthropicKeyConfigured) {
      setShowMixedKeyPrompt(false)
    }
  }, [])

  const runSetupAction = useCallback(
    async (label: string, action: () => Promise<unknown>) => {
      setSetupBusy(true)
      setSetupStatusMessage(label)
      try {
        const result = await action()
        const payload = result as { success?: boolean; message?: string; error?: string }
        if (payload?.success === false) {
          throw new Error(payload.error || `${label} failed`)
        }
        if (payload?.message) {
          setSetupStatusMessage(payload.message)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        setSetupStatusMessage(message)
      } finally {
        setSetupBusy(false)
      }
    },
    [],
  )

  const handleRunSetupCheck = useCallback(async () => {
    if (!localBackendRef.current) return
    await runSetupAction("Running system check...", async () => {
      const result = await localBackendRef.current!.invoke("startup-setup-check")
      const payload = result as { checks?: [string, string][] }
      setSetupChecks(payload?.checks || [])
      return result
    })
  }, [runSetupAction])

  const handleDownloadWhisper = useCallback(async () => {
    if (!localBackendRef.current) return
    await runSetupAction("Downloading Whisper model...", async () => localBackendRef.current!.invoke("setup-whisper"))
  }, [runSetupAction])

  const handleDownloadSetupModel = useCallback(async () => {
    if (!localBackendRef.current) return
    await runSetupAction(`Downloading ${selectedSetupModel}...`, async () =>
      localBackendRef.current!.invoke("setup-ollama-and-model", selectedSetupModel),
    )
  }, [runSetupAction, selectedSetupModel])

  const handleCompleteSetup = useCallback(async () => {
    if (!localBackendRef.current) return
    await runSetupAction("Saving setup status...", async () => {
      await localBackendRef.current!.invoke("set-setup-completed", true)
      return { success: true, message: "Local setup completed." }
    })
    setShowLocalSetupWizard(false)
  }, [runSetupAction])

  const useLocalBackend = processingMode === "local" && localBackendAvailable

  // Offline readiness (#17). Only mixed mode needs the network, so the
  // reachability probe stays off entirely in local-only mode.
  const noteMode = usesLocalNoteModel ? "local" : processingMode
  const onlineStatus = useOnlineStatus({ enableProbe: mixedAuthStatusLoaded && noteMode === "mixed" })
  const capabilityStatus = resolveCapabilityStatus({
    online: onlineStatus.online,
    processingMode: noteMode,
    hasApiKey: hasAnthropicApiKey,
    whisperReady: !showMixedRuntimePrompt && !showLocalRuntimePrompt,
  })
  const [showOfflineBlockedDialog, setShowOfflineBlockedDialog] = useState(false)
  const offlineBlocksRecording = !capabilityStatus.canStartRecording && capabilityStatus.fix === "switch-to-local"
  const offlineOverrideRef = useRef(false)
  const pendingRecordingDataRef = useRef<{ patient_name: string; patient_id: string; visit_reason: string } | null>(null)

  useEffect(() => {
    if (!offlineBlocksRecording) setShowOfflineBlockedDialog(false)
  }, [offlineBlocksRecording])

  const handleUploadError = useCallback((error: UploadError) => {
    setWorkflowError(error)
    setTranscriptionStatus("failed")
    setProcessingMetrics((prev) => ({
      ...prev,
      transcriptionEndedAt: prev.transcriptionEndedAt ?? Date.now(),
      processingEndedAt: Date.now(),
    }))
    debugError("Segment upload failed:", error.code, "-", error.message);
    if (
      error.code.toLowerCase() === "blank_audio" ||
      (error.code === "validation_error" && error.message.toLowerCase().includes("blank_audio"))
    ) {
      setLastFailureCode("TRANSCRIPTION_BLANK_AUDIO")
      setTranscriptionErrorMessage("No speech signal detected. Check microphone input/device and retry.")
    }
  }, []);

  const { enqueueSegment, resetQueue } = useSegmentUpload(sessionId, {
    onError: handleUploadError,
    apiBaseUrl: apiBaseUrlRef.current || undefined,
  })

  const cleanupSession = useCallback(() => {
    debugLog('[Cleanup] Closing EventSource connection')
    if (eventSourceRef.current) {
      eventSourceRef.current.close()
      eventSourceRef.current = null
    }
    sessionIdRef.current = null
    setSessionId(null)
    resetQueue()
  }, [resetQueue])

  const buildNoteFromMeeting = useCallback((meeting: BackendProcessingEvent["meetingData"], visitReason?: string) => {
    if (!meeting) return ""
    if (meeting.clinical_note && meeting.clinical_note.trim()) return meeting.clinical_note

    const summary = meeting.summary || ""
    const keyPoints = meeting.key_points || []
    const actionItems = meeting.action_items || []
    const templateName = templateForVisitReason(visitReason || meeting.session_info?.note_type)

    if (templateName === "soap") {
      return [
        "# SOAP Note",
        "",
        "## Subjective",
        "### Chief Complaint",
        "",
        "### History of Present Illness",
        summary || "",
        "",
        "### Review of Systems",
        "",
        "## Objective",
        "### Physical Examination",
        "",
        "## Assessment",
        keyPoints.length ? keyPoints.map((p) => `- ${p}`).join("\n") : "",
        "",
        "## Plan",
        actionItems.length ? actionItems.map((p) => `- ${p}`).join("\n") : "",
      ].join("\n")
    }

    return [
      "# Clinical Note",
      "",
      "## Chief Complaint",
      "",
      "## History of Present Illness",
      summary || "",
      "",
      "## Review of Systems",
      "",
      "## Physical Exam",
      "",
      "## Assessment",
      keyPoints.length ? keyPoints.map((p) => `- ${p}`).join("\n") : "",
      "",
      "## Plan",
      actionItems.length ? actionItems.map((p) => `- ${p}`).join("\n") : "",
    ].join("\n")
  }, [])

  const handleSegmentReady = useCallback(
    (segment: RecordedSegment) => {
      if (!sessionIdRef.current) return
      enqueueSegment({
        seqNo: segment.seqNo,
        startMs: segment.startMs,
        endMs: segment.endMs,
        durationMs: segment.durationMs,
        overlapMs: segment.overlapMs,
        blob: segment.blob,
      })
    },
    [enqueueSegment],
  )

  const {
    isPaused,
    duration,
    startRecording,
    stopRecording,
    pauseRecording,
    resumeRecording,
    error: recordingError,
  } = useAudioRecorder({
    onSegmentReady: handleSegmentReady,
    segmentDurationMs: SEGMENT_DURATION_MS,
    overlapMs: OVERLAP_MS,
    preferredInputDeviceId,
  })

  useEffect(() => {
    if (recordingError) {
      debugError("Recording error:", recordingError)
      setLastFailureCode(micPermissionStatus === "denied" ? "MIC_PERMISSION_DENIED" : "MIC_STREAM_UNAVAILABLE")
      setTranscriptionErrorMessage("Recording failed. Check microphone permission and selected input device.")
      setWorkflowError(
        toPipelineError(recordingError, {
          code: "capture_error",
          message: "Recording failed. Check microphone permission and selected input device.",
          recoverable: true,
        }),
      )
      setTranscriptionStatus("failed")
    }
  }, [micPermissionStatus, recordingError])

  // Stable ref for updateEncounter to avoid EventSource recreation
  const updateEncounterRef = useRef(updateEncounter)
  useEffect(() => {
    updateEncounterRef.current = updateEncounter
  }, [updateEncounter])

  const handleSegmentEvent = useCallback(
    (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data) as {
          stitched_text?: string
          transcript?: string
        }
        const transcript = data.stitched_text || data.transcript || ""
        if (!transcript) return
        const encounterId = currentEncounterIdRef.current
        if (encounterId) {
          void updateEncounterRef.current(encounterId, { transcript_text: transcript })
        }
      } catch (error) {
        debugError("Failed to parse segment event", error)
      }
    },
    [], // No dependencies - uses refs instead
  )

  // Stable refs to avoid EventSource recreation
  const encountersRef = useRef(encounters)
  const noteLengthRef = useRef(noteLength)
  const noteTemplateIdRef = useRef(noteTemplateId)
  const customNoteTemplateRef = useRef(customNoteTemplate)
  const refreshRef = useRef(refresh)

  useEffect(() => {
    encountersRef.current = encounters
    noteLengthRef.current = noteLength
    noteTemplateIdRef.current = noteTemplateId
    customNoteTemplateRef.current = customNoteTemplate
    refreshRef.current = refresh
  }, [encounters, noteLength, noteTemplateId, customNoteTemplate, refresh])

  const processEncounterForNoteGeneration = useCallback(
    async (encounterId: string, transcript: string) => {
      const enc = encountersRef.current.find((e: Encounter) => e.id === encounterId)
      const patientName = enc?.patient_name || ""
      const visitReason = enc?.visit_reason || ""
      const templateId = effectiveTemplateId(noteTemplateIdRef.current, visitReason)
      const template = resolveTemplate({ templateId, customTemplate: customNoteTemplateRef.current })

      debugLog("\n" + "=".repeat(80))
      debugLog("GENERATING CLINICAL NOTE")
      debugLog("=".repeat(80))
      debugLog(`Encounter ID: ${encounterId}`)
      debugLogPHI(`Patient: ${patientName || "Unknown"}`)
      debugLogPHI(`Visit Reason: ${visitReason || "Not provided"}`)
      debugLog(`Note Length: ${noteLengthRef.current}`)
      debugLog(`Note Template: ${templateId}`)
      debugLog(`Transcript length: ${transcript.length} characters`)
      debugLog("=".repeat(80) + "\n")

      setNoteGenerationStatus("in-progress")
      setProcessingMetrics((prev) => ({
        ...prev,
        transcriptionEndedAt: prev.transcriptionEndedAt ?? Date.now(),
        noteGenerationStartedAt: prev.noteGenerationStartedAt ?? Date.now(),
      }))
      try {
        const note = await generateClinicalNote({
          transcript,
          patient_name: patientName,
          visit_reason: visitReason,
          noteLength: noteLengthRef.current,
          template,
          templateId,
        })
        await updateEncounterRef.current(encounterId, {
          note_text: note,
          status: "completed",
        })
        await refreshRef.current()
        setNoteGenerationStatus("done")
        setWorkflowError(null)
        setProcessingMetrics((prev) => ({
          ...prev,
          noteGenerationEndedAt: Date.now(),
          processingEndedAt: Date.now(),
        }))
        debugLog("✅ Clinical note saved to encounter")
        debugLog("\n" + "=".repeat(80))
        debugLog("ENCOUNTER PROCESSING COMPLETE")
        debugLog("=".repeat(80) + "\n")
        setView({ type: "viewing", encounterId })
        // OpenClaw experimental POC (issue #35): fire-and-forget, after the note
        // is saved. No await, no throw path back into note generation.
        void runOpenClawForNote(encounterId, note, setClawReport)
      } catch (err) {
        debugError("❌ Note generation failed:", err)
        setWorkflowError(
          toPipelineError(err, {
            code: "note_generation_error",
            message: "Failed to generate clinical note",
            recoverable: true,
          }),
        )
        setNoteGenerationStatus("failed")
        setProcessingMetrics((prev) => ({
          ...prev,
          noteGenerationEndedAt: Date.now(),
          processingEndedAt: Date.now(),
        }))
        await updateEncounterRef.current(encounterId, { status: "note_generation_failed" })
        await refreshRef.current()
      }
    },
    [], // No dependencies - uses refs instead
  )

  const handleFinalEvent = useCallback(
    (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data) as { final_transcript?: string }
        const transcript = data.final_transcript || ""
        if (!transcript) return
        if (isBlankTranscriptText(transcript)) {
          setTranscriptionErrorMessage("No speech signal detected. Check microphone input/device and retry.")
          setTranscriptionStatus("failed")
          setNoteGenerationStatus("pending")
          return
        }
        finalTranscriptRef.current = transcript
        setTranscriptionErrorMessage("")
        setTranscriptionStatus("done")
        setProcessingMetrics((prev) => ({
          ...prev,
          transcriptionEndedAt: prev.transcriptionEndedAt ?? Date.now(),
        }))
        const encounterId = currentEncounterIdRef.current
        if (encounterId) {
          void (async () => {
            await updateEncounterRef.current(encounterId, { transcript_text: transcript })
            await refreshRef.current()
            await processEncounterForNoteGeneration(encounterId, transcript)
          })()
        }
        cleanupSession()
      } catch (error) {
        debugError("Failed to parse final transcript event", error)
      }
    },
    [cleanupSession, isBlankTranscriptText, processEncounterForNoteGeneration], // Minimal stable dependencies
  )

  const handleStreamError = useCallback((event: MessageEvent | Event) => {
    const readyState = eventSourceRef.current?.readyState
    const hasFinalTranscript = Boolean(finalTranscriptRef.current?.trim())
    const hasActiveSession = Boolean(sessionIdRef.current)

    // EventSource commonly emits a terminal "error" event on normal close.
    // Do not mark processing as failed if we already have final transcript or session is closed.
    if (hasFinalTranscript || !hasActiveSession) {
      debugWarn("Transcription stream closed", { readyState, hasFinalTranscript, hasActiveSession })
      return
    }

    debugError("Transcription stream error", { event, readyState, apiBaseUrl: apiBaseUrlRef.current })
    let streamMessage = "Transcription stream error. Please retry."
    if ("data" in event && typeof event.data === "string" && event.data.length > 0) {
      try {
        const parsed = JSON.parse(event.data) as { code?: string; message?: string }
        const code = (parsed.code || "").toLowerCase()
        if (code === "blank_audio") {
          streamMessage = "No speech signal detected. Check microphone input/device and retry."
        } else if (parsed.message) {
          streamMessage = parsed.message
        }
      } catch {
        // Keep default message for non-JSON or malformed payloads.
      }
    }
    setTranscriptionErrorMessage(streamMessage)
    setWorkflowError(
      createPipelineError("network_error", streamMessage, true, {
        readyState,
      }),
    )
    setTranscriptionStatus("failed")
    setProcessingMetrics((prev) => ({
      ...prev,
      transcriptionEndedAt: prev.transcriptionEndedAt ?? Date.now(),
      processingEndedAt: Date.now(),
    }))
  }, [])

  useEffect(() => {
    if (!sessionId || useLocalBackend) return
    
    debugLog('[EventSource] Connecting to session:', sessionId)
    const baseUrl = apiBaseUrlRef.current
    const streamUrl = baseUrl
      ? `${baseUrl.replace(/\/+$/, "")}/api/transcription/stream/${sessionId}`
      : `/api/transcription/stream/${sessionId}`
    const source = new EventSource(streamUrl)
    eventSourceRef.current = source

    const segmentListener = (event: Event) => handleSegmentEvent(event as MessageEvent)
    const finalListener = (event: Event) => handleFinalEvent(event as MessageEvent)
    const errorListener = (event: Event) => handleStreamError(event)

    source.addEventListener("segment", segmentListener)
    source.addEventListener("final", finalListener)
    source.addEventListener("error", errorListener)

    return () => {
      debugLog('[EventSource] Cleanup: closing connection for session:', sessionId)
      source.removeEventListener("segment", segmentListener)
      source.removeEventListener("final", finalListener)
      source.removeEventListener("error", errorListener)
      source.close()
      if (eventSourceRef.current === source) {
        eventSourceRef.current = null
      }
    }
  }, [handleFinalEvent, handleSegmentEvent, handleStreamError, sessionId, useLocalBackend])
  
  // Cleanup EventSource on page unload/refresh
  useEffect(() => {
    const handleBeforeUnload = () => {
      debugLog('[BeforeUnload] Cleaning up EventSource')
      if (eventSourceRef.current) {
        eventSourceRef.current.close()
        eventSourceRef.current = null
      }
    }
    
    const handleVisibilityChange = () => {
      // If page becomes hidden and we're not actively recording, cleanup
      if (document.hidden && view.type !== 'recording') {
        debugLog('[VisibilityChange] Page hidden, cleaning up EventSource')
        if (eventSourceRef.current) {
          eventSourceRef.current.close()
          eventSourceRef.current = null
        }
      }
    }
    
    window.addEventListener('beforeunload', handleBeforeUnload)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [view.type])

  const startNewSession = useCallback((id: string) => {
    sessionIdRef.current = id
    setSessionId(id)
    resetQueue()
  }, [resetQueue])

  const handleStartNew = () => {
    setView({ type: "new-form" })
  }

  const handleCancelNew = () => {
    setView({ type: "idle" })
  }

  const handleStartRecording = async (data: {
    patient_name: string
    patient_id: string
    visit_reason: string
  }) => {
    try {
      // Guard (#17): never silently let a full visit be recorded when note
      // generation cannot run in the current mode + connectivity state.
      if (offlineBlocksRecording && !offlineOverrideRef.current) {
        pendingRecordingDataRef.current = data
        setShowOfflineBlockedDialog(true)
        return
      }
      offlineOverrideRef.current = false
      if (useLocalBackend) {
        const readiness = await ensureLocalRuntimeReady()
        if (!readiness.ok) {
          return
        }
      }
      if (!useLocalBackend && !canGenerateNotes) {
        setShowMixedKeyPrompt(true)
        setShowSettingsDialog(true)
        return
      }
      if (!useLocalBackend) {
        const readiness = await ensureMixedRuntimeReady(true)
        if (!readiness.ok) {
          return
        }
      }
      const micReady = await runMicReadinessCheck(true)
      if (!micReady) {
        return
      }
      if (!useLocalBackend) {
        cleanupSession()
      }
      finalTranscriptRef.current = ""
      finalRecordingRef.current = null
      setTranscriptionErrorMessage("")
      setTranscriptionStatus("pending")
      setNoteGenerationStatus("pending")
      setProcessingMetrics({})

      const session = crypto.randomUUID()
      if (!useLocalBackend) {
        startNewSession(session)
        void registerSessionTranscriptionLanguage(session)
      }

      const encounter = await addEncounter({
        ...data,
        status: "recording",
        transcript_text: "",
        session_id: session,
      })

      currentEncounterIdRef.current = encounter.id
      // Optimistically flip to recording immediately for responsive UI.
      setView({ type: "recording", encounterId: encounter.id })
      setTranscriptionStatus("in-progress")
      setWorkflowError(null)
      if (!useLocalBackend && localBackendRef.current) {
        const whisperReady = await localBackendRef.current.invoke("ensure-whisper-service")
        if (!(whisperReady as { success?: boolean }).success) {
          throw new Error((whisperReady as { error?: string }).error || "Whisper service unavailable")
        }
      }
      if (useLocalBackend && localBackendRef.current) {
        const sessionName = `OpenScribe ${encounter.id}`
        localSessionNameRef.current = sessionName
        setLocalDurationMs(0)
        setLocalPaused(false)
        localLastTickRef.current = Date.now()
        await localBackendRef.current.invoke("start-recording-ui", sessionName, data.visit_reason)
      } else {
        await startRecording()
      }
    } catch (err) {
      debugError("Failed to start recording:", err)
      const message = err instanceof Error ? err.message.toLowerCase() : ""
      if (message.includes("denied") || message.includes("permission")) {
        setLastFailureCode("MIC_PERMISSION_DENIED")
      } else {
        setLastFailureCode("MIC_STREAM_UNAVAILABLE")
      }
      setTranscriptionErrorMessage("Failed to start recording. Check microphone input/device and permissions.")
      setWorkflowError(
        toPipelineError(err, {
          code: "capture_error",
          message: "Failed to start recording",
          recoverable: true,
        }),
      )
      setTranscriptionStatus("failed")
      setView({ type: "idle" })
    }
  }

  const uploadFinalRecording = useCallback(async (activeSessionId: string, blob: Blob, attempt = 1): Promise<void> => {
    try {
      const formData = new FormData()
      formData.append("session_id", activeSessionId)
      formData.append("file", blob, `${activeSessionId}-full.wav`)
      formData.append("language", transcriptionLanguageRef.current)
      const baseUrl = apiBaseUrlRef.current
      const url = baseUrl
        ? `${baseUrl.replace(/\/+$/, "")}/api/transcription/final`
        : "/api/transcription/final"
      const response = await fetch(url, {
        method: "POST",
        body: formData,
      })
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500
        if (retryable && attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 250 * attempt))
          return uploadFinalRecording(activeSessionId, blob, attempt + 1)
        }
        let serverError: unknown = null
        try {
          const body = (await response.json()) as { error?: unknown }
          serverError = body?.error
        } catch {
          // ignore JSON parse failures
        }
        const failure = createFinalUploadFailure(response.status, serverError)
        const parsedError = failure.parsedError
        if (parsedError) {
          setWorkflowError(parsedError)
          if (String(parsedError.code).toLowerCase() === "blank_audio") {
            setLastFailureCode("TRANSCRIPTION_BLANK_AUDIO")
            setTranscriptionErrorMessage("No speech signal detected. Check microphone input/device and retry.")
          } else {
            setTranscriptionErrorMessage(parsedError.message)
          }
          throw failure.error
        }
        if (failure.error.message.toLowerCase().includes("blank audio")) {
          setLastFailureCode("TRANSCRIPTION_BLANK_AUDIO")
          setTranscriptionErrorMessage("No speech signal detected. Check microphone input/device and retry.")
        } else {
          setTranscriptionErrorMessage(failure.error.message || `Final upload failed (${response.status})`)
        }
        throw failure.error
      }
    } catch (error) {
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 250 * attempt))
        return uploadFinalRecording(activeSessionId, blob, attempt + 1)
      }
      debugError("Failed to upload final recording:", error)
      setTranscriptionErrorMessage((previous) => previous || "Transcription failed. Please retry.")
      const finalUploadWorkflowError = toFinalUploadWorkflowError(error)
      if (finalUploadWorkflowError) {
        setWorkflowError(finalUploadWorkflowError)
      }
      setTranscriptionStatus("failed")
      throw error
    }
  }, [])

  const handleStopRecording = async () => {
    const encounter = currentEncounter
    if (!encounter) return

    await updateEncounter(encounter.id, {
      status: "processing",
      recording_duration: duration,
    })

    setView({ type: "processing", encounterId: encounter.id })
    setProcessingMetrics({
      processingStartedAt: Date.now(),
      transcriptionStartedAt: Date.now(),
    })

    if (useLocalBackend && localBackendRef.current) {
      // Local backend processes in sequence (transcription -> note generation).
      // Keep note generation pending until backend emits stage updates.
      setTranscriptionErrorMessage("")
      setTranscriptionStatus("in-progress")
      setNoteGenerationStatus("pending")
      await localBackendRef.current.invoke("stop-recording-ui")
      localLastTickRef.current = null
      setLocalPaused(false)
      return
    }

    const audioBlob = await stopRecording()
    if (!audioBlob) {
      setTranscriptionErrorMessage("No recording captured. Check microphone input/device and retry.")
      setWorkflowError(
        createPipelineError("processing_error", "Failed to finalize recording", true, { stage: "audio-ingest" }),
      )
      setTranscriptionStatus("failed")
      return
    }

    finalRecordingRef.current = audioBlob

    const activeSessionId = sessionIdRef.current
    if (activeSessionId) {
      void uploadFinalRecording(activeSessionId, audioBlob)
    } else {
      debugError("Missing session identifier for final upload")
      setTranscriptionErrorMessage("Missing session identifier for transcription.")
      setWorkflowError(createPipelineError("capture_error", "Missing session identifier for final upload", true))
      setTranscriptionStatus("failed")
    }
  }

  const handlePauseRecording = async () => {
    if (useLocalBackend && localBackendRef.current) {
      await localBackendRef.current.invoke("pause-recording-ui")
      setLocalPaused(true)
      return
    }
    await pauseRecording()
  }

  const handleResumeRecording = async () => {
    if (useLocalBackend && localBackendRef.current) {
      await localBackendRef.current.invoke("resume-recording-ui")
      setLocalPaused(false)
      localLastTickRef.current = Date.now()
      return
    }
    await resumeRecording()
  }

  const handleRetryTranscription = async () => {
    if (useLocalBackend && localBackendRef.current) {
      const meeting = lastMeetingDataRef.current
      const summaryFile = meeting?.session_info?.summary_file as string | undefined
      if (!summaryFile) {
        setWorkflowError(createPipelineError("storage_error", "Unable to find meeting summary for retry", false))
        setTranscriptionStatus("failed")
        return
      }
      setWorkflowError(null)
      setTranscriptionStatus("in-progress")
      setNoteGenerationStatus("pending")
      setProcessingMetrics({
        processingStartedAt: Date.now(),
        transcriptionStartedAt: Date.now(),
      })
      try {
        await localBackendRef.current.invoke("reprocess-meeting", summaryFile)
        const result = await localBackendRef.current.invoke("list-meetings")
        const parsed = result as { success?: boolean; meetings?: BackendProcessingEvent["meetingData"][] }
        const refreshed = parsed?.meetings?.find((m) => m?.session_info?.summary_file === summaryFile)
        if (refreshed && currentEncounterIdRef.current) {
          lastMeetingDataRef.current = refreshed
          const transcript = refreshed.transcript || ""
          const encounter = encountersRef.current.find((e: Encounter) => e.id === currentEncounterIdRef.current)
          const noteText = buildNoteFromMeeting(refreshed, encounter?.visit_reason)
          await updateEncounterRef.current(currentEncounterIdRef.current, {
            status: "completed",
            transcript_text: transcript,
            note_text: noteText,
          })
          setTranscriptionStatus("done")
          setNoteGenerationStatus("done")
          setProcessingMetrics((prev) => ({
            ...prev,
            transcriptionEndedAt: prev.transcriptionEndedAt ?? Date.now(),
            noteGenerationStartedAt: prev.noteGenerationStartedAt ?? Date.now(),
            noteGenerationEndedAt: Date.now(),
            processingEndedAt: Date.now(),
          }))
          setView({ type: "viewing", encounterId: currentEncounterIdRef.current })
        } else {
          setTranscriptionStatus("failed")
          setNoteGenerationStatus("failed")
          setProcessingMetrics((prev) => ({
            ...prev,
            transcriptionEndedAt: prev.transcriptionEndedAt ?? Date.now(),
            processingEndedAt: Date.now(),
          }))
        }
      } catch (error) {
        setWorkflowError(
          toPipelineError(error, {
            code: "transcription_error",
            message: "Failed to retry transcription",
            recoverable: true,
          }),
        )
        setTranscriptionStatus("failed")
        setNoteGenerationStatus("failed")
        setProcessingMetrics((prev) => ({
          ...prev,
          transcriptionEndedAt: prev.transcriptionEndedAt ?? Date.now(),
          processingEndedAt: Date.now(),
        }))
      }
      return
    }

    const blob = finalRecordingRef.current
    const activeSessionId = sessionIdRef.current
    if (!blob || !activeSessionId) return
    setTranscriptionErrorMessage("")
    setTranscriptionStatus("in-progress")
    setWorkflowError(null)
    try {
      await uploadFinalRecording(activeSessionId, blob)
    } catch {
      // handled in uploadFinalRecording
    }
  }

  const handleRetryNoteGeneration = async () => {
    if (useLocalBackend) {
      return
    }
    const transcript = finalTranscriptRef.current
    const encounterId = currentEncounter?.id
    if (!encounterId || !transcript) return
    setWorkflowError(null)
    setProcessingMetrics((prev) => ({
      ...prev,
      noteGenerationStartedAt: Date.now(),
      noteGenerationEndedAt: undefined,
      processingEndedAt: undefined,
    }))
    await processEncounterForNoteGeneration(encounterId, transcript)
  }

  useEffect(() => {
    if (!localBackendRef.current) return
    const backend = localBackendRef.current
    const progressHandler = (_event: unknown, payload: unknown) => {
      const data = payload as { model?: string; progress?: string }
      if (data?.progress) {
        setSetupStatusMessage(`${data.model || "Model"}: ${data.progress}`)
      }
    }
    backend.on("model-pull-progress", progressHandler)
    return () => {
      backend.removeAllListeners("model-pull-progress")
    }
  }, [localBackendAvailable])

  useEffect(() => {
    if (!useLocalBackend || !localBackendRef.current) return

    const backend = localBackendRef.current
    const stageHandler = (_event: unknown, payload: unknown) => {
      const data = payload as {
        stage?: string
        status?: StepStatus
        startedAtMs?: number
        endedAtMs?: number
        durationMs?: number
      }
      const stageTs = data?.startedAtMs || Date.now()
      if (data?.stage === "transcription" && data.status === "in-progress") {
        setTranscriptionStatus("in-progress")
        setNoteGenerationStatus("pending")
        setProcessingMetrics((prev) => ({
          ...prev,
          processingStartedAt: prev.processingStartedAt ?? stageTs,
          transcriptionStartedAt: prev.transcriptionStartedAt ?? stageTs,
        }))
        return
      }
      if (data?.stage === "transcription" && data.status === "done") {
        const endedAt = data.endedAtMs || Date.now()
        const duration = typeof data.durationMs === "number" ? data.durationMs : undefined
        setTranscriptionStatus("done")
        setProcessingMetrics((prev) => ({
          ...prev,
          processingStartedAt: prev.processingStartedAt ?? (duration ? endedAt - duration : endedAt),
          transcriptionStartedAt: prev.transcriptionStartedAt ?? (duration ? endedAt - duration : endedAt),
          transcriptionEndedAt: endedAt,
        }))
        return
      }
      if (data?.stage === "note_generation" && data.status === "in-progress") {
        setTranscriptionStatus("done")
        setNoteGenerationStatus("in-progress")
        setProcessingMetrics((prev) => ({
          ...prev,
          transcriptionEndedAt: prev.transcriptionEndedAt ?? stageTs,
          noteGenerationStartedAt: prev.noteGenerationStartedAt ?? stageTs,
        }))
        return
      }
      if (data?.stage === "note_generation" && data.status === "done") {
        const endedAt = data.endedAtMs || Date.now()
        const duration = typeof data.durationMs === "number" ? data.durationMs : undefined
        setNoteGenerationStatus("done")
        setProcessingMetrics((prev) => ({
          ...prev,
          noteGenerationStartedAt: prev.noteGenerationStartedAt ?? (duration ? endedAt - duration : endedAt),
          noteGenerationEndedAt: endedAt,
        }))
      }
    }

    const handler = async (_event: unknown, payload: unknown) => {
      const data = payload as BackendProcessingEvent
      const encounterId = currentEncounterIdRef.current
      if (!encounterId) return

      if (!data.success) {
        setWorkflowError(
          createPipelineError("transcription_error", data.error || "Transcription failed", true, {
            stage: "transcription",
          }),
        )
        setTranscriptionStatus("failed")
        setNoteGenerationStatus("failed")
        setProcessingMetrics((prev) => ({
          ...prev,
          transcriptionEndedAt: prev.transcriptionEndedAt ?? Date.now(),
          processingEndedAt: Date.now(),
        }))
        await updateEncounterRef.current(encounterId, { status: "transcription_failed" })
        return
      }

      const meeting = data.meetingData
      lastMeetingDataRef.current = meeting ?? null
      const transcript = meeting?.transcript || ""
      if (isBlankTranscriptText(transcript)) {
        setTranscriptionErrorMessage("No speech signal detected. Check microphone input/device and retry.")
        setTranscriptionStatus("failed")
        setNoteGenerationStatus("pending")
        await updateEncounterRef.current(encounterId, { status: "transcription_failed" })
        return
      }
      const encounter = encountersRef.current.find((e: Encounter) => e.id === encounterId)
      const noteText = buildNoteFromMeeting(meeting, encounter?.visit_reason)
      const durationSeconds = meeting?.session_info?.duration_seconds

      finalTranscriptRef.current = transcript
      setTranscriptionErrorMessage("")

      await updateEncounterRef.current(encounterId, {
        status: "completed",
        transcript_text: transcript,
        note_text: noteText,
        recording_duration: durationSeconds ? Math.round(durationSeconds / 1000) : duration,
      })

      setTranscriptionStatus("done")
      setNoteGenerationStatus("done")
      setWorkflowError(null)
      setProcessingMetrics((prev) => ({
        ...prev,
        transcriptionEndedAt: prev.transcriptionEndedAt ?? Date.now(),
        noteGenerationStartedAt: prev.noteGenerationStartedAt ?? Date.now(),
        noteGenerationEndedAt: Date.now(),
        processingEndedAt: Date.now(),
      }))
      setView({ type: "viewing", encounterId })
    }

    backend.on("processing-stage", stageHandler)
    backend.on("processing-complete", handler)
    return () => {
      backend.removeAllListeners("processing-stage")
      backend.removeAllListeners("processing-complete")
    }
  }, [buildNoteFromMeeting, duration, isBlankTranscriptText, useLocalBackend])

  useEffect(() => {
    if (!useLocalBackend || view.type !== "recording") return
    const tick = () => {
      const now = Date.now()
      if (localLastTickRef.current && !localPaused) {
        setLocalDurationMs((prev) => prev + (now - localLastTickRef.current!))
      }
      localLastTickRef.current = now
    }
    tick()
    const interval = window.setInterval(tick, 250)
    return () => window.clearInterval(interval)
  }, [useLocalBackend, localPaused, view.type])

  const currentEncounter = encounters.find((e: Encounter) => "encounterId" in view && e.id === view.encounterId)
  const selectedEncounter = view.type === "viewing" ? encounters.find((e: Encounter) => e.id === view.encounterId) : null

  const handleSelectEncounter = (encounter: Encounter) => {
    if (view.type === "recording") return
    setView({ type: "viewing", encounterId: encounter.id })
  }

  const handleSaveNote = async (noteText: string) => {
    if (!selectedEncounter) return
    await updateEncounter(selectedEncounter.id, { note_text: noteText })
  }

  const handleDeleteEncounter = async (encounterId: string) => {
    await removeEncounter(encounterId)
    if (currentEncounterIdRef.current === encounterId) {
      currentEncounterIdRef.current = null
    }
    setView((prev) => {
      if (
        (prev.type === "recording" || prev.type === "processing" || prev.type === "viewing") &&
        prev.encounterId === encounterId
      ) {
        return { type: "idle" }
      }
      return prev
    })
  }

  const renderMainContent = () => {
    switch (view.type) {
      case "idle":
        return <IdleView onStartNew={handleStartNew} />
      case "new-form":
        return (
          <div className="flex h-full items-center justify-center p-8">
            <NewEncounterForm onStart={handleStartRecording} onCancel={handleCancelNew} />
          </div>
        )
      case "recording":
        return (
          <div className="flex h-full items-center justify-center p-8">
            <RecordingView
              patientName={currentEncounter?.patient_name || ""}
              patientId={currentEncounter?.patient_id || ""}
              duration={useLocalBackend ? Math.floor(localDurationMs / 1000) : duration}
              isPaused={useLocalBackend ? localPaused : isPaused}
              onStop={handleStopRecording}
              onPause={handlePauseRecording}
              onResume={handleResumeRecording}
            />
          </div>
        )
      case "processing": {
        const retryAction = noteGenerationStatus === "failed" ? handleRetryNoteGeneration : handleRetryTranscription
        return (
          <div className="flex h-full items-center justify-center p-8">
            <div className="flex w-full flex-col items-center">
              {workflowError && <WorkflowErrorDisplay error={workflowError} onRetry={workflowError.recoverable ? retryAction : undefined} />}
              <ProcessingView
                patientName={currentEncounter?.patient_name || ""}
                transcriptionStatus={transcriptionStatus}
                noteGenerationStatus={noteGenerationStatus}
                transcriptionErrorMessage={transcriptionErrorMessage}
                onRetryTranscription={handleRetryTranscription}
                onRetryNoteGeneration={handleRetryNoteGeneration}
              />
            </div>
          </div>
        )
      }
      case "viewing":
        return selectedEncounter ? (
          <div className="flex h-full min-h-0 flex-col">
            <div className="min-h-0 flex-1">
              <NoteEditor encounter={selectedEncounter} onSave={handleSaveNote} />
            </div>
            {/* OpenClaw experimental POC (issue #35) */}
            {clawReport && clawReport.encounterId === selectedEncounter.id && (
              <div className="max-h-72 shrink-0 overflow-y-auto border-t border-border bg-background p-4">
                <ClawReportPanel report={clawReport} onDismiss={() => setClawReport(null)} />
              </div>
            )}
          </div>
        ) : (
          <IdleView onStartNew={handleStartNew} />
        )
      default:
        return <IdleView onStartNew={handleStartNew} />
    }
  }

  return (
    <>
      <LocalSetupWizard
        isOpen={showLocalSetupWizard}
        checks={setupChecks}
        selectedModel={selectedSetupModel}
        supportedModels={supportedModels}
        isBusy={setupBusy}
        statusMessage={setupStatusMessage}
        onSelectedModelChange={setSelectedSetupModel}
        onRunCheck={handleRunSetupCheck}
        onDownloadWhisper={handleDownloadWhisper}
        onDownloadModel={handleDownloadSetupModel}
        onComplete={handleCompleteSetup}
        onSkip={() => setShowLocalSetupWizard(false)}
      />
      {showPermissionsDialog && (
        <PermissionsDialog onComplete={handlePermissionsComplete} preferredInputDeviceId={preferredInputDeviceId} />
      )}
      <SettingsDialog
        isOpen={showSettingsDialog}
        onClose={handleCloseSettings}
        noteLength={noteLength}
        onNoteLengthChange={handleNoteLengthChange}
        processingMode={processingMode}
        onProcessingModeChange={handleProcessingModeChange}
        localBackendAvailable={localBackendAvailable}
        anthropicApiKey={anthropicApiKeyInput}
        onAnthropicApiKeyChange={setAnthropicApiKeyInput}
        onSaveAnthropicApiKey={handleSaveAnthropicApiKey}
        audioInputDevices={audioInputDevices}
        preferredInputDeviceId={preferredInputDeviceId}
        onPreferredInputDeviceChange={handlePreferredInputDeviceChange}
        micPermissionStatus={micPermissionStatus}
        mixedAuthSource={mixedAuthSource}
        lastMicReadinessMessage={lastMicReadiness?.userMessage || (lastMicReadiness?.success ? "Ready" : "")}
        lastMicReadinessMetrics={lastMicReadiness?.metrics || null}
        lastFailureCode={lastFailureCode}
        onRunMicrophoneCheck={async () => {
          await runMicReadinessCheck(true)
        }}
        noteTemplateId={noteTemplateId}
        onNoteTemplateIdChange={handleNoteTemplateIdChange}
        customNoteTemplate={customNoteTemplate}
        onCustomNoteTemplateChange={handleCustomNoteTemplateChange}
        transcriptionLanguage={transcriptionLanguage}
        onTranscriptionLanguageChange={handleTranscriptionLanguageChange}
        openClawMode={openClawMode}
        onOpenClawModeChange={handleOpenClawModeChange}
      />
      {showMixedKeyPrompt && processingMode === "mixed" && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl border border-border bg-background p-6 shadow-2xl">
            <h3 className="text-lg font-semibold text-foreground">Anthropic Key Required for Mixed Mode</h3>
            <p className="mt-2 text-sm text-muted-foreground">
              Mixed mode uses Claude for note generation. Add your Anthropic key in Settings, or switch to local-only mode.
            </p>
            <div className="mt-5 flex gap-3">
              <button
                type="button"
                className="rounded-full border border-border px-4 py-2 text-sm font-medium text-foreground hover:bg-accent"
                onClick={() => {
                  setShowMixedKeyPrompt(false)
                  setShowSettingsDialog(true)
                }}
              >
                Add Key in Settings
              </button>
              <button
                type="button"
                disabled={!localBackendAvailable}
                className="rounded-full bg-foreground px-4 py-2 text-sm font-medium text-background hover:bg-foreground/90 disabled:cursor-not-allowed disabled:opacity-50"
                onClick={async () => {
                  if (!localBackendAvailable) return
                  const switched = await handleProcessingModeChange("local")
                  if (switched) {
                    setShowMixedKeyPrompt(false)
                    setShowSettingsDialog(false)
                  }
                }}
              >
                Switch to Local-only
              </button>
            </div>
          </div>
        </div>
      )}
      {showMixedRuntimePrompt && processingMode === "mixed" && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl border border-border bg-background p-6 shadow-2xl">
            <h3 className="text-lg font-semibold text-foreground">Mixed Mode Not Ready</h3>
            <p className="mt-2 text-sm text-muted-foreground">
              {mixedRuntimePromptMessage || "Whisper runtime is not ready yet."}
            </p>
            {mixedRuntimePromptCode && (
              <p className="mt-2 text-xs text-muted-foreground">Code: {mixedRuntimePromptCode}</p>
            )}
            {!mixedRuntimePromptRetryable && (
              <p className="mt-2 text-xs font-medium text-amber-700 dark:text-amber-500">
                This needs a fix, not a retry. See docs/WHISPER-TROUBLESHOOTING.md.
              </p>
            )}
            <div className="mt-5 flex gap-3">
              {mixedRuntimePromptRetryable && (
                <button
                  type="button"
                  className="rounded-full border border-border px-4 py-2 text-sm font-medium text-foreground hover:bg-accent"
                  onClick={async () => {
                    const readiness = await ensureMixedRuntimeReady(true)
                    if (readiness.ok) {
                      setShowMixedRuntimePrompt(false)
                    }
                  }}
                >
                  Retry
                </button>
              )}
              <button
                type="button"
                className="rounded-full bg-foreground px-4 py-2 text-sm font-medium text-background hover:bg-foreground/90"
                onClick={() => {
                  setShowMixedRuntimePrompt(false)
                  setShowSettingsDialog(true)
                }}
              >
                Open Settings
              </button>
            </div>
          </div>
        </div>
      )}
      {showLocalRuntimePrompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl border border-border bg-background p-6 shadow-2xl">
            <h3 className="text-lg font-semibold text-foreground">Local Mode Not Ready</h3>
            <p className="mt-2 text-sm text-muted-foreground">
              {localRuntimePromptMessage || "Local runtime checks failed."}
            </p>
            {localRuntimePromptCode && (
              <p className="mt-2 text-xs text-muted-foreground">Code: {localRuntimePromptCode}</p>
            )}
            {!localRuntimePromptRetryable && (
              <p className="mt-2 text-xs font-medium text-amber-700 dark:text-amber-500">
                This needs a fix, not a retry. See docs/WHISPER-TROUBLESHOOTING.md.
              </p>
            )}
            <div className="mt-5 flex gap-3">
              <button
                type="button"
                className="rounded-full border border-border px-4 py-2 text-sm font-medium text-foreground hover:bg-accent"
                onClick={() => {
                  setShowLocalRuntimePrompt(false)
                  setShowLocalSetupWizard(true)
                }}
              >
                Open Local Setup
              </button>
              <button
                type="button"
                className="rounded-full bg-foreground px-4 py-2 text-sm font-medium text-background hover:bg-foreground/90"
                onClick={async () => {
                  setShowLocalRuntimePrompt(false)
                  await handleProcessingModeChange("mixed")
                  if (!canGenerateNotes) {
                    setShowSettingsDialog(true)
                    setShowMixedKeyPrompt(true)
                  }
                }}
              >
                Stay on Mixed
              </button>
            </div>
          </div>
        </div>
      )}
      {showOfflineBlockedDialog && (
        <OfflineBlockedDialog
          status={capabilityStatus}
          localBackendAvailable={localBackendAvailable}
          onDismiss={() => setShowOfflineBlockedDialog(false)}
          onRecheck={onlineStatus.recheck}
          onSwitchToLocal={async () => {
            const switched = await handleProcessingModeChange("local")
            if (switched) setShowOfflineBlockedDialog(false)
          }}
          onOpenSettings={() => {
            setShowOfflineBlockedDialog(false)
            setShowSettingsDialog(true)
          }}
          onProceedAnyway={() => {
            const pending = pendingRecordingDataRef.current
            setShowOfflineBlockedDialog(false)
            if (!pending) return
            offlineOverrideRef.current = true
            void handleStartRecording(pending)
          }}
        />
      )}
      {httpsWarning && (
        <div className="fixed top-0 left-0 right-0 z-50 bg-destructive px-4 py-2 text-center text-sm font-semibold text-destructive-foreground">
          {httpsWarning}
        </div>
      )}
      <div className="flex h-screen w-screen overflow-hidden bg-background">
        <div className="flex h-full w-72 shrink-0 flex-col overflow-hidden border-r border-sidebar-border bg-sidebar">
          <EncounterList
            encounters={encounters}
            selectedId={view.type === "viewing" ? view.encounterId : null}
            onSelect={handleSelectEncounter}
            onNewEncounter={handleStartNew}
            onDeleteEncounter={handleDeleteEncounter}
            disabled={view.type === "recording"}
          />
          <ModelIndicator processingMode={noteMode} />
          <SettingsBar onOpenSettings={handleOpenSettings} capabilityStatus={capabilityStatus} />
        </div>
        <main className="flex flex-1 flex-col overflow-hidden bg-background">
          {renderMainContent()}
        </main>
      </div>
    </>
  )
}

export default function HomePage() {
  return (
    <ErrorBoundary>
      <HomePageContent />
    </ErrorBoundary>
  )
}
