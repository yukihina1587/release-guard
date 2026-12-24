import type { DistributionMap, MapBehavior, MapOrigin } from './map-model.ts';
import { functionName } from './map-model.ts';
import { assessRisks, behaviorName, formatSeconds } from './map-risks.ts';
import type { Risk } from './map-risks.ts';
import { readJson } from './config.ts';
import { GuardError } from './model.ts';

export interface MapDiff { previousTime: string; changes: string[]; newRisks: Risk[]; resolvedRisks: Risk[] }
type Fields = Record<string, string>;

const yesNo = (value: boolean): string => value ? 'あり' : 'なし';
const list = (values: string[]): string => values.join(', ') || 'なし';
function originFields(o: MapOrigin): Fields {
  return { ドメイン: o.domainName, パス: o.path || 'なし', 種類: o.type, アクセス制御: o.access, 通信方式: o.protocolPolicy ?? 'なし', カスタムヘッダー数: String(o.customHeaderCount) };
}
function behaviorFields(b: MapBehavior): Fields {
  return {
    オリジン: b.targetOriginId, 閲覧者の通信: b.viewerProtocolPolicy,
    最小TTL: formatSeconds(b.ttl.min), 既定TTL: formatSeconds(b.ttl.default), 最大TTL: formatSeconds(b.ttl.max),
    圧縮: yesNo(b.compress), 許可メソッド: list(b.allowedMethods), キャッシュ対象メソッド: list(b.cachedMethods),
    エッジ関数: list(b.functions.map(f => `${f.event}=${functionName(f.arn)}`)),
    キャッシュポリシー: b.cachePolicyId ?? 'なし', オリジンリクエストポリシー: b.originRequestPolicyId ?? 'なし', レスポンスヘッダーポリシー: b.responseHeadersPolicyId ?? 'なし',
    署名付きアクセス: yesNo(b.signedAccess), リアルタイムログ: yesNo(b.realtimeLog),
  };
}
function generalFields(m: DistributionMap): Fields {
  return {
    有効状態: m.enabled ? '有効' : '無効', 'Default Root Object': m.defaultRootObject || 'なし', 代替ドメイン名: list([...m.aliases].sort()),
    証明書: [m.certificate.source, m.certificate.id, m.certificate.minimumProtocolVersion].filter(Boolean).join(' / '),
    WAF: m.waf.webAclId ?? 'なし',
    標準ログ: m.logging.standard ? `有効（${m.logging.bucket ?? ''}/${m.logging.prefix ?? ''}、Cookie記録${yesNo(m.logging.includeCookies)}）` : '無効',
  };
}
function changedFields(label: string, before: Fields, after: Fields): string[] {
  return Object.keys(after).filter(k => before[k] !== after[k]).map(k => `${label}の${k}が「${before[k]}」から「${after[k]}」に変わりました。`);
}
function changedItems<T>(kind: string, before: T[], after: T[], key: (item: T) => string, fields: (item: T) => Fields): string[] {
  const old = new Map(before.map(x => [key(x), x])), current = new Map(after.map(x => [key(x), x]));
  return [
    ...[...old.keys()].filter(k => !current.has(k)).map(k => `${kind}「${k}」が削除されました。`),
    ...[...current].flatMap(([k, item]) => {
      const previous = old.get(k);
      return previous ? changedFields(`${kind}「${k}」`, fields(previous), fields(item)) : [`${kind}「${k}」が追加されました。`];
    }),
  ];
}
export function diffMaps(before: DistributionMap, after: DistributionMap): MapDiff {
  const changes = [
    ...changedFields('ディストリビューション', generalFields(before), generalFields(after)),
    ...changedItems('オリジン', before.origins, after.origins, o => o.id, originFields),
    ...changedItems('オリジングループ', before.originGroups, after.originGroups, g => g.id, g => ({ 構成: list(g.memberIds), 切り替え条件: list(g.failoverStatusCodes.map(String)) })),
    ...changedItems('ビヘイビア', before.behaviors, after.behaviors, behaviorName, behaviorFields),
    ...changedItems('カスタムエラー', before.customErrors, after.customErrors, e => String(e.errorCode), e => ({ 応答コード: String(e.responseCode ?? '変更なし'), 応答ページ: e.responsePagePath ?? 'なし', キャッシュ時間: formatSeconds(e.cachingMinTTL) })),
  ];
  // Relative order of surviving patterns; pure additions and removals are already listed above.
  const names = (m: DistributionMap, other: DistributionMap): string[] => m.behaviors.map(behaviorName).filter(n => other.behaviors.some(b => behaviorName(b) === n));
  const oldOrder = names(before, after), newOrder = names(after, before);
  if (oldOrder.join('\n') !== newOrder.join('\n')) changes.push(`ビヘイビアの優先順が「${oldOrder.join(' → ')}」から「${newOrder.join(' → ')}」に変わりました。`);
  const key = (r: Risk): string => `${r.ruleId}\n${r.subject}`;
  const oldRisks = assessRisks(before), newRisks = assessRisks(after);
  return {
    previousTime: before.time, changes,
    newRisks: newRisks.filter(r => !oldRisks.some(o => key(o) === key(r))),
    resolvedRisks: oldRisks.filter(r => !newRisks.some(n => key(n) === key(r))),
  };
}
/** Reads a map.json written by an earlier run and compares it with the current map. */
export async function diffWithFile(path: string, current: DistributionMap): Promise<MapDiff> {
  const error = new GuardError('INVALID_PREVIOUS_MAP', '比較元のmap.jsonを読み取れません。同じディストリビューションでmapコマンドが出力したファイルを指定してください。');
  try {
    const previous = await readJson(path) as DistributionMap;
    if (previous.schemaVersion !== 1 || previous.kind !== 'cloudfront-map' || previous.distributionId !== current.distributionId) throw error;
    return diffMaps(previous, current);
  } catch { throw error; }
}
