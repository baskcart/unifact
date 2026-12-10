import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';

/** Findings are JSON. A code graph can store this object under scanner "quantum". */

export type CryptoFinding = {
    file: string;
    line: number;
    primitive: string;
    evidence: string;
    fix: string;
};

export type EdgeReport = {
    url: string;
    host: string;
    tls: string | null;
    cipher: string | null;
    certificate: { type: string; bits: number | null; signature: string | null } | null;
    hybridGroup: 'X25519MLKEM768';
    hybrid: 'negotiated' | 'absent' | 'untested';
    edgeScore: number;
    fixes: string[];
};

export type StaticReport = {
    format: 'json';
    scanner: 'quantum';
    staticScore: number;
    findings: CryptoFinding[];
};

export type UpgradeSurface = 'code' | 'config' | 'certificate';

export type UpgradeAction = {
    surface: UpgradeSurface;
    /** edit = a file in the repo. operator = a person must do it. */
    agent: 'edit' | 'operator';
    spec: 'unispec quantum/code' | 'unispec quantum/config' | 'unispec quantum/certificate';
    where: string;
    what: string;
};

export type ReadinessReport = {
    edge: EdgeReport | null;
    code: StaticReport | null;
    score: number;
    stage: 'edge' | 'code' | 'both';
    actions: UpgradeAction[];
    prompt: string;
};

