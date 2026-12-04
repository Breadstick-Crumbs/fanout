# Design: linked repos (checks between repos)

Status: built (links, contracts, notices, claims, the overview, contract checks in `fanout done`), with fake-agent tests in `test/links.test.mjs` and a scripted run on two throwaway repos shaped like the real case (below). The same-work wording across repos is not yet measured with a real model (see "Not done").

## The problem

fanout watches the sessions of one repo. Real work often spans several. In one project, parallel sessions work at once in:

- an extractor repo (`etl`), which writes a payload of field values;
- a tools repo (`tss-mcp`), whose tools accept that payload: allowed fields, types, selection keys;
- a third repo (`boq`) that reads what the tools wrote.

Each session sits in its own worktree. A session in `etl` renames a payload field; a session in `tss-mcp` builds against the old name. Both branches pass their own tests. fanout can't see it: its claims, notices and rehearse only look inside one repo. Two sessions in different repos can also take the same task (one in `etl` "add the endpoint to tss-mcp", one in `tss-mcp` "add the endpoint"), and fanout can't see that either.

## What fanout already has (one repo)

- **State per repo, in git.** Claims are a commit on `refs/fanout/state`. Every worktree of a repo shares its refs, so every local session sees every claim at once. Per-session files (notices state, hook timings) sit in each worktree's git dir.
- **Sessions are found from git, not registered.** A session is a checkout's branch; checkouts come from `git worktree list` and the repo's git dir.
- **Notices** are computed, not sent: the after-each-tool-call hook compares branch tips with what the session was told before, and has a fast path (no branch tip moved: no git call).

So within one repo nothing has to be shared: git already shares it. Between repos the only missing fact is **where the other repos are**. Each repo's state can then be read where it already is.

## Design

### 1. Links and contracts: one small file per user

`~/.fanout/links.json` (`FANOUT_LINKS` points elsewhere). User level, not in a repo: the paths are this machine's (`D:/ETL`), and a repo shouldn't hold another developer's folder names. Written by two commands, or by hand:

```bash
fanout link etl=D:/ETL tss-mcp=D:/tss-mcp boq=D:/boq_generator
fanout contract payload --repo etl --files "etl/payload.py,schemas/techsheet.json" --used-by tss-mcp,boq \
  --check 'python "{tss-mcp}/scripts/check_payload.py" "{etl}/samples/result.json"'
fanout links            # what is linked, and whether each path is there
fanout unlink boq
```

```json
{
  "groups": {
    "etl": {
      "repos": { "etl": "D:/ETL", "tss-mcp": "D:/tss-mcp", "boq": "D:/boq_generator" },
      "contracts": [
        { "name": "payload", "repo": "etl", "files": ["etl/payload.py", "schemas/techsheet.json"],
          "usedBy": ["tss-mcp", "boq"], "check": "python \"{tss-mcp}/scripts/check_payload.py\" \"{etl}/samples/result.json\"" }
      ]
    }
  }
}
```

- A **group** is a set of repos that know about each other. A repo is in at most one group. The path is the repo's main checkout; any worktree of it counts as the same repo (found from git's common dir), so `D:/ETL-techsheet-history` belongs to `etl` with no extra setup.
- A repo's **base** is what its sessions are measured against: origin's default branch, or `main`. When the local branch is only behind `origin/<it>` (seen: local `main` 47 commits behind), `origin/<it>` is used, or every branch would look like it changed the contract. `fanout link ... --base boq=develop` sets it by hand; `fanout links` shows it.
- A **contract** is a set of files (globs) in one repo that other repos depend on: a schema, a field list, a payload builder. `usedBy` lists the repos that depend on it.
- A contract's optional **check** is a shell command that tests both sides together, with `{repo}` replaced by a checkout of that repo. It runs in this session's checkout, in Git's bash on Windows (as the plan's commands do).

### 2. Notices across repos

The after-each-tool-call hook (and `fanout inbox`, `fanout done`, the git hook, for agents without hooks) also looks at the repos this repo uses. A session in `tss-mcp` is told, with the diff, when:

