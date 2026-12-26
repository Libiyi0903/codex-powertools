import { join } from 'node:path';

// Only for a disposable copy. The worker must match the exact scratch home
// and has to survive both acceptance ticks before the test arms the failure.
export function crashFixture(fixtureHome: string) {
  return [
    '', 'import { parentPort as testPort, workerData as testData } from "node:worker_threads";',
    'import { existsSync as armed, writeFileSync as mark } from "node:fs";',
    'if (testData.home !== ' + JSON.stringify(fixtureHome) + ') throw Error("Wrong fixture");',
    'const marker = ' + JSON.stringify(join(fixtureHome, 'armed')) + ';',
    'if (armed(marker)) { mark(marker+".blocked",""); throw Error("Test restart failure"); }',
    'testPort.on("message", m => {if(m.op==="tick" && armed(marker)){mark(marker+".crash","");process.exit(73)}});',
  ].join('\n');
}
