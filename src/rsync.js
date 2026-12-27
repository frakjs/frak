import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from './cli.js';
import config, { locate as locateConfig } from './config.js';
import debug from './debug.js';
import humanize from './humanize.js';
import * as ssh from './ssh.js';

let backupPath = null;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Generate rsync filters.
 */
export function filters() {
    const { options } = parse(process.argv.slice(2));
    const filters = [];
    const includes = [];
    const excludes = ['/.frak', '/.frakignore', '/.git/', '/.svn/', '/frak.config.js'];

    // merge excludes via commandline
    if (options.ignore) {
        excludes.push.apply(excludes, options.ignore.split(/ +/));
    }

    // merge path
    if (options.path) {
        const paths = options.path
            .split(/((?<!\\) )+/)
            .map((p) => p.replace(/\\ /g, ' '))
            .map((p) => path.resolve(p))
            .map((p) => p) // TODO glob // paths.map! { |p| p[/[*?]/] ? Dir.glob(p) : p }
            .flat(Infinity)
            // make paths relative to .frak file
            .map((p) => p.replace(path.dirname(locateConfig()), ''));

        // include all parent directories to fix recursive rsync from excluding all
        paths.forEach((p) => {
            includes.push(p);

            while (path.dirname(p) !== '/') {
                excludes.push(`${path.dirname(p)}/*`);

                p = path.dirname(p);
                includes.push(p);
            }
        });

        excludes.push('/*');
    }

    // merge .frakignore file
    if (fs.existsSync(path.resolve(locateConfig(), '../.frakignore'))) {
        filters.push('.e .frakignore');
    }

    includes.forEach((include) => filters.push(`+ ${include}`));
    excludes.forEach((include) => filters.push(`- ${include}`));

    return filters;
}

/**
 * Execute the entire rsync command. Uses rsync's --files-from
 * parameter to deploy multiple paths at once.
 *
 * @param {String} source
 * @param {String} destination
 * @param {Object} options
 * @returns {Promise<{output: String, backupPath: String>}
 */
export async function exec(options = {}) {
    // Get the current command
    const { command, options: commandOptions } = parse(process.argv.slice(2));
    let source, destination;

    // Flip the source and destination if this is a pull command
    if (command === 'pull') {
        // trailing slashes are important for pull
        source = `${config['server']}:${config['root']}/`;
        destination = './';
    } else {
        source = './';
        destination = `${config['server']}:${config['root']}/`;
    }

    let backup = [];
    let backupName =
        'name' in commandOptions
            ? `${commandOptions.name}_${new Date().toISOString()}`
            : new Date().toISOString();

    // Figure out backup options
    backup = ['--exclude=.backups/'];

    // Keep the same backup path for all rsync commands
    if (backupPath === null) {
        backupPath = `.backups/${backupName}`;
    }

    // This should only happen on push
    if (command === 'push') {
        backup = [...backup, '--backup', `--backup-dir=${backupPath}`];
    }

    const rshCommand = path.resolve(__dirname, '..', 'bin', 'frak-ssh-wrapper.js');

    const args = [
        'rsync',
        [
            '--archive',
            '--no-group',
            '--no-owner',
            '--no-perms',
            '--no-times',
            `--rsh=${rshCommand}`,
            ...(rsyncPath ? [`--rsync-path=${rsyncPath}`] : []),
            '--human-readable',
            '--compress',
            '--checksum',
            '--itemize-changes',
            '--recursive',
            '--delete',
            ...filters().map((f) => `--filter=${f}`),
            ...backup,
            ...(options.options || []),
            source,
            destination,
        ],
        {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
                DEBUG: process.env.DEBUG,
                FRAK_SSH_CONTROL_PATH: ssh.controlPath,
                FRAK_SUDO_PASS: config.password,
                FRAK_BECOME: config.become === true ? 'root' : config.become,
            },
        },
    ];

    debug('rsync:', args);
    debug(args.slice(0, 2).flat().join(' '));
    debug('filters:', filters());

    let output = '',
        stderr = '';

    const promise = new Promise((resolve, reject) => {
        // const echo = spawn('echo', [filters().join('\n')]);

        const rsync = spawn.apply(null, args);

        rsync.stdout.on('data', (data) => {
            output += `${data}`;

            if (options.humanize) {
                const humanized = humanize(`${data}`);
                humanized && console.log(humanized.trim());
            }
        });
        rsync.stderr.on('data', (data) => {
            stderr += `${data}`;
        });

        rsync.stderr.on('data', (data) => {
            process.stderr.write(`${data}`); // Print any errors from the child process
        });

        rsync.on('exit', (code) => {
            if (code === 0) {
                resolve({
                    output,
                    backupPath,
                });
            } else {
                reject(`rsync exited with code ${code}: ${stderr}`);
            }
        });

        rsync.stdin.end(config.password + '\n');

        debug('wrote stdin');
    });

    return promise;
}
