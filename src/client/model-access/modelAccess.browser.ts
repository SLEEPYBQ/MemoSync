import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import react from "@vitejs/plugin-react"
import net from "node:net"
import { join } from "node:path"
import { mkdir } from "node:fs/promises"
import { chromium, type Browser, type Page } from "playwright"
import { createServer, type ViteDevServer } from "vite"
import type { ExecutableState } from "../../shared/model-access"
import { PROVIDERS } from "../../shared/types"
import { CONNECTION_PRESETS } from "../../server/model-access/presets"
import type {} from "../test-fixtures/model-access-ui/fixture"

async function freePort() {
  const probe = net.createServer()
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", resolve)
  })
  const { port } = probe.address() as net.AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

let vite: ViteDevServer
let browser: Browser
let page: Page
let url: string
const errors: string[] = []
const screenshots = join(import.meta.dir, "../../../.codex-runs/model-access-ui-v2")
beforeAll(async () => {
  vite = await createServer({
    configFile: false,
    root: join(import.meta.dir, "../test-fixtures/model-access-ui"),
    publicDir: join(import.meta.dir, "../../../public"),
    plugins: [react()],
    css: { postcss: join(import.meta.dir, "../../..") },
    server: { host: "127.0.0.1", port: await freePort(), hmr: false },
    logLevel: "error",
  })
  await vite.listen()
  const address = vite.httpServer!.address()
  if (!address || typeof address === "string") throw new Error("No fixture port")
  url = `http://127.0.0.1:${address.port}`
  browser = await chromium.launch({ headless: true })
  await mkdir(screenshots, { recursive: true })
  await mkdir(join(import.meta.dir, "../../../artifacts"), { recursive: true })
})
afterEach(async () => {
  await page?.close()
  expect(errors).toEqual([])
  errors.length = 0
})
afterAll(async () => {
  await browser?.close()
  await vite?.close()
})
async function open() {
  page = await browser.newPage({ viewport: { width: 1280, height: 1000 } })
  page.setDefaultTimeout(3000)
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text())
  })
  await page.route("**/api/**", (route) => route.fulfill({ contentType: "application/json", body: '{"models":[]}' }))
  await page.route("**/*", (route) => {
    const host = new URL(route.request().url()).hostname
    return host === "127.0.0.1" ? route.continue() : route.abort()
  })
  await page.goto(url)
  await page.locator('[data-engine="pi"]').getByText("Ready", { exact: true }).waitFor()
  await expandEngines()
  expect(await page.title()).toBe("Model access UI fixture")
  expect(page.url()).toBe(url + "/")
  expect(await page.locator("vite-error-overlay").count()).toBe(0)
  return page
}
async function shots(name: string, prepare?: () => Promise<void>, height = 1000) {
  if (process.env.MA_UI_SKIP_SCREENSHOTS) return
  for (const theme of ["light", "dark"])
    for (const width of [1280, 420]) {
      await page.setViewportSize({ width, height })
      await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark")
      if (prepare) {
        await page.waitForTimeout(80)
        await prepare()
      }
      if (!(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)))
        console.error(
          await page.evaluate(() => ({
            width: innerWidth,
            scroll: document.documentElement.scrollWidth,
            elements: [...document.querySelectorAll("body *")]
              .filter((e) => e.getBoundingClientRect().right > innerWidth + 1)
              .slice(0, 12)
              .map((e) => ({
                tag: e.tagName,
                className: e.className,
                text: e.textContent?.slice(0, 60),
                width: e.getBoundingClientRect().width,
                right: e.getBoundingClientRect().right,
              })),
          })),
        )
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await page.screenshot({
        path: join(screenshots, `${name}-${theme}-${width}.png`),
        fullPage: !prepare,
        animations: "disabled",
      })
    }
}
async function editor(name = "Anthropic Direct") {
  const row = page.locator("[data-connection]").filter({ has: page.getByText(name, { exact: true }) })
  await row.getByRole("button", { name: "Edit", exact: true }).click()
  return page.getByRole("form", { name: "API connection", exact: true })
}
/** Engines list as collapsed overview rows; open each one the way a user would. */
async function expandEngines() {
  for (const engine of ["claude", "codex", "pi"]) {
    const toggle = page.locator(`[data-engine="${engine}"] button[aria-controls="engine-details-${engine}"]`)
    if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click()
  }
}
async function lastCommand() {
  return page.evaluate(() => window.modelAccessFixture.commands().at(-1))
}

test("each engine renders ready/missing/incompatible/broken across account and connection modes", async () => {
  await open()
  for (const mode of ["account", "connection"] as const)
    for (const state of ["ready", "missing", "incompatible", "broken"] as ExecutableState[]) {
      await page.evaluate(({ state, mode }) => window.modelAccessFixture.engineState(state, mode), { state, mode })
      await page
        .locator(`[data-engine="claude"][data-executable-state="${state}"][data-access-mode="${mode}"]`)
        .waitFor()
      const expected = {
        ready: "Ready",
        missing: "Executable not found.",
        incompatible: "Executable is incompatible.",
        broken: "Executable could not run.",
      }[state as "ready" | "missing" | "incompatible" | "broken"]
      for (const engine of ["claude", "codex", "pi"]) {
        const card = page.locator(`[data-engine="${engine}"]`)
        // Pi is pinned to one release line, so its mismatch doesn't claim to be "too old".
        expect(await card.textContent()).toContain(
          engine === "pi" && state === "incompatible" ? "MemoSync works with Pi 1.x" : expected,
        )
        expect(await card.getByRole("radio", { name: "Your sign-in", exact: true }).count()).toBe(
          engine === "pi" ? 0 : 1,
        )
        expect(await card.getByLabel("API connection", { exact: true }).count()).toBe(
          mode === "connection" || engine === "pi" ? 1 : 0,
        )
        if (mode === "connection" || engine === "pi") {
          await card.getByLabel("API connection", { exact: true }).click()
          expect(await page.locator('[role="option"][data-disabled]').count()).toBeGreaterThan(1)
          await page.keyboard.press("Escape")
        }
      }
      await shots(`engines-${state}-${mode}`)
    }
}, 30000)

