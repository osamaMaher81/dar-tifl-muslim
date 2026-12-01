import {validateConfig} from '../runtime/config.mjs';
import {dataDir} from '../runtime/storage.mjs';
import './migrate.mjs';
import {cpSync} from 'node:fs';
import {join} from 'node:path';
import {spawn} from 'node:child_process';

validateConfig();
const buildDir = process.env.NEXT_DIST_DIR || '.next';
if (!/^\.next(?:-[a-zA-Z0-9_-]+)?$/.test(buildDir)) throw new Error('Invalid NEXT_DIST_DIR');
const standaloneDir = join(buildDir, 'standalone');
cpSync('public', join(standaloneDir, 'public'), {recursive: true});
cpSync(join(buildDir, 'static'), join(standaloneDir, buildDir, 'static'), {recursive: true});
const child = spawn(process.execPath, [join(standaloneDir, 'server.js')], {
    stdio: 'inherit',
    env: {
        ...process.env,
        DATA_DIR: dataDir,
        HOSTNAME: process.env.BIND_HOST || '127.0.0.1',
        PORT: process.env.PORT || '3000'
    }
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', code => process.exit(code ?? 1));
