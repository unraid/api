import { readFile } from 'node:fs/promises';

import { OIDC_BROWSER_COOKIE } from '@app/unraid-api/graph/resolvers/sso/session/oidc-browser-binding.js';
import { FileModification } from '@app/unraid-api/unraid-file-modifier/file-modification.js';

export default class SSOFileModification extends FileModification {
    id: string = 'sso';
    public readonly filePath: string = '/usr/local/emhttp/plugins/dynamix/include/.login.php';

    // The legacy and native WebGUI handlers have different PHP source.
    protected override async getPregeneratedPatch(): Promise<null> {
        return null;
    }

    override async shouldApply() {
        return super.shouldApply({ checkOsVersion: false });
    }

    protected async generatePatch(overridePath?: string): Promise<string> {
        /* eslint-disable no-useless-escape */
        const newFunction = /** PHP */ `
function verifyBrowserBoundSSO(string $password): bool {
    // We may have an SSO token, attempt validation
    if (strlen($password) > 500 && strlen($password) <= 2048) {
        if (!preg_match('/^[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+$/', $password)) {
            my_logger("SSO Login Attempt Failed: Invalid token format");
            return false;
        }
        $browserBinding = $_COOKIE['${OIDC_BROWSER_COOKIE}'] ?? null;
        if (!is_string($browserBinding) || !preg_match('/^[a-f0-9]{64}$/D', $browserBinding)) {
            return false;
        }

        $process = proc_open(
            ['/etc/rc.d/rc.unraid-api', 'sso', 'validate-token', '--stdin'],
            [0 => ['pipe', 'r'], 1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']],
            $pipes
        );
        if (!is_resource($process)) {
            return false;
        }

        fwrite($pipes[0], $password . "\\n" . $browserBinding);
        fclose($pipes[0]);
        if (proc_close($process) === 0) {
            setcookie('${OIDC_BROWSER_COOKIE}', '', ['expires' => 1, 'path' => '/', 'httponly' => true, 'samesite' => 'Lax']);
            return true;
        }
    }
    return false;
}`;

        const originalContent = await readFile(this.filePath, 'utf8');
        const nativeCommand = 'rc.unraid-api sso validate-token $safePassword';
        const nativeFallback =
            /^ {4}if \(strlen\(\$password\) > 500\) \{\r?\n[\s\S]*?^ {4}\}\r?\n {4}return false;/m;
        const legacyPasswordCheck = 'return password_verify($password, $credentials[1]);';
        const include = '<?php include "$docroot/plugins/dynamix.my.servers/include/sso-login.php"; ?>';

        let newContent: string;
        if (originalContent.match(nativeFallback)?.[0].includes(nativeCommand)) {
            newContent = originalContent.replace(
                nativeFallback,
                '    return verifyBrowserBoundSSO($password);'
            );
        } else if (
            !originalContent.includes(nativeCommand) &&
            originalContent.includes(legacyPasswordCheck)
        ) {
            newContent = originalContent
                .replace(
                    legacyPasswordCheck,
                    'return password_verify($password, $credentials[1]) || verifyBrowserBoundSSO($password);'
                )
                .replace(/<\/form>/i, `</form>\n${include}`);
        } else {
            throw new Error('Unrecognized WebGUI SSO handler');
        }
        newContent = newContent.replace(/^<\?php\r?\n/, `<?php\n\n${newFunction}\n`);

        return this.createPatchWithDiff(overridePath ?? this.filePath, originalContent, newContent);
    }
}
