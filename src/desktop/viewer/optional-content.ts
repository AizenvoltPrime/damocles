import {
  PDFArray,
  PDFContentStream,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  decodePDFRawStream,
  type PDFContext,
  type PDFDocument,
  type PDFObject,
} from '@cantoo/pdf-lib';

/** Whether content marked with `value` (an /OC entry or a /Properties value) prints; content with no group prints. */
export type PrintsGroup = (value: PDFObject | undefined) => boolean;

/** The names one content stream uses, as its resources resolve them. */
export interface StreamNames {
  // whether the /Properties entry an /OC run names hides it when printing
  property(name: string): boolean;
  // whether the XObject a Do names has its own /OC hiding it when printing
  xobject(name: string): boolean;
  // what a visible Do of `name` draws where the text rendering mode is `mode`: `operand`, the encoded name (slash included) of
  // another XObject to draw instead, or undefined for `name` itself; and whether that depends on the mode
  draw(name: string, mode: number): { readonly operand?: string; readonly byMode: boolean };
  // whether the font a Tf names is a Type 3 font
  type3(name: string): boolean;
}

const isWhite = (byte: number): boolean => byte === 0x00 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d || byte === 0x20;
const isDelimiter = (byte: number): boolean => byte === 0x28 || byte === 0x29 || byte === 0x3c || byte === 0x3e || byte === 0x5b || byte === 0x5d || byte === 0x7b || byte === 0x7d || byte === 0x2f || byte === 0x25;
const isRegular = (byte: number): boolean => !isWhite(byte) && !isDelimiter(byte);
const ascii = (data: Uint8Array, start: number, end: number): string => String.fromCharCode(...data.subarray(start, end));
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
// a name is at most 127 bytes (ISO 32000-1 C.2); no operator or number is longer than this
const LONGEST_WORD = 127;

type Token =
  | { readonly kind: 'operand'; readonly start: number; readonly end: number; readonly name?: string; readonly number?: number; readonly delimiter?: string }
  | { readonly kind: 'operator'; readonly start: number; readonly end: number; readonly op: string };

/** The tokens of a content stream (ISO 32000-1 7.2, 7.8.2); strings, comments and inline image data are never read as operators. */
function* tokens(data: Uint8Array): Generator<Token, void, number | undefined> {
  let at = 0;
  while (at < data.length) {
    const byte = data[at]!;
    if (isWhite(byte)) {
      at += 1;
    } else if (byte === 0x25) {
      while (at < data.length && data[at] !== 0x0a && data[at] !== 0x0d) at += 1;
    } else if (byte === 0x28) {
      const start = at;
      let depth = 0;
      for (; at < data.length; at += 1) {
        const char = data[at]!;
        if (char === 0x5c) at += 1;
        else if (char === 0x28) depth += 1;
        else if (char === 0x29 && --depth === 0) break;
      }
      at += 1;
      yield { kind: 'operand', start, end: at };
    } else if (byte === 0x3c && data[at + 1] !== 0x3c) {
      const start = at;
      while (at < data.length && data[at] !== 0x3e) at += 1;
      at += 1;
      yield { kind: 'operand', start, end: at };
    } else if (byte === 0x3c || byte === 0x3e) {
      // << or >> of a dictionary operand
      yield { kind: 'operand', start: at, end: at + 2, delimiter: ascii(data, at, at + 2) };
      at += 2;
    } else if (byte === 0x5b || byte === 0x5d || byte === 0x7b || byte === 0x7d || byte === 0x29) {
      yield { kind: 'operand', start: at, end: at + 1, delimiter: ascii(data, at, at + 1) };
      at += 1;
    } else if (byte === 0x2f) {
      const start = at;
      at += 1;
      while (at < data.length && isRegular(data[at]!)) at += 1;
      yield at - start - 1 > LONGEST_WORD ? { kind: 'operand', start, end: at } : { kind: 'operand', start, end: at, name: decodeName(ascii(data, start + 1, at)) };
    } else {
      const start = at;
      while (at < data.length && isRegular(data[at]!)) at += 1;
      const word = at - start > LONGEST_WORD ? '' : ascii(data, start, at);
      if (NUMBER.test(word)) yield { kind: 'operand', start, end: at, number: Number(word) };
      else if (word === 'true' || word === 'false' || word === 'null') yield { kind: 'operand', start, end: at, name: word };
      else {
        // after ID the caller says where the inline image's data ends, which is never before it
        const resume = yield { kind: 'operator', start, end: at, op: word };
        if (resume !== undefined) at = Math.max(at, resume);
      }
    }
  }
}

