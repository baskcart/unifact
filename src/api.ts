import 'dotenv/config';
import express, { Request, Response } from 'express';
import { db } from './db.js';
import { formatFacts, FormatType, FactData } from './format.js';
import { requireAuth, requireAuthOrBootstrap, allowPublicOrgCreate, hasAccess } from './auth.js';
import { secretMatchesStored } from './keyMaterial.js';
import { unifactDiscoveryDocument } from './discovery.js';
import { combineReadiness, quantumPage, scanEdge, staticReport } from './quantum.js';
import {
    apiKeyView,
    createApiKey,
    findApiKeyBySecret,
    getApiKeyByPerson,
    listApiKeys,
    recoverableSecret,
    setApiKeyEnabled
} from './keys.js';
import {
    approveJoin,
    assertCanWriteRegistry,
    getPersonMembership,
    getRegistry,
    initRegistry,
    listJoinRequests,
    listOrgPublicTargets,
    listPublicNamespaces,
    listRegistries,
    requestJoin,
    resolveActiveRegistry,
    setLookupVisibility,
    setNamespaceVisibility,
    suspendJoin
} from './registry.js';
import {
    addNamespaceLookup,
    describeLookupResolution,
    getFactWithLookup,
    isExplicitLookupTargetRegistry,
    listFactsWithLookup,
    listNamespaceLookups,
    listNamespacesWithLookup,
    removeNamespaceLookup,
    searchFactsWithLookup
} from './lookup.js';
import { listOpsEvents, trackOpsEvent, type OpsEventKind } from './ops.js';
import { CodeGraphError, listCodeGraphs } from './code-graphs.js';
import type { ApiKeyRecord } from './keys.js';
import {
    approveFact,
    deleteAgentProfile,
    deleteFact,
    findRelevantFacts,
    getAgentProfileRow,
    getRegistryMetadata,
    getSyncStatus,
    listAgentProfiles,
    listFactVersions,
    listFactAudit,
    listReviewQueue,
    proposeFactFromProfile,
    publishFact,
    pullFactsForAgent,
    pullFactsFromRemote,
    pushFactsToRemote,
    retractFact,
    rejectFact,
    reviewFact,
    supersedeFact,
    upsertAgentProfile,
    upsertFact,
    feedbackFact,
    exportAuditLog,
    formatAuditExportCsv,
    getFactAsOf,
    listFactsAsOf
} from './store.js';

const app = express();
const PORT = process.env.PORT || 4110;

app.use(express.json({
    verify(req, _res, buf) {
        (req as Request & { rawBody?: string }).rawBody = buf.toString('utf8');
    }
}));

const publicJoinAttempts = new Map<string, { count: number; resetAt: number }>();
function limitPublicJoin(req: Request, res: Response, next: () => void) {
    const now = Date.now();
    const identity = req.ip || req.socket.remoteAddress || 'unknown';
    const current = publicJoinAttempts.get(identity);
    if (!current || current.resetAt <= now) {
        publicJoinAttempts.set(identity, { count: 1, resetAt: now + 60_000 });
        return next();
    }
    if (current.count >= 10) {
        return res.status(429).json({ error: 'Too many join requests; try again shortly' });
    }
    current.count += 1;
    return next();
}

const quantumAttempts = new Map<string, { count: number; resetAt: number }>();
function limitQuantum(req: Request, res: Response, next: () => void) {
    const now = Date.now();
    const identity = req.ip || req.socket.remoteAddress || 'unknown';
    const current = quantumAttempts.get(identity);
    if (!current || current.resetAt <= now) {
        quantumAttempts.set(identity, { count: 1, resetAt: now + 60_000 });
        return next();
    }
    if (current.count >= 8) {
        return res.status(429).json({ error: 'Too many quantum scans; try again shortly' });
    }
    current.count += 1;
    return next();
}

app.get('/quantum', (_req: Request, res: Response) => {
    res.type('html').send(quantumPage());
});

app.post('/v1/quantum/edge', limitQuantum, async (req: Request, res: Response) => {
    const url = typeof req.body?.url === 'string' ? req.body.url : '';
    try {
        const edge = await scanEdge(url);
        return res.json(combineReadiness(edge, null));
    } catch (err) {
        return res.status(400).json({ error: err instanceof Error ? err.message : 'Edge scan failed' });
    }
});

app.post('/v1/quantum/readiness', limitQuantum, (req: Request, res: Response) => {
    const files = Array.isArray(req.body?.files) ? req.body.files : [];
    const parsed = files.slice(0, 20).map((file: { path?: unknown; text?: unknown }) => ({
        path: typeof file?.path === 'string' && file.path.trim() ? file.path.trim().slice(0, 180) : 'pasted.txt',
        text: typeof file?.text === 'string' ? file.text.slice(0, 100_000) : ''
    }));
    const total = parsed.reduce((sum: number, file: { text: string }) => sum + file.text.length, 0);
    if (total > 200_000) return res.status(413).json({ error: 'Paste at most 200 KB of source.' });
    const code = staticReport(parsed);
    const edge = req.body?.edge?.edge && typeof req.body.edge.edge.edgeScore === 'number' ? req.body.edge.edge : null;
    return res.json(combineReadiness(edge, code));
});

app.get('/healthz', (_req: Request, res: Response) => {
    return res.json({
        ok: true,
        service: 'unifact',
        backend: db.backend,
        database: db.name
    });
});

/** Public framework discovery — no auth. */
function sendDiscovery(req: Request, res: Response) {
    const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
    const host = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    const base = host ? `${proto}://${host}` : null;
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.json(unifactDiscoveryDocument(base));
}

app.get('/.well-known/unifact.json', sendDiscovery);
app.get('/v1/discovery', sendDiscovery);

