import type { EvidenceIssue, ValidationResult } from './effect.ts';

export const DAG_SCHEMA_VERSION = 'evidence-dag/v2.3';
export const STAGE_GATES = ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6'] as const;

export interface EvidenceDag {
  schema_version: typeof DAG_SCHEMA_VERSION;
  tasks: Record<string, string[]>;
  milestones: Record<string, string[]>;
  invariants: Record<string, unknown>;
  gates: Record<string, { requires: string[] }>;
}

export const REQUIRED_EDGES: ReadonlyArray<readonly [string, string]> = [
  ...(['P0-010', 'P0-011'].flatMap(child => ['P0-003', 'P0-004'].map(parent => [parent, child] as const))),
  ...(['P4-417', 'P4-418'].flatMap(child => ['P4-410', 'P4-403', 'P4-404', 'P4-408'].map(parent => [parent, child] as const))),
  ...(['P5-504', 'P5-510', 'P5-512'].flatMap(child => ['P5-501', 'P5-502', 'P5-505', 'P5-509'].map(parent => [parent, child] as const))),
  ['P1-110', 'P1-112'], ['P1-110', 'P1-113'],
  ['P1-115', 'P5-513'], ['P1-114.M2', 'P6-601'],
  ['P3-311', 'P1-114B'], ['P1-114B', 'P1-114.M2'],
];

export const P6_614_REQUIRED = [
  'P0-013', 'P2-217', 'P3-316', 'P4-415', 'P4-416', 'P4-417', 'P4-418',
  'P5-511', 'P5-513', 'P6-601', 'P6-602', 'P6-603', 'P6-604', 'P6-605',
  'P6-606', 'P6-607', 'P6-608', 'P6-609', 'P6-610', 'P6-611', 'P6-612', 'P6-613',
] as const;

function result(issues: EvidenceIssue[]): ValidationResult { return { valid: issues.length === 0, issues }; }
function add(issues: EvidenceIssue[], code: string, path: string, message: string): void { issues.push({ code, path, message }); }
function isObject(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }

interface YamlLine { indent: number; text: string; number: number }

function splitInline(source: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote = '';
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (escaped) { escaped = false; continue; }
    if (char === '\\' && quote === '"') { escaped = true; continue; }
    if (quote) { if (char === quote) quote = ''; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === ',') { parts.push(source.slice(start, index).trim()); start = index + 1; }
  }
  if (quote) throw new Error('unterminated quoted scalar');
  parts.push(source.slice(start).trim());
  return parts.filter(Boolean);
}

function parseScalar(source: string): unknown {
  const text = source.trim();
  if (text === '[]') return [];
  if (text.startsWith('[') || text.endsWith(']')) {
    if (!(text.startsWith('[') && text.endsWith(']'))) throw new Error('malformed inline array: ' + text);
    return splitInline(text.slice(1, -1)).map(parseScalar);
  }
  if (text.startsWith('"')) {
    const parsed = JSON.parse(text);
    if (typeof parsed !== 'string') throw new Error('expected a quoted string');
    return parsed;
  }
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null') return null;
  if (/^-?(?:0|[1-9]\d*)$/.test(text)) return Number(text);
  return text;
}

