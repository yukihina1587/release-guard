import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import type { DistributionConfig } from '@aws-sdk/client-cloudfront';
import { main } from '../src/cli.ts';
import { distributionMap } from '../src/cloudfront.ts';
import { diffMaps } from '../src/map-diff.ts';
import { escapeMarkdown, renderMapHtml, renderMapMarkdown, writeMap } from '../src/map-report.ts';
import { assessRisks, formatSeconds } from '../src/map-risks.ts';
import { normalizeDistribution } from '../src/map-model.ts';
import { routePath } from '../src/map-route.ts';
import { DISABLED, OPTIMIZED, mockPort, previousConfig, sampleConfig } from './support/distribution.ts';

const signal = new AbortController().signal;
const load = (edit: (config: DistributionConfig) => void = () => {}) => { const c = sampleConfig(); edit(c); return distributionMap('TEST', mockPort(c), signal); };
async function temporary(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'release-guard-map-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('map normalizes ordered behaviors, policies, functions and entry settings', async () => {
  const map = await load();
  assert.deepEqual(map.behaviors.map(b => [b.order, b.pathPattern, b.isDefault]), [[1, '/api/*', false], [2, '/assets/*', false], [3, 'media/*.jp?g', false], [4, '*', true]]);
  assert.deepEqual(map.behaviors[1]!.ttl, { source: 'legacy', min: 0, default: 3600, max: 86_400 });
  assert.deepEqual(map.behaviors[3]!.ttl, { source: 'policy', min: 1, default: 86_400, max: 31_536_000 });
  assert.deepEqual(map.origins.map(o => [o.type, o.access]), [['s3', 'oac'], ['s3', 'oai'], ['s3', 'none'], ['custom', 'none']]);
  assert.deepEqual(map.functions.map(f => [f.kind, f.name]), [['lambda-edge', 'sign-request:3'], ['cloudfront-function', 'spa-router']]);
  assert.equal(map.policies.filter(p => p.id === OPTIMIZED).length, 1);
  assert.deepEqual(map.policies.map(p => p.kind).sort(), ['cache', 'cache', 'origin-request', 'response-headers']);
  assert.equal(map.customErrors[0]!.responseCode, 200);
  assert.equal(map.certificate.source, 'acm');
  assert.equal(map.waf.webAclId, undefined);
});

test('sparse configurations are normalized without inventing values', () => {
  const base = { CallerReference: '', Comment: '', Enabled: undefined, Origins: undefined, DefaultCacheBehavior: { TargetOriginId: 'gone', ViewerProtocolPolicy: 'https-only', CachePolicyId: 'missing' } } as DistributionConfig;
  const meta = { distributionId: '', time: '' };
  const map = normalizeDistribution(base, new Map(), meta);
  assert.deepEqual(map.behaviors[0]!.ttl, { source: 'unknown' });
  assert.equal(map.certificate.source, 'none');
  const html = renderMapHtml(map);
  assert.ok(html.includes('gone（設定内に見つかりません）') && html.includes('不明'));
  assert.ok(!html.includes('#/distributions/'));
  assert.throws(() => normalizeDistribution({ ...base, DefaultCacheBehavior: undefined }, new Map(), meta));
});

test('origin types are detected from the endpoint', async () => {
  const types = async (DomainName: string, extra = {}) => (await load(c => { c.Origins!.Items = [{ Id: 'o', DomainName, ...extra }]; })).origins[0]!.type;
  assert.equal(await types('b.s3-website-us-east-1.amazonaws.com'), 's3-website');
  assert.equal(await types('b.s3-website.eu-central-1.amazonaws.com'), 's3-website');
  assert.equal(await types('b.s3.amazonaws.com'), 's3');
  assert.equal(await types('b.s3.dualstack.us-east-1.amazonaws.com'), 's3');
  assert.equal(await types('s3.example.com'), 'custom');
  assert.equal(await types('internal', { VpcOriginConfig: { VpcOriginId: 'v' } }), 'vpc');
});

test('sample configuration raises every requested danger sign', async () => {
  const ids = assessRisks(await load()).map(r => `${r.ruleId}:${r.subject}`);
  for (const id of ['ERROR_AS_HTML_200:HTTP 403', 'ERROR_AS_HTML_200:HTTP 404', 'HTML_TTL:Default (*)', 'ASSET_SHORT_CACHE:/assets/*', 'S3_WITHOUT_OAC:media-bucket', 'S3_LEGACY_OAI:web-backup', 'ORIGIN_HTTP_ONLY:api', 'VIEWER_HTTP_ALLOWED:media/*.jp?g', 'WAF_NOT_ASSOCIATED:WAF', 'LOGGING_NOT_FOUND:ログ']) assert.ok(ids.includes(id), id);
  assert.equal(ids.length, 10);
});

