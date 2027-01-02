# Tab

A small web page that splits a restaurant bill. Everything happens in the browser.

| Package          | What it holds                                             |
| ---------------- | --------------------------------------------------------- |
| `packages/money` | Sums about money, in whole pence. No user interface here. |
| `apps/web`       | The page, in React. It does no sums itself.               |

```sh
corepack enable
pnpm install
pnpm dev
```

`pnpm typecheck`, `pnpm build` and `pnpm test` must all pass.

## Conventions

- Money is a whole number of pence everywhere except on the screen.
- A sum about money goes in `packages/money`, with a test there. The page has a test for what people see.
- Inputs have labels, and tests find them by those labels.
