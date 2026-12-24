import { createHash, randomUUID } from 'node:crypto';
import type { DistributionMap, MapBehavior, MapOrigin } from './map-model.ts';
import { functionName, targetOrigins } from './map-model.ts';
import { globMatch, normalizePath, routePath } from './map-route.ts';
import { assessRisks, behaviorName, docs, formatSeconds } from './map-risks.ts';
import type { Risk } from './map-risks.ts';
import type { MapDiff } from './map-diff.ts';
import { escapeHtml as e, writeFiles } from './report.ts';

const SEVERITY = { danger: '危険', warning: '注意', info: '確認' } as const;
const CERTIFICATE = { 'cloudfront-default': 'CloudFront既定の証明書', acm: 'ACM証明書', iam: 'IAM証明書', none: '証明書の指定なし' } as const;
const ACCESS = { oac: 'OAC', oai: 'OAI（旧方式）', none: 'なし' } as const;
const ORIGIN_TYPE = { s3: 'S3', 's3-website': 'S3ウェブサイト', vpc: 'VPCオリジン', custom: 'カスタム' } as const;
const LIMITATIONS = [
  '設定から読み取れる内容です。実際のリクエストは送っていないため、配信結果を保証しません。',
  'DNSの向き先、WAFのルール、証明書の期限、エッジ関数の処理内容は確認していません。関数がURLを書き換えると、オリジンに届くパスは変わります。',
];

function consoleLinks(id: string): [string, string][] {
  const base = 'https://us-east-1.console.aws.amazon.com';
  const cloudfront = `${base}/cloudfront/v4/home?region=us-east-1#`;
  // The ID is the only variable part, and only a well-formed one may enter a URL.
  const distribution: [string, string][] = /^[A-Z0-9]{1,32}$/.test(id) ? [
    ['ディストリビューション', `${cloudfront}/distributions/${id}`], ['オリジン', `${cloudfront}/distributions/${id}/origins`], ['ビヘイビア', `${cloudfront}/distributions/${id}/behaviors`],
  ] : [];
  return [...distribution, ['キャッシュポリシー', `${cloudfront}/policies/cache`], ['CloudFront Functions', `${cloudfront}/functions`],
    ['ACM証明書', `${base}/acm/home?region=us-east-1#/certificates/list`], ['WAF Web ACL', `${base}/wafv2/homev2/web-acls?region=global`]];
}
const DOC_LINKS: [string, string][] = [['ビヘイビアとパスパターン', docs.behaviors], ['キャッシュ期間', docs.expiration], ['カスタムエラー応答', docs.errors], ['S3オリジンの保護（OAC）', docs.s3], ['HTTPS', docs.https], ['WAF', docs.waf], ['標準ログ', docs.logging]];
function link(label: string, url: string): string { return `<a href="${e(url)}" target="_blank" rel="noopener noreferrer">${e(label)}</a>`; }

function originText(o: MapOrigin): string { return `${o.id}（${ORIGIN_TYPE[o.type]}: ${o.domainName}${o.path}）`; }
function targetText(map: DistributionMap, b: MapBehavior): string {
  const origins = targetOrigins(map, b.targetOriginId);
  const group = map.originGroups.some(g => g.id === b.targetOriginId);
  return origins.length ? `${group ? `グループ ${b.targetOriginId}: ` : ''}${origins.map(originText).join(' → 失敗時 ')}` : `${b.targetOriginId}（設定内に見つかりません）`;
}
function ttlText(b: MapBehavior): string {
  if (b.ttl.source === 'unknown') return '不明';
  return `最小 ${formatSeconds(b.ttl.min)} / 既定 ${formatSeconds(b.ttl.default)} / 最大 ${formatSeconds(b.ttl.max)}`;
}
function functionsText(b: MapBehavior): string { return b.functions.map(f => `${f.event}: ${functionName(f.arn)}`).join('、') || 'なし'; }
function policyText(map: DistributionMap, id: string | undefined): string {
  if (!id) return 'なし';
  const name = map.policies.find(p => p.id === id)?.name;
  return name ? `${name}（${id}）` : id;
}
function errorText(map: DistributionMap): string {
  return map.customErrors.map(c => `${c.errorCode} → ${c.responseCode ?? c.errorCode}${c.responsePagePath ? ` ${c.responsePagePath}` : ''}`).join('、') || '変換なし';
}