const RULES: Array<{ primitive: string; pattern: RegExp; fix: string }> = [
    {
        primitive: 'RS256',
        pattern: /\bRS256\b/,
        fix: 'Dual-sign tokens with ML-DSA and Ed25519, and stop accepting RS256 alone.'
    },
    {
        primitive: 'RS384',
        pattern: /\bRS384\b/,
        fix: 'Dual-sign tokens with ML-DSA and Ed25519, and stop accepting RS384 alone.'
    },
    {
        primitive: 'RS512',
        pattern: /\bRS512\b/,
        fix: 'Dual-sign tokens with ML-DSA and Ed25519, and stop accepting RS512 alone.'
    },
    {
        primitive: 'PS256',
        pattern: /\bPS256\b/,
        fix: 'Dual-sign tokens with ML-DSA and Ed25519, and stop accepting PS256 alone.'
    },
    {
        primitive: 'RSA-OAEP',
        pattern: /RSA-OAEP|RSA_PKCS1_OAEP/,
        fix: 'Wrap secrets with a hybrid KEM (X25519MLKEM768) instead of RSA-OAEP.'
    },
    {
        primitive: 'ECDSA',
        pattern: /\bECDSA\b|\bES256\b|\bES384\b|\bES512\b/,
        fix: 'Dual-sign with ML-DSA and Ed25519. A lone ECDSA signature is not quantum-safe.'
    },
    {
        primitive: 'RSA key',
        pattern: /generateKeyPair(?:Sync)?\(\s*['"]rsa['"]|modulusLength\s*[:=]\s*2048/,
        fix: 'Stop generating RSA keys for new signatures. Use ML-DSA with Ed25519.'
    },
    {
        primitive: 'EC key',
        pattern: /generateKeyPair(?:Sync)?\(\s*['"]ec['"]/,
        fix: 'Pair elliptic-curve use with ML-KEM or ML-DSA. A lone EC key is not quantum-safe.'
    }
];

export function scanSource(file: string, text: string): CryptoFinding[] {
    const findings: CryptoFinding[] = [];
    const lines = text.split(/\r?\n/);
    lines.forEach((line, index) => {
        for (const rule of RULES) {
            const match = line.match(rule.pattern);
            if (!match) continue;
            findings.push({
                file,
                line: index + 1,
                primitive: rule.primitive,
                evidence: line.trim().slice(0, 180),
                fix: rule.fix
            });
        }
    });
    return findings;
}

export function staticReport(files: Array<{ path: string; text: string }>): StaticReport {
    const findings = files.flatMap((file) => scanSource(file.path, file.text));
    const staticScore = Math.max(0, 100 - findings.length * 25);
    return { format: 'json', scanner: 'quantum', staticScore, findings };
}

export function assertPublicHttpsUrl(input: string): { host: string; href: string } {
    let url: URL;
    try {
        url = new URL(input.trim());
    } catch {
        throw new Error('Enter a public https URL.');
    }
    if (url.protocol !== 'https:') throw new Error('The edge scan only accepts https URLs.');
    if (url.port && url.port !== '443') throw new Error('The edge scan uses port 443.');
    if (url.username || url.password) throw new Error('The edge scan does not accept a URL with credentials.');
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
        throw new Error('The edge scan only accepts a public host.');
    }
    if (net.isIP(host) && !isPublicAddress(host)) throw new Error('The edge scan only accepts a public host.');
    if (!net.isIP(host) && !/^[a-z0-9.-]+$/.test(host)) throw new Error('Enter a public https URL.');
    return { host, href: `https://${host}/` };
}

export function isPublicAddress(ip: string): boolean {
    const kind = net.isIP(ip);
    if (kind === 4) {
        const parts = ip.split('.').map(Number);
        const [a, b] = parts;
        if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return false;
        if (a === 0 || a === 10 || a === 127) return false;
        if (a === 169 && b === 254) return false;
        if (a === 172 && b >= 16 && b <= 31) return false;
        if (a === 192 && b === 168) return false;
        if (a === 100 && b >= 64 && b <= 127) return false;
        if (a >= 224) return false;
        return true;
    }
    if (kind === 6) {
        const lower = ip.toLowerCase();
        if (lower === '::1' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return false;
        if (lower.startsWith('::ffff:')) return false;
        return lower.startsWith('2');
    }
    return false;
}

export function scoreEdge(input: {
    tls: string | null;
    hybrid: EdgeReport['hybrid'];
    certificate: EdgeReport['certificate'];
}): { edgeScore: number; fixes: string[] } {
    const fixes: string[] = [];
    if (!input.tls || input.tls === 'TLSv1' || input.tls === 'TLSv1.1') {
        return {
            edgeScore: 0,
            fixes: ['Serve the site with TLS 1.3 before enabling a hybrid post-quantum key exchange.']
        };
    }
    let score = 0;
    if (input.tls === 'TLSv1.3') score += 40;
    else fixes.push('Enable TLS 1.3 on the public edge.');

    if (input.hybrid === 'negotiated') score += 40;
    else if (input.hybrid === 'absent') {
        fixes.push('Enable the hybrid group X25519MLKEM768 on the edge (Cloudflare, CloudFront, or Nginx).');
    } else {
        fixes.push('This scanner could not offer X25519MLKEM768, so the hybrid group was not graded.');
    }

    const cert = input.certificate;
    if (!cert) {
        fixes.push('Present a public certificate on port 443.');
    } else if (cert.type === 'RSA' && (cert.bits ?? 0) < 3072) {
        score += 8;
        fixes.push('The certificate still uses an RSA key. New certificates should use a post-quantum or hybrid signature.');
    } else if (cert.type === 'RSA') {
        score += 12;
        fixes.push('The certificate still uses RSA. Plan a hybrid or post-quantum certificate.');
    } else {
        score += 20;
    }
    return { edgeScore: Math.min(100, score), fixes };
}

export function upgradeActions(edge: EdgeReport | null, code: StaticReport | null): UpgradeAction[] {
    const actions: UpgradeAction[] = [];
    for (const finding of code?.findings ?? []) {
        actions.push({
            surface: 'code',
            agent: 'edit',
            spec: 'unispec quantum/code',
            where: `${finding.file}:${finding.line}`,
            what: finding.fix
        });
    }
    if (edge) {
        if (edge.tls !== 'TLSv1.3') {
            actions.push({
                surface: 'config',
                agent: 'edit',
                spec: 'unispec quantum/config',
                where: edge.host,
                what: 'Serve this host with TLS 1.3. Change the edge config in the repo. If no config file owns this host, leave an operator note and do not edit application code.'
            });
        }
        if (edge.hybrid !== 'negotiated') {
            actions.push({
                surface: 'config',
                agent: 'edit',
                spec: 'unispec quantum/config',
                where: edge.host,
                what: 'Offer the hybrid group X25519MLKEM768 on this edge, beside the groups it already offers. If the edge is only a dashboard, write that operator step and stop.'
            });
        }
        if (!edge.certificate || edge.certificate.type === 'RSA') {
            actions.push({
                surface: 'certificate',
                agent: 'operator',
                spec: 'unispec quantum/certificate',
                where: edge.host,
                what: edge.certificate
                    ? `The live certificate is ${edge.certificate.type}${edge.certificate.bits ? ` ${edge.certificate.bits}` : ''}. A person issues the replacement. Do not mint a key and do not commit a certificate.`
                    : 'Port 443 did not present a certificate. A person fixes the live certificate. Do not invent one in the repo.'
            });
        }
    }
    return actions;
}

export function upgradePrompt(actions: UpgradeAction[]): string {
    const lines = [
        'unispec quantum/upgrade',
        '',
        'Follow that spec. It routes each action to unispec quantum/code, unispec quantum/config, or unispec quantum/certificate.',
        'Code and in-repo config are edits. A certificate is an operator step.',
        'Do not commit a private key or a certificate. Do not publish facts. Do not deploy.',
        ''
    ];
    if (actions.length === 0) {
        lines.push('No upgrade actions. Stop.');
        return lines.join('\n');
    }
    actions.forEach((action, index) => {
        lines.push(`${index + 1}. [${action.surface}] ${action.spec}`);
        lines.push(`   agent: ${action.agent}`);
        lines.push(`   where: ${action.where}`);
        lines.push(`   what: ${action.what}`);
    });
    return lines.join('\n');
}

export function combineReadiness(edge: EdgeReport | null, code: StaticReport | null): ReadinessReport {
    const actions = upgradeActions(edge, code);
    const prompt = upgradePrompt(actions);
    if (edge && code) {
        return { edge, code, score: Math.round(edge.edgeScore * 0.5 + code.staticScore * 0.5), stage: 'both', actions, prompt };
    }
    if (edge) return { edge, code, score: edge.edgeScore, stage: 'edge', actions, prompt };
    if (code) return { edge, code, score: code.staticScore, stage: 'code', actions, prompt };
    return { edge: null, code: null, score: 0, stage: 'edge', actions, prompt };
}

export function parseOpensslHybrid(output: string): EdgeReport['hybrid'] {
    if (/unknown option|unsupported group|tls-groups:.*not found|groups: Option unknown/i.test(output)) return 'untested';
    if (/X25519MLKEM768|x25519mlkem768|MLKEM768/i.test(output)) return 'negotiated';
    if (/Protocol\s*:\s*TLSv1\.3|TLSv1\.3/i.test(output)) return 'absent';
    return 'untested';
}

async function lookupPublicAddress(host: string): Promise<string> {
    if (net.isIP(host)) {
        if (!isPublicAddress(host)) throw new Error('The edge scan only accepts a public host.');
        return host;
    }
    const looked = await dns.lookup(host, { all: true, verbatim: true });
    if (looked.length === 0) throw new Error('The host did not resolve.');
    if (looked.some((row) => !isPublicAddress(row.address))) {
        throw new Error('The edge scan only accepts a public host.');
    }
    return looked[0].address;
}

function readCertificate(socket: tls.TLSSocket): EdgeReport['certificate'] {
    const cert = socket.getPeerCertificate();
    if (!cert || Object.keys(cert).length === 0) return null;
    const bits = typeof cert.bits === 'number' ? cert.bits : null;
    const signatureValue = (cert as tls.PeerCertificate & { sigalg?: string }).sigalg;
    const signature = typeof signatureValue === 'string' ? signatureValue : null;
    return { type: cert.asn1Curve ? 'EC' : 'RSA', bits, signature };
}

function probeTls(host: string, address: string): Promise<{ tls: string | null; cipher: string | null; certificate: EdgeReport['certificate'] }> {
    return new Promise((resolve, reject) => {
        const socket = tls.connect({
            host: address,
            servername: host,
            port: 443,
            timeout: 8000,
            rejectUnauthorized: false
        }, () => {
            const cipher = socket.getCipher();
            const report = {
                tls: socket.getProtocol(),
                cipher: cipher?.name ?? null,
                certificate: readCertificate(socket)
            };
            socket.end();
            resolve(report);
        });
        socket.on('timeout', () => {
            socket.destroy();
            reject(new Error('The edge did not answer on port 443.'));
        });
        socket.on('error', (err) => reject(err));
    });
}

function probeOpenssl(host: string, address: string): Promise<string> {
    return new Promise((resolve) => {
        const child = spawn('openssl', [
            's_client',
            '-connect', `${address}:443`,
            '-servername', host,
            '-tls1_3',
            '-groups', 'X25519MLKEM768:x25519',
            '-brief'
        ], { stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        const timer = setTimeout(() => {
            child.kill();
        }, 8000);
        child.stdout.on('data', (chunk) => { output += String(chunk); });
        child.stderr.on('data', (chunk) => { output += String(chunk); });
        child.on('error', () => {
            clearTimeout(timer);
            resolve('');
        });
        child.on('close', () => {
            clearTimeout(timer);
            resolve(output);
        });
    });
}

export async function scanEdge(input: string): Promise<EdgeReport> {
    const target = assertPublicHttpsUrl(input);
    const address = await lookupPublicAddress(target.host);
    const tlsReport = await probeTls(target.host, address);
    const openssl = await probeOpenssl(target.host, address);
    const hybrid = openssl ? parseOpensslHybrid(openssl) : 'untested';
    const scored = scoreEdge({ tls: tlsReport.tls, hybrid, certificate: tlsReport.certificate });
    return {
        url: target.href,
        host: target.host,
        tls: tlsReport.tls,
        cipher: tlsReport.cipher,
        certificate: tlsReport.certificate,
        hybridGroup: 'X25519MLKEM768',
        hybrid,
        edgeScore: scored.edgeScore,
        fixes: scored.fixes
    };
}

export function quantumPage(): string {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Quantum readiness</title>
  <style>
    body { margin: 0; font-family: Georgia, serif; background: #0c1222; color: #e8eefc; }
    main { max-width: 760px; margin: 0 auto; padding: 48px 20px 80px; }
    h1 { font-size: 40px; margin: 0 0 8px; }
    p { line-height: 1.5; color: #c5d0e6; }
    code { font-family: ui-monospace, monospace; color: #e8eefc; }
    form, section { display: flex; flex-direction: column; gap: 12px; margin-top: 24px; }
    input, textarea, button { font: inherit; border-radius: 12px; padding: 12px 14px; }
    input, textarea { border: 1px solid #31415f; background: #121a2e; color: white; }
    button { border: 0; background: #f58220; color: #1a1208; font-weight: 700; cursor: pointer; }
    pre { white-space: pre-wrap; background: #121a2e; padding: 16px; border-radius: 12px; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <main>
    <h1>Quantum readiness</h1>
    <p>Enter a public https address and press Grade the edge. The scanner opens a TLS connection to that host on port 443 and records the protocol, the cipher, the certificate type and size, and whether the hybrid group X25519MLKEM768 was negotiated. That score comes from the live handshake, not from a description of the site.</p>
    <p>Paste one source file next, or run <code>uni quantum code</code> on a checkout. This step lists lines that name RS256, RSA-OAEP, ECDSA, or RSA and EC key generation, with the file and line. It does not open dependencies or binaries. A file with no match is not proof the system is quantum-safe.</p>
    <p>The report marks each finding as code, config, or a certificate, and includes a prompt for that step. A coding agent may change a source line, or an edge config file that is already in the repo. Replacing the live certificate stays with a person.</p>
    <form id="edge">
      <label for="url">Public URL</label>
      <input id="url" name="url" type="url" placeholder="https://example.com" required>
      <button type="submit">Grade the edge</button>
    </form>
    <section id="code" class="hidden">
      <p>Paste the file that signs tokens or generates keys. The result is the line list, not a safety certificate.</p>
      <label for="file">File name</label>
      <input id="file" value="handler.ts">
      <textarea id="source" rows="10" placeholder="Paste one source file"></textarea>
      <button id="scan" type="button">Scan this file</button>
    </section>
    <pre id="out" class="hidden"></pre>
  </main>
  <script>
    const out = document.getElementById('out');
    let edge = null;
    document.getElementById('edge').addEventListener('submit', async (event) => {
      event.preventDefault();
      const url = document.getElementById('url').value;
      const res = await fetch('/v1/quantum/edge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) });
      edge = await res.json();
      out.classList.remove('hidden');
      out.textContent = JSON.stringify(edge, null, 2);
      document.getElementById('code').classList.remove('hidden');
    });
    document.getElementById('scan').addEventListener('click', async () => {
      const res = await fetch('/v1/quantum/readiness', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          edge,
          files: [{ path: document.getElementById('file').value || 'pasted.txt', text: document.getElementById('source').value }]
        })
      });
      out.textContent = JSON.stringify(await res.json(), null, 2);
    });
  </script>
</body>
</html>`;
}
