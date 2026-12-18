import React, { createContext, useContext } from "react"
import {
  ActivityIndicator,
  Platform,
  Pressable,
  Text,
  TextInput,
  View,
  type TextInputProps,
} from "react-native"
import { Ionicons } from "@expo/vector-icons"
import { colorWithAlpha, useTheme } from "../../theme"
import { MOBILE_TYPOGRAPHY as type } from "../../lib/typography"
import type { Scope } from "../../lib/memoryRequests"

// Foreground, surface and rule from the desktop --scope-* tokens, not the OS link color.
const swatches = {
  personal: ["#b0512f", "#fbf0eb", "#eecebf", "#ebaa82", "#3c2c20", "#5e4730"],
  project: ["#3b6d9e", "#eef4fa", "#cfe0ef", "#9ec4e9", "#1f3349", "#38597e"],
  session: ["#586b3f", "#f1f4eb", "#d8e0c9", "#b0c792", "#29331f", "#485a33"],
  candidate: ["#8f6310", "#fbf4e6", "#f0dcb0", "#e6b860", "#3a2e1a", "#5e4a2a"],
} as const
export const scopes: Scope[] = ["personal", "project", "session"]
export const scopeNames = { personal: "Personal", project: "Project", session: "Session" }
export const mono = Platform.OS === "ios" ? "Menlo" : "monospace"
export type Icon = React.ComponentProps<typeof Ionicons>["name"]
export const CitationContext = createContext<{
  scopes: Map<string, string>
  inspect: (id: string) => void
} | null>(null)
export function useInk(scope?: string) {
  const { colors: c, dark } = useTheme()
  const s =
    scope === "personal" || scope === "project" || scope === "session" || scope === "candidate"
      ? swatches[scope]
      : null
  const i = dark ? 3 : 0
  return { ink: s?.[i] ?? c.mutedForeground, fill: s?.[i + 1] ?? c.muted, line: s?.[i + 2] ?? c.border }
}
export function Chip({
  id,
  scope,
  inline,
  press,
  inert,
  violation,
}: {
  id: string
  scope?: string
  inline?: boolean
  press?: () => void
  inert?: boolean
  violation?: boolean
}) {
  const library = useContext(CitationContext)
  const { colors: c } = useTheme()
  const { ink, line, fill } = useInk(scope ?? library?.scopes.get(id))
  const open = inert ? undefined : (press ?? (library ? () => library.inspect(id) : undefined))
  const text = {
    fontFamily: mono,
    fontSize: 12,
    fontWeight: "500" as const,
    color: violation ? c.destructive : ink,
    letterSpacing: -0.25,
  }
  if (inline)
    return (
      <Text
        accessibilityRole={open ? "button" : undefined}
        accessibilityLabel={`Inspect ${id}`}
        onPress={open}
        style={[text, { backgroundColor: fill, textDecorationLine: "none" }]}
      >{`\u2009[${id}]\u2009`}</Text>
    )
  const badge = (
    <View
      style={{
        alignSelf: "flex-start",
        paddingHorizontal: 5,
        paddingVertical: 2,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: violation ? c.destructive : line,
        backgroundColor: fill,
      }}
    >
      <Text style={text}>{id}</Text>
    </View>
  )
  return open ? (
    <Pressable accessibilityRole="button" accessibilityLabel={`Inspect ${id}`} onPress={open} hitSlop={9}>
      {badge}
    </Pressable>
  ) : (
    badge
  )
}
export function Copy({
  children,
  quiet = false,
  small = false,
  strong = false,
  ink,
  selectable = false,
}: {
  children: React.ReactNode
  quiet?: boolean
  small?: boolean
  strong?: boolean
  ink?: string
  selectable?: boolean
}) {
  const { colors: c } = useTheme()
  return (
    <Text
      selectable={selectable}
      style={[
        small ? type.label : type.footnote,
        {
          flexShrink: 1,
          fontWeight: strong ? "600" : "400",
          color: ink ?? (quiet ? c.mutedForeground : c.foreground),
        },
      ]}
    >
      {children}
    </Text>
  )
}
export function Rail({ children, end = false }: { children: React.ReactNode; end?: boolean }) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        justifyContent: end ? "flex-end" : "flex-start",
        columnGap: 8,
        rowGap: 5,
      }}
    >
      {children}
    </View>
  )
}
export function Rule() {
  const { colors } = useTheme()
  return <View style={{ height: 1, backgroundColor: colors.border }} />
}
export function Panel({
  title,
  icon,
  meta,
  children,
  tint,
}: {
  title: string
  icon: Icon
  meta?: string
  children: React.ReactNode
  tint?: string
}) {
  const { colors: c } = useTheme()
  return (
    <View
      style={{
        backgroundColor: c.card,
        padding: 14,
        borderRadius: 14,
        gap: 12,
        borderWidth: 1,
        borderColor: c.border,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Ionicons name={icon} size={17} color={tint ?? c.sectionTitle} />
        <Text
          accessibilityRole="header"
          style={[type.bodySmall, { color: c.foreground, fontWeight: "600", flex: 1 }]}
        >
          {title}
        </Text>
        {meta ? <Text style={[type.caption, { color: c.mutedForeground }]}>{meta}</Text> : null}
      </View>
      {children}
    </View>
  )
}
export function Inset({ children, scope }: { children: React.ReactNode; scope?: string }) {
  const { colors: c, dark } = useTheme()
  const palette = useInk(scope)
  return (
    <View
      style={{
        borderWidth: 1,
        borderRadius: 9,
        gap: 8,
        padding: 11,
        borderColor: scope ? palette.line : c.border,
        backgroundColor: scope ? palette.fill : dark ? c.sidebar : c.background,
      }}
    >
      {children}
    </View>
  )
}
export function Action({
  label,
  icon,
  press,
  disabled = false,
  loading = false,
  tone = "quiet",
  hint,
}: {
  label: string
  icon?: Icon
  press: () => void
  disabled?: boolean
  loading?: boolean
  tone?: "quiet" | "solid" | "outline" | "warn"
  hint?: string
}) {
  const { colors: c } = useTheme()
  const ink =
    tone === "solid"
      ? c.primaryForeground
      : tone === "warn"
        ? c.destructive
        : tone === "outline"
          ? c.foreground
          : c.mutedForeground
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={hint ?? label}
      accessibilityState={{ busy: loading, disabled: disabled || loading }}
      disabled={disabled || loading}
      onPress={press}
      style={({ pressed }) => ({
        minHeight: 44,
        maxWidth: "100%",
        paddingVertical: 5,
        opacity: pressed ? 0.65 : disabled && !loading ? 0.48 : 1,
        justifyContent: "center",
      })}
    >
      <View
        style={{
          flexDirection: "row",
          justifyContent: "center",
          alignItems: "center",
          gap: 5,
          minHeight: 34,
          paddingHorizontal: tone === "solid" ? 13 : tone === "outline" ? 10 : 3,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: tone === "outline" ? c.border : "transparent",
          backgroundColor: tone === "solid" ? c.primary : tone === "outline" ? c.card : "transparent",
        }}
      >
        {loading ? (
          <ActivityIndicator size="small" color={ink} />
        ) : icon ? (
          <Ionicons name={icon} size={15} color={ink} />
        ) : null}
        <Text style={[type.label, { color: ink, fontWeight: "500", flexShrink: 1 }]}>{label}</Text>
      </View>
    </Pressable>
  )
}
export function Field({ inputRef, ...props }: TextInputProps & { inputRef?: React.Ref<TextInput> }) {
  const { colors: c } = useTheme()
  return (
    <TextInput
      ref={inputRef}
      placeholderTextColor={c.mutedForeground}
      selectionColor={c.logo}
      multiline
      {...props}
      style={[
        type.footnote,
        {
          borderColor: c.input,
          borderWidth: 1,
          paddingHorizontal: 11,
          paddingVertical: 10,
          borderRadius: 9,
          backgroundColor: c.background,
          color: c.foreground,
          minHeight: 44,
          maxHeight: 168,
        },
        props.style,
      ]}
    />
  )
}
function ScopeChoice({ scope, selected, change }: { scope: Scope; selected: boolean; change: () => void }) {
  const { colors: c } = useTheme()
  const { ink, fill, line } = useInk(scope)
  const icon = {
    personal: "person-outline",
    project: "folder-outline",
    session: "chatbubbles-outline",
  } as const
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
      accessibilityLabel={scopeNames[scope]}
      onPress={change}
      style={{ minHeight: 42, flexGrow: 1, justifyContent: "center" }}
    >
      <View
        style={{
          minHeight: 34,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: 6,
          borderRadius: 7,
          gap: 4,
          backgroundColor: selected ? fill : "transparent",
          borderWidth: 1,
          borderColor: selected ? line : "transparent",
        }}
      >
        <Ionicons name={icon[scope]} size={14} color={selected ? ink : c.mutedForeground} />
        <Copy small strong={selected} ink={selected ? ink : c.mutedForeground}>
          {scopeNames[scope]}
        </Copy>
      </View>
    </Pressable>
  )
}
export function ScopeBar({ value, onChange }: { value: Scope; onChange: (s: Scope) => void }) {
  const { colors: c } = useTheme()
  return (
    <View
      accessibilityRole="radiogroup"
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        backgroundColor: colorWithAlpha(c.border, 0.28),
        paddingHorizontal: 4,
        borderRadius: 10,
      }}
    >
      {scopes.map((s) => (
        <ScopeChoice key={s} scope={s} selected={s === value} change={() => onChange(s)} />
      ))}
    </View>
  )
}
