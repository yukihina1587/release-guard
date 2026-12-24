import { CloudFrontClient, GetDistributionConfigCommand, GetCachePolicyCommand } from '@aws-sdk/client-cloudfront';
import type { CachePolicyConfig, DistributionConfig, GetDistributionConfigCommandOutput, GetCachePolicyCommandOutput } from '@aws-sdk/client-cloudfront';
import type { LoadedConfig, Snapshot } from './model.ts';
import { GuardError } from './model.ts';
import { normalizeDistribution } from './map-model.ts';
import type { DistributionMap } from './map-model.ts';

export interface CloudFrontPort {
  distribution(id: string, signal: AbortSignal): Promise<GetDistributionConfigCommandOutput>;
  policy(id: string, signal: AbortSignal): Promise<GetCachePolicyCommandOutput>;
  close(): void;
}
export function awsPort(): CloudFrontPort {
  const client = new CloudFrontClient({ region: 'us-east-1', maxAttempts: 2 });
  return {
    distribution: (id, signal) => client.send(new GetDistributionConfigCommand({ Id: id }), { abortSignal: signal }),
    policy: (id, signal) => client.send(new GetCachePolicyCommand({ Id: id }), { abortSignal: signal }),
    close: () => client.destroy(),
  };
}
interface Fetched { config: DistributionConfig; etag?: string; cachePolicies: Map<string, CachePolicyConfig | undefined> }
async function fetchConfig(id: string, port: CloudFrontPort, signal: AbortSignal): Promise<Fetched> {
  const response = await port.distribution(id, signal);
  const config = response.DistributionConfig;
  if (!config?.DefaultCacheBehavior) throw new Error('Missing configuration');
  const cachePolicies: Fetched['cachePolicies'] = new Map();
  for (const b of [...config.CacheBehaviors?.Items ?? [], config.DefaultCacheBehavior]) {
    if (b.CachePolicyId && !cachePolicies.has(b.CachePolicyId)) {
      cachePolicies.set(b.CachePolicyId, (await port.policy(b.CachePolicyId, signal)).CachePolicy?.CachePolicyConfig);
    }
  }
  return { config, etag: response.ETag, cachePolicies };
}
function unavailable(): GuardError {
  return new GuardError('CLOUDFRONT_UNAVAILABLE', 'CloudFront設定を参照できません。権限とディストリビューションを確認してください。');
}
export async function snapshot(loaded: LoadedConfig, port: CloudFrontPort, signal: AbortSignal): Promise<Snapshot> {
  try {
    const { config, etag, cachePolicies } = await fetchConfig(loaded.distributionId!, port, signal);
    const behaviors = [...config.CacheBehaviors?.Items ?? [], config.DefaultCacheBehavior!].map(b => ({
      pathPattern: 'PathPattern' in b ? b.PathPattern as string : '*',
      minTTL: b.CachePolicyId ? cachePolicies.get(b.CachePolicyId)?.MinTTL : b.MinTTL,
      edgeFunction: (b.FunctionAssociations?.Quantity ?? 0) + (b.LambdaFunctionAssociations?.Quantity ?? 0) > 0,
    }));
    return { time: new Date().toISOString(), etag, behaviors, htmlErrorResponse: config.CustomErrorResponses?.Items?.some(e => e.ResponseCode === '200' && !!e.ResponsePagePath?.endsWith('.html')) ?? false };
  } catch { throw unavailable(); }
}
export async function distributionMap(id: string, port: CloudFrontPort, signal: AbortSignal): Promise<DistributionMap> {
  try {
    const { config, etag, cachePolicies } = await fetchConfig(id, port, signal);
    return normalizeDistribution(config, cachePolicies, { distributionId: id, etag, time: new Date().toISOString() });
  } catch { throw unavailable(); }
}
