# Contributing to Vizo

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Before you start

- For anything bigger than a small fix, open an issue first so we can agree on the approach.
- Setup, local development and tests are in the [README](README.md#local-development). Run `pnpm test` and `pnpm typecheck` before you open a pull request.
- Keep one logical change per pull request.
- Keep work off the Worker where you can: the hosted Vizo runs on a small CPU budget per request, so layout, image processing and exports happen in the browser or in `vizo-mcp` (see the README's design notes).

## Contributor License Agreement

Before we can merge your first pull request, you need to accept the [Vizo Contributor License Agreement](CLA.md). You keep the copyright in your work; the agreement lets the project license Vizo in more than one way, and promises that your contribution will always stay available under an open-source licence too.

To accept it, comment on your pull request with exactly:

> I have read the Vizo CLA and I agree to it.

You only need to do this once: a check on every pull request looks for that comment from each person who authored its commits. If you contribute on behalf of your employer, make sure you are allowed to (section 5 of the CLA).
