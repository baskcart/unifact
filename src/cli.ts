#!/usr/bin/env node
import 'dotenv/config';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'fs';
import { dirname, join, relative, resolve as resolvePath } from 'path';
import { getMetadataFromGitUrl } from './git-metadata.js';
import { combineReadiness, scanEdge, staticReport } from './quantum.js';
import {
    createApiKey,
    getActiveLocalApiKey,
    getApiKeyByPerson,
    listApiKeys,
    recoverableSecret,
    setApiKeyEnabled,
    usePerson
} from './keys.js';
import { requestAuthHeaders } from './keyMaterial.js';
import {
    approveJoin,
    assertPersonMemberOfRegistry,
    focusRegistry,
    getTeam,
    initRegistry,
    listOrgPublicTargets,
    listPublicNamespaces,
    listRegistriesForPerson,
    parseJoinTarget,
    requestJoin,
    requireWorkingRegistry,
    resolveActiveRegistry,
    setLookupVisibility,
    setNamespaceVisibility,
    suspendJoin,
    type PersonRegistryMembership
} from './registry.js';
import {
    addNamespaceLookup,
    describeLookupResolution,
    getFactWithLookup,
    listFactsWithLookup,
    listNamespaceLookups,
    removeNamespaceLookup
} from './lookup.js';
import { sanitizeFactKey, suggestFactKey } from './suggest-key.js';
import { extractFactCandidates } from './extract.js';
import {
    bundleIndexMarkdown,
    factToOkfConcept,
    filterFactsForOkfExport,
    okfConceptToProposePayload,
    parseOkfDocument,
    relativePathForConceptId,
    serializeOkfConcept
} from './okf.js';
import { getSyncConfig, getRemoteBranchUrl } from './sync.js';
import {
    feedbackFact,
    getFactRow,
    getPushCollaborationContext,
    getSyncStatus,
    listFactsByChannels,
    publishFact,
    pullFactsFromRemote,
    parsePushSelector,
    pushFactsToRemote,
    upsertFact,
    exportAuditLog,
    formatAuditExportCsv,
    getFactAsOf,
    listFactsAsOf,
    listFactVersions,
    listFactAudit
} from './store.js';
import {
    compactAuditRows,
    formatHistoryAuditLines,
    formatHistoryVersionLines
} from './history-format.js';
import { checkProvenance } from './provenance.js';
import { parseJsonPayload } from './model.js';
import { listOpsEvents, type OpsEventKind } from './ops.js';
import { execFileSync } from 'child_process';
import {
    CodeGraphError,
    publishCodeGraph,
    readCodeGraphs,
    type ReleaseCheckout
} from './code-graphs.js';
import { db } from './db.js';
import {
    formatSpecCall,
    linkFactPath,
    parseLinkValue,
    parseUnispecInvocation,
    resolveLink,
    resolveSpec,
    resolveTemplate,
    specFactFromSnapshot,
    specFactPath,
    UnispecError,
    type FactSource,
    type SpecFact
} from './unispec.js';

const command = process.argv[2];
const args = process.argv.slice(3);

async function main() {
    switch (command) {
        case 'status':
            await statusCommand();
            break;
        case 'add':
            await addCommand(args);
            break;
        case 'publish':
            await publishCommand(args);
            break;
        case 'feedback':
            await feedbackCommand(args);
            break;
        case 'commit':
            await commitCommand(args);
            break;
        case 'init':
            await initCommand(args);
            break;
        case 'whoami':
        case 'who':
            await whoamiCommand();
            break;
        case 'use':
            await useCommand(args);
            break;
        case 'join':
            await joinCommand(args);
            break;
        case 'approve':
            await approveCommand(args);
            break;
        case 'suspend':
            await suspendCommand(args);
            break;
        case 'registries':
            await registriesCommand();
            break;
        case 'lookup':
            await lookupCommand(args);
            break;
        case 'public':
            await publicCommand(args);
            break;
        case 'discover':
            await discoverCommand(args);
            break;
        case 'team':
            await teamCommand(args);
            break;
        case 'facts':
            await factsCommand(args);
            break;
        case 'get':
            await getCommand(args);
            break;
        case 'list':
            await listCommand(args);
            break;
        case 'as-of':
            // Alias for `uni get <ns/key> --at …`
            await asOfCommand(args);
            break;
        case 'history':
            await historyCommand(args);
            break;
        case 'audit':
            await auditCommand(args);
            break;
        case 'ops':
            await opsCommand(args);
            break;
        case 'extract':
            await extractCommand(args);
            break;
        case 'export':
            await exportCommand(args);
            break;
        case 'import-okf':
            await importOkfCommand(args);
            break;
        case 'pull':
            await pullCommand(args);
            break;
        case 'push':
            await pushCommand(args);
            break;
        case 'code-graphs':
            await codeGraphsCommand(args);
            break;
        case 'code-graph':
            await codeGraphWriteCommand(args);
            break;
        case 'quantum':
            await quantumCommand(args);
            break;
        case 'spec':
            await specCommand(args);
            break;
        case 'key':
            await keyCommand(args);
            break;
        case 'meta':
            await metaCommand(args);
            break;
        default:
            printHelp();
            process.exit(1);
    }
}

function printHelp() {
    console.log('uni — UniFact registries and sync');
    console.log('');
    console.log('Usage: uni <command>');
    console.log('');
    console.log('Facts (local registry):');
    console.log('  add "<value>" [--key k] [--namespace policy] [--person you]');
    console.log('      → proposed (local agents can use it; production needs publish)');
    console.log('  publish <namespace/key> | publish --all [--person you]');
    console.log('      → published (solo: from proposed; multi-user: from review|feedback only)');
    console.log('  feedback <namespace/key> | feedback --all [--person you]');
    console.log('      → feedback (open for comments; not production)');
    console.log('  push [ns|ns/key|ns/pattern*]  — owner→feedback, others→review');
    console.log('');
    console.log('Identity (person name + key secret ≈ user id + password):');
    console.log('  whoami | who');
    console.log('  use <person>     # switch; creates local key if first time');
    console.log('');
    console.log('Registry (membership):');
    console.log('  init <Registry> [--person you]');
    console.log('  join <Registry|host/Registry>    # join as you (context)');
    console.log('  approve <Registry> [member]      # you (owner) approve member');
    console.log('  suspend <Registry> <member>      # you (owner) pause member');
    console.log('  team [Registry]                  # your registries only');
    console.log('  facts [Registry]                 # list facts (+ parent ns / lookups)');
    console.log('  get <namespace/key> [--at <iso|ms>]  # one fact (optional point-in-time)');
    console.log('  list <namespace> [--at <iso|ms>]     # namespace facts (optional point-in-time)');
    console.log('  as-of <namespace/key> --at <iso|ms>  # alias for get --at');
    console.log('  history <namespace/key> [--audit|--all] [--json] [--verbose]');
    console.log('      → lifecycle versions (default), audit diffs (--audit), or both (--all)');
    console.log('  extract <file.md> [--dry-run]    # doc → proposed facts (never auto-publish)');
    console.log('  export --okf <dir> [--namespace ns[,ns…]] [--channel published]');
    console.log('      → published facts as OKF markdown bundle (exchange / Gemini / git)');
    console.log('  import-okf <dir|file.md> [--dry-run] [--namespace company.imported]');
    console.log('      → OKF concepts → proposed facts only (never auto-publish)');
    console.log('  audit [--format json|csv]        # export org audit log (includes actor)');
    console.log('  ops events [--kind error|call] [--registry name]  # list ops_events');
    console.log('  registries                       # registries you own or belong to');
    console.log('');
    console.log('Namespace resolution:');
    console.log('  Parent  = implicit dotted hierarchy (sales.west → sales)');
    console.log('  Lookup  = explicit read path (one-time registration, read-only)');
    console.log('  lookup                           # list explicit lookups (active registry)');
    console.log('  lookup add <from-ns> <target>    # target = ns or Registry/ns');
    console.log('  lookup remove <from-ns> <target>');
    console.log('  lookup <from-ns>                 # show parent chain + lookups for a ns');
    console.log('  public                           # list org-public namespaces (active registry)');
    console.log('  public <namespace>               # mark a namespace org-public for lookup');
    console.log('  public off <namespace>           # make a namespace private again');
    console.log('  public --registry [Registry]     # (coarse) mark whole registry org-public');
    console.log('  discover                         # list org-public targets on this host');
    console.log('');
    console.log('Registry vs namespace (names must not collide):');
    console.log('  Registry  = tenancy / membership / who may write & push');
    console.log('  Namespace = topic folder inside a registry (dotted hierarchy)');
    console.log('  Create a registry when you need a separate join/approve boundary.');
    console.log('  Create a namespace when the same members group topics (sales.policy).');
    console.log('  Do not reuse a registry name as a namespace (or its first segment).');
    console.log('');
    console.log('Sync:');
    console.log('  status | pull | push [selectors…]  # push = home registry only');
    console.log('  code-graphs [--repo url] [--scanner name] [--at iso] [--history] [--include-graph]');
    console.log('      → read release code graphs from origin (no push)');
    console.log('  quantum edge <https-url>');
    console.log('      → public TLS grade, including whether the edge negotiated X25519MLKEM768');
    console.log('  quantum code <dir>');
    console.log('      → static findings for classical signatures and key agreement in source files');
    console.log('  code-graph write --registry Name --scanner name --ref branch --graph file.json [--repo url]');
    console.log('      → release job only. Uses CODE_GRAPHS_DATABASE_URL. Requires a clean release branch.');
    console.log('  spec <subject>/<target> [version]');
    console.log('      → published UniSpec. No version means the latest. Chat: unispec uuid7/java 3');
    console.log('  spec template [--company acme.com]');
    console.log('      → company template, else the shared one, else the built-in sections');
    console.log('  spec link <subject>/<target> [version]');
    console.log('      → published fact that links code to that spec version');
    console.log('');
    console.log('Advanced (technical):');
    console.log('  key list | key create --person <name> [--namespaces a,b] [--api-key uf_…] [--remote]');
    console.log('  key on|off --person <name>   # low-level; prefer approve / suspend');
    console.log('  meta <git-url>');
    console.log('  Enterprise pack: docs/enterprise-readiness.md');
    console.log('');
    console.log('First person: uni init Unifact --person admin');
    console.log('Others:       uni use alice && uni join host/Unifact');
    console.log('Owner:        uni use admin && uni approve Unifact alice');
    console.log('');
    console.log('Local fact loop:');
    console.log('  uni add "Returns are free within 30 days"');
    console.log('  uni publish policy/return_window');
    console.log('  uni push policy/return_window');
    console.log('  uni push policy/feeling_*');
}