- a branch in `etl` with a commit in the last day changes a contract file `tss-mcp` uses (compared with where that branch split from `etl`'s base), or
- `etl`'s base branch gets new commits that change one (merged work).

Each change is told once per branch tip, like same-repo notices. Every session of a using repo gets it: fanout can't see which code reads the payload, and the contract already says the repo depends on it. The notice says what to do: check your code against the new shape; if it looks wrong, tell the user.

Branches, not only claims: the other repo's sessions may not be claimed (claims switch on with two active checkouts; a repo may have one). A branch whose changes reached the base has nothing left to show, so it drops out by itself.

Cost when nothing changed: one read of `links.json` and a walk of the other repo's ref files' times (the same fast path as today). No git call.

### 3. The same-work check across repos

When a session's task is checked for the same work (claim, first edit, `start`, `done`), the live claims of the linked repos are added to the list, named `<repo>:<name>`, in the same single model call. The prompt says which repository each one is in, and that the two halves of one cross-repo change (one repo produces a field, the other accepts it) are different work: both are needed. The same rules as within a repo apply: the newer claim yields, each pair is judged once. A new session is also told, at start, what the linked repos' sessions are doing.

### 4. Contract checks in `fanout done`

After the branch passes with the other sessions of its own repo, `fanout done` runs each contract check this repo takes part in:

1. This checkout (as it is) with each other repo's base. If it fails, the same check runs with this repo's base too: still failing means the bases already disagree (`base_fails`), else this branch broke the contract (`broke`, exit 1).
2. Then, one at a time, this checkout with each other repo's recent branch that changed the contract files (for the repo that owns the contract) or has commits (for a using repo, at most five). A failure there, with step 1 passing, is that branch's doing (`broke_other`, exit 3): the session on it is told the next time its hook runs (or in its `inbox`/`done`), with the failing output.

The other repo's commits are checked out in a temporary worktree outside both repos (nothing in anyone's diff, removed afterwards; `.worktreeinclude` files are copied in, as for rehearse). Checks that need installed packages should use the repos' own tools in place (`{etl}/.venv/...` won't exist in a fresh worktree; list it in `.worktreeinclude` or call the main checkout's interpreter).

### 5. The overview

`npx fanout` (no command) ends with each linked repo: its checkouts with work, their claims, and every branch that changed a contract another repo uses. `fanout links` shows the setup.

## Choices and why

- **A user-level file, not a server or a shared ref.** Each repo's state stays where it is; only "where is the other repo" is new. A shared ref would have to live in one of the repos, and `git` can't write a ref of repo A from repo B without knowing where A is anyway.
- **Contracts declared, not guessed.** fanout could diff every file of every linked repo, but a session in `tss-mcp` doesn't care about most of `etl`. Declaring the few files that cross the boundary keeps notices rare and readable, as the same-repo design found (notices that fire too often get ignored).
- **Everyone in the using repo is told.** Same-repo notices go only to sessions that read or edited the file. Across repos the session never reads the other repo's payload builder; it reads its own schema. A per-repo `uses` list of local files could narrow it later if notices prove noisy.
- **Checks run against the session's own checkout.** That is where its installed packages are. Uncommitted changes are included; `done` already says only commits are tested within the repo.

## Tried

Two throwaway repos shaped like the real case: `ETL` (`etl/payload.py` and `samples/result.json`, with a worktree on `techsheet-predict`) and `tss-mcp` (`tss_mcp/technical_fields.py`: allowed fields, types, selection keys; `scripts/check_payload.py`; a worktree on `ankit-endpoint`). Linked, with the payload as a contract and the Python check. The ETL session changed `power_source` from `"grid"` to `"mains"` and committed:

- the tss-mcp session's next tool call got the notice with both diffs;
- `fanout` in tss-mcp listed the ETL session, its claim and `CONTRACT techsheet-payload: etl's branch techsheet-predict changes etl/payload.py, samples/result.json`;
- `fanout done` in tss-mcp printed `CONTRACT OK ... with etl's main`, then `CONTRACT BROKE ... with etl's branch techsheet-predict (it passes with etl's main)` and the check's `not ok - power_source='mains' is not a selection key`, exit 1;
- the ETL session's next tool call got that failure.

Hook cost on Windows when nothing changed: 248ms per call with links against 229ms without (Node's start included, 10 calls each): the fast path reads the links file and the other repo's ref times, no git call.

## Not done

- **The cross-repo same-work prompt is not measured.** The same-repo check was validated on 80 labelled pairs before it was relied on. The new wording (halves of one change are different work) needs labelled cross-repo pairs and a run on Sonnet; until then a wrong refusal can be overridden with `--distinct`.
- **Rehearse (`fanout rehearse`/`fanout run`) doesn't run contract checks**, only `fanout done`. `fanout run` plans one repo; a plan that spans repos is a bigger change.
- **Teams.** `links.json` is per machine. Two developers each need their own; pushing `refs/fanout/state` (planned for one repo) would carry claims, not links.
- **Combinations.** A check with three repos varies one repo at a time (the others at their bases), not every combination of branches.