test('a safe configuration raises no danger signs', async () => {
  const map = await load(c => {
    c.Origins!.Items = [c.Origins!.Items![0]!];
    c.OriginGroups = undefined;
    c.CacheBehaviors!.Items = [{ PathPattern: '/assets/*', TargetOriginId: 'web-bucket', ViewerProtocolPolicy: 'https-only', CachePolicyId: OPTIMIZED }];
    c.DefaultCacheBehavior!.CachePolicyId = DISABLED;
    c.CustomErrorResponses!.Items = [{ ErrorCode: 404, ResponseCode: '404', ResponsePagePath: '/404.html' }, { ErrorCode: 500, ResponseCode: '200', ResponsePagePath: '/index.html' }];
    c.WebACLId = 'acl'; c.Logging = { Enabled: true, Bucket: 'logs.s3.amazonaws.com', Prefix: 'cf/' };
  });
  assert.deepEqual(assessRisks(map), []);
  assert.ok(renderMapHtml(map).includes('対象ルールに当てはまる設定はありません'));
});

test('assets without a dedicated behavior are judged by the behavior they reach', async () => {
  const find = async (policy: string) => assessRisks(await load(c => { c.CacheBehaviors = undefined; c.DefaultCacheBehavior!.CachePolicyId = policy; })).find(r => r.ruleId === 'ASSET_SHORT_CACHE');
  assert.equal((await find(DISABLED))?.subject, 'Default (*)');
  assert.equal(await find(OPTIMIZED), undefined);
});

test('TTL severity separates origin-dependent caching from a hard limit', async () => {
  const risks = assessRisks(await load(c => {
    Object.assign(c.CacheBehaviors!.Items![1]!, { MinTTL: 0, DefaultTTL: 0, MaxTTL: 31_536_000 });
    Object.assign(c.DefaultCacheBehavior!, { CachePolicyId: undefined, MinTTL: 0, DefaultTTL: 30, MaxTTL: 60 });
    c.Origins!.Items![0]!.DomainName = 'b.s3-website-us-east-1.amazonaws.com';
    c.CacheBehaviors!.Items![0]!.RealtimeLogConfigArn = 'arn';
  }));
  assert.equal(risks.find(r => r.ruleId === 'ASSET_SHORT_CACHE')?.severity, 'info');
  assert.equal(risks.find(r => r.ruleId === 'HTML_TTL')?.severity, 'info');
  assert.ok(risks.some(r => r.ruleId === 'S3_WEBSITE_ORIGIN'));
  assert.ok(risks.find(r => r.ruleId === 'LOGGING_NOT_FOUND')?.fact.includes('リアルタイムログ'));
  assert.deepEqual([undefined, 0, 90, 120, 7200, 86_400, 31_536_000].map(formatSeconds), ['不明', '0秒', '90秒', '2分', '2時間', '1日', '1年']);
});