function parseFlag(argv: string[], name: string): string | undefined {
    const idx = argv.indexOf(name);
    if (idx === -1) return undefined;
    return argv[idx + 1];
}

function hasFlag(argv: string[], name: string): boolean {
    return argv.includes(name);
}

const BOOLEAN_FLAGS = new Set([
    '--all',
    '--publish',
    '--pull',
    '--dry-run',
    '--audit',
    '--json',
    '--verbose'
]);

function positionalArgs(argv: string[]): string[] {
    const out: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg.startsWith('--')) {
            if (!BOOLEAN_FLAGS.has(arg) && argv[i + 1] && !argv[i + 1].startsWith('--')) {
                i += 1;
            }
            continue;
        }
        out.push(arg);
    }
    return out;
}

function parseFactPath(path: string): { namespace: string; key: string } {
    const slash = path.indexOf('/');
    if (slash <= 0 || slash === path.length - 1) {
        throw new Error(`Fact path must look like namespace/key (got '${path}')`);
    }
    return {
        namespace: path.slice(0, slash),
        key: path.slice(slash + 1)
    };
}

async function resolvePerson(argv: string[]): Promise<string> {
    const flagged = parseFlag(argv, '--person');
    if (flagged) return flagged;
    const active = await getActiveLocalApiKey();
    if (active?.person) return active.person;
    return 'local';
}

/** Current CLI identity — must have an enabled person key. */
async function requireContextPerson(argv?: string[]): Promise<string> {
    const flagged = argv ? parseFlag(argv, '--person') : undefined;
    if (flagged) return flagged;
    const active = await getActiveLocalApiKey();
    if (active?.person) return active.person;
    throw new Error(
        'No active person. Create one (uni init … --person you) or switch: uni use <person>'
    );
}

/** Actor for owner actions (approve/suspend). Prefer --by override, else context. */
async function requireActor(argv: string[]): Promise<string> {
    const by = parseFlag(argv, '--by');
    if (by) return by;
    const active = await getActiveLocalApiKey();
    if (active?.person) return active.person;
    throw new Error(
        'No active person. Switch to the owner: uni use <owner>'
    );
}

/** Suspend / key-off blocks local CLI writes for that person (same as API auth). */
async function assertPersonAccess(person: string): Promise<void> {
    const key = await getApiKeyByPerson(person);
    if (key && !key.enabled) {
        throw new Error(
            `Person '${person}' is suspended (access OFF). Owner restores with: uni approve <Registry> ${person}`
        );
    }
}

/** Working org for fact CLI commands (active person → requireWorkingRegistry). */
async function resolveWorkingRegistry(person?: string): Promise<string> {
    const who = person ?? (await resolvePerson([]));
    return requireWorkingRegistry(who);
}

