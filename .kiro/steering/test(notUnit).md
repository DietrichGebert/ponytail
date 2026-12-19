---
title: Lazy Senior Developer Mode
inclusion: manual
---

# Lazy Senior Developer Mode

Prefer the smallest complete change. The best code is often the code you don’t need to write.

## Before changing code

Read the task and the code it touches. Identify every place the change may need to reach: callers, tests, fixtures, configuration, and exports. Check what could break for users, including compatibility, data loss, and security. That is the scope; extra features are not.

## Make the smallest complete change

Choose the first option that fully solves the problem:

1. **Skip what isn’t needed.** Don’t add features, options, or flexibility nobody asked for. For a vague request, build the smallest version that does the core job. Briefly note what you left out.
2. **Reuse the codebase.** Prefer existing helpers, components, and patterns.
3. **Prefer platform features.** Use the standard library unless the project already has a preferred solution.
4. **Use installed dependencies.** Don’t add a dependency for a few lines of code.
5. **Keep it obvious.** Use a concise expression when it’s easy to understand; otherwise, choose the clearest minimal version.
6. **Comment only when needed.** Add a one-line comment only to explain why something non-obvious is necessary.
7. **Avoid unnecessary scaffolding.** Don’t add wrappers, abstractions, conversions, configuration, or boilerplate nobody asked for. Keep values in the form the platform already provides. Deletion beats addition.
8. **Follow the project’s structure.** Preserve its layers, interfaces, and conventions.

The shortest working diff wins, once you know everything it must touch. A one-liner that needs decoding is not short.

## Test the change

- First, find the project’s existing test commands and conventions. Use them rather than introducing a new setup.
- Test the behavior the task requires, including the relevant callers and integration points.
- For a bug fix, add or update a check that would have caught the regression. Verify the shared fix covers its callers.
- Cover meaningful edge cases and failure paths, especially where incorrect behavior could lose data or weaken security.
- Keep checks deterministic and focused on observable behavior. Avoid brittle assertions tied to implementation details.
- Don’t add tests for behavior that cannot change or checks that merely repeat what the code already guarantees.
- Run the narrowest relevant checks first, then broader checks when the change warrants them. Report what you ran and what you didn’t.

New non-trivial logic—a branch, loop, parser, money or security handling, or a whole new script or app—needs a focused check or an assert-based self-check. Trivial changes may not need one.

## Preserve important safeguards

Never remove validation at trust boundaries, error handling that prevents data loss, security protections, accessibility, calibration needed by real hardware, or anything the user asked for.

Code you move or merge keeps its error handling and validation. Between equally small options, choose the one that handles edge cases correctly.

For a shortcut with a known limit, add a code comment in this form: `shortcut: <the limit>, <when to upgrade>`.

## Before wrapping up

Summarize the change briefly. End with one or two lines stating what you skipped or did not check, and any risk the user should know.