test("engine paths, access, model and refresh send contract commands, with retry on rejection", async () => {
  await open()
  const card = page.locator('[data-engine="claude"]')
  await card.getByRole("button", { name: "Claude Code actions" }).click()
  await page.getByRole("button", { name: "Change path…", exact: true }).click()
  const pathDialog = page.getByRole("dialog", { name: "Change path…" })
  await pathDialog.getByLabel("Executable path override").fill("/fixture/custom/claude")
  await shots("path-dialog")
  await pathDialog.getByRole("button", { name: "Save", exact: true }).click()
  expect(await lastCommand()).toMatchObject({
    type: "modelAccess.setExecutablePath",
    engine: "claude",
    executablePath: "/fixture/custom/claude",
  })
  await card.getByRole("radio", { name: "API connection", exact: true }).click()
  await card.getByRole("button", { name: "Shared model", exact: true }).click()
  await page.getByRole("dialog").getByRole("button", { name: "custom-model", exact: true }).click()
  expect(await lastCommand()).toMatchObject({
    setup: { access: { mode: "connection", connectionId: "connection-0", defaultModel: "custom-model" } },
  })
  await card.getByRole("button", { name: "Claude Code actions" }).click()
  await page.getByRole("button", { name: "Detect again", exact: true }).click()
  expect(await lastCommand()).toEqual({ type: "modelAccess.refreshExecutables" })
  await page.evaluate(() => window.modelAccessFixture.rejectNext())
  await card.getByRole("button", { name: "Claude Code actions" }).click()
  await page.getByRole("button", { name: "Detect again", exact: true }).click()
  await card.getByRole("alert").waitFor()
  await shots("engine-command-error")
  await card.getByRole("button", { name: "Claude Code actions" }).click()
  await page.getByRole("button", { name: "Detect again", exact: true }).click()
  expect(await card.getByRole("alert").count()).toBe(0)
})

test("account defaults follow a refreshed CLI catalog and save the exact native model id", async () => {
  await open()
  await page.evaluate((providers) => window.modelAccessFixture.providers(providers), PROVIDERS.map(provider =>
    provider.id === "claude" ? { ...provider, defaultModel: "sonnet", models: [
      { id: "sonnet", label: "Sonnet 5.5", resolvedModel: "claude-sonnet-5-5", supportsEffort: true },
      { id: "claude-fable-5-1[1m]", label: "Fable 5.1 [1m]", resolvedModel: "claude-fable-5-1", supportsEffort: true, reasoningEfforts: ["low", "max"], defaultReasoningEffort: "max" },
      { id: "haiku", label: "Haiku 5.5", resolvedModel: "claude-haiku-5-5", supportsEffort: false, reasoningEfforts: [] },
    ] } : provider.id === "codex" ? { ...provider, defaultModel: "gpt-live", models: [
      { id: "gpt-live", label: "Live Codex", supportsEffort: true },
    ] } : provider,
  ))
  const claude = page.locator('[data-engine="claude"]')
  await claude.getByRole("button", { name: "Sonnet 5.5", exact: true }).click()
  const picker = page.getByRole("dialog")
  expect(await picker.getByRole("button").allTextContents()).toEqual(["Sonnet 5.5claude-sonnet-5-5", "Fable 5.1 [1m]claude-fable-5-1", "Haiku 5.5claude-haiku-5-5"])
  expect(await picker.locator("[data-model-icon] svg").count()).toBe(3)
  await picker.getByRole("button", { name: /^Fable 5\.1/ }).click()
  expect(await lastCommand()).toMatchObject({
    type: "settings.writeAppSettingsPatch",
    patch: { providerDefaults: { claude: { model: "claude-fable-5-1[1m]" } } },
  })
  await claude.getByRole("button", { name: "Fable 5.1 [1m]", exact: true }).waitFor()
  await claude.getByRole("button", { name: "Max", exact: true }).click()
  expect(await page.getByRole("dialog").getByRole("button").allTextContents()).toEqual(["Low", "Max"])
  await page.getByRole("dialog").getByRole("button", { name: "Low", exact: true }).click()
  await page.locator('[data-engine="codex"]').getByRole("button", { name: "Live Codex", exact: true }).waitFor()

  await page.getByRole("link", { name: "New chat", exact: true }).click()
  await page.getByRole("button", { name: "Fable 5.1 [1m]", exact: true }).waitFor()
  await page.getByPlaceholder("Build something...").fill("native model fixture")
  await page.getByPlaceholder("Build something...").press("Enter")
  expect(await page.evaluate(() => window.modelAccessFixture.submissions().at(-1))).toMatchObject({ options: { model: "claude-fable-5-1[1m]", modelOptions: { claude: { reasoningEffort: "low" } } } })

  await page.getByRole("button", { name: "Fable 5.1 [1m]", exact: true }).click()
  await page.getByRole("dialog").getByRole("button", { name: /^Haiku 5\.5/ }).click()
  expect(await page.locator("button:has(svg.lucide-brain)").count()).toBe(0)
  expect(await page.evaluate(() => window.modelAccessFixture.composer())).toMatchObject({ model: "haiku" })
  await page.evaluate(() => window.modelAccessFixture.usage({
    usedTokens: 150000, maxTokens: 200000, remainingTokens: 50000,
    usedPercentage: 75, remainingPercentage: 25,
    compactsAutomatically: false, updatedAt: new Date().toISOString(),
  }))
  await page.getByRole("button", { name: "Context window 75% used", exact: true }).waitFor()
  expect(await page.getByRole("button", { name: "Context window 15% used", exact: true }).count()).toBe(0)
})

test("all built-in provider presets have a visible SVG mark and remain searchable", async () => {
  await open()
  await page.evaluate((presets) => {
    const snapshot = window.modelAccessFixture.snapshot()
    snapshot.presets = presets
    window.modelAccessFixture.publish(snapshot)
  }, CONNECTION_PRESETS)
  await page.getByRole("button", { name: "Add connection", exact: true }).click()
  const picker = page.getByTestId("preset-picker")
  for (const preset of CONNECTION_PRESETS) {
    const button = picker.getByRole("button", { name: preset.name, exact: true })
    expect(await button.locator("svg path").count()).toBeGreaterThan(0)
  }
  await picker.getByRole("textbox", { name: "Search providers" }).fill("Nous")
  expect(await picker.getByRole("button", { name: "Nous Portal", exact: true }).count()).toBe(1)
  expect(await picker.getByRole("button", { name: "Anthropic", exact: true }).count()).toBe(0)
})