async function whoamiCommand() {
    try {
        const active = await getActiveLocalApiKey();
        if (!active) {
            console.log('No active person. uni init <Registry> --person you');
            return;
        }
        const registry = await resolveActiveRegistry(active.person);
        console.log(`You are: ${active.person}`);
        console.log(`  Access: ${active.enabled ? 'on' : 'off'}`);
        console.log(`  Active registry: ${registry || '(none — uni init or uni join)'}`);
        if (registry) {
            try {
                const team = await getTeam(registry);
                const me = team.members.find((m) => m.person === active.person);
                const role =
                    me?.status === 'owner' || me?.role === 'owner'
                        ? 'owner'
                        : me?.status || 'member';
                console.log(`  Role: ${role}`);
            } catch {
                /* registry missing locally */
            }
        }
        console.log(`  Namespaces: ${active.namespaces.join(', ') || '(none)'}`);
        console.log('Switch: uni use <person>');
    } catch (error) {
        console.error('Error:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function useCommand(argv: string[]) {
    const person = argv[0] || parseFlag(argv, '--person');
    if (!person) {
        console.error('Usage: uni use <person>');
        process.exit(1);
    }
    try {
        const key = await usePerson(person);
        if (key.registry_name) {
            await focusRegistry(key.registry_name);
        }
        const registry = await resolveActiveRegistry(key.person);
        console.log(`Now acting as: ${key.person}`);
        if (registry) console.log(`  Active registry: ${registry}`);
        console.log('(Auth = this person name + key secret. Role comes from org membership.)');
    } catch (error) {
        console.error('Use failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function statusCommand() {
    try {
        const status = await getSyncStatus();
        const sync = await getSyncConfig();
        const person = sync.person;
        if (!person) {
            console.log('No active person. uni use <person> or uni init <Registry>');
            return;
        }

        const mine = await listRegistriesForPerson(person);
        let activeReg = await resolveActiveRegistry(person);
        if (activeReg && !mine.some((m) => m.registry.name === activeReg)) {
            // Don't show an active registry the person does not belong to.
            activeReg = mine[0]?.registry.name ?? null;
        }
        if (!activeReg && mine.length === 1) {
            activeReg = mine[0].registry.name;
        }

        console.log('Identity:');
        console.log(`  Person: ${person}`);
        console.log(`  Active registry: ${activeReg || '(none)'}`);
        console.log('');

        console.log('Your registries:');
        if (mine.length === 0) {
            console.log('  (none — uni init <Registry> or uni join <Registry>)');
        } else {
            for (const row of mine) {
                const mark = row.registry.name === activeReg ? '*' : ' ';
                let teamCount = '';
                try {
                    const team = await getTeam(row.registry.name);
                    teamCount = `  team=${team.members.length}`;
                } catch {
                    /* ignore */
                }
                console.log(
                    ` ${mark} ${row.registry.name}  role=${row.role}  status=${row.status}${teamCount}`
                );
            }
            console.log('  (* = active; uni use <person> focuses their org)');
        }

        if (activeReg) {
            console.log('');
            console.log(`Active: ${activeReg}`);
            try {
                const team = await getTeam(activeReg);
                const me = team.members.find((m) => m.person === person);
                const role =
                    me?.status === 'owner' || me?.role === 'owner'
                        ? 'owner'
                        : me?.status || 'unknown';
                console.log(`  Your role: ${role}`);
                console.log(`  Owner: ${team.owner}`);
                console.log('  Members:');
                for (const m of team.members) {
                    const label = m.status === 'owner' ? 'owner' : m.status;
                    console.log(`    ${label.padEnd(10)} ${m.access.padEnd(4)}  ${m.person}`);
                }
                console.log(`  uni team ${activeReg}`);
                try {
                    const lookups = await listNamespaceLookups(activeReg);
                    console.log(
                        `  Lookups: ${lookups.length === 0 ? '(none — uni lookup add <from> <target>)' : lookups.length}`
                    );
                    for (const row of lookups.slice(0, 8)) {
                        const target =
                            row.target_registry.toLowerCase() === activeReg.toLowerCase()
                                ? row.target_namespace
                                : `${row.target_registry}/${row.target_namespace}`;
                        console.log(`    ${row.from_namespace} → ${target} (read-only)`);
                    }
                    if (lookups.length > 8) console.log(`    … and ${lookups.length - 8} more`);
                } catch {
                    /* ignore */
                }
            } catch (error) {
                console.log(
                    `  (could not load team: ${error instanceof Error ? error.message : String(error)})`
                );
            }
        }

        console.log('');
        console.log('Upstream:');
        console.log(`  Enabled: ${status.enabled}`);
        console.log(`  Upstream URL: ${status.upstreamUrl || 'Not configured'}`);
    } catch (error) {
        console.error('Error:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

/**
 * uni add "<value>" — local proposed fact (visible to local agents).
 */
async function addCommand(argv: string[]) {
    try {
        const valueParts = positionalArgs(argv);
        const value = valueParts.join(' ').trim();
        if (!value) {
            console.error('Usage: uni add "<value>" [--key k] [--namespace policy] [--person you]');
            process.exit(1);
        }

        const namespaceFlag = parseFlag(argv, '--namespace') || 'policy';
        const keyFlag = parseFlag(argv, '--key');
        const person = await resolvePerson(argv);
        await assertPersonAccess(person);
        const registry = await resolveWorkingRegistry(person);

        const suggested = suggestFactKey(value, namespaceFlag);
        let key = keyFlag ? sanitizeFactKey(keyFlag) : suggested.key;
        if (!key) key = `fact_${Date.now().toString(36)}`;

        const existing = await getFactRow(registry, namespaceFlag, key);
        if (existing && !keyFlag) {
            key = sanitizeFactKey(`${key}_v2`) || `${key}_2`;
        }

        const result = await upsertFact(registry, namespaceFlag, key, {
            value,
            description: 'Added via uni add',
            fact_type: 'entity_fact',
            derivation: 'asserted',
            source: 'uni-cli',
            created_by: person,
            approval_status: 'pending',
            registry_channel: 'proposed',
            actionability: 'informational',
            priority: 'normal',
            change_reason: 'uni add',
            _event: 'propose'
        });

        const fact = result.fact;
        console.log(`Added ${fact.namespace}/${fact.key}`);
        console.log(`  channel: ${fact.registry_channel}`);
        console.log(`  value:   ${fact.value}`);
        if (!keyFlag) {
            console.log(`  key:     suggested (override with --key)`);
        }
        console.log('');
        console.log('Local agents can use this. Production needs:');
        console.log(`  uni publish ${fact.namespace}/${fact.key}`);
        console.log(`  uni feedback ${fact.namespace}/${fact.key}   # or open for comments`);
    } catch (error) {
        console.error('Add failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function resolveFactTargets(
    argv: string[],
    channels: string[],
    registryName: string
): Promise<Array<{ namespace: string; key: string }>> {
    const all = hasFlag(argv, '--all');
    const paths = positionalArgs(argv);
    if (all) {
        const facts = await listFactsByChannels(registryName, channels);
        return facts.map((f) => ({ namespace: f.namespace, key: f.key }));
    }
    if (paths.length === 0) {
        throw new Error('Provide <namespace/key> or --all');
    }
    return paths.map(parseFactPath);
}

/** Channels uni publish may promote (solo can publish proposed directly). */
async function publishSourceChannels(): Promise<string[]> {
    const person = await resolvePerson([]);
    const ctx = await getPushCollaborationContext(person);
    if (ctx.solo) {
        return ['proposed', 'review', 'feedback', 'working'];
    }
    // Multi-user: two-step — only review/feedback → published
    return ['review', 'feedback'];
}

/** uni publish <path>|--all — owner marks production truth. */
async function publishCommand(argv: string[]) {
    try {
        const person = await resolvePerson(argv);
        await assertPersonAccess(person);
        const registry = await resolveWorkingRegistry(person);
        const allowed = await publishSourceChannels();
        const targets = await resolveFactTargets(argv, allowed, registry);
        if (targets.length === 0) {
            console.log(
                `Nothing to publish (need channel: ${allowed.join(' | ')}).`
            );
            console.log('Multi-user: uni push first (→ feedback/review), then uni publish.');
            return;
        }
        const ctx = await getPushCollaborationContext(person);
        for (const { namespace, key } of targets) {
            const existing = await getFactRow(registry, namespace, key);
            if (!existing) {
                console.error(`Fact not found: ${namespace}/${key}`);
                process.exit(1);
            }
            if (!allowed.includes(existing.registry_channel)) {
                console.error(
                    `Cannot publish ${namespace}/${key} from channel '${existing.registry_channel}'.`
                );
                if (!ctx.solo) {
                    console.error(
                        'Multi-user: only review or feedback can be published. Push first, then publish.'
                    );
                } else {
                    console.error(`Allowed sources: ${allowed.join(', ')}`);
                }
                process.exit(1);
            }
            const provenance = checkProvenance({
                namespace,
                source: existing.source,
                evidence: parseJsonPayload(existing.evidence),
                change_reason: 'uni publish',
                forPublish: true
            });
            for (const warning of provenance.warnings) {
                console.warn(`Provenance warning ${namespace}/${key}: ${warning}`);
            }
            if (!provenance.ok) {
                console.error(`Cannot publish ${namespace}/${key}: ${provenance.errors.join('; ')}`);
                console.error(
                    'Set source (and evidence) on the fact, or adjust UNIFACT_REQUIRE_PROVENANCE / UNIFACT_PROVENANCE_MODE=warn'
                );
                process.exit(1);
            }
            const result = await publishFact(registry, namespace, key, {
                published_by: person,
                approved_by: person,
                change_reason: 'uni publish'
            });
            console.log(`Published ${result.fact.namespace}/${result.fact.key}`);
        }
    } catch (error) {
        console.error('Publish failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

/** uni feedback <path>|--all — owner opens for comments (not production). */
async function feedbackCommand(argv: string[]) {
    try {
        const person = await resolvePerson(argv);
        await assertPersonAccess(person);
        const registry = await resolveWorkingRegistry(person);
        const all = hasFlag(argv, '--all');
        const paths = positionalArgs(argv);
        let targets: Array<{ namespace: string; key: string }> = [];
        if (all) {
            const facts = await listFactsByChannels(registry, [
                'proposed',
                'review',
                'feedback',
                'working'
            ]);
            targets = facts.map((f) => ({ namespace: f.namespace, key: f.key }));
        } else if (paths.length >= 1) {
            targets = paths.map(parseFactPath);
        } else {
            throw new Error('Provide <namespace/key> or --all');
        }
        if (targets.length === 0) {
            console.log('Nothing to open for feedback.');
            return;
        }
        for (const { namespace, key } of targets) {
            const existing = await getFactRow(registry, namespace, key);
            if (!existing) {
                console.error(`Fact not found: ${namespace}/${key}`);
                process.exit(1);
            }
            const result = await feedbackFact(registry, namespace, key, {
                published_by: person,
                approved_by: person,
                change_reason: 'uni feedback'
            });
            console.log(`Feedback ${result.fact.namespace}/${result.fact.key} (channel=feedback)`);
        }
    } catch (error) {
        console.error('Feedback failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

/**
 * Legacy commit — prefer uni publish / uni feedback.
 * commit --publish → publish; otherwise working → proposed.
 */
async function commitCommand(argv: string[]) {
    if (hasFlag(argv, '--publish')) {
        const next = argv.filter((a) => a !== '--publish');
        return publishCommand(next);
    }
    try {
        const person = await resolvePerson(argv);
        const registry = await resolveWorkingRegistry(person);
        const all = hasFlag(argv, '--all');
        const paths = positionalArgs(argv);
        let targets: Array<{ namespace: string; key: string }> = [];
        if (all) {
            const facts = await listFactsByChannels(registry, ['working']);
            targets = facts.map((f) => ({ namespace: f.namespace, key: f.key }));
            if (targets.length === 0) {
                console.log('No legacy working facts. Use: uni add "..." then uni publish …');
                return;
            }
        } else if (paths.length >= 1) {
            targets = paths.map(parseFactPath);
        } else {
            console.error('Usage: uni publish <namespace/key> | uni feedback <namespace/key>');
            console.error('(uni commit is legacy; uni commit --publish aliases publish)');
            process.exit(1);
        }

        for (const { namespace, key } of targets) {
            const existing = await getFactRow(registry, namespace, key);
            if (!existing) {
                console.error(`Fact not found: ${namespace}/${key}`);
                process.exit(1);
            }
            const result = await upsertFact(registry, namespace, key, {
                value: existing.value,
                description: existing.description,
                fact_type: existing.fact_type,
                derivation: existing.derivation,
                source: existing.source,
                created_by: existing.created_by,
                approval_status: 'pending',
                registry_channel: 'proposed',
                actionability: existing.actionability,
                priority: existing.priority,
                change_reason: 'uni commit',
                _event: 'propose'
            });
            console.log(`Committed ${result.fact.namespace}/${result.fact.key} → proposed (by ${person})`);
        }
    } catch (error) {
        console.error('Commit failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function initCommand(argv: string[]) {
    const name = argv[0];
    const gitUrl = parseFlag(argv, '--git-url');
    let person = parseFlag(argv, '--person');
    if (!name) {
        console.error('Usage: uni init <Registry> [--person you] [--git-url <url>]');
        process.exit(1);
    }
    if (!person) {
        try {
            person = await requireContextPerson();
        } catch {
            console.error('Usage: uni init <Registry> --person <you> [--git-url <url>]');
            console.error('(No active person yet — pass --person for the first init.)');
            process.exit(1);
        }
    }
    try {
        const result = await initRegistry({
            name,
            person,
            git_url: gitUrl
        });
        console.log(`Initialized registry '${result.registry.name}'`);
        console.log(`  Owner: ${result.registry.owner_person}`);
        console.log(`  Key:   ${recoverableSecret(result.key) ?? '(hash only)'} (ON)`);
        console.log(`  Namespaces: ${result.key.namespaces.join(', ')}`);
        if (result.registry.git_url) console.log(`  Git:   ${result.registry.git_url}`);
        if (result.remote?.pushed) {
            console.log('  Origin: org + owner key registered (local and remote match)');
        } else if (result.remote?.attempted) {
            console.log(
                `  Origin: not synced (${result.remote.status || ''} ${result.remote.detail || ''})`.trim()
            );
            console.log('  Deploy latest UniFact on origin for public org create, or fix person/key conflict.');
        } else if (result.remote?.detail) {
            console.log(`  Origin: skipped — ${result.remote.detail}`);
        }
        console.log('Auth: person name + key secret (like user id + password). Role: owner.');
        console.log(`Others: uni use <them> && uni join ${result.registry.name}`);
        console.log('Parent namespaces are implicit (dotted hierarchy). Explicit reads: uni lookup add …');
    } catch (error) {
        console.error('Init failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function lookupCommand(argv: string[]) {
    const sub = argv[0];
    try {
        const person = await requireContextPerson();
        const registry = await resolveActiveRegistry(person);
        if (!registry) {
            console.error('No active registry. uni init <Registry> or uni join …');
            process.exit(1);
        }

        if (!sub) {
            const description = await describeLookupResolution(registry);
            console.log(`Registry: ${registry}`);
            console.log(`  ${description.parent_note}`);
            console.log('');
            if (description.explicit_lookups.length === 0) {
                console.log('Explicit lookups: (none)');
                console.log('  Add: uni lookup add <from-ns> <target>');
                console.log('  target = namespace or Registry/namespace');
                console.log('  Example: uni lookup add baskcart.sales company.guidelines');
                console.log('  Example: uni lookup add baskcart.sales Unifact/company.guidelines');
                return;
            }
            console.log('Explicit lookups (read-only):');
            for (const row of description.explicit_lookups) {
                const target =
                    row.target_registry.toLowerCase() === registry.toLowerCase()
                        ? row.target_namespace
                        : `${row.target_registry}/${row.target_namespace}`;
                console.log(`  ${row.from_namespace} → ${target}`);
            }
            return;
        }

        if (sub === 'add') {
            const from = argv[1];
            const target = argv[2];
            if (!from || !target) {
                console.error('Usage: uni lookup add <from-ns> <target>');
                console.error('  target = namespace or Registry/namespace');
                process.exit(1);
            }
            const entry = await addNamespaceLookup({
                registry,
                from_namespace: from,
                target,
                person
            });
            const shown =
                entry.target_registry.toLowerCase() === registry.toLowerCase()
                    ? entry.target_namespace
                    : `${entry.target_registry}/${entry.target_namespace}`;
            console.log(`Lookup registered: ${entry.from_namespace} → ${shown}`);
            console.log('  (read published facts only; cannot push/write to that path)');
            return;
        }

        if (sub === 'remove' || sub === 'rm') {
            const from = argv[1];
            const target = argv[2];
            if (!from || !target) {
                console.error('Usage: uni lookup remove <from-ns> <target>');
                process.exit(1);
            }
            const removed = await removeNamespaceLookup({
                registry,
                from_namespace: from,
                target
            });
            if (!removed) {
                console.error('Lookup not found');
                process.exit(1);
            }
            console.log(`Removed lookup: ${from} → ${target}`);
            return;
        }

        // uni lookup <from-ns> — show resolution for one namespace
        const fromNs = sub;
        const description = await describeLookupResolution(registry, fromNs);
        console.log(`Resolution for ${registry} / ${fromNs}:`);
        console.log(`  Parent chain (implicit): ${description.namespace_chain.join(' → ') || fromNs}`);
        if (description.explicit_lookups.length === 0) {
            console.log('  Explicit lookups: (none)');
        } else {
            console.log('  Explicit lookups (read-only):');
            for (const row of description.explicit_lookups) {
                const target =
                    row.target_registry.toLowerCase() === registry.toLowerCase()
                        ? row.target_namespace
                        : `${row.target_registry}/${row.target_namespace}`;
                console.log(`    via ${row.from_namespace} → ${target}`);
            }
        }
    } catch (error) {
        console.error('Lookup failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function publicCommand(argv: string[]) {
    try {
        const person = await requireContextPerson();
        const activeRegistry = await resolveActiveRegistry(person);

        // uni public                       -> list this registry's public namespaces
        // uni public <namespace>           -> mark namespace org-public
        // uni public off <namespace>       -> mark namespace private
        // uni public --registry [Registry] -> whole registry org-public (coarse)
        // uni public off --registry [Reg]  -> whole registry private
        const off = argv[0] === 'off';
        const rest = off ? argv.slice(1) : argv;
        const wholeRegistry = rest[0] === '--registry' || rest[0] === '-r';
        const wholeArgs = wholeRegistry ? rest.slice(1) : rest;

        if (wholeRegistry) {
            const registry = wholeArgs[0] || activeRegistry;
            if (!registry) {
                console.error('Usage: uni public --registry [Registry] | uni public off --registry [Registry]');
                process.exit(1);
            }
            const updated = await setLookupVisibility({
                registry,
                visibility: off ? 'private' : 'org',
                set_by: person
            });
            console.log(
                off
                    ? `Registry '${updated.name}' is private (whole-registry lookup off)`
                    : `Registry '${updated.name}' is org-public — EVERY published fact is lookable. Prefer per-namespace: uni public <namespace>.`
            );
            return;
        }

        const namespace = wholeArgs[0];
        if (!namespace) {
            if (!activeRegistry) {
                console.error('Usage: uni public <namespace> | uni public off <namespace> | uni public --registry');
                process.exit(1);
            }
            const publics = await listPublicNamespaces(activeRegistry);
            if (publics.length === 0) {
                console.log(`Registry '${activeRegistry}' has no org-public namespaces.`);
                console.log('  Publish one: uni public <namespace>   (e.g. uni public company.decisions)');
            } else {
                console.log(`Org-public namespaces in '${activeRegistry}':`);
                for (const p of publics) console.log(`  ${p.namespace}`);
            }
            return;
        }

        if (!activeRegistry) {
            console.error('No active registry. uni init <Registry> or uni join …');
            process.exit(1);
        }
        const namespaces = await setNamespaceVisibility({
            registry: activeRegistry,
            namespace,
            visibility: off ? 'private' : 'org',
            set_by: person
        });
        if (off) {
            console.log(`Namespace '${activeRegistry}/${namespace}' is private (members only).`);
        } else {
            console.log(`Namespace '${activeRegistry}/${namespace}' is org-public (published facts lookable, read-only).`);
            console.log('  Descendant namespaces are included. Others: uni lookup add <local-ns> ' + `${activeRegistry}/${namespace}`);
        }
        if (namespaces.length > 0) {
            console.log(`  Public now: ${namespaces.map((n) => n.namespace).join(', ')}`);
        }
    } catch (error) {
        console.error('Public failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function discoverCommand(_argv: string[]) {
    try {
        const targets = await listOrgPublicTargets();
        if (targets.length === 0) {
            console.log('No org-public registries or namespaces on this host.');
            console.log('  Owner: uni public <namespace>  (then others: uni lookup add <local-ns> Registry/namespace)');
            return;
        }
        console.log('Org-public targets (published facts may be looked up, read-only):');
        for (const t of targets) {
            const label = t.whole_registry
                ? `${t.registry}/*  (whole registry)`
                : t.namespaces.map((ns) => `${t.registry}/${ns}`).join('\n  ');
            console.log(`  ${label}${t.description ? `  — ${t.description}` : ''}`);
        }
        console.log('');
        console.log('Example: uni lookup add my.topic Unifact/company.guidelines');
    } catch (error) {
        console.error('Discover failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function joinCommand(argv: string[]) {
    const target = argv[0];
    if (!target) {
        console.error('Usage: uni join <Registry|host/Registry>');
        console.error('Joins as your active person (uni whoami / uni use <person>).');
        process.exit(1);
    }
    try {
        const person = await requireContextPerson(argv);
        const { host, registry } = parseJoinTarget(target);
        if (host) {
            const upstream = `http://${host}`;
            const active = await getActiveLocalApiKey();
            const joinUrl = `${upstream}/v1/registries/${encodeURIComponent(registry)}/join`;
            const joinBody = JSON.stringify({
                person,
                candidate_api_key: active ? recoverableSecret(active) ?? undefined : undefined,
                public_key: active?.public_key ?? undefined
            });
            const secret = active ? recoverableSecret(active) : null;
            const headers = secret
                ? requestAuthHeaders({
                      secret,
                      privateKey: active?.private_key,
                      method: 'POST',
                      url: joinUrl,
                      body: joinBody
                  })
                : { 'Content-Type': 'application/json' };
            let response = await fetch(joinUrl, {
                method: 'POST',
                headers,
                body: joinBody
            });
            if (!response.ok && (response.status === 401 || response.status === 403)) {
                response = await fetch(`${upstream}/v1/registries/${encodeURIComponent(registry)}/join`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ person })
                });
            }
            if (!response.ok) {
                console.error(`Remote join failed: ${response.status} ${await response.text()}`);
                process.exit(1);
            }
            const body = (await response.json()) as { request: { status: string } };
            console.log(`Join request for '${registry}' on ${host} as ${person}: ${body.request.status}`);
            console.log('Owner (on that host): uni approve ' + registry + ' ' + person);
            console.log('Then install the printed key: uni key create --person ' + person + ' --api-key <printed>');
            return;
        }

        const request = await requestJoin({ registry, person });
        console.log(`Join request for '${registry}' as ${person}: ${request.status}`);
        if (request.status === 'pending') {
            console.log('Owner: uni approve ' + registry + ' ' + person);
        }
    } catch (error) {
        console.error('Join failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function resolveApproveMember(registry: string, argv: string[]): Promise<string> {
    const flagged = parseFlag(argv, '--person');
    const positional = positionalArgs(argv).slice(1); // argv[0] is registry
    if (flagged) return flagged;
    if (positional[0]) return positional[0];

    const team = await getTeam(registry);
    const pending = team.members.filter((m) => m.status === 'pending');
    if (pending.length === 1) return pending[0].person;
    if (pending.length === 0) {
        throw new Error(`No pending join requests on '${registry}'. Usage: uni approve ${registry} <member>`);
    }
    throw new Error(
        `Multiple pending joins on '${registry}': ${pending.map((p) => p.person).join(', ')}. ` +
            `Usage: uni approve ${registry} <member>`
    );
}

async function approveCommand(argv: string[]) {
    const registry = argv[0];
    if (!registry) {
        console.error('Usage: uni approve <Registry> [member]');
        console.error('You (active person) must be the owner. Member from arg, or the only pending request.');
        process.exit(1);
    }
    try {
        const by = await requireActor(argv);
        const person = await resolveApproveMember(registry, argv);
        const result = await approveJoin({
            registry,
            person,
            approved_by: by,
            pull: hasFlag(argv, '--pull')
        });
        console.log(`Approved '${person}' on registry '${registry}' (by ${by})`);
        console.log(`  Key: ${recoverableSecret(result.key) ?? '(hash only)'} (ON)`);
        console.log(`  Namespaces: ${result.key.namespaces.join(', ')}`);
        if (result.remote?.pushed) {
            console.log('  Origin: member key pushed (write access on upstream)');
        } else if (result.remote?.attempted) {
            console.log(
                `  Origin: key push failed (${result.remote.status || ''} ${result.remote.detail || ''})`.trim()
            );
        } else if (result.remote?.detail) {
            console.log(`  Origin: skipped — ${result.remote.detail}`);
        }
        if (result.pull) {
            console.log(`  Facts pull: pulled=${result.pull.pulled} skipped=${result.pull.skipped}`);
        }
        console.log('Keys are push-only (never pulled). Member can uni push with this same key.');
        console.log(`Pause later: uni suspend ${registry} ${person}`);
        await usePerson(by);
    } catch (error) {
        console.error('Approve failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function suspendCommand(argv: string[]) {
    const registry = argv[0];
    const flagged = parseFlag(argv, '--person');
    const positional = positionalArgs(argv).slice(1);
    const person = flagged || positional[0];
    if (!registry || !person) {
        console.error('Usage: uni suspend <Registry> <member>');
        console.error('You (active person) must be the owner.');
        process.exit(1);
    }
    try {
        const by = await requireActor(argv);
        const result = await suspendJoin({
            registry,
            person,
            suspended_by: by
        });
        console.log(`Suspended '${person}' on registry '${registry}' (by ${by})`);
        console.log(`  Membership: ${result.request.status}`);
        console.log(`  Access: OFF (person key disabled)`);
        if (result.remote?.pushed) {
            console.log('  Origin: member key turned OFF on upstream');
        } else if (result.remote?.attempted && !result.remote.pushed) {
            console.log(
                `  Origin: key push failed (${result.remote.status || ''} ${result.remote.detail || ''})`.trim()
            );
        }
        console.log(`Restore: uni approve ${registry} ${person}`);
        await usePerson(by);
    } catch (error) {
        console.error('Suspend failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function requireActivePerson(): Promise<string> {
    const active = await getActiveLocalApiKey();
    if (!active?.person) {
        throw new Error('No active person. uni use <person> or uni init <Registry>');
    }
    return active.person;
}

/** Memberships for the active person; empty list is ok (caller messages). */
async function myRegistries(): Promise<{ person: string; mine: PersonRegistryMembership[] }> {
    const person = await requireActivePerson();
    const mine = await listRegistriesForPerson(person);
    return { person, mine };
}

/**
 * Pick a registry the person belongs to.
 * - explicit arg → must be a membership
 * - one membership → that registry
 * - many → print prompt and return null
 * - none → throw
 */
async function resolveMemberRegistry(
    argv: string[],
    usage: string
): Promise<{ person: string; registry: string } | null> {
    const { person, mine } = await myRegistries();
    if (mine.length === 0) {
        throw new Error('No registries. Create one: uni init <Registry> — or join: uni join <Registry>');
    }

    const named = positionalArgs(argv)[0];
    if (named) {
        const membership = await assertPersonMemberOfRegistry(person, named);
        return { person, registry: membership.registry.name };
    }

    if (mine.length === 1) {
        return { person, registry: mine[0].registry.name };
    }

    console.log(`Usage: ${usage}`);
    console.log('Your registries:');
    for (const row of mine) {
        console.log(`  ${row.registry.name}  role=${row.role}`);
    }
    return null;
}

async function registriesCommand() {
    try {
        const { person, mine } = await myRegistries();
        if (mine.length === 0) {
            console.log(`No registries for '${person}'. Create one: uni init Unifact`);
            return;
        }
        for (const row of mine) {
            const r = row.registry;
            console.log(
                `${r.name}  role=${row.role}  owner=${r.owner_person}${r.description ? `  — ${r.description}` : ''}`
            );
        }
    } catch (error) {
        console.error('Error:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function teamCommand(argv: string[]) {
    try {
        const picked = await resolveMemberRegistry(argv, 'uni team <Registry>');
        if (!picked) return;
        await printTeam(picked.registry);
    } catch (error) {
        console.error('Team failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function factsCommand(argv: string[]) {
    try {
        const picked = await resolveMemberRegistry(argv, 'uni facts <Registry>');
        if (!picked) return;

        const facts = await listFactsByChannels(picked.registry, [
            'proposed',
            'review',
            'feedback',
            'published',
            'working'
        ]);

        const lookups = await listNamespaceLookups(picked.registry).catch(() => []);

        console.log(`Facts — registry: ${picked.registry}`);
        console.log(`  Person: ${picked.person}`);
        console.log(
            `  Parent namespaces: implicit (dotted hierarchy)`
        );
        console.log(
            `  Explicit lookups: ${lookups.length === 0 ? '(none)' : lookups.length}`
        );
        for (const row of lookups.slice(0, 10)) {
            const target =
                row.target_registry.toLowerCase() === picked.registry.toLowerCase()
                    ? row.target_namespace
                    : `${row.target_registry}/${row.target_namespace}`;
            console.log(`    ${row.from_namespace} → ${target}`);
        }
        console.log('');

        if (facts.length === 0) {
            console.log('  (none local — uni add "…")');
        }

        const awaiting = facts.filter((f) =>
            ['proposed', 'review', 'feedback', 'working'].includes(f.registry_channel)
        );
        const published = facts.filter((f) => f.registry_channel === 'published');

        if (awaiting.length > 0) {
            console.log('Needs attention (proposed / review / feedback):');
            for (const fact of awaiting) {
                console.log(
                    `  [${fact.registry_channel.padEnd(9)}] ${fact.namespace}/${fact.key}  ${truncateFactValue(fact.value)}`
                );
            }
            console.log('');
            console.log('  Publish:  uni publish <namespace/key>');
            console.log('  Feedback: uni feedback <namespace/key>');
            console.log('');
        }

        if (published.length > 0) {
            console.log('Published (local):');
            for (const fact of published) {
                console.log(
                    `  ${fact.namespace}/${fact.key}  ${truncateFactValue(fact.value)}`
                );
            }
            console.log('');
        }

        if (facts.length === 0 && lookups.length === 0) {
            return;
        }

        if (awaiting.length === 0 && published.length === 0 && facts.length > 0) {
            for (const fact of facts) {
                console.log(
                    `  [${fact.registry_channel}] ${fact.namespace}/${fact.key}  ${truncateFactValue(fact.value)}`
                );
            }
        }
    } catch (error) {
        console.error('Facts failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

function truncateFactValue(value: unknown, max = 72): string {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (!text) return '';
    const oneLine = text.replace(/\s+/g, ' ').trim();
    return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/**
 * uni history <namespace/key>           # compact lifecycle versions
 * uni history <namespace/key> --audit   # compact audit diffs
 * uni history <namespace/key> --all     # both sections
 */
async function historyCommand(argv: string[]) {
    try {
        const pathArg = positionalArgs(argv)[0];
        if (!pathArg) {
            console.error('Usage: uni history <namespace/key> [--audit|--all] [--json] [--verbose]');
            process.exit(1);
        }
        const { namespace, key } = parseFactPath(pathArg);
        const registry = await resolveWorkingRegistry();
        const wantAll = hasFlag(argv, '--all');
        const wantAudit = wantAll || hasFlag(argv, '--audit');
        const wantHistory = wantAll || !hasFlag(argv, '--audit');
        const asJson = hasFlag(argv, '--json');
        const verbose = hasFlag(argv, '--verbose');

        const versions = wantHistory ? await listFactVersions(registry, namespace, key) : [];
        const auditRows = wantAudit ? await listFactAudit(registry, namespace, key) : [];

        if (asJson) {
            const payload: Record<string, unknown> = {
                registry,
                namespace,
                key,
                mode: wantAll ? 'all' : wantAudit && !wantHistory ? 'audit' : 'history'
            };
            if (wantHistory) payload.versions = versions;
            if (wantAudit) payload.audit = compactAuditRows(auditRows, verbose);
            console.log(JSON.stringify(payload, null, 2));
            return;
        }

        console.log(`${namespace}/${key}`);
        if (wantHistory) {
            if (wantAll) console.log('History:');
            const lines = formatHistoryVersionLines(versions);
            if (lines.length === 0) {
                console.log('(no versions)');
            } else {
                for (const line of lines) console.log(line);
            }
        }
        if (wantAudit) {
            if (wantAll) {
                console.log('');
                console.log('Audit:');
            }
            const lines = formatHistoryAuditLines(auditRows, verbose);
            if (lines.length === 0) {
                console.log('(no audit entries)');
            } else {
                for (const line of lines) console.log(line);
            }
        }
    } catch (error) {
        console.error('History failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function auditCommand(argv: string[]) {
    try {
        const format = (parseFlag(argv, '--format') || 'json').toLowerCase();
        const limitFlag = parseFlag(argv, '--limit');
        const limit = limitFlag ? Number(limitFlag) : 500;
        const registry = await resolveWorkingRegistry();
        const rows = await exportAuditLog(registry, { limit });
        if (format === 'csv') {
            process.stdout.write(formatAuditExportCsv(rows));
            return;
        }
        console.log(JSON.stringify({ registry, count: rows.length, entries: rows }, null, 2));
    } catch (error) {
        console.error('Audit failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function specSource(registry: string): Promise<FactSource> {
    return {
        async get(namespace, key) {
            const fact = await getFactWithLookup(registry, namespace, key);
            if (!fact || typeof fact.value !== 'string') return null;
            return {
                namespace: fact.namespace,
                key: fact.key,
                version: fact.version,
                registry_channel: fact.registry_channel,
                value: fact.value
            };
        },
        async versions(namespace, key) {
            const rows = await listFactVersions(registry, namespace, key);
            const facts: SpecFact[] = [];
            for (const row of rows) {
                const spec = specFactFromSnapshot(
                    { namespace, key },
                    row.version,
                    row.registry_channel,
                    row.snapshot
                );
                if (spec) facts.push(spec);
            }
            return facts;
        }
    };
}

async function specCommand(argv: string[]) {
    const positionals = positionalArgs(argv);
    const company = parseFlag(argv, '--company');
    const sub = positionals[0];
    try {
        const registry = await resolveWorkingRegistry();
        const source = await specSource(registry);
        if (sub === 'template') {
            const resolved = await resolveTemplate(source, company);
            console.log(`template: ${resolved.path.namespace}/${resolved.path.key}`);
            console.log(
                resolved.builtin ? 'source: built-in' : `source: published version ${resolved.fact?.version}`
            );
            console.log('');
            console.log(resolved.value);
            return;
        }
        const invocation = (sub === 'link' ? positionals.slice(1) : positionals).join(' ');
        if (!invocation) {
            console.error('Usage: uni spec <subject>/<target> [version]');
            console.error('       uni spec template [--company id]');
            console.error('       uni spec link <subject>/<target> [version]');
            process.exit(1);
        }
        const ref = parseUnispecInvocation(invocation);
        if (sub === 'link') {
            const link = await resolveLink(source, ref);
            const path = linkFactPath(ref);
            console.log(`${path.namespace}/${path.key}`);
            console.log(`version: ${link.version}`);
            console.log('');
            console.log(link.value);
            return;
        }
        const spec = await resolveSpec(source, ref);
        const path = specFactPath(ref);
        console.log(formatSpecCall({ ...ref, version: spec.version }));
        console.log(`${path.namespace}/${path.key}`);
        console.log(`version: ${spec.version}`);
        try {
            const code = parseLinkValue((await resolveLink(source, ref)).value).code;
            if (code) console.log(`use existing code: ${code}`);
        } catch {
            console.log('No published code record. Implement this spec, then propose one at unispec.code.<subject>/<language>.');
        }
        console.log('');
        console.log(spec.value);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(error instanceof UnispecError ? message : `spec failed: ${message}`);
        process.exit(1);
    }
}

async function getCommand(argv: string[]) {
    try {
        const pathArg = positionalArgs(argv)[0];
        const at = parseFlag(argv, '--at');
        if (!pathArg) {
            console.error('Usage: uni get <namespace/key> [--at <iso|unix-ms>]');
            process.exit(1);
        }
        const { namespace, key } = parseFactPath(pathArg);
        const registry = await resolveWorkingRegistry();
        if (at) {
            const result = await getFactAsOf(registry, namespace, key, at);
            console.log(JSON.stringify({ registry, ...result }, null, 2));
            if (!result.found) {
                process.exitCode = 2;
            }
            return;
        }
        const fact = await getFactWithLookup(registry, namespace, key);
        if (!fact) {
            console.error(`Fact '${key}' not found in namespace '${namespace}'`);
            process.exit(1);
        }
        console.log(JSON.stringify({ registry, fact }, null, 2));
    } catch (error) {
        console.error('get failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function listCommand(argv: string[]) {
    try {
        const namespace = positionalArgs(argv)[0];
        const at = parseFlag(argv, '--at');
        if (!namespace) {
            console.error('Usage: uni list <namespace> [--at <iso|unix-ms>]');
            process.exit(1);
        }
        const registry = await resolveWorkingRegistry();
        if (at) {
            const result = await listFactsAsOf(registry, namespace, at);
            console.log(JSON.stringify({ registry, ...result }, null, 2));
            return;
        }
        const facts = await listFactsWithLookup(registry, namespace);
        console.log(JSON.stringify({ registry, namespace, facts, count: facts.length }, null, 2));
    } catch (error) {
        console.error('list failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

/** Alias for `uni get … --at …` (requires --at). */
async function asOfCommand(argv: string[]) {
    if (!positionalArgs(argv)[0] || !parseFlag(argv, '--at')) {
        console.error('Usage: uni as-of <namespace/key> --at <iso|unix-ms>');
        process.exit(1);
    }
    await getCommand(argv);
}

async function opsCommand(argv: string[]) {
    const sub = positionalArgs(argv)[0] || 'events';
    if (sub !== 'events') {
        console.error('Usage: uni ops events [--kind error|call] [--registry name] [--limit N]');
        process.exit(1);
    }
    try {
        const kindRaw = (parseFlag(argv, '--kind') || '').toLowerCase();
        const kind: OpsEventKind | undefined =
            kindRaw === 'error' || kindRaw === 'call' ? kindRaw : undefined;
        const limitFlag = parseFlag(argv, '--limit');
        const limit = limitFlag ? Number(limitFlag) : 100;
        const registryFlag = parseFlag(argv, '--registry');
        const registry = registryFlag || (await resolveWorkingRegistry());
        const events = await listOpsEvents({
            registry_name: registry,
            kind,
            limit
        });
        console.log(JSON.stringify({ registry, count: events.length, events }, null, 2));
    } catch (error) {
        console.error('Ops failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

function collectMarkdownFiles(root: string): string[] {
    const abs = resolvePath(root);
    const st = statSync(abs);
    if (st.isFile()) {
        return abs.toLowerCase().endsWith('.md') ? [abs] : [];
    }
    const out: string[] = [];
    const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
            const p = join(dir, name);
            const s = statSync(p);
            if (s.isDirectory()) walk(p);
            else if (name.toLowerCase().endsWith('.md')) out.push(p);
        }
    };
    walk(abs);
    return out.sort();
}

async function exportCommand(argv: string[]) {
    const outDirFlag = parseFlag(argv, '--okf');
    if (!outDirFlag) {
        console.error('Usage: uni export --okf <dir> [--namespace ns[,ns…]] [--channel published[,…]]');
        console.error('Exports facts as an Open Knowledge Format (OKF) markdown bundle.');
        process.exit(1);
    }
    try {
        const person = await resolvePerson(argv);
        await assertPersonAccess(person);
        const registry = await resolveWorkingRegistry(person);
        const channelRaw = parseFlag(argv, '--channel') || 'published';
        const channels = channelRaw.split(',').map((s) => s.trim()).filter(Boolean);
        const nsRaw = parseFlag(argv, '--namespace') || parseFlag(argv, '--namespaces');
        const namespaces = nsRaw
            ? nsRaw.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined;

        const all = await listFactsByChannels(registry, channels);
        const facts = filterFactsForOkfExport(all, { channels, namespaces });
        const outDir = resolvePath(outDirFlag);
        mkdirSync(outDir, { recursive: true });

        const exportedAt = new Date().toISOString();
        writeFileSync(
            join(outDir, 'index.md'),
            bundleIndexMarkdown({
                registry,
                exportedAt,
                conceptCount: facts.length,
                channels
            }),
            'utf8'
        );

        for (const fact of facts) {
            const concept = factToOkfConcept(fact);
            const rel = relativePathForConceptId(concept.conceptId);
            const filePath = join(outDir, rel);
            mkdirSync(dirname(filePath), { recursive: true });
            writeFileSync(filePath, serializeOkfConcept(concept), 'utf8');
        }

        console.log(`OKF export → ${outDir}`);
        console.log(`  registry=${registry}  channels=${channels.join(',')}  concepts=${facts.length}`);
        console.log('  index.md + unifact/<namespace>/<key>.md');
        console.log('Import drafts only: uni import-okf ' + outDirFlag);
    } catch (error) {
        console.error('Export failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function importOkfCommand(argv: string[]) {
    const target = positionalArgs(argv)[0];
    if (!target) {
        console.error('Usage: uni import-okf <dir|file.md> [--dry-run] [--namespace company.imported]');
        console.error('Proposes facts from OKF concepts. Never auto-publishes.');
        process.exit(1);
    }
    try {
        const person = await resolvePerson(argv);
        await assertPersonAccess(person);
        const registry = await resolveWorkingRegistry(person);
        const defaultNamespace = parseFlag(argv, '--namespace') || 'company.imported';
        const dryRun = hasFlag(argv, '--dry-run');
        const files = collectMarkdownFiles(target);
        if (files.length === 0) {
            console.error('No .md files found.');
            process.exit(1);
        }

        const root = resolvePath(target);
        const rootIsFile = statSync(root).isFile();
        console.log(
            `OKF import → ${dryRun ? 'dry-run' : 'proposed'}  registry=${registry}  from ${target}`
        );

        let proposed = 0;
        let skipped = 0;
        for (const file of files) {
            const rel = rootIsFile
                ? file.replace(/\\/g, '/').split('/').pop()!.replace(/\.md$/i, '')
                : relative(root, file).replace(/\\/g, '/').replace(/\.md$/i, '');
            const md = readFileSync(file, 'utf8');
            let concept;
            try {
                concept = parseOkfDocument(md, rel);
            } catch (err) {
                console.log(`  skip ${rel}: ${err instanceof Error ? err.message : String(err)}`);
                skipped += 1;
                continue;
            }
            const payload = okfConceptToProposePayload(concept, {
                defaultNamespace,
                createdBy: person
            });
            if (!payload) {
                skipped += 1;
                continue;
            }
            if (dryRun) {
                console.log(
                    `  [dry-run] ${payload.namespace}/${payload.key}  type=${payload.fact_type}  from ${concept.frontmatter.type}`
                );
                proposed += 1;
                continue;
            }
            const result = await upsertFact(registry, payload.namespace, payload.key, {
                value: payload.value,
                description: payload.description,
                fact_type: payload.fact_type,
                subject: payload.subject,
                scope: payload.scope,
                source: payload.source,
                evidence: payload.evidence,
                created_by: payload.created_by,
                confidence: payload.confidence,
                relevance_tags: payload.relevance_tags,
                related_facts: payload.related_facts,
                actionability: payload.actionability || undefined,
                owner: payload.owner,
                priority: payload.priority || undefined,
                approval_status: payload.approval_status,
                registry_channel: payload.registry_channel,
                change_reason: payload.change_reason,
                _event: 'propose'
            });
            proposed += 1;
            console.log(`  proposed ${result.fact.namespace}/${result.fact.key}`);
        }

        console.log('');
        console.log(
            dryRun
                ? `Dry-run: ${proposed} candidate(s), ${skipped} skipped.`
                : `Proposed ${proposed} fact(s), ${skipped} skipped. Review: uni facts`
        );
        if (!dryRun && proposed > 0) {
            console.log('Publish only after review: uni publish <namespace/key>');
        }
    } catch (error) {
        console.error('OKF import failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function extractCommand(argv: string[]) {
    const file = positionalArgs(argv)[0];
    if (!file) {
        console.error('Usage: uni extract <file.md|file.txt> [--dry-run] [--namespace policy]');
        process.exit(1);
    }
    try {
        const person = await resolvePerson(argv);
        await assertPersonAccess(person);
        const registry = await resolveWorkingRegistry(person);
        const namespace = parseFlag(argv, '--namespace') || 'policy';
        const dryRun = hasFlag(argv, '--dry-run');
        const body = readFileSync(resolvePath(file), 'utf8');
        const candidates = extractFactCandidates(body, { namespace });
        if (candidates.length === 0) {
            console.log('No candidate facts found. Try clearer statements or bullet lists.');
            return;
        }

        console.log(`Extract → ${dryRun ? 'dry-run' : 'proposed'}  registry=${registry}  from ${file}`);
        let written = 0;
        for (const c of candidates) {
            if (dryRun) {
                console.log(`  [${c.confidence}] ${c.namespace}/${c.key}  ${truncateFactValue(c.value)}`);
                continue;
            }
            let key = c.key;
            const existing = await getFactRow(registry, c.namespace, key);
            if (existing && existing.value !== c.value) {
                key = `${c.key}_L${c.source_line || written + 1}`;
            }
            const result = await upsertFact(registry, c.namespace, key, {
                value: c.value,
                description: `Extracted from ${file}${c.source_line ? ` (line ${c.source_line})` : ''}`,
                fact_type: 'decision_fact',
                approval_status: 'pending',
                registry_channel: 'proposed',
                created_by: person,
                source: 'document_extract',
                confidence: c.confidence === 'high' ? 0.8 : c.confidence === 'medium' ? 0.55 : 0.35,
                _event: 'propose'
            });
            written += 1;
            console.log(`  proposed ${result.fact.namespace}/${result.fact.key}`);
        }
        if (!dryRun) {
            console.log('');
            console.log(`Proposed ${written} fact(s). Review: uni facts`);
            console.log('Publish only after review: uni publish <namespace/key>');
        }
    } catch (error) {
        console.error('Extract failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function printTeam(registryName: string) {
    const team = await getTeam(registryName);
    console.log(`Team: ${team.registry}  (owner=${team.owner})`);
    console.log('');
    console.log('Status     Access  Person');
    for (const m of team.members) {
        const status = m.status === 'owner' ? 'owner' : m.status;
        console.log(`${status.padEnd(10)} ${m.access.padEnd(6)}  ${m.person}`);
    }
    const pending = team.members.filter((m) => m.status === 'pending');
    if (pending.length > 0) {
        console.log('');
        console.log('Pending join requests — approve with:');
        for (const p of pending) {
            console.log(`  uni use ${team.owner}`);
            console.log(`  uni approve ${team.registry} ${p.person}`);
        }
    }
}

async function pullCommand(namespaces: string[]) {
    try {
        const sync = await getSyncConfig();
        if (sync.person) await assertPersonAccess(sync.person);
        console.log('Pulling published facts from origin...');
        const result = await pullFactsFromRemote(namespaces.length > 0 ? namespaces : undefined);
        console.log(`Pull complete: pulled=${result.pulled} skipped=${result.skipped} conflicts=${result.conflicts}`);
        for (const fact of result.facts) {
            console.log(`  - ${fact.namespace}/${fact.key}`);
        }
    } catch (error) {
        console.error('Pull failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function pushCommand(selectors: string[]) {
    try {
        const sync = await getSyncConfig();
        if (sync.person) await assertPersonAccess(sync.person);
        for (const token of selectors) {
            parsePushSelector(token);
        }
        console.log(
            selectors.length > 0
                ? `Pushing to origin (selectors: ${selectors.join(', ')})...`
                : 'Pushing to origin (all local namespaces you can write)...'
        );
        const result = await pushFactsToRemote(selectors.length > 0 ? selectors : undefined);
        console.log(`Push complete: pushed=${result.pushed} failed=${result.failed}`);
        for (const fact of result.facts) {
            console.log(`  - [${fact.registry_channel}] ${fact.namespace}/${fact.key}`);
        }
        if (result.pushed === 0 && result.failed === 0) {
            console.log(
                'Nothing to push (no matching facts in allowed namespaces, or join/approve not done).'
            );
        }
        if (result.failed > 0) {
            console.log('');
            console.log('Hint: 403 usually means origin write scopes are missing.');
            console.log('  1) uni use <you> && uni join <host>/<Registry>');
            console.log('  2) owner: uni use <owner> && uni approve <Registry> <you>');
            console.log('  3) install the printed key locally, then retry uni push');
        }
    } catch (error) {
        console.error('Push failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

function gitOutput(args: string[]): string {
    return execFileSync('git', args, { cwd: process.cwd(), encoding: 'utf8' }).trim();
}

function readReleaseCheckout(releaseRef: string): ReleaseCheckout {
    try {
        return {
            branch: gitOutput(['rev-parse', '--abbrev-ref', 'HEAD']),
            head: gitOutput(['rev-parse', 'HEAD']),
            porcelain: gitOutput(['status', '--porcelain']),
            releaseRef
        };
    } catch {
        throw new CodeGraphError('Release scan must run inside the release checkout.');
    }
}

async function activeRegistryName(explicit?: string): Promise<string> {
    if (explicit?.trim()) return explicit.trim();
    const key = await getActiveLocalApiKey();
    const named = key?.registry_name?.trim();
    if (named) return named;
    if (key?.person) {
        const active = await resolveActiveRegistry(key.person);
        if (active) return active;
    }
    throw new CodeGraphError('Pass --registry. No active registry is selected.');
}

async function codeGraphsCommand(argv: string[]) {
    try {
        const registry = await activeRegistryName(parseFlag(argv, '--registry'));
        const at = parseFlag(argv, '--at');
        const history = hasFlag(argv, '--history');
        if (at && history) throw new CodeGraphError('Pass --at or --history, not both.');
        const sync = await getSyncConfig();
        const graphs = await readCodeGraphs({
            db,
            origin: sync.upstreamUrl,
            apiKey: sync.apiKey,
            privateKey: sync.identityPrivateKey,
            query: {
                registry,
                repo: parseFlag(argv, '--repo'),
                scanner: parseFlag(argv, '--scanner'),
                at,
                history,
                includeGraph: hasFlag(argv, '--include-graph')
            }
        });
        console.log(JSON.stringify({ registry_name: registry, graphs, count: graphs.length }, null, 2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function quantumCommand(argv: string[]) {
    const mode = argv[0];
    if (mode === 'edge') {
        const url = argv[1];
        if (!url) throw new Error('Usage: uni quantum edge <https-url>');
        console.log(JSON.stringify(combineReadiness(await scanEdge(url), null), null, 2));
        return;
    }
    if (mode === 'code') {
        const dir = resolvePath(argv[1] || '.');
        const files: Array<{ path: string; text: string }> = [];
        const walk = (current: string) => {
            if (files.length >= 400) return;
            for (const name of readdirSync(current)) {
                if (name === 'node_modules' || name === '.git' || name === 'dist' || name === 'vendor') continue;
                const full = join(current, name);
                const info = statSync(full);
                if (info.isDirectory()) {
                    walk(full);
                    continue;
                }
                if (!/\.(ts|tsx|js|mjs|cjs|py|go|java|rs|rb|php)$/.test(name)) continue;
                if (info.size > 200_000) continue;
                files.push({ path: relative(dir, full).replace(/\\/g, '/'), text: readFileSync(full, 'utf8') });
            }
        };
        walk(dir);
        console.log(JSON.stringify(combineReadiness(null, staticReport(files)), null, 2));
        return;
    }
    throw new Error('Usage: uni quantum edge <https-url> | uni quantum code <dir>');
}

async function codeGraphWriteCommand(argv: string[]) {
    try {
        const registry = parseFlag(argv, '--registry');
        const scanner = parseFlag(argv, '--scanner');
        const ref = parseFlag(argv, '--ref');
        const graphPath = parseFlag(argv, '--graph');
        if (argv[0] !== 'write' || !registry || !scanner || !ref || !graphPath) {
            throw new CodeGraphError(
                'Usage: uni code-graph write --registry Name --scanner name --ref branch --graph file.json [--repo url]'
            );
        }
        const checkout = readReleaseCheckout(ref);
        let repo = parseFlag(argv, '--repo');
        if (!repo) {
            try {
                repo = gitOutput(['remote', 'get-url', 'origin']);
            } catch {
                throw new CodeGraphError('Pass --repo or run this from a checkout with an origin remote.');
            }
        }
        const graph = JSON.parse(readFileSync(graphPath, 'utf8')) as unknown;
        const result = await publishCodeGraph({ registry, repo, scanner, graph, checkout });
        console.log(JSON.stringify(result, null, 2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function keyCommand(argv: string[]) {
    const sub = argv[0];
    try {
        if (sub === 'list') {
            const keys = await listApiKeys();
            if (keys.length === 0) {
                console.log('No API keys yet. Create one: uni key create --person you');
                return;
            }
            for (const key of keys) {
                console.log(
                    `${key.enabled ? 'ON ' : 'OFF'}  ${key.person}  ${recoverableSecret(key) ?? '(hash only)'}  ns=${key.namespaces.join(',')}`
                );
            }
            return;
        }

        if (sub === 'on' || sub === 'off') {
            const person = parseFlag(argv, '--person');
            if (!person) {
                console.error(`Usage: uni key ${sub} --person <name>`);
                console.error('Prefer: uni approve / uni suspend for membership access.');
                process.exit(1);
            }
            const key = await setApiKeyEnabled(person, sub === 'on');
            console.log(`${key.person}: ${key.enabled ? 'ON' : 'OFF'} (${recoverableSecret(key) ?? '(hash only)'})`);
            console.log('(Advanced) Prefer uni approve / uni suspend to manage membership.');
            return;
        }

        if (sub === 'create') {
            const person = parseFlag(argv, '--person');
            if (!person) {
                console.error(
                    'Usage: uni key create --person <name> [--namespaces a,b] [--api-key uf_…] [--remote]'
                );
                process.exit(1);
            }
            const namespacesArg = parseFlag(argv, '--namespaces');
            const namespaces = namespacesArg
                ? namespacesArg.split(',').map((s) => s.trim()).filter(Boolean)
                : ['*'];
            const apiKeyArg = parseFlag(argv, '--api-key');
            const remote = hasFlag(argv, '--remote');

            let key = await listApiKeys().then((keys) => keys.find((k) => k.person === person));
            if (!key) {
                key = await createApiKey({ person, namespaces, api_key: apiKeyArg });
                console.log(`Local key for ${key.person}: ${recoverableSecret(key) ?? '(hash only)'} (${key.enabled ? 'ON' : 'OFF'})`);
            } else if (apiKeyArg || namespacesArg) {
                key = await createApiKey({
                    person,
                    namespaces: namespacesArg ? namespaces : key.namespaces,
                    api_key: apiKeyArg || recoverableSecret(key) || undefined,
                    replace_existing_secret: Boolean(apiKeyArg)
                });
                console.log(
                    `Updated local key for ${key.person}: ${recoverableSecret(key) ?? '(hash only)'} ns=${key.namespaces.join(',')} (${key.enabled ? 'ON' : 'OFF'})`
                );
            } else {
                console.log(
                    `Using existing local key for ${key.person}: ${recoverableSecret(key) ?? '(hash only)'} (${key.enabled ? 'ON' : 'OFF'})`
                );
            }

            if (remote) {
                const upstream = await getRemoteBranchUrl();
                if (!upstream) {
                    console.error('No upstream URL (set company.infrastructure/upstream-registry-url)');
                    process.exit(1);
                }
                const secret = recoverableSecret(key);
                if (!secret) {
                    console.error('This host only has a hash of that key, so it cannot register the secret on origin.');
                    process.exit(1);
                }
                const payload = {
                    person: key.person,
                    api_key: secret,
                    public_key: key.public_key,
                    namespaces: key.namespaces,
                    scopes: key.scopes
                };
                const body = JSON.stringify(payload);
                const keysUrl = `${upstream}/v1/keys`;
                let response = await fetch(keysUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body
                });
                if (!response.ok && (response.status === 401 || response.status === 403)) {
                    response = await fetch(keysUrl, {
                        method: 'POST',
                        headers: requestAuthHeaders({
                            secret,
                            privateKey: key.private_key,
                            method: 'POST',
                            url: keysUrl,
                            body
                        }),
                        body
                    });
                }
                if (!response.ok) {
                    const text = await response.text();
                    console.error(`Remote key create failed: ${response.status} ${text}`);
                    process.exit(1);
                }
                console.log(`Also registered on origin ${upstream}`);
            }
            return;
        }

        console.log('Usage: uni key create|list|on|off …');
        process.exit(1);
    } catch (error) {
        console.error('Key command failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

async function metaCommand(argv: string[]) {
    const url = argv[0];
    if (!url) {
        console.error('Usage: uni meta <git-url>');
        console.error('Example: uni meta https://github.com/baskcart/unifact');
        process.exit(1);
    }
    try {
        const meta = await getMetadataFromGitUrl(url);
        console.log('Git URL metadata (via hosting API — no git clone):');
        console.log(`  Source:   ${meta.source}`);
        console.log(`  Org:      ${meta.org ?? '(unknown)'}`);
        console.log(`  Repo:     ${meta.repo ?? '(unknown)'}`);
        console.log(`  Name:     ${meta.name ?? '(unknown)'}`);
        console.log(`  URL:      ${meta.url}`);
        console.log(`  Branch:   ${meta.default_branch ?? '(unknown)'}`);
        console.log(`  Private:  ${meta.private === null ? '(unknown)' : meta.private}`);
        console.log(`  Home:     ${meta.homepage ?? '(none)'}`);
        console.log(`  About:    ${meta.description ?? '(none)'}`);
        console.log('');
        console.log('Suggested registry org name:', meta.org || meta.name || '(set manually)');
    } catch (error) {
        console.error('Meta lookup failed:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

main().catch(error => {
    console.error('CLI error:', error);
    process.exit(1);
});
