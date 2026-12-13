# Measure an upstream merge offline

Use a trusted, prepared Peach checkout (with the scripts package’s Effect dependencies already installed), the repository's Node version and a local Git object store containing both histories. Run from the workspace root on macOS or Linux. Only the host needs dependencies. Both measured trees stay dependency-free. Nothing is fetched, installed, claimed, committed or published. **Only pass reviewed Peach commits to `--trust` and `--trust-after`**: these select executable preparation code, not data. Use full commit IDs (peel tags first). The built-in module list covers the standalone `prepareMerge` versions below; a new import needs review and inclusion before use.

```sh
objects="$(jj git root)/objects" # plain Git: git rev-parse --git-path objects
before=22b2abaf6ce64b690980373c766e56c71a31e1d5
incoming=96c6ba208955336e6b230b75474db45d8db8ac05
replay() { node scripts/fork-replay.ts --objects "$objects" "$@"; }
baseline() { replay --fork "$before" --upstream "$incoming" --trust "$before" "$@"; }
baseline
```

For nightly 6158, expect base `ec48caeb715617e5f79e158d4563c27921c6e798`. Repeat the command to check determinism. To compare a structural change, set `after` to the full **pre-merge** rebuild commit, review its tooling, then run:

```sh
baseline --after "$after" --trust-after "$after"
```

This uses each fork's own preparation. The incoming commit is fixed; the common ancestor must be unique and unchanged. Already integrated or fast-forward pairs are not comparable. To isolate **automation only**, omit `--after` and supply both trusted tools. For example, replay the actual parents of two prior updates with the first standalone preparation and the baseline preparation (not the tools installed at the time):

```sh
older=ef78a471ad4d267b21228cf8cc6c557d71a40b86
for merge in 821ea2bb1314281c2f0cba73d9ddaac43d25f6ce f84b6b3bc335285a77a874c24a0651b93c45fa69; do
  set -- $(GIT_NO_LAZY_FETCH=1 git --git-dir="$(jj git root)" rev-list --parents -1 "$merge")
  test "$#" = 3 || exit 1
  replay --fork "$2" --upstream "$3" --trust "$older" --trust-after "$before" || exit 1
done
```

Read `before` and (when requested) `candidate` in the JSON. `raw` and `remaining` come from distinct unmerged index paths (`ls-files -u`, cross-checked with `diff --diff-filter=U` at each step). `settled` is the set difference, **not** the number of actions printed by preparation. `prepared` retains its full return value, including migration warnings and cutoff skips, lockfile downgrades, mobile themes to regenerate, shims and skipped catalogs. These require review even when a path is settled. No migrations, builds or follow-on checks run.

`totals.hunks` counts complete seven-character Git merge marker triples (`<<<<<<<`, `=======`, `>>>>>>>` at column one, optional space and label) in regular UTF-8 worktree files. Ambiguous markers, markerless conflicts such as modify/delete, NUL-containing binaries, invalid UTF-8 and non-regular files count as files but not hunks; see each `reason`. Keep Git and Node versions fixed. Each run borrows objects via an alternate in a fresh repository, uses an empty Git environment with hooks and rerere disabled, and materializes symlinks as inert text, not live links. Don't use this to assess symlink-dependent preparation. A nonzero exit means there is no comparison.
