# pi-prose-watch

This [pi](https://pi.dev) extension checks the tone of a draft one paragraph at a time.
It appends scores to the agent’s `write` and `edit` results and flags passages for review.

```bash
pi install npm:pi-prose-watch
```

Set `TYPESAFE_API_KEY` in pi’s environment before enabling the check.
Without the key, `prose_watch` refuses to arm any files.
The extension requests `jev-1.16.0` even if `TYPESAFE_DEFAULT_MODEL` names another model.
It accepts a score only if the response identifies that exact version.

## Which text goes to Jev?

Before drafting, the agent calls `prose_watch` with `action: "on"` and the paths of the prose files.
The extension resolves `@`, `~`, relative paths and symlinks, so `post.md` and `./post.md` refer to the same file.
Only successful, direct `write` and `edit` calls on those files trigger a check.

For a `write`, the input can be the entire draft.
For an `edit`, the extension takes each replacement’s `newText` separately, including any context repeated there.
It never reads the surrounding file or sends `oldText` or the file path to [Jev](https://typesafe.ai).
It filters out leading front matter, triple-backtick code blocks and HTML tags where it recognises them.
An isolated edit inside a code block may lack the fences, so do not arm files containing secrets.

The default endpoint is `https://api.typesafe.ai/v1/systemone`.
Set `TYPESAFE_BASE_URL` only for a trusted service, using a base ending in `/v1`.
That service receives both the text and the API key.
Pi saves watched paths in the session and includes short excerpts in tool results.

When drafting ends, `action: "off"` disarms the listed paths or, without paths, all files.
Reloading, resuming or forking restores the saved list.
A new session starts with no files armed.

## Reading the report

`edit 2 p1` means the first paragraph of the second replacement in this call.
Blank lines separate paragraphs.
Each score comes with the start of the passage, even below the threshold of 0.70.
Below the threshold, a pattern such as `figurative` prompts a brief `reread` suggestion without a flag.
At or above that threshold, `FLAG` names the pattern Jev picked, if any.
For example, `staging` can mean inventing a reader’s reaction, and `leap` means substituting a premise in an argument.
A flag asks the agent to reread the passage; it cannot establish who wrote it.

The report counts additions with no prose and paragraphs shorter than 12 Unicode code points as skips and lists the first four.
Paragraphs longer than 6,000 UTF-16 units get numbered parts with separate scores.
Each tool call allows up to 24 requests and 24,000 UTF-16 units of prose, with four requests at a time and a shared ten-second deadline.
If the next passage exceeds either limit, the report names the first omitted passage and counts the rest.
A timeout, missing or different model version, or failed request leaves that passage marked `not judged` alongside any scores that did come back.

## License

MIT
