import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveMentalModels } from '../src/context/mental-models.js';

function mem(id, content, kind, extra = {}) { return { id, content, kind, lifecycle: 'active', importance: 0.6, recordedAt: 1000, ...extra }; }

test('groups active memories by kind into living standing documents', () => {
  const memories = [
    mem('m1', '用户偏好简洁直接的回答。', 'preference'),
    mem('m2', '用户偏好深色模式与紧凑布局。', 'preference'),
    mem('m3', '项目 Aurora 周五发布。', 'fact'),
  ];
  const models = deriveMentalModels(memories);
  assert.equal(models.length, 1);
  assert.equal(models[0].topic, '用户偏好');
  assert.equal(models[0].evidenceCount, 2);
  assert.deepEqual(models[0].evidence, ['m1', 'm2']);
  assert.ok(models[0].summary.includes('简洁'));
  assert.equal(models[0].living, true);
  assert.ok(models[0].revision.length === 16);
});

test('requires minimum evidence and ignores non-active', () => {
  const memories = [mem('m1', '单独偏好。', 'preference'), { ...mem('m2', '已停用。', 'preference'), lifecycle: 'retired' }];
  assert.equal(deriveMentalModels(memories).length, 0);
});

test('revision changes when source memories change (living document)', () => {
  const a = deriveMentalModels([mem('m1', '偏好A。', 'preference'), mem('m2', '偏好B。', 'preference')]);
  const b = deriveMentalModels([mem('m1', '偏好A。', 'preference'), mem('m2', '偏好B改。', 'preference')]);
  assert.notEqual(a[0].revision, b[0].revision);
  const c = deriveMentalModels([mem('m1', '偏好A。', 'preference'), mem('m2', '偏好B。', 'preference')]);
  assert.equal(a[0].revision, c[0].revision);
});

test('entity-based grouping takes precedence over kind', () => {
  const memories = [
    mem('m1', 'Aurora 周五发布。', 'fact', { entityIds: ['e1'], metadata: { entityName: 'Aurora' } }),
    mem('m2', 'Aurora 回滚由运维负责。', 'fact', { entityIds: ['e1'] }),
    mem('m3', '其他项目事实。', 'fact', { entityIds: ['e2'] }),
  ];
  const models = deriveMentalModels(memories);
  assert.equal(models.length, 1);
  assert.equal(models[0].topic, 'Aurora');
  assert.equal(models[0].evidenceCount, 2);
});

test('sorts by evidence count and respects limit', () => {
  const memories = [
    mem('p1', '偏好1。', 'preference'), mem('p2', '偏好2。', 'preference'), mem('p3', '偏好3。', 'preference'),
    mem('f1', '事实1。', 'fact'), mem('f2', '事实2。', 'fact'),
  ];
  const models = deriveMentalModels(memories, { limit: 1 });
  assert.equal(models.length, 1);
  assert.equal(models[0].evidenceCount, 3);
});

test('empty input yields no models', () => {
  assert.deepEqual(deriveMentalModels([]), []);
  assert.deepEqual(deriveMentalModels(null), []);
});
