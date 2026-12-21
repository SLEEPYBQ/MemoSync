import React, { type ReactNode } from "react"
import { Pressable, StyleSheet, Text, View } from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { Ionicons } from "@expo/vector-icons"
import { spacing, useTheme } from "../theme"
import { MOBILE_TYPOGRAPHY } from "../lib/typography"
import { paneInsets, useLayoutEdges } from "../lib/layoutEdges"

/**
 * In-screen header. iPhone Duo moves the system back button into a vertical
 * bar beside the status column, and React Native's stack header can leave that
 * button floating over the transcript. Drawing the header ourselves keeps Back,
 * the title, and trailing actions inside the safe area on every pose.
 */
export function ScreenHeader({
  title,
  onBack,
  right,
}: {
  title: string
  onBack?: () => void
  right?: ReactNode
}) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const edges = paneInsets(insets, useLayoutEdges())

  return (
    <View
      style={[
        styles.bar,
        {
          paddingTop: insets.top,
          paddingLeft: edges.left + spacing.sm,
          paddingRight: edges.right + spacing.sm,
          backgroundColor: colors.sidebar,
          borderBottomColor: colors.border,
        },
      ]}
    >
      <View style={styles.row}>
        {onBack ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back"
            hitSlop={8}
            onPress={onBack}
            style={({ pressed }) => [styles.iconButton, pressed && styles.pressed]}
          >
            <Ionicons name="chevron-back" size={24} color={colors.foreground} />
          </Pressable>
        ) : (
          <View style={styles.iconSpacer} />
        )}
        <Text style={[styles.title, { color: colors.foreground }]} numberOfLines={1}>
          {title}
        </Text>
        <View style={styles.right}>{right ?? <View style={styles.iconSpacer} />}</View>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  bar: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  row: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
  },
  title: {
    ...MOBILE_TYPOGRAPHY.headline,
    flex: 1,
    textAlign: "center",
  },
  right: {
    minWidth: 44,
    alignItems: "flex-end",
    justifyContent: "center",
  },
  iconButton: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  iconSpacer: {
    width: 44,
    height: 44,
  },
  pressed: {
    opacity: 0.55,
  },
})
