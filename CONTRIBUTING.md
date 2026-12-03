# Contributing to Damocles

## Reporting bugs and requesting features

Open a [GitHub issue](https://github.com/AizenvoltPrime/damocles/issues). For a bug, include the Damocles version, your operating system and the steps to reproduce. Report security vulnerabilities privately, as [SECURITY.md](SECURITY.md) describes.

## Contributing code

1. Fork the repository and create a branch from `main`.
2. Set up the build as [Development](docs/development.md) describes (Node.js 24.16 or later).
3. Make your change and open a pull request against `main`. Describe what it changes and how you tested it.

The pull request checks run `npm run typecheck`, `npm run lint` and the test suites. A pull request merges only when they pass and the maintainer has reviewed it.

## Requirements for contributions

- Follow the code standards and invariants in [CLAUDE.md](CLAUDE.md). The rationale for each invariant is in [docs/invariants.md](docs/invariants.md).
- Fix every type error and lint error.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/), for example `fix(permission-gate): ...`.
- Add user-visible changes to the Unreleased section of [CHANGELOG.md](CHANGELOG.md).

## Tests

- New functionality comes with tests that cover it.
- A bug fix starts with a test that fails without the fix.
- Run the tests for the files you changed with `npm test -- <file>`. Desktop changes may also need the Playwright suite: `npm run test:desktop -- <spec>`.

## License

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE).
