import type { DistributionConfig } from '@aws-sdk/client-cloudfront';
import type { CloudFrontPort } from '../../src/cloudfront.ts';

export const OPTIMIZED = '658327ea-f89d-4fab-a63d-7e88639e58f6';
export const DISABLED = '4135ea2d-6df8-44a3-9df3-4b5a84be39ad';
const policies: Record<string, { Name: string; MinTTL: number; DefaultTTL: number; MaxTTL: number }> = {
  [OPTIMIZED]: { Name: 'Managed-CachingOptimized', MinTTL: 1, DefaultTTL: 86_400, MaxTTL: 31_536_000 },
  [DISABLED]: { Name: 'Managed-CachingDisabled', MinTTL: 0, DefaultTTL: 0, MaxTTL: 0 },
};
const methods = (...items: ('GET' | 'HEAD' | 'OPTIONS' | 'PUT' | 'POST' | 'PATCH' | 'DELETE')[]) => ({ Quantity: items.length, Items: items, CachedMethods: { Quantity: 2, Items: ['HEAD' as const, 'GET' as const] } });

/** Fictional SPA distribution. "fixture-secret" marks values that must never reach an output file. */
export function sampleConfig(): DistributionConfig {
  return {
    CallerReference: 'fixture-secret', Comment: 'fixture-secret', Enabled: true, DefaultRootObject: 'index.html',
    Aliases: { Quantity: 2, Items: ['app.example.com', 'www.example.com'] },
    Origins: { Quantity: 4, Items: [
      { Id: 'web-bucket', DomainName: 'example-web.s3.ap-northeast-1.amazonaws.com', S3OriginConfig: { OriginAccessIdentity: '' }, OriginAccessControlId: 'E2EXAMPLEOAC' },
      { Id: 'web-backup', DomainName: 'example-backup.s3.us-west-2.amazonaws.com', S3OriginConfig: { OriginAccessIdentity: 'origin-access-identity/cloudfront/EEXAMPLEOAI' } },
      { Id: 'media-bucket', DomainName: 'example-media.s3.ap-northeast-1.amazonaws.com', S3OriginConfig: { OriginAccessIdentity: '' } },
      { Id: 'api', DomainName: 'api.example.com', OriginPath: '/v1', CustomOriginConfig: { HTTPPort: 80, HTTPSPort: 443, OriginProtocolPolicy: 'http-only' }, CustomHeaders: { Quantity: 1, Items: [{ HeaderName: 'x-origin-verify', HeaderValue: 'fixture-secret' }] } },
    ] },
    OriginGroups: { Quantity: 1, Items: [{ Id: 'web-group', FailoverCriteria: { StatusCodes: { Quantity: 2, Items: [500, 503] } }, Members: { Quantity: 2, Items: [{ OriginId: 'web-bucket' }, { OriginId: 'web-backup' }] } }] },
    CacheBehaviors: { Quantity: 3, Items: [
      { PathPattern: '/api/*', TargetOriginId: 'api', ViewerProtocolPolicy: 'https-only', CachePolicyId: DISABLED, OriginRequestPolicyId: 'example-origin-request-policy', AllowedMethods: methods('HEAD', 'DELETE', 'POST', 'GET', 'OPTIONS', 'PUT', 'PATCH'),
        LambdaFunctionAssociations: { Quantity: 1, Items: [{ EventType: 'origin-request', LambdaFunctionARN: 'arn:aws:lambda:us-east-1:123456789012:function:sign-request:3' }] } },
      { PathPattern: '/assets/*', TargetOriginId: 'web-bucket', ViewerProtocolPolicy: 'redirect-to-https', Compress: true, AllowedMethods: methods('GET', 'HEAD'), ForwardedValues: { QueryString: false, Cookies: { Forward: 'none' } }, MinTTL: 0, DefaultTTL: 3600, MaxTTL: 86_400 },
      { PathPattern: 'media/*.jp?g', TargetOriginId: 'media-bucket', ViewerProtocolPolicy: 'allow-all', CachePolicyId: OPTIMIZED, AllowedMethods: methods('GET', 'HEAD') },
    ] },
    DefaultCacheBehavior: { TargetOriginId: 'web-group', ViewerProtocolPolicy: 'redirect-to-https', Compress: true, CachePolicyId: OPTIMIZED, ResponseHeadersPolicyId: 'example-response-headers-policy', AllowedMethods: methods('GET', 'HEAD'),
      FunctionAssociations: { Quantity: 1, Items: [{ EventType: 'viewer-request', FunctionARN: 'arn:aws:cloudfront::123456789012:function/spa-router' }] } },
    CustomErrorResponses: { Quantity: 2, Items: [
      { ErrorCode: 403, ResponseCode: '200', ResponsePagePath: '/index.html', ErrorCachingMinTTL: 10 },
      { ErrorCode: 404, ResponseCode: '200', ResponsePagePath: '/index.html', ErrorCachingMinTTL: 10 },
    ] },
    ViewerCertificate: { ACMCertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000', MinimumProtocolVersion: 'TLSv1.2_2021', SSLSupportMethod: 'sni-only' },
    WebACLId: '', Logging: { Enabled: false, IncludeCookies: false, Bucket: '', Prefix: '' },
  };
}
/** The same distribution before a fictional change, used to show the diff. */
export function previousConfig(): DistributionConfig {
  const config = sampleConfig();
  config.CacheBehaviors!.Items!.splice(2, 1);
  config.Origins!.Items!.splice(2, 1);
  config.CacheBehaviors!.Items![1]!.MaxTTL = 31_536_000;
  config.WebACLId = 'arn:aws:wafv2:us-east-1:123456789012:global/webacl/example/00000000-0000-0000-0000-000000000000';
  return config;
}
export function mockPort(config: DistributionConfig = sampleConfig()): CloudFrontPort {
  return {
    async distribution() { return { $metadata: {}, ETag: 'EXAMPLEETAG', DistributionConfig: config }; },
    async policy(id) { return { $metadata: {}, CachePolicy: { Id: id, LastModifiedTime: new Date(0), CachePolicyConfig: policies[id] } }; },
    close() {},
  };
}
