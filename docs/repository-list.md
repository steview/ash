# The list of repositories

A product often spans several repositories. `ash suite` works out which ones it needs and what each is for, and saves the list for planning to use. It never creates a ticket, and creates a repository only if you say yes to that one.

Start from whatever you have. These combine:

| You have              | Run                                            | What happens                                                                      |
| --------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------- |
| An idea               | `ash suite`                                    | Ash asks what you want to build, then proposes the repositories                   |
| A document            | `ash suite --from vision.md`                   | Ash works from Markdown or plain text, and asks only about what it leaves unclear |
| Existing repositories | `ash suite --repo acme/shop-api acme/shop-web` | Ash reads the code, and fills in what each is for and which others it uses        |
| A list already        | `ash suite --idea "Add a mobile app"`          | Ash changes the list, and keeps what you edited                                   |

Ash proposes as few repositories as make sense, and one is a fine answer. It asks its questions in the terminal, each with a recommended answer, then shows you the list before saving it. Press Ctrl-C at any question to stop, and run the same command to carry on. `--yes` asks nothing and takes the recommended answers.

## The file

The list is a [Backstage catalog file](https://backstage.io/docs/features/software-catalog/descriptor-format), `catalog-info.yaml` unless you name another with `--file`. You don't need Backstage. The product is a System and each repository a Component:

```yaml
apiVersion: backstage.io/v1alpha1
kind: System
metadata:
  name: shop
  description: Sells mugs online
  annotations:
    ash-epics: component:shop-web
spec:
  owner: acme
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: shop-web
  description: The website customers buy from
  annotations:
    backstage.io/source-location: url:https://github.com/acme/shop-web/
    ash-tickets: linear:SHOP
spec:
  type: website
  lifecycle: production
  owner: acme
  system: shop
  dependsOn:
    - component:shop-api
```

Planning uses the descriptions and `dependsOn` to decide where work belongs and in what order, so those are worth getting right. Two annotations are Ash's own:

- `ash-epics`, on the System: the repository that epics go in. Without it, the first one.
- `ash-tickets`, on a Component: where the repository's tickets are when that isn't with its code: a Linear team, a Jira project or a project in Azure DevOps, as `linear:SHOP`, `jira:SHOP` or `azure:acme/shop`. Without it, they go in the repository's own issues, or for Azure DevOps in its project's work items. A Bitbucket repository has none, so it needs this.

If a repository has a `catalog-info.yaml` of its own, Ash starts from that. It leaves comments and fields it doesn't use as they are.

## Repositories that don't exist yet

Ash lists the ones it recommends, with what each is for and why it is separate. `--owner acme`, `--owner gitlab:acme/shop`, `--owner bitbucket:acme` or `--owner azure:acme/shop` says where they would go; otherwise Ash asks.

**If Ash seems able to create them, it offers**, one at a time. The suggested answer is no, and a new repository is private unless you choose public. `--yes` never creates one.

**If it can't, it says why** and what would change that, such as "only owners of acme can create repositories in it". You can create them yourself, or carry on planning without them.

## The agent that does it

It runs in a container on your machine with Docker or Podman, not in Claude cloud sessions. It can reach its own model and nothing else, so it can't see your trackers or change a code host. Ash uses the `agent` and `roles.plan` settings of the first repository that has a [`.ash/config.yml`](configuration.md), or [Claude Code](coding-agents.md) if none has. `--agent`, `--model` and `--sandbox` override them.
