import React from "react"
import { StyleSheet, Text, View } from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { spacing, useTheme } from "../theme"
import { MOBILE_TYPOGRAPHY } from "../lib/typography"
import { horizontalContentInset } from "../lib/layout"

export function PlaceholderScreen() {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  return (
    <View
      style={[
        styles.wrap,
        { backgroundColor: colors.background, paddingBottom: insets.bottom },
        horizontalContentInset(insets, spacing.xl),
      ]}
    >
      <Text style={[styles.title, { color: colors.foreground }]}>Choose a chat</Text>
      <Text style={[styles.body, { color: colors.mutedForeground }]}>
        Pick a project chat from the list, or start a new one.
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
  },
  title: {
    ...MOBILE_TYPOGRAPHY.headline,
  },
  body: {
    ...MOBILE_TYPOGRAPHY.bodySmall,
    textAlign: "center",
    maxWidth: 280,
  },
})
