# pi-prose-watch

This [pi](https://pi.dev) extension gives the agent a second opinion on the prose it changed in a writing round.
It stays quiet while the agent writes.
At the end of the round, the agent gets at most one tone warning and decides whether to revise.

```bash
pi install npm:pi-prose-watch
```

Set `TYPESAFE_API_KEY` in pi’s environment before enabling the check.
Without the key, `prose_watch` refuses to arm any files.
The extension requests `jev-1.16.0` even if `TYPESAFE_DEFAULT_MODEL` names another model.
It accepts a score only if the response identifies that exact version.

## A writing round

Before writing, the agent calls `prose_watch` with `action: "on"` and the paths of the prose files.
The extension resolves `@`, `~`, relative paths and symlinks, so arming `./post.md` again does not restart the round for `post.md`.
Direct `write` and `edit` calls make no requests to Jev and receive no feedback from the extension.

After the last edit and before the final reply, the agent calls `prose_watch` with `action: "off"`.
With `paths`, this closes just those files; without `paths`, it closes all armed files.
The files are disarmed before the check starts, so an optional revision needs no second check.
Calling `off` again does not repeat the review.

## Which text goes to Jev?

The extension takes local snapshots and checks that each successful direct write or edit produced the expected file contents.
At `off` it compares the surviving changes with the starting draft.
For example, if a replacement repeats an opening sentence, revises the next one twice and leaves the ending intact, only the changes in the final version of the second sentence qualify.
The same rule applies to whole-file rewrites.
The extension excludes deletions, reversions, nested calls and changes made by other tools.
It uses surrounding text locally to recognise front matter, triple-backtick code blocks, HTML comments and tags.
These filters are not a secret scanner; do not arm files containing secrets.

An ordinary request sends one changed passage as `state.text`.
If a rewritten sentence retains a few words, `state.text` can instead be a list of the exact changed fragments in order.
In that case Jev sees the sentence as written in a separate `state.context` field, with instructions to judge only `state.text`.
The extension supplies context only if one successful direct write or replacement supplied that entire sentence and it survived intact.
Otherwise, the fragments qualify separately.
Neither form sends the path, the old version or surrounding paragraphs.
The default endpoint is `https://api.typesafe.ai/v1/systemone`.
Set `TYPESAFE_BASE_URL` only for a trusted service, using a base ending in `/v1`.
That service receives both the text and the API key.

The extension saves only the armed paths in pi’s session, never draft snapshots or excerpts.
Reloading, resuming, forking or navigating the session tree restores the paths from the active branch and starts tracking from the current files.
The next `off` reports the gap rather than submitting earlier drafts.
A new session starts with no files armed.

## Reading the result

A score of 0.70 or higher contributes to one `WARN` across all selected files.
The warning gives up to three locations and patterns, such as `post.md:8 (staging, 0.81)` for a possible invented reader reaction on line 8.
It cannot establish who wrote the passage.
Lower scores produce no suggestion to rewrite.

Blank lines separate paragraphs.
Only changed text counts toward the minimum of 12 Unicode code points.
The extension splits long passages at 6,000 UTF-16 units without breaking surrogate pairs.
Identical requests, including any context, run only once per `off`.
All selected files share a budget of 24 requests and 24,000 UTF-16 units including context, with four requests at a time and a ten-second deadline.
The result counts skipped and omitted passages and reports gaps such as timeouts, unverified responses or changes the extension could not match to a local tool call.
Snapshots are limited to regular UTF-8 files of at most 512 KiB, and large comparisons that exceed the local work limit are left unscored.

## License

MIT