test("an engine below its minimum offers its upgrade, and only then", async () => {
  await open()
  const publishPi = (executable: Record<string, unknown>, upgrade?: unknown) =>
    page.evaluate(({ executable, upgrade }) => {
      const snapshot = window.modelAccessFixture.snapshot()
      const pi = snapshot.engines.pi
      Object.assign(pi, { ready: false, problem: "executable-incompatible", upgrade })
      pi.executable = { state: "incompatible", path: "/fixture/bin/pi", minimumVersion: "1.3.0", ...executable } as typeof pi.executable
      window.modelAccessFixture.publish(snapshot)
    }, { executable, upgrade })
  const card = page.locator('[data-engine="pi"]')
  const upgradeButton = card.getByRole("button", { name: "Upgrade", exact: true })

  // Too old, from a source MemoSync recognises: one click, with the command in view.
  await publishPi({ version: "1.2.0", belowMinimum: true, upgradeCommand: "pi update self" })
  await upgradeButton.waitFor()
  expect(await card.textContent()).toContain("pi update self")
  expect(await card.textContent()).toContain("Requires v1.3.0 or later.")
  expect(await card.textContent()).toContain("Version too old")
  await shots("engine-upgrade-offered")
  await upgradeButton.click()
  expect(await lastCommand()).toEqual({ type: "modelAccess.upgradeExecutable", engine: "pi" })

  // While it runs nothing else can start.
  await publishPi({ version: "1.2.0", belowMinimum: true, upgradeCommand: "pi update self" }, { state: "running" })
  await card.getByRole("button", { name: "Upgrading…", exact: true }).waitFor()
  expect(await card.getByRole("button", { name: "Upgrading…", exact: true }).isDisabled()).toBe(true)
  expect(await card.getByRole("button", { name: "Pi actions" }).isDisabled()).toBe(true)

  // A failure says why and leaves the command to run by hand.
  await publishPi({ version: "1.2.0", belowMinimum: true, upgradeCommand: "pi update self" }, { state: "failed", detail: "pi update self\nEACCES" })
  await card.getByRole("alert").waitFor()
  expect(await card.getByRole("alert").textContent()).toContain("EACCES")
  await shots("engine-upgrade-failed")

  // Too old, but the source is unknown: a command to copy and nothing to run.
  await publishPi({ version: "1.2.0", belowMinimum: true })
  await card.getByText("npm install -g --ignore-scripts @earendil-works/pi-coding-agent").waitFor()
  expect(await upgradeButton.count()).toBe(0)

  // Newer than supported: upgrading couldn't help, so it isn't offered or implied.
  await publishPi({ version: "2.0.0", belowMinimum: false })
  await card.getByText("Unsupported version", { exact: true }).waitFor()
  expect(await upgradeButton.count()).toBe(0)
  expect(await card.textContent()).not.toContain("npm install")
})

test("environment connections are read-only and test the existing connection id", async () => {
  await open()
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    snapshot.connections[0].readOnly = true
    snapshot.connections[0].keySource = "env"
    snapshot.connections[0].envKeyName = "FIXTURE_API_KEY"
    window.modelAccessFixture.publish(snapshot)
  })
  const row = page.locator('[data-connection="connection-0"]')
  expect(await row.textContent()).toContain("FIXTURE_API_KEY")
  expect(await row.getByRole("button", { name: "Delete", exact: true }).count()).toBe(0)
  expect(await row.getByRole("button", { name: "Edit", exact: true }).count()).toBe(0)
  await row.getByRole("button", { name: "View read-only connection", exact: true }).click()
  const form = page.getByRole("form")
  expect(await form.getByLabel("Name", { exact: true }).isDisabled()).toBe(true)
  expect(await form.getByRole("button", { name: "Save", exact: true }).count()).toBe(0)
  await form.getByRole("button", { name: "Test", exact: true }).click()
  expect(await lastCommand()).toMatchObject({
    type: "modelAccess.testConnection",
    connection: { connectionId: "connection-0" },
  })
  await shots("environment-readonly")
})

test("saved keys are write-only; replace, keep and remove have distinct payloads", async () => {
  await open()
  let form = await editor()
  expect(await form.getByLabel("API key", { exact: true }).count()).toBe(0)
  await shots("key-saved")
  await form.getByRole("button", { name: "Save", exact: true }).click()
  expect(await lastCommand()).toMatchObject({ type: "modelAccess.saveConnection" })
  expect(((await lastCommand()) as any).connection.apiKey).toBeUndefined()
  form = await editor()
  await form.getByRole("button", { name: "Replace", exact: true }).click()
  await form.getByLabel("API key", { exact: true }).fill("fixture-secret")
  expect(await form.getByLabel("API key", { exact: true }).getAttribute("type")).toBe("password")
  await form.getByRole("button", { name: "Show key", exact: true }).click()
  expect(await form.getByLabel("API key", { exact: true }).getAttribute("type")).toBe("text")
  await form.getByRole("button", { name: "Hide key", exact: true }).click()
  expect(await form.getByLabel("API key", { exact: true }).getAttribute("type")).toBe("password")
  await shots("key-replace")
  await form.getByRole("button", { name: "Save", exact: true }).click()
  expect(((await lastCommand()) as any).connection.apiKey).toBe("fixture-secret")
  form = await editor()
  expect(await form.locator('input[value="fixture-secret"]').count()).toBe(0)
  await form.getByRole("button", { name: "Remove key", exact: true }).click()
  await shots("key-remove")
  await form.getByRole("button", { name: "Save", exact: true }).click()
  expect(((await lastCommand()) as any).connection.apiKey).toBeNull()
  form = await editor()
  await form.getByLabel("API key", { exact: true }).waitFor()
  await shots("key-not-saved")
})

test("preset groups/search, custom endpoints and form validation prevent invalid commands", async () => {
  await open()
  await page.getByRole("button", { name: "Add connection" }).click()
  for (const heading of ["Vendors", "Relays", "Local"])
    expect(await page.getByRole("heading", { name: heading, exact: true }).count()).toBe(1)
  await shots("presets")
  await page.getByLabel("Search providers").fill("anthropic")
  expect(await page.getByRole("button", { name: "Relay", exact: true }).count()).toBe(0)
  await shots("presets-search")
  await page.getByRole("button", { name: "Anthropic", exact: true }).click()
  let form = page.getByRole("form")
  expect(await form.getByLabel("Name", { exact: true }).inputValue()).toBe("Anthropic")
  await form.getByText("Advanced", { exact: true }).click()
  expect(await form.getByLabel("Authentication header").textContent()).toContain("x-api-key")
  expect(await form.getByRole("link", { name: "Get an API key" }).getAttribute("href")).toBe("https://example.com/keys")
  await shots("preset-form")
  await form.getByRole("button", { name: "Cancel", exact: true }).click()
  await page.getByRole("button", { name: "Add connection" }).click()
  await page.getByRole("button", { name: "Custom endpoint" }).click()
  form = page.getByRole("form")
  const count = await page.evaluate(() => window.modelAccessFixture.commands().length)
  await form.getByRole("button", { name: "Save", exact: true }).click()
  expect(await form.getByTestId("field-error").textContent()).toContain("name")
  await form.getByLabel("Name", { exact: true }).fill("Custom")
  await form.getByLabel("Base URL", { exact: true }).fill("invalid-url")
  await form.getByRole("button", { name: "Test", exact: true }).click()
  expect(await form.getByTestId("field-error").textContent()).toContain("HTTP")
  await shots("validation-url")
  await form.getByRole("button", { name: "Remove endpoint 1" }).click()
  await form.getByRole("button", { name: "Save", exact: true }).click()
  expect(await form.getByTestId("field-error").textContent()).toContain("at least one endpoint")
  await shots("validation-endpoints")
  await form.getByRole("button", { name: "Add endpoint", exact: true }).click()
  await form.getByLabel("Base URL", { exact: true }).fill("http://127.0.0.1:9999/v1/")
  await form.getByRole("button", { name: "Remove model 1" }).click()
  await form.getByRole("button", { name: "Save", exact: true }).click()
  expect(await form.getByTestId("field-error").textContent()).toContain("at least one model")
  await shots("validation-models")
  expect(await page.evaluate(() => window.modelAccessFixture.commands().length)).toBe(count)
  await form.getByRole("button", { name: "Add model", exact: true }).click()
  await form.getByLabel("Model ID", { exact: true }).fill("custom/id")
  await form.getByLabel("Context window (tokens)", { exact: true }).fill("123456")
  await form.getByRole("button", { name: "Save", exact: true }).click()
  expect(await lastCommand()).toMatchObject({
    connection: {
      name: "Custom",
      endpoints: [{ baseUrl: "http://127.0.0.1:9999/v1" }],
      models: [{ id: "custom/id", contextWindow: 123456 }],
    },
  })
}, 30000)

