export const OPERATIONS_NAVIGATION = [
  { id: 'overview', label: '总览', short: '览', description: '运行状态、存储健康与真实上下文图谱' },
  { id: 'assistant', label: '智能助手', short: '助', description: '自然语言完成记忆/知识/状态操作，写入与破坏性操作需确认' },
  { id: 'sources', label: '来源', short: '源', description: '来自现有记忆 DTO 的可追溯来源' },
  { id: 'knowledge', label: '知识', short: '知', description: '文档、分块、检索与语义索引状态' },
  { id: 'memory', label: '记忆', short: '忆', description: '复用现有 ContextWorkbench 的记忆与关系工作区' },
  { id: 'tasks', label: '任务', short: '任', description: '宿主任务与证据状态' },
  { id: 'experiments', label: '进化实验', short: '验', description: '候选比较、灰度、提升与回滚' },
  { id: 'evaluation', label: '评测', short: '评', description: '同一证据下的候选与基线回答评测' },
  { id: 'decisions', label: '通知与决定', short: '决', description: '通知、待决事项与决定历史' },
  { id: 'privacy', label: '隐私与审计', short: '审', description: '存储健康、变更审计与备份' },
  { id: 'models', label: '模型', short: '模', description: '模型网关、提供商健康与退役状态' },
  { id: 'settings', label: '设备与设置', short: '设', description: '设备清单与本地控制台偏好' },
] as const

export type OperationsPage = typeof OPERATIONS_NAVIGATION[number]['id']

export function isOperationsPage(value: string): value is OperationsPage {
  return OPERATIONS_NAVIGATION.some(item => item.id === value)
}

export function pageFromHash(hash: string): OperationsPage | null {
  const match = /^#operations\/([^?]+)/u.exec(hash)
  if (!match) return null
  const value = decodeURIComponent(match[1] ?? '')
  return isOperationsPage(value) ? value : null
}
