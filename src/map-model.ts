import type { CachePolicyConfig, CacheBehavior, DefaultCacheBehavior, DistributionConfig, Origin } from '@aws-sdk/client-cloudfront';

export interface Ttl { source: 'policy' | 'legacy' | 'unknown'; min?: number; default?: number; max?: number }
export interface MapOrigin {
  id: string;
  domainName: string;
  path: string;
  type: 's3' | 's3-website' | 'vpc' | 'custom';
  access: 'oac' | 'oai' | 'none';
  protocolPolicy?: string;
  /** Names and values may be shared secrets, so only the count is kept. */
  customHeaderCount: number;
}
export interface MapOriginGroup { id: string; memberIds: string[]; failoverStatusCodes: number[] }
export interface FunctionAssociation { event: string; arn: string }
export interface MapBehavior {
  order: number;
  isDefault: boolean;
  pathPattern: string;
  targetOriginId: string;
  viewerProtocolPolicy: string;
  allowedMethods: string[];
  cachedMethods: string[];
  compress: boolean;
  ttl: Ttl;
  cachePolicyId?: string;
  originRequestPolicyId?: string;
  responseHeadersPolicyId?: string;
  functions: FunctionAssociation[];
  signedAccess: boolean;
  realtimeLog: boolean;
}
export interface MapPolicy { kind: 'cache' | 'origin-request' | 'response-headers'; id: string; name?: string }
export interface MapFunction { arn: string; kind: 'cloudfront-function' | 'lambda-edge'; name: string }
export interface MapCustomError { errorCode: number; responseCode?: number; responsePagePath?: string; cachingMinTTL?: number }
export interface DistributionMap {
  schemaVersion: 1;
  kind: 'cloudfront-map';
  time: string;
  distributionId: string;
  etag?: string;
  enabled: boolean;
  defaultRootObject: string;
  origins: MapOrigin[];
  originGroups: MapOriginGroup[];
  behaviors: MapBehavior[];
  policies: MapPolicy[];
  functions: MapFunction[];
  customErrors: MapCustomError[];
  aliases: string[];
  certificate: { source: 'cloudfront-default' | 'acm' | 'iam' | 'none'; id?: string; minimumProtocolVersion?: string };
  waf: { webAclId?: string };
  logging: { standard: boolean; bucket?: string; prefix?: string; includeCookies: boolean };
}
export interface MapMeta { distributionId: string; time: string; etag?: string }