app.get('/v1/keys', requireAuthOrBootstrap('read'), async (req: Request, res: Response) => {
    try {
        const callerKey = getApiKey(req);
        const caller = callerKey ? await findApiKeyBySecret(callerKey) : undefined;
        const keys = await listApiKeys();
        // Secrets are not listable remotely — only your own key value is returned.
        return res.json({
            keys: keys.map((k) => ({
                person: k.person,
                enabled: k.enabled,
                namespaces: k.namespaces,
                scopes: k.scopes,
                updated_at: k.updated_at,
                api_key: caller && caller.person === k.person ? recoverableSecret(k) ?? undefined : undefined,
                public_key: k.public_key
            })),
            count: keys.length
        });
    } catch (err) {
        return handleError(res, err, 'Failed to list API keys');
    }
});

app.post('/v1/keys', requireAuthOrBootstrap('write'), async (req: Request, res: Response) => {
    try {
        const body = bodyAsRecord(req);
        const person = typeof body.person === 'string' ? body.person : '';
        const namespaces = Array.isArray(body.namespaces)
            ? body.namespaces.map(String)
            : undefined;
        const scopes = Array.isArray(body.scopes)
            ? body.scopes.map(String).filter((s): s is 'read' | 'write' => s === 'read' || s === 'write')
            : undefined;
        const apiKey = typeof body.api_key === 'string' ? body.api_key : undefined;
        const publicKey = typeof body.public_key === 'string' ? body.public_key : undefined;
        const enabled = body.enabled === false ? false : true;
        const registryName =
            typeof body.registry_name === 'string' ? body.registry_name.trim() : undefined;
        const key = await createApiKey({
            person,
            namespaces,
            scopes,
            api_key: apiKey,
            public_key: publicKey,
            enabled,
            registry_name: registryName
        });
        console.log(`[unifact] API key upserted for person=${key.person} enabled=${key.enabled}`);
        return res.json({ success: true, key: apiKeyView(key) });
    } catch (err) {
        return handleError(res, err, 'Failed to create API key');
    }
});

app.post('/v1/keys/:person/on', requireAuth('write'), async (req: Request, res: Response) => {
    try {
        const key = await setApiKeyEnabled(req.params.person, true);
        return res.json({ success: true, key: apiKeyView(key) });
    } catch (err) {
        return handleError(res, err, 'Failed to enable API key');
    }
});

app.post('/v1/keys/:person/off', requireAuth('write'), async (req: Request, res: Response) => {
    try {
        const key = await setApiKeyEnabled(req.params.person, false);
        return res.json({ success: true, key: apiKeyView(key) });
    } catch (err) {
        return handleError(res, err, 'Failed to disable API key');
    }
});

app.get('/v1/registries', requireAuthOrBootstrap('read'), async (_req: Request, res: Response) => {
    try {
        const registries = await listRegistries();
        return res.json({ registries, count: registries.length });
    } catch (err) {
        return handleError(res, err, 'Failed to list registries');
    }
});

app.get('/v1/registries/:name', requireAuthOrBootstrap('read'), async (req: Request, res: Response) => {
    try {
        const registry = await getRegistry(req.params.name);
        if (!registry) return res.status(404).json({ error: 'Registry not found' });
        const lookups = await listNamespaceLookups(registry.name);
        return res.json({ registry, lookups, count: lookups.length });
    } catch (err) {
        return handleError(res, err, 'Failed to load registry');
    }
});

app.get('/v1/registries/:name/lookup', requireAuthOrBootstrap('read'), async (req: Request, res: Response) => {
    try {
        const registry = await getRegistry(req.params.name);
        if (!registry) return res.status(404).json({ error: 'Registry not found' });
        const namespace = getQueryString(req, 'namespace');
        const description = await describeLookupResolution(registry.name, namespace);
        return res.json({
            ...description,
            note: 'Parent namespaces are implicit. Explicit lookups are read-only (published facts only).'
        });
    } catch (err) {
        return handleError(res, err, 'Failed to load lookup paths');
    }
});

app.post('/v1/registries/:name/lookup', requireAuth('write'), async (req: Request, res: Response) => {
    try {
        const body = bodyAsRecord(req);
        const from = String(body.from_namespace || body.from || '');
        const target = String(body.target || body.to || '');
        if (!from || !target) {
            return res.status(400).json({
                error: 'from_namespace and target are required (target = namespace or Registry/namespace)'
            });
        }
        const secret = getApiKey(req);
        const keyRecord = secret ? await findApiKeyBySecret(secret) : undefined;
        const entry = await addNamespaceLookup({
            registry: req.params.name,
            from_namespace: from,
            target,
            person: keyRecord?.person
        });
        return res.json({ success: true, lookup: entry });
    } catch (err) {
        return handleError(res, err, 'Failed to add lookup');
    }
});

app.delete('/v1/registries/:name/lookup', requireAuth('write'), async (req: Request, res: Response) => {
    try {
        const body = bodyAsRecord(req);
        const from =
            String(body.from_namespace || body.from || getQueryString(req, 'from_namespace') || '');
        const target = String(body.target || body.to || getQueryString(req, 'target') || '');
        if (!from || !target) {
            return res.status(400).json({ error: 'from_namespace and target are required' });
        }
        const removed = await removeNamespaceLookup({
            registry: req.params.name,
            from_namespace: from,
            target
        });
        if (!removed) return res.status(404).json({ error: 'Lookup not found' });
        return res.json({ success: true });
    } catch (err) {
        return handleError(res, err, 'Failed to remove lookup');
    }
});

app.get('/v1/discover', requireAuthOrBootstrap('read'), async (_req: Request, res: Response) => {
    try {
        const targets = await listOrgPublicTargets();
        return res.json({
            targets,
            count: targets.length,
            note: 'Org-public targets: published facts in these registries/namespaces may be looked up (read-only) from any registry on this host.'
        });
    } catch (err) {
        return handleError(res, err, 'Failed to discover targets');
    }
});