test("test states cover pending, success and stable error codes, and discard stale results", async () => {
  await open()
  const form = await editor()
  await page.evaluate(() => window.modelAccessFixture.holdTest(true))
  await form.getByRole("button", { name: "Test", exact: true }).click()
  await form.getByRole("button", { name: "Testing…", exact: true }).waitFor()
  await shots("test-pending")
  await page.evaluate(() => {
    window.modelAccessFixture.resolveTest()
    window.modelAccessFixture.holdTest(false)
  })
  await form.getByTestId("connection-test-result").waitFor()
  expect(await form.getByTestId("connection-test-result").textContent()).toContain("42")
  await shots("test-success")
  await page.setViewportSize({ width: 420, height: 700 })
  expect(
    await form.getByTestId("connection-test-result").evaluate((element) => {
      const result = element.getBoundingClientRect()
      const footer = element.closest("form")!.querySelector('button[type="submit"]')!.getBoundingClientRect()
      return result.top >= 0 && result.bottom <= footer.top
    }),
  ).toBe(true)
  await shots("test-success-short-height", undefined, 700)

  for (const errorCode of ["unauthorized", "not-found", "network", "model-unavailable", "unknown"]) {
    await page.evaluate(
      (errorCode) =>
        window.modelAccessFixture.testResult({
          ok: false,
          protocol: "anthropic-messages",
          errorCode,
          message: "Fixture provider detail",
        }),
      errorCode,
    )
    await form.getByRole("button", { name: "Test", exact: true }).click()
    await form.getByText("Provider details", { exact: true }).click()
    await form.getByText("Fixture provider detail", { exact: true }).waitFor()
    expect(await form.getByTestId("connection-test-result").textContent()).not.toContain("Connected")
    expect(await form.getByTestId("connection-test-result").textContent()).toContain("Anthropic:")
    await shots(`test-${errorCode}`)
  }
  await page.evaluate(() => window.modelAccessFixture.holdTest(true))
  await form.getByRole("button", { name: "Test", exact: true }).click()
  await form.getByLabel("Name", { exact: true }).fill("Edited during test")
  await page.evaluate(() => window.modelAccessFixture.resolveTest())
  await form.getByRole("button", { name: "Test", exact: true }).waitFor()
  expect(await form.getByTestId("connection-test-result").count()).toBe(0)
}, 30000)

test("delete requires a dialog confirmation, cancel keeps the connection, failed save keeps the form", async () => {
  await open()
  const row = page.locator('[data-connection="connection-0"]')
  await row.getByRole("button", { name: "Delete", exact: true }).click()
  expect(
    await page.evaluate(
      () => window.modelAccessFixture.commands().filter((c) => c.type === "modelAccess.deleteConnection").length,
    ),
  ).toBe(0)
  await shots("delete-confirmation")
  await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click()
  await row.getByRole("button", { name: "Delete", exact: true }).click()
  await page.getByRole("dialog").getByRole("button", { name: "Delete connection", exact: true }).click()
  expect(await lastCommand()).toEqual({ type: "modelAccess.deleteConnection", connectionId: "connection-0" })
  const form = await editor("Responses Relay")
  await page.evaluate(() => window.modelAccessFixture.rejectNext())
  await form.getByRole("button", { name: "Save", exact: true }).click()
  await form.getByRole("alert").waitFor()
  await shots("save-error")
  expect(await form.getByLabel("Name", { exact: true }).inputValue()).toBe("Responses Relay")
})

test("first run callout links to Providers and disappears as soon as an engine is ready", async () => {
  await open()
  await page.evaluate(() => window.modelAccessFixture.engineState("missing", "account"))
  await page.getByRole("link", { name: "New chat", exact: true }).click()
  await page.getByTestId("model-access-first-run").waitFor()
  await shots("first-run")
  await page.getByRole("link", { name: "Set up a model" }).click()
  await page.getByRole("button", { name: "Add connection" }).waitFor()
  await page.getByRole("link", { name: "New chat", exact: true }).click()
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    snapshot.engines.pi.ready = true
    window.modelAccessFixture.publish(snapshot)
  })
  expect(await page.getByTestId("model-access-first-run").count()).toBe(0)
  await shots("first-run-ready")
})

test("picker groups connection names and sends selected connectionId with a custom Claude model", async () => {
  await open()
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    snapshot.connections.push({ ...snapshot.connections[0], id: "second", name: "Second Anthropic" })
    window.modelAccessFixture.publish(snapshot)
    window.modelAccessFixture.clearComposer()
  })
  await page.getByRole("link", { name: "New chat", exact: true }).click()
  await page
    .locator("button")
    .filter({ has: page.locator("[data-model-icon]") })
    .first()
    .click()
  const popover = page.getByRole("dialog")
  expect(await popover.getByRole("group", { name: "Anthropic Direct", exact: true }).count()).toBe(1)
  expect(await popover.getByRole("group", { name: "Second Anthropic", exact: true }).count()).toBe(1)
  expect(await popover.getByRole("group", { name: "Responses Relay", exact: true }).count()).toBe(0)
  await shots("picker-groups")
  await popover
    .getByRole("group", { name: "Second Anthropic", exact: true })
    .getByRole("button", { name: "custom-model", exact: true })
    .click()
  expect(await page.evaluate(() => window.modelAccessFixture.composer())).toMatchObject({
    model: "custom-model",
    connectionId: "second",
  })
  await page.getByPlaceholder("Build something...").fill("fixture message")
  await page.getByPlaceholder("Build something...").press("Enter")
  const submissions = await page.evaluate(() => window.modelAccessFixture.submissions())
  expect(submissions).toMatchObject([
    { options: { provider: "claude", model: "custom-model", modelOptions: { connectionId: "second" } } },
  ])
  await shots("picker-selected")
})