function parseYamlSubset(source: string): unknown {
  const lines: YamlLine[] = [];
  source.replace(/\r\n?/g, '\n').split('\n').forEach((raw, index) => {
    if (!raw.trim() || raw.trimStart().startsWith('#')) return;
    if (raw.includes('\t')) throw new Error('line ' + (index + 1) + ': tabs are not supported');
    const indent = raw.length - raw.trimStart().length;
    if (indent % 2 !== 0) throw new Error('line ' + (index + 1) + ': indentation must use pairs of spaces');
    lines.push({ indent, text: raw.trim(), number: index + 1 });
  });
  if (lines.length === 0) throw new Error('empty YAML input');

  function block(start: number, indent: number): [unknown, number] {
    const arrayMode = lines[start].text === '-' || lines[start].text.startsWith('- ');
    const array: unknown[] = [];
    const object: Record<string, unknown> = {};
    let index = start;
    while (index < lines.length) {
      const line = lines[index];
      if (line.indent < indent) break;
      if (line.indent > indent) throw new Error('line ' + line.number + ': unexpected indentation');
      if (arrayMode) {
        if (!(line.text === '-' || line.text.startsWith('- '))) break;
        const rest = line.text.slice(1).trim();
        if (rest) { array.push(parseScalar(rest)); index += 1; continue; }
        if (!lines[index + 1] || lines[index + 1].indent <= indent) { array.push(null); index += 1; continue; }
        const [value, next] = block(index + 1, lines[index + 1].indent);
        array.push(value); index = next; continue;
      }
      const match = /^([^:]+):(?:\s*(.*))?$/.exec(line.text);
      if (!match) throw new Error('line ' + line.number + ': expected a mapping entry');
      const key = match[1].trim();
      if (!key || Object.hasOwn(object, key)) throw new Error('line ' + line.number + ': duplicate or empty key ' + key);
      const rest = (match[2] ?? '').trim();
      if (rest) { object[key] = parseScalar(rest); index += 1; continue; }
      if (!lines[index + 1] || lines[index + 1].indent <= indent) { object[key] = null; index += 1; continue; }
      const [value, next] = block(index + 1, lines[index + 1].indent);
      object[key] = value; index = next;
    }
    return [arrayMode ? array : object, index];
  }

  const [value, next] = block(0, lines[0].indent);
  if (next !== lines.length) throw new Error('line ' + lines[next].number + ': could not parse YAML block');
  return value;
}

export function parseEvidenceDag(source: string | EvidenceDag): EvidenceDag {
  if (typeof source !== 'string') return source;
  const trimmed = source.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed) as EvidenceDag;
  const fenced = [...source.matchAll(/~~~yaml[^\n]*\n([\s\S]*?)\n~~~/g)].map(match => match[1]).find(block => block.includes('schema_version: evidence-dag/v2.3'));
  return parseYamlSubset(fenced ?? source) as EvidenceDag;
}

function shape(value: unknown, issues: EvidenceIssue[]): value is EvidenceDag {
  if (!isObject(value)) { add(issues, 'dag.schema', '$', 'DAG must be an object'); return false; }
  for (const field of ['schema_version', 'tasks', 'milestones', 'invariants', 'gates']) if (!Object.hasOwn(value, field)) add(issues, 'dag.required', '$.' + field, 'missing DAG field');
  for (const field of Object.keys(value)) if (!['schema_version', 'tasks', 'milestones', 'invariants', 'gates'].includes(field)) add(issues, 'dag.unknown_field', '$.' + field, 'unknown DAG field');
  if (value.schema_version !== DAG_SCHEMA_VERSION) add(issues, 'dag.version', '$.schema_version', 'expected evidence-dag/v2.3');
  if (!isObject(value.invariants)) add(issues, 'dag.schema', '$.invariants', 'invariants must be an object');
  for (const section of ['tasks', 'milestones'] as const) {
    const nodes = value[section];
    if (!isObject(nodes)) { add(issues, 'dag.schema', '$.' + section, 'expected a node mapping'); continue; }
    for (const [id, dependencies] of Object.entries(nodes)) {
      const pattern = section === 'tasks' ? /^P[0-6]-\d{3}B?$/ : /^P[0-6]-\d{3}B?\.M\d+$/;
      if (!pattern.test(id)) add(issues, 'dag.node_id', '$.' + section + '.' + id, 'invalid stable node ID');
      if (!Array.isArray(dependencies) || dependencies.some(dep => typeof dep !== 'string')) add(issues, 'dag.dependencies', '$.' + section + '.' + id, 'dependencies must be a string array');
      else if (new Set(dependencies).size !== dependencies.length) add(issues, 'dag.duplicate_dependency', '$.' + section + '.' + id, 'duplicate dependency');
    }
  }
  if (isObject(value.tasks) && isObject(value.milestones)) for (const id of Object.keys(value.milestones)) if (Object.hasOwn(value.tasks, id)) add(issues, 'dag.duplicate_node', '$.milestones.' + id, 'task and milestone IDs must be disjoint');
  if (!isObject(value.gates)) add(issues, 'dag.schema', '$.gates', 'gates must be an object');
  else {
    for (const gate of STAGE_GATES) if (!Object.hasOwn(value.gates, gate)) add(issues, 'dag.gate_missing', '$.gates.' + gate, 'missing stage gate');
    for (const [gate, definition] of Object.entries(value.gates)) {
      if (!/^G[0-6]$/.test(gate)) add(issues, 'namespace.stage_gate', '$.gates.' + gate, 'stage gates use ^G[0-6]$');
      if (!isObject(definition) || !Array.isArray(definition.requires) || definition.requires.some(dep => typeof dep !== 'string')) add(issues, 'dag.gate_requires', '$.gates.' + gate + '.requires', 'gate requires must be a string array');
      else if (new Set(definition.requires).size !== definition.requires.length) add(issues, 'dag.duplicate_dependency', '$.gates.' + gate + '.requires', 'duplicate gate requirement');
    }
  }
  return issues.length === 0;
}