app.put('/v1/registries/:name/visibility', requireAuth('write'), async (req: Request, res: Response) => {
    try {
        const body = bodyAsRecord(req);
        const secret = getApiKey(req);
        const keyRecord = secret ? await findApiKeyBySecret(secret) : undefined;
        if (!keyRecord?.person) {
            return res.status(401).json({ error: 'API key required' });
        }
        const raw = String(body.lookup_visibility || body.visibility || 'private').toLowerCase();
        const visibility = raw === 'org' || raw === 'public' ? 'org' : 'private';

        // Per-namespace publishing (preferred): body.namespace present.
        const namespace = typeof body.namespace === 'string' ? body.namespace.trim() : '';
        if (namespace) {
            const namespaces = await setNamespaceVisibility({
                registry: req.params.name,
                namespace,
                visibility,
                set_by: keyRecord.person
            });
            return res.json({ success: true, registry: req.params.name, public_namespaces: namespaces });
        }

        // Whole-registry visibility (coarse).
        const registry = await setLookupVisibility({
            registry: req.params.name,
            visibility,
            set_by: keyRecord.person
        });
        return res.json({ success: true, registry });
    } catch (err) {
        return handleError(res, err, 'Failed to set lookup visibility');
    }
});

app.get('/v1/registries/:name/public', requireAuth('read'), async (req: Request, res: Response) => {
    try {
        const namespaces = await listPublicNamespaces(req.params.name);
        return res.json({ registry: req.params.name, public_namespaces: namespaces, count: namespaces.length });
    } catch (err) {
        return handleError(res, err, 'Failed to list public namespaces');
    }
});

app.post('/v1/registries', allowPublicOrgCreate(), async (req: Request, res: Response) => {
    try {
        const body = bodyAsRecord(req);
        const result = await initRegistry({
            name: String(body.name || ''),
            person: String(body.person || ''),
            description: typeof body.description === 'string' ? body.description : undefined,
            git_url: typeof body.git_url === 'string' ? body.git_url : undefined,
            parent_registry:
                typeof body.parent_registry === 'string' ? body.parent_registry : undefined,
            api_key: typeof body.api_key === 'string' ? body.api_key : undefined,
            public_key: typeof body.public_key === 'string' ? body.public_key : undefined,
            // Origin must not recurse into its own upstream when mirroring.
            syncRemote: false
        });
        return res.json({ success: true, registry: result.registry, key: apiKeyView(result.key) });
    } catch (err) {
        return handleError(res, err, 'Failed to init registry');
    }
});

app.post('/v1/registries/:name/join', limitPublicJoin, async (req: Request, res: Response) => {
    try {
        const body = bodyAsRecord(req);
        const person = String(body.person || '').trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,79}$/.test(person)) {
            return res.status(400).json({ error: 'Invalid person name' });
        }
        const candidateKey = typeof body.candidate_api_key === 'string'
            ? body.candidate_api_key.trim()
            : '';
        if (candidateKey && (!candidateKey.startsWith('uf_') || candidateKey.length > 256)) {
            return res.status(400).json({ error: 'Invalid candidate device key' });
        }
        const request = await requestJoin({
            registry: req.params.name,
            person,
            message: typeof body.message === 'string' ? body.message : undefined
        });
        if (candidateKey) {
            const existing = await getApiKeyByPerson(person);
            if (existing && !secretMatchesStored(existing.api_key, candidateKey)) {
                return res.status(409).json({
                    error: 'This person already has a different device key; use a distinct agent identity'
                });
            }
            const publicKey = typeof body.public_key === 'string' ? body.public_key.trim() : undefined;
            if (!existing || (publicKey && publicKey !== existing.public_key)) {
                await createApiKey({
                    person,
                    api_key: candidateKey,
                    public_key: publicKey,
                    enabled: existing ? existing.enabled : false,
                    registry_name: request.registry_name,
                    namespaces: existing?.namespaces ?? ['*'],
                    scopes: existing?.scopes ?? ['read', 'write']
                });
            }
        }
        return res.json({ success: true, request });
    } catch (err) {
        return handleError(res, err, 'Failed to request join');
    }
});

app.get('/v1/registries/:name/requests', requireAuth('read'), async (req: Request, res: Response) => {
    try {
        const caller = await findApiKeyBySecret(getApiKey(req));
        const registry = await getRegistry(req.params.name);
        if (!caller || !registry || caller.person !== registry.owner_person) {
            return res.status(403).json({ error: 'Only the registry owner may list join requests' });
        }
        const requests = await listJoinRequests(req.params.name);
        return res.json({ requests, count: requests.length });
    } catch (err) {
        return handleError(res, err, 'Failed to list join requests');
    }
});

app.post('/v1/registries/:name/approve', requireAuth('write'), async (req: Request, res: Response) => {
    try {
        const body = bodyAsRecord(req);
        const caller = await findApiKeyBySecret(getApiKey(req));
        const registry = await getRegistry(req.params.name);
        if (!caller || !registry || caller.person !== registry.owner_person) {
            return res.status(403).json({ error: 'Only the registry owner may approve join requests' });
        }
        // Attribute approval to the authenticated owner; never trust a caller-supplied owner name.
        const result = await approveJoin({
            registry: req.params.name,
            person: String(body.person || ''),
            approved_by: caller.person,
            pull: body.pull === true
        });
        return res.json({ success: true, ...result, key: apiKeyView(result.key) });
    } catch (err) {
        return handleError(res, err, 'Failed to approve join');
    }
});

app.post('/v1/registries/:name/suspend', requireAuth('write'), async (req: Request, res: Response) => {
    try {
        const body = bodyAsRecord(req);
        const result = await suspendJoin({
            registry: req.params.name,
            person: String(body.person || ''),
            suspended_by: String(body.suspended_by || body.approved_by || '')
        });
        return res.json({ success: true, ...result, key: apiKeyView(result.key) });
    } catch (err) {
        return handleError(res, err, 'Failed to suspend member');
    }
});

function getFormat(req: Request): FormatType {
    const format = req.query.format as string | undefined;
    if (format === 'json' || format === 'text' || format === 'yaml' || format === 'env') {
        return format;
    }
    return 'json';
}

function getApiKey(req: Request): string | undefined {
    const headerKey = req.header('x-api-key');
    if (headerKey) {
        return headerKey;
    }

    const queryKey = req.query.key;
    if (typeof queryKey === 'string') {
        return queryKey;
    }

    if (Array.isArray(queryKey)) {
        const first = queryKey[0];
        return typeof first === 'string' ? first : undefined;
    }

    return undefined;
}

