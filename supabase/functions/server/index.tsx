import { Hono } from "npm:hono";
import { cors } from "npm:hono/cors";
import { logger } from "npm:hono/logger";
import { createClient } from "npm:@supabase/supabase-js@2";
import * as kv from "./kv_store.tsx";

const app = new Hono();

// Enable logger
app.use('*', logger(console.log));

// Enable CORS for all routes and methods
app.use(
  "/*",
  cors({
    origin: "*",
    allowHeaders: ["Content-Type", "Authorization", "apikey", "x-client-info"],
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    exposeHeaders: ["Content-Length"],
    maxAge: 600,
  }),
);

// Helper to get Supabase client
const getSupabase = () => createClient(
  Deno.env.get('SUPABASE_URL') || '',
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '',
);

// Retry helper for database operations
async function withRetry<T>(
  operation: () => Promise<T>,
  maxRetries = 3,
  retryDelay = 500
): Promise<T> {
  let lastError: Error | null = null;
  
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error as Error;
      const errorMsg = error instanceof Error ? error.message : String(error);
      
      // Check if it's a connection error that we should retry
      const lowerError = errorMsg.toLowerCase();
      const isConnectionError = lowerError.includes('connection') || 
                                lowerError.includes('econnreset') ||
                                lowerError.includes('network') ||
                                lowerError.includes('timeout') ||
                                lowerError.includes('reset by peer');
      
      if (!isConnectionError || attempt === maxRetries - 1) {
        // Don't retry non-connection errors or if this is the last attempt
        throw error;
      }
      
      console.warn(`Database operation failed (attempt ${attempt + 1}/${maxRetries}):`, errorMsg);
      
      // Exponential backoff
      const delay = retryDelay * Math.pow(2, attempt);
      console.log(`Retrying in ${delay}ms...`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  
  throw lastError || new Error('Operation failed after retries');
}

const ROUTE_PREFIX = "/make-server-67753e13";
const BUCKET_NAME = "Banners";
const ACCESS_PREFIX = "access:member:";
const ACCESS_AUDIT_PREFIX = "access:audit:";
const BOOTSTRAP_ADMIN_EMAIL = "ryan.setiawan@tiket.com";

// Only tiket.com accounts may use TDS Lab. Same rule as src/utils/tiketEmail.ts; keep identical.
const TIKET_EMAIL_RE = /^[a-z0-9._%+-]+@tiket\.com$/;
const isTiketEmail = (email: unknown) =>
  typeof email === "string" && TIKET_EMAIL_RE.test(email.trim().toLowerCase());

type AccessRole = "admin" | "member";

// Categories that can be put behind illustrator approval. Adding a category = one entry here
// (and in APPROVAL_CATEGORIES in src/utils/approvalPolicy.ts).
const APPROVAL_CATEGORIES = ["TTD Promo Asset"];
const isIllustratorFor = (member: { active?: boolean; illustratorCategories?: string[] } | null | undefined, category?: string) =>
  Boolean(member?.active && category && member.illustratorCategories?.includes(category));

type AccessMember = {
  userId: string;
  email: string;
  displayName?: string;
  role: AccessRole;
  // Categories this member reviews (e.g. ["TTD Promo Asset"]). Illustrators are per category, not global.
  illustratorCategories?: string[];
  active: boolean;
  addedBy: string | null;
  addedAt: string;
  updatedAt: string;
  revokedBy?: string | null;
  revokedAt?: string | null;
};

async function getAuthenticatedUser(c: any) {
  const authorization = c.req.header("Authorization") || "";
  const token = authorization.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await getSupabase().auth.getUser(token);
  // A non-tiket.com account (e.g. created straight against Supabase Auth with the
  // public anon key) is treated as not signed in, on every route.
  if (error || !isTiketEmail(data.user?.email)) return null;
  return data.user;
}

async function ensureBootstrapAdmin(user: any): Promise<AccessMember | null> {
  if (!user?.email || user.email.toLowerCase() !== BOOTSTRAP_ADMIN_EMAIL) return null;
  const key = `${ACCESS_PREFIX}${user.id}`;
  const current = await kv.get(key) as AccessMember | null;
  if (current) return current;
  const now = new Date().toISOString();
  const member: AccessMember = {
    userId: user.id, email: user.email, displayName: user.user_metadata?.name,
    role: "admin", active: true, addedBy: null, addedAt: now, updatedAt: now,
  };
  await kv.set(key, member);
  await kv.set(`${ACCESS_AUDIT_PREFIX}${now}:${crypto.randomUUID()}`, {
    action: "bootstrap_admin", actorId: user.id, actorEmail: user.email,
    targetId: user.id, targetEmail: user.email, timestamp: now,
  });
  return member;
}

async function getAccessMember(user: any): Promise<AccessMember | null> {
  const bootstrap = await ensureBootstrapAdmin(user);
  if (bootstrap) return bootstrap;
  return await kv.get(`${ACCESS_PREFIX}${user.id}`) as AccessMember | null;
}

async function requireAdmin(c: any): Promise<{ user: any; member: AccessMember } | null> {
  const user = await getAuthenticatedUser(c);
  if (!user) { c.status(401); c.json({ error: "Authentication required" }); return null; }
  const member = await getAccessMember(user);
  if (!member?.active || member.role !== "admin") { c.status(403); c.json({ error: "Admin access required" }); return null; }
  return { user, member };
}

// Guard for write routes that only need a signed-in tiket.com user (no role).
// The anon key alone is public, so it never passes. Usage:
//   const { user, denied } = await requireUser(c); if (denied) return denied;
async function requireUser(c: any): Promise<{ user: any; denied?: undefined } | { user?: undefined; denied: Response }> {
  const user = await getAuthenticatedUser(c);
  if (!user) return { denied: c.json({ error: "Authentication required" }, 401) };
  return { user };
}

// Guard for routes that spend Replicate credits or expose generation history.
// Returns a Response to send back when the caller is not an active whitelist
// member, or null when the request may proceed. The frontend hides these
// features too, but UI gating is not enforcement: the anon key is public, so
// without this check anyone could drive our Replicate billing.
// Usage: const denied = await requireWhitelisted(c); if (denied) return denied;
async function requireWhitelisted(c: any): Promise<Response | null> {
  const user = await getAuthenticatedUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const member = await getAccessMember(user);
  if (!member?.active) return c.json({ error: "AI features require whitelist access" }, 403);
  return null;
}

// Health check endpoint
app.get(`${ROUTE_PREFIX}/health`, (c) => {
  return c.json({ status: "ok" });
});

// Sign up endpoint
app.post(`${ROUTE_PREFIX}/signup`, async (c) => {
  try {
    const { email: rawEmail, password, name } = await c.req.json();

    if (!isTiketEmail(rawEmail)) {
      return c.json({ error: "Only @tiket.com email addresses can sign up." }, 400);
    }
    const email = rawEmail.trim().toLowerCase();

    const supabase = getSupabase();

    const { data, error } = await supabase.auth.admin.createUser({
      email: email,
      password: password,
      user_metadata: { name: name },
      email_confirm: true
    });

    if (error) {
      console.error("Signup error:", error);
      return c.json({ error: error.message }, 400);
    }

    return c.json({ user: data.user });
  } catch (error) {
    console.error("Signup exception:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
});

// --- Access Control Endpoints ---
app.get(`${ROUTE_PREFIX}/access/me`, async (c) => {
  const user = await getAuthenticatedUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const member = await getAccessMember(user);
  return c.json({
    role: member?.active ? member.role : null,
    isWhitelisted: Boolean(member?.active),
    isAdmin: member?.active && member.role === "admin",
    illustratorCategories: member?.active ? (member.illustratorCategories || []) : [],
    isIllustrator: Boolean(member?.active && (member.illustratorCategories || []).length > 0),
  });
});

app.get(`${ROUTE_PREFIX}/access/members`, async (c) => {
  if (!await requireAdmin(c)) return c.json({ error: "Admin access required" }, 403);
  const members = await kv.getByPrefix(ACCESS_PREFIX) as AccessMember[];
  return c.json(members.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
});

app.get(`${ROUTE_PREFIX}/access/audit`, async (c) => {
  if (!await requireAdmin(c)) return c.json({ error: "Admin access required" }, 403);
  const events = await kv.getByPrefix(ACCESS_AUDIT_PREFIX);
  return c.json(events.sort((a: any, b: any) => b.timestamp.localeCompare(a.timestamp)));
});

app.get(`${ROUTE_PREFIX}/access/accounts`, async (c) => {
  if (!await requireAdmin(c)) return c.json({ error: "Admin access required" }, 403);
  const { data, error } = await getSupabase().auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (error) return c.json({ error: error.message }, 400);
  return c.json((data.users || []).map((user: any) => ({
    userId: user.id, email: user.email, displayName: user.user_metadata?.name || user.email,
  })));
});

app.post(`${ROUTE_PREFIX}/access/members`, async (c) => {
  const actor = await requireAdmin(c);
  if (!actor) return c.json({ error: "Admin access required" }, 403);
  const { userId, role, illustratorCategories } = await c.req.json();
  if (!userId || !["admin", "member"].includes(role)) return c.json({ error: "Valid userId and role are required" }, 400);
  if (illustratorCategories !== undefined && (!Array.isArray(illustratorCategories) || illustratorCategories.some((cat: unknown) => !APPROVAL_CATEGORIES.includes(cat as string)))) {
    return c.json({ error: "illustratorCategories must be a list of approvable categories" }, 400);
  }
  const { data, error } = await getSupabase().auth.admin.getUserById(userId);
  if (error || !data.user?.email) return c.json({ error: "Existing account not found" }, 404);
  const now = new Date().toISOString();
  const previous = await kv.get(`${ACCESS_PREFIX}${userId}`) as AccessMember | null;
  const member: AccessMember = {
    userId, email: data.user.email, displayName: data.user.user_metadata?.name,
    role, illustratorCategories: Array.isArray(illustratorCategories) ? [...new Set(illustratorCategories as string[])] : (previous?.illustratorCategories || []),
    active: true, addedBy: actor.user.id, addedAt: previous?.addedAt || now, updatedAt: now,
    revokedBy: null, revokedAt: null,
  };
  await kv.set(`${ACCESS_PREFIX}${userId}`, member);
  await kv.set(`${ACCESS_AUDIT_PREFIX}${now}:${crypto.randomUUID()}`, {
    action: previous ? "updated" : "added", actorId: actor.user.id, actorEmail: actor.user.email,
    targetId: userId, targetEmail: member.email, previousRole: previous?.role || null, role,
    previousIllustratorCategories: previous?.illustratorCategories || [], illustratorCategories: member.illustratorCategories, timestamp: now,
  });
  return c.json(member);
});

app.post(`${ROUTE_PREFIX}/access/members/:userId/revoke`, async (c) => {
  const actor = await requireAdmin(c);
  if (!actor) return c.json({ error: "Admin access required" }, 403);
  const userId = c.req.param("userId");
  if (userId === actor.user.id) return c.json({ error: "You cannot revoke your own access" }, 403);
  const key = `${ACCESS_PREFIX}${userId}`;
  const current = await kv.get(key) as AccessMember | null;
  if (!current) return c.json({ error: "Member not found" }, 404);
  if (current.email?.toLowerCase() === BOOTSTRAP_ADMIN_EMAIL) return c.json({ error: "The main admin cannot be revoked" }, 403);
  if (!current.active) return c.json(current);
  const now = new Date().toISOString();
  const member: AccessMember = { ...current, active: false, revokedBy: actor.user.id, revokedAt: now, updatedAt: now };
  await kv.set(key, member);
  await kv.set(`${ACCESS_AUDIT_PREFIX}${now}:${crypto.randomUUID()}`, {
    action: "revoke_member", actorId: actor.user.id, actorEmail: actor.user.email,
    targetId: userId, targetEmail: current.email, previousRole: current.role, timestamp: now,
  });
  return c.json(member);
});

// --- Approval workflow (TTD Promo Asset) ---
// KEEP IN SYNC with src/utils/approvalPolicy.ts: the rule below is the server mirror of requiresApproval().
const APPROVAL_SETTINGS_KEY = "settings:approval";
const NOTIF_PREFIX = "notif:";
type ApprovalSettings = Record<string, { enabled: boolean }>;
// Off until an admin turns it on (Settings > Access Management), so deploying this does not change live behaviour.
const DEFAULT_APPROVAL_SETTINGS: ApprovalSettings = { "TTD Promo Asset": { enabled: false } };

async function getApprovalSettings(): Promise<ApprovalSettings> {
  const stored = await kv.get(APPROVAL_SETTINGS_KEY) as ApprovalSettings | null | undefined;
  return { ...DEFAULT_APPROVAL_SETTINGS, ...(stored || {}) };
}

function approvalEnabledFor(settings: ApprovalSettings, category?: string): boolean {
  return Boolean(category && settings[category]?.enabled);
}

// Mirror of requiresApproval(): switch on for the category AND the actor is not an admin/illustrator.
function actorRequiresApproval(settings: ApprovalSettings, category: string | undefined, member: AccessMember | null): boolean {
  const privileged = Boolean(member?.active && (member.role === "admin" || isIllustratorFor(member, category)));
  return approvalEnabledFor(settings, category) && !privileged;
}

// Dev mode (admin-controlled): while enabled, banners CREATED by the listed users are tagged is_test, so whatever
// they try out never counts towards Analytics and stays hidden from everyone who is not in dev mode.
const DEVMODE_KEY = "settings:devmode";
type DevModeSettings = { enabled: boolean; userIds: string[] };
async function getDevMode(): Promise<DevModeSettings> {
  const stored = await kv.get(DEVMODE_KEY) as Partial<DevModeSettings> | null | undefined;
  return { enabled: Boolean(stored?.enabled), userIds: Array.isArray(stored?.userIds) ? stored!.userIds! : [] };
}
const isDevModeActiveFor = (settings: DevModeSettings, userId?: string) => Boolean(userId && settings.enabled && settings.userIds.includes(userId));
// Localhost: whatever is created from a local dev server (browser Origin http://localhost or 127.0.0.1) is test data too,
// since dev and live share this backend. Browsers set Origin themselves, so page JS cannot fake it; a non-browser client
// could, but the worst it does is keep its own records out of Analytics.
function isLocalhostOrigin(c: any): boolean {
  try {
    const host = new URL(c.req.header("origin") || "").hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch { return false; }
}

app.get(`${ROUTE_PREFIX}/settings/devmode`, async (c) => {
  const user = await getAuthenticatedUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const settings = await getDevMode();
  const member = await getAccessMember(user);
  const active = isDevModeActiveFor(settings, user.id);
  // Everyone learns only whether dev mode is on for them; admins also get the full list.
  if (member?.active && member.role === "admin") return c.json({ ...settings, active });
  return c.json({ active });
});

app.put(`${ROUTE_PREFIX}/settings/devmode`, async (c) => {
  const actor = await requireAdmin(c);
  if (!actor) return c.json({ error: "Admin access required" }, 403);
  const body = await c.req.json();
  const previous = await getDevMode();
  const next: DevModeSettings = {
    enabled: typeof body?.enabled === "boolean" ? body.enabled : previous.enabled,
    userIds: Array.isArray(body?.userIds) ? [...new Set((body.userIds as unknown[]).filter((id): id is string => typeof id === "string"))] : previous.userIds,
  };
  const now = new Date().toISOString();
  await kv.set(DEVMODE_KEY, next);
  await kv.set(`${ACCESS_AUDIT_PREFIX}${now}:${crypto.randomUUID()}`, {
    action: "dev_mode_changed", actorId: actor.user.id, actorEmail: actor.user.email,
    targetId: "settings:devmode", enabled: next.enabled, previousEnabled: previous.enabled,
    userCount: next.userIds.length, previousUserCount: previous.userIds.length, timestamp: now,
  });
  return c.json({ ...next, active: isDevModeActiveFor(next, actor.user.id) });
});

async function notify(userId: string, payload: Record<string, unknown>) {
  const createdAt = new Date().toISOString();
  const id = crypto.randomUUID();
  const key = `${NOTIF_PREFIX}${userId}:${createdAt}:${id}`;
  await kv.set(key, { ...payload, key, userId, read: false, createdAt });
  await pingNotifications(userId);
}

// Realtime "ping" so the user's bell refreshes at once instead of at its next 30s poll. The message carries no
// content (broadcast channels are readable with the public anon key): the bell then fetches through the
// authenticated GET /notifications. A failed ping only means the bell waits for its poll.
async function pingNotifications(userId: string) {
  try {
    const url = Deno.env.get("SUPABASE_URL");
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) return;
    await fetch(`${url}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ topic: `notify:${userId}`, event: "new", payload: {} }] }),
    });
  } catch (err) {
    console.warn("Notification ping failed:", err);
  }
}

// Menu Management (sidebar menus / features on, off or admin-only). Stored in KV: the old storage file and
// app_settings row were never written (bucket only accepts images; table has no "key" column).
// Read by everyone, signed in or not (the sidebar needs it before login); written by admins only.
const MENU_VISIBILITY_KEY = "settings:menu-visibility";

app.get(`${ROUTE_PREFIX}/settings/menu-visibility`, async (c) => {
  return c.json((await kv.get(MENU_VISIBILITY_KEY)) || null);
});

app.put(`${ROUTE_PREFIX}/settings/menu-visibility`, async (c) => {
  const actor = await requireAdmin(c);
  if (!actor) return c.json({ error: "Admin access required" }, 403);
  const body = await c.req.json();
  if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "Expected an object" }, 400);
  const previous = await kv.get(MENU_VISIBILITY_KEY);
  const now = new Date().toISOString();
  await kv.set(MENU_VISIBILITY_KEY, body);
  await kv.set(`${ACCESS_AUDIT_PREFIX}${now}:${crypto.randomUUID()}`, {
    action: "menu_visibility_changed", actorId: actor.user.id, actorEmail: actor.user.email,
    targetId: MENU_VISIBILITY_KEY, previous: previous || null, next: body, timestamp: now,
  });
  return c.json(body);
});

app.get(`${ROUTE_PREFIX}/settings/approval`, async (c) => {
  const user = await getAuthenticatedUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  return c.json(await getApprovalSettings());
});

app.put(`${ROUTE_PREFIX}/settings/approval`, async (c) => {
  const actor = await requireAdmin(c);
  if (!actor) return c.json({ error: "Admin access required" }, 403);
  const body = await c.req.json();
  const previous = await getApprovalSettings();
  const next: ApprovalSettings = { ...previous };
  for (const [category, value] of Object.entries(body || {})) {
    if (APPROVAL_CATEGORIES.includes(category) && typeof (value as any)?.enabled === "boolean") next[category] = { enabled: (value as any).enabled };
  }
  const now = new Date().toISOString();
  const changes = Object.keys(next)
    .filter((category) => Boolean(next[category]?.enabled) !== Boolean(previous[category]?.enabled))
    .map((category) => ({ category, enabled: Boolean(next[category]?.enabled) }));
  await kv.set(APPROVAL_SETTINGS_KEY, next);
  await kv.set(`${ACCESS_AUDIT_PREFIX}${now}:${crypto.randomUUID()}`, {
    action: "approval_setting_changed", actorId: actor.user.id, actorEmail: actor.user.email,
    targetId: "settings:approval", targetEmail: JSON.stringify(next), changes, timestamp: now,
  });
  return c.json(next);
});

app.get(`${ROUTE_PREFIX}/notifications`, async (c) => {
  const user = await getAuthenticatedUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  let items = await kv.getByPrefix(`${NOTIF_PREFIX}${user.id}:`) as any[];
  // Notifications about test data (Dev mode / localhost) are only shown where test data is shown: to people in
  // Dev mode and on localhost. Older notifications carry no flag, so their banner is checked as well.
  const seesTestData = isLocalhostOrigin(c) || isDevModeActiveFor(await getDevMode(), user.id);
  if (!seesTestData) {
    const unflagged = [...new Set(items.filter((n) => !n.is_test && n.bannerId).map((n) => String(n.bannerId)))];
    const banners = unflagged.length ? await kv.mget(unflagged.map((bid) => `banner:${bid}`)) : [];
    const testIds = new Set(banners.filter((b: any) => b?.is_test).map((b: any) => String(b.id)));
    items = items.filter((n) => !n.is_test && !testIds.has(String(n.bannerId)));
  }
  items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return c.json(items.slice(0, 50));
});

app.post(`${ROUTE_PREFIX}/notifications/read-all`, async (c) => {
  const user = await getAuthenticatedUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const items = (await kv.getByPrefix(`${NOTIF_PREFIX}${user.id}:`) as any[]).filter((n) => !n.read);
  await Promise.all(items.map((n) => kv.set(n.key, { ...n, read: true })));
  return c.json({ updated: items.length });
});

app.post(`${ROUTE_PREFIX}/notifications/read`, async (c) => {
  const user = await getAuthenticatedUser(c);
  if (!user) return c.json({ error: "Authentication required" }, 401);
  const { key } = await c.req.json();
  // Only the owner may touch a notification: the key is namespaced by user id.
  if (typeof key !== "string" || !key.startsWith(`${NOTIF_PREFIX}${user.id}:`)) return c.json({ error: "Not found" }, 404);
  const current = await kv.get(key);
  if (!current) return c.json({ error: "Not found" }, 404);
  await kv.set(key, { ...current, read: true });
  return c.json({ ok: true });
});

app.post(`${ROUTE_PREFIX}/banners/:id/submit-approval`, async (c) => {
  try {
    const user = await getAuthenticatedUser(c);
    if (!user) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    const banner = await kv.get(`banner:${id}`);
    if (!banner) return c.json({ error: "Banner not found" }, 404);
    const settings = await getApprovalSettings();
    if (!approvalEnabledFor(settings, banner.category)) return c.json({ error: "Approval is not enabled for this category" }, 409);
    if (banner.status !== "draft") return c.json({ error: `Only drafts can be submitted (current status: ${banner.status})` }, 409);
    const now = new Date().toISOString();
    const submitterName = user.user_metadata?.name || user.email || "Unknown";
    banner.status = "ready_for_approval";
    banner.approval = { submittedById: user.id, submittedByName: submitterName, submittedAt: now };
    banner.updatedAt = now;
    await kv.set(`banner:${id}`, banner);
    const members = await kv.getByPrefix(ACCESS_PREFIX) as AccessMember[];
    const illustrators = members.filter((m) => isIllustratorFor(m, banner.category) && m.userId !== user.id);
    await Promise.all(illustrators.map((m) => notify(m.userId, {
      type: "approval_requested", bannerId: id, bannerName: banner.name, actorName: submitterName,
      ...(banner.is_test ? { is_test: true } : {}),
    })));
    await kv.set(`activity:${now}:${id}`, {
      user_id: user.id, user_name: submitterName, user_avatar: null, target_name: banner.name, target_type: "banner",
      action: "submitted_for_approval", version: banner.version || 1, timestamp: now, banner_id: id, category: banner.category,
      ...(banner.is_test ? { is_test: true } : {}),
    });
    return c.json(banner);
  } catch (err) {
    console.error("Error submitting for approval:", err);
    return c.json({ error: "Failed to submit for approval" }, 500);
  }
});

// Illustrator "Looks good" on minor changes published without approval: the current version becomes the reviewed one.
app.post(`${ROUTE_PREFIX}/banners/:id/ack-changes`, async (c) => {
  try {
    const user = await getAuthenticatedUser(c);
    if (!user) return c.json({ error: "Authentication required" }, 401);
    const member = await getAccessMember(user);
    const id = c.req.param("id");
    const banner = await kv.get(`banner:${id}`);
    if (!banner) return c.json({ error: "Banner not found" }, 404);
    if (!isIllustratorFor(member, banner.category)) return c.json({ error: "Illustrator access for this category is required" }, 403);
    banner.reviewed_version = banner.version || 1;
    delete banner.unreviewed_changes;
    await kv.set(`banner:${id}`, banner);
    return c.json(banner);
  } catch (err) {
    console.error("Error acknowledging changes:", err);
    return c.json({ error: "Failed to mark changes as reviewed" }, 500);
  }
});

app.post(`${ROUTE_PREFIX}/banners/:id/review`, async (c) => {
  try {
    const user = await getAuthenticatedUser(c);
    if (!user) return c.json({ error: "Authentication required" }, 401);
    const member = await getAccessMember(user);
    const id = c.req.param("id");
    const { decision, note } = await c.req.json();
    if (!["approved", "changes_requested"].includes(decision)) return c.json({ error: "decision must be approved or changes_requested" }, 400);
    const trimmedNote = typeof note === "string" ? note.trim() : "";
    if (decision === "changes_requested" && !trimmedNote) return c.json({ error: "A note is required when requesting changes" }, 400);
    const banner = await kv.get(`banner:${id}`);
    if (!banner) return c.json({ error: "Banner not found" }, 404);
    if (!isIllustratorFor(member, banner.category)) return c.json({ error: "Illustrator access for this category is required" }, 403);
    const settings = await getApprovalSettings();
    if (!approvalEnabledFor(settings, banner.category)) return c.json({ error: "Approval is not enabled for this category" }, 409);
    if (banner.status !== "ready_for_approval") return c.json({ error: `Banner is not waiting for approval (current status: ${banner.status})` }, 409);
    const now = new Date().toISOString();
    const reviewerName = user.user_metadata?.name || user.email || "Unknown";
    // Approved = published straight away (it shows in its category list); changes requested = back to draft
    banner.status = decision === "approved" ? "published" : "draft";
    if (decision === "approved") { delete banner.unreviewed_changes; delete banner.copy_edit; }
    banner.approval = {
      ...(banner.approval || {}), reviewedById: user.id, reviewedByName: reviewerName, reviewedAt: now,
      decision, ...(trimmedNote ? { note: trimmedNote } : {}),
    };
    banner.updatedAt = now;
    let publishAction: "published" | "edited" | null = null;
    if (decision === "approved") {
      // Same versioning as PUT /banners: the first publish stays v1, a re-approved banner that was published before is a new version
      const priorHistory = await kv.getByPrefix(`banner_history:${id}:`);
      if (priorHistory.length === 0) { banner.version = banner.version || 1; publishAction = "published"; }
      else { banner.version = (banner.version || 1) + 1; publishAction = "edited"; }
      banner.reviewed_version = banner.version;
    }
    await kv.set(`banner:${id}`, banner);
    const submitterId = banner.approval?.submittedById;
    if (submitterId && submitterId !== user.id) {
      await notify(submitterId, {
        type: decision, bannerId: id, bannerName: banner.name, category: banner.category, actorName: reviewerName, ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(banner.is_test ? { is_test: true } : {}),
      });
    }
    await kv.set(`activity:${now}:${id}`, {
      user_id: user.id, user_name: reviewerName, user_avatar: null, target_name: banner.name, target_type: "banner",
      action: decision === "approved" ? "approved" : "changes_requested", version: banner.version || 1, timestamp: now,
      banner_id: id, category: banner.category, ...(banner.is_test ? { is_test: true } : {}),
    });
    if (publishAction) {
      // Publish activity is the submitter's (it is their banner), one ms later so it sorts after "approved"
      const at = new Date(Date.parse(now) + 1).toISOString();
      await kv.set(`activity:${at}:${id}`, {
        user_id: banner.created_by, user_name: banner.creator_name || "Unknown", user_avatar: null, target_name: banner.name, target_type: "banner",
        action: publishAction, version: banner.version, timestamp: at,
        banner_id: id, category: banner.category, ...(banner.is_test ? { is_test: true } : {}),
      });
    }
    return c.json(banner);
  } catch (err) {
    console.error("Error reviewing banner:", err);
    return c.json({ error: "Failed to review banner" }, 500);
  }
});

// Returns a 403 Response when `actor` may not store `incoming` over `stored` under the approval rules, else null.
// Also rewrites `incoming.status`/`incoming.approval` so the approval state can only change through the
// submit-approval / review endpoints (or by editing an approved banner, which sends it back to draft).

// ---- Minor vs major edits of an approved, published asset ----
// KEEP IDENTICAL in src/utils/approvalPolicy.ts and supabase/functions/server/index.tsx.
// Compared against the LAST REVIEWED version (so small changes can't add up unnoticed):
// - ignored (not the illustrator's business): project name, T&C, logos / brand icon;
// - minor (publishes straight away, listed in To review > Changes): copy and benefit text, font size within ±15%,
//   key visual nudges (position ±5, scale ±10, rotation ±5°);
// - major (needs a new approval): everything else (template, colours, background, key visual image, elements on/off,
//   bigger moves, added/removed ratios). Unknown fields are major until listed here.
const COPY_FIELDS = [
  "headline", "subHeadline", "secondHeadline", "ctaText",
  "prefixType", "mainBenefitPrefix", "customPrefixText",
  "discountType", "customCurrency", "discountAmount", "unit",
  "secondPrefixType", "secondBenefitPrefix", "secondCustomPrefixText", "secondDiscountType", "secondCustomCurrency", "secondDiscountAmount", "secondDiscountUnit",
  "labelDiscountText", "additionalLabelText",
  "mainBenefitValue", "mainBenefitUnit", "secondaryBenefit", "additionalBadgeText",
];
const FIELD_LABEL: Record<string, string> = {
  headline: "Headline", subHeadline: "Sub-headline", secondHeadline: "Headline 2", ctaText: "CTA",
  prefixType: "Nudge", mainBenefitPrefix: "Nudge text", customPrefixText: "Custom nudge",
  discountType: "Currency", customCurrency: "Currency", discountAmount: "Benefit", unit: "Unit",
  secondPrefixType: "2nd nudge", secondBenefitPrefix: "2nd nudge text", secondCustomPrefixText: "2nd custom nudge",
  secondDiscountType: "2nd currency", secondCustomCurrency: "2nd currency", secondDiscountAmount: "2nd benefit", secondDiscountUnit: "2nd unit",
  labelDiscountText: "Perks", additionalLabelText: "Label",
  keyVisualScale: "Key visual scale", keyVisualRotation: "Key visual rotation", keyVisualPosition: "Key visual position",
  keyVisualUrl: "Key visual image", ttdTemplate: "Template",
};
// "headlineFontSize" -> "Headline font size"
const humanize = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase()).replace(/ ([A-Z])/g, (_, c) => ` ${c.toLowerCase()}`);
const EDIT_ITEM_LABEL: Record<string, string> = { banner2x1: "2:1", banner3x1: "3:1", banner5x1: "5:1" };
// Absolute tolerances for key visual nudges
const NUDGE_LIMIT: Record<string, number> = { keyVisualScale: 10, keyVisualRotation: 5, x: 5, y: 5 };
const FONT_SIZE_TOLERANCE = 0.15;

const editStableStringify = (v: any): string => {
  if (v === undefined) return "undefined";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(editStableStringify).join(",")}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${editStableStringify(v[k])}`).join(",")}}`;
};
/** path -> leaf value (arrays are leaves) */
function flattenForm(value: any, path: string[] = [], out: Map<string, { path: string[]; value: any }> = new Map()) {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const k of Object.keys(value)) flattenForm(value[k], [...path, k], out);
  } else if (value !== undefined) {
    out.set(path.join("."), { path, value });
  }
  return out;
}
const isIgnoredPath = (path: string[]) => path.some((seg) =>
  seg === "bannerName" || seg === "settingsVersion" || seg === "keyVisualFile" ||
  /logo/i.test(seg) || /^terms/i.test(seg) || /^verticalIcon/.test(seg) || seg === "partnerLogos");
const show = (v: any) => (v === undefined || v === null || v === "" ? "-" : typeof v === "object" ? editStableStringify(v) : String(v));

type EditLevel = "none" | "minor" | "major";
/** Classify the change from `before` to `after` (two form_data objects) and list it in plain words. */
function classifyEdit(before: any, after: any): { level: EditLevel; minor: string[]; major: string[] } {
  const a = flattenForm(before || {}), b = flattenForm(after || {});
  const minor: string[] = [], major: string[] = [];
  // A ratio added to / removed from the set is one major change (not a line per field)
  const wholeItems = Object.keys(EDIT_ITEM_LABEL).filter((id) => Boolean(before?.ttd?.[id]) !== Boolean(after?.ttd?.[id]));
  for (const id of wholeItems) major.push(`${EDIT_ITEM_LABEL[id]} ${after?.ttd?.[id] ? "added" : "removed"}`);
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const from = a.get(key), to = b.get(key);
    if (editStableStringify(from?.value) === editStableStringify(to?.value)) continue;
    const path = (from || to)!.path;
    if (isIgnoredPath(path)) continue;
    if (path[0] === "ttd" && wholeItems.includes(path[1])) continue;
    const itemIdx = path.findIndex((s) => s in EDIT_ITEM_LABEL);
    const item = itemIdx >= 0 ? `${EDIT_ITEM_LABEL[path[itemIdx]]} ` : "";
    const langIdx = path.indexOf("content");
    const lang = langIdx >= 0 && path[langIdx + 1] ? `${path[langIdx + 1].toUpperCase()} ` : "";
    const field = path[path.length - 1];
    const parent = path[path.length - 2];
    const label = FIELD_LABEL[field] || FIELD_LABEL[parent] || humanize(field);
    const line = `${item}${lang}${label}: ${show(from?.value)} → ${show(to?.value)}`;
    const num = (v: any) => (typeof v === "number" ? v : NaN);
    const x = num(from?.value), y = num(to?.value);
    if (langIdx >= 0 && COPY_FIELDS.includes(field)) { minor.push(line); continue; }
    if (path.some((s) => /FontSize/.test(s)) && !isNaN(x) && !isNaN(y) && Math.abs(y - x) <= Math.abs(x) * FONT_SIZE_TOLERANCE) { minor.push(line); continue; }
    const limit = field in NUDGE_LIMIT && (field === "x" || field === "y" ? parent === "keyVisualPosition" : true) ? NUDGE_LIMIT[field] : undefined;
    if (limit !== undefined && !isNaN(x) && !isNaN(y) && Math.abs(y - x) <= limit) { minor.push(line); continue; }
    major.push(line);
  }
  return { level: major.length ? "major" : minor.length ? "minor" : "none", minor, major };
}

/** form_data of the last version an illustrator reviewed (approved, published themselves or marked "Looks good"). */
async function reviewedFormData(stored: any): Promise<any> {
  const reviewed = stored?.reviewed_version;
  if (!reviewed || reviewed === (stored.version || 1)) return stored?.form_data;
  const snapshot = await kv.get(`banner_history:${stored.id}:${reviewed}`);
  return snapshot?.form_data ?? stored?.form_data;
}

async function enforceApprovalOnSave(c: any, incoming: any, stored: any | null): Promise<Response | null> {
  const category = incoming.category || stored?.category;
  const settings = await getApprovalSettings();
  if (!approvalEnabledFor(settings, category)) return null;
  const user = await getAuthenticatedUser(c);
  const member = user ? await getAccessMember(user) : null;
  const gated = actorRequiresApproval(settings, category, member);
  const storedStatus = stored?.status;

  // The approval record and the review markers are server-owned.
  if (stored?.approval) incoming.approval = stored.approval; else delete incoming.approval;
  if (stored?.reviewed_version) incoming.reviewed_version = stored.reviewed_version; else delete incoming.reviewed_version;
  if (stored?.unreviewed_changes) incoming.unreviewed_changes = stored.unreviewed_changes; else delete incoming.unreviewed_changes;
  delete incoming.copy_edit; // replaced by unreviewed_changes
  delete incoming.__change_notice;
  delete incoming.__reviewed_publish;

  const formChanged = !stored || JSON.stringify(stored.form_data ?? null) !== JSON.stringify(incoming.form_data ?? null);

  if (!gated) {
    // An admin / illustrator publishing a content change has looked at it: it becomes the reviewed version
    if (incoming.status === "published" && formChanged) { delete incoming.unreviewed_changes; incoming.__reviewed_publish = true; }
    return null; // admins / illustrators skip the gate
  }

  if (["ready_for_approval", "approved"].includes(incoming.status) && incoming.status !== storedStatus) {
    return c.json({ error: "Status can only change through submit-approval / review" }, 403);
  }
  if (incoming.status === "approved" && formChanged) {
    // Editing an approved asset invalidates the approval.
    incoming.status = "draft";
    if (incoming.approval) incoming.approval = { ...incoming.approval, decision: undefined, reviewedAt: undefined };
  }
  if (incoming.status === "published") {
    const metaOnlyEdit = storedStatus === "published" && !formChanged;
    let minorEdit = false;
    if (storedStatus === "published" && formChanged) {
      // Measured against the last REVIEWED version, so small changes can't add up unnoticed
      const vsReviewed = classifyEdit(await reviewedFormData(stored), incoming.form_data);
      if (vsReviewed.level === "major") {
        return c.json({ error: `Needs illustrator approval: ${vsReviewed.major.slice(0, 3).join("; ")}` }, 403);
      }
      minorEdit = true;
      // Listed for the illustrators (To review > Changes): what changed in this version
      const vsPrevious = classifyEdit(stored.form_data, incoming.form_data);
      const changes = [...vsPrevious.minor, ...vsPrevious.major];
      if (changes.length) {
        const byName = user?.user_metadata?.name || user?.email || "Unknown";
        incoming.unreviewed_changes = [...(incoming.unreviewed_changes || []), {
          version: (stored.version || 1) + 1, byId: user?.id, byName, at: new Date().toISOString(), changes,
        }];
        incoming.__change_notice = { byId: user?.id, byName, changes }; // read and removed by the route, never stored
      }
    }
    if (storedStatus !== "approved" && !metaOnlyEdit && !minorEdit) {
      return c.json({ error: "Illustrator approval is required before publishing" }, 403);
    }
  }
  return null;
}

// --- Banner Endpoints ---

// Shared by POST /banners (re-POST = update) and PUT /banners/:id.
// A stored non-published banner (draft / ready_for_approval / approved) may only be changed by its creator or an
// admin, plus the category's illustrator while it is ready_for_approval (Adjust & approve). Published banners stay open to any signed-in user, as in the Banner list.
// created_by and last_edited_by_* come from the token / stored record, never from the body.
async function guardBannerWrite(c: any, user: any, stored: any | null, banner: any): Promise<Response | null> {
  if (stored && stored.status !== "published" && !(await canManageBanner(user, stored))) {
    // "Adjust & approve": the category's illustrator saves their adjustments to an item in review (PUT), then calls /review.
    const adjusting = stored.status === "ready_for_approval" && isIllustratorFor(await getAccessMember(user), stored.category);
    if (!adjusting) return c.json({ error: "You can only edit your own banners and projects until they are published" }, 403);
    banner.category = stored.category; // illustrator can't move the item into a non-gated category via the body
  }
  banner.created_by = stored ? stored.created_by : user.id;
  if (stored || banner.last_edited_by_id) {
    const keepName = banner.last_edited_by_id === user.id && banner.last_edited_by_name;
    banner.last_edited_by_id = user.id;
    if (!keepName) banner.last_edited_by_name = user.user_metadata?.name || user.email;
  }
  return null;
}

// Create/Update Banner
app.post(`${ROUTE_PREFIX}/banners`, async (c) => {
  try {
    const { user, denied: noLogin } = await requireUser(c);
    if (noLogin) return noLogin;
    const banner = await c.req.json();
    
    // Ensure ID exists
    if (!banner.id) {
      banner.id = crypto.randomUUID();
    }
    
    // Timestamps
    const now = () => new Date().toISOString();
    banner.updatedAt = now();
    if (!banner.createdAt) {
        banner.createdAt = now();
    }

    // Approval gate (TTD Promo Asset): a re-POST of an existing id is treated like an update.
    const existing = await kv.get(`banner:${banner.id}`);
    const forbidden = await guardBannerWrite(c, user, existing || null, banner);
    if (forbidden) return forbidden;
    // Test data (created from a dev build): hidden from live lists/Analytics. Only settable when the record is first created.
    if (existing) { if (existing.is_test) banner.is_test = true; else delete banner.is_test; }
    else {
      if (banner.is_test !== true) delete banner.is_test;
      // Dev mode or localhost: a brand-new record is test data, whatever the client sent.
      if (isLocalhostOrigin(c)) banner.is_test = true;
      else if (isDevModeActiveFor(await getDevMode(), user.id)) banner.is_test = true;
    }
    const denied = await enforceApprovalOnSave(c, banner, existing || null);
    if (denied) return denied;
    delete banner.__change_notice;
    delete banner.__reviewed_publish;

    // Save to KV
    // Key format: banner:{id}
    await kv.set(`banner:${banner.id}`, banner);

    // LOG ACTIVITY for newly created banners that are published
    if (banner.status === 'published') {
        const activityKey = `activity:${now()}:${banner.id}`;
        const activityData = {
            user_id: banner.last_edited_by_id || banner.created_by,
            user_name: banner.last_edited_by_name || banner.creator_name || 'Unknown',
            user_avatar: banner.user_avatar || null,
            target_name: banner.name,
            target_type: 'banner',
            action: 'created',
            version: banner.version || 1,
            timestamp: now(),
            banner_id: banner.id,
            ...(banner.is_test ? { is_test: true } : {}),
            category: banner.category || 'Promo Banner'
        };
        await kv.set(activityKey, activityData);
    }

    return c.json(banner);
  } catch (err) {
    console.error("Error saving banner:", err);
    return c.json({ error: "Failed to save banner" }, 500);
  }
});

// Duplicate project-name check. category optional: none = across all banners. Sees every draft (names are unique across users) but answers only { taken }.
// Registered before /banners/:id so "name-taken" is not read as an id.
app.get(`${ROUTE_PREFIX}/banners/name-taken`, async (c) => {
  try {
    const user = await getAuthenticatedUser(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const category = c.req.query("category") || "";
    const name = (c.req.query("name") || "").trim().toLowerCase();
    if (!name) return c.json({ error: "name is required" }, 400);
    const excludeId = c.req.query("excludeId");
    // Test records only count for callers with Dev mode on (client sends includeTest), as the lists do
    const includeTest = c.req.query("includeTest") === "1";
    const banners = await withRetry(() => kv.getByPrefix("banner:"));
    const taken = banners.some((b: any) =>
      b.id !== excludeId && (!category || b.category === category) && (includeTest || !b.is_test) &&
      String(b.name || "").trim().toLowerCase() === name);
    return c.json({ taken });
  } catch (err) {
    console.error("Error checking banner name:", err);
    return c.json({ error: "Failed to check name" }, 500);
  }
});

// Get Single Banner
app.get(`${ROUTE_PREFIX}/banners/:id`, async (c) => {
  try {
    const user = await getAuthenticatedUser(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const id = c.req.param("id");
    const banner = await kv.get(`banner:${id}`);
    
    // 404 (not 403) for someone else's draft, so its existence is not revealed
    if (!banner || !canSeeBanner(user, banner)) {
        return c.json({ error: "Banner not found" }, 404);
    }
    
    return c.json(banner);
  } catch (err) {
    console.error("Error fetching banner:", err);
    return c.json({ error: "Failed to fetch banner" }, 500);
  }
});

// Get Banner History
app.get(`${ROUTE_PREFIX}/banners/:id/history`, async (c) => {
    try {
        const user = await getAuthenticatedUser(c);
        if (!user) return c.json({ error: "Unauthorized" }, 401);
        const id = c.req.param("id");
        // Same visibility rule as the banner itself (a trashed draft is still its creator's only)
        const parent = (await kv.get(`banner:${id}`)) ?? (await kv.get(`${TRASH_PREFIX}${id}`));
        if (parent && !canSeeBanner(user, parent)) return c.json({ error: "Banner not found" }, 404);
        // Fetch all keys starting with banner_history:{id}:
        const historyPrefix = `banner_history:${id}:`;
        const items = await withRetry(() => kv.getByPrefix(historyPrefix));
        
        // Sort by version descending (assuming version is part of the key or inside the object)
        // Since we store the full object in the value, we can sort by `version` property or `updated_at`.
        items.sort((a: any, b: any) => (b.version || 0) - (a.version || 0));
        
        return c.json(items);
    } catch (err) {
        console.error("Error fetching history:", err);
        return c.json({ error: "Failed to fetch history" }, 500);
    }
});

// Update Banner
app.put(`${ROUTE_PREFIX}/banners/:id`, async (c) => {
  try {
    const { user, denied: noLogin } = await requireUser(c);
    if (noLogin) return noLogin;
    const id = c.req.param("id");
    const banner = await c.req.json();
    
    // Ensure ID matches
    if (banner.id && banner.id !== id) {
        return c.json({ error: "ID mismatch" }, 400);
    }
    banner.id = id;

    // Timestamps
    const now = () => new Date().toISOString();
    banner.updatedAt = now();
    // Assuming banner object contains createdAt if it's an update
    if (!banner.createdAt) {
        // Fallback if missing
        banner.createdAt = now();
    }

    // --- CLEANUP LOGIC REMOVED FOR VERSION HISTORY SUPPORT ---
    // Previous logic deleted images that were removed from the active banner record.
    // This broke version history because older versions (snapshots) still referenced those images.
    // Now, we keep all assets indefinitely to ensure history integrity.
    // Cleanup should only happen when the entire banner is deleted (and even then, strictly).

    // --- VERSION SNAPSHOTTING START ---
    // Rule: Only snapshot if status is becoming 'published'. 
    // If status remains 'draft', we simply overwrite.
    
    const oldBanner = await kv.get(`banner:${id}`);
    const forbidden = await guardBannerWrite(c, user, oldBanner || null, banner);
    if (forbidden) return forbidden;
    // The test flag is fixed at creation: an update can neither add nor remove it.
    if (oldBanner?.is_test) banner.is_test = true; else delete banner.is_test;

    // Approval gate (TTD Promo Asset): may rewrite banner.status / banner.approval, or reject with 403.
    const denied = await enforceApprovalOnSave(c, banner, oldBanner || null);
    if (denied) return denied;
    const changeNotice = banner.__change_notice as { byId?: string; byName: string; changes: string[] } | undefined;
    const reviewedPublish = Boolean(banner.__reviewed_publish);
    delete banner.__change_notice;
    delete banner.__reviewed_publish;

    const isPublishing = banner.status === 'published';
    
    // 1. GET CURRENT DATA (Pre-fetch)
    // Identify Current Version. If not found, default to 1.
    const currentVer = oldBanner?.version || 1;
    
    // 2. DETERMINE ACTION TYPE FOR ACTIVITY LOG
    let actionType: 'published' | 'edited' | 'restored' | null = null;
    
    if (isPublishing) {
        // First publish of a draft that was never published (e.g. a fresh project or a duplicate): there is no earlier
        // published version to keep, so it stays at its current version (v1) with no history snapshot and counts as "published".
        // The draft is not a version; version 2 only appears when a published banner is edited and published again.
        const priorHistory = oldBanner ? await kv.getByPrefix(`banner_history:${id}:`) : [];
        const isFirstPublish = !banner.restore_note && (!oldBanner || (['draft', 'ready_for_approval', 'approved'].includes(oldBanner.status) && priorHistory.length === 0));

        if (isFirstPublish) {
            banner.version = currentVer;
            actionType = 'published';
        } else {
        // 3. CREATE HISTORY SNAPSHOT (The "Copy")
        // Before updating anything, save the OLD DATA as a history entry.
        if (oldBanner) {
            // FIX: If old banner (draft) is missing name info, try to recover it from current request
            // This fixes "Edited by Unknown" for initial versions converted from drafts
            if (oldBanner.status === 'draft') {
                 // Try to recover creator name if IDs match
                 if (!oldBanner.creator_name && banner.creator_name && oldBanner.created_by === banner.created_by) {
                     oldBanner.creator_name = banner.creator_name;
                 }
                 
                 // Try to recover last edited by name
                 if (!oldBanner.last_edited_by_name || oldBanner.last_edited_by_name === 'Unknown') {
                     // If current user is the creator/editor of the draft, use their name
                     if (oldBanner.created_by === banner.last_edited_by_id && banner.last_edited_by_name) {
                         oldBanner.last_edited_by_name = banner.last_edited_by_name;
                     }
                     // Fallback: use creator name if available
                     else if (oldBanner.creator_name) {
                         oldBanner.last_edited_by_name = oldBanner.creator_name;
                     }
                 }
            }

            const historyKey = `banner_history:${id}:${currentVer}`;
            await kv.set(historyKey, oldBanner);
        }

        // 4. UPDATE MASTER RECORD (The "New Version")
        // Version Increment: Set version = currentVer + 1
        banner.version = currentVer + 1;
        
        // 5. DETERMINE ACTION TYPE
        // Restored (has restore_note)
        if (banner.restore_note) {
            actionType = 'restored';
        }
        // Edit: a published banner updated, or a draft of a banner that was published before (it has history)
        else {
            actionType = 'edited';
        }
        }
    } else {
        // DRAFT MODE: Overwrite without incrementing
        // Ensure version stays same as current (or 1 if new)
        banner.version = currentVer;
    }
    // An admin / illustrator published it: this version is the reviewed one from now on
    if (reviewedPublish) banner.reviewed_version = banner.version;
    
    await kv.set(`banner:${id}`, banner);

    if (changeNotice) {
      // FYI to the category's illustrators: a member published a minor change without a review
      const members = await kv.getByPrefix(ACCESS_PREFIX) as AccessMember[];
      const illustrators = members.filter((m) => isIllustratorFor(m, banner.category) && m.userId !== changeNotice.byId);
      await Promise.all(illustrators.map((m) => notify(m.userId, {
        type: "minor_change", bannerId: id, bannerName: banner.name, category: banner.category, actorName: changeNotice.byName,
        note: changeNotice.changes.join("\n"),
        ...(banner.is_test ? { is_test: true } : {}),
      })));
    }
    
    // 6. LOG ACTIVITY (only for published actions)
    if (actionType && isPublishing) {
        const activityKey = `activity:${now()}:${id}`;
        const activityData = {
            user_id: banner.last_edited_by_id || banner.created_by,
            user_name: banner.last_edited_by_name || banner.creator_name || 'Unknown',
            user_avatar: banner.user_avatar || null,
            target_name: banner.name,
            target_type: 'banner',
            action: actionType,
            version: banner.version,
            timestamp: now(),
            banner_id: id, // Store banner ID for click handling
            ...(banner.is_test ? { is_test: true } : {}),
            category: banner.category || 'Promo Banner'
        };
        await kv.set(activityKey, activityData);
    }
    
    return c.json(banner);
  } catch (err) {
    console.error("Error updating banner:", err);
    return c.json({ error: "Failed to update banner" }, 500);
  }
});

// --- Asset Endpoints ---

// Create Asset
app.post(`${ROUTE_PREFIX}/assets`, async (c) => {
  try {
    const { user, denied } = await requireUser(c);
    if (denied) return denied;
    const asset = await c.req.json();
    asset.created_by = user.id; // from the token, never the body
    
    // Ensure ID exists
    if (!asset.id) {
      asset.id = crypto.randomUUID();
    }
    
    // Validate required fields
    if (!asset.name || !asset.image_url || !asset.created_by) {
        return c.json({ error: "Missing required fields" }, 400);
    }

    // Timestamps
    const now = () => new Date().toISOString();
    if (!asset.created_at) {
        asset.created_at = now();
    }

    // Save to KV
    // Key format: asset:{id}
    await kv.set(`asset:${asset.id}`, asset);

    return c.json(asset);
  } catch (err) {
    console.error("Error saving asset:", err);
    return c.json({ error: "Failed to save asset" }, 500);
  }
});

// Update Asset
app.put(`${ROUTE_PREFIX}/assets/:id`, async (c) => {
  try {
    const { denied } = await requireUser(c);
    if (denied) return denied;
    const id = c.req.param("id");
    const updates = await c.req.json();
    
    // Ensure ID exists
    if (!id) {
        return c.json({ error: "ID is required" }, 400);
    }

    // Fetch existing asset
    const existingAsset = await kv.get(`asset:${id}`);
    if (!existingAsset) {
        return c.json({ error: "Asset not found" }, 404);
    }
    
    // Determine if this is a new upload or edit
    const isEdit = !!existingAsset.created_at; // If created_at exists, it's an edit

    // If updating image, we might want to delete the old one?
    // For now, let's just assume the frontend handles uploading the new one
    // and we just update the URL.
    // Ideally, we should delete the old file if it's different.
    
    // If image_url is changing and it's not the same as before
    if (updates.image_url && updates.image_url !== existingAsset.image_url) {
         const oldUrl = existingAsset.image_url as string;
         const newUrl = updates.image_url as string;

         // Rewrite all banner references to the old URL so existing banners keep
         // displaying the (newly cropped/replaced) logo without manual edits.
         try {
             const banners = await kv.getByPrefix("banner:");
             const updatedBanners: any[] = [];
             for (const banner of banners) {
                 const fd = banner?.form_data;
                 if (!fd) continue;
                 let touched = false;
                 if (fd.campaignLogo === oldUrl) { fd.campaignLogo = newUrl; touched = true; }
                 if (fd.productIcon === oldUrl) { fd.productIcon = newUrl; touched = true; }
                 if (Array.isArray(fd.partnerLogos)) {
                     fd.partnerLogos.forEach((slot: any) => {
                         if (slot && slot.logo === oldUrl) { slot.logo = newUrl; touched = true; }
                     });
                 }
                 if (touched) {
                     banner.form_data = fd;
                     banner.updated_at = new Date().toISOString();
                     updatedBanners.push(banner);
                 }
             }
             for (const b of updatedBanners) {
                 await kv.set(`banner:${b.id}`, b);
             }
             if (updatedBanners.length > 0) {
                 console.log(`Asset URL changed — rewrote logo refs in ${updatedBanners.length} banner(s).`);
             }
         } catch (rewriteErr) {
             console.error("Failed to rewrite banner logo references:", rewriteErr);
         }

         // Helper to extract path (reused from delete)
         const extractPath = (urlString: string) => {
             if (!urlString) return null;
             try {
                const bucketSegment = `/${BUCKET_NAME}/`;
                const index = urlString.indexOf(bucketSegment);
                if (index !== -1) {
                    let path = urlString.substring(index + bucketSegment.length);
                    const queryIndex = path.indexOf('?');
                    if (queryIndex !== -1) path = path.substring(0, queryIndex);
                    return decodeURIComponent(path);
                }
             } catch(e) { console.error(e); }
             return null;
         };

         const oldPath = extractPath(oldUrl);
         if (oldPath) {
             console.log("Deleting old asset file:", oldPath);
             const supabase = getSupabase();
             await supabase.storage.from(BUCKET_NAME).remove([oldPath]);
         }
    }

    const now = new Date().toISOString();
    const updatedAsset = {
        ...existingAsset,
        ...updates,
        id: id, // Ensure ID doesn't change
        created_by: existingAsset.created_by, // never from the body
        updated_at: now
    };

    await kv.set(`asset:${id}`, updatedAsset);
    
    // Log activity for asset updates
    const isCategoryMove = updates.category && updates.category !== existingAsset.category;
    const actionType = isCategoryMove ? 'moved' : (isEdit ? 'edited' : 'uploaded');
    const activityKey = `activity:${now}:${id}`;
    const activityData = {
        user_id: updates.last_edited_by_id || updatedAsset.last_edited_by_id || updatedAsset.created_by,
        user_name: updates.last_edited_by_name || updatedAsset.last_edited_by_name || updatedAsset.uploader_name || 'Unknown',
        user_avatar: updates.last_edited_by_avatar || updatedAsset.last_edited_by_avatar || updatedAsset.user_avatar || null,
        target_name: updatedAsset.name,
        target_type: 'asset',
        action: actionType,
        timestamp: now,
        asset_id: id,
        category: updatedAsset.category
    };
    await kv.set(activityKey, activityData);
    
    return c.json(updatedAsset);
    
  } catch (err) {
    console.error("Error updating asset:", err);
    return c.json({ error: "Failed to update asset" }, 500);
  }
});

// Get All Assets
app.get(`${ROUTE_PREFIX}/assets`, async (c) => {
  try {
    const assets = await withRetry(() => kv.getByPrefix("asset:"));
    return c.json(assets);
  } catch (err) {
    console.error("Error fetching assets:", err);
    return c.json({ error: "Failed to fetch assets" }, 500);
  }
});

// Delete Asset
app.delete(`${ROUTE_PREFIX}/assets/:id`, async (c) => {
  try {
    const { denied } = await requireUser(c);
    if (denied) return denied;
    const id = c.req.param("id");
    if (!id) {
      return c.json({ error: "Asset ID is required" }, 400);
    }
    
    // 1. Fetch the asset to get image path
    const asset = await kv.get(`asset:${id}`);
    
    if (asset) {
        const supabase = getSupabase();
        
        // Helper to extract path from URL (similar to banner delete logic)
        const extractPath = (urlString: string) => {
            if (!urlString) return null;
            try {
                const bucketSegment = `/${BUCKET_NAME}/`;
                const index = urlString.indexOf(bucketSegment);
                if (index !== -1) {
                    let path = urlString.substring(index + bucketSegment.length);
                    const queryIndex = path.indexOf('?');
                    if (queryIndex !== -1) {
                        path = path.substring(0, queryIndex);
                    }
                    return decodeURIComponent(path);
                }
            } catch (e) {
                console.error("Error parsing URL:", e);
            }
            return null;
        };

        const path = extractPath(asset.image_url);
        
        if (path) {
            console.log("Deleting asset file:", path);
            const { error: storageError } = await supabase.storage
                .from(BUCKET_NAME)
                .remove([path]);
            
            if (storageError) {
                console.error("Error deleting file from storage:", storageError);
            }
        }
    }

    await kv.del(`asset:${id}`);
    
    return c.json({ success: true });
  } catch (err) {
    console.error("Error deleting asset:", err);
    return c.json({ error: "Failed to delete asset" }, 500);
  }
});

// Get All Banners
app.get(`${ROUTE_PREFIX}/banners`, async (c) => {
  try {
    const user = await getAuthenticatedUser(c);
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const banners = await withRetry(() => kv.getByPrefix("banner:"));
    return c.json(banners.filter((b: any) => canSeeBanner(user, b)));
  } catch (err) {
    console.error("Error fetching banners:", err);
    return c.json({ error: "Failed to fetch banners" }, 500);
  }
});

// Get All Activities
app.get(`${ROUTE_PREFIX}/activities`, async (c) => {
  try {
    const activities = await withRetry(() => kv.getByPrefix("activity:"));
    // Sort by timestamp descending (most recent first)
    activities.sort((a: any, b: any) => {
      const timeA = new Date(a.timestamp || 0).getTime();
      const timeB = new Date(b.timestamp || 0).getTime();
      return timeB - timeA;
    });
    return c.json(activities);
  } catch (err) {
    console.error("Error fetching activities:", err);
    return c.json({ error: "Failed to fetch activities" }, 500);
  }
});

// Delete Activity (temporary admin cleanup)
app.delete(`${ROUTE_PREFIX}/activities`, async (c) => {
  try {
    const { user, denied } = await requireUser(c);
    if (denied) return denied;
    if (!(await isActiveAdmin(user))) return c.json({ error: "Admin access required" }, 403);
    const { timestamp, entity_id } = await c.req.json();
    if (!timestamp || !entity_id) {
      return c.json({ error: "timestamp and entity_id are required" }, 400);
    }
    const activityKey = `activity:${timestamp}:${entity_id}`;
    console.log("Deleting activity with key:", activityKey);
    await kv.del(activityKey);
    return c.json({ success: true, deleted_key: activityKey });
  } catch (err) {
    console.error("Error deleting activity:", err);
    return c.json({ error: "Failed to delete activity" }, 500);
  }
});

// --- Delete, Trash & permanent delete ---
// Deleting a banner/project moves it to Trash (key `trash:<id>`); its history stays under banner_history:<id>:*.
// Trash is emptied automatically: items older than TRASH_RETENTION_DAYS are purged on the next list/delete call.
// Only the creator or an admin may delete, restore or permanently delete an item.
const TRASH_PREFIX = "trash:";
const TRASH_RETENTION_DAYS = 30;

async function isActiveAdmin(user: any): Promise<boolean> {
  const member = await getAccessMember(user);
  return !!(member?.active && member.role === "admin");
}

async function canManageBanner(user: any, banner: any): Promise<boolean> {
  if (banner?.created_by && banner.created_by === user.id) return true;
  return await isActiveAdmin(user);
}

// A draft is its creator's alone (admins included); every other status stays visible as before.
// Fails closed: a draft with no created_by is visible to nobody.
function canSeeBanner(user: any, banner: any): boolean {
  return banner?.status !== "draft" || (!!banner.created_by && banner.created_by === user.id);
}

// Permanently remove a banner record (live or trashed) + its history, and any storage file nothing else references.
async function hardDeleteBanner(id: string, recordKey: string) {
    // 1. Fetch the banner to be deleted
    const banner = await kv.get(recordKey);
    
    // 2. Fetch all history snapshots for this banner
    // We need these to find all images used by this banner over its lifetime
    const historyValues = await kv.getByPrefix(`banner_history:${id}:`);
    
    if (banner) {
        const supabase = getSupabase();
        
        // Helper to extract path from URL
        const extractPath = (urlString: string) => {
            if (!urlString) return null;
            try {
                const bucketSegment = `/${BUCKET_NAME}/`;
                const index = urlString.indexOf(bucketSegment);
                if (index !== -1) {
                    let path = urlString.substring(index + bucketSegment.length);
                    const queryIndex = path.indexOf('?');
                    if (queryIndex !== -1) {
                        path = path.substring(0, queryIndex);
                    }
                    return decodeURIComponent(path);
                }
            } catch (e) {
                console.error("Error parsing URL:", e);
            }
            return null;
        };

        // Identify ALL candidate paths from the banner and its history
        const candidatePaths = new Set<string>();
        
        const collectUrls = (obj: any) => {
            if (!obj) return;
            if (obj.image_url_en) candidatePaths.add(extractPath(obj.image_url_en)!);
            if (obj.image_url_id) candidatePaths.add(extractPath(obj.image_url_id)!);
            if (obj.form_data?.keyVisualUrl) candidatePaths.add(extractPath(obj.form_data.keyVisualUrl)!);
            if (obj.imageUrl) candidatePaths.add(extractPath(obj.imageUrl)!);
            if (obj.thumbnail) candidatePaths.add(extractPath(obj.thumbnail)!);
        };

        collectUrls(banner);
        historyValues.forEach(h => collectUrls(h));
        
        // Remove nulls/undefineds
        candidatePaths.delete(null as any);
        candidatePaths.delete(undefined as any);

        if (candidatePaths.size > 0) {
            console.log(`Checking usage for ${candidatePaths.size} candidate files...`);
            
            // 3. GLOBAL SCAN: Fetch ALL data to check for reference usage
            // This is "Deep Cleanup" - ensuring no other banner (duplicate or totally different) uses these files.
            // We fetch everything because we need to check usage in other banners AND other banners' history.
            // Using empty prefix to get everything.
            const allValues = await kv.getByPrefix("");
            
            // Create a collection of "Values to Delete" (current banner + its history)
            // We stringify them for easy comparison
            const valuesToDelete = [banner, ...historyValues].map(v => JSON.stringify(v));
            
            // 4. USAGE CHECK
            const finalPathsToDelete: string[] = [];

            for (const path of candidatePaths) {
                // Count TOTAL occurrences in the entire DB
                let totalMatches = 0;
                for (const val of allValues) {
                    if (JSON.stringify(val).includes(path)) {
                        totalMatches++;
                    }
                }
                
                // Count occurrences in the records we are about to delete
                let deletedMatches = 0;
                for (const valStr of valuesToDelete) {
                    if (valStr.includes(path)) {
                        deletedMatches++;
                    }
                }
                
                // If total > deleted, it means someone ELSE is using it.
                // If total == deleted (or less? shouldn't happen), then it's safe to delete.
                const otherMatches = totalMatches - deletedMatches;
                
                if (otherMatches <= 0) {
                    finalPathsToDelete.push(path);
                } else {
                    console.log(`File ${path} is preserved (used ${otherMatches} times elsewhere).`);
                }
            }

            // 5. Delete only the unused files
            if (finalPathsToDelete.length > 0) {
                console.log("Deleting unused files:", finalPathsToDelete);
                const { error: storageError } = await supabase.storage
                    .from(BUCKET_NAME)
                    .remove(finalPathsToDelete);
                
                if (storageError) {
                    console.error("Error deleting files from storage:", storageError);
                }
            }
        }
    }

    // 6. DELETE RECORDS
    // Delete Master Record
    await kv.del(recordKey);
    
    // Delete History Records
    // We reconstruct keys from the history values since kv.getByPrefix only returns values
    // Assuming history items have 'version' property as per save logic
    if (historyValues.length > 0) {
        const historyKeys: string[] = [];
        historyValues.forEach((h: any) => {
             if (h.version) {
                 historyKeys.push(`banner_history:${id}:${h.version}`);
             }
        });
        
        if (historyKeys.length > 0) {
             console.log(`Deleting ${historyKeys.length} history records...`);
             await kv.mdel(historyKeys);
        }
    }
    
}

async function purgeExpiredTrash() {
  const cutoff = Date.now() - TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const items = await kv.getByPrefix(TRASH_PREFIX);
  const expired = items.filter((t: any) => t?.id && new Date(t.deleted_at || 0).getTime() < cutoff);
  for (const t of expired) {
    try { await hardDeleteBanner(t.id, `${TRASH_PREFIX}${t.id}`); }
    catch (e) { console.error(`Failed to purge trashed banner ${t.id}:`, e); }
  }
}

// Delete Banner: moves it to Trash. `?permanent=1` skips Trash (used when discarding an unsaved auto-draft).
app.delete(`${ROUTE_PREFIX}/banners/:id`, async (c) => {
  try {
    const user = await getAuthenticatedUser(c);
    if (!user) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    if (!id) return c.json({ error: "Banner ID is required" }, 400);
    const banner = await kv.get(`banner:${id}`);
    if (!banner) return c.json({ success: true }); // already gone
    if (!(await canManageBanner(user, banner))) {
      return c.json({ error: "You can only delete your own banners and projects" }, 403);
    }
    if (c.req.query("permanent") === "1") {
      await hardDeleteBanner(id, `banner:${id}`);
      return c.json({ success: true, permanent: true });
    }
    const now = new Date().toISOString();
    const actorName = user.user_metadata?.name || user.email || "Unknown";
    await kv.set(`${TRASH_PREFIX}${id}`, { ...banner, id, deleted_at: now, deleted_by_id: user.id, deleted_by_name: actorName });
    await kv.del(`banner:${id}`);
    await kv.set(`activity:${now}:${id}`, {
      user_id: user.id, user_name: actorName, user_avatar: null, target_name: banner.name, target_type: "banner",
      action: "moved_to_trash", version: banner.version || 1, timestamp: now, banner_id: id, category: banner.category,
      ...(banner.is_test ? { is_test: true } : {}),
    });
    try { await purgeExpiredTrash(); } catch (e) { console.error("Trash purge failed:", e); }
    return c.json({ success: true, trashed: true });
  } catch (err) {
    console.error("Error deleting banner:", err);
    return c.json({ error: "Failed to delete banner" }, 500);
  }
});

// List Trash: your own deleted items; admins see everyone's. Expired items are purged first.
app.get(`${ROUTE_PREFIX}/trash`, async (c) => {
  try {
    const user = await getAuthenticatedUser(c);
    if (!user) return c.json({ error: "Authentication required" }, 401);
    try { await purgeExpiredTrash(); } catch (e) { console.error("Trash purge failed:", e); }
    const admin = await isActiveAdmin(user);
    const items = (await kv.getByPrefix(TRASH_PREFIX)).filter((t: any) => admin || t.created_by === user.id);
    const ttl = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    items.sort((a: any, b: any) => new Date(b.deleted_at || 0).getTime() - new Date(a.deleted_at || 0).getTime());
    return c.json(items.map((t: any) => ({ ...t, purge_at: new Date(new Date(t.deleted_at || 0).getTime() + ttl).toISOString() })));
  } catch (err) {
    console.error("Error listing trash:", err);
    return c.json({ error: "Failed to load trash" }, 500);
  }
});

// Restore from Trash
app.post(`${ROUTE_PREFIX}/trash/:id/restore`, async (c) => {
  try {
    const user = await getAuthenticatedUser(c);
    if (!user) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    const item = await kv.get(`${TRASH_PREFIX}${id}`);
    if (!item) return c.json({ error: "Not found in Trash" }, 404);
    if (!(await canManageBanner(user, item))) return c.json({ error: "You can only restore your own banners and projects" }, 403);
    if (await kv.get(`banner:${id}`)) return c.json({ error: "A banner with this ID already exists" }, 409);
    const { deleted_at: _a, deleted_by_id: _b, deleted_by_name: _c, purge_at: _d, ...banner } = item as any;
    await kv.set(`banner:${id}`, banner);
    await kv.del(`${TRASH_PREFIX}${id}`);
    const now = new Date().toISOString();
    await kv.set(`activity:${now}:${id}`, {
      user_id: user.id, user_name: user.user_metadata?.name || user.email || "Unknown", user_avatar: null, target_name: banner.name, target_type: "banner",
      action: "restored", version: banner.version || 1, timestamp: now, banner_id: id, category: banner.category,
      ...(banner.is_test ? { is_test: true } : {}),
    });
    return c.json(banner);
  } catch (err) {
    console.error("Error restoring banner:", err);
    return c.json({ error: "Failed to restore banner" }, 500);
  }
});

// Delete forever (one item)
app.delete(`${ROUTE_PREFIX}/trash/:id`, async (c) => {
  try {
    const user = await getAuthenticatedUser(c);
    if (!user) return c.json({ error: "Authentication required" }, 401);
    const id = c.req.param("id");
    const item = await kv.get(`${TRASH_PREFIX}${id}`);
    if (!item) return c.json({ success: true });
    if (!(await canManageBanner(user, item))) return c.json({ error: "You can only delete your own banners and projects" }, 403);
    await hardDeleteBanner(id, `${TRASH_PREFIX}${id}`);
    return c.json({ success: true });
  } catch (err) {
    console.error("Error deleting from trash:", err);
    return c.json({ error: "Failed to delete permanently" }, 500);
  }
});

// Upload File
app.post(`${ROUTE_PREFIX}/upload`, async (c) => {
  try {
    const { denied } = await requireUser(c);
    if (denied) return denied;
    const body = await c.req.parseBody();
    const file = body['file'];
    const path = body['path'] as string; // e.g. "Promo_Banner/user_123/timestamp_en.png"

    if (!(file instanceof File)) {
      return c.json({ error: "No file uploaded" }, 400);
    }
    if (!path) {
        return c.json({ error: "No path provided" }, 400);
    }

    const supabase = getSupabase();

    // Ensure bucket exists or update it
    const { data: buckets } = await supabase.storage.listBuckets();
    const bucket = buckets?.find(b => b.name === BUCKET_NAME);
    const isPublic = bucket?.public ?? false;
    
    if (!bucket) {
      await supabase.storage.createBucket(BUCKET_NAME, {
        public: false, // Default to private if we create it
        fileSizeLimit: 52428800, // 50MB
        allowedMimeTypes: ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp']
      });
    } else {
      await supabase.storage.updateBucket(BUCKET_NAME, {
        public: isPublic, // Preserve existing public status
        fileSizeLimit: 52428800, // 50MB
        allowedMimeTypes: ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp']
      });
    }

    // Upload
    const { data, error } = await supabase.storage
      .from(BUCKET_NAME)
      .upload(path, file, {
        contentType: file.type,
        upsert: true
      });

    if (error) {
      console.error("Upload error:", error);
      return c.json({ error: error.message }, 500);
    }

    // Generate URL
    let fileUrl = "";
    
    if (isPublic) {
        // Use public URL for public buckets
        const { data } = supabase.storage.from(BUCKET_NAME).getPublicUrl(path);
        fileUrl = data.publicUrl;
    } else {
        // Use signed URL for private buckets
        const { data: signedData, error: signError } = await supabase.storage
            .from(BUCKET_NAME)
            .createSignedUrl(path, 60 * 60 * 24 * 365); // 1 year

        if (signError || !signedData) {
            console.error("Sign error:", signError);
            return c.json({ error: "Failed to sign URL" }, 500);
        }
        fileUrl = signedData.signedUrl;
    }

    return c.json({ 
        path: path,
        url: fileUrl
    });

  } catch (err) {
    console.error("Upload exception:", err);
    return c.json({ error: "Internal server error during upload" }, 500);
  }
});

// Upload Avatar (Specific endpoint for avatars to allow flexible folder structure)
app.post(`${ROUTE_PREFIX}/upload-avatar`, async (c) => {
  try {
    const { denied } = await requireUser(c);
    if (denied) return denied;
    const body = await c.req.parseBody();
    const file = body['file'];
    const path = body['path'] as string; 

    if (!(file instanceof File)) {
      return c.json({ error: "No file uploaded" }, 400);
    }
    if (!path) {
        return c.json({ error: "No path provided" }, 400);
    }

    const supabase = getSupabase();

    // Ensure bucket exists or update it (reuse BUCKET_NAME which is "Banners")
    const { data: buckets } = await supabase.storage.listBuckets();
    const bucket = buckets?.find(b => b.name === BUCKET_NAME);
    const isPublic = bucket?.public ?? false;
    
    if (!bucket) {
      await supabase.storage.createBucket(BUCKET_NAME, {
        public: true, // Force public for avatars usually? Or keep consistent.
        fileSizeLimit: 52428800,
        allowedMimeTypes: ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp']
      });
    }

    // Upload
    const { data, error } = await supabase.storage
      .from(BUCKET_NAME)
      .upload(path, file, {
        contentType: file.type,
        upsert: true
      });

    if (error) {
      console.error("Avatar Upload error:", error);
      return c.json({ error: error.message }, 500);
    }

    // Generate URL
    let fileUrl = "";
    // Avatars usually need to be public or long-lived signed.
    // If bucket is private, we must sign.
    // Ideally, for avatars, we prefer a persistent URL. 
    // If bucket is private, we can't get a truly persistent public URL without 'public' bucket.
    // We will generate a signed URL for 10 years for now if private.
    
    if (isPublic) {
        const { data } = supabase.storage.from(BUCKET_NAME).getPublicUrl(path);
        fileUrl = data.publicUrl;
    } else {
        const { data: signedData, error: signError } = await supabase.storage
            .from(BUCKET_NAME)
            .createSignedUrl(path, 60 * 60 * 24 * 365 * 10); // 10 years

        if (signError || !signedData) {
            console.error("Sign error:", signError);
            return c.json({ error: "Failed to sign URL" }, 500);
        }
        fileUrl = signedData.signedUrl;
    }

    return c.json({ 
        path: path,
        url: fileUrl
    });

  } catch (err) {
    console.error("Avatar Upload exception:", err);
    return c.json({ error: "Internal server error during upload" }, 500);
  }
});

// Delete Files
app.post(`${ROUTE_PREFIX}/delete-files`, async (c) => {
  try {
    const { denied } = await requireUser(c);
    if (denied) return denied;
    const { paths } = await c.req.json();
    
    if (!paths || !Array.isArray(paths) || paths.length === 0) {
        return c.json({ error: "Paths array is required" }, 400);
    }

    const supabase = getSupabase();
    
    // Check if paths are valid strings
    if (paths.some(p => typeof p !== 'string')) {
         return c.json({ error: "Invalid path format" }, 400);
    }

    const { error } = await supabase.storage
        .from(BUCKET_NAME)
        .remove(paths);

    if (error) {
        console.error("Delete files error:", error);
        return c.json({ error: error.message }, 500);
    }

    return c.json({ success: true });
  } catch (err) {
    console.error("Delete files exception:", err);
    return c.json({ error: "Internal server error during file deletion" }, 500);
  }
});

// Generate Text (GPT-5)
app.post(`${ROUTE_PREFIX}/generate-text`, async (c) => {
  const denied = await requireWhitelisted(c); if (denied) return denied;
  try {
    const { prompt_json, source_lang, target_lang, modelId } = await c.req.json();
    const token = Deno.env.get("REPLICATE_API_TOKEN");

    if (!token) {
        return c.json({ error: "Replicate API token not configured" }, 500);
    }

    // Determine Replicate Model ID
    let replicateModelId = 'openai/gpt-5'; // Default
    if (modelId === 'gemini-3-pro') {
        replicateModelId = 'google/gemini-3-pro';
    } else if (modelId && modelId !== 'gpt-5') {
        replicateModelId = modelId;
    }

    // Construct Input Payload per instructions
    const createPayload = (minimal = false) => {
        const systemPrompt = `You are a professional translator for marketing banners. Translate the values in the provided JSON from ${source_lang} to ${target_lang}. Keep the tone exciting and persuasive. Return ONLY the valid JSON object. Do not translate keys.`;
        const userContent = JSON.stringify(prompt_json);

        if (modelId === 'gemini-3-pro') {
             return {
                prompt: userContent,
                system_instruction: systemPrompt,
                max_output_tokens: 2048,
                temperature: 0.3,
                thinking_level: "low"
            };
        }

        // Default GPT-5 Logic
        const payload: any = {
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userContent }
            ],
            max_completion_tokens: 512,
            reasoning_effort: "low" 
        };

        if (!minimal) {
             // Some older GPT models might use these specific params, keeping for backward compat if needed
             // But for GPT-5 as per prompt, we rely on the object above.
             // We can keep 'verbosity' if it helps.
             payload.verbosity = "low";
        }
        return payload;
    };

    console.log("Generating text with model:", replicateModelId);

    // Try with full schema first
    let startResponse = await fetch(`https://api.replicate.com/v1/models/${replicateModelId}/predictions`, {
      method: "POST",
      headers: {
        "Authorization": `Token ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ input: createPayload(false) }),
    });

    // If 422, retry with minimal payload (fallback for schema mismatch)
    if (startResponse.status === 422) {
         console.warn("Full schema rejected (422), retrying with minimal payload...");
         startResponse = await fetch(`https://api.replicate.com/v1/models/${replicateModelId}/predictions`, {
            method: "POST",
            headers: {
                "Authorization": `Token ${token}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ input: createPayload(true) }),
         });
    }

    if (!startResponse.ok) {
        const errText = await startResponse.text();
        console.error("Replicate API error (Text):", errText);
        // Try to parse JSON error if possible
        let errMsg = errText;
        try {
            const errJson = JSON.parse(errText);
            errMsg = errJson.detail || errJson.error || errText;
        } catch (e) {
            // keep raw text
        }
        return c.json({ error: `Failed to start text generation: ${errMsg}` }, 500);
    }

    const startData = await startResponse.json();
    const predictionId = startData.id;
    let status = startData.status;
    let output = startData.output;

    // Poll for completion
    const startTime = Date.now();
    const TIMEOUT_MS = 180000; // 3 minutes timeout
    while (status !== "succeeded" && status !== "failed" && status !== "canceled") {
        if (Date.now() - startTime > TIMEOUT_MS) {
             const elapsedSec = Math.round((Date.now() - startTime) / 1000);
             console.error(`Text generation timed out after ${elapsedSec}s for prediction ${predictionId}`);
             return c.json({ error: `Translation timed out after ${elapsedSec} seconds. The AI model took too long to respond. Please try again.` }, 504);
        }

        await new Promise(r => setTimeout(r, 1000));

        const pollResponse = await fetch(`https://api.replicate.com/v1/predictions/${predictionId}`, {
            headers: {
                "Authorization": `Token ${token}`,
                "Content-Type": "application/json",
            },
        });
        
        if (!pollResponse.ok) {
             const pollErrText = await pollResponse.text();
             console.error(`Polling failed for prediction ${predictionId}: status=${pollResponse.status}, body=${pollErrText}`);
             return c.json({ error: `Failed to check translation status (HTTP ${pollResponse.status}). Please try again.` }, 500);
        }

        const pollData = await pollResponse.json();
        status = pollData.status;
        output = pollData.output;

        // If prediction failed or was canceled, extract error details immediately
        if (status === "failed") {
            const replicateError = pollData.error || "Unknown error from AI model";
            const replicateLog = pollData.logs ? pollData.logs.slice(-500) : "";
            console.error(`Replicate prediction ${predictionId} failed:`, replicateError, replicateLog ? `\nLogs: ${replicateLog}` : "");
            return c.json({ 
                error: `Translation failed: ${replicateError}`,
                prediction_id: predictionId,
                details: replicateLog || undefined
            }, 500);
        }

        if (status === "canceled") {
            console.error(`Replicate prediction ${predictionId} was canceled`);
            return c.json({ 
                error: "Translation was canceled by the AI service.",
                prediction_id: predictionId
            }, 500);
        }
    }

    if (status === "succeeded") {
        // Output from text models is usually an array of strings or a single string
        // We expect JSON string in the output
        let resultText = Array.isArray(output) ? output.join("") : output;
        
        // Clean markdown if present
        if (typeof resultText === 'string') {
            resultText = resultText.replace(/^```json\s*/, '').replace(/\s*```$/, '');
        }

        return c.json({ text: resultText });
    }
    
    // Fallback for any unexpected status
    return c.json({ error: `Text generation ended with unexpected status: ${status}` }, 500);

  } catch (err) {
    console.error("Text generation exception:", err);
    return c.json({ error: "Internal server error" }, 500);
  }
});

