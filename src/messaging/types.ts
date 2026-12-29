/**
 * Messaging layer types.
 *
 * Defines the adapter interface and message shapes for bidirectional
 * communication over WhatsApp, Telegram and email.
 */

/**
 * Channel identity. WhatsApp and Telegram are singletons. Email is
 * multi-mailbox: one adapter per configured account, each registered under a
 * distinct `email:<id>` name so the router routes replies back to the exact
 * mailbox a message arrived on. Code that branches on "is this email" must
 * use the `isEmailChannel()` predicate in router.ts (matches the bare
 * `"email"` and `email:<id>`), not an exact `=== "email"`.
 */
export type ChannelName = "whatsapp" | "telegram" | "email" | `email:${string}`;

export interface IncomingMessage {
  channel: ChannelName;
  from: string; // JID (WhatsApp) or chat ID (Telegram)
  text: string;
  /**
   * Set when the adapter wrote about an attached file in `text`: only what the
   * sender wrote ("" without a caption). Read by the background-agent trigger.
   */
  operatorText?: string;
  timestamp: Date;
  replyTo?: string; // Message ID for threading
  /** The message this one answers: its text or caption, and whether this service sent it. */
  quoted?: { text: string; own: boolean };
  imageUrl?: string; // Base64 data URL for vision (from photos)
  metadata?: Record<string, unknown>;
  /** Set by the router when the operator prefixed the text with `/loop` (prefix stripped). */
  loop?: boolean;
}

export interface OutgoingMessage {
  channel: ChannelName;
  to: string;
  text: string; // Pre-formatted for target dialect
  replyTo?: string;
}

/**
 * Email-channel policy. `owner-only` (default) treats the mailbox like the
 * Telegram channel — one trusted sender (the operator) drives Jarvis with full
 * tool access. `community-manager` treats the mailbox as a public-facing org
 * inbox: any sender's mail is read and answered, threads are per-sender, the
 * tool set is restricted to read-only / lookup, and the system prompt branches
 * to a "responding on behalf of the org" persona.
 */
export type EmailChannelMode = "owner-only" | "community-manager";

export interface ChannelAdapter {
  readonly name: ChannelName;
  /**
   * The owner address for this channel, when the adapter owns that mapping
   * itself (email accounts each carry their own owner). When absent, the
   * router falls back to its env-var lookup (WhatsApp/Telegram). In email
   * community-manager mode this is the operator escalation address (optional,
   * may be null) — it is NOT a sender filter in that mode.
   */
  readonly ownerAddress?: string | null;
  /**
   * Mode hint, set by email adapters. The router uses this to decide whether
   * to apply the restricted community-manager tool scope. Non-email adapters
   * leave it undefined.
   */
  readonly mode?: EmailChannelMode;
  /**
   * Per-account persona content for community-manager email channels — the
   * org's identity, mission, voice, contact info, and behavioural rules.
   * Loaded once at startup from `EMAIL_<ID>_PERSONA_FILE` and injected into
   * the system prompt for every inbound on this channel. Null when not
   * configured (community-manager mode without a persona still works — Jarvis
   * replies generically; with persona he replies grounded in the org's facts).
   */
  readonly personaContent?: string | null;
  start(): Promise<void>;
  send(msg: OutgoingMessage): Promise<string>; // Returns message ID
  onMessage(handler: (msg: IncomingMessage) => void): void;
  stop(): Promise<void>;
  /** Whether the channel is currently connected and receiving messages. */
  isConnected(): boolean;
}
