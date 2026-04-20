---
layout: default
title: Subscribe
permalink: /subscribe/
---

<div class="page-content" markdown="1">

# Subscribe

Get the newsletter delivered to your inbox. No tracking. Unsubscribe with a single click at the bottom of any email.

{% if site.subscribe_proxy_url and site.subscribe_proxy_url != "" %}
<form action="{{ site.subscribe_proxy_url }}" method="POST" class="subscribe-form">
  <input type="hidden" name="list" value="en">
  <label for="subscribe-email">Email address</label>
  <input id="subscribe-email" type="email" name="email" required
         autocomplete="email" placeholder="you@example.com">
  <button type="submit">Subscribe</button>
</form>

{% if page.url contains "err=1" %}
<p class="subscribe-error">Something went wrong. Try again.</p>
{% endif %}

**What happens when you subscribe:**
- You get a one-time confirmation email. Click the link inside to finish.
- If you didn't click the subscribe button yourself, click the "never email me again" link in that confirmation email. We will permanently block your address.
- After confirmation, you'll get the newsletter as scheduled.
- Every newsletter has an "Unsubscribe" link. Click it to land on a simple page with one "Unsubscribe" button. One more click on that button and you're removed. No forms, no accounts, no extra information.

{% else %}
The subscribe form is not configured yet. Set `subscribe_proxy_url` in `_config.yml`.
{% endif %}

</div>
