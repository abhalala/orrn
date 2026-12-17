# ORRN WhatsApp bot: design

Owner request (2026-12-16): a WhatsApp bot on our own server, on DeepSeek's latest Flash model, in a staff group and the existing
owners group, that does for each person exactly what their own ORRN login may do.

## Change on 2026-12-17: one credential (owner decision)

Floor staff must never deal with a key or a token, and an admin must be able to link them. So:
- The bot holds one credential (`WHATSAPP_BOT_KEY`). Links have no token. Each call carries the sender's number and orrn user
  id; orrn checks them against the live link and runs the call as that member.
- An owner or admin links floor roles by typing their number. Roles that run the plant or see its money still prove the number
  with a code, because a mistyped number would give a stranger their rights.
- Somebody signed in with a PIN cannot make a code: whoever set the PIN knows it, and the link would outlive the PIN session.
  An admin links them.
- orrn, not the bot, ties a link to the WhatsApp account of its first message. Another account on the number ends the link.
- An admin's link ends when that admin leaves or loses `users.manage`, so nobody keeps their own phone linked as somebody else.
- A link has no end date. It stops after 60 unused days and on the events below.
- Cost: the bot key alone can act as any linked person. Before, a thief also needed that person's token, but the bot's machine
  held those as well. The key is on the bot's machine and in the GitHub environment only.

Where the text below speaks of a person's token or a 30 or 90 day life, this section replaces it.

## Parts

1. **ORRN side (this repo).** Built on the owner MCP (`lib/ownerMcp`): one grant = one member in one plant; every call runs
   `appRouter.createCaller` with that member's context, so role actions, module gates, secure sign-in and tenant scope apply.
   New: grants of channel `whatsapp`, for any company role, bound to one phone number.
2. **The bot** (separate private repo, on our own server). Baileys for WhatsApp, DeepSeek for language. It holds no ORRN rights of its own.

## Linking

1. The person signs in to ORRN, opens Settings > WhatsApp, types their WhatsApp number. `whatsapp.code.create` (browser session
   only, fresh sign-in within 10 minutes, no impersonation, no tool context) stores the SHA-256 of an 8-character code for
   {plant, member, membership id, role, phone, sign-in method}; 10 minutes, one use, one live code per member.
2. They send `link <code>` to the bot, in a DM or in a group (`/orrn link <code>`).
3. The bot POSTs `{code, phone}` to `/mcp/whatsapp/link` with the bot key. ORRN redeems it only when the phone WhatsApp reports for
   the sender equals the phone typed in step 1, so a code seen in a group is useless to anyone else. 5 wrong tries per phone an
   hour. It answers with a grant token (SHA-256 stored). One live link per member and plant, and one per phone.
4. The grant ends after 90 days, on unlink (bot, Settings, or an admin), and on every event that ends owner MCP grants: role change,
   removal, password change or reset, sign out everywhere, plant suspended. Never revived.

## Calls

- `/mcp/whatsapp` needs BOTH the bot key (`x-orrn-bot-key`, env `WHATSAPP_BOT_KEY`, constant-time) and the person's bearer token.
  Either alone is refused. A whatsapp grant does not work on `/mcp/owner`, nor the reverse.
- Reads run at once. Every change answers `needs_confirm` with a server-made summary. The bot shows that summary word for word and a
  2-digit number; only `YES <number>` from the same sender in the same chat within 5 minutes makes the BOT CODE call `orrn_confirm`.
  The model is never given `orrn_confirm` and never sees a confirm id.
- Denied for everyone as in the owner MCP: sign-in, people, settings, approvals, secrets, links, uploads, invoice issue, GST acts.
- Every call is an `mcp_call` row. Every read and change over WhatsApp also writes an `audit_log` row against the member.

## Groups

- The bot acts only in groups an owner or admin registered by sending `/orrn setup owners` or `/orrn setup staff` there; elsewhere silent.
- It answers only when addressed (`/orrn ...`, an @mention, a reply to it). The permissions are the SENDER's.
- In a staff group, an answer for a person whose role can see prices or costs goes to their DM; the group sees "Sent to you privately".
  Registered owners group: answers in place.
- Conversation memory is per chat AND sender, so one person's results never enter another's context. 30 minutes, cleared on unlink.

## Identity

Baileys 7 reports a LID and/or a phone JID. The bot uses the phone JID from the message key (or its alt). If no phone is known it
answers nothing but "message me directly". It pins Baileys >= 7.2.2 (GHSA-gr39-hf76-ppfv, LID to phone mapping poisoning).
Locally it stores {LID, phone, token} at link time and refuses a sender whose LID and phone no longer match the stored pair.

## Choices considered

- **Cloud API**: no ban risk, but its groups need an Official Business Account, hold 8 people, and are ones the business itself made.
  It cannot join the existing owners group. Rejected.
- **Baileys (picked)**: works in ordinary groups, no Chromium. Against WhatsApp's terms; the number can be banned. So: a separate
  SIM, replies only, no broadcasts.
- **One service account with the phone as a header**: first rejected for per-person tokens; picked on 2026-12-17 (see the change above).
- **Hermes/buddy**: owner-only, confirms in the browser. Rejected for floor use.
