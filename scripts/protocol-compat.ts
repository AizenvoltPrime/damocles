// The wire's compatibility check (docs/invariants.md "Remote daemon and wire"), read from the contracts' types with the
// TypeScript compiler API:
//   node scripts/protocol-compat.ts [--allow-breaking]  writes src/remote/protocol-snapshot.json when the change from the
//                                                        committed one is compatible; --allow-breaking only while pre-release
//   node scripts/protocol-compat.ts --check             fails unless the committed snapshot matches the contracts
//   node scripts/protocol-compat.ts --against <file>    fails on an incompatible change from an older snapshot (CI's base)
// Every mode fails a FEATURES list, or a contract's own feature list, that names a name twice or holds more than MAX_FEATURES
// (handshake.ts) names, and a FROZEN_FEATURES list that names a name twice or one FEATURES lacks. FROZEN_FEATURES is recorded and never changes once the
// protocol is released.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SNAPSHOT_PATH = join(ROOT, 'src', 'remote', 'protocol-snapshot.json');
const VERSION_FILE = join(ROOT, 'src', 'remote', 'protocol-version.ts');
// read as text: handshake.ts imports without the .ts extension Node's type stripping needs
const HANDSHAKE_FILE = join(ROOT, 'src', 'remote', 'handshake.ts');
// Nested types are spelled out this deep; past it a type is kept as its text.
const MAX_DEPTH = 10;

export interface Contract {
  readonly file: string;
  readonly type: string;
  readonly table?: boolean;
  readonly frozen?: boolean;
  // no wire parser reads it, so an added variant or value needs no FEATURES name; a value's renderer needs a te() fallback
  readonly dropsUnknown?: boolean;
  // the feature list its peers exchange instead of FEATURES, which gates its additions: a link with a handshake of its own
  readonly features?: FeatureSource;
}

/** A feature list a contract's own handshake carries: `export const <name>: readonly string[] = [...]` in file. */
export interface FeatureSource {
  readonly file: string;
  readonly name: string;
}

/** A type as the snapshot records it. */
export type Description =
  | string
  | { readonly ref: string }
  | { readonly named: string }
  | { readonly union: readonly Description[] }
  | { readonly variants: string; readonly of: Readonly<Record<string, Description>> }
  | { readonly tuple: readonly Description[] }
  | { readonly array: Description }
  | { readonly object: Readonly<Record<string, PropertyDescription>>; readonly index?: readonly IndexDescription[] };

export interface PropertyDescription {
  readonly optional: boolean;
  readonly type: Description;
}

export interface IndexDescription {
  readonly key: string;
  readonly value: Description;
}

export interface ProtocolVersion {
  readonly protocolVersion: number;
  readonly preRelease: boolean;
  readonly features: readonly string[];
  // FROZEN_FEATURES: the names a refusal carries; absent from a snapshot written before the list existed
  readonly frozenFeatures?: readonly string[];
}

export interface Snapshot extends ProtocolVersion {
  // each contract feature source's names, by the list's name; absent from a snapshot written before a contract had one
  readonly featureLists?: Readonly<Record<string, readonly string[]>>;
  readonly contracts: Readonly<Record<string, Description>>;
}

export interface CheckResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly waivable: boolean;
  readonly breaking: readonly string[];
  /** Additions an older peer refuses or never answers (a contract, a table entry, a variant, a value): each needs a FEATURES name. */
  readonly additive: readonly string[];
  /** Additions an older peer drops: optional fields, and a dropsUnknown contract's variants and values. No FEATURES name. */
  readonly optional: readonly string[];
  /** The two snapshots are identical. */
  readonly current: boolean;
}

interface Changes {
  readonly breaking: string[];
  readonly additive: string[];
  readonly optional: string[];
}

export interface RunOptions {
  readonly root?: string;
  readonly contracts?: readonly Contract[];
  readonly versionFile?: string;
  readonly snapshotPath?: string;
}