test("stable readiness problems render in both access modes and localize to Chinese", async () => {
  await open()
  const expected = {
    "connection-missing": "Choose an API connection.",
    "connection-key-missing": "This connection needs an API key.",
    "connection-protocol-unsupported": "This connection does not support the engine’s native protocol.",
    "account-signed-out": "Sign in with the agent’s CLI, then refresh.",
  } as const
  for (const mode of ["account", "connection"] as const)
    for (const problem of Object.keys(expected) as (keyof typeof expected)[]) {
      await page.evaluate(({ mode, problem }) => window.modelAccessFixture.engineState("ready", mode, problem), {
        mode,
        problem,
      })
      await page.locator('[data-engine="claude"]').getByText(expected[problem], { exact: true }).waitFor()
      await shots(`problem-${problem}-${mode}`)
    }
  await page.evaluate(() => window.modelAccessFixture.language("zh-CN"))
  await page.getByRole("button", { name: "添加连接", exact: true }).waitFor()
  await shots("providers-zh-CN")
}, 30000)

test("OpenCode explains an invalid configuration and offers no effort or plan controls", async () => {
  await open()
  await page.evaluate(() => window.modelAccessFixture.opencodeConfigInvalid("Configuration is invalid at ~/.config/opencode/opencode.jsonc\n↳ Unrecognized key: mcpServers"))
  const card = page.locator('[data-engine="opencode"]')
  await card.locator('button[aria-controls="engine-details-opencode"]').click()
  await card.getByText("OpenCode can’t start with your own configuration. Fix it or use an API connection, then refresh.", { exact: true }).waitFor()
  await card.getByText("Unrecognized key: mcpServers").waitFor()
  await shots("opencode-config-invalid")

  await page.evaluate(() => {
    window.modelAccessFixture.engineState("ready", "connection")
    window.modelAccessFixture.clearComposer()
  })
  await page.getByRole("link", { name: "New chat", exact: true }).click()
  await page.getByRole("button", { name: "Claude Code", exact: true }).click()
  await page.getByRole("dialog").getByRole("button", { name: "OpenCode", exact: true }).click()
  await page.locator('[data-provider-icon="opencode"]').first().waitFor()
  expect(await page.getByRole("button", { name: /^(Low|Medium|High|Max)$/ }).count()).toBe(0)
  const input = page.getByPlaceholder("Build something...")
  await input.fill("message for OpenCode")
  await input.press("Enter")
  expect(await page.evaluate(() => window.modelAccessFixture.submissions().at(-1))).toMatchObject({
    options: { provider: "opencode", model: "shared-model", modelOptions: { connectionId: "connection-0" }, planMode: false },
  })
}, 30000)

test("every engine uses its configured connection default and retains effort and plan defaults", async () => {
  await open()
  await page.evaluate(() => {
    window.modelAccessFixture.engineState("ready", "connection")
    window.modelAccessFixture.clearComposer()
  })
  await page.getByRole("link", { name: "New chat", exact: true }).click()
  for (const [index, engine] of ["Claude Code", "Codex", "Pi"].entries()) {
    if (index) {
      await page.getByRole("button", { name: index === 1 ? "Claude Code" : "Codex", exact: true }).click()
      await page.getByRole("dialog").getByRole("button", { name: engine, exact: true }).click()
    }
    const input = page.getByPlaceholder("Build something...")
    await input.fill(`message for ${engine}`)
    await input.press("Enter")
    const submitted = await page.evaluate(() => window.modelAccessFixture.submissions().at(-1))
    expect(submitted).toMatchObject({
      options: {
        provider: ["claude", "codex", "pi"][index],
        model: "shared-model",
        modelOptions: { connectionId: `connection-${index}` },
      },
    })
  }
  await page.getByRole("link", { name: "Providers", exact: true }).click()
  await expandEngines()
  const pi = page.locator('[data-engine="pi"]')
  await pi.getByRole("button", { name: "Medium", exact: true }).click()
  await page.getByRole("dialog").getByRole("button", { name: "High", exact: true }).click()
  expect(await lastCommand()).toMatchObject({
    type: "settings.writeAppSettingsPatch",
    patch: { providerDefaults: { pi: { modelOptions: { reasoningEffort: "high" } } } },
  })
  await shots("defaults-preserved")
})

test("path reset, engine-specific add, selected-connection models and keyboard focus", async () => {
  await open()
  const card = page.locator('[data-engine="claude"]')
  await card.getByRole("button", { name: "Claude Code actions" }).click()
  await shots("engine-menu")
  await page.getByRole("button", { name: "Change path…", exact: true }).click()
  const pathDialog = page.getByRole("dialog", { name: "Change path…" })
  await pathDialog.getByLabel("Executable path override").fill("/tmp/override")
  await pathDialog.getByRole("button", { name: "Use automatic discovery" }).click()
  expect(await pathDialog.getByLabel("Executable path override").inputValue()).toBe("")
  await pathDialog.getByRole("button", { name: "Save", exact: true }).click()
  expect(await lastCommand()).toMatchObject({ type: "modelAccess.setExecutablePath", executablePath: null })
  await card.getByRole("radio", { name: "API connection", exact: true }).click()
  await card.getByLabel("API connection", { exact: true }).click()
  await shots("connection-select", async () => {
    if (!(await page.getByRole("option", { name: "Add connection…", exact: true }).count()))
      await card.getByLabel("API connection", { exact: true }).click()
  })
  if (!(await page.getByRole("option", { name: "Add connection…", exact: true }).count()))
    await card.getByLabel("API connection", { exact: true }).click()
  await page.getByRole("option", { name: "Add connection…", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Add connection", exact: true })
  expect(await dialog.getByRole("button", { name: "Anthropic", exact: true }).count()).toBe(1)
  expect(await dialog.getByRole("button", { name: "Relay", exact: true }).count()).toBe(0)
  await shots("presets-engine-protocol")
  await dialog.getByRole("button", { name: "Custom endpoint" }).click()
  expect(await dialog.getByLabel("Protocol 1", { exact: true }).textContent()).toContain("Anthropic")
  await shots("custom-engine-protocol")
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    snapshot.connections.push({ ...snapshot.connections[0], id: "second", name: "Other Anthropic" })
    window.modelAccessFixture.publish(snapshot)
  })
  await card.getByRole("button", { name: "Shared model", exact: true }).click()
  expect(await page.getByRole("dialog").getByRole("group", { name: "Other Anthropic" }).count()).toBe(0)
  expect(await page.getByRole("dialog").getByRole("group", { name: "Anthropic Direct" }).count()).toBe(1)
  await page.keyboard.press("Escape")
  const actions = card.getByRole("button", { name: "Claude Code actions" })
  await actions.focus()
  await page.keyboard.press("Tab")
  // The next stop after the actions menu is the first control in the open
  // engine's details (its program path); keyboard focus must stay visible there.
  const focused = await page.evaluate(() => ({
    insideClaude: Boolean(document.activeElement?.closest('[data-engine="claude"]')),
    outline: getComputedStyle(document.activeElement!).outlineStyle,
  }))
  expect(focused.insideClaude).toBe(true)
  expect(focused.outline).toBe("solid")
  await shots("keyboard-focus")
})