const decodeName = (raw: string): string => raw.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

// inline image colour spaces by the components each sample has (ISO 32000-1 table 93 abbreviations)
const COMPONENTS: Readonly<Record<string, number>> = { G: 1, DeviceGray: 1, CalGray: 1, RGB: 3, DeviceRGB: 3, CalRGB: 3, CMYK: 4, DeviceCMYK: 4, I: 1, Indexed: 1 };

type Operand = Extract<Token, { kind: 'operand' }>;

// An inline image's data length when its dictionary fixes it: /L, or, with no filter, its rows of /W samples of /BPC bits
// per component. Undefined when only a search for EI can tell.
function inlineImageLength(dict: readonly Operand[]): number | undefined {
  const entries = new Map<string, Operand>();
  for (let at = 0; at < dict.length; at += 1) {
    const key = dict[at]!.name;
    if (key === undefined) continue;
    const value = dict[at + 1];
    if (value === undefined) break;
    // an array value counts by its first name ([/I /RGB 1 <...>] is indexed); a dictionary value is skipped whole
    if (value.delimiter === '[' || value.delimiter === '<<') {
      const close = value.delimiter === '[' ? ']' : '>>';
      let depth = 0;
      let end = at + 1;
      for (; end < dict.length; end += 1) {
        if (dict[end]!.delimiter === value.delimiter) depth += 1;
        else if (dict[end]!.delimiter === close && --depth === 0) break;
      }
      if (value.delimiter === '[' && dict[at + 2]?.name !== undefined) entries.set(key, dict[at + 2]!);
      at = end;
    } else {
      entries.set(key, value);
      at += 1;
    }
  }
  const number = (...keys: string[]): number | undefined => keys.map((key) => entries.get(key)?.number).find((value) => value !== undefined);
  const declared = number('L', 'Length');
  if (declared !== undefined) return Number.isSafeInteger(declared) && declared >= 0 ? declared : undefined;
  if (entries.has('F') || entries.has('Filter')) return undefined;
  const width = number('W', 'Width');
  const height = number('H', 'Height');
  const mask = (entries.get('IM') ?? entries.get('ImageMask'))?.name === 'true';
  const bits = mask ? 1 : number('BPC', 'BitsPerComponent');
  const space = (entries.get('CS') ?? entries.get('ColorSpace'))?.name;
  const components = mask ? 1 : space === undefined ? undefined : COMPONENTS[space];
  const counts = [width, height, bits, components];
  if (!counts.every((count) => count !== undefined && Number.isSafeInteger(count) && count > 0)) return undefined;
  return height! * Math.ceil((width! * components! * bits!) / 8);
}

/** Where an inline image's data, which starts at `start`, ends with its EI: after a length its dictionary fixes, else at the first EI with white space around it. */
function inlineImageEnd(data: Uint8Array, start: number, declared: number | undefined): number {
  if (declared !== undefined) {
    let at = start + declared;
    while (at < data.length && isWhite(data[at]!)) at += 1;
    if (data[at] === 0x45 && data[at + 1] === 0x49) return at + 2;
  }
  for (let at = start + 1; at + 1 < data.length; at += 1) {
    if (data[at] === 0x45 && data[at + 1] === 0x49 && isWhite(data[at - 1]!) && (at + 2 === data.length || isWhite(data[at + 2]!) || isDelimiter(data[at + 2]!))) return at + 2;
  }
  return data.length;
}

const PAINTS = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);
const SHOWS = new Set(['Tj', 'TJ', '\'', '"']);
const bytesOf = (text: string): Uint8Array => Uint8Array.from(text, (char) => char.charCodeAt(0));
// text rendering modes 4 to 7 add the glyphs to the clip (ISO 32000-1 table 106)
const FIRST_CLIP_MODE = 4;

/** A content stream baked for printing, and whether it came out different for another starting text rendering mode. */
export interface Baked {
  readonly bytes: Uint8Array;
  readonly byMode: boolean;
}