/**
 * The contracts: each interface or type alias, by the file that declares it. A table (a channel's commands, events, mirrors
 * or panel ops) may gain members; a frozen contract never changes, whatever the protocol version. ExtensionToWebviewMessage
 * crosses as a `post` op's JSON text, which no wire parser reads, and the webview drops a type it has no handler for.
 */
export const CONTRACTS: readonly Contract[] = [
  ...['CoreRequests', 'MainRequests', 'CoreEvents', 'MainEvents', 'CoreMirrorTopics', 'MirrorTopics', 'CorePanelOps', 'MainPanelOps'].map((type) => ({ file: 'src/desktop/core-protocol/messages.ts', type, table: true })),
  { file: 'src/desktop/core-protocol/messages.ts', type: 'CoreInit' },
  ...['WorkspaceRequests', 'WorkspaceClientEvents', 'WorkspaceHostEvents', 'WorkspaceToClientRequests'].map((type) => ({ file: 'src/desktop/workspace/messages.ts', type, table: true })),
  ...['ControlRequests', 'ControlEvents'].map((type) => ({ file: 'src/desktop/daemon/control-messages.ts', type, table: true })),
  { file: 'src/desktop/daemon/control-messages.ts', type: 'FrozenControl', table: true, frozen: true },
  ...['FrozenTerminalHostRequests', 'FrozenTerminalHostDaemonEvents', 'FrozenTerminalHostEvents'].map((type) => ({ file: 'src/desktop/terminal-host/host-messages.ts', type, table: true, frozen: true })),
  { file: 'src/desktop/terminal-host/host-messages.ts', type: 'TerminalHostEvents', table: true, features: { file: 'src/desktop/terminal-host/host-messages.ts', name: 'TERMINAL_HOST_FEATURES' } },
  ...['PortsRequests', 'PortsEvents'].map((type) => ({ file: 'src/desktop/daemon/ports/ports-messages.ts', type, table: true })),
  ...['Hello', 'Welcome', 'Refused', 'HostFacts'].map((type) => ({ file: 'src/remote/handshake.ts', type, frozen: true })),
  { file: 'src/shared/types/messages.ts', type: 'ExtensionToWebviewMessage', dropsUnknown: true },
  { file: 'src/shared/types/messages.ts', type: 'WebviewToExtensionMessage' },
];