// Generate Image (Replicate)
app.post(`${ROUTE_PREFIX}/generate-image`, async (c) => {
  const denied = await requireWhitelisted(c); if (denied) return denied;
  try {
    const { prompt, aspect_ratio, resolution, image_input, modelId } = await c.req.json();
    const token = Deno.env.get("REPLICATE_API_TOKEN");

    if (!token) {
        return c.json({ error: "Replicate API token not configured" }, 500);
    }
    
    if (!prompt) {
        return c.json({ error: "Prompt is required" }, 400);
    }

    // Model Configuration
    let replicateModel = 'google/nano-banana-pro'; // Default to Nano Banana Pro
    
    if (modelId === 'nano-banana') {
        replicateModel = 'black-forest-labs/flux-schnell';
    } else if (modelId === 'flux-dev') {
        replicateModel = 'black-forest-labs/flux-dev';
    }

    // Construct Input Payload based on Model Family
    let input: any = {};

    if (replicateModel.includes('flux')) {
        // --- FLUX FAMILY ---
        // Validate Aspect Ratio for Flux (Strict subset)
        const validFluxRatios = ["1:1", "16:9", "21:9", "2:3", "3:2", "4:5", "5:4", "9:16"];
        let safeRatio = aspect_ratio;
        
        // Flux does NOT support 'match_input_image', default to 1:1
        if (!validFluxRatios.includes(safeRatio)) {
            safeRatio = "1:1";
        }

        input = {
            prompt: prompt,
            aspect_ratio: safeRatio,
            output_format: "jpg",
            disable_safety_checker: true,
            safety_tolerance: 5
        };
    } else {
        // --- NANO BANANA / OTHERS ---
        // Pass through parameters as defined in the schema (supports match_input_image)
        input = {
            prompt: prompt,
            aspect_ratio: aspect_ratio || "1:1",
            resolution: resolution || "2K",
            image_input: image_input || [],
            output_format: "jpg",
            safety_filter_level: "block_only_high"
        };
    }

    // Call Replicate API to start prediction
    const startResponse = await fetch(`https://api.replicate.com/v1/models/${replicateModel}/predictions`, {
      method: "POST",
      headers: {
        "Authorization": `Token ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ input }),
    });

    if (!startResponse.ok) {
        const err = await startResponse.text();
        console.error("Replicate API error:", err);
        return c.json({ error: "Failed to start generation" }, 500);
    }

    const startData = await startResponse.json();
    const predictionId = startData.id;
    let status = startData.status;
    let output = startData.output;
    let errorLog = null;

    // Poll for completion (Simple polling for demonstration)
    // Increased timeout to 5 minutes for long-running generations
    const startTime = Date.now();
    while (status !== "succeeded" && status !== "failed" && status !== "canceled") {
        if (Date.now() - startTime > 300000) { // 5 minutes
             return c.json({ error: "Generation timed out after 5 minutes" }, 504);
        }

        await new Promise(r => setTimeout(r, 2000)); // Wait 2s to reduce API spam

        const pollResponse = await fetch(`https://api.replicate.com/v1/predictions/${predictionId}`, {
            headers: {
                "Authorization": `Token ${token}`,
                "Content-Type": "application/json",
            },
        });
        
        if (!pollResponse.ok) {
             console.error("Replicate poll error");
             return c.json({ error: "Polling failed" }, 500);
        }

        const pollData = await pollResponse.json();
        status = pollData.status;
        output = pollData.output;
        errorLog = pollData.error;
    }

    if (status === "succeeded") {
        let finalUrl = "";
        if (Array.isArray(output) && output.length > 0) {
            finalUrl = output[0];
        } else if (typeof output === "string") {
            finalUrl = output;
        }

        if (finalUrl) {
            return c.json({ imageUrl: finalUrl });
        }
    }
    
    console.error("Generation failed or invalid output format", { status, output, error: errorLog });
    return c.json({ error: errorLog || "Generation failed or returned no output" }, 500);

  } catch (err) {
    console.error("Generation exception:", err);
    return c.json({ error: "Internal server error" }, 500);
  }
});

