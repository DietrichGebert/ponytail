---
name: ponytail-task-to-pr
description: >
  Turns a task into a GitHub PR, then reviews and fixes it until nothing is
  left: worktree, branch, code, tests, PR, and up to 10 review rounds, each
  with a fresh ponytail-review agent that posts inline comments, which get
  fixed, answered and resolved. Pushes and posts on GitHub, so run it only
  when the user calls /ponytail-task-to-pr by name, never on your own.
  Accepts a ticket URL or ID, plain text, or the task discussed in the chat,
  or a PR link to continue an open PR.
disable-model-invocation: true
---

# Task to PR

Take one task from request to a clean, reviewed PR. Leave the PR open for
the user to merge.

Needs git, a GitHub repo, the `gh` CLI signed in, and the `ponytail-review`
skill, which ships with ponytail.

## 1. Get the task

- Argument is a link to an open PR: continue that PR, open no new one. The
  task is what is still open on it. Read it with the full link,
  `gh pr view <url> --comments`, never the bare number: a number alone
  resolves in the checkout's repository, which may hold a different PR with
  the same number. Compare the link's `<owner>/<repo>` with
  `gh repo view --json nameWithOwner`; if they differ, stop and tell the
  user, since every later step pushes and posts in the checkout's
  repository.
  Step 2: work on the PR's branch, in the worktree that already has it
  (`git worktree list`), else in a new worktree; create no branch. Skip
  step 3. Step 4: fill the decisions list from findings already rejected on
  the PR, start the round counter one past the highest
  `ponytail-review (round N)` there, do 4b and 4c first, then go on with 4a.
- Argument is a URL or ticket ID: read the ticket. GitHub issue:
  `gh issue view <n> --comments`. Any other system (BrainJar, Notion, Linear,
  Jira, ...): use the connector or MCP tool for it. No tool for that system:
  ask the user to paste the ticket text. Never guess ticket content.
- Argument is plain text, or there is no argument: the task is that text plus
  what was discussed in the conversation.
- Restate the task in one or two sentences and give the plan in plain words.
  Say that the plan includes pushing the branch, opening the PR, publishing
  reviews, and replying to and resolving comments on GitHub. Wait for the
  user's go, then carry out the approved workflow. Ask before expanding its
  scope.

## 2. Worktree and branch

- Reuse the current checkout if it is a linked worktree. Compare the absolute
  paths from `git rev-parse --path-format=absolute --git-dir --git-common-dir`.
  Different paths identify a linked worktree.
- Otherwise create a worktree from the up-to-date default branch: with your
  host's worktree tool if it has one, else `git worktree add`. If your host
  can link a worktree or PR to the chat (Codex desktop: `create_attachment`),
  do it.
- Always create a feature branch. Follow the repo's branch naming if it has
  one, else `feat/<ticket-id>-<short-slug>` or `fix/<short-slug>`.

## 3. Implement and open the PR

- Implement the task. Run the tests and linters the repo has. Gate on exit
  code.
- Commit, push, and open the PR with `gh pr create --body-file "<file>"`.
  Follow the repo's PR template. Include what changed, why, how it was tested,
  and a link to the ticket if there is one.

## 4. Review loop

Keep a round counter, starting at 1, and a list of **decisions**: findings
you rejected, each with the reason.

### 4a. Review (fresh agent)

Each round, first read the PR's current head SHA with
`gh pr view <n> --json headRefOid`. That is the commit this round reviews,
even if the head moves while the agent runs. Then start a NEW agent that has
not seen this conversation, so it reviews with fresh eyes, and wait for its
answer:

- Claude Code: the Agent tool, general-purpose, not a fork.
- Codex: `spawn_agent` with `fork_turns="none"`.
- Another host with sub agents: its sub agent tool, without the conversation.
- No sub agents: a new headless run of your agent CLI with the prompt below
  (for example `claude -p` or `codex exec`). If that is not possible either,
  review it yourself from the diff only, and say in the report that the
  review was not independent.

Its prompt:

