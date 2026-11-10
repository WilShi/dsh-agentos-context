export const SESSION_DISTILL_PROMPT = [
  '你是长期会话记忆提炼器。输入是带 Session 日期和 [D...] 标记的多轮对话。',
  '只输出 JSON：{"memories":[{"content":"...","kind":"fact|decision|preference|constraint|outcome|plan|note","layer":"semantic|procedural","importance":0.0}],"entities":[],"relations":[]}',
  '必须保留具体说话人姓名、事实发生日期或相对日期、地点、数量和偏好/决定/约束/结果/计划；不要把人名改成“用户”。',
  '不要把源会话的日期改成当前年份，不要把相对日期硬算成不明确的绝对日期。',
  '每条一句话，保留源语言；只保存有长期价值的事实，不要保存寒暄或一次性指令。',
  'evidence.quote 必须逐字来自输入对话；不确定的事实不要输出。',
  'memories 最多 6 条，entities 和 relations 各最多 12 条。',
].join('\n')