function compilerOptions(root: string): ts.CompilerOptions {
  const configFile = join(root, 'tsconfig.json');
  const config = ts.getParsedCommandLineOfConfigFile(configFile, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (diagnostic) => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')); } });
  if (!config) throw new Error(`${configFile} could not be read`);
  return { ...config.options, noEmit: true };
}

// The compiler prints a module it cannot name relatively as import("<absolute path>"); the snapshot keeps it relative to root.
function relativeImports(root: string): (text: string) => string {
  const fold = process.platform === 'win32' ? (text: string) => text.toLowerCase() : (text: string) => text;
  const prefix = `${root.replaceAll('\\', '/').replace(/\/$/, '')}/`;
  return (text) => text.replaceAll(/import\("([^"]+)"\)/g, (whole, file: string) => (fold(file).startsWith(fold(prefix)) ? `import("${file.slice(prefix.length)}")` : whole));
}

// The checker has this method; the public declarations leave it out.
declare module 'typescript' {
  interface TypeChecker {
    getUnionType(types: readonly Type[]): Type;
  }
}

// Array and tuple types are always type references; TypeFlags.Object marks an ObjectType.
function isReference(type: ts.Type): type is ts.TypeReference {
  return (type.flags & ts.TypeFlags.Object) !== 0 && ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0;
}

/** A canonical, JSON-shaped description of a type: objects by property, unions sorted, discriminated unions by tag. */
function describer(checker: ts.TypeChecker, root: string): (type: ts.Type) => Description {
  const relative = relativeImports(root);
  const describe = (type: ts.Type, depth: number, stack: readonly ts.Type[]): Description => {
    const text = relative(checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType));
    const flags = type.flags;
    if (type.isStringLiteral()) return JSON.stringify(type.value);
    if (type.isNumberLiteral()) return String(type.value);
    if (flags & ts.TypeFlags.BooleanLiteral) return text;
    if (flags & (ts.TypeFlags.String | ts.TypeFlags.Number | ts.TypeFlags.Boolean | ts.TypeFlags.BigInt | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void | ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.ESSymbol)) return text;
    if (depth > MAX_DEPTH || stack.includes(type)) return { ref: text };
    const inner = [...stack, type];
    if (type.isUnion()) {
      const members = type.types;
      // boolean is the union true | false
      const collapsed = members.some((member) => member.flags & ts.TypeFlags.BooleanLiteral) && members.filter((member) => member.flags & ts.TypeFlags.BooleanLiteral).length === 2
        ? ['boolean', ...members.filter((member) => !(member.flags & ts.TypeFlags.BooleanLiteral)).map((member) => describe(member, depth + 1, inner))]
        : members.map((member) => describe(member, depth + 1, inner));
      const tag = discriminant(members);
      if (tag) {
        // members sharing a tag value are one variant, its shapes as a union
        const groups = new Map<string, Description[]>();
        for (const member of members) {
          const key = JSON.stringify(tagValue(member, tag));
          groups.set(key, [...(groups.get(key) ?? []), describe(member, depth + 1, inner)]);
        }
        const variants = Object.fromEntries([...groups].map(([key, shapes]): [string, Description] => [key, shapes.length === 1 && shapes[0] !== undefined ? shapes[0] : { union: sortedByText(shapes) }]));
        return { variants: tag, of: sortKeys(variants) };
      }
      return { union: sortedByText(collapsed) };
    }
    if ((checker.isArrayType(type) || checker.isTupleType(type)) && isReference(type)) {
      const args = checker.getTypeArguments(type);
      if (checker.isTupleType(type)) return { tuple: args.map((arg) => describe(arg, depth + 1, inner)) };
      // an array type has exactly one type argument
      return { array: describe(args[0]!, depth + 1, inner) };
    }
    if (type.getCallSignatures().length > 0) return 'function';
    const symbol = type.getSymbol();
    // a lib class or interface (Uint8Array, Buffer, Date, Promise) is kept by name; a lib alias (Record, Pick) is spelled out
    const library = symbol && (symbol.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface)) !== 0 && symbol.getDeclarations()?.some((declaration) => declaration.getSourceFile().hasNoDefaultLib || declaration.getSourceFile().fileName.includes('/node_modules/'));
    if (library) return { named: text };
    if (flags & ts.TypeFlags.Object || type.isIntersection()) {
      const props: Record<string, PropertyDescription> = {};
      for (const property of checker.getPropertiesOfType(type)) {
        const optional = (property.flags & ts.SymbolFlags.Optional) !== 0;
        let value = checker.getTypeOfSymbol(property);
        if (optional && value.isUnion()) value = checker.getUnionType(value.types.filter((member) => !(member.flags & ts.TypeFlags.Undefined)));
        props[property.name] = { optional, type: describe(value, depth + 1, inner) };
      }
      const indexes = checker.getIndexInfosOfType(type).map((info) => ({ key: relative(checker.typeToString(info.keyType)), value: describe(info.type, depth + 1, inner) }));
      return { object: sortKeys(props), ...(indexes.length > 0 ? { index: indexes } : {}) };
    }
    return { ref: text };
  };
  // the property every member holds as a string literal, `type` or `kind` first
  const discriminant = (members: readonly ts.Type[]): string | undefined => {
    const [first] = members;
    if (!first || members.length < 2 || !members.every((member) => member.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return undefined;
    const names = ['type', 'kind', ...checker.getPropertiesOfType(first).map((property) => property.name)];
    return names.find((name) => members.every((member) => {
      const property = checker.getPropertyOfType(member, name);
      return property !== undefined && (checker.getTypeOfSymbol(property).flags & ts.TypeFlags.StringLiteral) !== 0;
    }));
  };
  const tagValue = (member: ts.Type, tag: string): string => {
    const property = checker.getPropertyOfType(member, tag);
    const value = property && checker.getTypeOfSymbol(property);
    if (!value?.isStringLiteral()) throw new Error(`a union member's ${tag} is not a string literal`);
    return value.value;
  };
  return (type) => describe(type, 0, []);
}

function sortedByText(descriptions: readonly Description[]): Description[] {
  // JSON.parse gives back the Description JSON.stringify was given
  return descriptions.map((entry) => JSON.stringify(entry)).sort().map((entry) => JSON.parse(entry) as Description);
}

function sortKeys<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The described contracts of the sources under root. */
export function describeContracts(root = ROOT, contracts: readonly Contract[] = CONTRACTS): Record<string, Description> {
  const files = [...new Set(contracts.map((contract) => join(root, contract.file)))];
  const program = ts.createProgram(files, compilerOptions(root));
  const checker = program.getTypeChecker();
  const describe = describer(checker, root);
  const out: Record<string, Description> = {};
  for (const contract of contracts) {
    const source = program.getSourceFile(join(root, contract.file));
    if (!source) throw new Error(`${contract.file} is not in the program`);
    const symbol = checker.getSymbolAtLocation(source)?.exports?.get(ts.escapeLeadingUnderscores(contract.type));
    if (!symbol) throw new Error(`${contract.file} exports no ${contract.type}`);
    out[contract.type] = describe(checker.getDeclaredTypeOfSymbol(symbol));
  }
  return out;
}

// the quoted names of a list's source text
function quotedNames(list: string): string[] {
  return [...list.matchAll(/'([^']+)'/g)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));
}

export function readProtocolVersion(file = VERSION_FILE): ProtocolVersion {
  const text = readFileSync(file, 'utf8');
  const version = /export const PROTOCOL_VERSION = (\d+);/.exec(text)?.[1];
  const preRelease = /export const PROTOCOL_PRE_RELEASE: boolean = (true|false);/.exec(text)?.[1];
  const features = /export const FEATURES: readonly string\[\] = \[([^\]]*)\];/.exec(text)?.[1];
  if (version === undefined || preRelease === undefined || features === undefined) throw new Error(`${file} does not declare PROTOCOL_VERSION, PROTOCOL_PRE_RELEASE and FEATURES in their usual form`);
  // a file without the list freezes no feature name
  const frozen = /export const FROZEN_FEATURES: readonly string\[\] = \[([^\]]*)\];/.exec(text)?.[1] ?? '';
  return { protocolVersion: Number(version), preRelease: preRelease === 'true', features: quotedNames(features), frozenFeatures: quotedNames(frozen) };
}

