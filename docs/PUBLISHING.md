# Publishing checklist (0.2.0)

Fill in every placeholder below before the repository is made public. Do not commit the real owner
name before the release commit itself; the rehearsal below runs with the placeholders in place.

## OWNER placeholders
| File:line | Placeholder | Replace with |
| --- | --- | --- |
| README.md:3 | `github.com/OWNER/zentra-inventory` (CI badge image and link, two matches) | GitHub owner of the public repository |
| SECURITY.md:8 | `https://github.com/OWNER/zentra-inventory/security` | Same owner |
| SECURITY.md:9 | `security contact OWNER` | Security contact (GitHub private advisory or a project address) |
| package.json | `repository` (not set yet) | `git+https://github.com/<owner>/zentra-inventory.git` |

Other `OWNER` matches in the tree are code identifiers (`*_OWNER_CHANGED`, `RUNTIME_OWNER*`,
`databaseOwnerProfileFile`) and must stay. List the placeholders only:

~~~bash
git grep -nw "OWNER" -- README.md SECURITY.md package.json
~~~

### Replacement steps (release commit only)
~~~bash
GITHUB_OWNER=<owner>                      # the account or organisation that hosts the repository
sed -i "s#github.com/OWNER/zentra-inventory#github.com/$GITHUB_OWNER/zentra-inventory#g" README.md SECURITY.md
sed -i "s#security contact OWNER#security contact (GitHub private vulnerability reporting)#" SECURITY.md
npm pkg set repository.type=git repository.url="git+https://github.com/$GITHUB_OWNER/zentra-inventory.git"
npm install --package-lock-only --ignore-scripts
git grep -nw "OWNER" -- README.md SECURITY.md package.json   # must print nothing
~~~

### Privacy and trace exception for the repository URL
The owner handle may contain a word that the maintainers' personal-trace scan rejects. The exception
is deliberately narrow: only the exact repository URL is exempt, and only in the files above.
- `npm run privacy` (the same command CI runs, no environment variable): the scan checks legacy trace terms, which
  include words that can appear in an owner handle, so GitHub URLs are covered. It skips the project's own public
  repository reference for any owner: `github.com/<owner>/zentra-inventory`, with or without `.git` and sub paths,
  and `<owner>@users.noreply.github.com`. Any other occurrence of the handle is still reported
  (see scripts/privacy-scan.test.mjs). No allowlist entry is needed.
- Trace scan: filter the exact URL before counting, never the whole word:

~~~bash
git grep -niIE "<trace pattern>" -- . ':!node_modules' | grep -v "github.com/$GITHUB_OWNER/zentra-inventory" | wc -l   # 0
~~~

## Release rehearsal (orphan single commit, no push)
~~~bash
rm -rf /tmp/zentra-inventory-publish && mkdir /tmp/zentra-inventory-publish
git archive HEAD | tar -x -C /tmp/zentra-inventory-publish
cd /tmp/zentra-inventory-publish && git init -q -b main && git add -A
git -c user.name="Zentra" -c user.email="release`example.invalid" commit -q -m "Zentra Inventory 0.2.0"
npm run privacy && npm ci && npm run typecheck && npm test
git count-objects -vH; git ls-files | wc -l
~~~
The rehearsal repository has no remote. Delete it afterwards; the real release repeats the same
steps after the OWNER replacement and then adds the remote.

### Not needed in the public tree (decide before publishing)
- scripts/legacy/ (unmaintained historical scripts) was removed in 0.2.0; it was not used by tests or CI.
- `scripts/local/` and the root `*.ps1` launchers: optional Windows desktop tooling, still covered by unit tests; keep.
- `docs/history/`: short provenance note only; keep.

## Before tagging
- [ ] `npm ci && npm run typecheck && npm test`
- [ ] `npm run test:integration` (PostgreSQL server binaries installed)
- [ ] `npm run privacy` reports 0 findings; review `scripts/privacy-allowlist.json`
- [ ] `docker compose up --build` starts postgres/api/console; health checks pass
- [ ] `docker build -f Dockerfile.production --target api .` and `--target console` succeed
- [ ] Cross-project interop test passes with a Zentra Finance checkout (`ZENTRA_FINANCE_DIR`)
- [ ] Version in `package.json`, `apps/*/package.json`, README badge and CHANGELOG agree
- [ ] CHANGELOG `[Unreleased]` moved under the release heading with the date
- [ ] Trendyol write/ingest flags are `false` in `.env.example` and `docker-compose.yml`
- [ ] No `.env`, dumps, backups or `evidence/` files tracked (`git ls-files`)
- [ ] GitHub: enable private vulnerability reporting, branch protection, required CI checks

For every new tag and public release, use the [release acceptance checklist](RELEASE-CHECKLIST.md).
