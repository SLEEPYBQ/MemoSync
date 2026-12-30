// Stage a separate Electron product. Neither the ordinary app nor its runtime is edited.
import { cpSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, existsSync } from "node:fs"
import { resolve } from "node:path"
const dir = "artifacts/research-demo"
mkdirSync(dir, { recursive: true })
const config = JSON.parse(readFileSync("desktop/package.json", "utf8"))
config.name = "memosync-demo"
config.build.productName = "MemoSync Demo"
config.build.appId = "com.memosync.researchdemo"
config.build.mac.target = ["zip"]
config.build.mac.signIgnore = ["[.]pak$"]
config.build.mac.artifactName = "MemoSync-Demo-${version}-macos-${arch}.${ext}"
delete config.build.publish
writeFileSync(dir + "/package.json", JSON.stringify(config,null,2))
for (const name of [...config.build.files, "icon.icns","bun.lock"]) {
  if (name !== "package.json") cpSync("desktop/" + name, dir + "/" + name)
}
if (!existsSync(dir+"/node_modules")) symlinkSync(resolve("desktop/node_modules"),dir+"/node_modules","dir")
cpSync("desktop/build/runtime",dir+"/build/runtime",{recursive:true})
const root = dir + "/build/runtime"
cpSync("demo/seed.ts", root+"/desktop/seed.ts")
function edit(source, dest, patches) {
  let content = readFileSync(source,"utf8")
  for (const [a,b] of patches) {
    if (!content.includes(a)) throw Error("Stale demo integration: " + a)
    content = content.replace(a,b)
  }
  writeFileSync(dest,content)
}
edit("desktop/server.ts",root+"/desktop/server.ts",[
  ["runtime = await startMemoSyncServer({",`await (await import("./seed")).seed(process.env.HOME!)
    runtime = await startMemoSyncServer({
      discoverProjects: () => [],`],
  ["releaseCheck: true","releaseCheck: false"],
])
edit("desktop/main.cjs",dir+"/main.cjs",[
  ['if (process.env.MEMOSYNC_DESKTOP_USER_DATA_DIR)\n  app.setPath("userData", path.resolve(process.env.MEMOSYNC_DESKTOP_USER_DATA_DIR))',`
const fs = require("node:fs")
const home = fs.mkdtempSync(path.join(app.getPath("temp"),"MemoSync-Demo-"))
app.setPath("userData", path.join(app.getPath("appData"),"MemoSync Research Demo"))
const chatPage = (file="paper") => origin+"/chat/"+fs.readFileSync(path.join(home,file),"utf8")
`],
  ['path.resolve(__dirname, "..")','path.resolve(__dirname, "build/runtime")'],
  ['...process.env,\n        PATH: [root, process.env.PATH || process.env.Path].filter(Boolean).join(path.delimiter),',`HOME: home, USERPROFILE: home, CFFIXED_USER_HOME: home,
        LANG: process.env.LANG || "en_US.UTF-8", TMPDIR: home, CODEX_HOME: path.join(home, ".codex"),
        MEMOSYNC_USAGE_LOG: "0", PATH: root + ":/usr/bin:/bin:/usr/sbin:/sbin",`],
  ["dataDir: process.env.MEMOSYNC_DESKTOP_DATA_DIR",'dataDir: path.join(home, "data")'],
  ["mainWindow.loadURL(origin)", "mainWindow.loadURL(chatPage())"],
  ['{ role: "fileMenu" }',`{ label: "Demo", submenu: [
        { label: "01   Research  ·  论文修订", accelerator: "Cmd+1", click: () => mainWindow?.loadURL(chatPage()) },
        { label: "02   Checkout  ·  支付开发", accelerator: "Cmd+2", click: () => mainWindow?.loadURL(chatPage("chat")) },
        { label: "03   Memory Board  ·  记忆看板", accelerator: "Cmd+3", click: () => mainWindow?.loadURL(origin+"/memory") },
        { type: "separator" },
        { label: "Reset  ·  重新开始演示", click: () => {
          if (dialog.showMessageBoxSync({message:"重新开始演示？本次演示的更改不会保留。",buttons:["取消","重新开始"],cancelId:0}) === 1) { app.relaunch(); app.quit() }
        } },
      ] }, { role: "fileMenu" }`],
  ["    const updater = createDesktopUpdater({","    createWindow()\n    return\n    const updater = createDesktopUpdater({"],
])
const main = dir + "/main.cjs"
const text = readFileSync(main,"utf8")
writeFileSync(main,text.slice(0,text.indexOf("    return\n    const updater ="))+text.slice(text.lastIndexOf("  }).catch((error) => {")))
cpSync("desktop/build/runtime/dist/client/index.html", root+"/dist/client/index.html")
// Start at the evidence on initial launch. Leave subsequent scrolling to the presenter.
const index = root + "/dist/client/index.html"
edit(index,index,[["</body>",`<script>
if (location.pathname.startsWith("/chat/")) {
  let tries=0
  const stop=()=>clearInterval(timer)
  const timer=setInterval(()=>{
    if(++tries>40) return stop()
    const line=[...document.querySelectorAll("#root p")].find(el=>el.innerText.includes("先写一次通过测试")||el.innerText.includes("请求写了 12.5"))
    const pane=line?.closest(".overscroll-y-contain")
    if(!pane)return
    pane.scrollTop+=line.getBoundingClientRect().top-(line.innerText.includes("12.5")?310:118)
    stop()
  },150)
  window.addEventListener("wheel",stop,{once:true})
}
</script></body>`]])