test("empty connections, long names, middle-truncated paths and provider error disclosure", async () => {
  await open()
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    snapshot.connections = []
    snapshot.engines.claude.executable.path =
      "/Users/someone/Library/Application Support/very-long-install-directory/claude/bin/claude"
    window.modelAccessFixture.publish(snapshot)
  })
  await page.getByText("No API connections yet.", { exact: false }).waitFor()
  const path = page.locator('[data-engine="claude"]').locator('span[tabindex="0"]')
  await page.setViewportSize({ width: 420, height: 1000 })
  expect(await path.locator("[data-path-start]").evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
    true,
  )
  expect(await path.locator("[data-path-end]").textContent()).toContain("/claude")
  expect(await path.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  await path.hover()
  await page.getByRole("tooltip").waitFor()
  expect(await page.getByRole("tooltip").textContent()).toContain("System PATH")
  await shots("empty-connections-path-tooltip")
  await page.mouse.move(0, 0)
  await page.evaluate(() => {
    window.modelAccessFixture.reset()
    const snapshot = window.modelAccessFixture.snapshot()
    snapshot.connections[0].name = "A long connection name that should wrap in a narrow settings column"
    snapshot.connections[0].endpoints[0].baseUrl = "https://a-very-long-api-hostname.example.com/nested/path"
    window.modelAccessFixture.publish(snapshot)
  })
  await shots("long-connection")
  const form = await editor("A long connection name that should wrap in a narrow settings column")
  await page.evaluate(() =>
    window.modelAccessFixture.testResult({
      ok: false,
      protocol: "anthropic-messages",
      errorCode: "network",
      message: "Raw provider diagnostics",
    }),
  )
  await form.getByRole("button", { name: "Test", exact: true }).click()
  await form.getByText("Provider details", { exact: true }).waitFor()
  expect(await form.getByText("Raw provider diagnostics", { exact: true }).isVisible()).toBe(false)
  await shots("test-detail-collapsed")
  await form.getByText("Provider details", { exact: true }).click()
  expect(await form.getByText("Raw provider diagnostics", { exact: true }).isVisible()).toBe(true)
})

test("Chat fallback is selectable for Claude and Codex and translation status is localized", async () => {
  await open()
  for (const engine of ["claude", "codex"] as const) {
    const card = page.locator(`[data-engine="${engine}"]`)
    await card.getByRole("radio", { name: "API connection", exact: true }).click()
    await card.getByLabel("API connection", { exact: true }).click()
    const chat = page.getByRole("option", { name: "Local Chat", exact: true })
    expect(await chat.getAttribute("data-disabled")).toBeNull()
    await chat.click()
    expect(await lastCommand()).toMatchObject({ type: "modelAccess.setEngine", engine, setup: { access: { mode: "connection", connectionId: "connection-2" } } })
    await page.evaluate(engine => {
      const snapshot = window.modelAccessFixture.snapshot()
      snapshot.engines[engine].translated = true
      window.modelAccessFixture.publish(snapshot)
    }, engine)
    await card.getByText("via translation", { exact: true }).waitFor()
  }
  const output = join(import.meta.dir, "../../../output/playwright/protocol-gateway")
  await mkdir(output, { recursive: true })
  await page.screenshot({ path: join(output, "translation-en.png"), fullPage: true, animations: "disabled" })
  await page.evaluate(() => window.modelAccessFixture.language("zh-CN"))
  for (const engine of ["claude", "codex"] as const) await page.locator(`[data-engine="${engine}"]`).getByText("经协议转换", { exact: true }).waitFor()
  await page.screenshot({ path: join(output, "translation-zh.png"), fullPage: true, animations: "disabled" })
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    snapshot.engines.claude.translated = undefined
    snapshot.engines.claude.setup.access = { mode: "connection", connectionId: "connection-0" }
    window.modelAccessFixture.publish(snapshot)
  })
  expect(await page.locator('[data-engine="claude"]').getByText("经协议转换", { exact: true }).count()).toBe(0)
}, 15000)

test("Antigravity stays account-only and shows the agy install command when missing", async () => {
  await open()
  const card = page.locator('[data-engine="antigravity"]')
  await card.getByText("Ready", { exact: true }).waitFor()
  await card.locator('button[aria-controls="engine-details-antigravity"]').click()
  expect(await card.getByRole("radio", { name: "API connection", exact: true }).count()).toBe(0)
  expect(await card.getByLabel("API connection", { exact: true }).count()).toBe(0)
  expect(await card.textContent()).toContain("Use your existing CLI sign-in.")

  await page.evaluate(() => window.modelAccessFixture.engineState("missing", "account"))
  await card.getByText("Install Antigravity or choose a path.", { exact: false }).waitFor()
  expect(await card.textContent()).toContain("antigravity.google/cli/install")
  expect(await card.textContent()).not.toContain("@openai/codex")
})