function normalizeOrigin(o: Origin): MapOrigin {
  const domainName = o.DomainName ?? '';
  const website = /\.s3-website[.-][a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(domainName);
  const bucket = !!o.S3OriginConfig || /\.s3[.-]([a-z0-9.-]+\.)?amazonaws\.com(\.cn)?$/.test(domainName);
  return {
    id: o.Id ?? '', domainName, path: o.OriginPath ?? '',
    type: o.VpcOriginConfig ? 'vpc' : website ? 's3-website' : bucket ? 's3' : 'custom',
    access: o.OriginAccessControlId ? 'oac' : o.S3OriginConfig?.OriginAccessIdentity ? 'oai' : 'none',
    protocolPolicy: o.CustomOriginConfig?.OriginProtocolPolicy,
    customHeaderCount: o.CustomHeaders?.Quantity ?? 0,
  };
}
function normalizeBehavior(b: CacheBehavior | DefaultCacheBehavior, order: number, isDefault: boolean, cachePolicies: ReadonlyMap<string, CachePolicyConfig | undefined>): MapBehavior {
  const policy = b.CachePolicyId ? cachePolicies.get(b.CachePolicyId) : undefined;
  const ttl: Ttl = policy ? { source: 'policy', min: policy.MinTTL, default: policy.DefaultTTL, max: policy.MaxTTL }
    : b.CachePolicyId ? { source: 'unknown' } : { source: 'legacy', min: b.MinTTL, default: b.DefaultTTL, max: b.MaxTTL };
  return {
    order, isDefault, pathPattern: 'PathPattern' in b ? b.PathPattern ?? '' : '*',
    targetOriginId: b.TargetOriginId ?? '',
    viewerProtocolPolicy: b.ViewerProtocolPolicy ?? '',
    allowedMethods: [...b.AllowedMethods?.Items ?? []].sort(),
    cachedMethods: [...b.AllowedMethods?.CachedMethods?.Items ?? []].sort(),
    compress: b.Compress ?? false,
    ttl,
    cachePolicyId: b.CachePolicyId || undefined,
    originRequestPolicyId: b.OriginRequestPolicyId || undefined,
    responseHeadersPolicyId: b.ResponseHeadersPolicyId || undefined,
    functions: [
      ...(b.FunctionAssociations?.Items ?? []).map(f => ({ event: f.EventType ?? '', arn: f.FunctionARN ?? '' })),
      ...(b.LambdaFunctionAssociations?.Items ?? []).map(f => ({ event: f.EventType ?? '', arn: f.LambdaFunctionARN ?? '' })),
    ],
    signedAccess: !!b.TrustedKeyGroups?.Enabled || !!b.TrustedSigners?.Enabled,
    realtimeLog: !!b.RealtimeLogConfigArn,
  };
}
export function functionName(arn: string): string {
  return arn.match(/:function[/:](.+)$/)?.[1] ?? arn;
}
/** Allowlist conversion: free-text comments, origin headers and the raw response are never copied. */
export function normalizeDistribution(config: DistributionConfig, cachePolicies: ReadonlyMap<string, CachePolicyConfig | undefined>, meta: MapMeta): DistributionMap {
  if (!config.DefaultCacheBehavior) throw new Error('Missing configuration');
  const listed = config.CacheBehaviors?.Items ?? [];
  const behaviors = [
    ...listed.map((b, i) => normalizeBehavior(b, i + 1, false, cachePolicies)),
    normalizeBehavior(config.DefaultCacheBehavior, listed.length + 1, true, cachePolicies),
  ];
  const policies = new Map<string, MapPolicy>();
  const functions = new Map<string, MapFunction>();
  for (const b of behaviors) {
    for (const [kind, id] of [['cache', b.cachePolicyId], ['origin-request', b.originRequestPolicyId], ['response-headers', b.responseHeadersPolicyId]] as const) {
      if (id) policies.set(`${kind}:${id}`, { kind, id, name: kind === 'cache' ? cachePolicies.get(id)?.Name : undefined });
    }
    for (const f of b.functions) functions.set(f.arn, { arn: f.arn, kind: f.arn.includes(':lambda:') ? 'lambda-edge' : 'cloudfront-function', name: functionName(f.arn) });
  }
  const cert = config.ViewerCertificate;
  return {
    schemaVersion: 1, kind: 'cloudfront-map', time: meta.time, distributionId: meta.distributionId, etag: meta.etag,
    enabled: config.Enabled ?? false,
    defaultRootObject: (config.DefaultRootObject ?? '').replace(/^\/+/, ''),
    origins: (config.Origins?.Items ?? []).map(normalizeOrigin),
    originGroups: (config.OriginGroups?.Items ?? []).map(g => ({
      id: g.Id ?? '', memberIds: (g.Members?.Items ?? []).map(m => m.OriginId ?? ''), failoverStatusCodes: [...g.FailoverCriteria?.StatusCodes?.Items ?? []],
    })),
    behaviors, policies: [...policies.values()], functions: [...functions.values()],
    customErrors: (config.CustomErrorResponses?.Items ?? []).map(e => ({
      errorCode: e.ErrorCode ?? 0, responseCode: e.ResponseCode ? Number(e.ResponseCode) : undefined,
      responsePagePath: e.ResponsePagePath || undefined, cachingMinTTL: e.ErrorCachingMinTTL,
    })),
    aliases: [...config.Aliases?.Items ?? []],
    certificate: {
      source: cert?.ACMCertificateArn ? 'acm' : cert?.IAMCertificateId ? 'iam' : cert?.CloudFrontDefaultCertificate ? 'cloudfront-default' : 'none',
      id: cert?.ACMCertificateArn || cert?.IAMCertificateId || undefined, minimumProtocolVersion: cert?.MinimumProtocolVersion,
    },
    waf: { webAclId: config.WebACLId || undefined },
    logging: { standard: config.Logging?.Enabled ?? false, bucket: config.Logging?.Bucket || undefined, prefix: config.Logging?.Prefix || undefined, includeCookies: config.Logging?.IncludeCookies ?? false },
  };
}
/** A behavior targets either one origin or an origin group (primary first). */
export function targetOrigins(map: DistributionMap, targetId: string): MapOrigin[] {
  const ids = map.originGroups.find(g => g.id === targetId)?.memberIds ?? [targetId];
  return ids.flatMap(id => map.origins.find(o => o.id === id) ?? []);
}