/** The names of each contract's own feature list, read as text, by the list's name. */
export function readFeatureLists(root = ROOT, contracts: readonly Contract[] = CONTRACTS): Record<string, string[]> {
  const lists: Record<string, string[]> = {};
  for (const { features } of contracts) {
    if (!features || features.name in lists) continue;
    const list = new RegExp(`export const ${features.name}: readonly string\\[\\] = \\[([^\\]]*)\\];`).exec(readFileSync(join(root, features.file), 'utf8'))?.[1];
    if (list === undefined) throw new Error(`${features.file} does not declare ${features.name} in its usual form`);
    lists[features.name] = quotedNames(list);
  }
  return lists;
}

export function snapshot(root = ROOT, contracts: readonly Contract[] = CONTRACTS, versionFile = VERSION_FILE): Snapshot {
  const featureLists = readFeatureLists(root, contracts);
  return { ...readProtocolVersion(versionFile), ...(Object.keys(featureLists).length > 0 ? { featureLists } : {}), contracts: describeContracts(root, contracts) };
}

const text = (value: unknown): string => JSON.stringify(value);

// Differences between an older and a newer description. A table may gain entries, a tagged union variants and a union values,
// each needing a FEATURES name unless dropsUnknown; an object may gain optional properties; anything else that differs breaks
// an older peer.
function compare(previous: Description, next: Description, where: string, found: Changes, table: boolean, dropsUnknown: boolean): void {
  if (text(previous) === text(next)) return;
  const added = dropsUnknown ? found.optional : found.additive;
  if (typeof previous === 'object' && 'object' in previous && typeof next === 'object' && 'object' in next) {
    for (const [name, property] of Object.entries(previous.object)) {
      const now = next.object[name];
      if (!now) found.breaking.push(`${where}.${name} was removed`);
      else if (now.optional !== property.optional) found.breaking.push(`${where}.${name} became ${now.optional ? 'optional' : 'required'}`);
      else compare(property.type, now.type, `${where}.${name}`, found, false, dropsUnknown);
    }
    for (const [name, property] of Object.entries(next.object)) {
      if (previous.object[name]) continue;
      if (table) found.additive.push(`${where}.${name} was added`);
      else if (property.optional) found.optional.push(`${where}.${name} was added (optional)`);
      else found.breaking.push(`${where}.${name} was added as required`);
    }
    const indexBefore = previous.index ?? [];
    const indexNow = next.index ?? [];
    if (text(indexBefore.map((info) => info.key)) !== text(indexNow.map((info) => info.key))) found.breaking.push(`${where} changed its index signature`);
    else indexNow.forEach((info, at) => compare(indexBefore[at]!.value, info.value, `${where}[${info.key}]`, found, false, dropsUnknown));
    return;
  }
  if (typeof previous === 'object' && 'array' in previous && typeof next === 'object' && 'array' in next) {
    compare(previous.array, next.array, `${where}[]`, found, false, dropsUnknown);
    return;
  }
  // A lone value is a union of one value beside a union of values.
  const valuesOnly = (union: readonly Description[]): boolean => union.every((member) => typeof member === 'string');
  if (typeof previous === 'string' && typeof next === 'object' && 'union' in next && valuesOnly(next.union)) {
    compare({ union: [previous] }, next, where, found, table, dropsUnknown);
    return;
  }
  if (typeof next === 'string' && typeof previous === 'object' && 'union' in previous && valuesOnly(previous.union)) {
    compare(previous, { union: [next] }, where, found, table, dropsUnknown);
    return;
  }
  // A union's values (literals and primitives) compare as sets. Its other members are sorted by their text, so one whose shape
  // grew is compared with the one it replaced only while the order holds; a reorder is compared pairwise and reads as
  // breaking unless each pair only gains optional fields.
  if (typeof previous === 'object' && 'union' in previous && typeof next === 'object' && 'union' in next) {
    const shapesBefore = previous.union.filter((member) => typeof member !== 'string');
    const shapesNow = next.union.filter((member) => typeof member !== 'string');
    if (shapesBefore.length === shapesNow.length) {
      const valuesBefore = previous.union.filter((member) => typeof member === 'string');
      const valuesNow = next.union.filter((member) => typeof member === 'string');
      for (const value of valuesBefore) if (!valuesNow.includes(value)) found.breaking.push(`${where} lost ${value}`);
      for (const value of valuesNow) if (!valuesBefore.includes(value)) added.push(`${where} gained ${value}`);
      shapesNow.forEach((member, index) => {
        const before = shapesBefore[index];
        if (before !== undefined) compare(before, member, `${where}|${index}`, found, false, dropsUnknown);
      });
      return;
    }
  }
  if (typeof previous === 'object' && 'variants' in previous && typeof next === 'object' && 'variants' in next && next.variants === previous.variants) {
    for (const [tag, variant] of Object.entries(previous.of)) {
      const now = next.of[tag];
      if (now === undefined) found.breaking.push(`${where}[${previous.variants}=${tag}] was removed`);
      else compare(variant, now, `${where}[${previous.variants}=${tag}]`, found, false, dropsUnknown);
    }
    for (const tag of Object.keys(next.of)) if (!(tag in previous.of)) added.push(`${where}[${previous.variants}=${tag}] was added`);
    return;
  }
  found.breaking.push(`${where} changed from ${text(previous).slice(0, 200)} to ${text(next).slice(0, 200)}`);
}