/** Platform / wildcard keys may attribute ops events to any org (or `_platform`). */
function apiKeyCanCrossRegistryOps(key: ApiKeyRecord | undefined): boolean {
    if (!key) return false;
    if (!key.namespaces.length) return true;
    return key.namespaces.includes('*');
}

/**
 * Resolve org registry for fact/sync ops.
 * Priority: URL path (/v1/registries/:registryName/…) → query/body registry_name → key default.
 * Authorize by membership (or platform wildcard key), not by a single key.registry_name binding.
 */
async function resolveRequestRegistry(req: Request): Promise<string> {
    const secret = getApiKey(req);
    const keyRecord = secret ? await findApiKeyBySecret(secret) : undefined;

    const pathRegistry =
        typeof req.params.registryName === 'string' ? req.params.registryName.trim() : undefined;
    const bodyReg =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? (req.body as Record<string, unknown>).registry_name
            : undefined;
    const requested =
        pathRegistry ??
        getQueryString(req, 'registry_name') ??
        (typeof bodyReg === 'string' ? bodyReg.trim() : undefined);

    let defaultRegistry = keyRecord?.registry_name?.trim() || null;
    if (!defaultRegistry && keyRecord?.person) {
        defaultRegistry = await resolveActiveRegistry(keyRecord.person);
    }

    const registryName = requested || defaultRegistry;
    if (!registryName) {
        const err = new Error(
            'No registry specified. Use /v1/registries/<name>/facts/… or set active registry (uni init / uni join).'
        );
        (err as Error & { status?: number }).status = 400;
        throw err;
    }

    if (keyRecord && !apiKeyCanCrossRegistryOps(keyRecord)) {
        const membership = await getPersonMembership(keyRecord.person, registryName);
        if (!membership) {
            let defaultRegistry = keyRecord.registry_name?.trim() || null;
            if (!defaultRegistry) {
                defaultRegistry = await resolveActiveRegistry(keyRecord.person);
            }
            if (
                defaultRegistry &&
                (await isExplicitLookupTargetRegistry(defaultRegistry, registryName).catch(() => false))
            ) {
                const err = new Error(
                    `Registry '${registryName}' is reachable only via namespace lookup (read-only). ` +
                        `Members of '${defaultRegistry}' can read published facts there but cannot write or push. ` +
                        `Join '${registryName}' to contribute, or promote a fact into a writable namespace.`
                );
                (err as Error & { status?: number }).status = 403;
                throw err;
            }
            const err = new Error(
                `Not a member of registry '${registryName}'. Join first: uni join ${registryName}`
            );
            (err as Error & { status?: number }).status = 403;
            throw err;
        }
    }

    return registryName;
}

/**
 * Ops tenancy: default = key registry; any key may use `_platform`;
 * wildcard (`*`) keys may set any registry_name.
 */
async function resolveOpsRegistry(req: Request, requested?: string | null): Promise<string> {
    const secret = getApiKey(req);
    const keyRecord = secret ? await findApiKeyBySecret(secret) : undefined;
    const want = typeof requested === 'string' && requested.trim() ? requested.trim() : null;

    if (want === '_platform') {
        return '_platform';
    }
    if (want && apiKeyCanCrossRegistryOps(keyRecord)) {
        return want;
    }

    let registryName = keyRecord?.registry_name?.trim() || null;
    if (!registryName && keyRecord?.person) {
        registryName = await resolveActiveRegistry(keyRecord.person);
    }
    if (!registryName) {
        if (!want) return '_platform';
        const err = new Error('API key has no registry_name');
        (err as Error & { status?: number }).status = 400;
        throw err;
    }

    if (want && want !== registryName) {
        const err = new Error(`registry_name must match API key registry '${registryName}'`);
        (err as Error & { status?: number }).status = 403;
        throw err;
    }
    return registryName;
}

function getQueryString(req: Request, name: string): string | undefined {
    const value = req.query[name];
    if (typeof value === 'string') {
        return value;
    }
    if (Array.isArray(value)) {
        const first = value[0];
        return typeof first === 'string' ? first : undefined;
    }
    return undefined;
}

function getQueryBoolean(req: Request, name: string): boolean | undefined {
    const value = getQueryString(req, name);
    if (value === undefined) {
        return undefined;
    }

    return ['1', 'true', 'yes'].includes(value.toLowerCase());
}

function getQueryNumber(req: Request, name: string): number | undefined {
    const value = getQueryString(req, name);
    if (value === undefined) {
        return undefined;
    }

    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}

function wantsMetadata(req: Request): boolean {
    return getQueryBoolean(req, 'include_metadata') === true || getQueryBoolean(req, 'metadata') === true;
}

function bodyAsRecord(req: Request): Record<string, unknown> {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        throw new Error('Request body must be a JSON object');
    }

    return req.body as Record<string, unknown>;
}

function sendFormatted(res: Response, facts: FactData[], format: FormatType) {
    const formatted = formatFacts(facts, format);

    if (format === 'json') {
        res.type('application/json');
    } else if (format === 'yaml') {
        res.type('text/yaml');
    } else {
        res.type('text/plain');
    }

    return res.send(formatted);
}

function handleError(res: Response, err: unknown, fallback: string) {
    const message = err instanceof Error ? err.message : fallback;
    console.error(err);
    const statusCode =
        typeof err === 'object' && err && 'status' in err && typeof (err as { status: unknown }).status === 'number'
            ? (err as { status: number }).status
            : /already exists/i.test(message)
              ? 409
              : 400;
    return res.status(statusCode).json({ error: message });
}

async function filterAuthorized<T>(
    items: T[],
    apiKey: string | undefined,
    namespaceOf: (item: T) => string,
    scope: 'read' | 'write' = 'read'
): Promise<T[]> {
    const out: T[] = [];
    for (const item of items) {
        if (await hasAccess(apiKey, namespaceOf(item), scope)) {
            out.push(item);
        }
    }
    return out;
}

