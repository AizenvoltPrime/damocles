import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFString, type PDFRef } from '@cantoo/pdf-lib';
import { describe, expect, it } from 'vitest';
import { bakeContent, bakeOptionalContent, printVisibility, type StreamNames } from '../optional-content';

// Content streams as text; every byte is below 0x80 except where a test sets binary data.
const bytes = (text: string): Uint8Array => Uint8Array.from(text, (char) => char.charCodeAt(0));
const text = (data: Uint8Array): string => String.fromCharCode(...data);
const HIDDEN = new Set(['Off', 'Off2']);
// T3 names a Type 3 font
const names = (hiddenXObjects: ReadonlySet<string> = new Set(), draw: StreamNames['draw'] = () => ({ byMode: false })): StreamNames => ({
  property: (name) => HIDDEN.has(name),
  xobject: (name) => hiddenXObjects.has(name),
  draw,
  type3: (name) => name === 'T3',
});
const baked = (content: string, hiddenXObjects?: ReadonlySet<string>): string => text(bakeContent(bytes(content), names(hiddenXObjects)).bytes);
// a hidden text show as the bake writes it: shown invisibly, the mode set back after it
const invisible = (show: string, mode = 0, as = 3): string => `${as} Tr ${show} ${mode} Tr`;

describe('baking optional content into a content stream', () => {
  it('turns every /OC run into a plain marked run, and keeps a visible one\'s content', () => {
    expect(baked('/OC /On BDC BT /F1 9 Tf (shown) Tj ET EMC')).toBe('/OC BMC BT /F1 9 Tf (shown) Tj ET EMC');
  });

  it('paints nothing in a hidden run and keeps its graphics and text state, its text shown invisibly so what follows draws as before', () => {
    expect(baked('q /OC /Off BDC 2 w 1 0 0 RG 0 0 m 9 9 l S 0 0 5 5 re W n q 2 0 0 2 0 0 cm /Im1 Do /Sh0 sh Q BT /F1 9 Tf 1 2 Td (gone) Tj [(a) -20 (b)] TJ (next) \' 1 2 (word) " ET EMC Q'))
      .toBe(`q /OC BMC 2 w 1 0 0 RG 0 0 m 9 9 l n 0 0 5 5 re W n q 2 0 0 2 0 0 cm   Q BT /F1 9 Tf 1 2 Td ${invisible('(gone) Tj')} ${invisible('[(a) -20 (b)] TJ')} ${invisible('(next) \'')} ${invisible('1 2 (word) "')} ET EMC Q`);
  });

  it('turns every path painting operator of a hidden run into n', () => {
    expect(baked('/OC /Off BDC 0 0 m 1 1 l S s f F f* B B* b b* EMC')).toBe('/OC BMC 0 0 m 1 1 l n n n n n n n n n EMC');
  });

  it('sets back the text rendering mode the show had, through q and Q, and clips with 7 where the mode clips', () => {
    expect(baked('2 Tr /OC /Off BDC (a) Tj EMC')).toBe(`2 Tr /OC BMC ${invisible('(a) Tj', 2)} EMC`);
    expect(baked('5 Tr /OC /Off BDC (a) Tj EMC')).toBe(`5 Tr /OC BMC ${invisible('(a) Tj', 5, 7)} EMC`);
    expect(baked('q 2 Tr Q /OC /Off BDC (a) Tj EMC')).toBe(`q 2 Tr Q /OC BMC ${invisible('(a) Tj')} EMC`);
  });

  it('shows hidden Type 3 text with mode 3 even where the mode clips, since renderers paint Type 3 glyphs in mode 7', () => {
    expect(baked('5 Tr /T3 12 Tf /OC /Off BDC (a) Tj EMC /F1 12 Tf /OC /Off BDC (b) Tj EMC')).toBe(`5 Tr /T3 12 Tf /OC BMC ${invisible('(a) Tj', 5)} EMC /F1 12 Tf /OC BMC ${invisible('(b) Tj', 5, 7)} EMC`);
    expect(baked('5 Tr /F1 12 Tf q /T3 12 Tf Q /OC /Off BDC (a) Tj EMC')).toBe(`5 Tr /F1 12 Tf q /T3 12 Tf Q /OC BMC ${invisible('(a) Tj', 5, 7)} EMC`);
  });

  it('says when its output depends on the mode the stream starts in', () => {
    const inherited = bakeContent(bytes('/OC /Off BDC (a) Tj EMC'), names(), 1);
    expect([text(inherited.bytes), inherited.byMode]).toEqual([`/OC BMC ${invisible('(a) Tj', 1)} EMC`, true]);
    const set = bakeContent(bytes('0 Tr /OC /Off BDC (a) Tj EMC'), names(), 1);
    expect([text(set.bytes), set.byMode]).toEqual([`0 Tr /OC BMC ${invisible('(a) Tj')} EMC`, false]);
    expect(bakeContent(bytes('(a) Tj'), names(), 1).byMode).toBe(false);
  });

  it('draws each visible form for the mode where it is drawn, under the name the document gives that copy', () => {
    const asked: Array<readonly [string, number]> = [];
    const draw: StreamNames['draw'] = (name, mode) => {
      asked.push([name, mode]);
      return mode === 0 ? { byMode: true } : { operand: `/${name}Tr${mode}`, byMode: true };
    };
    const result = bakeContent(bytes('/Fm0 Do 2 Tr /Fm0 Do /OC /Off BDC /Fm0 Do EMC'), names(new Set(), draw));
    expect(text(result.bytes)).toBe('/Fm0 Do 2 Tr /Fm0Tr2 Do /OC BMC  EMC');
    expect(asked).toEqual([['Fm0', 0], ['Fm0', 2]]);
    expect(result.byMode).toBe(true);
  });

  it('counts nested marked content, so a hidden run ends at its own EMC', () => {
    expect(baked('/OC /Off BDC /Span <</MCID 0>> BDC (a) Tj EMC /P BMC (b) Tj EMC (c) Tj EMC (d) Tj'))
      .toBe(`/OC BMC /Span <</MCID 0>> BDC ${invisible('(a) Tj')} EMC /P BMC ${invisible('(b) Tj')} EMC ${invisible('(c) Tj')} EMC (d) Tj`);
  });

  it('hides a visible run nested in a hidden one, and a hidden run nested in a visible one', () => {
    expect(baked('/OC /Off BDC /OC /On BDC (a) Tj EMC EMC /OC /On BDC (b) Tj /OC /Off2 BDC (c) Tj EMC (d) Tj EMC'))
      .toBe(`/OC BMC /OC BMC ${invisible('(a) Tj')} EMC EMC /OC BMC (b) Tj /OC BMC ${invisible('(c) Tj')} EMC (d) Tj EMC`);
  });

  it('hides the rest of the stream after a hidden run with no EMC', () => {
    expect(baked('(a) Tj /OC /Off BDC (b) Tj (c) Tj')).toBe(`(a) Tj /OC BMC ${invisible('(b) Tj')} ${invisible('(c) Tj')}`);
  });

  it('reads operators inside strings, hex strings, comments, arrays and dictionaries as data', () => {
    const content = '/OC /On BDC (EMC \\) BDC (nested (EMC) parens)\\\\) Tj <454D43> Tj % EMC in a comment\n[(EMC) 5 (BDC)] TJ /Tag <</Key [/EMC (x)] /Sub <</A 1>>>> BDC EMC EMC (after) Tj';
    expect(baked(content)).toBe(content.replace('/OC /On BDC', '/OC BMC'));
    expect(baked('/OC /Off BDC (EMC \\) BDC) Tj % EMC\n EMC (shown) Tj')).toBe(`/OC BMC ${invisible('(EMC \\) BDC) Tj')} % EMC\n EMC (shown) Tj`);
  });

  it('drops a hidden run\'s inline image, binary data included, and keeps a visible one byte for byte', () => {
    const image = 'BI /W 2 /H 1 /BPC 8 /CS /G ID \u00ffEI\u0000 EI';
    expect(baked(`/OC /Off BDC ${image} EMC ${image} (x) Tj`)).toBe(`/OC BMC  EMC ${image} (x) Tj`);
    // a declared length is trusted over a search for EI
    const sized = 'BI /W 4 /H 1 /BPC 8 /CS /G /L 4 ID EI E EI';
    expect(baked(`/OC /Off BDC ${sized} EMC (y) Tj`)).toBe('/OC BMC  EMC (y) Tj');
  });

  it('never moves back for a negative /L: it ignores it and ends', () => {
    const content = 'BI /W 1 /H 1 /BPC 8 /CS /G ID x EI BI /W 1 /H 1 /BPC 8 /CS /G /L -40 ID y EI (z) Tj';
    expect(baked(content)).toBe(content);
    expect(baked(`/OC /Off BDC ${content} EMC (shown) Tj`)).toBe(`/OC BMC   ${invisible('(z) Tj')} EMC (shown) Tj`);
  });

  it('takes an unfiltered inline image\'s length from its size, so pixels that read " EI " stay data', () => {
    const image = 'BI /W 4 /H 1 /BPC 8 /CS /G ID \u0020EI\u0020 EI';
    expect(baked(`/OC /Off BDC ${image} EMC (shown) Tj`)).toBe('/OC BMC  EMC (shown) Tj');
    const indexed = 'BI /W 4 /H 1 /BPC 8 /CS [/I /RGB 1 <000000FFFFFF>] ID \u0020EI\u0020 EI';
    expect(baked(`/OC /Off BDC ${indexed} EMC (shown) Tj`)).toBe('/OC BMC  EMC (shown) Tj');
    const mask = 'BI /W 32 /H 1 /IM true ID \u0020EI\u0020 EI';
    expect(baked(`/OC /Off BDC ${mask} EMC (shown) Tj`)).toBe('/OC BMC  EMC (shown) Tj');
  });

  it('drops the draw of an XObject whose own /OC is hidden, wherever it is', () => {
    expect(baked('q /Fm0 Do Q q /Fm1 Do Q', new Set(['Fm0']))).toBe('q  Q q /Fm1 Do Q');
  });

  it('keeps bytes it does not change, binary ones included', () => {
    const content = '% \u00e9\u0080\u009f\n(\u00ff\u0000) Tj';
    expect(baked(content)).toBe(content);
    expect(baked(`/OC /Off BDC (\u00ff\u0080) Tj EMC`)).toBe(`/OC BMC ${invisible('(\u00ff\u0080) Tj')} EMC`);
  });
});