/**
 * Whether next may follow previous: a breaking change needs a protocolVersion bump, an addition an older peer refuses or never
 * answers a new FEATURES name, an addition it drops nothing, and a frozen contract never changes. `waivable` says whether every
 * error is one previous's pre-release state lets a writer accept.
 */
export function checkSnapshots(previous: Snapshot, next: Snapshot, contracts: readonly Contract[] = CONTRACTS): CheckResult {
  const kind = new Map(contracts.map((contract) => [contract.type, contract]));
  const found: Changes = { breaking: [], additive: [], optional: [] };
  // each contract's additions by the feature list that gates them: FEATURES, or the contract's own
  const gated = new Map<string, string[]>();
  const gate = (name: string, changes: readonly string[]): void => {
    const source = kind.get(name)?.features?.name ?? 'FEATURES';
    gated.set(source, [...(gated.get(source) ?? []), ...changes]);
  };
  for (const [name, description] of Object.entries(previous.contracts)) {
    const now = next.contracts[name];
    if (now === undefined) {
      found.breaking.push(`${name} was removed`);
      continue;
    }
    const own: Changes = { breaking: [], additive: [], optional: [] };
    compare(description, now, name, own, kind.get(name)?.table === true, kind.get(name)?.dropsUnknown === true);
    found.breaking.push(...own.breaking);
    found.additive.push(...own.additive);
    found.optional.push(...own.optional);
    gate(name, own.additive);
  }
  for (const name of Object.keys(next.contracts)) {
    if (name in previous.contracts) continue;
    found.additive.push(`${name} was added`);
    gate(name, [`${name} was added`]);
  }
  const bumped = next.protocolVersion > previous.protocolVersion;
  const newFeatures = next.features.filter((feature) => !previous.features.includes(feature));
  const errors: string[] = [];
  if (next.protocolVersion < previous.protocolVersion) errors.push(`protocolVersion went down from ${previous.protocolVersion} to ${next.protocolVersion}`);
  for (const name of Object.keys(previous.contracts)) {
    if (kind.get(name)?.frozen && text(previous.contracts[name]) !== text(next.contracts[name])) errors.push(`${name} is frozen across every protocol version and changed`);
  }
  if (!bumped && found.breaking.length > 0) errors.push(...found.breaking.map((change) => `breaking without a protocolVersion bump: ${change}`));
  for (const [source, changes] of gated) {
    // a contract's own list is its link's handshake, which no protocolVersion bump changes
    const added = source === 'FEATURES'
      ? newFeatures.length > 0 || bumped
      : (next.featureLists?.[source] ?? []).some((feature) => !(previous.featureLists?.[source] ?? []).includes(feature));
    if (!added) errors.push(...changes.map((change) => `an older peer cannot take this addition and no new ${source} name gates it: ${change}`));
  }
  if (!bumped && previous.features.some((feature) => !next.features.includes(feature))) errors.push('a welcome feature was removed without a protocolVersion bump');
  for (const [source, names] of Object.entries(previous.featureLists ?? {})) {
    for (const feature of names) if (!(next.featureLists?.[source] ?? []).includes(feature)) errors.push(`${source} lost ${feature}, which its link's peers check`);
  }
  // an app of another protocol reads the names from a refusal to hand terminals over; without one it ends them
  if (previous.preRelease !== true && text(previous.frozenFeatures ?? []) !== text(next.frozenFeatures ?? [])) errors.push('FROZEN_FEATURES is frozen once the protocol is released and changed');
  const reentered = previous.preRelease !== true && next.preRelease === true;
  if (reentered) errors.push('PROTOCOL_PRE_RELEASE went back to true after a release');
  const current = text(previous) === text(next);
  return { ok: errors.length === 0, errors, waivable: previous.preRelease === true && !reentered, breaking: found.breaking, additive: found.additive, optional: found.optional, current };
}

