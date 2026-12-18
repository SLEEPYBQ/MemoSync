import { afterAll, beforeAll, expect, test } from "bun:test"
import react from "@vitejs/plugin-react"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { chromium, type Browser, type Page } from "playwright"
import { createServer, type ViteDevServer } from "vite"
import type {} from "../../test-fixtures/confirmation-ui/fixture"

let vite: ViteDevServer
let browser: Browser
let page: Page
let url: string
const artifacts = join(import.meta.dir, "../../../../artifacts/77")
beforeAll(async () => {
  vite = await createServer({ configFile: false, root: join(import.meta.dir, "../../test-fixtures/confirmation-ui"), plugins: [react()],
    css: { postcss: join(import.meta.dir, "../../../..") }, server: { host: "127.0.0.1", port: 0, hmr: false }, logLevel: "error" })
  await vite.listen()
  const address = vite.httpServer!.address()
  if (!address || typeof address === "string") throw new Error("No fixture port")
  url = `http://127.0.0.1:${address.port}`
  browser = await chromium.launch({ headless: true, executablePath: process.env.ARCHIVE_UI_BROWSER || undefined })
  await mkdir(artifacts, { recursive: true })
})
afterAll(async () => { await page?.close(); await browser?.close(); await vite?.close() })

test("a manual review card keeps remove/add/start but no analysis affordances", async () => {
  page = await browser.newPage({ viewport: { width: 1100, height: 1300 } })
  page.setDefaultTimeout(5000)
  await page.route("**/api/**", route => route.fulfill({ contentType: "application/json", body: '{"data":[]}' }))
  let planCalls = 0
  await page.route("**/api/memories/plan-injection-uses", route => {
    planCalls++
    return route.fulfill({ contentType: "application/json", body: '{"data":[]}' })
  })
  await page.goto(`${url}?analysis=1`)
  const manual = page.locator("#manual")
  await manual.getByText("Manual selection only. Choose a memory analysis model in Providers for suggestions and audits.").waitFor()
  // No suggestion pass seeded the list — everything rides as manual picks, and
  // the expected-use lines and the embedded ask box are absent entirely.
  expect(await manual.getByRole("button", { name: "Start (5 injected)" }).count()).toBe(1)
  expect(await manual.getByText("How the agent is expected to use it").count()).toBe(0)
  expect(await manual.locator("[data-preview-ask]").count()).toBe(0)
  await manual.screenshot({ path: join(artifacts, "manual-review.png") })
  // Remove and re-add still work.
  const row = manual.locator(".relative.min-w-0").filter({ hasText: "Keep fixtures isolated." })
  await row.getByRole("button", { name: "Remove from this turn's working memory" }).click()
  expect(await manual.getByText("Start (4 injected)").count()).toBe(1)
  await manual.getByRole("button", { name: "Browse" }).click()
  await manual.locator(".group\\/pool").filter({ hasText: "Keep fixtures isolated." }).getByRole("button", { name: "Add", exact: true }).click()
  expect(await manual.getByText("Start (5 injected)").count()).toBe(1)
  await manual.getByRole("button", { name: "Start (5 injected)" }).click()
  // Manual confirmations send ids only — never fabricated expected uses.
  expect(await page.evaluate(() => window.previewResponds)).toEqual([
    ["preview-manual", "go_on", ["M-01", "M-02", "M-04", "M-05", "M-03"], []],
  ])
  // A granted card credits the analysis model quietly; the manual one does not.
  const analyzed = page.locator("#analyzed")
  await analyzed.getByText("Suggestions and audits by fixture-analysis-model").waitFor()
  expect(await manual.getByText(/Suggestions and audits by/).count()).toBe(0)
  // Review-only cards never plan expected uses — remove, re-add and Start all
  // happened above without a single planning request.
  expect(planCalls).toBe(0)
  await page.close()
})

