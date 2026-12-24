import type { DistributionMap, MapBehavior, MapOrigin, Ttl } from './map-model.ts';
import { targetOrigins } from './map-model.ts';

export interface RouteRule { pathPattern: string; isDefault: boolean }
export interface RouteResult { status: 'matched' | 'undetermined'; path: string; matches: number[]; notes: string[] }

// globMatch, normalizePath and routePath are embedded into the HTML report via toString().
// They must stay self-contained: no imports, no outer constants, only each other.
export function globMatch(pattern: string, path: string): boolean {
  const p = Array.from(pattern.startsWith('/') ? pattern : `/${pattern}`);
  const s = Array.from(path);
  let i = 0, j = 0, star = -1, mark = 0;
  while (j < s.length) {
    if (p[i] === '*') { star = i++; mark = j; }
    else if (i < p.length && (p[i] === '?' || p[i] === s[j])) { i++; j++; }
    else if (star >= 0) { i = star + 1; j = ++mark; }
    else return false;
  }
  while (p[i] === '*') i++;
  return i === p.length;
}
export function normalizePath(path: string): string {
  const segments = path.split('/').filter((s, i, all) => s !== '' || i === all.length - 1);
  const out: string[] = [];
  segments.forEach((s, i) => {
    if (s === '..') out.pop();
    if (s !== '.' && s !== '..') out.push(s);
    else if (i === segments.length - 1) out.push('');
  });
  return `/${out.join('/')}`;
}
/** Rules must be in CloudFront order with the default behavior last. */
export function routePath(rules: RouteRule[], input: string, defaultRootObject = ''): RouteResult {
  const notes: string[] = [];
  const raw = input.trim().replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  const pathname = raw.replace(/[?#].*$/s, '');
  if (pathname !== raw) notes.push('クエリとフラグメントは照合に使われないため除きました。');
  const withSlash = pathname.startsWith('/') ? pathname : `/${pathname}`;
  const path = normalizePath(withSlash);
  if (path !== withSlash) notes.push('連続する「/」や「.」「..」を整理してから照合しました。オリジンには元のパスが送られます。');
  const candidates = [path];
  if (/%|[^\x21-\x7e]/.test(path)) {
    try {
      const decoded = decodeURIComponent(path);
      candidates.push(normalizePath(decoded), normalizePath(encodeURI(decoded)));
    } catch {
      return { status: 'undetermined', path, matches: [], notes: [...notes, '「%」の後が正しいエンコードではないため、判定できません。'] };
    }
  }
  if (path === '/' && defaultRootObject) {
    candidates.push(`/${defaultRootObject}`);
    notes.push(`「/」へのアクセスにはDefault Root Object（${defaultRootObject}）が返ります。`);
  }
  const matches = [...new Set(candidates.map(c => rules.findIndex(r => r.isDefault || globMatch(r.pathPattern, c))))].filter(i => i >= 0).sort((a, b) => a - b);
  if (matches.length > 1) notes.push('表記の解釈によって当たるビヘイビアが変わるため、1つに断定しません。候補をすべて表示します。');
  return { status: matches.length === 1 ? 'matched' : 'undetermined', path, matches, notes };
}

export interface ResolvedRoute { behavior: MapBehavior; origins: MapOrigin[]; ttl: Ttl }
export interface Resolution { status: RouteResult['status']; path: string; notes: string[]; routes: ResolvedRoute[] }
export function resolveRoute(map: DistributionMap, input: string): Resolution {
  const { status, path, matches, notes } = routePath(map.behaviors, input, map.defaultRootObject);
  return { status, path, notes, routes: matches.map(i => {
    const behavior = map.behaviors[i]!;
    return { behavior, origins: targetOrigins(map, behavior.targetOriginId), ttl: behavior.ttl };
  }) };
}
