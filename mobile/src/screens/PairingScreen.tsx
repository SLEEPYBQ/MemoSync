import React, { useCallback, useEffect, useRef, useState } from "react"
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native"
import { CameraView, useCameraPermissions } from "expo-camera"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { Ionicons } from "@expo/vector-icons"
import { cardShadow, colorWithAlpha, radius, spacing, typeScale, useTheme } from "../theme"
import { horizontalContentInset } from "../lib/layout"
import { MOBILE_TYPOGRAPHY } from "../lib/typography"
import { Button } from "../components/ui/Button"
import {
  createPairingRequest,
  fetchPairingStatus,
  formatHostForUrl,
  formatPairingCode,
  normalizeHostInput,
  PairingStatusRequestError,
  parsePairingUri,
  stripEmbeddedPortFromHostInput,
} from "../lib/pairing"
import { useHostStore } from "../lib/hostStore"
import type { PairingStatusResponse } from "../types"

interface PendingPairingAttempt {
  requestId: string
  code: string
  host: string
  port: number
  secure: boolean
  deviceName: string
}

type Phase =
  | { kind: "entry" }
  | { kind: "connecting" }
  | ({ kind: "awaiting" } & PendingPairingAttempt)
  | { kind: "failed"; message: string }

const POLL_INTERVAL_MS = 2_000
const SCAN_HINT_MS = 2_000
const SCAN_HINT_COOLDOWN_MS = 4_000

function credentialSaveFailure(error: unknown): Phase {
  const detail = error instanceof Error && error.message ? ` ${error.message}` : ""
  return {
    kind: "failed",
    message: `The host approved pairing, but this device could not save the credential.${detail} Start pairing again.`,
  }
}

function defaultDeviceName(): string {
  const os = Platform.OS === "ios" ? "iPhone" : Platform.OS === "android" ? "Android" : "Mobile"
  return `MemoSync ${os}`
}

/**
 * Pairing flow: enter host:port (or scan the host settings QR) → POST a
 * pairing request → show the returned code large so it can be compared with
 * the host screen → poll sequentially every 2s → on approval persist the device
 * token in the keychain and let the root navigator switch to the project list.
 */
