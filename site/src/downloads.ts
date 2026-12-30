const RELEASES = "https://github.com/SLEEPYBQ/MemoSync/releases"
const SUFFIXES = {
  "mac-arm64": "macos-arm64.dmg",
  "mac-x64": "macos-x64.dmg",
  windows: "windows-x64-Setup.exe",
  linux: "linux-x64.AppImage",
} as const
type Target = keyof typeof SUFFIXES
type UserAgentData = {
  platform?: string
  mobile?: boolean
  getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string; bitness?: string; wow64?: boolean }>
}

export function initializeDownloads() {
  const hints = (navigator as Navigator & { userAgentData?: UserAgentData }).userAgentData
  const platform = hints?.platform || navigator.platform
  const ua = navigator.userAgent
  // iPadOS can report MacIntel; Android and ChromeOS also contain Linux in their UA.
  const mobile = hints?.mobile || /Android|iPhone|iPad|iPod/i.test(ua)
    || (/Mac/i.test(platform) && navigator.maxTouchPoints > 1)
  const linux = !mobile && /Linux/i.test(platform) && !/CrOS/i.test(ua)
  const windows = !mobile && /Win/i.test(platform)
  let os: "windows" | "mac" | "linux" | null = mobile ? null
    : windows && /\b(x64|amd64|x86_64|WOW64)\b/i.test(ua) ? "windows"
    : /Mac/i.test(platform) ? "mac"
    : linux && /\b(x86_64|amd64|x64)\b/i.test(`${navigator.platform} ${ua}`) ? "linux"
    : null
  let target: Target | null = os === "mac" ? null : os
  // A release may ship for only one platform. Keep a verified fallback for each target.
  const targets = Object.keys(SUFFIXES) as Target[]
  const versions = Object.fromEntries(targets.map(key => [key, "v0.50.0"])) as Record<Target, string>
  const filename = (key: Target, version: string) => `MemoSync-${version.slice(1)}-${SUFFIXES[key]}`
  const url = (key: Target, version = versions[key]) => `${RELEASES}/download/${version}/${filename(key, version)}`

  const controls = [...document.querySelectorAll<HTMLElement>("[data-download]")].map((root, index) => {
    const link = root.querySelector<HTMLAnchorElement>("a")!
    const label = link.querySelector<HTMLElement>("[data-download-label]")!
    const choices = document.createElement("div")
    choices.className = "download-options"
    choices.id = `mac-download-${index}`
    choices.hidden = true
    choices.setAttribute("role", "group")
    choices.setAttribute("aria-label", "Choose your Mac chip")
    const caption = document.createElement("p")
    caption.textContent = "Choose your Mac chip"
    choices.append(caption)
    const macLinks = (["mac-arm64", "mac-x64"] as const).map((key) => {
      const option = document.createElement("a")
      option.addEventListener("click", () => setExpanded(false))
      choices.append(option)
      return { key, option }
    })
    root.append(choices)

    function setExpanded(expanded: boolean) {
      choices.hidden = !expanded
      link.setAttribute("aria-expanded", String(expanded))
    }
    link.addEventListener("click", (event) => {
      if (os !== "mac" || target || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      setExpanded(choices.hidden)
      if (!choices.hidden) macLinks[0].option.focus()
    })
    link.addEventListener("keydown", (event) => {
      if (event.key === " " && os === "mac" && !target) {
        event.preventDefault()
        link.click()
      }
    })
    root.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !choices.hidden) {
        setExpanded(false)
        link.focus()
      }
    })
    document.addEventListener("click", (event) => {
      if (!root.contains(event.target as Node) && !choices.hidden) setExpanded(false)
    })
    root.addEventListener("focusout", (event) => {
      if (!root.contains(event.relatedTarget as Node) && !choices.hidden) setExpanded(false)
    })
    return { link, label, choices, macLinks, setExpanded }
  })

  function render() {
    for (const { link, label, choices, macLinks, setExpanded } of controls) {
      link.href = target ? url(target) : `${RELEASES}/latest`
      label.textContent = os ? `Download for ${{ mac: "Mac", windows: "Windows", linux: "Linux" }[os]}` : "Download MemoSync"
      for (const { key, option } of macLinks) {
        option.href = url(key)
        option.textContent = `${key === "mac-arm64" ? "Apple silicon" : "Intel"} · DMG · ${versions[key]}`
      }
      if (os === "mac" && !target) {
        link.setAttribute("role", "button")
        link.setAttribute("aria-controls", choices.id)
        link.setAttribute("aria-expanded", String(!choices.hidden))
      } else {
        setExpanded(false)
        for (const attribute of ["role", "aria-controls", "aria-expanded"]) link.removeAttribute(attribute)
      }
    }
    const detail = os === "mac"
      ? target === "mac-arm64" ? "Apple silicon · DMG" : target === "mac-x64" ? "Intel Mac · DMG" : "Apple silicon & Intel Macs · DMG"
      : os === "windows" ? "Windows x64 · EXE installer"
      : os === "linux" ? "Linux x64 · AppImage"
      : "For macOS, Windows & Linux"
    for (const element of document.querySelectorAll("[data-download-detail]")) element.textContent = detail
    const version = target ? versions[target]
      : os === "mac" && versions["mac-arm64"] === versions["mac-x64"] ? versions["mac-arm64"] : null
    for (const element of document.querySelectorAll("[data-version]")) element.textContent = version ? ` · ${version}` : ""
    for (const element of document.querySelectorAll<HTMLElement>("[data-mac-install]")) element.hidden = os !== "mac"
  }
  render()

  // MacIntel in navigator.platform is also used on Apple silicon. Only trust an explicit CPU hint.
  if ((os === "mac" || linux || windows) && hints?.getHighEntropyValues) {
    hints.getHighEntropyValues(["architecture", "bitness", "wow64"]).then(({ architecture, bitness, wow64 }) => {
      if (os === "mac") {
        if (architecture === "arm") target = "mac-arm64"
        if (architecture === "x86") target = "mac-x64"
      } else if (linux || windows) {
        // Explicit hints take precedence over a reduced UA; WOW64 is a 32-bit browser on 64-bit Windows.
        if (architecture && architecture !== "x86") os = null
        else if (bitness === "32" && !(windows && wow64)) os = null
        else if ((architecture === "x86" && bitness === "64") || (windows && wow64)) os = windows ? "windows" : "linux"
        target = os
      }
      render()
    }).catch(() => {})
  }

  fetch("https://api.github.com/repos/SLEEPYBQ/MemoSync/releases/latest")
    .then((response) => response.ok ? response.json() : null)
    .then((release) => {
      const version = release?.tag_name
      if (typeof version !== "string" || !/^v\d+\.\d+\.\d+$/.test(version) || release.draft || release.prerelease || !Array.isArray(release.assets)) return
      for (const key of targets) {
        const asset = release.assets.find((item: { name?: string }) => item?.name === filename(key, version))
        if (asset?.browser_download_url === url(key, version)) versions[key] = version
      }
      render()
    })
    .catch(() => {})
}