> Review PR `<url>` at commit `<head SHA>`. The code is checked out at
> `<worktree path>`. This is review round `<N>`. Change no code. The user
> approved posting this review on the PR.
> 1. Apply the `ponytail-review` skill to the PR: load it with your skill
>    tool, or read `<path of ponytail-review/SKILL.md, in the same skills
>    folder as this skill>`.
> 2. These decisions are already made. Do not report them again unless you
>    have a new concrete case: `<decisions list, or "none">`.
> 3. Post all findings as ONE GitHub review with event `COMMENT`: write the
>    JSON `{"commit_id":"<head SHA>","event":"COMMENT","body":"...","comments":[{"path":"...","line":N,"side":"RIGHT","body":"..."}]}`
>    to a temp file and run
>    `gh api repos/{owner}/{repo}/pulls/<n>/reviews --input <file>`. The
>    `commit_id` pins the comments to the reviewed commit, so a head that
>    moved during the review cannot shift them onto wrong lines.
>    One inline comment per finding, on the line it is about in the
>    reviewed commit (`start_line` plus `line` for a range). Every comment
>    body starts with
>    `**ponytail-review (round <N>): <Must fix|Should fix|Nice to have>**`
>    and then has the four parts of the finding.
> 4. GitHub rejects the whole review if one comment sits on a line that is
>    not part of the PR diff. Check each line against the diff at
>    `<head SHA>`, not a later head. A finding outside the diff goes on the nearest changed line it belongs
>    to, or into the review body.
> 5. No findings: post a review with only the body
>    `ponytail-review (round <N>): no findings.`
> 6. Answer with the number of findings per group and the review URL.

### 4b. Collect everything open

Collect review threads, review bodies, and PR comments from all authors, not
only the review agent's.

```bash
gh api graphql -F owner='{owner}' -F repo='{repo}' -F pr=<n> \
  -F threadsAfter=null -F reviewsAfter=null -F commentsAfter=null -f query='
query($owner:String!,$repo:String!,$pr:Int!,$threadsAfter:String,$reviewsAfter:String,$commentsAfter:String){repository(owner:$owner,name:$repo){pullRequest(number:$pr){
  reviewThreads(first:100,after:$threadsAfter){pageInfo{hasNextPage endCursor}
    nodes{id isResolved isOutdated path line
    comments(first:50){pageInfo{hasNextPage endCursor}
      nodes{author{login} body url}}}}
  reviews(first:50,after:$reviewsAfter){pageInfo{hasNextPage endCursor}
    nodes{author{login} body state submittedAt url}}
  comments(first:100,after:$commentsAfter){pageInfo{hasNextPage endCursor}
    nodes{author{login} body createdAt url}}}}}'
```

One call reads one page of each list. While any of the three lists reports
`hasNextPage`, run it again replacing that list's `-F <list>After=null`
with `-f <list>After='<endCursor>'` (an exhausted list keeps its last
cursor and returns an empty page), and merge the pages. A thread whose own `comments` reports `hasNextPage`
needs its remaining comments fetched the same way, per thread:

```bash
gh api graphql -f id='<thread id>' -f after='<endCursor>' -f query='
query($id:ID!,$after:String){node(id:$id){... on PullRequestReviewThread{
  comments(first:50,after:$after){pageInfo{hasNextPage endCursor}
    nodes{author{login} body url}}}}}'
```

Repeat until every `hasNextPage` is false. Only then is the collection
complete; a first page alone can hide open threads past it.

- Unresolved `reviewThreads`: every one needs an answer.
- Review bodies and plain PR comments: every one that asks for something and
  that you have not answered yet.
- A comment is from the review agent only if its body starts with
  `**ponytail-review`. Everything else is from a human or another tool.

### 4c. Judge, fix, answer, resolve

For each open item decide one of:

- **Real issue:** fix it at any review severity: must fix, should fix and
  nice to have all get fixed.
- **False positive:** the reviewer is wrong. Prove it with a concrete case
  from the code.
- **Intended:** a product or design decision the reviewer did not know
  (from the ticket, the conversation, the repo docs, earlier PRs).

Do not accept a finding just because it was written down, and do not reject
one just because it is extra work. Cannot tell if something was intended:
ask the user this one question, keep working on the rest.

Then, in this order:

1. Run tests, commit, push. Normal commits, no force push, so comments stay
   on their lines.
2. Answer EVERY item on GitHub, in plain English:
   - fixed: `Fixed in <short sha>: <what changed>.`
   - false positive or intended: the reason in one or two sentences.

   Thread reply:
   ```bash
   gh api graphql -f id='<thread id>' -F 'body=@<file>' -f query='mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{url}}}'
   ```
   Review body or plain PR comment (cannot be resolved, only answered):
   write the point and the answer to a file and run
   `gh pr comment <n> --body-file "<file>"`.
3. Resolve the thread:
   ```bash
   gh api graphql -f id='<thread id>' -f query='mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}'
   ```
   One exception: a thread from a **human** that you rejected (false
   positive or intended) gets the answer but stays OPEN, so the person can
   answer back. Threads you fixed, and all review agent threads, get
   resolved.
4. Add every rejected finding to the decisions list.

### 4d. Again or done

- Done when the review agent of the last round reported no findings AND the
  only unresolved threads are human threads you answered and left open.
- Otherwise: round counter plus 1, back to 4a.
- After round 10 with something still open: stop. Tell the user what is
  left and ask if you should run more rounds.

## 5. Report

PR link, number of rounds, what was fixed, what was rejected and why,
which human threads are still open and waiting for an answer, and that
the PR is open for the user to merge.
