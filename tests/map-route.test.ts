import test from 'node:test';
import assert from 'node:assert/strict';
import { globMatch, normalizePath, resolveRoute, routePath } from '../src/map-route.ts';
import { distributionMap } from '../src/cloudfront.ts';
import { mockPort } from './support/distribution.ts';

const rules = (...patterns: string[]) => [...patterns.map(pathPattern => ({ pathPattern, isDefault: false })), { pathPattern: '*', isDefault: true }];

for (const [pattern, path, expected] of [
  ['/assets/*', '/assets/a.js', true], ['/assets/*', '/assets/', true], ['/assets/*', '/assets', false], ['/assets/*', '/x/assets/a.js', false],
  ['assets/*', '/assets/a.js', true], ['*.jpg', '/a/b/c.jpg', true], ['*.jpg', '/LOGO.JPG', false], ['/a*.jpg', '/abra/cadabra/magic.jpg', true],
  ['/a?.js', '/ab.js', true], ['/a?.js', '/a.js', false], ['/a?.js', '/abc.js', false], ['/a?c', '/a/c', true], ['/a?', '/a😀', true],
  ['/a.js', '/axjs', false], ['/a+(b)$', '/a+(b)$', true], ['/*a*b', '/xaxxbxb', true], ['/*a*b', '/xaxxbxc', false],
  ['/a**', '/a', true], ['*', '/', true], ['', '/', true], ['/exact', '/exact', true], ['/exact', '/exact/', false], ['/a/*?', '/a/', false],
] as const) test(`glob ${pattern} ${expected ? 'matches' : 'rejects'} ${path}`, () => { assert.equal(globMatch(pattern, path), expected); });

test('many wildcards do not cause exponential matching', () => {
  const started = performance.now();
  assert.equal(globMatch('*a'.repeat(120) + 'b', '/' + 'a'.repeat(5000)), false);
  assert.ok(performance.now() - started < 2000);
});

test('paths are normalized without losing the trailing slash', () => {
  for (const [input, expected] of [['/', '/'], ['//a///b', '/a/b'], ['/a/', '/a/'], ['/a/./b', '/a/b'], ['/a/b/..', '/a/'], ['/a/../../b', '/b'], ['/..', '/'], ['/a/.', '/a/'], ['/a/..b', '/a/..b']] as const) {
    assert.equal(normalizePath(input), expected, input);
  }
});

test('first match wins, then the default behavior', () => {
  assert.deepEqual(routePath(rules('/a/b*', '/a*'), '/a/b?c=1').matches, [0]);
  assert.deepEqual(routePath(rules('/a/b*', '/a*'), '/a/b/..?c=1').matches, [1]); // AWS documentation example
  assert.deepEqual(routePath(rules('/a*', '/a/b*'), '/a/b').matches, [0]);
  assert.deepEqual(routePath(rules('/a*'), '/z').matches, [1]);
  assert.deepEqual(routePath([], '/z'), { status: 'undetermined', path: '/z', matches: [], notes: [] });
});

test('URLs, queries, fragments and missing slashes are accepted', () => {
  for (const input of ['https://app.example.com/a/x?token=1#top', ' /a/x ', 'a/x', '/a/x#/other']) {
    const r = routePath(rules('/a/*'), input);
    assert.equal(r.path, '/a/x'); assert.equal(r.status, 'matched'); assert.deepEqual(r.matches, [0]);
  }
  assert.equal(routePath(rules(), 'https://app.example.com').path, '/');
  assert.equal(routePath(rules(), '').path, '/');
  assert.equal(routePath(rules('/a'), '//a').notes.length, 1);
});

test('encoded paths are resolved only when every reading agrees', () => {
  assert.deepEqual(routePath(rules('/docs/*'), '/docs/%E6%97%A5%E6%9C%AC').matches, [0]);
  assert.equal(routePath(rules('/docs/*'), '/docs/日本').status, 'matched');
  const slash = routePath(rules('/a/b'), '/a%2Fb');
  assert.equal(slash.status, 'undetermined'); assert.deepEqual(slash.matches, [0, 1]);
  const broken = routePath(rules('/a/*'), '/a/%zz');
  assert.equal(broken.status, 'undetermined'); assert.deepEqual(broken.matches, []); assert.equal(broken.notes.length, 1);
});

test('root requests take the default root object into account', () => {
  assert.equal(routePath(rules('/x'), '/', 'index.html').status, 'matched');
  const r = routePath(rules('*.html'), '/', 'index.html');
  assert.equal(r.status, 'undetermined'); assert.deepEqual(r.matches, [0, 1]);
  assert.equal(routePath(rules('*.html'), '/').status, 'matched');
});

test('resolved routes carry behavior, origins and TTL', async () => {
  const map = await distributionMap('TEST', mockPort(), new AbortController().signal);
  const api = resolveRoute(map, '/api/orders').routes[0]!;
  assert.equal(api.behavior.pathPattern, '/api/*'); assert.deepEqual(api.origins.map(o => o.id), ['api']); assert.equal(api.ttl.max, 0);
  assert.deepEqual(resolveRoute(map, '/unknown').routes[0]!.origins.map(o => o.id), ['web-bucket', 'web-backup']);
});
