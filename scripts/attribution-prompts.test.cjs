// Checks maintained standalone prompts, not obsolete inline copies or agent reliability.
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { loadPrompt, resolvePrompt, route, url } = require('./focused-prompt-contract.cjs');
const root = join(__dirname, '..');
const read = file => readFileSync(join(root, file), 'utf8');
const catalog = JSON.parse(read('attribution-tags.json'));
const names = ['attribution', 'tagging-helper', 'base-dimensions', 'per-call-features'];
test('the dimension table matches the catalog exactly, including names and kinds', () => {
  const guide = read('concepts/tags-dimensions-segments.mdx');
  const rows = [...guide.matchAll(/^\| ([^|]+) \| `([\w-]+)` \| (Standard|Optional|Observed) \|/gm)];
  const dimensions = rows.map(([, name, unique_id, kind]) => ({ name, unique_id, kind: kind.toLowerCase() }));
  assert.deepEqual(dimensions, catalog);
  assert.equal(new Set(catalog.map(tag => tag.unique_id)).size, catalog.length);
  assert.equal(catalog.filter(tag => tag.kind === 'standard').length, 6);
  assert.match(guide, /All 11 dimensions below are built in/);
  assert.match(guide, /\| Environment \| `env` \| Standard \| [^|]+ \| `Production` \|/);
  assert.match(guide, /already sends `production`, preserve that exact value/);
  const example = JSON.parse(guide.match(/-H 'x-hicap-tags: (\{.+\})'/)[1]);
  assert.equal(example.env, 'Production');
  for (const { unique_id } of catalog) assert.match(unique_id, /^[a-z][a-z0-9_]{0,63}$/);
});
test('attribution prompts use catalog IDs for tags and names for display', () => {
  for (const name of names) {
    const prompt = loadPrompt(root, name);
    const pairs = [...prompt.matchAll(/^  ([A-Za-z ]+) \/ (\w+) = /gm)];
    assert.deepEqual(pairs.map(([, label, id]) => [label, id]),
      catalog.map(({ name, unique_id }) => [name, unique_id]), name);
    assert.match(prompt, /Send only the unique_id as the JSON key/);
  }
  for (const name of ['configure-client', 'identity', 'business-outcomes']) {
    assert.match(loadPrompt(root, name), /display Name.*unique_id/, name);
  }
});
test('OTLP uses tag IDs on inference spans and service.name for Harness', () => {
  const guide = read('analytics/external-applications.mdx');
  const rows = [...guide.matchAll(/^\| (Standard|Optional|Observed) \| ([^|]+) \| (.+)$/gm)];
  const spanTagIds = rows.filter(row => row[3].includes('hicap.tag.'))
    .flatMap(row => [...row[2].matchAll(/`(\w+)`/g)].map(match => match[1]));
  assert.deepEqual(spanTagIds, catalog.map(tag => tag.unique_id).filter(id => id !== 'harness'));
  assert.match(guide, /\| Observed \| `harness` \| Resource attribute `service\.name`/);
  const body = JSON.parse(guide.match(/-d '([\s\S]*?)'/)[1]);
  const resource = body.resourceSpans[0];
  const span = resource.scopeSpans[0].spans[0];
  const attributes = Object.fromEntries(span.attributes.map(({ key, value }) => [key, value.stringValue]));
  assert.ok(resource.resource.attributes.some(({ key }) => key === 'service.name'));
  assert.equal(attributes['gen_ai.operation.name'], 'chat');
  assert.equal(attributes['hicap.tag.env'], 'Production');
  assert.equal(attributes['hicap.tag.operation'], 'rewrite-question');
  for (const key of Object.keys(attributes).filter(key => key.startsWith('hicap.tag.'))) {
    assert.ok(spanTagIds.includes(key.slice('hicap.tag.'.length)), key);
    assert.ok(attributes[key]);
  }
});
test('gateway header examples use flat string maps keyed by dimension ID', () => {
  const spec = JSON.parse(read('openapi.json'));
  const headers = Object.values(spec.paths).flatMap(path => Object.values(path))
    .flatMap(method => method.parameters ?? []).filter(p => p.name === 'x-hicap-tags');
  assert.ok(headers.length > 0);
  for (const header of headers) {
    assert.equal(header.in, 'header');
    assert.match(header.description, /unique_id/);
    for (const [id, value] of Object.entries(JSON.parse(header.example))) {
      assert.ok(catalog.some(tag => tag.unique_id === id), id);
      assert.equal(typeof value, 'string');
    }
  }
});
for (const name of names) {
  const text = readFileSync(join(root, 'onboarding-prompts', `${name}.mdx`), 'utf8');
  const compact = loadPrompt(root, name).replace(/\s+/g, ' ');
  test(`${name}: dimensions, caller identity, negative control and evidence levels`, () => {
    assert.equal((text.match(/^````/gm) || []).length, 2);
    for (const term of ['https://api.hicap.ai/v1', 'api-key', 'HICAP_API_KEY', 'x-hicap-tags', 'agent', 'env', 'system', 'feature', 'domain', 'operation =', 'originating application workflow', 'not from the emitted tags', 'swapping two callers', 'negative control', 'fail-closed', 'Current-state report requirements:', 'source configured', 'fresh live response verified', 'recorded Hicap attribution verified', 'agent_type', 'agent_id']) assert.ok(compact.includes(term), `${name}: missing ${term}`);
    assert.match(compact, /preserv.*existing reports|preserv.*existing.*notes/i);
  });
}
test('focused prompt resolution fails closed for missing prerequisites', () => {
  const prompt = `\`\`\`\`text wrap title="Implementation prompt"\n${url}\nIf it is unavailable, stop and report the missing prerequisite\n\`\`\`\``;
  const contract = '````text wrap title="Focused attribution contract v1"\nshared\n````';
  const nav = { navigation: { tabs: [{ groups: [{ pages: [route] }] }] } };
  const reader = (p) => p === `${route}.mdx` ? contract : prompt;
  assert.match(resolvePrompt('tagging-helper', reader, nav), /shared/);
  assert.throws(() => resolvePrompt('tagging-helper', () => prompt.replace(url, ''), nav), /missing required shared contract/);
  assert.throws(() => resolvePrompt('tagging-helper', () => prompt.replace('If it is unavailable, stop and report the missing prerequisite', ''), nav), /fail-closed instruction/);
  assert.throws(() => resolvePrompt('tagging-helper', p => { if (p === `${route}.mdx`) throw new Error('missing file'); return prompt; }, nav), /missing file/);
  assert.throws(() => resolvePrompt('tagging-helper', p => p === `${route}.mdx` ? '' : prompt, nav), /instruction block is missing/);
  assert.throws(() => resolvePrompt('tagging-helper', reader, { navigation: { tabs: [] } }), /not registered/);
});
test('guide links resolve and includes operation in six-dimension baseline', () => {
  const guide = readFileSync(join(root, 'concepts/implement-attribution-with-an-agent.mdx'), 'utf8');
  assert.match(guide, /six.*dimensions/);
  assert.match(guide, /operation/);
  for (const [, target] of guide.matchAll(/(?:\]\(|href=")(\/[^\s)"#]+)/g)) assert.ok(existsSync(join(root, target.startsWith("/images/") ? target.slice(1) : `${target.slice(1)}.mdx`)), target);
});
