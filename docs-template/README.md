# Jekyll templates

Drop these into your Jekyll `docs/` directory (or wherever your Pages site lives) to give your subscribers a place to sign up, a thank-you page, a "you're confirmed" page, and a "you've blocked this address" page.

Copy each file over, then run a search-and-replace for the placeholders:

- `{{SITE_NAME}}` → "My Newsletter" (whatever you chose)
- `{{FROM_ADDR_LOCAL}}` → the local part of your from address (e.g. `news@example.com`)

Then in your site's Jekyll `_config.yml` add:

```yaml
subscribe_proxy_url: "https://subscribe-proxy.YOUR-WORKER-SUBDOMAIN.workers.dev"
```

Your subscribe form in `subscribe.md` reads that value, so the form action auto-updates when your Worker URL changes.

If you aren't running a bilingual site, delete the `fa/` subdirectory.
