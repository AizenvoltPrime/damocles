// The Windows stages' Test-DamoclesFolderPrivate over a security descriptor's SDDL, which `icacls /save` writes by SID, so neither
// the display language nor the code page changes what is read; a parity test runs both on the same descriptors. Whether anybody
// has an account no descriptor says, so the caller asks a stage for that.

// SYSTEM, Administrators, CREATOR OWNER, OWNER RIGHTS and TrustedInstaller, as Get-DamoclesTrustedSids lists them beside the user
const TRUSTED_SIDS: readonly string[] = ['S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-3-4', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'];
// SDDL's aliases of those; every other alias names an account outside them
const TRUSTED_ALIASES: readonly string[] = ['SY', 'BA', 'CO', 'OW'];
// the stages' $WRITE_RIGHTS and $READ_RIGHTS
const REFUSED_RIGHTS = 0x2n | 0x4n | 0x10n | 0x40n | 0x100n | 0x10000n | 0x40000n | 0x80000n | 0x10000000n | 0x40000000n | 0x1n | 0x8n | 0x80000000n;
// SDDL's two-letter rights (Win32 "ACE Strings"): the generic, standard, file and directory-object ones
const RIGHTS: Readonly<Record<string, bigint>> = {
  GA: 0x10000000n, GR: 0x80000000n, GW: 0x40000000n, GX: 0x20000000n,
  RC: 0x20000n, SD: 0x10000n, WD: 0x40000n, WO: 0x80000n,
  FA: 0x1f01ffn, FR: 0x120089n, FW: 0x120116n, FX: 0x1200a0n,
  CC: 0x1n, DC: 0x2n, LC: 0x4n, SW: 0x8n, RP: 0x10n, WP: 0x20n, DT: 0x40n, LO: 0x80n, CR: 0x100n,
};
const ALLOW_TYPES: readonly string[] = ['A', 'OA', 'XA', 'ZA'];

function rightsOf(text: string): bigint | undefined {
  if (/^0x[0-9a-f]+$/i.test(text) || /^\d+$/.test(text)) return BigInt(text);
  if (text.length % 2 !== 0) return undefined;
  let rights = 0n;
  for (const name of text.match(/../g) ?? []) {
    const known = RIGHTS[name];
    if (known === undefined) return undefined;
    rights |= known;
  }
  return rights;
}

// LA is this machine's built-in Administrator account, which is the user when the user's SID ends in its RID, 500.
const isTrusted = (account: string, userSid: string): boolean =>
  account === userSid || TRUSTED_SIDS.includes(account) || TRUSTED_ALIASES.includes(account) || (account === 'LA' && userSid.endsWith('-500'));

// The stages' $APP_CONTAINER_SID; AC is ALL APPLICATION PACKAGES.
const isAppContainer = (account: string): boolean => account === 'AC' || /^S-1-15-[23]-/.test(account);

// The DACL's entries, without their parentheses; undefined for a descriptor without a DACL, or with a null one, which grants
// everyone everything. A conditional entry nests parentheses.
function daclEntries(sddl: string): string[] | undefined {
  const at = sddl.indexOf('D:');
  if (at < 0) return undefined;
  const entries: string[] = [];
  let depth = 0;
  let from = 0;
  let flags = '';
  for (let index = at + 2; index < sddl.length; index++) {
    const char = sddl[index]!;
    if (char === '(' && depth++ === 0) from = index + 1;
    else if (char === ')' && --depth === 0) entries.push(sddl.slice(from, index));
    else if (depth === 0 && char === 'S' && sddl[index + 1] === ':') break;
    else if (depth === 0) flags += char;
  }
  return depth !== 0 || flags.includes('NO_ACCESS_CONTROL') ? undefined : entries;
}

/** Whether the account has the shape of a machine's or a domain's own, so Test-DamoclesNobody may say that nobody has it. */
export const mayBeNobody = (account: string): boolean => /^S-1-5-21(?:-\d+){4}$/.test(account);

/**
 * Whether the descriptor lets only the user, SYSTEM, Administrators and the owner's own accounts read or change a folder or,
 * through inheritance, what is made in it; what it cannot read is not private. The entries of an account `leave` answers true for
 * count for nothing. The owner is judged only where the descriptor names one: icacls saves none. It does not say whether it is a
 * folder's, which the caller checks.
 */
export function aclIsPrivate(sddl: string, userSid: string, leave: (account: string) => boolean = () => false): boolean {
  const owner = /^O:(.+?)(?=G:|D:|S:|$)/.exec(sddl)?.[1];
  if (owner !== undefined && !isTrusted(owner, userSid)) return false;
  return daclEntries(sddl)?.every((entry) => {
    const [type, , rights, , , account] = entry.split(';');
    if (type === undefined || rights === undefined || account === undefined) return false;
    if (!ALLOW_TYPES.includes(type) || isTrusted(account, userSid) || isAppContainer(account) || leave(account)) return true;
    const granted = rightsOf(rights);
    return granted !== undefined && (granted & REFUSED_RIGHTS) === 0n;
  }) ?? false;
}

/** The descriptor `icacls /save` wrote for one folder: UTF-16 lines of its name, then its SDDL. */
export function savedDescriptor(bytes: Buffer): string | undefined {
  const lines = bytes.toString('utf16le').replace(/^\uFEFF/, '').split(/\r?\n/);
  return lines.find((line) => /^(?:O:|G:|D:|S:)/.test(line));
}
