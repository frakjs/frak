#!/usr/bin/env node
import { spawn } from 'node:child_process';

async function main(argv) {
    // argv = [nodeBin, wrapperPath, host, ...rsyncServerArgs]
    const args = argv.slice(2);
    const host = args.shift();

    if (!host) {
        console.error('frak-ssh-wrapper: missing host argument');
        process.exit(2);
    }

    // Validate optional become user (FRAK_BECOME)
    const become = process.env.FRAK_BECOME || '';
    let sudoUserArgs = '';
    if (become && become !== 'root') {
        if (!/^[A-Za-z0-9._-]+$/.test(become)) {
            console.error(`frak-ssh-wrapper: invalid become user: ${become}`);
            process.exit(2);
        }
        sudoUserArgs = `-u ${become}`;
    }

    const sudoPass = process.env.FRAK_SUDO_PASS || '';

    // rsync already shell-escaped each remote argument for the remote shell
    const rsyncCmd = args.join(' ');

    // Remote POSIX sh script:
    // 1. Creates a private temp askpass script with the decoded password baked in
    //    (avoids sudo's env_reset stripping exported variables)
    // 2. Runs sudo -A with rsync's --server command
    // 3. Always deletes the temp dir before exiting with sudo/rsync's exit code
    const remoteCommand = [
        'IFS= read -p "" FRAK_SUDO_PASS',
        'FRAK_ASKPASS_DIR=$(mktemp -d "${HOME:-/tmp}/.frak-askpass.XXXXXX" 2>/dev/null || mktemp -d "${TMPDIR:-/tmp}/frak-askpass.XXXXXX") || exit 1',
        'FRAK_ASKPASS="$FRAK_ASKPASS_DIR/askpass"',
        `printf '#!/bin/sh\\nprintf "%%s" "$FRAK_SUDO_PASS"\\n' > "$FRAK_ASKPASS" || { rm -rf "$FRAK_ASKPASS_DIR"; exit 1; }`,
        'chmod 700 "$FRAK_ASKPASS" || { rm -rf "$FRAK_ASKPASS_DIR"; exit 1; }',
        'export FRAK_SUDO_PASS',
        `SUDO_ASKPASS="$FRAK_ASKPASS" sudo -A -p '' -k ${sudoUserArgs} -- ${rsyncCmd}`,
        '_RC=$?',
        'rm -rf "$FRAK_ASKPASS_DIR"',
        'exit $_RC',
    ].join('; ');

    const sshArgs = ['-q', '-T', '-o', 'ControlMaster=auto'];
    if (process.env.FRAK_SSH_CONTROL_PATH) {
        sshArgs.push('-o', `ControlPath=${process.env.FRAK_SSH_CONTROL_PATH}`);
    }
    sshArgs.push(host, '--', remoteCommand);

    if (process.env.DEBUG) {
        console.error('ssh', sshArgs.join(' '));
    }

    const ssh = spawn('ssh', sshArgs, {
        // Inherit stdin, stdout, and stderr directly from rsync!
        // No Node stream piping overhead or EOF deadlocks.
        stdio: ['pipe', 'pipe', 'inherit'],
    });

    // 1. Write the password line first into SSH's encrypted stdin stream
    ssh.stdin.write(`${sudoPass}\n`);

    // 2. Immediately bridge rsync's binary duplex streams without deadlocking
    process.stdin.pipe(ssh.stdin);
    ssh.stdout.pipe(process.stdout);

    // Prevent EPIPE crashes if ssh exits early
    ssh.stdin.on('error', () => {});
    process.stdout.on('error', () => {});

    ssh.on('error', (err) => {
        console.error(`frak-ssh-wrapper: failed to spawn ssh: ${err.message}`);
        process.exit(1);
    });

    ssh.on('close', (code, signal) => {
        if (signal) {
            process.kill(process.pid, signal);
        } else {
            process.exit(code ?? 1);
        }
    });
}

main(process.argv);