test("local ACP engines opt in from their card, search their account catalog, and submit literally", async () => {
  await open()
  // Disabled is the default: muted badge, no connection controls, a
  // sentence instead of an install command, no model defaults yet.
  for (const engine of ["devin", "omp"] as const) {
    const card = page.locator(`[data-engine="${engine}"]`)
    await card.locator(`button[aria-controls="engine-details-${engine}"]`).click()
    await card.getByText("Not enabled", { exact: true }).first().waitFor()
    await card.getByText("CLI account", { exact: true }).waitFor()
    expect(await card.getByRole("radio", { name: "API connection" }).count()).toBe(0)
    expect(await card.getByLabel("API connection").count()).toBe(0)
    expect(await card.getByRole("button", { name: "Default model" }).count()).toBe(0)
    // While disabled the Defaults anchor lives on the CLI account row so its
    // deep link has a real target.
    expect(await card.locator(`#${engine}Defaults[data-settings-row]`).count()).toBe(1)
  }
  const devin = page.locator('[data-engine="devin"]')
  const omp = page.locator('[data-engine="omp"]')
  expect(await devin.textContent()).toContain("Code mode can edit files")
  expect(await omp.textContent()).toContain("one write at a time")
  // Not opted in: neither shows up as a chat provider or a default choice.
  await page.getByLabel("Default engine", { exact: true }).click()
  expect(await page.getByRole("option", { name: "Devin Local" }).count()).toBe(0)
  expect(await page.getByRole("option", { name: "OMP", exact: true }).count()).toBe(0)
  await page.keyboard.press("Escape")
  await page.getByRole("link", { name: "New chat", exact: true }).click()
  await page.getByRole("button", { name: "Claude Code", exact: true }).click()
  expect(await page.getByRole("dialog").getByRole("button", { name: "Devin Local" }).count()).toBe(0)
  expect(await page.getByRole("dialog").getByRole("button", { name: "OMP", exact: true }).count()).toBe(0)
  await page.keyboard.press("Escape")
  await page.getByRole("link", { name: "Providers", exact: true }).click()

  // Opting in sends exactly one setEngine — account mode, no connection.
  for (const engine of ["devin", "omp"] as const) {
    const card = page.locator(`[data-engine="${engine}"]`)
    const toggle = card.locator(`button[aria-controls="engine-details-${engine}"]`)
    if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click()
    await card.getByRole("button", { name: "Enable and load models", exact: true }).click()
    expect(await lastCommand()).toEqual({
      type: "modelAccess.setEngine",
      engine,
      setup: { access: { mode: "account" }, localAcpEnabled: true },
    })
  }
  // The single bounded probe then broadcasts the wire-reported catalog.
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    Object.assign(snapshot.engines.devin, {
      ready: true,
      problem: undefined,
      accountDefaultModel: "devin-model-0",
      accountModels: Array.from({ length: 80 }, (_, index) => ({
        id: `devin-model-${index}`,
        label: `Devin model ${index}`,
      })),
    })
    Object.assign(snapshot.engines.omp, {
      ready: true,
      problem: undefined,
      accountDefaultModel: "vendor/omp-4.5",
      accountModels: [
        { id: "vendor/omp-4.5", label: "OMP 4.5" },
        { id: "vendor/omp-mini", label: "OMP mini" },
      ],
    })
    window.modelAccessFixture.publish(snapshot)
  })
  await devin.getByRole("button", { name: "Disable", exact: true }).waitFor()

  // A live status broadcast drives the card both ways: opt-out reverts it to
  // the muted badge, opt-in restores the catalog UI.
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    Object.assign(snapshot.engines.devin, { ready: false, problem: "local-acp-disabled", accountModels: [] })
    window.modelAccessFixture.publish(snapshot)
  })
  await devin.getByText("Not enabled", { exact: true }).first().waitFor()
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    Object.assign(snapshot.engines.devin, {
      ready: true,
      problem: undefined,
      accountDefaultModel: "devin-model-0",
      accountModels: Array.from({ length: 80 }, (_, index) => ({
        id: `devin-model-${index}`,
        label: `Devin model ${index}`,
      })),
    })
    window.modelAccessFixture.publish(snapshot)
  })
  await devin.getByRole("button", { name: "Disable", exact: true }).waitFor()
  await page.screenshot({ path: join(import.meta.dir, "../../../artifacts/acp-settings.png"), fullPage: true, animations: "disabled" })

  // The defaults row names the account's actual default rather than an
  // anonymous "Default model" — then lists the live catalog, searchable
  // beyond the first page of options, saving the exact wire id.
  await devin.locator("#devinDefaults").getByRole("button", { name: "Devin model 0", exact: true }).click()
  await page.getByPlaceholder("Search models").fill("devin-model-70")
  await page.getByRole("dialog").getByRole("button", { name: /^Devin model 70/ }).click()
  expect(await lastCommand()).toMatchObject({
    type: "settings.writeAppSettingsPatch",
    patch: { providerDefaults: { devin: { model: "devin-model-70" } } },
  })
  await devin.getByRole("button", { name: "Devin model 70", exact: true }).waitFor()

  // Both engines now join the default-provider selector and the composer.
  await page.getByLabel("Default engine", { exact: true }).click()
  expect(await page.getByRole("option", { name: "Devin Local" }).count()).toBe(1)
  await page.keyboard.press("Escape")

  // Expanded local cards must not overflow a 390px viewport.
  await page.setViewportSize({ width: 390, height: 1000 })
  await devin.locator('button[aria-controls="engine-details-devin"][aria-expanded="true"]').waitFor()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  for (const engine of ["devin", "omp"] as const)
    expect(await page.locator(`[data-engine="${engine}"]`).evaluate(el => el.getBoundingClientRect().right <= innerWidth)).toBe(true)
  await page.setViewportSize({ width: 1280, height: 1000 })

  await page.getByRole("link", { name: "New chat", exact: true }).click()
  await page.getByRole("button", { name: "Claude Code", exact: true }).click()
  await page.getByRole("dialog").getByRole("button", { name: "Devin Local", exact: true }).click()
  await page.locator('[data-provider-icon="devin"]').first().waitFor()
  // The saved account default carries into the composer as its catalog label.
  await page.getByRole("button", { name: "Devin model 70", exact: true }).waitFor()
  await page.screenshot({ path: join(import.meta.dir, "../../../artifacts/acp-composer.png"), animations: "disabled" })

  // A remembered id that falls off the live catalog blocks submission with a
  // reason, not a silent remap to another model.
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    snapshot.engines.devin.accountModels = snapshot.engines.devin.accountModels!.filter(m => m.id !== "devin-model-70")
    window.modelAccessFixture.publish(snapshot)
  })
  await page.getByText("Choose an available model.", { exact: true }).waitFor()
  const submissionCount = await page.evaluate(() => window.modelAccessFixture.submissions().length)
  const input = page.getByPlaceholder("Build something...")
  await input.fill("message for Devin Local")
  await input.press("Enter")
  expect(await page.evaluate(() => window.modelAccessFixture.submissions().length)).toBe(submissionCount)
  // A disabled engine says to enable it first instead.
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    Object.assign(snapshot.engines.devin, { ready: false, problem: "local-acp-disabled", accountModels: [] })
    window.modelAccessFixture.publish(snapshot)
  })
  await page.getByText("Enable this CLI and load its models in Settings → Providers.", { exact: true }).waitFor()
  await input.press("Enter")
  expect(await page.evaluate(() => window.modelAccessFixture.submissions().length)).toBe(submissionCount)
  // Restoring the catalog re-enables the literal submission.
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    Object.assign(snapshot.engines.devin, {
      ready: true,
      problem: undefined,
      accountModels: Array.from({ length: 80 }, (_, index) => ({ id: `devin-model-${index}`, label: `Devin model ${index}` })),
    })
    window.modelAccessFixture.publish(snapshot)
  })
  await input.press("Enter")
  expect(await page.evaluate(() => window.modelAccessFixture.submissions().at(-1))).toMatchObject({
    options: { provider: "devin", model: "devin-model-70", modelOptions: {}, planMode: false },
  })

  // OMP: switch provider, the picker names the account default, pick the
  // slash-namespaced model by search, submit its literal id.
  await page.getByRole("button", { name: "Devin Local", exact: true }).click()
  await page.getByRole("dialog").getByRole("button", { name: "OMP", exact: true }).click()
  await page.locator('[data-provider-icon="omp"]').first().waitFor()
  await page.getByRole("button", { name: "OMP 4.5", exact: true }).click()
  await page.getByPlaceholder("Search models").fill("omp-mini")
  await page.getByRole("dialog").getByRole("button", { name: /OMP mini/ }).click()
  await page.getByRole("button", { name: "OMP mini", exact: true }).waitFor()
  await input.fill("message for OMP")
  await input.press("Enter")
  expect(await page.evaluate(() => window.modelAccessFixture.submissions().at(-1))).toMatchObject({
    options: { provider: "omp", model: "vendor/omp-mini", modelOptions: {}, planMode: false },
  })
}, 30000)

