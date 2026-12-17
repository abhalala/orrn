# Sign-in with a PIN

Floor staff can sign in with their work email and a personal 6-digit PIN. It is off in every plant until an owner turns it on.

## Turn it on

1. The owner opens Settings > Security and turns on "Allow PIN sign-in" (`company.settings.pinLogin`).
2. Each person signs in the usual way, opens Settings > Sign-in and sets their own PIN. Nobody can set one for someone else.
3. The sign-in page shows "Sign in with a PIN".

Turning the switch off ends the access of every PIN session in that plant on its next request.

## Who can use one

Any role below admin. Refused: owners and admins, people with the authenticator app on, people who owe a password change, Godseye staff, and everyone in a plant with "Require secure sign-in" on. There is no list of allowed devices: a PIN works on any phone, tablet or computer, like a password.

The sign-in button shows when any plant on the stage takes PINs, because the page does not know the plant yet.

## Limits

| Risk | What stops it |
| --- | --- |
| Guessing one person's PIN | 10 wrong tries in a row end it, and so do 100 over its life. Tries are counted before the PIN is checked, so tries sent at once all count. The person then signs in another way and sets a new one, and the plant's audit log shows it. Repeated digits, runs, keypad shapes and dates are refused as PINs. |
| One common PIN tried on everybody | 30 wrong tries in 30 minutes across a plant's people: that plant then takes no PIN until the window ends. Passwords still work. |
| Guessing from one place | 120 tries per 15 minutes per IP address (an IPv6 /64 counts as one), and 20 in 10 seconds. |
| Finding out who has an account | Every refusal is the same 401 with the same hashing work. The time taken still differs a little. |
| A copy of the database | `user_pin.pin_hash` is salted scrypt over an HMAC of the PIN keyed with `BETTER_AUTH_SECRET`. Changing that secret ends every PIN. |
| A stolen PIN becoming more | A PIN session cannot add or remove a sign-in method, change or check a password or set a PIN. It never counts as secure sign-in, and never opens the customer portal or Godseye. |
| A tablet left signed in | The session ends 24 hours after sign-in, checked on the server. There is no idle lock, and a browser that restores its tabs can keep the session, so people must sign out on a shared device. Setting a PIN needs a sign-in, not with a PIN, less than 10 minutes old. |
| An account somebody else got into | A password reset deletes the PIN. Changing or removing the PIN ends every session it made, and so does turning on the authenticator app. |

Somebody who knows a person's email can end their PIN with 10 wrong tries, and a few such people can stop PINs in a plant for half an hour. Everybody can still sign in with a password.

## Code

- `packages/auth/src/pin.ts`: the rules and the stored hash. `pin-sign-in.ts`: `POST /sign-in/pin`.
- `companyProcedure` (`packages/server/src/index.ts`) refuses a PIN session with `PIN_SIGN_IN_OFF` where the plant or role does not take one.
- Tests: `packages/server/test/auth-pin.test.ts`.
