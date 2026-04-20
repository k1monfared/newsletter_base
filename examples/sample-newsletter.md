# Your first newsletter

Hi everyone,

This is a sample newsletter written in Markdown. Headings, **bold**, *italics*, [links](https://example.com), lists, and images all work.

## What to try

- Render it to HTML locally with `./scripts/preview.sh examples/sample-newsletter.md` and open the output in a browser.
- Send it to yourself with `./scripts/newsletter send examples/sample-newsletter.md --to main --dry-run`.
- When you're ready: drop the `--dry-run` to actually send.

## Things to know

The subject line is auto-detected from the first `#` heading, so rename the top heading to whatever you want as the subject. You can override it with `--subject "Custom subject"`.

The "Unsubscribe" link in the footer is injected by Resend per-recipient, so it works even though you don't see an individual email address in the template.

Thanks for reading,
— The Admin
