import React, { useEffect, useMemo, useRef, useState } from "react"
import { ActivityIndicator, StyleSheet, useColorScheme, useWindowDimensions, View } from "react-native"
import {
  DarkTheme,
  DefaultTheme,
  NavigationContainer,
  useNavigationContainerRef,
  type Theme as NavTheme,
} from "@react-navigation/native"
import { createNativeStackNavigator } from "@react-navigation/native-stack"
import { SafeAreaProvider } from "react-native-safe-area-context"
import { StatusBar } from "expo-status-bar"
import { darkColors, lightColors, themeForScheme, useTheme } from "./theme"
import { ensurePairedSocket, useHostStore } from "./lib/hostStore"
import { teardownSocket } from "./lib/socket"
import { splitSidebarWidth, usesSplitLayout } from "./lib/layout"
import { LayoutEdgesProvider } from "./lib/layoutEdges"
import { PairingScreen } from "./screens/PairingScreen"
import { ProjectsScreen } from "./screens/ProjectsScreen"
import { PlaceholderScreen } from "./screens/PlaceholderScreen"
import { ChatScreen } from "./screens/ChatScreen"
import { SettingsScreen } from "./screens/SettingsScreen"
import type { RootStackParamList } from "./navigation"

const Stack = createNativeStackNavigator<RootStackParamList>()

function navTheme(scheme: "light" | "dark"): NavTheme {
  const base = scheme === "dark" ? DarkTheme : DefaultTheme
  const colors = scheme === "dark" ? darkColors : lightColors
  return {
    ...base,
    colors: {
      ...base.colors,
      background: colors.background,
      card: colors.sidebar, // navigation chrome sits one step back, like the web sidebar
      text: colors.foreground,
      primary: colors.focus,
      border: colors.border,
    },
  }
}

type DetailRoute =
  | { name: "Projects" }
  | { name: "Placeholder" }
  | { name: "Settings" }
  | { name: "Chat"; params: RootStackParamList["Chat"] }

function PairedNavigator() {
  const { colors } = useTheme()
  const scheme = useColorScheme() === "dark" ? "dark" : "light"
  const { width } = useWindowDimensions()
  const split = usesSplitLayout(width)
  const navigationRef = useNavigationContainerRef<RootStackParamList>()
  const routeRef = useRef<DetailRoute>({ name: split ? "Placeholder" : "Projects" })
  const [ready, setReady] = useState(false)

  // Folding changes the window between one column and a split. Restore the
  // chat or settings route so opening the device does not drop the reader
  // back to an empty list.
  useEffect(() => {
    if (!ready || !navigationRef.isReady()) return
    const current = routeRef.current
    if (split) {
      if (current.name === "Chat") {
        navigationRef.reset({
          index: 1,
          routes: [{ name: "Placeholder" }, { name: "Chat", params: current.params }],
        })
      } else if (current.name === "Settings") {
        navigationRef.reset({ index: 1, routes: [{ name: "Placeholder" }, { name: "Settings" }] })
      } else {
        navigationRef.reset({ index: 0, routes: [{ name: "Placeholder" }] })
      }
      return
    }
    if (current.name === "Chat") {
      navigationRef.reset({
        index: 1,
        routes: [{ name: "Projects" }, { name: "Chat", params: current.params }],
      })
    } else if (current.name === "Settings") {
      navigationRef.reset({ index: 1, routes: [{ name: "Projects" }, { name: "Settings" }] })
    } else {
      navigationRef.reset({ index: 0, routes: [{ name: "Projects" }] })
    }
  }, [split, ready, navigationRef])

  const sidebarNavigation = useMemo(
    () => ({
      navigate: ((name: "Chat" | "Settings", params?: RootStackParamList["Chat"]) => {
        if (name === "Chat" && params) navigationRef.navigate("Chat", params)
        else navigationRef.navigate("Settings")
      }) as React.ComponentProps<typeof ProjectsScreen>["navigation"]["navigate"],
      isFocused: () => true,
    }),
    [navigationRef],
  )

  return (
    <NavigationContainer
      ref={navigationRef}
      theme={navTheme(scheme)}
      onReady={() => setReady(true)}
      onStateChange={(state) => {
        const route = state?.routes[state.index]
        if (!route) return
        if (route.name === "Chat") {
          routeRef.current = { name: "Chat", params: route.params as RootStackParamList["Chat"] }
        } else if (route.name === "Settings" || route.name === "Projects" || route.name === "Placeholder") {
          routeRef.current = { name: route.name }
        }
      }}
    >
      <View style={styles.row}>
        {split ? (
          <LayoutEdgesProvider value={{ left: true, right: false }}>
            <View
              style={[
                styles.sidebar,
                { width: splitSidebarWidth(width), borderRightColor: colors.border, backgroundColor: colors.background },
              ]}
            >
              <ProjectsScreen navigation={sidebarNavigation} />
            </View>
          </LayoutEdgesProvider>
        ) : null}
        <LayoutEdgesProvider value={{ left: !split, right: true }}>
          <View style={styles.detail}>
            <Stack.Navigator
              initialRouteName={split ? "Placeholder" : "Projects"}
              screenOptions={{
                headerShown: false,
                contentStyle: { backgroundColor: colors.background },
              }}
            >
              {split ? (
                <Stack.Screen name="Placeholder" component={PlaceholderScreen} />
              ) : (
                <Stack.Screen name="Projects" component={ProjectsScreen} />
              )}
              <Stack.Screen name="Chat" component={ChatScreen} />
              <Stack.Screen name="Settings" component={SettingsScreen} />
            </Stack.Navigator>
          </View>
        </LayoutEdgesProvider>
      </View>
    </NavigationContainer>
  )
}

export default function App() {
  const scheme = useColorScheme() === "dark" ? "dark" : "light"
  const theme = themeForScheme(scheme)
  const credentials = useHostStore((s) => s.credentials)
  const hydrated = useHostStore((s) => s.hydrated)
  const hydrate = useHostStore((s) => s.hydrate)

  // Load paired-host credentials out of the keychain once at boot.
  useEffect(() => {
    void hydrate()
  }, [hydrate])

  // Own the shared socket lifecycle at the root: it lives exactly as long as
  // the pairing does, and reconnects itself through network hiccups.
  useEffect(() => {
    if (!credentials) return
    ensurePairedSocket(credentials)
    return () => {
      // Only tear down when the pairing is gone or replaced, not on every
      // render — ensureSocket is idempotent for unchanged credentials.
      if (!useHostStore.getState().credentials) teardownSocket()
    }
  }, [credentials])

  const navigationTheme = useMemo(() => navTheme(scheme), [scheme])

  return (
    <SafeAreaProvider>
      <StatusBar style={scheme === "dark" ? "light" : "dark"} />
      {!hydrated ? (
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: theme.colors.background,
          }}
        >
          <ActivityIndicator color={theme.colors.mutedIcon} />
        </View>
      ) : !credentials ? (
        <NavigationContainer theme={navigationTheme}>
          <Stack.Navigator screenOptions={{ headerShown: false }}>
            <Stack.Screen name="Pairing" component={PairingScreen} />
          </Stack.Navigator>
        </NavigationContainer>
      ) : (
        <PairedNavigator />
      )}
    </SafeAreaProvider>
  )
}

const styles = StyleSheet.create({
  row: {
    flex: 1,
    flexDirection: "row",
  },
  sidebar: {
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  detail: {
    flex: 1,
    minWidth: 0,
  },
})