app.get('/v1/agent-profiles', requireAuth('read'), async (_req: Request, res: Response) => {
    try {
        const profiles = await listAgentProfiles();
        return res.json({ profiles, count: profiles.length });
    } catch (err) {
        return handleError(res, err, 'Failed to list agent profiles');
    }
});

app.get('/v1/registry/metadata', requireAuth('read'), async (_req: Request, res: Response) => {
    try {
        return res.json(await getRegistryMetadata());
    } catch (err) {
        return handleError(res, err, 'Failed to load registry metadata');
    }
});

app.get('/v1/agent-profiles/:id', requireAuth('read'), async (req: Request, res: Response) => {
    try {
        const row = await getAgentProfileRow(req.params.id);
        if (!row) {
            return res.status(404).json({ error: `Agent profile '${req.params.id}' not found` });
        }

        const profiles = await listAgentProfiles();
        const profile = profiles.find(item => item.id === req.params.id);
        return res.json({ profile });
    } catch (err) {
        return handleError(res, err, 'Failed to load agent profile');
    }
});

app.get('/v1/agent-profiles/:id/relevant-facts', requireAuth('read'), async (req: Request, res: Response) => {
    const apiKey = getApiKey(req);

    try {
        const registry = await resolveRequestRegistry(req);
        const relevance = await findRelevantFacts({
            registry_name: registry,
            profile_id: req.params.id,
            namespace: getQueryString(req, 'namespace'),
            subject: getQueryString(req, 'subject'),
            scope: getQueryString(req, 'scope'),
            intent: getQueryString(req, 'intent'),
            actionability: getQueryString(req, 'actionability'),
            fact_type: getQueryString(req, 'fact_type'),
            status: getQueryString(req, 'status'),
            include_inactive: getQueryBoolean(req, 'include_inactive'),
            include_review: getQueryBoolean(req, 'include_review'),
            limit: getQueryNumber(req, 'limit'),
            query: getQueryString(req, 'q'),
            registry_channel: getQueryString(req, 'registry_channel'),
            published_only: getQueryBoolean(req, 'published_only'),
            lookup: getQueryBoolean(req, 'lookup')
        });

        const results = await filterAuthorized(
            relevance.results,
            apiKey,
            result => result.fact.namespace
        );
        return res.json({
            profile: relevance.profile,
            results,
            count: results.length
        });
    } catch (err) {
        return handleError(res, err, 'Failed to find relevant facts');
    }
});


app.get('/v1/agent-profiles/:id/pull', requireAuth('read'), async (req: Request, res: Response) => {
    const apiKey = getApiKey(req);

    try {
        const registry = await resolveRequestRegistry(req);
        const relevance = await pullFactsForAgent({
            registry_name: registry,
            profile_id: req.params.id,
            namespace: getQueryString(req, 'namespace'),
            subject: getQueryString(req, 'subject'),
            scope: getQueryString(req, 'scope'),
            intent: getQueryString(req, 'intent'),
            actionability: getQueryString(req, 'actionability'),
            fact_type: getQueryString(req, 'fact_type'),
            status: getQueryString(req, 'status'),
            include_inactive: getQueryBoolean(req, 'include_inactive'),
            include_review: getQueryBoolean(req, 'include_review'),
            limit: getQueryNumber(req, 'limit'),
            query: getQueryString(req, 'q')
        });

        const results = await filterAuthorized(
            relevance.results,
            apiKey,
            result => result.fact.namespace
        );
        return res.json({
            profile: relevance.profile,
            results,
            count: results.length
        });
    } catch (err) {
        return handleError(res, err, 'Failed to pull facts for agent profile');
    }
});
const createOrUpdateAgentProfile = async (req: Request, res: Response) => {
    try {
        const result = await upsertAgentProfile(req.params.id, bodyAsRecord(req));
        console.log(`[unifact] ${result.action}: agent profile ${req.params.id}`);
        return res.json(result);
    } catch (err) {
        return handleError(res, err, 'Failed to upsert agent profile');
    }
};

app.post('/v1/agent-profiles/:id', requireAuth('write'), createOrUpdateAgentProfile);
app.put('/v1/agent-profiles/:id', requireAuth('write'), createOrUpdateAgentProfile);

app.post('/v1/agent-profiles/:id/facts/:namespace/:key', requireAuth('write'), async (req: Request, res: Response) => {
    try {
        const registry = await resolveRequestRegistry(req);
        const result = await proposeFactFromProfile(registry, req.params.id, req.params.namespace, req.params.key, bodyAsRecord(req));
        console.log(`[unifact] ${result.action}: ${req.params.namespace}/${req.params.key} from profile ${req.params.id}`);
        return res.json(result);
    } catch (err) {
        return handleError(res, err, 'Failed to propose fact from agent profile');
    }
});

app.delete('/v1/agent-profiles/:id', requireAuth('write'), async (req: Request, res: Response) => {
    try {
        const deleted = await deleteAgentProfile(req.params.id);
        if (!deleted) {
            return res.status(404).json({ error: `Agent profile '${req.params.id}' not found` });
        }

        console.log(`[unifact] Deleted agent profile: ${req.params.id}`);
        return res.json({ success: true });
    } catch (err) {
        return handleError(res, err, 'Failed to delete agent profile');
    }
});

/**
 * Rewrite /v1/registries/:registryName/{facts|audit|sync}/… → /v1/{facts|audit|sync}/…
 * so registry is explicit in the URL while handlers stay shared.
 */
app.use((req, _res, next) => {
    const match = req.path.match(/^\/v1\/registries\/([^/]+)\/(facts|audit|sync|code-graphs)(\/.*)?$/);
    if (!match) return next();
    const registryName = decodeURIComponent(match[1]);
    const section = match[2];
    const rest = match[3] || '';
    req.params = { ...req.params, registryName };
    if (!req.query.registry_name) req.query.registry_name = registryName;
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    req.url = `/v1/${section}${rest}${qs}`;
    return next();
});

