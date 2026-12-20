# pdf.js strings

`en-US/viewer.ftl` and `el/viewer.ftl` are pdf.js's own Fluent strings (MPL-2.0, see each file's header), from
https://github.com/mozilla/pdf.js at tag `v6.5.438`, the version `pdfjs-dist` is pinned to in package.json. pdfjs-dist ships
none. `locale.json` maps the page's language to them, as pdf.js's `GenericL10n` reads it. The viewer build copies all three to
`dist/desktop-viewer/pdfjs/locale/` (`src/desktop/main/file-viewer/pdfjs-files.ts`); this folder itself is not packed.

When pdfjs-dist moves to another version, replace both files from that version's tag:

```sh
curl -fL -o en-US/viewer.ftl https://raw.githubusercontent.com/mozilla/pdf.js/v<version>/l10n/en-US/viewer.ftl
curl -fL -o el/viewer.ftl https://raw.githubusercontent.com/mozilla/pdf.js/v<version>/l10n/el/viewer.ftl
```

At v6.5.438 their SHA-256 are `c879621d8f2606bfad8f3cbfdaaafac8a38e0508cb261e2f1e5644d6e8bfde57` (en-US) and
`823417c5adf7688e5f5070b91b220517aabc864914cbaf65150b35894596678d` (el).
