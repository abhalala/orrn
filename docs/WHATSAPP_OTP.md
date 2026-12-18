# Sign-in with a WhatsApp code

A person types their phone number on the sign-in page, gets a six-digit code on WhatsApp and types it in. It ships
**switched off**: no plant has it and no stage can send. Google, passkeys and passwords are unchanged and stay the
default. Web only; the phone app has no button for it.

## Which provider

Codes need the official **WhatsApp Cloud API** (Meta). Meta lets a business write to a person first only with an
approved template, and allows codes only in a template of the AUTHENTICATION category. The orrn WhatsApp bot runs on
Baileys, a linked device, which cannot send templates, so it must not send codes. The sender is pluggable
(`OtpSender`, `packages/auth/src/otp-sender.ts`, chosen by `WHATSAPP_OTP_PROVIDER`); `cloud` is the only one built.
Another official provider is one more function there.

Cost in India, as quoted in December 2026: about 0.115 rupees a message plus 18% GST. Check Meta's current rate card.

## Two switches, both off

1. **The stage can send.** All four values below are set; `WHATSAPP_OTP_TEMPLATE_LANG` is optional. If any is missing,
   nothing is bound and no code is sent.
2. **The plant takes codes.** Company `settings.whatsappOtpLogin`, absent = off. Only orrn staff set it: Godseye >
   the company > Plan > "Sign-in with a WhatsApp code" (`platform.companiesSetWhatsappLogin`, audited as
   `platform.company.whatsapp_login`). It is refused while the stage has no sender. An owner cannot set it.

Turning a plant off ends its members' sessions made with a code. A code session is also refused, on every call, in any
plant without the switch (`PHONE_SIGN_IN_OFF`), in the party portal and in Godseye. Taking away only the stage's values
stops new codes but leaves sessions already made, so turn the plants off too.

| Name | Kind | Value |
| --- | --- | --- |
| `WHATSAPP_OTP_PROVIDER` | variable | `cloud` |
| `WHATSAPP_CLOUD_PHONE_NUMBER_ID` | variable | The sending number's id in Meta's WhatsApp Manager (digits; not the phone number) |
| `WHATSAPP_OTP_TEMPLATE` | variable | The approved template's name |
| `WHATSAPP_OTP_TEMPLATE_LANG` | variable | The language it was approved in. Default `en` |
| `WHATSAPP_CLOUD_TOKEN` | **secret** | A system user's token with `whatsapp_business_messaging` only. Never in a file, a chat or a ticket |

Set them on the GitHub environment (`development` or `production`) and deploy that stage.

## Setting it up in Meta

1. A verified Meta business, a WhatsApp Business account and a number that is **not** the bot's: a number on the Cloud
   API cannot also be a linked device.
2. Make a template: category Authentication, copy-code button, code expiry 5 minutes, message validity (TTL) 300 seconds
   or less, so a late message never carries a dead code.
3. Make a system user token for this WhatsApp account only, and put the values above in the stage's environment.
4. Deploy dev first, turn on one test plant, confirm a number in Settings > Sign-in and sign in with it.

## Who can use it

- The person confirms their number in Settings > Sign-in: a code goes to it, and typing the code proves it
  (`user_phone`). That needs a sign-in from the last 10 minutes that was not itself made with a code.
- A session made with a code cannot change how the account signs in: no passkey, password, authenticator or Google added
  or removed, no buddy key made, no number proved. Nor can it give access: no invite (or confirming one for another
  email), role change, operator or PIN, party login, edge node, shared drawing link, number linked to the
  WhatsApp bot or MCP token. Otherwise a borrowed phone could
  leave a lasting way in.
- A session made with a PIN ([PIN_LOGIN.md](PIN_LOGIN.md)) cannot see, confirm or remove a number.
- It signs in an **existing** account. It never makes one, and nobody sends a password over WhatsApp.
- One number belongs to one person. Proving a number takes it from whoever had it, because operators reissue numbers.
  Changing, moving or removing a number ends the sessions its codes made.
  For the same reason a number not used to sign in for 60 days must be confirmed again.
- Refused for: accounts with the authenticator app on, accounts that owe a password change, orrn staff, and plants
  that require secure sign-in. A code is never a "secure sign-in" and does not count as a way in when somebody removes
  another method.
- The **WhatsApp number on the Team tab** (`membership.phone`, `company.membersSetPhone`, owner or admin) is a contact
  detail: one per member, unique within the plant, never proved, never a way to sign in. It only fills in the field
  when the person confirms their own number.

## Codes and limits

| Rule | Value |
| --- | --- |
| Code | 6 digits, one use, 5 minutes; a newer code ends the older one |
| Stored as | HMAC-SHA256 under `BETTER_AUTH_SECRET`, bound to the row, purpose, person and number. Never logged |
| Sends | One a minute, 5 an hour, 10 a day, per number and per person |
| Wrong tries | 5 end a code; 10 in 24 hours lock the number's codes until a day has passed |
| Per IP (an IPv6 /64) | 30 calls in 15 minutes, for sending and for checking separately |

The sign-in page gives one answer for every number, known or not, and the send runs after that answer. Anybody who knows
a number can ask for its ten codes of the day (the person gets the messages) or use up its tries, and so block its codes for a day; the person then signs in another way. That is why a code is
never anybody's only way in. Put a bot check on `auth.phone.requestCode` before wide use.

Accepted for now: a signed-in person who tries to prove a number somebody else just tried is told to wait, and a person
may have up to 10 codes a day sent to a number in any country, which Meta bills at that country's rate.

Code: `packages/auth/src/phone-otp.ts` (codes, limits, who may), `phone-sign-in.ts` (the Better Auth endpoint
`/sign-in/phone-number`), `packages/server/src/routers/phoneSignIn.ts` (`auth.phone.*`). Tests:
`packages/server/test/auth-phone-otp.test.ts`.