app.get('/v1/code-graphs', requireAuth('read'), async (req: Request, res: Response) => {
    try {
        if (db.backend !== 'postgres') {
            return res.status(501).json({
                error: 'Code graphs are stored on the origin Postgres. Pull them from origin.'
            });
        }
        const registry = await resolveRequestRegistry(req);
        const at = getQueryString(req, 'at');
        const history = getQueryBoolean(req, 'history') === true;
        if (at && history) {
            return res.status(400).json({ error: 'Pass at or history, not both.' });
        }
        const graphs = await listCodeGraphs(db, {
            registry,
            repo: getQueryString(req, 'repo'),
            scanner: getQueryString(req, 'scanner'),
            at,
            history,
            includeGraph: getQueryBoolean(req, 'include_graph') === true
        });
        return res.json({ registry_name: registry, graphs, count: graphs.length });
    } catch (err) {
        if (err instanceof CodeGraphError) {
            return res.status(err.status).json({ error: err.message });
        }
        return handleError(res, err, 'Failed to list code graphs');
    }
});

app.get('/v1/facts/_search', requireAuth('read'), async (req: Request, res: Response) => {
    const query = req.query.q as string | undefined;
    const format = getFormat(req);
    const apiKey = getApiKey(req);

    if (!query) {
        return res.status(400).json({ error: "Missing search term parameter 'q'" });
    }

    try {
        const registry = await resolveRequestRegistry(req);
        const useLookup = getQueryBoolean(req, 'lookup') !== false;
        const facts = await searchFactsWithLookup(registry, query, { lookup: useLookup });
        const authorizedMatches = await filterAuthorized(facts, apiKey, match => match.namespace);

        if (format === 'json') {
            return res.json({
                registry,
                lookup: useLookup,
                results: authorizedMatches,
                count: authorizedMatches.length
            });
        }

        return sendFormatted(res, authorizedMatches, format);
    } catch (err) {
        console.error(err);
        return res.status(500).json({ error: 'Search execution failed' });
    }
});

app.get('/v1/facts/_relevant', requireAuth('read'), async (req: Request, res: Response) => {
    const apiKey = getApiKey(req);

    try {
        const registry = await resolveRequestRegistry(req);
        const relevance = await findRelevantFacts({
            registry_name: registry,
            profile_id: getQueryString(req, 'profile_id'),
            namespace: getQueryString(req, 'namespace'),
            subject: getQueryString(req, 'subject'),
            scope: getQueryString(req, 'scope'),
            intent: getQueryString(req, 'intent'),
            actionability: getQueryString(req, 'actionability'),
            fact_type: getQueryString(req, 'fact_type'),
            status: getQueryString(req, 'status'),
            include_inactive: getQueryBoolean(req, 'include_inactive'),
            include_review: getQueryBoolean(req, 'include_review'),
            limit: getQueryNumber(req, 'limit'),
            query: getQueryString(req, 'q'),
            registry_channel: getQueryString(req, 'registry_channel'),
            published_only: getQueryBoolean(req, 'published_only'),
            lookup: getQueryBoolean(req, 'lookup')
        });

        const results = await filterAuthorized(
            relevance.results,
            apiKey,
            result => result.fact.namespace
        );
        return res.json({
            profile: relevance.profile,
            results,
            count: results.length
        });
    } catch (err) {
        return handleError(res, err, 'Failed to find relevant facts');
    }
});

app.get('/v1/facts/_review-queue', requireAuth('read'), async (req: Request, res: Response) => {
    const apiKey = getApiKey(req);

    try {
        const registry = await resolveRequestRegistry(req);
        const queue = await listReviewQueue({
            registry_name: registry,
            namespace: getQueryString(req, 'namespace'),
            limit: getQueryNumber(req, 'limit')
        });
        const facts = await filterAuthorized(queue.facts, apiKey, fact => fact.namespace);
        return res.json({
            facts,
            count: facts.length
        });
    } catch (err) {
        return handleError(res, err, 'Failed to load review queue');
    }
});

/** Distinct namespaces with facts in the caller's org registry (plus parent lookup). */
app.get('/v1/facts/_namespaces', requireAuth('read'), async (req: Request, res: Response) => {
    const apiKey = getApiKey(req);
    try {
        const registry = await resolveRequestRegistry(req);
        const useLookup = getQueryBoolean(req, 'lookup') !== false;
        const namespaces = await listNamespacesWithLookup(registry, { lookup: useLookup });
        const allowed = await filterAuthorized(
            namespaces.map(namespace => ({ namespace })),
            apiKey,
            row => row.namespace
        );
        const lookups = useLookup ? await listNamespaceLookups(registry) : [];
        return res.json({
            registry,
            lookups,
            namespaces: allowed.map(row => row.namespace),
            count: allowed.length
        });
    } catch (err) {
        return handleError(res, err, 'Failed to list namespaces');
    }
});


app.get('/v1/facts/:namespace/:key/versions', requireAuth('read'), async (req: Request, res: Response) => {
    const { namespace, key } = req.params;

    try {
        const registry = await resolveRequestRegistry(req);
        const versions = await listFactVersions(registry, namespace, key);
        return res.json({ namespace, key, versions, count: versions.length });
    } catch (err) {
        return handleError(res, err, 'Failed to load fact versions');
    }
});

/** Point-in-time: production-lifecycle fact at timestamp T (unix ms or ISO). */
app.get('/v1/facts/:namespace/:key/as-of', requireAuth('read'), async (req: Request, res: Response) => {
    const { namespace, key } = req.params;
    const at = getQueryString(req, 'at');
    if (!at) {
        return res.status(400).json({ error: 'Query parameter at is required (unix ms or ISO-8601)' });
    }

    try {
        const registry = await resolveRequestRegistry(req);
        return res.json(await getFactAsOf(registry, namespace, key, at));
    } catch (err) {
        return handleError(res, err, 'Failed to get fact as of timestamp');
    }
});

app.post('/v1/facts/:namespace/:key/review', requireAuth('write'), async (req: Request, res: Response) => {
    const { namespace, key } = req.params;

    try {
        const registry = await resolveRequestRegistry(req);
        return res.json(await reviewFact(registry, namespace, key, bodyAsRecord(req)));
    } catch (err) {
        return handleError(res, err, 'Failed to review fact');
    }
});

