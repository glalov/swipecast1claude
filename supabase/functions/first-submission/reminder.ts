// Day-10 reminder design (owner-approved 2026-12-22): tick, tick... BOOM! still, amber
// and rose backdrop, up to three open castings that fit the actor. Every string in the
// options is already HTML-escaped by the caller.
export interface ReminderRow { icon: string; kind: string; title: string; detail: string; href: string }
export interface ReminderOpts { first: string; hasPhoto: boolean; rows: ReminderRow[]; link: string; footer: string; appUrl: string }

export function reminderHtml(o: ReminderOpts): string {
  const row = (r: ReminderRow, i: number) => `
          <tr><td class="stp" height="112" style="height:112px;${i === 0 ? "" : "border-top:1px solid #F1D6C8;"}padding:0">
            <table width="100%" cellpadding="0" cellspacing="0"><tr>
              <td class="stp-i" width="86" valign="middle" style="width:86px">
                <a href="${r.href}" style="text-decoration:none"><img src="${o.appUrl}/email/type-icons/${r.icon}.png" width="66" height="66" alt="" style="display:block;width:66px;height:66px;border:0"/></a>
              </td>
              <td valign="middle" style="padding-left:6px">
                <div style="font-size:10.5px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:#A8472A;margin:0 0 4px">${r.kind}</div>
                <div class="stp-t" style="font-size:17px;font-weight:800;color:#1A1A2E;margin:0 0 3px"><a href="${r.href}" style="color:#1A1A2E;text-decoration:none">${r.title}</a></div>
                <div class="stp-b" style="font-size:15px;line-height:1.5;color:#555">${r.detail}</div>
              </td>
            </tr></table>
          </td></tr>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<style>
@media only screen and (max-width:480px){
  /* The "Get started" pill shared a row with the mark and the wordmark. Under
     about 430px there was no width left for it, so it broke onto two lines and
     collided with the tagline. It is decoration, so it goes on small screens. */
  .mast-pill{display:none!important}
  .mast-pad{padding:24px 18px!important}
  .mast-word{font-size:19px!important}
  .mast-sub{font-size:10px!important;letter-spacing:1.4px!important}
  /* A narrower column wraps more, so the desktop row height stops fitting all
     three steps. A taller floor on mobile keeps them level. */
  .stp{height:116px!important}
  .stp-i{width:76px!important}
  .stp-t{font-size:16.5px!important}
  .stp-b{font-size:14.5px!important}
  .row-pad{padding-left:20px!important;padding-right:20px!important}
}
</style></head>
<body style="margin:0;padding:0;background:#F3EEE6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <div style="display:none;max-height:0;max-width:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:#F3EEE6;opacity:0">Your first submission is still free. See what&rsquo;s open today.${"&#8199;&#65279;&#847; ".repeat(60)}</div>
  <table width="100%" cellpadding="0" cellspacing="0" background="${o.appUrl}/email/backgrounds/first-submission-reminder.jpg" bgcolor="#F3EEE6" style="background-color:#F3EEE6;background-image:url(${o.appUrl}/email/backgrounds/first-submission-reminder.jpg);background-position:center top;background-repeat:no-repeat;padding:40px 20px"><tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;max-width:600px;width:100%">

      <tr><td class="mast-pad" style="background:#2E3050;background:radial-gradient(ellipse 72% 125% at 50% 102%,rgba(242,179,96,.36) 0%,rgba(240,176,96,.11) 46%,rgba(240,176,96,0) 72%),linear-gradient(118deg,#26273F 0%,#33355A 52%,#3E4168 100%);border-top:3px solid #4A4C74;padding:34px 36px 32px">
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td valign="middle"><img src="${o.appUrl}/logo-email-lockup.png" alt="CastSlate" width="177" height="48" style="display:block;border:0;color:#ffffff;font-size:22px;font-weight:800"/></td><td class="mast-pill" valign="middle" align="right" style="padding-left:12px">
            <span style="display:inline-block;background:rgba(255,255,255,0.18);border:1px solid rgba(255,255,255,0.28);color:#f2fbfb;font-size:11px;font-weight:700;letter-spacing:0.5px;padding:5px 13px;border-radius:20px;text-transform:uppercase;white-space:nowrap">Still free</span>
          </td>
        </tr></table>
      </td></tr>

      <tr><td style="padding:0;line-height:0"><a href="${o.link}" style="text-decoration:none"><img src="https://image.tmdb.org/t/p/w1280/i3pjAGwCN9g2OaIZnJHGwa1FCDO.jpg" width="600" alt="tick, tick... BOOM!" style="display:block;width:100%;height:auto;border:0"/></a></td></tr>
      <tr><td style="padding:14px 36px 0;text-align:center">
        <div style="font-size:10px;letter-spacing:.4px;color:#A8472A;margin-bottom:6px">Still: <em>tick, tick... BOOM!</em> (2021)</div>
        <div style="font-family:Georgia,'Times New Roman',serif;font-size:15.5px;line-height:1.45;font-weight:700;color:#1A1A2E">Andrew Garfield had never sung on screen before this.</div>
      </td></tr>

      <tr><td class="row-pad" style="padding:36px 36px 8px">
        <h1 style="margin:0 0 14px;font-size:25px;font-weight:800;color:#1A1A2E;letter-spacing:-0.5px"><a href="${o.link}" style="color:#1A1A2E;text-decoration:none">${o.first ? `Still looking for the right role, ${o.first}?` : "Still looking for the right role?"}</a></h1>
        <p style="margin:0 0 10px;font-size:16px;line-height:1.65;color:#555">No rush. New castings keep coming in, and <strong>your first submission is still free</strong>.${o.hasPhoto ? "" : " All you need first is one photo."}</p>
<p style="margin:0 0 10px;font-size:16px;line-height:1.65;color:#555">${o.rows.length === 0 ? "Have a look at what&rsquo;s open today." : o.rows.length === 1 ? "Here&rsquo;s one you can look at now:" : `Here are ${o.rows.length === 2 ? "two" : "three"} you can look at now:`}</p>
      </td></tr>

      <tr><td class="row-pad" style="padding:0 36px 8px">
        <table width="100%" cellpadding="0" cellspacing="0">
          
    ${o.rows.map(row).join("")}
        </table>
      </td></tr>

      <tr><td class="row-pad" style="padding:22px 36px 26px" align="center">
        <a href="${o.link}" style="display:inline-block;background:#9A4127;background:linear-gradient(90deg,#C4623F,#9A4127);color:#fff;text-decoration:none;padding:15px 40px;border-radius:10px;font-weight:800;font-size:15px;letter-spacing:0.1px">${o.hasPhoto ? "See all open roles" : "Add my photo"} &rarr;</a>
      </td></tr>

      <tr><td class="row-pad" style="padding:0 36px 30px">
        <div style="background:#FBEEE7;border:1px dashed #F1D6C8;border-radius:12px;padding:16px 18px">
          <div style="font-size:15px;font-weight:800;color:#1A1A2E;margin:0 0 4px">Is something holding you back?</div>
          <div style="font-size:15px;line-height:1.55;color:#555">Reply to this email and tell us. A real person reads every answer.</div>
        </div>
      </td></tr>

      <tr><td style="height:6px;line-height:6px;font-size:0;background:#9A4127;background:linear-gradient(90deg,#9A4127,#9A4127 55%,#9A412755)">&nbsp;</td></tr>

    </table>
    ${o.footer}
  </td></tr></table>
</body></html>`;
}