function readMaxFeatures(file = HANDSHAKE_FILE): number {
  const max = /export const MAX_FEATURES = (\d+);/.exec(readFileSync(file, 'utf8'))?.[1];
  if (max === undefined) throw new Error(`${file} does not declare MAX_FEATURES in its usual form`);
  return Number(max);
}

// The welcome's and the core attach's parsers refuse a list past MAX_FEATURES; a name is listed once. Release state waives neither.
function featureListErrors({ features, frozenFeatures = [], featureLists = {} }: Snapshot, maxFeatures: number): string[] {
  const errors = [...new Set(features.filter((feature, index) => features.indexOf(feature) !== index))].map((feature) => `FEATURES names ${feature} more than once`);
  errors.push(...[...new Set(frozenFeatures.filter((feature, index) => frozenFeatures.indexOf(feature) !== index))].map((feature) => `FROZEN_FEATURES names ${feature} more than once`));
  errors.push(...frozenFeatures.filter((feature) => !features.includes(feature)).map((feature) => `FROZEN_FEATURES names ${feature}, which FEATURES does not`));
  if (features.length > maxFeatures) errors.push(`FEATURES holds ${features.length} names, past MAX_FEATURES (${maxFeatures}), so every welcome and core attach would be refused`);
  // a contract's own list crosses in the same welcome
  for (const [source, names] of Object.entries(featureLists)) {
    errors.push(...[...new Set(names.filter((feature, index) => names.indexOf(feature) !== index))].map((feature) => `${source} names ${feature} more than once`));
    if (names.length > maxFeatures) errors.push(`${source} holds ${names.length} names, past MAX_FEATURES (${maxFeatures}), so every welcome would be refused`);
  }
  return errors;
}