app.post('/v1/facts/:namespace/:key/approve', requireAuth('write'), async (req: Request, res: Response) => {
    const { namespace, key } = req.params;

    try {
        const registry = await resolveRequestRegistry(req);
        return res.json(await approveFact(registry, namespace, key, bodyAsRecord(req)));
    } catch (err) {
        return handleError(res, err, 'Failed to approve fact');
    }
});

app.post('/v1/facts/:namespace/:key/reject', requireAuth('write'), async (req: Request, res: Response) => {
    const { namespace, key } = req.params;

    try {
        const registry = await resolveRequestRegistry(req);
        return res.json(await rejectFact(registry, namespace, key, bodyAsRecord(req)));
    } catch (err) {
        return handleError(res, err, 'Failed to reject fact');
    }
});

app.post('/v1/facts/:namespace/:key/publish', requireAuth('write'), async (req: Request, res: Response) => {
    const { namespace, key } = req.params;

    try {
        const registry = await resolveRequestRegistry(req);
        return res.json(await publishFact(registry, namespace, key, bodyAsRecord(req)));
    } catch (err) {
        return handleError(res, err, 'Failed to publish fact');
    }
});

app.post('/v1/facts/:namespace/:key/feedback', requireAuth('write'), async (req: Request, res: Response) => {
    const { namespace, key } = req.params;

    try {
        const registry = await resolveRequestRegistry(req);
        return res.json(await feedbackFact(registry, namespace, key, bodyAsRecord(req)));
    } catch (err) {
        return handleError(res, err, 'Failed to open fact for feedback');
    }
});

app.post('/v1/facts/:namespace/:key/supersede', requireAuth('write'), async (req: Request, res: Response) => {
    const { namespace, key } = req.params;

    try {
        const registry = await resolveRequestRegistry(req);
        return res.json(await supersedeFact(registry, namespace, key, bodyAsRecord(req)));
    } catch (err) {
        return handleError(res, err, 'Failed to supersede fact');
    }
});

app.post('/v1/facts/:namespace/:key/retract', requireAuth('write'), async (req: Request, res: Response) => {
    const { namespace, key } = req.params;

    try {
        const registry = await resolveRequestRegistry(req);
        return res.json(await retractFact(registry, namespace, key, bodyAsRecord(req)));
    } catch (err) {
        return handleError(res, err, 'Failed to retract fact');
    }
});
app.get('/v1/facts/:namespace/:key/audit', requireAuth('read'), async (req: Request, res: Response) => {
    const { namespace, key } = req.params;

    try {
        const registry = await resolveRequestRegistry(req);
        const logs = await listFactAudit(registry, namespace, key);

        return res.json({
            namespace,
            key,
            history: logs,
            count: logs.length
        });
    } catch (err) {
        console.error(err);
        return res.status(500).json({ error: 'Internal database error' });
    }
});

