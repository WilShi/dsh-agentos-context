/** Deterministic, conservative extraction for automatic capture without a model. */

const NOISE = new Set([
  'a','ok','okay','yes','y','no','sure','done','continue','proceed','go ahead','thanks','thank you',
  'hello','hi','hey','good','great','nice','got it','understood','looks good','lgtm','next','retry',
  'please continue','go','run','test','fix it','do it','start','execute','confirm',
  '好','好的','好呀','好吧','继续','请继续','接着继续','是','是的','对','对的','嗯','嗯嗯','收到',
  '谢谢','谢谢你','感谢','你好','您好','在吗','开始','可以','行','没问题','明白','明白了','知道了',
  '同意','确认','下一步','重试','执行','运行','继续吧','去吧','做吧','好的继续'
]);

const CJK_OR_WORD = /[\p{L}\p{N}]/u;
const REMEMBER = /^(?:(?:请)?记住|请记住|remember(?: that)?|note that)\s*[:：,，]?\s*/iu;

function cleanSegment(value) {
  return String(value ?? '')
    .replace(/^\s*(?:[-*•]|\d+[.)、])\s*/u, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function concise(value) {
  const text = cleanSegment(value);
  if (text.length <= 180) return text;
  const cut = text.slice(0, 177);
  const boundary = Math.max(cut.lastIndexOf('，'), cut.lastIndexOf(','), cut.lastIndexOf(' '));
  return (boundary >= 100 ? cut.slice(0, boundary) : cut).trim() + '…';
}

/** Stable content key shared by capture and service-side exact deduplication. */
export function normalizeKey(value) {
  return cleanSegment(value)
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/^[「『"'“”]+|[」』"'“”]+$/gu, '')
    .replace(/[\p{P}\p{S}\s]+/gu, ' ')
    .replace(/([\u3400-\u9fff\u3040-\u30ff])\s+|\s+(?=[\u3400-\u9fff\u3040-\u30ff])/gu, '$1')
    .trim();
}

function isNoise(text) {
  const key = normalizeKey(text);
  if (!key || !CJK_OR_WORD.test(key) || key.length <= 1) return true;
  if (NOISE.has(key)) return true;
  if (/^(?:\/?(?:continue|retry|run|go|next)|继续|重试|下一步)(?:\s+(?:it|this|任务|一下))?$/u.test(key)) return true;
  if (/^(?:请)?(?:开始|执行|运行|继续|确认)(?:吧|一下|即可)?$/u.test(key)) return true;
  return false;
}

function entry(content, kind, layer, importance) {
  const text = concise(content);
  if (!text || isNoise(text)) return null;
  return { content: text, kind, layer, importance, normalizeKey: normalizeKey(text) };
}

function classify(segment) {
  let text = cleanSegment(segment);
  if (!text || isNoise(text) || text.length < 3) return null;

  const remembered = text.match(REMEMBER);
  if (remembered) text = cleanSegment(text.slice(remembered[0].length));
  if (!text || isNoise(text) || text.length < 3) return null;

  // Explicit transient state is the only working-memory fallback.
  if (/(?:我|我们)?(?:现在|目前|当前)(?:正在|在做|处理|排查|关注)|暂时(?:使用|采用|先)|today i am working on|currently (?:working|debugging|investigating)|for now\b/iu.test(text)) {
    return entry(text, 'note', 'working', .35);
  }

  if (/(?:已经|已)(?:完成|修复|实现|发布|部署|验证)|(?:完成了|修复了|测试通过|构建通过|部署成功|发布成功|失败了)|\b(?:completed|finished|fixed|implemented|deployed|released|tests? (?:are )?passing|build (?:is )?passing)\b/iu.test(text)) {
    return entry(text, 'outcome', 'episodic', .6);
  }

  if (/(?:我|我们)(?:计划|打算|准备)|(?:计划|打算)(?:在|于|下周|明天|后续)|\b(?:i|we)(?:'re| are)? planning to|\b(?:i|we) plan to|\b(?:i|we) intend to\b/iu.test(text)) {
    return entry(text, 'plan', 'episodic', .55);
  }

  if (/(?:我|我们)(?:决定|已决定)|(?:决定|确定)(?:采用|使用|选择|将|把)|\b(?:we|i|user|users?)(?:\s+have|'ve)?\s+decided\b|\bwe chose\b|\blet's use\b/iu.test(text)) {
    return entry(text, 'decision', 'semantic', .8);
  }

  if (/(?:我|用户)?(?:喜欢|偏好|更喜欢|习惯于|希望(?:以后|始终)|以后(?:都|请)|回复(?:请|要)(?:保持|使用))|(?:\b(?:i|we|user|users?)\s+(?:prefer|prefers|like|likes|would rather|love|loves)\b)|(?:\bmy preference is\b)/iu.test(text)) {
    return entry(text, 'preference', 'semantic', .75);
  }

  const durableConstraint = /(?:永远|始终|一律|所有|任何|项目|团队|我们|发布|提交|代码|测试|依赖|配置|上线|生产|必须|不得|不能|严禁|务必)|\b(?:always|never|must|required|forbidden|do not|don't)\b/iu.test(text);
  const immediateInstruction = (/^(?:请|请只|只需要|你需要|你不要|不要|别|必须|需要)\s*/u.test(text) || /^(?:please\s+)?(?:you\s+)?(?:must|need to|fix|implement|run|check|read|update|modify|create|delete)\b/iu.test(text)) && !/(?:永远|始终|以后|一律|项目|团队|我们)|\b(?:always|never|project|team)\b/iu.test(text);
  if (durableConstraint && !immediateInstruction && !/^(?:请)?(?:修复|实现|运行|执行|检查|阅读|查看|修改|创建|新增|删除)/u.test(text)) {
    if (/(?:必须|不得|不能|严禁|务必|只能|需要|要求|约束|不要|别)|\b(?:always|never|must|required|forbidden|do not|don't)\b/iu.test(text)) {
      return entry(text, 'constraint', 'semantic', .8);
    }
  }

  // First-person/project facts are explicit enough to avoid summarizing arbitrary tasks into facts.
  if (/(?:^我叫|^我是|^我来自|^我住在|^我在.+工作|^我的.+是|^我负责|^我使用)|(?:^项目(?:名称)?(?:是|叫|使用|采用|基于)|^我们(?:使用|采用|基于|拥有|支持))|\b(?:i am|i'm|i live in|i work (?:at|for)|i am from|i'm from|my [^,.!?]{1,60} is|my name is|user is|user lives|user works|we use|our project (?:is|uses))\b/iu.test(text)) {
    return entry(text, 'fact', 'semantic', .7);
  }

  // Explicit remember commands may carry a durable fact without another cue.
  if (remembered && !/^(?:请|修复|实现|运行|执行|检查|阅读|查看|修改|创建|新增|删除)/u.test(text)) {
    return entry(text, 'fact', 'semantic', .7);
  }
  return null;
}

/**
 * Extract at most six source-faithful memories. Unstructured prompts and task
 * instructions return []; no model or host API is guessed or invoked.
 */
export function extractFallbackMemories(text, options = {}) {
  if (typeof text !== 'string') return [];
  const source = text.trim();
  if (!source || isNoise(source)) return [];
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(12, options.limit)) : 6;
  const segments = source
    .split(/(?:\r?\n)+|(?<=[。！？!?；;])\s*|(?<=[.!?])\s+/u)
    .map(cleanSegment)
    .filter(Boolean);
  const output = [];
  const seen = new Set();
  for (const segment of segments) {
    const item = classify(segment);
    if (!item || seen.has(item.normalizeKey)) continue;
    seen.add(item.normalizeKey);
    output.push(item);
    if (output.length >= limit) break;
  }
  return output;
}

export const extractFallback = extractFallbackMemories;
const ONTOLOGY_NAMES = [
  { type: 'Project', pattern: /agentOS context|dsh-[a-z0-9-]+|gods-eye-view|dsh-memory-engine|@[a-z0-9_-]+\/[a-z0-9_-]+/giu },
  { type: 'Service', pattern: /PostgreSQL|SQLite|OpenAI|DeepSeek|Kimi|TencentDB|MemOS|Transformers\.js|BM25|RRF/giu },
];
export function extractFallbackOntology(value) {
  const text = String(value ?? '');
  const entities = [], byName = new Map();
  for (const { type, pattern } of ONTOLOGY_NAMES) {
    for (const match of text.matchAll(pattern)) {
      const name = match[0];
      if (byName.has(name.toLocaleLowerCase())) continue;
      const entity = { name, type, aliases: [] };
      byName.set(name.toLocaleLowerCase(), entity);
      entities.push(entity);
    }
  }
  const relations = [];
  const normalized = text.toLocaleLowerCase();
  for (const subject of entities) for (const object of entities) {
    if (subject === object) continue;
    for (const separator of [' depends on ', ' 依赖 ', ' 使用 ', ' 属于 ']) {
      const candidate = subject.name + separator + object.name;
      if (normalized.includes(candidate.toLocaleLowerCase())) { relations.push({ subject: subject.name, predicate: 'depends_on', object: object.name, quote: candidate }); break; }
    }
    if (relations.length >= 4) break;
  }
  return { entities: entities.slice(0, 8), relations };
}
export function isNoiseMemoryText(value) { return isNoise(value); }
export function isRolePromptText(value) {
  const text = cleanSegment(value);
  return /^你是.*(?:团队|teammate|设计师|server-dev)/iu.test(text)
    || /^你是.*(?:研究型|实现型|Agent|agent)/iu.test(text);
}
export function isLowValueMemoryText(value) { return isNoise(value) || isRolePromptText(value); }
