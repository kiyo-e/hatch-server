# Contributing to hatch-server

Thank you for your interest in contributing to **hatch-server**!

## Development Setup

1. Fork and clone the repository:
   ```bash
   git clone https://github.com/kiyo-e/hatch-server.git
   cd hatch-server
   ```
2. Use the Node.js version specified in `.nvmrc` and install dependencies:
   ```bash
   nvm install && nvm use
   npm ci
   ```
3. Run type checking and tests:
   ```bash
   npm run typecheck
   npm test
   ```
4. To run the server locally (sources run directly on Node.js, there is no build step):
   ```bash
   cp .env.example .env
   npm run dev
   ```

## Pull Request Guidelines

- Keep changes focused and small.
- Add or update tests in `test/` for any behavioral changes.
- Ensure `npm run typecheck` and `npm test` pass before opening a pull request.
- For changes to the AWS client, the MicroVM lifecycle or the proxy, also run the emulator suite (`test/emulator/run-in-docker.sh`).
- Do not commit secrets or `.env` files.

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