export function PairingScreen() {
  const { colors, dark } = useTheme()
  const insets = useSafeAreaInsets()
  const pair = useHostStore((s) => s.pair)

  const [hostInput, setHostInput] = useState("")
  const [portInput, setPortInput] = useState("")
  const [deviceName, setDeviceName] = useState(defaultDeviceName())
  const [phase, setPhase] = useState<Phase>({ kind: "entry" })
  const [resumableAttempt, setResumableAttempt] = useState<PendingPairingAttempt | null>(null)
  const [scanning, setScanning] = useState(false)
  const [invalidQr, setInvalidQr] = useState(false)
  const [cameraPermission, requestCameraPermission] = useCameraPermissions()
  const scanLock = useRef(true)
  const scanHintTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const nextScanHintAt = useRef(0)
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const connectAbortRef = useRef<AbortController | null>(null)
  const pollAbortRef = useRef<AbortController | null>(null)
  const lastPendingAttemptRef = useRef<PendingPairingAttempt | null>(null)

  const cancelRequests = useCallback(() => {
    const seq = ++requestSeqRef.current
    connectAbortRef.current?.abort()
    connectAbortRef.current = null
    pollAbortRef.current?.abort()
    pollAbortRef.current = null
    return seq
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cancelRequests()
      if (scanHintTimer.current !== null) clearTimeout(scanHintTimer.current)
    }
  }, [cancelRequests])

  const showTarget = useCallback(({ host, port, secure }: Pick<PendingPairingAttempt, "host" | "port" | "secure">) => {
    // Keep the scheme visible so retrying a pasted or scanned HTTPS target
    // cannot silently fall back to HTTP.
    setHostInput(secure ? `https://${formatHostForUrl(host)}` : host)
    setPortInput(String(port))
  }, [])

  const handleHostChange = useCallback((value: string) => {
    const parsedUri = parsePairingUri(value)
    if (parsedUri) {
      showTarget(parsedUri)
      return
    }
    setHostInput(value)
  }, [showTarget])

  const handleHostEndEditing = useCallback(() => {
    const trimmed = hostInput.trim()
    if (!trimmed) return
    if (!/^https?:\/\//i.test(trimmed) && stripEmbeddedPortFromHostInput(trimmed) === trimmed) return
    const parsed = normalizeHostInput(hostInput, portInput)
    if (parsed) showTarget(parsed)
  }, [hostInput, portInput, showTarget])
  const handlePortChange = useCallback((value: string) => {
    setPortInput(value)
    setHostInput(stripEmbeddedPortFromHostInput)
  }, [])

  // -- QR scanning ------------------------------------------------------------

  const closeScanner = useCallback(() => {
    scanLock.current = true
    if (scanHintTimer.current !== null) {
      clearTimeout(scanHintTimer.current)
      scanHintTimer.current = null
    }
    setInvalidQr(false)
    setScanning(false)
  }, [])

  const handleScanned = useCallback(({ data }: { data: string }) => {
    if (!mountedRef.current || scanLock.current) return
    const parsed = parsePairingUri(data)
    if (!parsed) {
      const now = Date.now()
      if (now >= nextScanHintAt.current) {
        nextScanHintAt.current = now + SCAN_HINT_COOLDOWN_MS
        setInvalidQr(true)
        scanHintTimer.current = setTimeout(() => {
          scanHintTimer.current = null
          setInvalidQr(false)
        }, SCAN_HINT_MS)
      }
      return
    }
    showTarget(parsed)
    closeScanner()
    // Let the user confirm and tap Connect — pairing involves comparing the
    // code on both screens, so fully automatic submission is not desirable.
  }, [showTarget, closeScanner])

  const startScanning = useCallback(async () => {
    const seq = cancelRequests()
    setPhase((current) => current.kind === "connecting" || current.kind === "awaiting" ? { kind: "entry" } : current)
    if (!cameraPermission?.granted) {
      const result = await requestCameraPermission()
      if (!mountedRef.current || seq !== requestSeqRef.current) return
      if (!result.granted) {
        Alert.alert("Camera access needed", "Allow camera access in Settings to scan the MemoSync pairing QR code.", [
          { text: "Cancel", style: "cancel" },
          { text: "Open Settings", onPress: () => void Linking.openSettings() },
        ])
        return
      }
    }
    nextScanHintAt.current = 0
    scanLock.current = false
    setScanning(true)
  }, [cameraPermission?.granted, requestCameraPermission, cancelRequests])

  // -- Connect + poll -----------------------------------------------------------

  const connect = useCallback(async () => {
    const seq = cancelRequests()
    const target = normalizeHostInput(hostInput, portInput)
    if (!target) {
      setPhase({ kind: "failed", message: "Enter a valid host and port, for example 192.168.1.20 and 4040." })
      return
    }
    const resolvedName = deviceName.trim() || defaultDeviceName()
    showTarget(target)
    setPhase({ kind: "connecting" })
    const controller = new AbortController()
    connectAbortRef.current = controller
    const isCurrent = () => mountedRef.current && seq === requestSeqRef.current

    try {
      // Reuse a matching pending request to avoid burning slots on the host:
      // it caps pending requests per IP and has no unauthenticated cancel.
      const previous = lastPendingAttemptRef.current
      if (
        previous &&
        previous.host === target.host &&
        previous.port === target.port &&
        previous.secure === target.secure &&
        previous.deviceName === resolvedName
      ) {
        let existing: PairingStatusResponse | undefined
        try {
          existing = await fetchPairingStatus(
            previous.host, previous.port, previous.requestId, previous.code, previous.secure, controller.signal,
          )
        } catch {
          // Stale or unreachable — fall through and request a fresh code.
        }
        if (!isCurrent()) return
        if (existing?.status === "pending") {
          setResumableAttempt(previous)
          setPhase({ kind: "awaiting", ...previous })
          return
        }
        if (existing) {
          lastPendingAttemptRef.current = null
          setResumableAttempt(null)
          if (existing.status === "approved") {
            if (!existing.token?.trim()) {
              setPhase({
                kind: "failed",
                message: "The host approved pairing without returning a device credential. Start pairing again.",
              })
              return
            }
            try {
              await pair({ ...target, token: existing.token, deviceName: resolvedName })
            } catch (error) {
              if (isCurrent()) setPhase(credentialSaveFailure(error))
            }
            return
          }
        }
      }
      const { requestId, code } = await createPairingRequest(
        target.host, target.port, resolvedName, target.secure, controller.signal,
      )
      if (!isCurrent()) return
      const attempt: PendingPairingAttempt = {
        requestId,
        code,
        ...target,
        deviceName: resolvedName,
      }
      lastPendingAttemptRef.current = attempt
      setResumableAttempt(attempt)
      setPhase({ kind: "awaiting", ...attempt })
    } catch (error) {
      if (!isCurrent()) return
      const message = error instanceof Error ? error.message : "Could not reach the MemoSync host."
      setPhase({ kind: "failed", message })
    } finally {
      if (connectAbortRef.current === controller) connectAbortRef.current = null
    }
  }, [hostInput, portInput, deviceName, pair, cancelRequests, showTarget])

  useEffect(() => {
    if (phase.kind !== "awaiting") return
    const controller = new AbortController()
    pollAbortRef.current = controller
    const seq = requestSeqRef.current
    const isCurrent = () => mountedRef.current && seq === requestSeqRef.current && !controller.signal.aborted
    let timer: ReturnType<typeof setTimeout> | null = null

    const clearStoredAttemptIfSame = () => {
      if (lastPendingAttemptRef.current?.requestId === phase.requestId) {
        lastPendingAttemptRef.current = null
        setResumableAttempt(null)
      }
    }

    const scheduleNext = () => {
      if (!isCurrent()) return
      timer = setTimeout(() => {
        void pollOnce()
      }, POLL_INTERVAL_MS)
    }

    const pollOnce = async () => {
      if (!isCurrent()) return
      try {
        const status = await fetchPairingStatus(
          phase.host, phase.port, phase.requestId, phase.code, phase.secure, controller.signal,
        )
        if (!isCurrent()) return
        if (status.status === "approved") {
          clearStoredAttemptIfSame()
          if (!status.token?.trim()) {
            setPhase({
              kind: "failed",
              message: "The host approved pairing without returning a device credential. Start pairing again.",
            })
            return
          }
          try {
            await pair({
              host: phase.host,
              port: phase.port,
              secure: phase.secure,
              token: status.token,
              deviceName: phase.deviceName,
            })
            // Navigation switches automatically: the root navigator renders
            // the project screens once credentials exist.
          } catch (error) {
            if (isCurrent()) setPhase(credentialSaveFailure(error))
          }
          return
        }
        if (status.status === "denied") {
          clearStoredAttemptIfSame()
          setPhase({ kind: "failed", message: "The host denied this pairing request." })
          return
        }
        if (status.status === "expired") {
          clearStoredAttemptIfSame()
          setPhase({ kind: "failed", message: "The pairing request expired. Start a new one." })
          return
        }
        scheduleNext()
      } catch (error) {
        if (!isCurrent()) return
        if (error instanceof PairingStatusRequestError) {
          if (error.status === 404) {
            clearStoredAttemptIfSame()
            setPhase({
              kind: "failed",
              message: "The host no longer recognizes this pairing request, usually because it restarted. Start pairing again.",
            })
            return
          }
          if (error.status === 403) {
            clearStoredAttemptIfSame()
            setPhase({
              kind: "failed",
              message: "Remote access was turned off on the MemoSync host. Enable it in MemoSync settings and try again.",
            })
            return
          }
          if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
            clearStoredAttemptIfSame()
            setPhase({
              kind: "failed",
              message: error.serverMessage || `This pairing request is no longer valid (HTTP ${error.status}). Start pairing again.`,
            })
            return
          }
        }
        // Transient network errors retry on the next sequential tick.
        scheduleNext()
      }
    }

    scheduleNext()
    return () => {
      controller.abort()
      if (pollAbortRef.current === controller) pollAbortRef.current = null
      if (timer !== null) clearTimeout(timer)
    }
  }, [phase, pair])

  const reset = useCallback(() => {
    cancelRequests()
    setPhase({ kind: "entry" })
  }, [cancelRequests])
  const resumePendingCode = useCallback(() => {
    cancelRequests()
    const attempt = lastPendingAttemptRef.current
    if (!attempt) return
    setDeviceName(attempt.deviceName)
    showTarget(attempt)
    setPhase({ kind: "awaiting", ...attempt })
  }, [cancelRequests, showTarget])

  // -- Render -------------------------------------------------------------------

  if (scanning) {
    return (
      <View style={styles.scannerContainer}>
        <CameraView
          style={StyleSheet.absoluteFill}
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={handleScanned}
        />
        <View style={styles.scannerReticle} pointerEvents="none" />
        <View
          style={[
            styles.scannerOverlay,
            {
              bottom: Math.max(insets.bottom, spacing.lg) + spacing.xl,
              left: insets.left + spacing.xl,
              right: insets.right + spacing.xl,
            },
          ]}
        >
          <Text style={styles.scannerHint} accessibilityLiveRegion="polite">
            {invalidQr ? "This isn’t a MemoSync pairing QR code." : "Point at the QR code in MemoSync settings"}
          </Text>
          <Pressable onPress={closeScanner} style={({ pressed }) => [styles.scannerButton, pressed && styles.pressed]}>
            <Text style={styles.scannerButtonText}>Enter manually</Text>
          </Pressable>
        </View>
      </View>
    )
  }

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <ScrollView
        style={[styles.flex, { backgroundColor: colors.background }]}
        contentContainerStyle={[
          styles.content,
          horizontalContentInset(insets, spacing.xl),
          {
            paddingTop: Math.max(insets.top + spacing.lg, spacing.xxl),
            paddingBottom: Math.max(insets.bottom + spacing.lg, spacing.xxl),
          },
        ]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <View style={styles.inner}>
          <View style={styles.header}>
            <Image source={require("../../assets/memosync-icon.png")} style={styles.logo} resizeMode="contain" />
            <View style={styles.headerText}>
              <Text style={[styles.title, { color: colors.foreground }]}>Connect to MemoSync</Text>
              <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
                Pair this device with a MemoSync host on your network. Open MemoSync settings on your computer to find the pairing QR code.
              </Text>
            </View>
          </View>

          {phase.kind === "awaiting" ? (
            <View style={[styles.card, cardShadow(dark), { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Text style={[styles.cardEyebrow, { color: colors.mutedForeground }]}>Pairing code</Text>
              <View style={[styles.codePanel, { backgroundColor: colors.background, borderColor: colors.border }]}>
                <Text style={[styles.pairingCode, { color: colors.foreground }]} selectable numberOfLines={1} adjustsFontSizeToFit>
                  {formatPairingCode(phase.code)}
                </Text>
              </View>
              <Text style={[styles.awaitingHint, { color: colors.mutedForeground }]}>
                Compare this code with your computer, then approve the request there.
              </Text>
              <View style={[styles.waitingRow, { borderColor: colors.border, backgroundColor: colors.sidebar }]}> 
                <ActivityIndicator size="small" color={colors.mutedForeground} />
                <Text style={[styles.waitingText, { color: colors.mutedForeground }]}>Waiting for approval</Text>
              </View>
              <Button label="Cancel pairing" tone="text" size="compact" onPress={reset} fullWidth />
            </View>
          ) : (
            <View style={[styles.card, cardShadow(dark), { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={styles.hostRow}>
                <View style={styles.hostField}>
                  <FieldLabel label="Host" colors={colors} />
                  <PairingInput
                    value={hostInput}
                    onChangeText={handleHostChange}
                    onEndEditing={handleHostEndEditing}
                    placeholder="192.168.1.20"
                    keyboardType="url"
                    editable={phase.kind !== "connecting"}
                    colors={colors}
                  />
                </View>
                <View style={styles.portField}>
                  <FieldLabel label="Port" colors={colors} />
                  <PairingInput
                    value={portInput}
                    onChangeText={handlePortChange}
                    placeholder="4040"
                    keyboardType="number-pad"
                    editable={phase.kind !== "connecting"}
                    colors={colors}
                  />
                </View>
              </View>

              <View>
                <FieldLabel label="Device name" colors={colors} />
                <PairingInput
                  value={deviceName}
                  onChangeText={setDeviceName}
                  placeholder={defaultDeviceName()}
                  autoCapitalize="words"
                  editable={phase.kind !== "connecting"}
                  colors={colors}
                />
              </View>

              {phase.kind === "failed" ? (
                <View style={[styles.errorBox, { backgroundColor: colorWithAlpha(colors.destructive, dark ? 0.14 : 0.07), borderColor: colorWithAlpha(colors.destructive, 0.24) }]}>
                  <Ionicons name="warning-outline" size={16} color={colors.destructive} />
                  <Text style={[styles.errorText, { color: colors.destructive }]}>{phase.message}</Text>
                </View>
              ) : null}

              <View style={styles.actions}>
                <Button
                  label={phase.kind === "connecting" ? "Connecting…" : "Connect"}
                  icon={phase.kind === "connecting" ? undefined : "link-outline"}
                  tone="primary"
                  fullWidth
                  loading={phase.kind === "connecting"}
                  onPress={connect}
                />
                {resumableAttempt ? (
                  <Button
                    label={`Resume code ${formatPairingCode(resumableAttempt.code)}`}
                    icon="key-outline"
                    tone="secondary"
                    fullWidth
                    disabled={phase.kind === "connecting"}
                    onPress={resumePendingCode}
                  />
                ) : null}
                <Button label="Scan QR code" icon="scan-outline" tone="secondary" fullWidth disabled={phase.kind === "connecting"} onPress={() => void startScanning()} />
              </View>
            </View>
          )}

          <Text style={[styles.footerNote, { color: colors.mutedForeground }]}> 
            Pairing uses a one-time code and stores the device token in this phone’s secure keychain.
          </Text>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

type Colors = ReturnType<typeof useTheme>["colors"]

function FieldLabel({ label, colors }: { label: string; colors: Colors }) {
  return <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>{label}</Text>
}

function PairingInput(props: {
  value: string
  onChangeText: (value: string) => void
  onEndEditing?: () => void
  placeholder: string
  editable: boolean
  keyboardType?: "url" | "number-pad" | "default"
  autoCapitalize?: "none" | "words"
  colors: Colors
}) {
  return (
    <TextInput
      value={props.value}
      onChangeText={props.onChangeText}
      onEndEditing={props.onEndEditing}
      placeholder={props.placeholder}
      autoCapitalize={props.autoCapitalize ?? "none"}
      autoCorrect={false}
      editable={props.editable}
      keyboardType={props.keyboardType ?? "default"}
      returnKeyType="done"
      selectionColor={props.colors.focus}
      style={[
        styles.input,
        {
          borderColor: props.colors.input,
          color: props.colors.foreground,
          backgroundColor: props.colors.background,
        },
      ]}
    />
  )
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  pressed: {
    opacity: 0.72,
  },
  content: {
    flexGrow: 1,
    justifyContent: "center",
    paddingVertical: spacing.xxl,
  },
  inner: {
    width: "100%",
    maxWidth: 430,
    alignSelf: "center",
    gap: spacing.xl,
  },
  header: {
    alignItems: "center",
    gap: spacing.lg,
  },
  logo: {
    width: 62,
    height: 62,
  },
  headerText: {
    alignItems: "center",
    gap: spacing.sm,
  },
  title: {
    ...MOBILE_TYPOGRAPHY.title,
    textAlign: "center",
  },
  subtitle: {
    ...MOBILE_TYPOGRAPHY.bodySmall,
    textAlign: "center",
    maxWidth: 330,
  },
  card: {
    borderRadius: radius.xl,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.xl - 2,
    gap: spacing.lg,
  },
  cardEyebrow: {
    ...MOBILE_TYPOGRAPHY.label,
    fontWeight: "600",
    textAlign: "center",
  },
  codePanel: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.lg,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.lg,
  },
  pairingCode: {
    fontSize: typeScale.pairingCode.fontSize,
    lineHeight: typeScale.pairingCode.lineHeight,
    letterSpacing: typeScale.pairingCode.letterSpacing,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontWeight: "600",
    textAlign: "center",
  },
  awaitingHint: {
    ...MOBILE_TYPOGRAPHY.bodySmall,
    textAlign: "center",
  },
  waitingRow: {
    minHeight: 42,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
  },
  waitingText: {
    ...MOBILE_TYPOGRAPHY.footnote,
    fontWeight: "500",
  },
  hostRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.md,
  },
  hostField: {
    flex: 1,
  },
  portField: {
    width: 94,
  },
  fieldLabel: {
    ...MOBILE_TYPOGRAPHY.label,
    fontWeight: "500",
    marginBottom: spacing.xs + 1,
  },
  input: {
    minHeight: 45,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.base,
    paddingHorizontal: spacing.md,
    paddingVertical: Platform.OS === "ios" ? spacing.sm + 2 : spacing.sm,
    fontSize: MOBILE_TYPOGRAPHY.body.fontSize,
    lineHeight: MOBILE_TYPOGRAPHY.body.lineHeight,
  },
  errorBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.base,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 1,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.sm,
  },
  errorText: {
    ...MOBILE_TYPOGRAPHY.footnote,
    flex: 1,
  },
  actions: {
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  footerNote: {
    ...MOBILE_TYPOGRAPHY.caption,
    textAlign: "center",
    maxWidth: 330,
    alignSelf: "center",
  },
  scannerContainer: {
    flex: 1,
    backgroundColor: "#000",
  },
  scannerReticle: {
    position: "absolute",
    alignSelf: "center",
    top: "24%",
    width: 238,
    height: 238,
    borderRadius: 24,
    borderWidth: 2,
    borderColor: "rgba(255,255,255,0.88)",
  },
  scannerOverlay: {
    position: "absolute",
    bottom: spacing.xxl * 1.7,
    alignItems: "center",
    gap: spacing.lg,
  },
  scannerHint: {
    color: "#fff",
    ...MOBILE_TYPOGRAPHY.bodySmall,
    textAlign: "center",
    textShadowColor: "rgba(0,0,0,0.65)",
    textShadowRadius: 5,
  },
  scannerButton: {
    minHeight: 44,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(255,255,255,0.6)",
    paddingHorizontal: spacing.xl,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,0.32)",
  },
  scannerButtonText: {
    color: "#fff",
    ...MOBILE_TYPOGRAPHY.bodySmall,
    fontWeight: "600",
  },
})
