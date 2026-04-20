---
layout: default
lang: fa
title: "اشتراک"
permalink: /fa/subscribe/
---

<div class="page-content" markdown="1">

# اشتراک در خبرنامه

خبرنامه را در ایمیل خود دریافت کنید. بدون ردیابی، با یک کلیک در پایین هر ایمیل می‌توانید لغو اشتراک کنید.

{% if site.subscribe_proxy_url and site.subscribe_proxy_url != "" %}
<form action="{{ site.subscribe_proxy_url }}" method="POST" class="subscribe-form">
  <input type="hidden" name="list" value="fa">
  <label for="subscribe-email">آدرس ایمیل</label>
  <input id="subscribe-email" type="email" name="email" required
         autocomplete="email" placeholder="you@example.com" dir="ltr">
  <button type="submit">اشتراک</button>
</form>

{% if page.url contains "err=1" %}
<p class="subscribe-error">خطایی رخ داد. دوباره تلاش کنید.</p>
{% endif %}

**وقتی فرم را ارسال می‌کنید چه اتفاقی می‌افتد:**
- یک ایمیل تأیید برای شما ارسال می‌شود. روی لینک داخل آن کلیک کنید تا اشتراک کامل شود.
- اگر این درخواست توسط شما نبوده، روی لینک «هرگز ایمیلی نفرستید» داخل همان ایمیل کلیک کنید. آدرس شما برای همیشه مسدود می‌شود.
- پس از تأیید، خبرنامه طبق برنامه به شما ارسال می‌شود.
- در پایین هر خبرنامه یک لینک «لغو اشتراک» وجود دارد. با کلیک روی آن به یک صفحه ساده با یک دکمه «لغو اشتراک» می‌روید. یک کلیک دیگر روی آن دکمه و از فهرست خارج می‌شوید. بدون فرم، بدون حساب کاربری، بدون اطلاعات اضافه.

{% else %}
فرم اشتراک هنوز پیکربندی نشده است.
{% endif %}

</div>
