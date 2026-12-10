import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    assertPublicHttpsUrl,
    combineReadiness,
    isPublicAddress,
    parseOpensslHybrid,
    scanSource,
    scoreEdge,
    staticReport
} from './quantum.js';

describe('quantum edge guards', () => {
    it('accepts a public https host', () => {
        assert.deepEqual(assertPublicHttpsUrl('https://example.com/path'), {
            host: 'example.com',
            href: 'https://example.com/'
        });
    });

    it('rejects private and non-https targets', () => {
        assert.throws(() => assertPublicHttpsUrl('http://example.com'), /https/);
        assert.throws(() => assertPublicHttpsUrl('https://localhost'), /public host/);
        assert.throws(() => assertPublicHttpsUrl('https://127.0.0.1'), /public host/);
        assert.throws(() => assertPublicHttpsUrl('https://169.254.169.254'), /public host/);
        assert.throws(() => assertPublicHttpsUrl('https://10.1.1.1'), /public host/);
        assert.equal(isPublicAddress('8.8.8.8'), true);
        assert.equal(isPublicAddress('192.168.1.1'), false);
    });
});

describe('quantum scores', () => {
    it('gives the hybrid TLS 1.3 edge the high score', () => {
        const scored = scoreEdge({
            tls: 'TLSv1.3',
            hybrid: 'negotiated',
            certificate: { type: 'EC', bits: 256, signature: 'ecdsa-with-SHA256' }
        });
        assert.equal(scored.edgeScore, 100);
        assert.deepEqual(scored.fixes, []);
    });

    it('names the missing hybrid group when TLS 1.3 is classical', () => {
        const scored = scoreEdge({
            tls: 'TLSv1.3',
            hybrid: 'absent',
            certificate: { type: 'RSA', bits: 2048, signature: 'sha256WithRSAEncryption' }
        });
        assert.equal(scored.edgeScore, 48);
        assert.match(scored.fixes.join(' '), /X25519MLKEM768/);
    });

    it('reads an openssl brief for the hybrid group', () => {
        assert.equal(parseOpensslHybrid('Protocol: TLSv1.3\nNegotiated TLS1.3 group: X25519MLKEM768'), 'negotiated');
        assert.equal(parseOpensslHybrid('Protocol: TLSv1.3\nNegotiated TLS1.3 group: X25519'), 'absent');
        assert.equal(parseOpensslHybrid('unknown option -groups'), 'untested');
    });

    it('finds RS256 on the handler line and lowers the code score', () => {
        const findings = scanSource('api/session.ts', 'export const alg = "RS256";\n');
        assert.equal(findings[0]?.line, 1);
        assert.equal(findings[0]?.primitive, 'RS256');
        assert.match(findings[0]?.fix ?? '', /ML-DSA/);
        const report = staticReport([{ path: 'api/session.ts', text: 'jwt.sign(body, key, { algorithm: "RS256" })' }]);
        assert.equal(report.format, 'json');
        assert.equal(report.staticScore, 75);
    });

    it('averages the outside score and the inside score', () => {
        const edge = {
            url: 'https://example.com/',
            host: 'example.com',
            tls: 'TLSv1.3',
            cipher: 'TLS_AES_128_GCM_SHA256',
            certificate: null,
            hybridGroup: 'X25519MLKEM768' as const,
            hybrid: 'negotiated' as const,
            edgeScore: 80,
            fixes: []
        };
        const code = staticReport([{ path: 'a.ts', text: 'const a = "ES256"' }]);
        const combined = combineReadiness(edge, code);
        assert.equal(combined.stage, 'both');
        assert.equal(combined.score, Math.round(80 * 0.5 + code.staticScore * 0.5));
        assert.equal(combined.actions.some((action) => action.surface === 'code' && action.agent === 'edit'), true);
        assert.equal(combined.actions.some((action) => action.surface === 'certificate' && action.agent === 'operator'), true);
        assert.equal(combined.actions.some((action) => action.surface === 'config'), false);
        assert.match(combined.prompt, /\[code\] unispec quantum\/code/);
        assert.match(combined.prompt, /\[certificate\] unispec quantum\/certificate/);
    });
});