describe('baking a document', () => {
  it.each(['Fm 0', 'Fm#0'])('draws each per-mode copy of a form named %j under its encoded name, one copy per mode', async (formName) => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const page = doc.addPage([400, 300]);
    const draft = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Draft'), Usage: { Print: { PrintState: 'OFF' } } }));
    doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [draft], D: { AS: [{ Event: 'Print', Category: ['Print'], OCGs: [draft] }] } }));
    const font = ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' });
    // the form's hidden text depends on the rendering mode of where it is drawn
    const form = ctx.register(ctx.stream('BT /F1 10 Tf /OC /Draft BDC (HIDDEN) Tj EMC ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 400, 300], Resources: { Font: { F1: font }, Properties: { Draft: draft } } }));
    const key = PDFName.of(formName);
    page.node.setXObject(key, form);
    const drawn = key.asString();
    page.node.addContentStream(ctx.register(ctx.stream(`q ${drawn} Do Q q 1 Tr ${drawn} Do Q q 1 Tr ${drawn} Do Q`)));
    bakeOptionalContent(doc, printVisibility(doc));
    const contents = ctx.lookup(page.node.Contents());
    if (!(contents instanceof PDFRawStream)) throw new Error('the page holds no baked content stream');
    const baked = text(decodePDFRawStream(contents).decode());
    const copies = page.node.Resources()!.lookup(PDFName.of('XObject'), PDFDict).keys().filter((name) => name !== key);
    expect(copies).toHaveLength(1);
    const copy = copies[0]!.asString();
    expect(baked).toBe(`q ${drawn} Do Q q 1 Tr ${copy} Do Q q 1 Tr ${copy} Do Q\n`);
  });
});