test("a revise reply refreshes expected uses for kept and re-added rows without replanning", async () => {
  page = await browser.newPage({ viewport: { width: 1100, height: 1300 } })
  page.setDefaultTimeout(5000)
  await page.route("**/api/**", route => route.fulfill({ contentType: "application/json", body: '{"data":[]}' }))
  let planCalls = 0
  await page.route("**/api/memories/plan-injection-uses", route => {
    planCalls++
    return route.fulfill({ contentType: "application/json", body: '{"data":[]}' })
  })
  let reviseCalls = 0
  await page.route("**/api/memories/revise-injection", route => {
    reviseCalls++
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ data: reviseCalls === 1 ? {
        selectedIds: ["M-01", "M-02", "M-03"],
        reply: "Revised the synthetic set.",
        expectedUses: [
          { id: "M-01", expectedUse: "REVISED USE M-01" },
          { id: "M-02", expectedUse: "REVISED USE M-02" },
          { id: "M-03", expectedUse: "REVISED USE M-03" },
        ],
      } : {
        // Same ids, refined guidance for M-01: the row must re-render with the
        // new text without any planning call.
        selectedIds: ["M-01", "M-02", "M-03"],
        reply: "Refined the synthetic set again.",
        expectedUses: [
          { id: "M-01", expectedUse: "REVISED AGAIN M-01" },
          { id: "M-02", expectedUse: "REVISED USE M-02" },
          { id: "M-03", expectedUse: "REVISED USE M-03" },
        ],
      } }),
    })
  })
  await page.goto(`${url}?analysis=1`)
  const revise = page.locator("#revise")
  await revise.getByText("Start (5 injected)").waitFor()
  // Take M-03 off the list so the reply has to re-add it — it sits behind the
  // familiar-items disclosure first.
  await revise.getByRole("button", { name: "Another 3 already confirmed" }).click()
  const row = revise.locator(".relative.min-w-0").filter({ hasText: "Keep fixtures isolated." })
  await row.getByRole("button", { name: "Remove from this turn's working memory" }).click()
  expect(await revise.getByText("Start (4 injected)").count()).toBe(1)
  await revise.locator("[data-preview-ask] input").fill("bring back the isolation item")
  await revise.locator("[data-preview-ask] input").press("Enter")
  await revise.getByText("Revised the synthetic set.").waitFor()
  expect(await revise.getByText("Start (3 injected)").count()).toBe(1)
  // Retained and re-added rows display the revision's own expected uses; the
  // stale seeded line for M-01 is replaced, not kept.
  expect(await revise.getByText("REVISED USE M-01").count()).toBe(1)
  expect(await revise.getByText("REVISED USE M-03").count()).toBe(1)
  expect(await revise.getByText("Apply M-01 to this synthetic task.").count()).toBe(0)
  // The revision already carried uses for every id it returned — no second
  // planning pass fires for the re-added row.
  expect(planCalls).toBe(0)
  await revise.screenshot({ path: join(artifacts, "revise-expected-uses.png") })
  // A second revision with the SAME ids still refreshes the displayed
  // guidance — a same-ids reply is not a no-op.
  await revise.locator("[data-preview-ask] input").fill("tighten the first guidance")
  await revise.locator("[data-preview-ask] input").press("Enter")
  await revise.getByText("Refined the synthetic set again.").waitFor()
  expect(await revise.getByText("REVISED AGAIN M-01").count()).toBe(1)
  expect(await revise.getByText("REVISED USE M-01").count()).toBe(0)
  // A stale re-render carrying the original server guidance does not clobber local revision.
  await page.evaluate(() => window.pushReviseUses?.([
    { id: "M-01", expectedUse: "Apply M-01 to this synthetic task." },
    { id: "M-02", expectedUse: "Apply M-02 to this synthetic task." },
    { id: "M-03", expectedUse: "Apply M-03 to this synthetic task." },
  ]))
  expect(await revise.getByText("REVISED AGAIN M-01").count()).toBe(1)
  // A genuinely newer server broadcast (e.g. revision from another screen) supersedes the local token.
  await page.evaluate(() => window.pushReviseUses?.([
    { id: "M-01", expectedUse: "FROM OTHER SCREEN M-01" },
    { id: "M-02", expectedUse: "REVISED USE M-02" },
    { id: "M-03", expectedUse: "REVISED USE M-03" },
  ]))
  await revise.getByText("FROM OTHER SCREEN M-01").waitFor()
  expect(await revise.getByText("REVISED AGAIN M-01").count()).toBe(0)
  await revise.getByRole("button", { name: "Start (3 injected)" }).click()
  expect(await page.evaluate(() => window.previewResponds.at(-1))).toEqual([
    "preview-revise",
    "go_on",
    ["M-01", "M-02", "M-03"],
    [
      { id: "M-01", expectedUse: "FROM OTHER SCREEN M-01" },
      { id: "M-02", expectedUse: "REVISED USE M-02" },
      { id: "M-03", expectedUse: "REVISED USE M-03" },
    ],
  ])
  expect(planCalls).toBe(0)
  await page.close()
})