// Start Image Generation (Async) - Returns prediction ID immediately
app.post(`${ROUTE_PREFIX}/start-generate-image`, async (c) => {
  const denied = await requireWhitelisted(c); if (denied) return denied;
  try {
    const { prompt, aspect_ratio, resolution, image_input, modelId } = await c.req.json();
    const token = Deno.env.get("REPLICATE_API_TOKEN");

    if (!token) {
        return c.json({ error: "Replicate API token not configured" }, 500);
    }
    
    if (!prompt) {
        return c.json({ error: "Prompt is required" }, 400);
    }

    // Model Configuration
    let replicateModel = 'google/nano-banana-pro'; // Default to Nano Banana Pro
    
    if (modelId === 'nano-banana') {
        replicateModel = 'black-forest-labs/flux-schnell';
    } else if (modelId === 'flux-dev') {
        replicateModel = 'black-forest-labs/flux-dev';
    }

    // Construct Input Payload
    let input: any = {};

    if (replicateModel.includes('flux')) {
        const validFluxRatios = ["1:1", "16:9", "21:9", "2:3", "3:2", "4:5", "5:4", "9:16"];
        let safeRatio = aspect_ratio;
        
        if (!validFluxRatios.includes(safeRatio)) {
            safeRatio = "1:1";
        }

        input = {
            prompt: prompt,
            aspect_ratio: safeRatio,
            output_format: "jpg",
            disable_safety_checker: true,
            safety_tolerance: 5
        };
    } else {
        input = {
            prompt: prompt,
            aspect_ratio: aspect_ratio || "1:1",
            resolution: resolution || "2K",
            image_input: image_input || [],
            output_format: "jpg",
            safety_filter_level: "block_only_high"
        };
    }

    // Start prediction
    const startResponse = await fetch(`https://api.replicate.com/v1/models/${replicateModel}/predictions`, {
      method: "POST",
      headers: {
        "Authorization": `Token ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ input }),
    });

    if (!startResponse.ok) {
        const err = await startResponse.text();
        console.error("Replicate API error:", err);
        return c.json({ error: "Failed to start generation" }, 500);
    }

    const startData = await startResponse.json();
    
    // Return prediction ID immediately for client-side polling
    return c.json({ 
      predictionId: startData.id,
      status: startData.status
    });

  } catch (err) {
    console.error("Start generation exception:", err);
    return c.json({ error: "Internal server error" }, 500);
  }
});

// Start Text Generation (Async) - Returns prediction ID immediately
app.post(`${ROUTE_PREFIX}/start-generate-text`, async (c) => {
  const denied = await requireWhitelisted(c); if (denied) return denied;
  try {
    const { prompt_json, source_lang, target_lang, modelId } = await c.req.json();
    const token = Deno.env.get("REPLICATE_API_TOKEN");

    if (!token) {
        return c.json({ error: "Replicate API token not configured" }, 500);
    }

    // Determine Replicate Model ID
    let replicateModelId = 'google/gemini-3-pro'; // Default to Gemini 3 Pro
    
    if (modelId === 'gpt-5') {
        replicateModelId = 'openai/gpt-5';
    } else if (modelId && modelId !== 'gemini-3-pro') {
        replicateModelId = modelId;
    }

    // Construct Input Payload
    const createPayload = (minimal = false) => {
        const systemPrompt = `You are a professional translator for marketing banners. Translate the values in the provided JSON from ${source_lang} to ${target_lang}. Keep the tone exciting and persuasive. Return ONLY the valid JSON object. Do not translate keys.`;
        const userContent = JSON.stringify(prompt_json);

        if (replicateModelId === 'google/gemini-3-pro') {
             return {
                prompt: userContent,
                system_instruction: systemPrompt,
                max_output_tokens: 2048,
                temperature: 0.3,
                thinking_level: "low"
            };
        }

        const payload: any = {
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userContent }
            ],
            max_completion_tokens: 512,
            reasoning_effort: "low" 
        };

        if (!minimal) {
             payload.verbosity = "low";
        }
        return payload;
    };

    console.log("Starting text generation with model:", replicateModelId);

    // Try with full schema first
    let startResponse = await fetch(`https://api.replicate.com/v1/models/${replicateModelId}/predictions`, {
      method: "POST",
      headers: {
        "Authorization": `Token ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ input: createPayload(false) }),
    });

    // If 422, retry with minimal payload
    if (startResponse.status === 422) {
         console.warn("Full schema rejected (422), retrying with minimal payload...");
         startResponse = await fetch(`https://api.replicate.com/v1/models/${replicateModelId}/predictions`, {
            method: "POST",
            headers: {
                "Authorization": `Token ${token}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ input: createPayload(true) }),
         });
    }

    if (!startResponse.ok) {
        const errText = await startResponse.text();
        console.error("Replicate API error (Text):", errText);
        let errMsg = errText;
        try {
            const errJson = JSON.parse(errText);
            errMsg = errJson.detail || errJson.error || errText;
        } catch (e) {
            // keep raw text
        }
        return c.json({ error: `Failed to start text generation: ${errMsg}` }, 500);
    }

    const startData = await startResponse.json();
    
    // Return prediction ID immediately for client-side polling
    return c.json({ 
      predictionId: startData.id,
      status: startData.status
    });

  } catch (err) {
    console.error("Start text generation exception:", err);
    return c.json({ error: "Internal server error" }, 500);
  }
});

// Check Prediction Status (for polling)
app.get(`${ROUTE_PREFIX}/check-prediction/:id`, async (c) => {
  const denied = await requireWhitelisted(c); if (denied) return denied;
  try {
    const predictionId = c.req.param("id");
    const token = Deno.env.get("REPLICATE_API_TOKEN");

    if (!token) {
        return c.json({ error: "Replicate API token not configured" }, 500);
    }

    const pollResponse = await fetch(`https://api.replicate.com/v1/predictions/${predictionId}`, {
        headers: {
            "Authorization": `Token ${token}`,
            "Content-Type": "application/json",
        },
    });
    
    if (!pollResponse.ok) {
         console.error("Replicate poll error");
         return c.json({ error: "Failed to check prediction status" }, 500);
    }

    const pollData = await pollResponse.json();
    
    // Return status and output
    return c.json({ 
      status: pollData.status,
      output: pollData.output,
      error: pollData.error,
      logs: pollData.logs
    });

  } catch (err) {
    console.error("Check prediction exception:", err);
    return c.json({ error: "Internal server error" }, 500);
  }
});

// Cancel Prediction
app.post(`${ROUTE_PREFIX}/cancel-prediction/:id`, async (c) => {
  const denied = await requireWhitelisted(c); if (denied) return denied;
  try {
    const predictionId = c.req.param("id");
    const token = Deno.env.get("REPLICATE_API_TOKEN");

    if (!token) {
        return c.json({ error: "Replicate API token not configured" }, 500);
    }

    const cancelResponse = await fetch(`https://api.replicate.com/v1/predictions/${predictionId}/cancel`, {
        method: "POST",
        headers: {
            "Authorization": `Token ${token}`,
            "Content-Type": "application/json",
        },
    });
    
    if (!cancelResponse.ok) {
         console.error("Replicate cancel error:", await cancelResponse.text());
         return c.json({ error: "Failed to cancel prediction" }, 500);
    }

    const cancelData = await cancelResponse.json();
    
    return c.json({ 
      success: true,
      status: cancelData.status
    });

  } catch (err) {
    console.error("Cancel prediction exception:", err);
    return c.json({ error: "Internal server error" }, 500);
  }
});

// --- Generative Resize History Endpoints ---

// Save History Item
app.post(`${ROUTE_PREFIX}/generative-resize/history`, async (c) => {
  const denied = await requireWhitelisted(c); if (denied) return denied;
  try {
    const item = await c.req.json();
    
    if (!item.id) item.id = crypto.randomUUID();
    if (!item.created_at) item.created_at = new Date().toISOString();
    
    // Save to KV
    // Key format: ai_gen:{id}
    await kv.set(`ai_gen:${item.id}`, item);

    return c.json(item);
  } catch (err) {
    console.error("Error saving history:", err);
    return c.json({ error: "Failed to save history" }, 500);
  }
});

// Get History (with pagination and filtering)
app.get(`${ROUTE_PREFIX}/generative-resize/history`, async (c) => {
  const denied = await requireWhitelisted(c); if (denied) return denied;
  try {
    const url = new URL(c.req.url);
    const page = parseInt(url.searchParams.get("page") || "1");
    const limit = parseInt(url.searchParams.get("limit") || "12");
    const userId = url.searchParams.get("userId");
    const ratio = url.searchParams.get("ratio");
    const resolution = url.searchParams.get("resolution");
    const taskType = url.searchParams.get("taskType");
    const targetLang = url.searchParams.get("targetLang");
    const sort = url.searchParams.get("sort") || "newest";

    console.log(`[History] Request: taskType=${taskType}, targetLang=${targetLang}, ratio=${ratio}`);

    const legacyItems = await withRetry(() => kv.getByPrefix("gen_resize_history:"));
    const newItems = await withRetry(() => kv.getByPrefix("ai_gen:"));
    let items: any[] = [...legacyItems, ...newItems];
    console.log(`[History] Total Raw Items: ${items.length} (Legacy: ${legacyItems.length}, New: ${newItems.length})`);

    // 1. Filter by User (Context)
    if (userId) {
        items = items.filter(item => item.created_by === userId);
    }
    console.log(`[History] Items after User Filter: ${items.length}`);

    // 1.5. Filter by task_type (Strict Mode)
    // We strictly separate 'resize', 'translate', and 'image_generation' tasks.
    if (taskType === 'translate') {
        items = items.filter(item => item.task_type === 'translate');
    } else if (taskType === 'image_generation') {
        items = items.filter(item => item.task_type === 'image_generation');
    } else if (taskType === 'resize' || !taskType) {
        // Default to resize view if no taskType specified, for backward compatibility
        items = items.filter(item => {
            const t = item.task_type;
            // Match if 'resize' OR if it's undefined/null/empty (legacy items)
            return t === 'resize' || t === undefined || t === null || t === '';
        });
    } else if (taskType === 'all') {
        // Show everything (no filter)
    } else {
        // Unknown taskType: return empty (safety default)
        items = [];
    }

    console.log(`[History] Items after Task Filter (${taskType}): ${items.length}`);

    // Calculate Facets (Available options based on current context)
    const uniqueRatios = [...new Set(items.map(i => i.ratio))].filter(Boolean).sort();
    const uniqueResolutions = [...new Set(items.map(i => i.resolution))].filter(Boolean).sort();
    const uniqueTargetLangs = [...new Set(items.map(i => i.target_lang))].filter(Boolean).sort();

    // 2. Filter by Attributes
    if (ratio && ratio !== 'all') {
        items = items.filter(item => item.ratio === ratio);
    }
    if (resolution && resolution !== 'all') {
        items = items.filter(item => item.resolution === resolution);
    }
    if (targetLang && targetLang !== 'all') {
        items = items.filter(item => item.target_lang === targetLang);
    }
    
    console.log(`[History] Items after Attribute Filters: ${items.length}`);

    // 3. Sort
    items.sort((a, b) => {
        const timeA = new Date(a.created_at || 0).getTime();
        const timeB = new Date(b.created_at || 0).getTime();
        return sort === 'newest' ? timeB - timeA : timeA - timeB;
    });

    // 3. Paginate
    const total = items.length;
    const startIndex = (page - 1) * limit;
    const endIndex = startIndex + limit;
    const paginatedItems = items.slice(startIndex, endIndex);

    return c.json({
        data: paginatedItems,
        total: total,
        page: page,
        limit: limit,
        facets: {
            ratios: uniqueRatios,
            resolutions: uniqueResolutions,
            targetLangs: uniqueTargetLangs
        }
    });
  } catch (err) {
    console.error("Error fetching history:", err);
    return c.json({ error: "Failed to fetch history" }, 500);
  }
});

// Delete History Item
app.delete(`${ROUTE_PREFIX}/generative-resize/history/:id`, async (c) => {
  const denied = await requireWhitelisted(c); if (denied) return denied;
  try {
    const id = c.req.param("id");
    // Also delete the file from storage if possible?
    // The prompt says "Delete: Visible only if created_by === currentUser"
    // We'll leave file deletion for now or implement if requested. 
    // Usually we should clean up the output file.
    
    let item = await kv.get(`ai_gen:${id}`);
    let key = `ai_gen:${id}`;

    if (!item) {
        // Fallback for legacy items
        item = await kv.get(`gen_resize_history:${id}`);
        key = `gen_resize_history:${id}`;
    }

    if (item && item.image_url) {
        const supabase = getSupabase();
        // Extract path logic... simplified here
         const extractPath = (urlString: string) => {
             if (!urlString) return null;
             try {
                const bucketSegment = `/${BUCKET_NAME}/`;
                const index = urlString.indexOf(bucketSegment);
                if (index !== -1) {
                    let path = urlString.substring(index + bucketSegment.length);
                    const queryIndex = path.indexOf('?');
                    if (queryIndex !== -1) path = path.substring(0, queryIndex);
                    return decodeURIComponent(path);
                }
             } catch(e) { console.error(e); }
             return null;
         };
         const path = extractPath(item.image_url);
         if (path) {
             await supabase.storage.from(BUCKET_NAME).remove([path]);
         }
    }

    await kv.del(key);
    return c.json({ success: true });
  } catch (err) {
     return c.json({ error: "Failed to delete" }, 500);
  }
});

// Utility: Remove Background
app.post(`${ROUTE_PREFIX}/utility/remove-background`, async (c) => {
  const denied = await requireWhitelisted(c); if (denied) return denied;
  try {
    const { image, format, background_type } = await c.req.json();
    const token = Deno.env.get("REPLICATE_API_TOKEN");

    if (!token) {
        return c.json({ error: "Replicate API token not configured" }, 500);
    }

    if (!image) {
        return c.json({ error: "Image URL is required" }, 400);
    }

    // 851-labs/background-remover schema
    // Explicitly providing defaults matching the schema
    const input = {
        image: image,
        format: format || 'png',
        background_type: background_type || 'rgba',
        reverse: false,
        threshold: 0
    };

    console.log("Removing background for:", image);

    // 1. Get the latest version ID first (More robust than direct model endpoint)
    let versionId = "bc21b51dfca058947e84269bc12c652721e25d482559592233f82245c363f848"; // Fallback/Cache? No, let's fetch it.
    
    // We'll try to fetch the model details to get the latest version
    // If this fails with 404, the model name is wrong.
    const modelResponse = await fetch("https://api.replicate.com/v1/models/851-labs/background-remover", {
        headers: { "Authorization": `Token ${token}` }
    });

    if (modelResponse.ok) {
        const modelData = await modelResponse.json();
        if (modelData.latest_version) {
            versionId = modelData.latest_version.id;
        }
    } else {
        console.warn("Could not fetch model details, trying fallback or direct prediction...");
        // If we can't get the version, we might be hitting a 404 on the model itself.
        // But let's try the direct endpoint again? No, that failed.
        // Let's assume if we can't find it, we might need a fallback.
    }

    // 2. Create Prediction using the Version endpoint
    const startResponse = await fetch("https://api.replicate.com/v1/predictions", {
      method: "POST",
      headers: {
        "Authorization": `Token ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ 
          version: versionId,
          input: input 
      }),
    });

    if (!startResponse.ok) {
        const errText = await startResponse.text();
        console.error("Replicate API error:", errText);
        
        // Try to extract a clean message
        let errMsg = errText;
        try {
            const errJson = JSON.parse(errText);
            errMsg = errJson.detail || errJson.error || errText;
        } catch (e) {}

        return c.json({ error: `Failed to start background removal: ${errMsg}` }, 500);
    }

    const startData = await startResponse.json();
    const predictionId = startData.id;
    let status = startData.status;
    let output = startData.output;
    let errorLog = null;

    // Poll
    const startTime = Date.now();
    while (status !== "succeeded" && status !== "failed" && status !== "canceled") {
        if (Date.now() - startTime > 300000) { 
             return c.json({ error: "Operation timed out" }, 504);
        }

        await new Promise(r => setTimeout(r, 2000));

        const pollResponse = await fetch(`https://api.replicate.com/v1/predictions/${predictionId}`, {
            headers: {
                "Authorization": `Token ${token}`,
                "Content-Type": "application/json",
            },
        });
        
        if (!pollResponse.ok) {
             return c.json({ error: "Polling failed" }, 500);
        }

        const pollData = await pollResponse.json();
        status = pollData.status;
        output = pollData.output;
        errorLog = pollData.error;
    }

    if (status === "succeeded") {
        // Output is typically a URL string
        return c.json({ url: output });
    }
    
    return c.json({ error: errorLog || `Background removal failed: ${status}` }, 500);

  } catch (err) {
    console.error("Background removal exception:", err);
    return c.json({ error: `Internal server error: ${err.message}` }, 500);
  }
});

Deno.serve(app.fetch);