function dependenciesOf(dag: EvidenceDag, node: string): string[] {
  return dag.tasks[node] ?? dag.milestones[node] ?? dag.gates[node]?.requires ?? [];
}

export function validateDag(value: unknown): ValidationResult {
  const issues: EvidenceIssue[] = [];
  if (!shape(value, issues)) return result(issues);
  const dag = value;
  const nodes = new Set([...Object.keys(dag.tasks), ...Object.keys(dag.milestones)]);
  const gates = new Set(Object.keys(dag.gates));
  const known = new Set([...nodes, ...gates]);
  for (const owner of known) for (const dependency of dependenciesOf(dag, owner)) {
    if (!known.has(dependency)) add(issues, 'dag.dangling', '$.' + owner, 'dangling reference: ' + owner + ' -> ' + dependency);
    if (nodes.has(owner) && gates.has(dependency)) add(issues, 'dag.task_depends_gate', '$.' + owner, 'tasks and milestones cannot depend on stage gates');
  }

  const state = new Map<string, number>();
  function visit(node: string, path: string[]): void {
    if (state.get(node) === 1) { add(issues, 'dag.cycle', '$.' + node, 'dependency cycle: ' + [...path, node].join(' -> ')); return; }
    if (state.get(node) === 2) return;
    state.set(node, 1);
    for (const dependency of dependenciesOf(dag, node)) if (known.has(dependency)) visit(dependency, [...path, node]);
    state.set(node, 2);
  }
  for (const node of known) visit(node, []);

  for (const [parent, child] of REQUIRED_EDGES) {
    const childDependencies = dag.tasks[child] ?? dag.milestones[child];
    if (!childDependencies || !childDependencies.includes(parent)) add(issues, 'dag.required_edge', '$.' + child, 'missing required edge: ' + parent + ' -> ' + child);
  }
  const milestoneRules: Record<string, string[]> = { 'P1-114.M1': ['P1-114'], 'P1-114.M2': ['P1-114B'] };
  for (const [milestone, expected] of Object.entries(milestoneRules)) {
    const actual = dag.milestones[milestone];
    if (!actual || actual.length !== expected.length || expected.some(dep => !actual.includes(dep))) add(issues, 'dag.milestone_dependency', '$.milestones.' + milestone, milestone + ' must depend exactly on ' + expected.join(', '));
  }
  for (const parent of ['P1-114.M1', 'P3-311']) if (!dag.tasks['P1-114B']?.includes(parent)) add(issues, 'dag.protected_b_path', '$.tasks.P1-114B', 'P1-114B requires ' + parent + '; a direct M2 edge is not a substitute');
  for (const dependency of P6_614_REQUIRED) if (!dag.tasks['P6-614']?.includes(dependency)) add(issues, 'dag.review_too_early', '$.tasks.P6-614', 'P6-614 must consume ' + dependency);

  const nodeClosureCache = new Map<string, Set<string>>();
  function nodeClosure(node: string, visiting = new Set<string>()): Set<string> {
    if (nodeClosureCache.has(node)) return new Set(nodeClosureCache.get(node));
    const output = new Set<string>([node]);
    if (visiting.has(node)) return output;
    visiting.add(node);
    for (const dependency of dependenciesOf(dag, node)) if (nodes.has(dependency)) for (const ancestor of nodeClosure(dependency, visiting)) output.add(ancestor);
    visiting.delete(node);
    nodeClosureCache.set(node, output);
    return new Set(output);
  }
  function gateExpansion(gate: string, visiting = new Set<string>()): Set<string> {
    const output = new Set<string>();
    if (visiting.has(gate)) return output;
    visiting.add(gate);
    for (const requirement of dag.gates[gate]?.requires ?? []) {
      if (nodes.has(requirement)) for (const node of nodeClosure(requirement)) output.add(node);
      else if (gates.has(requirement)) for (const node of gateExpansion(requirement, visiting)) output.add(node);
    }
    visiting.delete(gate);
    return output;
  }

  for (let index = 0; index < STAGE_GATES.length; index += 1) {
    const gate = STAGE_GATES[index];
    const requires = dag.gates[gate].requires;
    if (index > 0 && !requires.includes(STAGE_GATES[index - 1])) add(issues, 'gate.previous', '$.gates.' + gate + '.requires', gate + ' must explicitly consume ' + STAGE_GATES[index - 1]);
    const allowed = new Set(requires.filter(requirement => nodes.has(requirement)));
    for (const requirement of requires) if (gates.has(requirement)) for (const node of gateExpansion(requirement)) allowed.add(node);
    for (const requirement of requires) if (nodes.has(requirement)) {
      for (const ancestor of nodeClosure(requirement)) if (ancestor !== requirement && !allowed.has(ancestor)) add(issues, 'gate.transitive_missing', '$.gates.' + gate + '.requires', gate + ' missing transitive prerequisite ' + ancestor + ' for ' + requirement);
    }
  }
  const finalConsumption = gateExpansion('G6');
  for (const node of nodes) if (!finalConsumption.has(node)) add(issues, 'gate.all_nodes_consumed', '$.gates.G6.requires', 'G6 does not transitively consume ' + node);
  for (const [gate, required] of [['G1', ['P1-114', 'P1-114.M1']], ['G3', ['P1-114B', 'P1-114.M2', 'P5-501', 'P5-502']]] as const) {
    for (const requirement of required) if (!dag.gates[gate].requires.includes(requirement)) add(issues, 'gate.dual_consumption', '$.gates.' + gate + '.requires', gate + ' must explicitly consume ' + requirement);
  }
  return result(issues);
}

