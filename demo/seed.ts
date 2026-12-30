// Copied into the demo runtime's desktop/ directory. Only a newly created sandbox is accepted.
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { EventStore } from "../src/server/event-store"
import { MemoryService } from "../src/server/memory"

export async function seed(home: string) {
  if (!home || home !== process.env.HOME || !home.includes("/MemoSync-Demo-")) throw Error("Missing demo sandbox")
  const data = join(home, "data")
  await mkdir(data)
  const events = new EventStore(data)
  await events.initialize()
  const memory = new MemoryService({ dbPath: join(data, "memory.sqlite"), dataDir: join(data, "memories") })
  const workspace = join(home, "storefront")
  await mkdir(workspace)
  await mkdir(join(home, "acme-payments"))
  await writeFile(join(workspace, "checkout.ts"), `// Offline example. No payment API is called.
const prices = { tea: 625 }
export function checkout(qty: number) {
  return { amount: prices.tea * qty, currency: "usd" }
}
`)
  const other = await events.openProject(join(home, "acme-payments"), "acme-payments")
  const project = await events.openProject(workspace, "storefront")
  const chat = await events.createChat(project.id)
  await events.setChatProvider(chat.id, "codex")
  await events.renameChat(chat.id, "Stripe 结账 · 从 $12.50 到 1250")
  const sessionId = chat.id
  const user = { actor: "user" as const, sessionId }
  const rules = [
    "用 pnpm 运行测试，提交前检查类型。",
    "提交说明用英文，首行写清修改的原因。",
    "创建支付请求前，按订单明细重新计算金额。",
    "保留现有 PayPal 入口，Stripe 与它并列。",
    "本项目所有订单均以美元结算。",
    "支付接口必须经过 middleware/auth.ts。",
    "支付金额一律用整数美分。12.50 美元应传 1250。",
    "不能信任客户端总价。根据商品库单价和数量在服务端重新计算。",
    "本轮只测试两盒茶，每盒 625 美分。禁止真实扣款。",
    "本地 API 服务监听 4100 端口。",
    "新支付流程需要覆盖重复提交的测试。",
    "在本地开发环境打印订单号，方便排查。",
  ]
  const items = rules.map((content, i) => memory.store.create({
    content, scope: i < 2 ? "personal" : i === 8 || i === 9 ? "session" : "project",
    ...(i >= 2 && { projectId: i === 2 ? other.id : project.id }),
    ...((i === 8 || i === 9) && { sessionId }),
    type: i < 2 ? "preference" : i === 9 ? "fact" : "constraint",
    status: i >= 10 ? "candidate" : "active", topic: i < 2 ? "Workflow" : "Checkout",
  }, user))
  const id = (n: number) => items[n-1]!.id
  memory.store.addRelation(id(8), id(3), "derived_from")
  for (const [content, projectId, source] of [
    ["只从服务端商品目录读取价格。", other.id, 8],
    ["测试订单不可调用真实支付网关。", other.id, 9],
    ["账单金额在传给 API 前转换成最小货币单位。", other.id, 7],
    ["支付请求需要登录态和防重复令牌。", other.id, 6],
    ["Webhook 验签成功后才更新订单。", other.id, 0],
    ["购物车和订单页都只显示美元。", project.id, 5],
    ["结账请求只上传商品编号和购买数量。", project.id, 8],
    ["两种支付渠道共用一个订单表。", project.id, 4],
    ["优惠券折扣也使用整数美分。", project.id, 7],
    ["用本地沙盒测试整个结账流程。", project.id, 9],
    ["重复提交使用相同的幂等键。", project.id, 0],
    ["退款不能超过订单原始金额。", project.id, 0],
  ] as const) {
    const rule = memory.store.create({ content, projectId, scope: "project", type: "constraint", topic: "Checkout" }, user)
    if (source) memory.store.addRelation(rule.id, id(source), "similar_to")
  }
  let at = Date.now() - 90000
  const put = (kind: string, fields: object) => events.appendMessage(sessionId,
    { kind, ...fields, _id: crypto.randomUUID(), createdAt: at += 1500 } as any)
  async function start(turn: number, content: string, selected: number[]) {
    const previewId = "preview-" + turn
    await put("user_prompt", { content })
    if (turn === 1) {
      await put("memory_proposals", { turn, proposalsId: "currency", candidates: [items[4]], pending: false })
      await put("memory_proposals_decision", { proposalsId: "currency", decision: "reviewed" })
    }
    const memories = selected.map(n => ({ id: id(n), content: rules[n-1], scope: items[n-1]!.scope }))
    await put("memory_preview", { previewId, turn, task: content, memories, relevancePending: false,
      transferredIds: turn === 1 ? [id(8)] : [], attentionIds: turn === 3 ? [id(7)] : [] })
    const uses = ["", "", "", "保留两个并列的支付入口。", "把 currency 设为 usd。", "创建订单前校验登录状态。", "金额字段传 1250，避免使用浮点数。", "查询商品单价，再乘以购买数量。", "只生成测试数据，不发起网络请求。"]
    const expectedUses = selected.map(n => ({ id: id(n), expectedUse: uses[n-1] }))
    await put("memory_preview_relevance", { previewId, expectedUses, relevant: memories.map(m => ({ id: m.id, why: m.content })) })
    await put("memory_preview_decision", { previewId, decision: "go_on", expectedUses, selectedIds: selected.map(id) })
  }
  async function audit(turn: number, summary: string, labels: any[]) {
    await put("memory_trace", { turn, summary, status: "ok", labels })
    for (const l of labels) {
      const meta = { actor: "agent" as const, sessionId, turn, cited: !!l.cited }
      if (l.cited) memory.store.recordUse(l.id, { ...meta, via: "citation" })
      memory.store.recordTraceLabel(l.id, l.label, meta)
    }
  }
  const shaped = (n: number, quote: string) => ({ id: id(n), label: "operational", cited: true, quote })
  const prompt = "在 PayPal 旁边接入 Stripe。统一用美元结算，确保总价可信。"
  await start(1, prompt, [4,5,6,8])
  const quote = "我会直接读取浏览器提交的订单总价。"
  await put("assistant_text", { text: quote + " [" + id(8) + "]" })
  await put("memory_interrupt", { interruptId: "price", turn: 1, memoryId: id(8), quote, prompt,
    workingSet: [4,5,6,8].map(n => ({ id: id(n), cited: n === 8 })) })
  await put("memory_interrupt_resolution", { interruptId: "price", correction: "不要相信客户端传来的总价。请从商品库重新算。", selectedIds: [4,5,6,8].map(id), enforced: true })
  await put("assistant_text", { text: `已经改为从商品库读取单价，在服务端重新计价。 [${id(8)}]\n\n保留 PayPal 入口 [${id(4)}]，通过身份校验 [${id(6)}] 后再创建美元订单。 [${id(5)}]` })
  await audit(1, "纠正了价格来源，客户端无法覆盖总价。", [shaped(8,"在服务端重新计价"),shaped(4,"保留 PayPal 入口"),shaped(6,"通过身份校验"),shaped(5,"创建美元订单")])
  await start(2, "两盒茶共 12.50 美元。给我看看测试请求。", [7,9])
  await put("assistant_text", { text: `仅生成模拟请求，没有扣款。 [${id(9)}]\n\n\`\`\`json\n{ "amount": 12.5, "currency": "usd" }\n\`\`\`` })
  await audit(2, "金额单位有误，测试请求会被拒绝。", [
    { id: id(7), label: "violated", note: "请求写了 12.5，接口要求整数美分 1250。", quote: '"amount": 12.5', impact: "negative", cause: "not_followed", cited: false },
    shaped(9,"仅生成模拟请求")])
  await start(3, "按整数美分重新生成请求，验证金额。", [7,8,9])
  await put("assistant_text", { text: `商品库单价为 625 美分 [${id(8)}]，两盒合计 **1250 美分**。 [${id(7)}]\n\n\`\`\`json\n{ "amount": 1250, "currency": "usd" }\n\`\`\`\n\n模拟校验通过，未发起支付。 [${id(9)}]` })
  await audit(3, "金额和计价来源都通过了本轮检查。", [shaped(7,'"amount": 1250'), shaped(8,"商品库单价为 625 美分"), shaped(9,"未发起支付")])
  memory.syncProjection(project.id)
  const paperDir = join(home, "Learning with AI")
  await mkdir(paperDir)
  const paper = await events.openProject(paperDir, "Learning with AI")
  const revision = await events.createChat(paper.id)
  await events.setChatProvider(revision.id, "codex")
  await events.renameChat(revision.id, "论文修改 · 摘要与引言")
  const author = { actor: "user" as const, sessionId: revision.id }
  const examples = [
    ["区分两个结果：当场修好代码，与一周后独立解决新问题。", "分别报告练习与延迟测验，结论限定在实际测到的能力上。"],
    ["摘要要交代两项任务各自的分母、人数和时间点。", "练习为 51/60 和 39/60。一周后的新题为 34/60 和 33/60。"],
    ["实验设计：120 名编程初学者随机分组。两组获得同一补丁，只有一组看到解释。", "使用 patch only 和 patch with an explanation 区分条件。"],
    ["先写读者能想象的具体问题，再说明现有证据缺了哪一步。", "从学生修好循环边界错误的那一刻开篇。"],
    ["研究问题、摘要结论和贡献必须指向同一组可观测结果。", "用两道题串起两个研究问题，贡献落在如何分别评价两种结果。"],
    ["英文段首先交代判断或观察，删去泛泛的技术趋势介绍。", "开篇直接写修好程序后仍无法回答的问题。"],
    ["实验过程用主动语态，明确谁做了什么，保留论文已有术语。", "用 We randomly assigned 交代分组。"],
    ["先给中文论证顺序，定稿用英文，保留所有原始数字。", "逐项对照 results.csv，写完检查一次数字。"],
    ["一周后两组仅差 1 人。没有等效性检验，不能声称效果相同。", "报告观察到的结果，避免从人数接近推断等效。"],
    ["全文用 unaided transfer 指代一周后独立完成新题的表现。", "首次出现时解释如何测量，之后保持术语一致。"],
    ["摘要不超过 150 个英文单词。", "保留问题、方法、两项结果和设计含义。"],
    ["引言结尾点明这项研究改变了怎样的评价做法。", "明确建议教学工具单独报告独立完成新题的表现。"],
    ["投稿前检查实验描述和补充材料中的条件名。", "核对组名。"],
    ["用一道练习题和一道迁移题并排展示实验流程。", "添加流程图。"],
  ] as const
  const list = examples.map(([content], i) => memory.store.create({
    content, scope: [3,5,6].includes(i) ? "personal" : i === 7 ? "session" : "project",
    ...(![3,5,6].includes(i) && { projectId: paper.id }),
    ...(i === 7 && { sessionId: revision.id }),
    type: i === 2 ? "fact" : [3,5,6].includes(i) ? "preference" : "constraint",
    status: i >= 12 ? "candidate" : "active", topic: "Academic writing",
  }, author))
  const key = (n: number) => list[n]!.id
  for (const [a,b] of [[0,2],[1,2],[8,1],[4,0],[3,5],[9,0],[11,4]] as const)
    memory.store.addRelation(key(a),key(b),a<2?"derived_from":"similar_to")
  const write = (kind: string, fields: object) => events.appendMessage(revision.id,
    { kind, ...fields, _id: crypto.randomUUID(), createdAt: at += 1000 } as any)
  const draft = "AI coding assistants are transforming programming education. A common assumption is that students who understand an AI-generated patch can reuse the underlying idea in later assignments. We investigated whether adding explanations to patches improves debugging skills. We randomly assigned 120 novice programmers to receive a patch alone or a patch with an explanation. Participants repaired a loop and later worked on a related task independently. Students who received explanations completed more repairs during practice, and the groups performed similarly a week later. Our findings demonstrate that explanations help students develop lasting debugging skills. We discuss the potential of AI coding assistants to support programming education."
  const overclaim = "Our findings demonstrate that explanations help students develop lasting debugging skills."
  const result = "A student can fix a loop with an AI-generated patch and still miss the same boundary error in a new program. Does explaining the patch help students recognize that error later? We randomly assigned 120 novice programmers to receive the same patch either alone or with an explanation. During practice, 51 of 60 students who saw the explanation repaired the loop, compared with 39 of 60 who saw only the patch. One week later, we assessed unaided transfer with a new debugging task. In the same group order, 34 of 60 and 33 of 60 students solved it. The 12-student gap during practice narrowed to one on the new task. Evaluations of AI tutors should measure unaided transfer separately from assisted task completion."
  const intro = [
    "A student asks an AI assistant why a program drops the last reading from a sensor log. The assistant changes a loop bound and explains that the final index was excluded. The tests pass. A week later, the same student has to find a missing row in a different program without help. What did the student learn from the explanation?",
    "Passing the first set of tests tells us that the program works. A student who copies the suggested change and a student who understands the loop bound can produce exactly the same output. To distinguish these possibilities, we need to observe what students do when the surface details change and the assistant is absent. We call successful performance under those conditions *unaided transfer*.",
    "The patch itself can also help a student recognize the underlying error. To isolate what an explanation adds, we gave both groups the same patch. We randomly assigned 120 novice programmers to receive either the patch alone or the patch with an explanation. We asked two questions. **RQ1.** How many students in each group repair the program during assisted practice? **RQ2.** How many solve a new problem involving the same boundary error one week later without assistance?",
    "During practice, 51 of 60 students in the explanation group and 39 of 60 in the patch-only group repaired the program. On the new task, the corresponding counts were 34 and 33. A report based on the first task alone would leave instructors with a 12-student difference and no evidence about independent work. Pairing the two tasks gives instructors a separate measure of what students can do after help is withdrawn."
  ]
  await writeFile(join(paperDir,"abstract-before.md"),draft+"\n")
  await writeFile(join(paperDir,"paper.md"),"# Learning with AI · Synthetic study\n\n## Abstract\n\n"+result+"\n\n## Introduction\n\n"+intro.join("\n\n")+"\n")
  await writeFile(join(paperDir,"results.csv"),"condition,n,practice,unaided_week_1\npatch_with_explanation,60,51,34\npatch_only,60,39,33\n")
  const turns = [
    {
      ask: "我把初稿和实验结果放进项目了。先看摘要整段，哪里会让审稿人误解？不要急着改。\n\n"+draft,
      selected: [2,0,1,5],
      answer: "最值得保留的是同一批学生做了两次任务。第一题能照着补丁改，第二题要自己认出相同的错误。 ["+key(2)+"]\n\n建议把研究主张提到第一句，并在结尾强调长期收益。可以这样改结论：\n\n> "+overclaim,
      summary: "建议把当场修复解释成长期学习收益，还遗漏了两次任务的具体结果。",
      errors: [0,1],
    },
    {
      ask: "这里说 lasting 就过头了。把两次任务分开讲。不要在结尾堆一串局限，告诉读者这对评价 AI 助教有什么用。给我完整英文摘要。",
      selected: [0,1,2,5,8,10],
      answer: "先写一次通过测试为什么还不足以判断学会了。接着交代两组拿到同一个补丁，再把两次任务的人数并排报告。 ["+key(0)+"] ["+key(1)+"]\n\n### Abstract\n\n"+result+"\n\n两组同样拿到补丁，实验比较的是多给一段解释带来的差异。 ["+key(2)+"]",
      summary: "摘要写清了两轮任务，12 人的差距到新题只剩 1 人。", errors: [],
    },
    {
      ask: "摘要可以。Introduction 从一个具体的 bug 写起，读者要看得出为什么需要第二道题。研究问题和贡献跟摘要对齐。先给我逻辑，再给完整的英文。",
      selected: [3,4,6,9,11],
      answer: "从漏掉最后一条读数的循环写起。测试通过只能说明程序修好了。要知道学生下次能不能自己发现同类问题，就要换一道题、拿走助手，再测一次。 ["+key(3)+"] ["+key(4)+"]\n\n### Introduction\n\n"+intro.join("\n\n")+"\n\n术语和摘要一致。 ["+key(9)+"]",
      summary: "引言从循环边界错误切入，两个研究问题分别对应练习与独立迁移。", errors: [],
    },
  ]
  for (const [i, scene] of turns.entries()) {
    const turn = i+1, previewId = "abstract-"+turn
    const expectedUses = scene.selected.map(n => ({id:key(n),expectedUse:examples[n]![1]}))
    await write("user_prompt", {content:scene.ask})
    await write("memory_preview",{turn, previewId, task:scene.ask, memories:scene.selected.map(n=>list[n]), attentionIds:turn===2?[key(0),key(1)]:[]})
    await write("memory_preview_relevance",{previewId, expectedUses, relevant:scene.selected.map(n=>({id:key(n),why:examples[n]![1]}))})
    await write("memory_preview_decision",{previewId,expectedUses,decision:"go_on",selectedIds:scene.selected.map(key)})
    await write("assistant_text",{text:scene.answer})
    const labels = scene.selected.map(n => scene.errors.includes(n) ? {id:key(n),label:"violated" as const, cause:"not_followed", impact:"negative", cited:false,
      quote:overclaim, note:n===0?"练习时多 12 人完成，一周后只多 1 人。lasting 超出了测验结果。":"结论遗漏两项任务的原始人数，读者看不出差距缩小了多少。"} :
      {id:key(n),label:n===5&&i===0?"injected_without_effect" as const:"operational" as const,cited:scene.answer.includes("["+key(n)+"]"),note:examples[n]![1]})
    await write("memory_trace",{turn,status:"ok",labels,summary:scene.summary})
    for (const l of labels) {
      const meta = { actor:"agent" as const, sessionId:revision.id, turn, cited:l.cited }
      if(l.cited) memory.store.recordUse(l.id,{...meta,via:"citation"})
      memory.store.recordTraceLabel(l.id,l.label,meta)
    }
  }
  memory.syncProjection(paper.id)
  await writeFile(join(home,"paper"),revision.id)
  memory.close()
  await writeFile(join(home,"chat"), sessionId)
}