test("confirmation disclosure, selection and automatic receipt", async () => {
  page = await browser.newPage({ viewport: { width: 1100, height: 1300 } })
  page.setDefaultTimeout(5000)
  await page.route("**/api/**", route => route.fulfill({ contentType: "application/json", body: '{"data":[]}' }))
  await page.goto(url)
  const confirmation = page.locator("#confirmation")
  const receipt = page.locator("#receipt")
  const failure = page.locator("#failure")
  await confirmation.getByText("First in this chat").waitFor()
  expect(await confirmation.getByText("v1 → v2 changed").count()).toBe(1)
  expect(await confirmation.getByText("Start (5 injected)").count()).toBe(1)
  expect(await confirmation.getByText("Keep fixtures isolated.").count()).toBe(0)
  expect(await receipt.getByText("[M-01]").count()).toBe(1)
  expect(await receipt.getByText("[M-03]").count()).toBe(1)
  expect(await receipt.getByText("[M-02]").count()).toBe(0)
  expect(await failure.getByRole("alert").count()).toBe(1)
  expect(await failure.getByRole("button", { name: "Retry selection" }).count()).toBe(1)
  expect(await page.locator("#choosing").getByRole("button", { name: /Start/ }).isDisabled()).toBe(true)
  for (const theme of ["light", "dark"]) {
    await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), theme === "dark")
    await page.waitForTimeout(350)
    await confirmation.screenshot({ path: join(artifacts, `confirmation-${theme}.png`) })
    await receipt.screenshot({ path: join(artifacts, `receipt-${theme}.png`) })
  }
  await page.setViewportSize({ width: 390, height: 1000 })
  await page.evaluate(() => document.documentElement.classList.remove("dark"))
  await confirmation.screenshot({ path: join(artifacts, "confirmation-narrow.png") })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  const disclosure = confirmation.getByRole("button", { name: "Another 3 already confirmed" })
  await disclosure.click()
  expect(await disclosure.getAttribute("aria-expanded")).toBe("true")
  const row = confirmation.locator(".relative.min-w-0").filter({ hasText: "Keep fixtures isolated." })
  await row.getByRole("button", { name: "Remove from this turn's working memory" }).click()
  expect(await confirmation.getByText("Start (4 injected)").count()).toBe(1)
  await confirmation.getByRole("button", { name: "Another 2 already confirmed" }).click()
  await confirmation.getByRole("button", { name: "Browse" }).click()
  await confirmation.locator(".group\\/pool").filter({ hasText: "Keep fixtures isolated." }).getByRole("button", { name: "Add", exact: true }).click()
  expect(await confirmation.getByText("Keep fixtures isolated.").count()).toBe(1)
  expect(await confirmation.getByText("Start (5 injected)").count()).toBe(1)
  await receipt.locator("[data-expandable-toggle]").click()
  expect(await receipt.getByText("Apply M-01 to this synthetic task.").count()).toBe(1)
  expect(await receipt.getByText("Apply M-03 to this synthetic task.").count()).toBe(1)
  expect(await receipt.getByText("Apply M-02 to this synthetic task.").count()).toBe(0)
  await failure.locator(".group\\/pool").filter({ hasText: "Keep fixtures isolated." }).getByRole("button", { name: "Add", exact: true }).click()
  expect(await failure.getByRole("button", { name: /Start \(1 injected\)/ }).isEnabled()).toBe(true)
  const readonlyReceipt = page.locator("#readonly-receipt")
  await readonlyReceipt.locator("[data-expandable-toggle]").click()
  expect(await readonlyReceipt.getByText("Apply M-01 to this synthetic task.").count()).toBe(1)
  expect(await readonlyReceipt.getByRole("button", { name: /archive|remove|start/i }).count()).toBe(0)
  const settings = page.locator("#settings")
  await settings.getByRole("combobox", { name: "Confirm working memory" }).click()
  await page.getByRole("option", { name: "Every turn" }).click()
  expect(await settings.locator("output").textContent()).toBe("every_turn")
  await settings.getByRole("combobox", { name: "Confirm working memory" }).click()
  await page.getByRole("option", { name: "Only when there are changes" }).click()
  expect(await settings.locator("output").textContent()).toBe("on_change")
})
