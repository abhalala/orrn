/**
 * The floor roles that may sign in with a username and PIN. Nobody who manages members, money or settings: whoever sets
 * the PIN knows it. The server and the Team tab share this list.
 */
export const PIN_ROLES = ["supervisor", "packer", "foundry", "press", "storekeeper", "die_room", "operator"] as const;
export type PinRole = (typeof PIN_ROLES)[number];
export const isPinRole = (role: string | null | undefined): role is PinRole => (PIN_ROLES as readonly string[]).includes(role ?? "");

/** 3 to 32 small letters, digits, dots, dashes or underscores, starting with a letter. */
export const USERNAME = /^[a-z][a-z0-9._-]{2,31}$/;
export const cleanUsername = (typed: string) => typed.trim().toLowerCase();