const width = (s: string): number => Array.from(s).reduce((n, c) => n + (c > '\u00ff' ? 2 : 1), 0);
function clip(value: string, max: number): string {
  if (width(value) <= max) return value;
  let out = '';
  for (const c of value) { if (width(out + c) > max - 1) break; out += c; }
  return `${out}…`;
}
function node(x: number, y: number, w: number, title: string, sub: string, attributes = ''): string {
  return `<g ${attributes}><title>${e(`${title}\n${sub}`)}</title><rect x="${x}" y="${y}" width="${w}" height="46" rx="8"/><text x="${x + 12}" y="${y + 20}" class="t">${e(clip(title, Math.floor((w - 24) / 7.6)))}</text><text x="${x + 12}" y="${y + 37}" class="s">${e(clip(sub, Math.floor((w - 24) / 6.4)))}</text></g>`;
}
function flowDiagram(map: DistributionMap): string {
  const row = 60, top = 44;
  const y = (index: number, count: number, rows: number): number => top + (rows - count) * row / 2 + index * row;
  const rows = Math.max(map.behaviors.length, map.origins.length, 1);
  const height = top + rows * row;
  const center = y(0, 1, rows);
  const columns = [[20, '閲覧者'], [170, 'DNS / 証明書'], [390, 'WAF'], [580, 'ビヘイビア判定（上から順）'], [900, 'オリジン']] as const;
  const line = (x1: number, y1: number, x2: number, y2: number, attributes = ''): string => `<path ${attributes} d="M${x1} ${y1 + 23}C${(x1 + x2) / 2} ${y1 + 23} ${(x1 + x2) / 2} ${y2 + 23} ${x2} ${y2 + 23}"/>`;
  const edges = [line(130, center, 170, center), line(350, center, 390, center)];
  const nodes = [
    node(20, center, 110, 'Viewer', 'ブラウザ'),
    node(170, center, 180, map.aliases[0] ?? '代替ドメインなし', `${map.aliases.length > 1 ? `他${map.aliases.length - 1}件 / ` : ''}${CERTIFICATE[map.certificate.source]}`),
    node(390, center, 150, map.waf.webAclId ? 'Web ACLあり' : 'WAFなし', map.waf.webAclId ? 'ルールは未確認' : '関連付けなし', map.waf.webAclId ? '' : 'class="off"'),
  ];
  map.behaviors.forEach((b, i) => {
    const by = y(i, map.behaviors.length, rows);
    edges.push(line(540, center, 580, by, `data-b="${i}"`));
    nodes.push(node(580, by, 260, `${b.order}. ${behaviorName(b)}`, `既定TTL ${formatSeconds(b.ttl.default)}${b.functions.length ? ' / 関数あり' : ''}`, `data-b="${i}"`));
    targetOrigins(map, b.targetOriginId).forEach((o, n) => {
      edges.push(line(840, by, 900, y(map.origins.indexOf(o), map.origins.length, rows), `data-b="${i}"${n ? ' class="failover"' : ''}`));
    });
  });
  map.origins.forEach((o, i) => {
    const users = map.behaviors.flatMap((b, n) => targetOrigins(map, b.targetOriginId).includes(o) ? [n] : []);
    nodes.push(node(900, y(i, map.origins.length, rows), 260, o.id, `${ORIGIN_TYPE[o.type]}: ${o.domainName}`, `data-b="${users.join(' ')}"`));
  });
  return `<div class="scroll"><svg id="flow" role="img" aria-label="Viewer、DNSと証明書、WAF、ビヘイビア判定、オリジンの順に進む流れ図。詳細は下の表に記載" viewBox="0 0 1180 ${height}" width="1180" height="${height}">${columns.map(([x, label]) => `<text x="${x}" y="22" class="h">${e(label)}</text>`).join('')}<g class="edges">${edges.join('')}</g><g class="nodes">${nodes.join('')}</g></svg></div>${map.originGroups.length ? '<p class="note">点線は、オリジングループの切り替え先です。</p>' : ''}`;
}
function table(headers: string[], rows: string[][], rowAttribute?: (index: number) => string): string {
  if (!rows.length) return '<p>設定なし</p>';
  return `<div class="scroll"><table><thead><tr>${headers.map(h => `<th scope="col">${e(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r, i) => `<tr ${rowAttribute?.(i) ?? ''}>${r.map(c => `<td>${e(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
function riskList(risks: Risk[]): string {
  return risks.map(r => `<article class="risk ${r.severity}"><h3><span class="badge">${SEVERITY[r.severity]}</span> ${e(r.subject)} <code>${e(r.ruleId)}</code></h3><p>${e(r.fact)}</p><p>確認: ${e(r.suggestedCheck)} ${link('公式ドキュメント', r.docUrl)}</p></article>`).join('');
}
function diffSection(diff: MapDiff | undefined): string {
  if (!diff) return '';
  const items = (values: string[]): string => `<ul>${values.map(v => `<li>${e(v)}</li>`).join('')}</ul>`;
  const risks = (title: string, values: Risk[]): string => values.length ? `<h3>${title}</h3>${items(values.map(r => `${r.subject}: ${r.fact}`))}` : '';
  return `<section id="diff"><h2>前回からの変更</h2><p>比較元: ${e(diff.previousTime)}</p>${diff.changes.length ? items(diff.changes) : '<p>比較対象の項目に変更はありません。</p>'}${risks('新しく出た危険サイン', diff.newRisks)}${risks('解消した危険サイン', diff.resolvedRisks)}</section>`;
}

// Runs in the browser. Report values arrive as JSON and are only written through textContent.
const SIMULATOR = `
const data = JSON.parse(document.getElementById('route-data').textContent);
const form = document.getElementById('simulator'), input = document.getElementById('path'), result = document.getElementById('result');
const add = (parent, tag, text) => { const node = document.createElement(tag); node.textContent = text; parent.append(node); return node; };
const simulate = () => {
  const route = routePath(data.rules, input.value, data.defaultRootObject);
  result.replaceChildren();
  result.dataset.status = route.status;
  add(result, 'p', (route.status === 'matched' ? '判定: ' : '断定できません: ') + route.path);
  for (const note of route.notes) add(result, 'p', note).className = 'note';
  for (const index of route.matches) {
    const list = add(result, 'dl', '');
    for (const [label, value] of data.details[index]) { add(list, 'dt', label); add(list, 'dd', value); }
  }
  for (const node of document.querySelectorAll('[data-b]')) node.classList.toggle('hit', node.dataset.b.split(' ').some(i => i !== '' && route.matches.includes(Number(i))));
};
form.addEventListener('submit', event => { event.preventDefault(); simulate(); });
input.addEventListener('input', simulate);
for (const button of form.querySelectorAll('[data-path]')) button.addEventListener('click', () => { input.value = button.dataset.path; simulate(); });
simulate();
`;
const STYLE = 'body{font:16px/1.6 system-ui;background:#f5f7fa;color:#172033;max-width:1220px;margin:40px auto;padding:20px}article,section{background:white;border:1px solid #dbe1eb;border-radius:8px;padding:20px;margin:16px 0}h2{margin-top:0}h3{margin:0 0 8px;font-size:16px}table{border-collapse:collapse;width:100%;font-size:14px}td,th{text-align:left;vertical-align:top;padding:10px;border-bottom:1px solid #ddd;min-width:80px;overflow-wrap:anywhere}th{white-space:nowrap}#behaviors td:nth-child(3){min-width:260px}#behaviors td:nth-child(4),#behaviors td:nth-child(7){min-width:150px}.scroll{overflow-x:auto}.note{color:#526078;font-size:14px}a{color:#0b5cad}.risk{border-left:6px solid #7b8aa3;padding:14px 20px}.risk p{margin:4px 0}.danger{border-left-color:#c0362c}.warning{border-left-color:#b87400}.badge{border:1px solid currentColor;border-radius:4px;padding:1px 8px;font-size:13px}code{font-size:12px;color:#526078}svg rect{fill:#fff;stroke:#8fa0ba}svg .t{font:600 14px system-ui;fill:#172033}svg .s{font:12px system-ui;fill:#526078}svg .h{font:600 13px system-ui;fill:#526078}svg .off rect{stroke-dasharray:4 4}.edges path{fill:none;stroke:#b4c0d3;stroke-width:1.5}.edges .failover{stroke-dasharray:5 4}.edges .hit{stroke:#0b5cad;stroke-width:3}.nodes .hit rect{fill:#e5f0fc;stroke:#0b5cad;stroke-width:2}tr.hit{background:#e5f0fc}input{font:inherit;padding:8px;width:min(460px,90%);border:1px solid #8fa0ba;border-radius:6px}button{font:inherit;font-size:14px;padding:6px 12px;margin:8px 6px 0 0;border:1px solid #8fa0ba;border-radius:6px;background:#fff;cursor:pointer}dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 16px;border-top:1px solid #ddd;padding-top:12px}dt{color:#526078}dd{margin:0;overflow-wrap:anywhere}';

export function renderMapHtml(map: DistributionMap, diff?: MapDiff): string {
  const risks = assessRisks(map);
  const details = map.behaviors.map(b => [
    ['ビヘイビア', `${b.order}. ${behaviorName(b)}`], ['オリジン', targetText(map, b)], ['TTL', ttlText(b)], ['閲覧者の通信', b.viewerProtocolPolicy],
    ['許可メソッド', b.allowedMethods.join(', ') || '不明'], ['関数', functionsText(b)], ['エラー時の変換', errorText(map)],
  ]);
  const data = JSON.stringify({ rules: map.behaviors.map(({ pathPattern, isDefault }) => ({ pathPattern, isDefault })), defaultRootObject: map.defaultRootObject, details }).replaceAll('<', '\\u003c');
  const script = `${[globMatch, normalizePath, routePath].map(String).join('\n')}\n${SIMULATOR}`;
  const hash = createHash('sha256').update(script).digest('base64');
  const samples = ['/', '/index.html', '/assets/index-abc123.js', '/api/orders'];
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'"><title>CloudFront Map ${e(map.distributionId)}</title><style>${STYLE}</style>
<h1>CloudFront Map</h1><p>${e(map.distributionId)} / ${map.enabled ? '有効' : '無効'} / 取得 ${e(map.time)}</p><p class="note">読み取り専用のレポートです。変更はAWSコンソールまたはIaCで行ってください。</p>
<section id="flow-section"><h2>リクエストの流れ</h2>${flowDiagram(map)}</section>
<section><h2>パス判定シミュレーター</h2><form id="simulator"><label for="path">パスまたはURL</label><br><input id="path" value="/" autocomplete="off" spellcheck="false"> <button>判定</button><br>${samples.map(p => `<button type="button" data-path="${e(p)}">${e(p)}</button>`).join('')}</form><div id="result" aria-live="polite"></div><noscript><p>シミュレーターにはJavaScriptが必要です。下の表は、上から順に最初に一致した行が使われます。</p></noscript></section>
<section id="risks"><h2>危険サイン（${risks.length}件）</h2>${riskList(risks) || '<p>対象ルールに当てはまる設定はありません。</p>'}</section>
${diffSection(diff)}
<section id="behaviors"><h2>ビヘイビア</h2>${table(['優先順', 'PathPattern', 'オリジン', 'TTL', '圧縮', '許可メソッド', '関数', '閲覧者の通信', 'キャッシュポリシー', 'オリジンリクエストポリシー', 'レスポンスヘッダーポリシー', '署名付きアクセス'],
    map.behaviors.map(b => [String(b.order), behaviorName(b), targetText(map, b), ttlText(b), b.compress ? 'あり' : 'なし', b.allowedMethods.join(', ') || '不明', functionsText(b), b.viewerProtocolPolicy, policyText(map, b.cachePolicyId), policyText(map, b.originRequestPolicyId), policyText(map, b.responseHeadersPolicyId), b.signedAccess ? '必要' : '不要']), i => `data-b="${i}"`)}</section>
<section><h2>オリジン</h2>${table(['ID', '種類', 'ドメイン', 'パス', 'アクセス制御', '通信方式', 'カスタムヘッダー'], map.origins.map(o => [o.id, ORIGIN_TYPE[o.type], o.domainName, o.path || 'なし', ACCESS[o.access], o.protocolPolicy ?? '対象外', `${o.customHeaderCount}件（内容は保存しません）`]))}</section>
<section><h2>カスタムエラー応答</h2>${table(['元のコード', '返すコード', 'ページ', 'キャッシュ時間'], map.customErrors.map(c => [String(c.errorCode), String(c.responseCode ?? c.errorCode), c.responsePagePath ?? 'なし', formatSeconds(c.cachingMinTTL)]))}</section>
<section><h2>配信の入口とログ</h2>${table(['項目', '設定'], [['代替ドメイン名', map.aliases.join(', ') || 'なし'], ['証明書', [CERTIFICATE[map.certificate.source], map.certificate.id, map.certificate.minimumProtocolVersion].filter(Boolean).join(' / ')], ['WAF', map.waf.webAclId ?? 'なし'], ['Default Root Object', map.defaultRootObject || 'なし'], ['標準ログ（レガシー）', map.logging.standard ? `${map.logging.bucket ?? ''}/${map.logging.prefix ?? ''}` : '無効'], ...map.functions.map(f => [f.kind === 'lambda-edge' ? 'Lambda@Edge' : 'CloudFront Functions', f.arn])])}</section>
<section><h2>リンク</h2><p>AWSコンソール: ${consoleLinks(map.distributionId).map(([l, u]) => link(l, u)).join(' / ')}</p><p>公式ドキュメント: ${DOC_LINKS.map(([l, u]) => link(l, u)).join(' / ')}</p></section>
<section><h2>このレポートの範囲</h2><ul>${LIMITATIONS.map(l => `<li>${e(l)}</li>`).join('')}</ul></section>
<script type="application/json" id="route-data">${data}</script><script>${script}</script></html>`;
}

/** Keeps configuration values literal inside Markdown, including table cells. */
export function escapeMarkdown(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/[\\`*_{}[\]<>#|~&!]/g, '\\$&');
}
export function renderMapMarkdown(map: DistributionMap, diff?: MapDiff): string {
  const m = escapeMarkdown;
  const bullets = (values: string[], empty: string): string => values.length ? values.map(v => `- ${m(v)}`).join('\n') : empty;
  const risk = (r: Risk): string => `${SEVERITY[r.severity]} / ${r.subject}: ${r.fact}`;
  const parts = [`# CloudFront Map ${m(map.distributionId)}`, `取得: ${m(map.time)}`];
  if (diff) {
    parts.push('## 前回からの変更', `比較元: ${m(diff.previousTime)}`, bullets(diff.changes, '比較対象の項目に変更はありません。'));
    if (diff.newRisks.length) parts.push('### 新しく出た危険サイン', bullets(diff.newRisks.map(risk), ''));
    if (diff.resolvedRisks.length) parts.push('### 解消した危険サイン', bullets(diff.resolvedRisks.map(risk), ''));
  }
  parts.push('## 危険サイン', bullets(assessRisks(map).map(risk), '対象ルールに当てはまる設定はありません。'), '## ビヘイビア',
    ['| 優先順 | PathPattern | オリジン | TTL | 関数 |', '|---|---|---|---|---|', ...map.behaviors.map(b => `| ${[String(b.order), behaviorName(b), targetText(map, b), ttlText(b), functionsText(b)].map(m).join(' | ')} |`)].join('\n'),
    '## このレポートの範囲', bullets(LIMITATIONS, ''));
  return `${parts.join('\n\n')}\n`;
}
export async function writeMap(directory: string, map: DistributionMap, diff?: MapDiff): Promise<string> {
  return writeFiles(directory, `cloudfront-map-${randomUUID()}`, {
    'map.json': JSON.stringify(map, null, 2), 'map.html': renderMapHtml(map, diff), 'map.md': renderMapMarkdown(map, diff),
  });
}
