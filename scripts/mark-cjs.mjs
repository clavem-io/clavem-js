import { writeFileSync } from 'node:fs';

// dist/cjs is CommonJS inside a package of type "module".
writeFileSync(new URL('../dist/cjs/package.json', import.meta.url), '{ "type": "commonjs" }\n');
