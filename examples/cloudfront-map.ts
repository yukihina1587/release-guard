import { join, resolve } from 'node:path';
import { distributionMap } from '../src/cloudfront.ts';
import { diffMaps } from '../src/map-diff.ts';
import { writeMap } from '../src/map-report.ts';
import { mockPort, previousConfig } from '../tests/support/distribution.ts';

// Fictional configuration through the real conversion path; AWS is never contacted.
const { signal } = new AbortController();
const previous = await distributionMap('EXAMPLE123', mockPort(previousConfig()), signal);
const current = await distributionMap('EXAMPLE123', mockPort(), signal);
const directory = await writeMap(resolve('demo-results', 'cloudfront-map'), current, diffMaps(previous, current));
process.stdout.write(`${join(directory, 'map.html')}\n`);