export function validatePlanConsistency(dag: EvidenceDag, sourceText: string): ValidationResult {
  const issues: EvidenceIssue[] = [];
  const tableTasks = new Set([...sourceText.matchAll(/^\|\s*(P[0-6]-\d{3}B?)\s*\|/gm)].map(match => match[1]));
  const yamlTasks = new Set(Object.keys(dag.tasks));
  for (const id of tableTasks) if (!yamlTasks.has(id)) add(issues, 'plan.task_missing_yaml', '$.tasks.' + id, 'task table entry is absent from YAML');
  for (const id of yamlTasks) if (!tableTasks.has(id)) add(issues, 'plan.task_missing_table', '$.tasks.' + id, 'YAML task is absent from task tables');
  const negativeIds = new Set([...sourceText.matchAll(/^\|\s*(NEG-\d{2})\s*\|/gm)].map(match => match[1]));
  for (let index = 1; index <= 19; index += 1) {
    const id = 'NEG-' + String(index).padStart(2, '0');
    if (!negativeIds.has(id)) add(issues, 'plan.negative_vector_missing', '$.' + id, 'required negative test vector was removed');
  }
  function gateSection(stage: number): string {
    const expression = new RegExp('\\*\\*P' + stage + ' 出口门 G' + stage + '\\*\\*([\\s\\S]*?)(?=\\n---|\\n## )');
    return expression.exec(sourceText)?.[1] ?? '';
  }
  const g1 = gateSection(1);
  if (!/P1-114 任务及 P1-114\.M1/.test(g1)) add(issues, 'plan.g1_text', 'implementation-plan.G1', 'textual G1 must consume both P1-114 and P1-114.M1');
  const g3 = gateSection(3);
  if (!/P1-114B 任务及 P1-114\.M2/.test(g3)) add(issues, 'plan.g3_text', 'implementation-plan.G3', 'textual G3 must consume both P1-114B and P1-114.M2');
  for (const task of ['P5-501', 'P5-502']) if (!g3.includes(task)) add(issues, 'plan.g3_text_required', 'implementation-plan.G3', 'textual G3 must explicitly contain ' + task);
  return result(issues);
}
