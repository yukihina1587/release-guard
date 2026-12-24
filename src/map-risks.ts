import type { DistributionMap, MapBehavior } from './map-model.ts';
import { resolveRoute } from './map-route.ts';

export interface Risk {
  ruleId: string;
  severity: 'danger' | 'warning' | 'info';
  subject: string;
  fact: string;
  suggestedCheck: string;
  docUrl: string;
}
const DOCS = 'https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/';
export const docs = {
  behaviors: `${DOCS}DownloadDistValuesCacheBehavior.html`,
  expiration: `${DOCS}Expiration.html`,
  errors: `${DOCS}GeneratingCustomErrorResponses.html`,
  s3: `${DOCS}private-content-restricting-access-to-s3.html`,
  https: `${DOCS}using-https.html`,
  waf: `${DOCS}distribution-web-awswaf.html`,
  logging: `${DOCS}standard-logging.html`,
} as const;

const MINUTE = 60, HOUR = 3600, DAY = 86_400;
const LONG_CACHE = 30 * DAY;

export function formatSeconds(value: number | undefined): string {
  if (value === undefined) return '不明';
  for (const [size, unit] of [[365 * DAY, '年'], [DAY, '日'], [HOUR, '時間'], [MINUTE, '分']] as const) {
    if (value >= size && value % size === 0) return `${value / size}${unit}`;
  }
  return `${value}秒`;
}
export function behaviorName(b: MapBehavior): string { return b.isDefault ? 'Default (*)' : b.pathPattern; }
function servesHtml(b: MapBehavior): boolean { return b.isDefault || /(^\/?\*?|\.html?|\/)$/.test(b.pathPattern); }
function servesHashedAssets(b: MapBehavior): boolean {
  return !b.isDefault && (/(^|\/)(assets|static|_next|_astro|_nuxt|build|dist|js|css|chunks)\//.test(b.pathPattern) || /\.(m?js|css|woff2?)$/.test(b.pathPattern));
}

function ttlRisks(map: DistributionMap): Risk[] {
  const risks: Risk[] = [];
  for (const b of map.behaviors.filter(servesHtml)) {
    const { min = 0, default: fallback = 0 } = b.ttl;
    if (min <= 0 && fallback <= 0) continue;
    const facts = [];
    if (min > 0) facts.push(`最小TTLが${formatSeconds(min)}のため、オリジンがno-cacheを返してもその間はキャッシュされます。`);
    if (fallback > 0) facts.push(`オリジンがCache-Controlを付けない場合、${formatSeconds(Math.max(min, fallback))}キャッシュされます。`);
    risks.push({ ruleId: 'HTML_TTL', severity: min >= MINUTE || fallback >= HOUR ? 'warning' : 'info', subject: behaviorName(b),
      fact: `HTMLを返す可能性があるビヘイビアです。${facts.join('')}`,
      suggestedCheck: 'HTMLにはno-cache等を付け、最小TTLを0にするとデプロイ後の切り替わりが早くなります。', docUrl: docs.expiration });
  }
  const assets = map.behaviors.filter(servesHashedAssets);
  const dedicated = assets.length > 0;
  // Without a dedicated behavior, judge the one that a typical hashed asset would reach.
  const targets = dedicated ? assets : resolveRoute(map, '/assets/index-abc123.js').routes.map(r => r.behavior);
  for (const b of targets) {
    const { min = 0, default: fallback, max } = b.ttl;
    const capped = max !== undefined && max < LONG_CACHE;
    const shortDefault = fallback !== undefined && Math.max(min, fallback) < DAY;
    if (!capped && !shortDefault) continue;
    risks.push({ ruleId: 'ASSET_SHORT_CACHE', severity: capped ? 'warning' : 'info', subject: behaviorName(b),
      fact: `${dedicated ? '' : '/assets/* などハッシュ付き資産専用のビヘイビアが見つからず、この設定が使われます。'}${capped
        ? `最大TTLが${formatSeconds(max)}のため、オリジンが長いmax-ageを返してもエッジでは長期キャッシュされません。`
        : `既定TTLが${formatSeconds(fallback)}のため、長期キャッシュはオリジンのCache-Control次第です。`}`,
      suggestedCheck: 'ファイル名にハッシュが付く資産なら、長いTTLとimmutableの利用を検討してください。', docUrl: docs.expiration });
  }
  return risks;
}

/** Static configuration signs only; none of them proves that a request actually failed. */
export function assessRisks(map: DistributionMap): Risk[] {
  const risks: Risk[] = [];
  for (const e of map.customErrors) {
    if (![403, 404].includes(e.errorCode) || e.responseCode !== 200 || !/\.html?$/i.test(e.responsePagePath ?? '')) continue;
    risks.push({ ruleId: 'ERROR_AS_HTML_200', severity: 'danger', subject: `HTTP ${e.errorCode}`,
      fact: `${e.errorCode}を200と${e.responsePagePath}に置き換えています。消えたJSやCSSの要求にも、成功扱いでHTMLが返ります。`,
      suggestedCheck: '旧版アセットを残すか、SPAの画面遷移だけをエッジ関数で書き換える方法を検討してください。', docUrl: docs.errors });
  }
  risks.push(...ttlRisks(map));
  for (const o of map.origins) {
    if (o.type === 's3' && o.access === 'none') {
      risks.push({ ruleId: 'S3_WITHOUT_OAC', severity: 'danger', subject: o.id, fact: 'S3オリジンにOACがありません。バケットが公開され、CloudFrontを通らず直接読める構成の可能性があります。',
        suggestedCheck: 'OACを設定し、バケットポリシーとパブリックアクセスブロックを確認してください。', docUrl: docs.s3 });
    } else if (o.type === 's3' && o.access === 'oai') {
      risks.push({ ruleId: 'S3_LEGACY_OAI', severity: 'info', subject: o.id, fact: 'S3オリジンが旧方式のOAIを使っています。',
        suggestedCheck: 'AWSはOACへの移行を推奨しています。', docUrl: docs.s3 });
    } else if (o.type === 's3-website') {
      risks.push({ ruleId: 'S3_WEBSITE_ORIGIN', severity: 'warning', subject: o.id, fact: 'S3のウェブサイトエンドポイントを使っています。OACを設定できず、オリジンとの通信はHTTPです。',
        suggestedCheck: 'S3のRESTエンドポイントとOACの組み合わせに変えられるか確認してください。', docUrl: docs.s3 });
    } else if (o.protocolPolicy === 'http-only') {
      risks.push({ ruleId: 'ORIGIN_HTTP_ONLY', severity: 'warning', subject: o.id, fact: 'CloudFrontからオリジンへの通信がHTTPのみです。',
        suggestedCheck: 'オリジンがHTTPSに対応しているか確認してください。', docUrl: docs.https });
    }
  }
  for (const b of map.behaviors.filter(b => b.viewerProtocolPolicy === 'allow-all')) {
    risks.push({ ruleId: 'VIEWER_HTTP_ALLOWED', severity: 'warning', subject: behaviorName(b), fact: '暗号化されないHTTPでのアクセスを許可しています。',
      suggestedCheck: 'redirect-to-httpsまたはhttps-onlyを検討してください。', docUrl: docs.https });
  }
  if (!map.waf.webAclId) risks.push({ ruleId: 'WAF_NOT_ASSOCIATED', severity: 'warning', subject: 'WAF', fact: 'Web ACLが関連付けられていません。',
    suggestedCheck: '公開範囲と用途に照らして、WAFが必要か確認してください。', docUrl: docs.waf });
  if (!map.logging.standard) risks.push({ ruleId: 'LOGGING_NOT_FOUND', severity: 'info', subject: 'ログ',
    fact: `標準ログ（レガシー）が無効です。${map.behaviors.some(b => b.realtimeLog) ? 'リアルタイムログは一部のビヘイビアで有効です。' : ''}標準ログv2は別のAPIで管理されるため、このレポートでは有無を確認していません。`,
    suggestedCheck: 'コンソールのLoggingタブで、v2を含めてログの出力先を確認してください。', docUrl: docs.logging });
  const rank = { danger: 0, warning: 1, info: 2 };
  return risks.sort((a, b) => rank[a.severity] - rank[b.severity]);
}
