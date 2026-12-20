# PDF fixtures

`e2e/desktop/pdf-viewer.spec.ts` opens `protected.pdf`, a one-page PDF encrypted with AES-256 (R6). Its user password is
`Damocles-PW-Right-5c1e` and its owner password `Damocles-PW-Owner-2a4f`; the spec searches logs and stored files for the
user password, so it appears in no other fixture. The specs generate every other PDF they open with
`e2e/desktop/support/pdf-fixtures.ts`.

The source page was written with `@cantoo/pdf-lib`, then encrypted with qpdf 12.4.3:

```js
// node --input-type=module
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { writeFileSync } from 'node:fs';
const doc = await PDFDocument.create({ updateMetadata: false });
const font = await doc.embedFont(StandardFonts.Helvetica);
doc.addPage([612, 792]).drawText('Protected lease, page 1', { x: 72, y: 700, size: 24, font });
writeFileSync('protected-source.pdf', await doc.save({ useObjectStreams: false }));
```

```sh
qpdf --encrypt --user-password=Damocles-PW-Right-5c1e --owner-password=Damocles-PW-Owner-2a4f --bits=256 -- \
  protected-source.pdf protected.pdf
```
