# Sign-in with a username and PIN

Floor staff can sign in with a username and a 6-digit PIN. They need no email and no Google account. It is off in every plant until an owner turns it on. Password, Google and passkey sign-in stay as they are.

## Turn it on

1. The owner opens Settings > Security and turns on "Allow PIN sign-in" (`company.settings.pinLogin`).
2. An owner or admin opens Settings > Team, presses "Add operator", and types a name, role, username and PIN. For somebody already in the team, press "Set PIN".
3. The operator presses "Sign in with a PIN" on the sign-in page.

### A temporary PIN

Both forms have "Ask for a new PIN at the next sign-in", on by default (`user_pin.temporary`). Signing in with such a PIN opens one screen, "Choose your own PIN". Until the person does, the server refuses every other call with `PIN_CHANGE_NEEDED`; they can only choose a PIN or sign out. The new PIN follows the same rules and cannot be the temporary one. Choosing it signs out every other session the temporary PIN made, starts the count of wrong tries afresh (also of a PIN that wrong tries stopped meanwhile), and is in the audit log as "Own PIN chosen", without the PIN. After that nobody else knows it.

### Resets

An owner, admin or manager resets a PIN with "Set PIN". That also unlocks a PIN that wrong tries stopped, and signs out every session the old one made. A manager cannot add people. Support staff acting as the plant can do neither. Moving a person off the floor roles deletes their PIN; somebody with no email cannot be moved off them.

Usernames and PINs are not in plant backups. After a restore, set the PINs again.

Turning the switch off ends the access of every PIN session in that plant on its next request.

## Who can use one

Supervisor, packer, foundry, press, storekeeper, die room and operator. Everybody else is refused, because whoever sets a PIN knows it, at least until the person chooses their own. Also refused: people with the authenticator app on, people who owe a password change, Godseye staff, and everyone in a plant with "Require secure sign-in" on.

A username is unique across all plants on the stage, because the sign-in page does not know the plant. A person has one PIN, and it opens only the plant that set it. There is no list of allowed devices: a PIN works on any phone, tablet or computer, like a password. The phone app has no PIN screen yet; use the browser.

## Limits

| Risk | What stops it |
| --- | --- |
| Guessing one person's PIN | 10 wrong tries in a row stop it until a new one is set, and so do 100 over its life. There is no cooldown. Tries are counted before the PIN is checked, so tries sent at once all count. The plant's audit log shows it. Repeated digits, runs, keypad shapes and dates are refused as PINs. |
| One person stopping everybody's PIN | 20 wrong tries per 15 minutes per IP address (an IPv6 /56 counts as one), so a stranger at one address stops at most two people's PINs in that time, and somebody with a PIN of their own at most six. A right PIN is not counted. A device that somebody has signed in on with a PIN in the last 90 days has its own 20, so a stranger on the plant's Wi-Fi does not stop the plant's tablets. A new device on that Wi-Fi then waits up to 15 minutes. All the devices one person signed in on share 40; past that they count by address again. |
| One common PIN tried on everybody | 100 wrong tries in 30 minutes across a plant's people: that plant then takes no PIN until the window ends, and its audit log shows it. One username costs the plant at most 10, however many tries are sent at once. Passwords still work. |
| Finding out who has an account | Every refusal is the same 401 with the same hashing work. The time taken still differs a little. Whoever sets a PIN and picks a taken username is told so. |
| A copy of the database | `user_pin.pin_hash` is salted scrypt, the hash ORRN uses for passwords, over an HMAC of the PIN. Its key is derived from `BETTER_AUTH_SECRET` for PINs alone. Changing that secret ends every PIN. |
| A stolen PIN becoming more | At the sign-in endpoints a PIN session can only read itself, sign out or sign in another way. It cannot join another plant. It never counts as secure sign-in, and never opens the customer portal or Godseye. |
| A tablet left signed in | The session ends 24 hours after sign-in, checked on the server. There is no idle lock, and a browser that restores its tabs can keep the session, so people must sign out on a shared device. |

Somebody who knows a username can stop that PIN with 10 wrong tries. A manager then sets a new one.

## Code

- `packages/auth/src/pin.ts`: the rules and the stored hash. `pin-sign-in.ts`: `POST /sign-in/pin`.
- `packages/server/src/routers/company.ts`: `membersAddOperator`, `membersSetPin`.
- `auth.changeInitialPin` (`packages/server/src/routers/auth.ts`): the person's own PIN in place of a temporary one. `authedProcedure` (`packages/server/src/index.ts`) holds the session until then.
- `companyProcedure` (`packages/server/src/index.ts`) refuses a PIN session with `PIN_SIGN_IN_OFF` where the plant or role does not take one.
- Tests: `packages/server/test/auth-pin.test.ts`, `auth-pin-change.test.ts`; in a browser, `apps/web/tests/e2e/pin-sign-in.spec.ts`.