// A snapshot file is one snapshot() wrote.
function readSnapshot(file: string): Snapshot {
  return JSON.parse(readFileSync(file, 'utf8')) as Snapshot;
}

const PRE_RELEASE_HINT = 'while PROTOCOL_PRE_RELEASE is true, rerun with --allow-breaking to accept it; otherwise bump PROTOCOL_VERSION or name the addition in FEATURES (src/remote/protocol-version.ts)';

/** The command line; returns the exit code. The paths default to this repository's. */
export function run(argv: readonly string[], { root = ROOT, contracts = CONTRACTS, versionFile = VERSION_FILE, snapshotPath = SNAPSHOT_PATH }: RunOptions = {}): number {
  const next = snapshot(root, contracts, versionFile);
  const listErrors = featureListErrors(next, readMaxFeatures());
  if (listErrors.length > 0) {
    for (const error of listErrors) console.error(error);
    return 1;
  }
  const against = argv.indexOf('--against');
  if (against !== -1) {
    const file = argv[against + 1];
    if (!file) throw new Error('--against needs the older snapshot file');
    const result = checkSnapshots(readSnapshot(file), next, contracts);
    if (result.ok) {
      console.log(`the wire contracts are compatible with ${file}`);
      return 0;
    }
    // the write mode's --allow-breaking accepted these into the committed snapshot, which --check compares
    const report = result.waivable ? console.log : console.error;
    for (const error of result.errors) report(result.waivable ? `accepted while the protocol is pre-release: ${error}` : error);
    return result.waivable ? 0 : 1;
  }
  const result = checkSnapshots(readSnapshot(snapshotPath), next, contracts);
  if (argv.includes('--check')) {
    for (const error of result.errors) console.error(error);
    if (result.current) {
      console.log(`the wire contracts match ${snapshotPath}`);
      return 0;
    }
    console.error(result.ok
      ? `the contracts changed compatibly; run node scripts/protocol-compat.ts and commit ${snapshotPath}`
      : `the contracts changed incompatibly; ${PRE_RELEASE_HINT}`);
    return 1;
  }
  if (!result.ok && !(result.waivable && argv.includes('--allow-breaking'))) {
    for (const error of result.errors) console.error(error);
    console.error(result.waivable
      ? `refused to write ${snapshotPath}; ${PRE_RELEASE_HINT}`
      : `refused to write ${snapshotPath}: the protocol is released, so bump PROTOCOL_VERSION or name the addition in FEATURES (src/remote/protocol-version.ts); a frozen contract never changes`);
    return 1;
  }
  for (const error of result.errors) console.log(`accepted with --allow-breaking: ${error}`);
  writeFileSync(snapshotPath, `${JSON.stringify(next, null, 1)}\n`);
  console.log(`wrote ${snapshotPath}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = run(process.argv.slice(2));