test('HTML, JSON and Markdown exclude secrets and neutralize markup', async t => {
  const directory = await temporary(t);
  const attack = '</script><script>globalThis.pwned=1</script><img src=x onerror=pwned=1>';
  const map = await load(c => { c.CacheBehaviors!.Items![0]!.PathPattern = attack; c.Origins!.Items![0]!.Id = attack; c.DefaultRootObject = attack; });
  const output = await writeMap(directory, map);
  assert.deepEqual((await readdir(output)).sort(), ['map.html', 'map.json', 'map.md']);
  assert.equal((await stat(join(output, 'map.html'))).mode & 0o777, 0o600);
  for (const file of await readdir(output)) assert.ok(!(await readFile(join(output, file), 'utf8')).includes('fixture-secret'), file);
  const html = await readFile(join(output, 'map.html'), 'utf8');
  assert.equal(html.match(/<script/g)?.length, 2);
  assert.ok(!html.includes('<img'));
  assert.ok(!/(src|@import|url\()\s*=?\s*["']?https?:/.test(html));
  assert.equal(escapeMarkdown('a|b\n<i> *[x](y)'), 'a\\|b \\<i\\> \\*\\[x\\](y)');
});

test('embedded simulator runs under CSP and agrees with the server-side result', async t => {
  const directory = await temporary(t);
  const map = await load();
  const output = await writeMap(directory, map);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const problems: string[] = [];
  page.on('pageerror', e => problems.push(e.message)); page.on('console', m => problems.push(m.text()));
  page.on('request', r => { if (!r.url().startsWith('file:')) problems.push(r.url()); });
  await page.goto(pathToFileURL(join(output, 'map.html')).href);
  for (const path of ['/', '/api/orders?x=1', '/assets/a.js', '/media/x/y.jpeg', '/other', '/api%2Forders', '/%zz', '//api//x']) {
    await page.fill('#path', path);
    const expected = routePath(map.behaviors, path, map.defaultRootObject);
    assert.equal(await page.locator('#result').getAttribute('data-status'), expected.status, path);
    const rows = await page.locator('#behaviors tbody tr').evaluateAll(all => all.flatMap((r, i) => r.classList.contains('hit') ? [i] : []));
    assert.deepEqual(rows, expected.matches, path);
  }
  await page.click('[data-path="/api/orders"]');
  assert.ok((await page.innerText('#result')).includes('api.example.com/v1'));
  await page.setViewportSize({ width: 390, height: 800 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth) <= 390);
  assert.deepEqual(problems, []);
});

test('diff explains changes in words and tracks danger signs', async () => {
  const before = await distributionMap('TEST', mockPort(previousConfig()), signal), after = await load();
  const diff = diffMaps(before, after);
  assert.ok(diff.changes.includes('ビヘイビア「/assets/*」の最大TTLが「1年」から「1日」に変わりました。'));
  assert.ok(diff.changes.includes('オリジン「media-bucket」が追加されました。'));
  assert.ok(diff.newRisks.some(r => r.ruleId === 'WAF_NOT_ASSOCIATED'));
  assert.ok(!diff.changes.some(c => c.includes('優先順')));
  const reverse = diffMaps(after, before);
  assert.ok(reverse.changes.includes('オリジン「media-bucket」が削除されました。'));
  assert.ok(renderMapMarkdown(before, reverse).includes('### 解消した危険サイン'));
  assert.ok(renderMapHtml(after, diff).includes('新しく出た危険サイン'));
  const same = diffMaps(after, after);
  assert.deepEqual(same.changes, []);
  assert.ok(renderMapHtml(after, same).includes('変更はありません'));
  const reordered = diffMaps(after, await load(c => { c.CacheBehaviors!.Items!.reverse(); }));
  assert.equal(reordered.changes.length, 1);
  assert.ok(reordered.changes[0]!.includes('優先順'));
});

test('CLI map writes reports, compares with a previous map and closes the client', async t => {
  const directory = await temporary(t);
  const messages: string[] = []; let closed = 0;
  const io = { stdout: (m: string) => { messages.push(m); }, stderr: (m: string) => { messages.push(m); } };
  const port = (config = sampleConfig()) => () => ({ ...mockPort(config), close() { closed++; } });
  const args = ['map', '--distribution-id', 'TEST', '--output', directory];
  assert.equal(await main(args, {}, io, port(previousConfig())), 0);
  const previous = join(directory, (await readdir(directory))[0]!, 'map.json');
  assert.equal(await main([...args, '--previous', previous], {}, io, port()), 0);
  const latest = messages.at(-1)!.replace('CloudFront Map: ', '').trim();
  assert.ok((await readFile(join(latest, 'map.md'), 'utf8')).includes('前回からの変更'));
  const broken = join(directory, 'broken.json');
  for (const content of ['not json', '{}', JSON.stringify({ schemaVersion: 1, kind: 'cloudfront-map', distributionId: 'TEST' })]) {
    await writeFile(broken, content);
    assert.equal(await main([...args, '--previous', broken], {}, io, port()), 2);
  }
  assert.equal(await main(['map', '--distribution-id', 'OTHER', '--output', directory, '--previous', previous], {}, io, port()), 2);
  const denied = () => ({ ...mockPort(), async distribution(): Promise<never> { throw new Error('AccessDenied fixture-secret'); }, close() { closed++; } });
  assert.equal(await main(args, {}, io, denied), 2);
  assert.equal(closed, 7);
  assert.ok(!messages.join('').includes('fixture-secret'));
});

test('CLI map rejects invalid arguments before creating a client', async () => {
  const io = { stdout: () => {}, stderr: () => {} };
  const never = () => { throw new Error('client must not be created'); };
  for (const args of [['map'], ['map', '--distribution-id', '../x'], ['map', '--distribution-id', 'TEST', 'extra'], ['map', '--distribution-id', 'TEST', '--config', 'x'], ['map', '--distribution-id', 'TEST', '--', 'cmd'], ['validate', '--config', 'x', '--output', 'y']]) {
    assert.equal(await main(args, {}, io, never), 2, args.join(' '));
  }
});