// In a hidden run a path ends with n, keeping its clip, and a text show turns invisible and sets its mode back, keeping the
// text position; every `/OC <name> BDC` becomes `/OC BMC`, which names no group. `mode` is the text rendering mode the
// stream starts in. docs/invariants.md "File viewers", The print copy
export function bakeContent(data: Uint8Array, names: StreamNames, mode = 0): Baked {
  const edits: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  // whether each open marked-content run hides its content, and how many open ones do
  const runs: boolean[] = [];
  let hiddenRuns = 0;
  // per graphics state level: the text rendering mode, whether this stream set it, and whether the current font is Type 3
  const modes: Array<{ mode: number; set: boolean; type3: boolean }> = [{ mode, set: false, type3: false }];
  let byMode = false;
  let operands: Operand[] = [];
  const lexer = tokens(data);
  let step = lexer.next();
  while (!step.done) {
    const token = step.value;
    if (token.kind === 'operand') {
      operands.push(token);
      step = lexer.next();
      continue;
    }
    const start = operands[0]?.start ?? token.start;
    const inHidden = hiddenRuns > 0;
    const current = modes[modes.length - 1]!;
    const replace = (text: string | Uint8Array): void => { edits.push({ start, end: token.end, bytes: typeof text === 'string' ? bytesOf(text) : text }); };
    let resume: number | undefined;
    switch (token.op) {
      case 'BDC': {
        const [tag, property] = operands;
        const isOc = tag?.name === 'OC' && operands.length === 2;
        const hides = isOc && property?.name !== undefined && names.property(property.name);
        runs.push(hides);
        if (hides) hiddenRuns += 1;
        if (isOc) replace('/OC BMC');
        break;
      }
      case 'BMC': runs.push(false); break;
      case 'EMC': if (runs.pop() === true) hiddenRuns -= 1; break;
      case 'q': modes.push({ ...current }); break;
      case 'Q': if (modes.length > 1) modes.pop(); break;
      case 'Tr': {
        const value = operands[0]?.number;
        if (value !== undefined && Number.isInteger(value) && value >= 0 && value <= 7) modes[modes.length - 1] = { ...current, mode: value, set: true };
        break;
      }
      case 'Tf': {
        const font = operands[0]?.name;
        if (font !== undefined) modes[modes.length - 1] = { ...current, type3: names.type3(font) };
        break;
      }
      case 'BI': {
        // the image's dictionary runs to ID; its data then to EI
        const dict: Operand[] = [];
        let entry = lexer.next();
        while (!entry.done && !(entry.value.kind === 'operator' && entry.value.op === 'ID')) {
          if (entry.value.kind === 'operand') dict.push(entry.value);
          entry = lexer.next();
        }
        const dataStart = entry.done ? data.length : entry.value.end + 1;
        const end = inlineImageEnd(data, dataStart, inlineImageLength(dict));
        if (inHidden) edits.push({ start, end, bytes: new Uint8Array() });
        resume = end;
        if (entry.done) { step = entry; operands = []; continue; }
        break;
      }
      case 'Do': {
        const name = operands[0]?.name;
        if (name === undefined) break;
        if (inHidden || names.xobject(name)) {
          replace('');
          break;
        }
        const drawn = names.draw(name, current.mode);
        if (drawn.byMode && !current.set) byMode = true;
        if (drawn.operand !== undefined) replace(`${drawn.operand} Do`);
        break;
      }
      default:
        if (!inHidden) break;
        if (PAINTS.has(token.op)) replace('n');
        else if (token.op === 'sh') replace('');
        else if (SHOWS.has(token.op)) {
          if (!current.set) byMode = true;
          // pdf.js and PDFium skip only mode 3 for a Type 3 font, and its glyphs add nothing to a clip
          const invisible = current.mode >= FIRST_CLIP_MODE && !current.type3 ? 7 : 3;
          const show = data.subarray(start, token.end);
          const parts = [bytesOf(`${invisible} Tr `), show, bytesOf(` ${current.mode} Tr`)];
          replace(concat(parts));
        }
    }
    operands = [];
    step = lexer.next(resume);
  }
  return { bytes: edits.length === 0 ? data : splice(data, edits), byMode };
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function splice(data: Uint8Array, edits: ReadonlyArray<{ start: number; end: number; bytes: Uint8Array }>): Uint8Array {
  const parts: Uint8Array[] = [];
  let at = 0;
  for (const edit of edits) {
    parts.push(data.subarray(at, edit.start), edit.bytes);
    at = edit.end;
  }
  parts.push(data.subarray(at));
  return concat(parts);
}

const nameOf = (value: PDFObject | undefined): string | undefined => (value instanceof PDFName ? value.decodeText() : undefined);
const refsIn = (context: PDFContext, value: PDFObject | undefined): PDFRef[] => {
  const array = context.lookup(value);
  if (value instanceof PDFRef && !(array instanceof PDFArray)) return [value];
  return array instanceof PDFArray ? array.asArray().filter((item): item is PDFRef => item instanceof PDFRef) : [];
};
// pdf.js reads a visibility expression this deep and no deeper
const DEEPEST_EXPRESSION = 10;

// Whether each optional content group prints, per ISO 32000-1 8.11.4.4; a group /OCProperties does not list prints.
// docs/invariants.md "File viewers", The print copy
export function printVisibility(doc: PDFDocument): PrintsGroup {
  const context = doc.context;
  const properties = doc.catalog.lookupMaybe(PDFName.of('OCProperties'), PDFDict);
  const config = properties?.lookupMaybe(PDFName.of('D'), PDFDict);
  const on = new Map<PDFRef, boolean>();
  const base = nameOf(config?.get(PDFName.of('BaseState'))) !== 'OFF';
  for (const ref of refsIn(context, properties?.get(PDFName.of('OCGs')))) on.set(ref, base);
  for (const ref of refsIn(context, config?.get(PDFName.of('ON')))) on.set(ref, true);
  for (const ref of refsIn(context, config?.get(PDFName.of('OFF')))) on.set(ref, false);
  for (const item of config?.lookupMaybe(PDFName.of('AS'), PDFArray)?.asArray() ?? []) {
    const usage = context.lookup(item);
    if (!(usage instanceof PDFDict) || nameOf(usage.get(PDFName.of('Event'))) !== 'Print') continue;
    const categories = refsOrNames(context, usage.get(PDFName.of('Category')));
    if (!categories.includes('Print')) continue;
    for (const ref of refsIn(context, usage.get(PDFName.of('OCGs')))) {
      const group = context.lookup(ref);
      const state = group instanceof PDFDict ? nameOf(group.lookupMaybe(PDFName.of('Usage'), PDFDict)?.lookupMaybe(PDFName.of('Print'), PDFDict)?.get(PDFName.of('PrintState'))) : undefined;
      if (state === 'ON' || state === 'OFF') on.set(ref, state === 'ON');
    }
  }
  const group = (ref: PDFRef): boolean => on.get(ref) ?? true;
  const expression = (value: PDFObject | undefined, depth: number): boolean => {
    if (value instanceof PDFRef && !(context.lookup(value) instanceof PDFArray)) return group(value);
    const array = context.lookup(value);
    if (!(array instanceof PDFArray) || depth > DEEPEST_EXPRESSION) return true;
    const [operator, ...rest] = array.asArray();
    const states = rest.map((item) => expression(item, depth + 1));
    switch (nameOf(operator)) {
      case 'And': return states.every(Boolean);
      case 'Or': return states.some(Boolean);
      case 'Not': return states.length === 0 ? true : !states[0];
      default: return true;
    }
  };
  return (value) => {
    const dict = context.lookup(value);
    if (!(dict instanceof PDFDict)) return true;
    const type = nameOf(dict.get(PDFName.of('Type')));
    if (type === 'OCG') return value instanceof PDFRef ? group(value) : true;
    if (type !== 'OCMD') return true;
    if (dict.has(PDFName.of('VE'))) return expression(dict.get(PDFName.of('VE')), 0);
    const members = refsIn(context, dict.get(PDFName.of('OCGs')));
    if (members.length === 0) return true;
    const states = members.map(group);
    switch (nameOf(dict.get(PDFName.of('P'))) ?? 'AnyOn') {
      case 'AllOn': return states.every(Boolean);
      case 'AnyOff': return states.some((state) => !state);
      case 'AllOff': return states.every((state) => !state);
      default: return states.some(Boolean);
    }
  };
}

function refsOrNames(context: PDFContext, value: PDFObject | undefined): string[] {
  const array = context.lookup(value);
  const items = array instanceof PDFArray ? array.asArray() : [array];
  return items.map((item) => nameOf(item)).filter((name): name is string => name !== undefined);
}

/** Whether `holder`'s own /OC hides it when printing. */
export const hiddenByOc = (holder: PDFDict, prints: PrintsGroup): boolean => holder.has(PDFName.of('OC')) && !prints(holder.get(PDFName.of('OC')));

function decoded(stream: PDFStream): Uint8Array {
  if (stream instanceof PDFRawStream) return decodePDFRawStream(stream).decode();
  if (stream instanceof PDFContentStream) return stream.getUnencodedContents();
  return stream.getContents();
}

/** A stream like `stream` holding `contents`, flate-encoded, with the same dictionary otherwise. */
function restream(context: PDFContext, stream: PDFStream, contents: Uint8Array): PDFStream {
  const dict = stream.dict.clone(context);
  for (const key of ['Filter', 'DecodeParms', 'Length', 'DL']) dict.delete(PDFName.of(key));
  return context.flateStream(contents, Object.fromEntries(dict.entries().map(([key, value]) => [key.decodeText(), value])));
}

const dictOf = (value: PDFObject | undefined): PDFDict | undefined => (value instanceof PDFDict ? value : undefined);

// Runs before annotations are drawn into their pages, so a run the page leaves open ends with the page's own content.
// docs/invariants.md "File viewers", The print copy
export function bakeOptionalContent(doc: PDFDocument, prints: PrintsGroup): void {
  const context = doc.context;
  // each form's own content before baking, its baked copy per starting mode, and whether those copies differ
  const originals = new Map<PDFRef, PDFStream>();
  const forms = new Map<PDFRef, { byMode: boolean; refs: Map<number, PDFRef> }>();
  const baking = new Set<PDFRef>();
  // the name operand each per-mode copy got in an XObject dictionary, by `<name>\0<mode>`, so every Do of it shares the one key
  const copyNames = new Map<PDFDict, Map<string, string>>();
  // streams reached through resources rather than a Do; each starts in the initial graphics state
  const pending: Array<{ readonly ref: PDFRef; readonly resources: PDFDict | undefined }> = [];

  const isContentStream = (stream: PDFStream): boolean => {
    const subtype = nameOf(stream.dict.get(PDFName.of('Subtype')));
    const patternType = stream.dict.lookupMaybe(PDFName.of('PatternType'), PDFNumber)?.asNumber();
    // an appearance stream or glyph procedure may have no /Subtype; an image or a PostScript XObject is no content stream
    return subtype === 'Form' || patternType === 1 || (subtype === undefined && patternType === undefined);
  };

  const namesIn = (resources: PDFDict | undefined): StreamNames => {
    const xobjects = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    const fonts = resources?.lookupMaybe(PDFName.of('Font'), PDFDict);
    return {
      type3: (name) => nameOf(dictOf(context.lookup(fonts?.get(PDFName.of(name))))?.get(PDFName.of('Subtype'))) === 'Type3',
      property: (name) => !prints(resources?.lookupMaybe(PDFName.of('Properties'), PDFDict)?.get(PDFName.of(name))),
      xobject: (name) => {
        const target = context.lookup(xobjects?.get(PDFName.of(name)));
        return target instanceof PDFStream && hiddenByOc(target.dict, prints);
      },
      draw: (name, mode) => {
        const ref = xobjects?.get(PDFName.of(name));
        if (!(ref instanceof PDFRef)) return { byMode: false };
        const baked = formFor(ref, mode, resources);
        if (baked.ref === ref) return { byMode: baked.byMode };
        const named = copyNames.get(xobjects!) ?? new Map<string, string>();
        copyNames.set(xobjects!, named);
        let operand = named.get(`${name}\0${mode}`);
        if (operand === undefined) {
          const key = xobjects!.uniqueKey(name);
          xobjects!.set(key, baked.ref);
          operand = key.asString();
          named.set(`${name}\0${mode}`, operand);
        }
        return { operand, byMode: true };
      },
    };
  };

  // the resources a stream names that hold more content: patterns, soft mask groups, Type 3 glyphs and every form
  const queueResources = (resources: PDFDict | undefined): void => {
    if (resources === undefined) return;
    for (const key of ['XObject', 'Pattern']) for (const [, value] of resources.lookupMaybe(PDFName.of(key), PDFDict)?.entries() ?? []) if (value instanceof PDFRef) pending.push({ ref: value, resources });
    for (const [, value] of resources.lookupMaybe(PDFName.of('ExtGState'), PDFDict)?.entries() ?? []) {
      const group = dictOf(dictOf(context.lookup(value))?.lookupMaybe(PDFName.of('SMask'), PDFDict))?.get(PDFName.of('G'));
      if (group instanceof PDFRef) pending.push({ ref: group, resources });
    }
    for (const [, value] of resources.lookupMaybe(PDFName.of('Font'), PDFDict)?.entries() ?? []) {
      const font = dictOf(context.lookup(value));
      if (font === undefined || nameOf(font.get(PDFName.of('Subtype'))) !== 'Type3') continue;
      // a Type 3 font with no /Resources draws its glyphs with the resources of the stream that shows them
      const own = font.lookupMaybe(PDFName.of('Resources'), PDFDict) ?? resources;
      for (const [, glyph] of font.lookupMaybe(PDFName.of('CharProcs'), PDFDict)?.entries() ?? []) if (glyph instanceof PDFRef) pending.push({ ref: glyph, resources: own });
    }
  };

  // the baked copy of the form `ref` for starting `mode`; the form's own ref holds its copy for mode 0
  function formFor(ref: PDFRef, mode: number, fallback: PDFDict | undefined): { ref: PDFRef; byMode: boolean } {
    const known = forms.get(ref);
    if (known !== undefined && !known.byMode) return { ref, byMode: false };
    const made = known?.refs.get(mode);
    if (made !== undefined) return { ref: made, byMode: true };
    // a form that draws itself is invalid; it is left as it is
    if (baking.has(ref)) return { ref, byMode: false };
    const found = context.lookup(ref);
    const stream = originals.get(ref) ?? (found instanceof PDFStream ? found : undefined);
    if (stream === undefined || !isContentStream(stream)) return { ref, byMode: false };
    originals.set(ref, stream);
    const own = stream.dict.lookupMaybe(PDFName.of('Resources'), PDFDict) ?? fallback;
    baking.add(ref);
    const bake = (start: number): Baked => (hiddenByOc(stream.dict, prints) ? { bytes: new Uint8Array(), byMode: false } : bakeContent(decoded(stream), namesIn(own), start));
    const first = bake(mode);
    const entry = known ?? { byMode: first.byMode, refs: new Map<number, PDFRef>() };
    forms.set(ref, entry);
    let target = ref;
    if (!first.byMode || mode === 0) {
      context.assign(ref, restream(context, stream, first.bytes));
    } else {
      target = context.register(restream(context, stream, first.bytes));
      if (!entry.refs.has(0)) {
        context.assign(ref, restream(context, stream, bake(0).bytes));
        entry.refs.set(0, ref);
      }
    }
    entry.refs.set(mode, target);
    baking.delete(ref);
    queueResources(own);
    return { ref: target, byMode: first.byMode };
  }

  for (const page of doc.getPages()) {
    const contents = page.node.Contents();
    const resources = page.node.Resources();
    if (contents !== undefined) {
      const streams = contents instanceof PDFArray ? contents.asArray().map((item) => context.lookup(item)) : [contents];
      // a page's content streams are one stream cut anywhere, so a run may open in one and close in the next
      const joined = concat(streams.filter((item): item is PDFStream => item instanceof PDFStream).flatMap((stream) => [decoded(stream), bytesOf('\n')]));
      page.node.set(PDFName.of('Contents'), context.register(context.flateStream(bakeContent(joined, namesIn(resources)).bytes)));
    }
    queueResources(resources);
    for (const annotation of page.node.Annots()?.asArray() ?? []) {
      const normal = dictOf(context.lookup(annotation))?.lookupMaybe(PDFName.of('AP'), PDFDict)?.get(PDFName.of('N'));
      const states = context.lookup(normal);
      const appearances = states instanceof PDFDict && !(states instanceof PDFStream) ? states.entries().map(([, state]) => state) : [normal];
      for (const appearance of appearances) if (appearance instanceof PDFRef) pending.push({ ref: appearance, resources });
    }
  }
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) formFor(item.ref, 0, item.resources);
}