describe('what prints, per ISO 32000-1 8.11.4.4', () => {
  async function groups() {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const group = (name: string, print?: 'ON' | 'OFF'): PDFRef => ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of(name), ...(print ? { Usage: { Print: { PrintState: print } } } : {}) }));
    // printOnly: off in /D, on for the Print event; screenOnly: on in /D, off for it; stamp and sticky: a PrintState no event lists
    const printOnly = group('PrintOnly', 'ON');
    const screenOnly = group('ScreenOnly', 'OFF');
    const stamp = group('Stamp', 'ON');
    const sticky = group('Sticky', 'OFF');
    const viewEvent = group('ViewEvent', 'OFF');
    const otherCategory = group('OtherCategory', 'OFF');
    doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({
      OCGs: [printOnly, screenOnly, stamp, sticky, viewEvent, otherCategory],
      D: {
        BaseState: 'ON', OFF: [printOnly, stamp],
        AS: [
          { Event: 'Print', Category: ['Print'], OCGs: [printOnly, screenOnly] },
          { Event: 'View', Category: ['Print'], OCGs: [viewEvent] },
          { Event: 'Print', Category: ['Zoom'], OCGs: [otherCategory] },
        ],
      },
    }));
    const membership = (entries: Record<string, unknown>): PDFRef => ctx.register(ctx.obj({ Type: 'OCMD', ...entries } as never));
    const ve = (...items: unknown[]): PDFArray => {
      const array = ctx.obj([]);
      for (const item of items) array.push(item as PDFArray);
      return array;
    };
    return { doc, ctx, printOnly, screenOnly, stamp, sticky, viewEvent, otherCategory, membership, ve, undeclared: group('Undeclared', 'OFF') };
  }

  it('starts from /D and applies the Print event\'s PrintState to the groups it lists, in the Print category only', async () => {
    const { doc, printOnly, screenOnly, stamp, sticky, viewEvent, otherCategory, undeclared } = await groups();
    const prints = printVisibility(doc);
    expect([printOnly, screenOnly, stamp, sticky, viewEvent, otherCategory, undeclared].map(prints)).toEqual([true, false, false, true, true, true, true]);
    expect([prints(undefined), prints(PDFName.of('Draft'))]).toEqual([true, true]);
  });

  it('evaluates memberships over those states: each /P policy, one group or many, and an empty one', async () => {
    const { doc, printOnly, screenOnly, membership } = await groups();
    const prints = printVisibility(doc);
    const both = [printOnly, screenOnly];
    expect(['AllOn', 'AnyOn', 'AnyOff', 'AllOff'].map((policy) => prints(membership({ OCGs: both, P: policy })))).toEqual([false, true, true, false]);
    expect([prints(membership({ OCGs: both })), prints(membership({ OCGs: screenOnly })), prints(membership({ OCGs: [] }))]).toEqual([true, false, true]);
  });

  it('evaluates /VE over those states, before /OCGs and /P', async () => {
    const { doc, ctx, printOnly, screenOnly, stamp, membership, ve } = await groups();
    const prints = printVisibility(doc);
    const and = ve(PDFName.of('And'), printOnly, ve(PDFName.of('Not'), screenOnly));
    expect(prints(membership({ VE: and, OCGs: [screenOnly], P: 'AllOn' }))).toBe(true);
    expect(prints(membership({ VE: ve(PDFName.of('Or'), screenOnly, stamp) }))).toBe(false);
    expect(prints(membership({ VE: ve(PDFName.of('Not'), printOnly) }))).toBe(false);
    expect(prints(membership({ VE: ctx.register(and) }))).toBe(true);
  });
});