/** Org-scoped audit export for compliance / SIEM handoff. */
app.get('/v1/audit', requireAuth('read'), async (req: Request, res: Response) => {
    try {
        const registry = await resolveRequestRegistry(req);
        const format = String(req.query.format || 'json').toLowerCase();
        const limit = req.query.limit ? Number(req.query.limit) : undefined;
        const since = req.query.since ? Number(req.query.since) : undefined;
        const rows = await exportAuditLog(registry, { limit, since });
        if (format === 'csv') {
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="unifact-audit-${registry}.csv"`);
            return res.send(formatAuditExportCsv(rows));
        }
        return res.json({ registry, count: rows.length, entries: rows });
    } catch (err) {
        return handleError(res, err, 'Failed to export audit log');
    }
});

/** Increment an org-scoped ops counter (errors / calls). Not a fact. */
app.post('/v1/ops/events', requireAuth('write'), async (req: Request, res: Response) => {
    try {
        const body = bodyAsRecord(req);
        const kindRaw = String(body.kind || 'error').toLowerCase();
        const kind: OpsEventKind = kindRaw === 'call' ? 'call' : 'error';
        const registry = await resolveOpsRegistry(
            req,
            typeof body.registry_name === 'string' ? body.registry_name : null
        );
        const event = await trackOpsEvent({
            registry_name: registry,
            kind,
            event_code: String(body.event_code || body.code || ''),
            label: String(body.label || body.event_code || body.code || 'ops event'),
            extra_context:
                typeof body.extra_context === 'string'
                    ? body.extra_context
                    : typeof body.meta === 'string'
                      ? body.meta
                      : null,
            env: typeof body.env === 'string' ? body.env : null,
            source: typeof body.source === 'string' ? body.source : null
        });
        return res.json({ success: true, event });
    } catch (err) {
        return handleError(res, err, 'Failed to track ops event');
    }
});

/** List ops events for the caller's org (wildcard keys may pass registry_name / omit for all). */
app.get('/v1/ops/events', requireAuth('read'), async (req: Request, res: Response) => {
    try {
        const secret = getApiKey(req);
        const keyRecord = secret ? await findApiKeyBySecret(secret) : undefined;
        const requested = getQueryString(req, 'registry_name');
        const kindRaw = getQueryString(req, 'kind');
        const kind: OpsEventKind | undefined =
            kindRaw === 'call' || kindRaw === 'error' ? kindRaw : undefined;
        const limit = req.query.limit ? Number(req.query.limit) : 100;

        let registryFilter: string | undefined;
        if (apiKeyCanCrossRegistryOps(keyRecord)) {
            registryFilter = requested || undefined;
        } else {
            registryFilter = await resolveOpsRegistry(req, requested);
        }

        const events = await listOpsEvents({
            registry_name: registryFilter,
            kind,
            limit
        });
        return res.json({
            registry: registryFilter ?? null,
            count: events.length,
            events
        });
    } catch (err) {
        return handleError(res, err, 'Failed to list ops events');
    }
});

app.get('/v1/facts/:namespace/:key', requireAuth('read'), async (req: Request, res: Response) => {
    const { namespace, key } = req.params;
    const format = getFormat(req);
    const asOf = getQueryString(req, 'as_of') || getQueryString(req, 'at');

    try {
        const registry = await resolveRequestRegistry(req);
        if (asOf) {
            return res.json(await getFactAsOf(registry, namespace, key, asOf));
        }
        const useLookup = getQueryBoolean(req, 'lookup') !== false;
        const fact = await getFactWithLookup(registry, namespace, key, { lookup: useLookup });
        if (!fact) {
            return res.status(404).json({ error: `Fact '${key}' not found in namespace '${namespace}'` });
        }

        if (format === 'json') {
            return res.json({ fact, lookup: useLookup });
        }

        return sendFormatted(res, [fact], format);
    } catch (err) {
        console.error(err);
        return res.status(500).json({ error: 'Internal database error' });
    }
});

app.get('/v1/facts/:namespace', requireAuth('read'), async (req: Request, res: Response) => {
    const { namespace } = req.params;
    const format = getFormat(req);
    const asOf = getQueryString(req, 'as_of') || getQueryString(req, 'at');

    try {
        const registry = await resolveRequestRegistry(req);
        if (asOf) {
            return res.json(await listFactsAsOf(registry, namespace, asOf));
        }
        const useLookup = getQueryBoolean(req, 'lookup') !== false;
        const registryChannel = getQueryString(req, 'registry_channel');
        let facts = await listFactsWithLookup(registry, namespace, { lookup: useLookup });
        if (registryChannel) {
            facts = facts.filter(fact => fact.registry_channel === registryChannel);
        }

        if (format === 'json' && wantsMetadata(req)) {
            return res.json({ namespace, registry, lookup: useLookup, facts, count: facts.length });
        }

        return sendFormatted(res, facts, format);
    } catch (err) {
        console.error(err);
        return res.status(500).json({ error: 'Internal database error' });
    }
});

app.post('/v1/facts/_batch', async (req: Request, res: Response) => {
    const { namespaces } = req.body;
    const format = getFormat(req);
    const apiKey = getApiKey(req);

    if (!namespaces || !Array.isArray(namespaces)) {
        return res.status(400).json({ error: "Missing array 'namespaces' in request body" });
    }

    for (const namespace of namespaces) {
        if (!(await hasAccess(apiKey, namespace, 'read'))) {
            return res.status(403).json({ error: `Forbidden: API key does not have read access to namespace '${namespace}'` });
        }
    }

    try {
        const registry = await resolveRequestRegistry(req);
        const useLookup = getQueryBoolean(req, 'lookup') !== false;
        const facts = (await Promise.all(
            namespaces.map(async namespace =>
                listFactsWithLookup(registry, String(namespace), { lookup: useLookup })
            )
        )).flat();

        if (format === 'json' && wantsMetadata(req)) {
            return res.json({ facts, count: facts.length, registry, lookup: useLookup });
        }

        return sendFormatted(res, facts, format);
    } catch (err) {
        console.error(err);
        return res.status(500).json({ error: 'Internal database error' });
    }
});

const createOrUpdateFact = async (req: Request, res: Response) => {
    const { namespace, key } = req.params;

    try {
        const registry = await resolveRequestRegistry(req);
        const secret = getApiKey(req);
        const keyRecord = secret ? await findApiKeyBySecret(secret) : undefined;
        if (keyRecord?.person) {
            await assertCanWriteRegistry(keyRecord.person, registry);
        }
        const result = await upsertFact(registry, namespace, key, bodyAsRecord(req));
        console.log(`[unifact] ${result.action}: ${namespace}/${key}`);
        return res.json(result);
    } catch (err) {
        return handleError(res, err, 'Failed to upsert fact');
    }
};

app.post('/v1/facts/:namespace/:key', requireAuth('write'), createOrUpdateFact);
app.put('/v1/facts/:namespace/:key', requireAuth('write'), createOrUpdateFact);

app.delete('/v1/facts/:namespace/:key', requireAuth('write'), async (req: Request, res: Response) => {
    const { namespace, key } = req.params;

    try {
        const registry = await resolveRequestRegistry(req);
        const deleted = await deleteFact(registry, namespace, key);
        if (!deleted) {
            return res.status(404).json({ error: `Fact '${key}' not found in namespace '${namespace}'` });
        }

        console.log(`[unifact] Deleted: ${namespace}/${key}`);
        return res.json({ success: true });
    } catch (err) {
        console.error(err);
        return res.status(500).json({ error: 'Internal database error' });
    }
});

// Backward-compatible upstream staging endpoints.
app.get('/v1/sync/status', requireAuth('read'), async (req: Request, res: Response) => {
    try {
        const status = await getSyncStatus();
        return res.json(status);
    } catch (err) {
        console.error(err);
        return res.status(500).json({ error: 'Failed to get sync status' });
    }
});

app.post('/v1/sync/pull', requireAuth('write'), async (req: Request, res: Response) => {
    const { namespaces } = req.body;

    try {
        const result = await pullFactsFromRemote(namespaces);
        console.log(`[unifact] Upstream pull: ${result.pulled} pulled, ${result.skipped} skipped, ${result.conflicts} conflicts`);
        return res.json(result);
    } catch (err) {
        console.error(err);
        return res.status(500).json({ error: err instanceof Error ? err.message : 'Pull failed' });
    }
});

app.post('/v1/sync/push', requireAuth('write'), async (req: Request, res: Response) => {
    const body = bodyAsRecord(req);
    const selectors = Array.isArray(body.selectors)
        ? body.selectors.map(String)
        : Array.isArray(body.namespaces)
          ? body.namespaces.map(String)
          : undefined;

    try {
        const result = await pushFactsToRemote(selectors);
        console.log(`[unifact] Upstream push: ${result.pushed} pushed, ${result.failed} failed`);
        return res.json(result);
    } catch (err) {
        console.error(err);
        return res.status(500).json({ error: err instanceof Error ? err.message : 'Push failed' });
    }
});

const port = Number(PORT);
app.listen(port, '0.0.0.0', () => {
    console.log(`UniFact fact store server active at http://0.0.0.0:${port}`);
    console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log(`Database backend: ${db.backend} (${db.name})`);
});
