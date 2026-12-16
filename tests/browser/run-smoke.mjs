/**
 * Runs the browser smoke subset in WebKit and Firefox, one browser at a time
 * so each gets the machine's cores. `node tests/browser/run-smoke.mjs webkit`
 * runs only that browser.
 */
import { spawnSync } from 'node:child_process';

const browsers = process.argv.slice(2);
const list = browsers.length > 0 ? browsers : ['webkit', 'firefox'];
let failed = false;

for (const browser of list) {
	console.log(`\n# browser smoke: ${browser}\n`);
	const result = spawnSync(process.execPath, ['--test', 'tests/browser/smoke.test.mjs'], {
		stdio: 'inherit',
		env: { ...process.env, HH_BROWSER: browser }
	});
	if (result.status !== 0) failed = true;
}

process.exit(failed ? 1 : 0);
