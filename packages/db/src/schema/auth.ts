import { relations, sql } from "drizzle-orm";
import { sqliteTable, text, integer, index, uniqueIndex } from "drizzle-orm/sqlite-core";

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).default(false).notNull(),
  image: text("image"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
    .notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
  twoFactorEnabled: integer("two_factor_enabled", { mode: "boolean" }).default(false),
  onboardingCompleted: integer("onboarding_completed", { mode: "boolean" }).default(false).notNull(),
  mustChangePassword: integer("must_change_password", { mode: "boolean" })
    .default(false)
    .notNull(),
});

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /**
     * How this session was made (council round 1, A4): passkey, google, totp, password, magicLink or
     * other (`packages/auth/src/session-method.ts`). Null for a session made before the column. A plant
     * that requires secure sign-in accepts only passkey, google and totp. No default on purpose: Better
     * Auth carries the old session's value into a session it remakes (two-factor off, for one), and a
     * default would overwrite it.
     */
    signInMethod: text("sign_in_method"),
  },
  (table) => [index("session_userId_idx").on(table.userId)],
);

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", {
      mode: "timestamp_ms",
    }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", {
      mode: "timestamp_ms",
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("account_userId_idx").on(table.userId)],
);

export const verification = sqliteTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

/**
 * A fixed-window counter for public auth endpoints (BACKLOG 23: `/request-password-reset`, per
 * email and per IP). One row per key; `hits` counts the calls since `window_start`. The key for an
 * email is a SHA-256 of it, never the address. Written only by `@orrn/auth` (`reset-throttle.ts`).
 */
export const authThrottle = sqliteTable(
  "auth_throttle",
  {
    key: text("key").primaryKey(),
    windowStart: integer("window_start").notNull(),
    hits: integer("hits").notNull().default(1),
  },
  (table) => [index("auth_throttle_window_idx").on(table.windowStart)],
);

export const twoFactor = sqliteTable(
  "two_factor",
  {
    id: text("id").primaryKey(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    verified: integer("verified", { mode: "boolean" }).default(true),
  },
  (table) => [
    index("twoFactor_secret_idx").on(table.secret),
    index("twoFactor_userId_idx").on(table.userId),
  ],
);

/**
 * Better Auth passkey plugin (`@better-auth/passkey`, plan 2026-11-18). The JS keys are the plugin's
 * field names (note `credentialID`); the adapter maps them to these columns. A passkey row holds a
 * public key only, never a secret, and is not company data (no backup).
 */
export const passkey = sqliteTable(
  "passkey",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: integer("backed_up", { mode: "boolean" }).notNull(),
    transports: text("transports"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(
      sql`(cast(unixepoch('subsecond') * 1000 as integer))`,
    ),
    aaguid: text("aaguid"),
  },
  (table) => [
    index("passkey_userId_idx").on(table.userId),
    index("passkey_credentialID_idx").on(table.credentialID),
  ],
);

/**
 * The number a person signs in with over WhatsApp (docs/WHATSAPP_OTP.md). A row exists only once a code sent
 * to the number came back, so every row is verified: one number per person, one person per number. The number an
 * admin typed for a member is `membership.phone`, a contact detail that signs nobody in.
 */
export const userPhone = sqliteTable(
  "user_phone",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    /** E.164 with the plus sign. */
    phone: text("phone").notNull(),
    verifiedAt: integer("verified_at", { mode: "timestamp_ms" }).notNull(),
    /** The last sign-in with it. A number unused for `PHONE_IDLE_MS` must be verified again (numbers are reissued). */
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
  },
  (table) => [uniqueIndex("user_phone_phone_unique").on(table.phone)],
);

/**
 * One-time codes sent over WhatsApp (`@orrn/auth` phone-otp.ts): `login` signs a person in, `verify` proves a
 * number in Settings. Only an HMAC of the code is kept. Rows stay a day, because the send limits and the lockout
 * count them.
 */
export const phoneOtp = sqliteTable(
  "phone_otp",
  {
    id: text("id").primaryKey(),
    purpose: text("purpose", { enum: ["login", "verify"] }).notNull(),
    phone: text("phone").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    /** Wrong codes typed against this row. */
    failures: integer("failures").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    /** Set when the code was used, replaced by a newer one, or could not be sent. */
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("phone_otp_phone_idx").on(table.phone, table.purpose, table.createdAt),
    index("phone_otp_user_idx").on(table.userId, table.purpose, table.createdAt),
    index("phone_otp_created_idx").on(table.createdAt),
  ],
);

/**
 * The username and PIN a person signs in with (`@orrn/auth` pin.ts): one per person, for the one plant whose manager
 * set it. Only a hash is kept. `company_id` has no foreign key here (tenant.ts imports this file); removing the
 * member deletes the row.
 * `failures` counts wrong tries in a row and `wrongTotal` every wrong try since it was set; at `PIN_TRIES` or
 * `PIN_LIFETIME_TRIES` the PIN stops working until a new one is set.
 */
export const userPin = sqliteTable("user_pin", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  companyId: text("company_id").notNull(),
  /** Lower case, unique across the stage: the sign-in page does not know the plant. */
  username: text("username").notNull().unique(),
  pinHash: text("pin_hash").notNull(),
  failures: integer("failures").notNull().default(0),
  wrongTotal: integer("wrong_total").notNull().default(0),
  setAt: integer("set_at", { mode: "timestamp_ms" }).notNull(),
  /** Set by somebody else for the first sign-in only: a session made with it may do nothing but choose a new one. */
  temporary: integer("temporary", { mode: "boolean" }).notNull().default(false),
});

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
  twoFactors: many(twoFactor),
  passkeys: many(passkey),
}));

export const passkeyRelations = relations(passkey, ({ one }) => ({
  user: one(user, {
    fields: [passkey.userId],
    references: [user.id],
  }),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));

export const twoFactorRelations = relations(twoFactor, ({ one }) => ({
  user: one(user, {
    fields: [twoFactor.userId],
    references: [user.id],
  }),
}));