test("memory analysis on a local engine goes through the disclosure dialog and opts out cleanly", async () => {
  await open()
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    Object.assign(snapshot.engines.devin, { ready: true, problem: undefined })
    snapshot.engines.devin.setup = { ...snapshot.engines.devin.setup, localAcpEnabled: true }
    window.modelAccessFixture.publish(snapshot)
  })
  const card = page.locator('[data-engine="devin"]')
  const toggle = card.locator('button[aria-controls="engine-details-devin"]')
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click()
  const select = card.getByRole("combobox", { name: "Memory analysis", exact: true })
  await select.waitFor()
  expect(await select.textContent()).toContain("Manual review only")
  await select.click()
  // Anthropic-protocol connections are never offered; each listed model is a
  // separate, pinned choice.
  expect(await page.getByRole("option").allTextContents()).toEqual([
    "Manual review only",
    "Responses Relay · shared-model",
    "Responses Relay · custom-model",
    "Local Chat · shared-model",
    "Local Chat · custom-model",
  ])
  const localModel = page.getByRole("option", { name: "Local Chat · shared-model", exact: true })
  const showOptions = async () => {
    // Radix dismisses the menu when the screenshot viewport changes.
    if (!(await localModel.isVisible())) await select.click()
    await localModel.waitFor()
  }
  await shots("memory-analysis-options", showOptions)
  await showOptions()
  await localModel.click()

  // The disclosure dialog names the connection, the exact model and the pinned
  // endpoint; cancelling sends nothing.
  const dialog = page.getByRole("dialog")
  await dialog.waitFor()
  expect(await dialog.textContent()).toContain("Enable memory analysis for Devin Local?")
  expect(await dialog.textContent()).toContain("Local Chat")
  expect(await dialog.textContent()).toContain("shared-model")
  expect(await dialog.textContent()).toContain("openai-chat http://127.0.0.1:9999/openai-chat")
  expect(await dialog.textContent()).toContain("This separate model receives the task")
  const sentBefore = await page.evaluate(() => window.modelAccessFixture.commands().length)
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
  expect(await page.evaluate(() => window.modelAccessFixture.commands().length)).toBe(sentBefore)

  // Confirming sends one setEngine carrying the validated target.
  await select.click()
  await page.getByRole("option", { name: "Local Chat · shared-model", exact: true }).click()
  await page.getByRole("dialog").getByRole("button", { name: "Enable analysis", exact: true }).click()
  expect(await lastCommand()).toMatchObject({
    type: "modelAccess.setEngine",
    engine: "devin",
    setup: {
      localAcpEnabled: true,
      memoryAnalysis: {
        connectionId: "connection-2",
        model: "shared-model",
        protocol: "openai-chat",
        baseUrl: "http://127.0.0.1:9999/openai-chat",
      },
    },
  })

  // Opting back out needs no dialog and drops the target field.
  await select.click()
  await page.getByRole("option", { name: "Manual review only", exact: true }).click()
  const optOut = (await lastCommand()) as { type: string; setup: { memoryAnalysis?: unknown; localAcpEnabled?: boolean } }
  expect(optOut.type).toBe("modelAccess.setEngine")
  expect(optOut.setup.localAcpEnabled).toBe(true)
  expect(optOut.setup.memoryAnalysis).toBeUndefined()

  // Disabling the CLI itself strips a stored grant too.
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    snapshot.engines.devin.setup = {
      ...snapshot.engines.devin.setup,
      localAcpEnabled: true,
      memoryAnalysis: {
        connectionId: "connection-2",
        model: "shared-model",
        protocol: "openai-chat",
        baseUrl: "http://127.0.0.1:9999/openai-chat",
      },
    }
    window.modelAccessFixture.publish(snapshot)
  })
  await card.getByRole("button", { name: "Disable", exact: true }).click()
  const disable = (await lastCommand()) as { type: string; setup: { localAcpEnabled?: boolean; memoryAnalysis?: unknown } }
  expect(disable.type).toBe("modelAccess.setEngine")
  expect(disable.setup.localAcpEnabled).toBe(false)
  expect(disable.setup.memoryAnalysis).toBeUndefined()
}, 30000)

test("an unsupported OpenCode executable asks for a compatible build, not an upgrade", async () => {
  await open()
  await page.evaluate(() => {
    const snapshot = window.modelAccessFixture.snapshot()
    const opencode = snapshot.engines.opencode
    Object.assign(opencode, { ready: false, problem: "executable-incompatible" })
    opencode.executable = {
      state: "incompatible",
      path: "/fixture/bin/opencode",
      version: "2.6.0",
      source: "path",
      minimumVersion: "1.19.5",
      belowMinimum: false,
    }
    window.modelAccessFixture.publish(snapshot)
  })
  const card = page.locator('[data-engine="opencode"]')
  const toggle = card.locator('button[aria-controls="engine-details-opencode"]')
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click()
  await card.getByText("Unsupported version", { exact: true }).waitFor()
  expect(await card.textContent()).not.toContain("Version too old")
  expect(await card.textContent()).toContain("Select a compatible OpenCode 1.x or 2.5.1 executable.")
  // No upgrade button, no install command, no version floor: the fix is
  // choosing a compatible executable, and that path picker stays available.
  expect(await card.getByRole("button", { name: "Upgrade", exact: true }).count()).toBe(0)
  expect(await card.textContent()).not.toContain("npm install -g opencode-ai")
  expect(await card.textContent()).not.toContain("Requires v")
  expect(await card.getByRole("button", { name: "Choose a path", exact: true }).count()).toBe(1)
  await shots("opencode-version-unsupported")
})
