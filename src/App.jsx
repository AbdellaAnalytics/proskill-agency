import { useState, useEffect, useCallback, useMemo, useRef, Fragment } from "react";
import { serviceForProduct, missingStoreServices } from "./storeServices.js";

// ═══════════════════════════════════════════════════════════════════
// 📱 VIEWPORT DETECTION HOOK
// ═══════════════════════════════════════════════════════════════════
function useViewport() {
  const [width, setWidth] = useState(typeof window !== "undefined" ? window.innerWidth : 1024);
  useEffect(() => {
    const handler = () => setWidth(window.innerWidth);
    window.addEventListener("resize", handler);
    return () => window.removeEventListener("resize", handler);
  }, []);
  return { width, isMobile: width < 640, isTablet: width >= 640 && width < 900, isDesktop: width >= 900 };
}

// ═══════════════════════════════════════════════════════════════════
// ☁️ SUPABASE CLOUD SYNC
// ═══════════════════════════════════════════════════════════════════
const SUPABASE_URL = "https://jsemibrimkacjbbsdozm.supabase.co";
const SUPABASE_KEY = "sb_publishable_6CVSz3Ss2wryTv1k6zVLzA_hkjCOV0k";

const sb = {
  token: null,
  user: null,
  async req(path, opts = {}) {
    const headers = {
      apikey: SUPABASE_KEY,
      Authorization: "Bearer " + (this.token || SUPABASE_KEY),
      "Content-Type": "application/json",
      ...(opts.headers || {}),
    };
    if (opts.prefer) headers.Prefer = opts.prefer;
    try {
      // 15 second timeout to prevent "stuck on saving" forever
      const ctrl = new AbortController();
      const timeoutId = setTimeout(() => ctrl.abort(), 60000);
      const res = await fetch(SUPABASE_URL + path, { ...opts, headers, signal: ctrl.signal });
      clearTimeout(timeoutId);
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      return { ok: res.ok, status: res.status, data };
    } catch (e) {
      return { ok: false, status: 0, data: { error: e.message } };
    }
  },

  // ═══ Storage: intake images ═══
  // Files are private. Reads go through short-lived signed URLs, never public links.
  STORAGE_BUCKET: "sale-intake",
  async uploadFile(path, file) {
    if (!this.token) return { ok: false, error: "Not signed in" };
    try {
      const ctrl = new AbortController();
      const timeoutId = setTimeout(() => ctrl.abort(), 60000);
      const res = await fetch(
        SUPABASE_URL + "/storage/v1/object/" + this.STORAGE_BUCKET + "/" + path,
        {
          method: "POST",
          headers: {
            apikey: SUPABASE_KEY,
            Authorization: "Bearer " + this.token,
            "x-upsert": "true",
            ...(file.type ? { "Content-Type": file.type } : {}),
          },
          body: file,
          signal: ctrl.signal,
        }
      );
      clearTimeout(timeoutId);
      const text = await res.text();
      if (!res.ok) return { ok: false, error: "HTTP " + res.status + ": " + text.slice(0, 200) };
      return { ok: true, path };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  },
  async signedUrl(path, expiresIn = 3600) {
    if (!this.token) return { ok: false, error: "Not signed in" };
    const r = await this.req(
      "/storage/v1/object/sign/" + this.STORAGE_BUCKET + "/" + path,
      { method: "POST", body: JSON.stringify({ expiresIn }) }
    );
    // Different Supabase versions spell this signedURL / signedUrl
    const rel = r.data && (r.data.signedURL || r.data.signedUrl);
    if (!r.ok || !rel) {
      return { ok: false, error: (r.data && (r.data.error || r.data.message)) || ("HTTP " + r.status) };
    }
    // Comes back relative, e.g. "/object/sign/bucket/path?token=..."
    return { ok: true, url: rel.startsWith("http") ? rel : SUPABASE_URL + "/storage/v1" + rel };
  },
  // ═══ Daily snapshots ═══
  // The live workspace is one row. Without dated copies, any bad write is final.
  async writeSnapshot(workspaceOwnerId, workspaceKey, data) {
    try {
      const slim = this.stripHeavyPayload(data);
      const d = new Date();
      const day = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0")
        + "-" + String(d.getDate()).padStart(2, "0");
      const row = {
        workspace_key: workspaceKey,
        owner_id: workspaceOwnerId,
        snapshot_day: day,
        data: slim,
        sales_count: Array.isArray(slim.sales) ? slim.sales.length : null,
      };
      // Upsert on (workspace_key, snapshot_day) so each day holds the latest state.
      const r = await this.req(
        "/rest/v1/proskill_snapshots?on_conflict=workspace_key,snapshot_day",
        {
          method: "POST",
          prefer: "resolution=merge-duplicates,return=minimal",
          body: JSON.stringify(row),
        }
      );
      if (!r.ok) {
        console.warn("[ProSkill] snapshot write failed:", r.status, r.data);
        return { ok: false };
      }
      // Keep 14 days. Pruning is best-effort; a failure here is harmless.
      const cutoff = new Date(Date.now() - 14 * 864e5);
      const cutStr = cutoff.getFullYear() + "-" + String(cutoff.getMonth() + 1).padStart(2, "0")
        + "-" + String(cutoff.getDate()).padStart(2, "0");
      this.req(
        "/rest/v1/proskill_snapshots?workspace_key=eq." + encodeURIComponent(workspaceKey)
        + "&snapshot_day=lt." + cutStr,
        { method: "DELETE", prefer: "return=minimal" }
      ).catch(() => {});
      console.log("[ProSkill] 🗄️ Snapshot saved for " + day);
      return { ok: true, day };
    } catch (e) {
      console.warn("[ProSkill] snapshot exception:", e && e.message);
      return { ok: false };
    }
  },
  async listSnapshots(workspaceKey) {
    const r = await this.req(
      "/rest/v1/proskill_snapshots?workspace_key=eq." + encodeURIComponent(workspaceKey)
      + "&select=id,snapshot_day,sales_count,created_at&order=snapshot_day.desc"
    );
    return r.ok && Array.isArray(r.data) ? r.data : [];
  },
  async fetchSnapshot(id) {
    const r = await this.req("/rest/v1/proskill_snapshots?id=eq." + id + "&select=data&limit=1");
    if (r.ok && Array.isArray(r.data) && r.data.length > 0) return r.data[0].data;
    return null;
  },

  async signUp(email, password) {
    const r = await this.req("/auth/v1/signup", { method: "POST", body: JSON.stringify({ email, password }) });
    if (r.ok && r.data && r.data.access_token) {
      this.token = r.data.access_token;
      this.user = r.data.user;
      try { localStorage.setItem("ps_t", r.data.access_token); localStorage.setItem("ps_r", r.data.refresh_token || ""); } catch {}
    }
    return r;
  },
  async signIn(email, password) {
    const r = await this.req("/auth/v1/token?grant_type=password", { method: "POST", body: JSON.stringify({ email, password }) });
    if (r.ok && r.data && r.data.access_token) {
      this.token = r.data.access_token;
      this.user = r.data.user;
      try { localStorage.setItem("ps_t", r.data.access_token); localStorage.setItem("ps_r", r.data.refresh_token || ""); } catch {}
    }
    return r;
  },
  // Admin signs up a new member (creates Supabase account without changing admin's session)
  async adminCreateMember(email, password) {
    const savedToken = this.token;
    const savedUser = this.user;
    const r = await fetch(SUPABASE_URL + "/auth/v1/signup", {
      method: "POST",
      headers: { apikey: SUPABASE_KEY, Authorization: "Bearer " + SUPABASE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    // Restore admin session no matter what
    this.token = savedToken;
    this.user = savedUser;
    return { ok: r.ok, status: r.status, data };
  },
  async refresh(refreshToken) {
    const r = await this.req("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: JSON.stringify({ refresh_token: refreshToken }) });
    if (r.ok && r.data && r.data.access_token) {
      this.token = r.data.access_token;
      this.user = r.data.user;
      try { localStorage.setItem("ps_t", r.data.access_token); localStorage.setItem("ps_r", r.data.refresh_token || ""); } catch {}
    }
    return r;
  },
  async getUser() {
    if (!this.token) return null;
    const r = await this.req("/auth/v1/user");
    if (r.ok) { this.user = r.data; return r.data; }
    return null;
  },
  async signOut() {
    await this.req("/auth/v1/logout", { method: "POST" });
    this.token = null; this.user = null;
    try { localStorage.removeItem("ps_t"); localStorage.removeItem("ps_r"); } catch {}
  },
  // For admin: always reads from admin's own workspace
  // For member: reads the workspace belonging to a shared key (admin's workspace)
  async loadData(workspaceOwnerId) {
    if (!workspaceOwnerId) return null;
    const key = "ws_" + workspaceOwnerId;
    const r = await this.req("/rest/v1/proskill_workspace?workspace_key=eq." + key + "&select=data&limit=1");
    // Distinguish "the request failed" from "no workspace exists yet". Both used
    // to return null, so a brand-new account looked identical to a broken load.
    this.lastLoadOk = !!(r.ok && Array.isArray(r.data));
    if (r.ok && Array.isArray(r.data) && r.data.length > 0) return r.data[0].data;
    return null;
  },
  // Member: find the admin workspace by shared email key (since localStorage isn't shared across devices)
  async loadAdminWorkspaceByEmail(adminEmail) {
    if (!adminEmail) return null;
    const key = "ws_email_" + adminEmail.toLowerCase();
    const r = await this.req("/rest/v1/proskill_workspace?workspace_key=eq." + encodeURIComponent(key) + "&select=data,owner_id&limit=1");
    this.lastLoadOk = !!(r.ok && Array.isArray(r.data));
    if (r.ok && Array.isArray(r.data) && r.data.length > 0) {
      return { data: r.data[0].data, ownerId: r.data[0].owner_id };
    }
    return null;
  },
  // Remove large embedded payloads (base64 image data) before sending to Supabase
  // so workspace JSON stays small and fast to upload
  stripHeavyPayload(data) {
    if (!data) return data;
    const slim = { ...data };
    // Sales: strip out base64 paymentProof.data (keep metadata like name/type)
    if (Array.isArray(data.sales)) {
      slim.sales = data.sales.map(s => {
        if (s && s.paymentProof && s.paymentProof.data && s.paymentProof.data.length > 1000) {
          return {
            ...s,
            // Spread, don't whitelist: a whitelist silently drops any field added later.
            paymentProof: { ...s.paymentProof, data: null, _stripped: true },
          };
        }
        return s;
      });
    }
    // Stock rows: strip attachment.data (kept locally only — large)
    if (Array.isArray(data.stockRows)) {
      slim.stockRows = data.stockRows.map(r => {
        if (r && r.attachment && r.attachment.data && r.attachment.data.length > 1000) {
          return {
            ...r,
            attachment: { ...r.attachment, data: null, _stripped: true },
          };
        }
        return r;
      });
    }
    // Sale intakes: drop inline base64 from legacy records. Everything else —
    // above all storagePath — must survive, or the images become unreachable on
    // every other device.
    if (Array.isArray(data.saleIntakes)) {
      slim.saleIntakes = data.saleIntakes.map(intake => {
        if (!intake) return intake;
        let out = intake;
        // `extracted` is the AI's raw output, kept beside the editable `fields`
        // copy. It is only read while reviewing a PENDING intake (confidence
        // marks, unresolved notes). Once approved or rejected it is a pure
        // duplicate — ~345 KB across the history, re-uploaded on every save.
        if (out.status !== "pending" && out.extracted !== undefined) {
          const { extracted, ...rest } = out; // eslint-disable-line no-unused-vars
          out = rest;
        }
        if (Array.isArray(out.images) && out.images.some(img => img && img.base64)) {
          out = {
            ...out,
            images: out.images.map(img => (
              img && img.base64 ? { ...img, base64: null, _stripped: true } : img
            )),
          };
        }
        return out;
      });
    }
    return slim;
  },
  async saveData(workspaceOwnerId, data, adminEmail) {
    if (!workspaceOwnerId) return { ok: false };
    const key = "ws_" + workspaceOwnerId;
    // Refresh token if it's about to expire
    try {
      const refreshToken = localStorage.getItem("ps_r");
      if (refreshToken && this.token) {
        const parts = this.token.split(".");
        if (parts.length === 3) {
          const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
          const expMs = (payload.exp || 0) * 1000;
          if (expMs > 0 && expMs - Date.now() < 5 * 60 * 1000) {
            console.log("[ProSkill] 🔄 Refreshing expired token...");
            await this.refresh(refreshToken);
          }
        }
      }
    } catch (e) { /* ignore */ }

    // CRITICAL: strip out heavy data (payment proof images) before uploading
    // Proofs live in localStorage only. The workspace JSON stays small/fast.
    const slimData = this.stripHeavyPayload(data);
    const body = JSON.stringify({ data: slimData, updated_at: new Date().toISOString() });
    try {
      console.log("[ProSkill] 💾 Save attempt. key:", key.slice(0, 20) + "...", "size:", Math.round(body.length / 1024) + "KB");
      // Try PATCH first
      const r = await this.req(
        "/rest/v1/proskill_workspace?workspace_key=eq." + encodeURIComponent(key),
        { method: "PATCH", prefer: "return=minimal", body }
      );
      if (r.ok) {
        // PATCH with return=minimal returns empty response on success
        // Check count in response headers would be ideal; for now assume success if 2xx
        if (adminEmail && this.hasTeam(data)) {
          this.upsertEmailIndex(workspaceOwnerId, data, adminEmail).catch(() => {});
        }
        console.log("[ProSkill] ✅ Save OK (PATCH status " + r.status + ")");
        return { ok: true };
      }
      // Server down (0 / 5xx) or auth refused (401 / 403): an INSERT cannot
      // succeed either, and it is another full-size upload into a database
      // that is already failing. Report the failure and let the backoff wait.
      if (r.status === 0 || r.status === 401 || r.status === 403 || r.status >= 500) {
        console.error("[ProSkill] ❌ Save failed. PATCH:", r.status, "(no INSERT attempted)");
        return { ok: false, status: r.status };
      }
      // If PATCH failed with anything other than "no rows", it's a real error
      console.warn("[ProSkill] PATCH failed with status", r.status, "- trying INSERT");
      const r2 = await this.req(
        "/rest/v1/proskill_workspace",
        { method: "POST", prefer: "return=minimal", body: JSON.stringify({ owner_id: workspaceOwnerId, workspace_key: key, data: slimData }) }
      );
      if (r2.ok) {
        if (adminEmail && this.hasTeam(data)) {
          this.upsertEmailIndex(workspaceOwnerId, data, adminEmail).catch(() => {});
        }
        console.log("[ProSkill] ✅ Save OK (INSERT status " + r2.status + ")");
        return { ok: true };
      }
      // 409 Conflict on INSERT means row exists — this is actually a success (PATCH should've caught it but race)
      if (r2.status === 409) {
        console.log("[ProSkill] ℹ️ 409 conflict but row exists — treating as success");
        if (adminEmail && this.hasTeam(data)) {
          this.upsertEmailIndex(workspaceOwnerId, data, adminEmail).catch(() => {});
        }
        return { ok: true };
      }
      console.error("[ProSkill] ❌ Save failed. PATCH:", r.status, "INSERT:", r2.status, r2.data);
      return { ok: false, status: r2.status, detail: r2.data };
    } catch (e) {
      console.error("[ProSkill] ❌ Save exception:", e.message);
      return { ok: false };
    }
  },
  // The email copy exists only so team members can find the workspace. With no
  // team nobody reads it, and writing it doubled every save (~3 MB each).
  hasTeam(data) {
    return !!(data && Array.isArray(data.team) && data.team.length > 0);
  },
  // Helper: upsert the email-keyed index entry so members can discover admin's workspace
  async upsertEmailIndex(workspaceOwnerId, data, adminEmail) {
    const emailKey = "ws_email_" + adminEmail.toLowerCase();
    const slimData = this.stripHeavyPayload(data);
    const body = JSON.stringify({ data: slimData, updated_at: new Date().toISOString() });
    const r = await this.req(
      "/rest/v1/proskill_workspace?workspace_key=eq." + encodeURIComponent(emailKey),
      { method: "PATCH", prefer: "return=minimal", body }
    );
    if (r.ok) return r;
    return await this.req(
      "/rest/v1/proskill_workspace",
      { method: "POST", prefer: "return=minimal", body: JSON.stringify({ owner_id: workspaceOwnerId, workspace_key: emailKey, data: slimData }) }
    );
  },
};

// ═══════════════════════════════════════════════════════════════════
// 🔑 ADMIN CONFIG
// ═══════════════════════════════════════════════════════════════════
const ADMIN_EMAIL = "Mohamed.abdullah969@gmail.com";
const ADMIN_WA = "201270935507";
const BUILD_TAG = "v10.8 · sale date";  // shown under the logo so it is obvious which build is live
// Orders imported before this were checked by hand on 25 Dec 2026; the one that
// was lost (WA-34EAB5C467) was sent again under a new number, so it must not show.
const LOST_IMPORTS_SINCE = "2026-12-25T21:00:00Z";
// Long enough for another open tab to finish saving what it just imported.
const LOST_IMPORT_GRACE_MS = 3 * 60 * 1000;
// LinkedIn brand blue — used so its alerts stand apart from the amber/red ones.
const LI_BLUE = "#0a66c2";
// Any service whose name mentions LinkedIn counts, so "LinkedIn verification"
// and any future variant are picked up without editing this list.
const isLinkedInService = (name) => (name || "").toLowerCase().includes("linkedin");
const COMPANY = {
  name: "ProSkill Digital Agency",
  website: "www.proskillagency.com",
  whatsapp: "+201270935507",
  email: "support@proskillagency.com",
  terms: "This is a digital service. Refunds are not available after successful activation. However, we guarantee full support in case of any technical issue.",
};

// ═══════════════════════════════════════════════════════════════════
// 🗂️ DEFAULTS & CONSTANTS
// ═══════════════════════════════════════════════════════════════════
const DEFAULT_SERVICES = [
  { name: "Adobe", icon: "🎨" },
  { name: "ChatGPT", icon: "🤖" },
  { name: "LinkedIn", icon: "💼" },
  { name: "Google AI", icon: "🧠" },
  { name: "Canva", icon: "🖌️" },
  { name: "Microsoft 365", icon: "📎" },
];

const DEFAULT_CHECKLIST = [
  "Payment confirmed",
  "Account ready",
  "Activated",
  "Tested",
  "Sent to client",
  "Client confirmed",
];

const ICONS = [
  "📦","🎨","🤖","💼","🧠","🖌️","📎","📝","✏️","🎯","🔧","💡","🌐","📱","💻","🎮",
  "📊","🔒","☁️","⚡","🛒","🎵","📹","🗂️","🧩","🏢","🎓","🔬","🚀","💳","🛡️","📡",
  "🏦","📈","🔗","💎","📐","🥇","💬","📌","🧰","🔑","💰","📋","👥","⚙️","✈️","🎬",
  "📸","🖥️","🔍","🛠️","🎲","🏆","📣","🔔","💵","🎁","🌍","🌟","⭐","🔥","🌈",
];

const PERIODS = [
  ...Array.from({ length: 36 }, (_, i) => i + 1),
  0,  // No period
  -1, // Lifetime
];

const PERIOD_LABEL = (p) => {
  if (p === 0) return "No Period";
  if (p === -1) return "Lifetime";
  return p + "mo";
};

const MONTHS_SHORT = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const DAYS_SHORT = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];

const CURRENCIES = [
  { code: "EGP", symbol: "E£" },
  { code: "USD", symbol: "$" },
  { code: "SAR", symbol: "﷼" },
  { code: "EUR", symbol: "€" },
];
const RATES_TO_EGP = { EGP: 1, USD: 48.5, SAR: 12.9, EUR: 53 };

const EXPENSE_CATEGORIES = ["Salaries", "Rent", "Marketing", "Tools", "Internet", "Other"];

const TASK_STATUSES = [
  { id: "todo",       label: "To Do",       color: "#64748b", icon: "⭕" },
  { id: "inprogress", label: "In Progress", color: "#f59e0b", icon: "🟡" },
  { id: "done",       label: "Done",        color: "#16a34a", icon: "✅" },
];

const TASK_PRIORITIES = [
  { id: "low",    label: "Low",    color: "#64748b" },
  { id: "medium", label: "Medium", color: "#f59e0b" },
  { id: "high",   label: "High",   color: "#dc2626" },
];

// Member tab permissions
const MEMBER_TABS = [
  { id: "dashboard",   label: "📊 Dashboard",      defaultOn: true  },
  { id: "sales",       label: "🔑 Sales",          defaultOn: true  },
  { id: "customers",   label: "👤 Customers",      defaultOn: true  },
  { id: "tasks",       label: "✅ Tasks",           defaultOn: true  },
  { id: "commission",  label: "💰 Commission",      defaultOn: true  },
  { id: "stock",       label: "📦 Stock",           defaultOn: true  },
  { id: "adobe",       label: "🎨 Adobe",           defaultOn: true  },
  { id: "adobeTracker",label: "🎯 Adobe Tracker",   defaultOn: false },
  { id: "liTracker",   label: "💼 LinkedIn Tracker", defaultOn: false },
  { id: "saleIntake",  label: "🧾 Sale Intake",      defaultOn: false },
  { id: "renewals",    label: "🔄 Renewals",        defaultOn: true  },
  { id: "suppliers",   label: "🏪 Suppliers",       defaultOn: false },
  { id: "watemplates", label: "💬 WA Templates",    defaultOn: true  },
  { id: "guide",       label: "📋 Guide",           defaultOn: true  },
];
const DEFAULT_MEMBER_PERMS = MEMBER_TABS.reduce((o, t) => { o[t.id] = t.defaultOn; return o; }, {});

// Granular per-action permissions. Each member has "perms" at tab level PLUS
// "actions" for who can see/edit/delete what.
const PERM_ACTIONS = [
  { id: "salesViewAll",    label: "🔑 See all sales (not just own)", defaultOn: false },
  { id: "salesEditAll",    label: "🔑 Edit all sales",                defaultOn: false },
  { id: "salesDelete",     label: "🔑 Delete sales",                  defaultOn: false },
  { id: "customersViewAll",label: "👤 See all customers",             defaultOn: false },
  { id: "tasksViewAll",    label: "✅ See all tasks",                  defaultOn: false },
  { id: "tasksEditAll",    label: "✅ Edit all tasks",                 defaultOn: false },
  { id: "adobeEdit",       label: "🎨 Edit Adobe renewals",           defaultOn: true  },
  { id: "stockEdit",       label: "📦 Edit stock",                    defaultOn: true  },
  { id: "approveProofs",   label: "📎 Approve/reject payment proofs", defaultOn: false },
  { id: "canRefund",       label: "↩️ Issue refunds",                  defaultOn: false },
  { id: "manageSuppliers", label: "🏪 Manage suppliers (debit/credit)", defaultOn: false },
  { id: "adobeTracker",    label: "🎯 Adobe Tracker (accounts/rentals)", defaultOn: false },
  { id: "liTracker",       label: "💼 LinkedIn Tracker (subscriptions)", defaultOn: false },
  { id: "saleIntake",      label: "🧾 Sale Intake (AI extraction)",     defaultOn: false },
  { id: "viewCommissionAll", label: "💰 See all team's commissions",   defaultOn: false },
];
const DEFAULT_MEMBER_ACTIONS = PERM_ACTIONS.reduce((o, a) => { o[a.id] = a.defaultOn; return o; }, {});

const DEFAULT_WA_TEMPLATES = [
  { id: 1, name: "🎉 Welcome", text: "Hi {customer}! 🎉\n\nWelcome to ProSkill Digital Agency! Your {service} subscription has been activated successfully.\n\nIf you need any help or have questions, we're here for you 24/7.\n\nBest regards,\n_ProSkill Team_" },
  { id: 2, name: "⏰ Renewal Reminder", text: "Hi {customer},\n\nYour *{service}* subscription renews on {renewDate} (in {days} days).\n\n💰 Amount: {price} {currency}\n\nWould you like to proceed with the renewal?\n\n_ProSkill Digital Agency_" },
  { id: 3, name: "💳 Payment Request", text: "Hi {customer},\n\nPlease complete your payment for *{service}*:\n\n💰 Amount: {price} {currency}\n\nPayment methods:\n• Bank Transfer\n• Vodafone Cash: 01270935507\n• InstaPay\n\nReply with payment proof when done. Thank you!\n\n_ProSkill Digital Agency_" },
  { id: 4, name: "🚨 Overdue Notice", text: "Hi {customer},\n\nYour *{service}* subscription has expired.\n\nTo avoid service interruption, please renew as soon as possible:\n💰 {price} {currency}\n\nNeed assistance? Reply to this message.\n\n_ProSkill Digital Agency_" },
  { id: 5, name: "⭐ Review Request", text: "Hi {customer}! 😊\n\nThank you for choosing ProSkill! How was your experience with *{service}*?\n\nWe'd love your feedback — reply with a rating from 1 to 5 stars ⭐\n\nYour opinion helps us improve!\n\n_ProSkill Team_" },
];

// ═══════════════════════════════════════════════════════════════════
// 🎨 THEME SYSTEM (mobile-first with generous sizing)
// ═══════════════════════════════════════════════════════════════════
function makeTheme(dark, isMobile) {
  const bg = dark ? "#0f172a" : "#f5f7f9";
  const cardBg = dark ? "#1e293b" : "#ffffff";
  const cardBg2 = dark ? "#0f172a" : "#f5f7f9";
  const text = dark ? "#e2e8f0" : "#1a2e44";
  const textMuted = dark ? "#94a3b8" : "#64748b";
  const border = dark ? "#334155" : "#e8ebe9";
  const primary = "#2a9d8f";
  const primaryDark = "#1a2e44";
  const danger = "#dc2626";
  const warning = "#f59e0b";
  const success = "#16a34a";

  // Font sizes — mobile first, but readable on desktop too
  const fs = {
    xs:   isMobile ? 11 : 9,   // smallest labels
    sm:   isMobile ? 12 : 10,  // secondary text
    base: isMobile ? 14 : 11,  // body text
    md:   isMobile ? 15 : 12,  // emphasized
    lg:   isMobile ? 17 : 13,  // tab titles, card headers
    xl:   isMobile ? 20 : 15,  // page headings
    xxl:  isMobile ? 26 : 20,  // big numbers
    xxxl: isMobile ? 32 : 24,  // hero numbers
  };

  // Spacing — more generous on mobile
  const sp = {
    xs:  isMobile ? 6 : 4,
    sm:  isMobile ? 8 : 6,
    md:  isMobile ? 12 : 8,
    lg:  isMobile ? 16 : 12,
    xl:  isMobile ? 20 : 16,
    xxl: isMobile ? 28 : 20,
  };

  // Tap targets — MUST be bigger on mobile
  const tapH = isMobile ? 44 : 32;
  const btnPad = isMobile ? "10px 16px" : "6px 12px";
  const inputH = isMobile ? 44 : 32;

  return {
    dark, isMobile, bg, cardBg, cardBg2, text, textMuted, border,
    primary, primaryDark, danger, warning, success, fs, sp, tapH, btnPad, inputH,

    // Reusable style fragments
    card: {
      background: cardBg,
      borderRadius: 12,
      padding: isMobile ? 14 : 12,
      boxShadow: dark ? "none" : "0 1px 3px rgba(0,0,0,0.06)",
      border: "1px solid " + border,
    },
    cardCompact: {
      background: cardBg,
      borderRadius: 10,
      padding: isMobile ? 10 : 8,
      boxShadow: dark ? "none" : "0 1px 2px rgba(0,0,0,0.04)",
      border: "1px solid " + border,
    },
    btnPrimary: {
      background: primary,
      color: "#fff",
      border: "none",
      borderRadius: 8,
      padding: btnPad,
      cursor: "pointer",
      fontWeight: 600,
      fontSize: fs.base,
      minHeight: tapH,
      whiteSpace: "nowrap",
      WebkitTapHighlightColor: "transparent",
      transition: "opacity 0.15s, transform 0.1s",
    },
    btnDanger: {
      background: danger,
      color: "#fff",
      border: "none",
      borderRadius: 8,
      padding: btnPad,
      cursor: "pointer",
      fontWeight: 600,
      fontSize: fs.base,
      minHeight: tapH,
      whiteSpace: "nowrap",
      WebkitTapHighlightColor: "transparent",
      transition: "opacity 0.15s, transform 0.1s",
    },
    btnGhost: {
      background: "transparent",
      color: primary,
      border: "1px solid " + primary,
      borderRadius: 8,
      padding: btnPad,
      cursor: "pointer",
      fontWeight: 600,
      fontSize: fs.base,
      minHeight: tapH,
      whiteSpace: "nowrap",
      WebkitTapHighlightColor: "transparent",
      transition: "opacity 0.15s, transform 0.1s",
    },
    btnWA: {
      background: "#25D366",
      color: "#fff",
      border: "none",
      borderRadius: 8,
      padding: btnPad,
      cursor: "pointer",
      fontWeight: 600,
      fontSize: fs.base,
      minHeight: tapH,
      textDecoration: "none",
      whiteSpace: "nowrap",
      display: "inline-flex",
      alignItems: "center",
      gap: 4,
    },
    input: {
      border: "1px solid " + (dark ? "#475569" : "#d1d9e0"),
      borderRadius: 8,
      padding: isMobile ? "10px 12px" : "6px 10px",
      fontSize: fs.base,
      minHeight: inputH,
      width: "100%",
      boxSizing: "border-box",
      outline: "none",
      background: dark ? "#334155" : "#fff",
      color: text,
      fontFamily: "inherit",
    },
    label: {
      display: "block",
      fontSize: fs.sm,
      fontWeight: 600,
      color: textMuted,
      marginBottom: 4,
    },
    badge: (done) => ({
      display: "inline-block",
      padding: isMobile ? "4px 10px" : "2px 8px",
      borderRadius: 20,
      fontSize: fs.sm,
      fontWeight: 700,
      background: done ? "#fef2f2" : "#e8f4f2",
      color: done ? danger : primary,
    }),
  };
}

// ═══════════════════════════════════════════════════════════════════
// 🛠️ HELPER FUNCTIONS
// ═══════════════════════════════════════════════════════════════════
// A refund is stored in the sale's own currency (refundAmount), while totals
// are in EGP (priceEGP). Convert it with the sale's own rate, priceEGP / price,
// so a $10 refund on a USD sale takes off its EGP value, not 10 pounds.
function refundEGP(a) {
  if (!a || !a.refunded) return 0;
  const gross = a.priceEGP || a.price || 0;
  const orig = Number(a.price) || 0;
  const rate = a.currency && a.currency !== "EGP" && orig > 0 ? gross / orig : 1;
  return Math.min(gross, Math.round((Number(a.refundAmount) || 0) * rate * 100) / 100);
}
// Revenue of a sale after its refund, in EGP. Used by the Overview and Reports alike.
function netRevEGP(a) {
  return Math.max(0, (a.priceEGP || a.price || 0) - refundEGP(a));
}
// The day a refund belongs to. Older refunds have no refundDate; fall back to
// refundedAt, then to the sale's date, so a date filter never drops them.
function refundDay(a) {
  return a.refundDate || (a.refundedAt || "").slice(0, 10) || a.soldDate || "";
}
function todayStr() {
  const t = new Date();
  return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0");
}
function dateToStr(d) {
  const t = new Date(d);
  return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0");
}
function addMonths(s, m) {
  const d = new Date(s);
  d.setMonth(d.getMonth() + m);
  return dateToStr(d);
}
function addDays(s, n) {
  const d = new Date(s);
  d.setDate(d.getDate() + n);
  return dateToStr(d);
}
function daysLeft(s) {
  if (!s) return 0;
  const n = new Date(); n.setHours(0, 0, 0, 0);
  return Math.ceil((new Date(s) - n) / 864e5);
}
// Parse plan strings like "1 m", "6m", "12 m", "temp" → number of months
function parsePlanMonths(s) {
  if (!s) return 1;
  const str = String(s).toLowerCase().trim();
  if (str === "temp" || str === "") return 1;
  const m = str.match(/(\d+)/);
  if (!m) return 1;
  return parseInt(m[1], 10);
}
function isAfterDate(a, b) {
  // returns true if a > b (both YYYY-MM-DD or Date)
  if (!a || !b) return false;
  return new Date(a).getTime() > new Date(b).getTime();
}
// Is this rental currently running? SINGLE SOURCE OF TRUTH.
// status alone is not enough: status is stamped at creation and never updated,
// so an "active" rental whose end date has passed must not count as running —
// otherwise it shows in BOTH the Active and History lists.
function isRentalRunning(r) {
  if (!r || r.status !== "active") return false;
  const d = getCustomerDaysLeft(r);
  return d == null ? false : d >= 0;
}
// Get the customer's actual days remaining.
// Prefer the imported value (col M) from Excel if it exists and we haven't drifted too far.
// Otherwise compute from the rental's endDate.
function getCustomerDaysLeft(rental) {
  if (!rental) return null;
  if (rental.importedDaysLeft != null && rental.importedAt) {
    // Use imported value, adjusted by days passed since import
    const importDate = new Date(rental.importedAt);
    importDate.setHours(0, 0, 0, 0);
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const daysPassed = Math.floor((now - importDate) / 864e5);
    return rental.importedDaysLeft - daysPassed;
  }
  // Fallback: calculate from endDate
  if (rental.endDate) return daysLeft(rental.endDate);
  return null;
}
// Compute subscription status for a sale.
// Manual override: a.maintenanceUntil = ISO date → "under_maintenance" until that date passes
// Automatic:
//   period === 0       → "one_time" (no recurring status)
//   period === -1      → "lifetime"
//   no renewDate       → "active"
//   daysLeft < 0       → "expired"
//   daysLeft <= 7      → "expiring_soon"
//   else               → "active"
function subStatus(a) {
  if (!a) return "unknown";
  if (a.refunded) return "refunded";
  if (a.maintenanceMode) return "under_maintenance";
  if (!a.done) return "pending";
  if (a.period === -1) return "lifetime";
  if (a.period === 0 || !a.renewDate) return "one_time";
  const d = daysLeft(a.renewDate);
  if (d < 0) return "expired";
  if (d <= 7) return "expiring_soon";
  return "active";
}
function statusLabel(s) {
  return ({
    active: "🟢 Active",
    expiring_soon: "🟠 Expires Soon",
    expired: "🔴 Expired",
    under_maintenance: "🟡 Under Maintenance",
    lifetime: "♾️ Lifetime",
    one_time: "⚪ One-time",
    pending: "⏳ Pending",
    refunded: "↩️ Refunded",
    unknown: "❓ Unknown",
  })[s] || "❓ Unknown";
}
function statusColor(s, t) {
  return ({
    active: t.success,
    expiring_soon: "#f97316",
    expired: t.danger,
    under_maintenance: t.warning,
    lifetime: "#8b5cf6",
    one_time: t.textMuted,
    pending: t.warning,
    refunded: t.warning,
    unknown: t.textMuted,
  })[s] || t.textMuted;
}
function formatDate(s) {
  if (!s) return "";
  const d = new Date(s);
  return d.getDate() + " " + MONTHS_SHORT[d.getMonth()];
}
function getWeekRange(d) {
  const x = new Date(d);
  const day = x.getDay();
  const diff = day >= 6 ? day - 6 : day + 1;
  const s = new Date(x); s.setDate(x.getDate() - diff);
  const e = new Date(s); e.setDate(s.getDate() + 6);
  return { s: dateToStr(s), e: dateToStr(e) };
}
function getMonthRange(d) {
  const x = new Date(d);
  return {
    s: dateToStr(new Date(x.getFullYear(), x.getMonth(), 1)),
    e: dateToStr(new Date(x.getFullYear(), x.getMonth() + 1, 0)),
  };
}
function getDateRange(s, e) {
  const d = [];
  const a = new Date(s), b = new Date(e);
  while (a <= b) { d.push(dateToStr(a)); a.setDate(a.getDate() + 1); }
  return d;
}
// A row waiting in store_sale_inbox. Website orders are always USD. A WhatsApp
// sale recorded from chat (source "whatsapp") may be in EGP instead, and also
// brings its period and the day it was sold.
//
// cost is the cost of the WHOLE order, in the same currency as total. A
// website order carries the cost the store snapshotted when the order was
// placed (cost_usd = unit cost x quantity); it used to be dropped here, so
// every imported store sale landed with a cost of zero and its whole price
// counted as profit. A store order placed with no cost on the product still
// arrives as 0 and is typed in at review, as before.
function inboxMoney(row) {
  const wa = row.source === "whatsapp";
  const egp = wa && row.price_egp != null;
  const cost = Number(egp ? row.cost_egp : row.cost_usd);
  return {
    wa,
    currency: egp ? "EGP" : "USD",
    total: Number(egp ? row.price_egp : row.price_usd) || 0,
    cost: Number.isFinite(cost) && cost > 0 ? cost : 0,
  };
}
// The day an inbox row was really sold: what the owner stated for a WhatsApp
// sale, the day it was paid for a website order. An order imported weeks later
// used to be dated the day it was approved, which put it in the wrong month and
// pushed its renewal back by the same weeks. null = unknown, dated on approval.
function inboxSoldDate(row) {
  if (row.source === "whatsapp") return row.sold_on ? String(row.sold_on).slice(0, 10) : null;
  const paid = row.paid_at ? new Date(row.paid_at) : null;
  return paid && !isNaN(paid.getTime()) ? dateToStr(paid) : null;
}
function toEgp(amt, cur) {
  return Math.round(amt * (RATES_TO_EGP[cur] || 1));
}
function waLink(phone, msg) {
  return "https://wa.me/" + (phone || "").replace(/[^0-9]/g, "") + "?text=" + encodeURIComponent(msg);
}
function copyToClipboard(t) {
  try { navigator.clipboard.writeText(t); return true; } catch { return false; }
}

// ═══════════════════════════════════════════════════════════════════
// 📥 EXPORT HELPERS
// ═══════════════════════════════════════════════════════════════════
function exportCSV(data, filename) {
  if (!data.length) { alert("No data to export"); return; }
  const keys = Object.keys(data[0]);
  const esc = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
  const csv = "\uFEFF" + [keys.join(","), ...data.map(r => keys.map(k => esc(r[k])).join(","))].join("\n");
  const b = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const u = URL.createObjectURL(b);
  const a = document.createElement("a");
  a.href = u; a.download = filename; a.click();
  URL.revokeObjectURL(u);
}

function exportExcel(data, filename, sheetName) {
  if (!data.length) { alert("No data to export"); return; }
  const keys = Object.keys(data[0]);
  const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const cellType = (v) => (typeof v === "number" && isFinite(v)) ? "Number" : "String";
  const header = keys.map(k => '<Cell ss:StyleID="h"><Data ss:Type="String">' + esc(k) + '</Data></Cell>').join("");
  const rows = data.map(r => "<Row>" + keys.map(k => {
    const v = r[k];
    return '<Cell><Data ss:Type="' + cellType(v) + '">' + esc(v) + '</Data></Cell>';
  }).join("") + "</Row>").join("");
  const xml = '<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Styles><Style ss:ID="h"><Font ss:Bold="1" ss:Color="#FFFFFF"/><Interior ss:Color="#2a9d8f" ss:Pattern="Solid"/></Style></Styles><Worksheet ss:Name="' + esc(sheetName || "Sheet1") + '"><Table><Row>' + header + "</Row>" + rows + "</Table></Worksheet></Workbook>";
  const b = new Blob([xml], { type: "application/vnd.ms-excel" });
  const u = URL.createObjectURL(b);
  const a = document.createElement("a");
  a.href = u; a.download = filename; a.click();
  URL.revokeObjectURL(u);
}

function exportPDF(title, data, filename) {
  if (!data.length) { alert("No data to export"); return; }
  const keys = Object.keys(data[0]);
  const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const w = window.open("", "_blank", "width=900,height=700");
  if (!w) { alert("Please allow popups to export PDF"); return; }
  const css = "body{font-family:'Inter',system-ui,sans-serif;color:#1a2e44;padding:32px;margin:0;background:#fff}.hdr{background:linear-gradient(135deg,#1a2e44,#2a9d8f);color:#fff;padding:18px 24px;border-radius:10px;margin-bottom:18px;display:flex;justify-content:space-between;align-items:center}.hdr h1{margin:0;font-size:20px;font-weight:800}.hdr p{margin:0;font-size:10px;letter-spacing:2px;opacity:0.85}.meta{font-size:11px;color:#64748b;margin-bottom:14px;display:flex;justify-content:space-between}table{width:100%;border-collapse:collapse;font-size:10px}th{background:#1a2e44;color:#fff;padding:8px 10px;text-align:left;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;font-size:9px}td{padding:7px 10px;border-bottom:1px solid #e8ebe9}tr:nth-child(even) td{background:#f9fafb}.footer{margin-top:20px;padding-top:12px;border-top:2px solid #2a9d8f;font-size:9px;color:#64748b;text-align:center}@media print{body{padding:12px}.hdr{border-radius:0}}";
  const html = '<!DOCTYPE html><html><head><title>' + esc(title) + '</title><style>' + css + '</style></head><body>' +
    '<div class="hdr"><div><h1>' + esc(title) + '</h1><p>PROSKILL DIGITAL AGENCY</p></div>' +
    '<div style="text-align:right"><p>Generated</p><p style="font-size:12px;font-weight:600;opacity:1">' + new Date().toLocaleDateString() + '</p></div></div>' +
    '<div class="meta"><span><strong>' + data.length + '</strong> record' + (data.length !== 1 ? "s" : "") + '</span><span>' + esc(title) + '</span></div>' +
    '<table><thead><tr>' + keys.map(k => '<th>' + esc(k) + '</th>').join("") + '</tr></thead>' +
    '<tbody>' + data.map(r => "<tr>" + keys.map(k => '<td>' + esc(r[k]) + '</td>').join("") + "</tr>").join("") + '</tbody></table>' +
    '<div class="footer">ProSkill Digital Agency &middot; ' + COMPANY.website + ' &middot; ' + COMPANY.email + '</div>' +
    '<script>window.onload=function(){setTimeout(function(){window.print();},300);}</script></body></html>';
  w.document.write(html);
  w.document.close();
}

// ═══════════════════════════════════════════════════════════════════
// 🧩 UI PRIMITIVES
// ═══════════════════════════════════════════════════════════════════

function CopyBtn({ text, label, theme }) {
  const [done, setDone] = useState(false);
  const t = theme;
  const handle = (e) => {
    e.stopPropagation();
    if (copyToClipboard(text)) {
      setDone(true);
      setTimeout(() => setDone(false), 1200);
    }
  };
  return (
    <button onClick={handle} title={"Copy " + (label || "")} style={{
      background: done ? t.success : (t.dark ? "#334155" : "#e8f4f2"),
      color: done ? "#fff" : t.primary,
      border: "none",
      borderRadius: 6,
      padding: t.isMobile ? "4px 10px" : "2px 8px",
      fontSize: t.fs.sm,
      cursor: "pointer",
      fontWeight: 600,
      flexShrink: 0,
      minHeight: t.isMobile ? 32 : 22,
    }}>{done ? "✓" : "Copy"}</button>
  );
}

function PassCell({ val, theme }) {
  const [show, setShow] = useState(false);
  const t = theme;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
      <span style={{ fontSize: t.fs.base, fontFamily: "monospace", color: t.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: t.isMobile ? 140 : 100 }}>
        {show ? val : "••••••••"}
      </span>
      <button onClick={(e) => { e.stopPropagation(); setShow(s => !s); }} style={{
        background: "none", border: "none", cursor: "pointer", fontSize: t.fs.md, padding: 0, flexShrink: 0, color: t.textMuted, minHeight: t.isMobile ? 32 : 22, minWidth: t.isMobile ? 32 : 22,
      }}>{show ? "🙈" : "👁"}</button>
      <CopyBtn text={val} label="password" theme={t} />
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════
// AdobeImportModal — parse Excel/CSV and seed Adobe Tracker
// ═══════════════════════════════════════════════════════════════════
function AdobeImportModal({ theme, isMobile, onClose, onImport }) {
  const t = theme;
  const [parsedRows, setParsedRows] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState("smart"); // smart | overwrite

  // Convert Excel serial date to YYYY-MM-DD
  const serialToDate = (serial) => {
    if (typeof serial !== "number" || !isFinite(serial)) return null;
    const ms = Math.round((serial - 25569) * 86400 * 1000);
    const d = new Date(ms);
    if (isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 10);
  };

  const toDateStr = (cell) => {
    if (cell == null || cell === "") return null;
    // A date cell has no time-of-day meaning — read the calendar date the user
    // sees. toISOString() would convert to UTC and shift back a day in UTC+X.
    if (cell instanceof Date) return isNaN(cell.getTime()) ? null : dateToStr(cell);
    if (typeof cell === "number") return serialToDate(cell);
    const s = String(cell).trim();
    if (!s) return null;
    const d = new Date(s);
    if (!isNaN(d.getTime())) return dateToStr(d);
    return null;
  };

  const onFile = async (file) => {
    if (!file) return;
    setLoading(true);
    setError("");
    setParsedRows(null);
    try {
      const buf = await file.arrayBuffer();
      const isCSV = file.name.toLowerCase().endsWith(".csv");
      let rowsArr = [];
      if (isCSV) {
        // CSV
        const txt = new TextDecoder().decode(buf);
        const lines = txt.split(/\r?\n/).filter(l => l.trim());
        if (lines.length < 2) throw new Error("File appears empty");
        rowsArr = lines.map(l => l.split(",").map(c => c.trim().replace(/^"|"$/g, "")));
      } else {
        // Excel via SheetJS CDN
        const XLSX = await import("https://cdn.jsdelivr.net/npm/xlsx@0.18.5/+esm");
        if (!XLSX || !XLSX.read) throw new Error("Excel library failed to load. Try CSV instead.");
        const wb = XLSX.read(buf, { type: "array", cellDates: true });
        const sheetName = wb.SheetNames[0];
        const sheet = wb.Sheets[sheetName];
        rowsArr = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, dateNF: "yyyy-mm-dd" });
      }
      if (rowsArr.length < 2) throw new Error("No data rows found");
      // Skip header (first row)
      const out = rowsArr.slice(1).map(r => ({
        email: String(r[0] || "").trim().toLowerCase(),
        passEmail: String(r[1] || "").trim(),
        passAdobe: String(r[2] || "").trim(),
        startDate: toDateStr(r[3]),          // col D — account start (creation)
        endDate: toDateStr(r[4]),            // col E — account end (supplier expiry, you extend this)
        soldTo: String(r[8] || "").trim(),   // col I — current customer
        orderNumber: String(r[9] || "").trim(), // col J
        leftForCustomer: r[12] != null ? r[12] : "", // col M — days left for customer (number)
        customerPlan: String(r[13] || "").trim(),    // col N — customer plan e.g. "1 m", "6 m"
      })).filter(r => r.email && r.email.includes("@"));
      if (out.length === 0) throw new Error("No valid rows (need at least an email column)");
      setParsedRows(out);
    } catch (e) {
      console.error("[Adobe Import] parse error:", e);
      setError(e.message || "Failed to parse file");
    }
    setLoading(false);
  };

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 999, padding: isMobile ? 0 : 20 }}>
      <div onClick={e => e.stopPropagation()} style={{
        background: t.cardBg, color: t.text,
        width: "100%", maxWidth: isMobile ? "100%" : 560,
        maxHeight: isMobile ? "100vh" : "85vh",
        height: isMobile ? "100vh" : "auto", overflow: "auto",
        borderRadius: isMobile ? 0 : 14, padding: isMobile ? 20 : 24,
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
          {isMobile && <button onClick={onClose} style={{ ...t.btnGhost, padding: "10px 14px", fontWeight: 700 }}>← Back</button>}
          <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1 }}>📤 Import Adobe Excel</h3>
          {!isMobile && <span onClick={onClose} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted }}>✕</span>}
        </div>

        <div style={{ fontSize: t.fs.sm, color: t.textMuted, marginBottom: 12, lineHeight: 1.5 }}>
          Expected columns (A→N):<br/>
          <strong>A:</strong> email · <strong>B:</strong> email pass · <strong>C:</strong> adobe pass · <strong>D:</strong> start date · <strong>E:</strong> end date · <strong>I:</strong> sold to · <strong>J:</strong> order # · <strong>N:</strong> plan
        </div>

        {!parsedRows && !loading && (
          <input
            type="file"
            accept=".xlsx,.xls,.csv"
            onChange={(e) => onFile(e.target.files && e.target.files[0])}
            style={{ ...t.input, padding: 10 }}
          />
        )}

        {loading && <div style={{ padding: 20, textAlign: "center", fontSize: t.fs.base }}>⏳ Parsing file...</div>}
        {error && <div style={{ background: t.dark ? "#450a0a" : "#fef2f2", color: t.danger, padding: 10, borderRadius: 6, marginTop: 10, fontSize: t.fs.sm }}>⚠️ {error}</div>}

        {parsedRows && !loading && (
          <div style={{ marginTop: 12 }}>
            <div style={{ ...t.card, padding: 12, marginBottom: 12 }}>
              <strong style={{ color: t.success }}>✓ {parsedRows.length} rows parsed successfully</strong>
              <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 8, marginBottom: 6 }}>Preview (first 3):</div>
              {parsedRows.slice(0, 3).map((r, i) => (
                <div key={i} style={{ fontSize: t.fs.xs, padding: 6, background: t.cardBg2, borderRadius: 4, marginTop: 4 }}>
                  <strong>{r.email}</strong>{r.soldTo && <span> → {r.soldTo}</span>}
                  <br/>
                  <span style={{ color: t.textMuted }}>{r.startDate || "?"} → {r.endDate || "?"} · {r.customerPlan || "—"}</span>
                </div>
              ))}
            </div>
            <div style={{ marginBottom: 12 }}>
              <label style={t.label}>Import mode:</label>
              <div style={{ display: "flex", gap: 8, flexDirection: isMobile ? "column" : "row" }}>
                <label style={{ flex: 1, display: "flex", gap: 6, alignItems: "center", padding: 10, background: mode === "smart" ? (t.dark ? "#0c2620" : "#e8f4f2") : t.cardBg2, borderRadius: 8, cursor: "pointer", border: "1px solid " + (mode === "smart" ? t.primary : t.border) }}>
                  <input type="radio" checked={mode === "smart"} onChange={() => setMode("smart")} />
                  <div>
                    <strong>Smart Merge</strong>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Add new, skip existing emails</div>
                  </div>
                </label>
                <label style={{ flex: 1, display: "flex", gap: 6, alignItems: "center", padding: 10, background: mode === "overwrite" ? (t.dark ? "#3f1d1d" : "#fee2e2") : t.cardBg2, borderRadius: 8, cursor: "pointer", border: "1px solid " + (mode === "overwrite" ? t.danger : t.border) }}>
                  <input type="radio" checked={mode === "overwrite"} onChange={() => setMode("overwrite")} />
                  <div>
                    <strong>Overwrite</strong>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Update existing passwords too</div>
                  </div>
                </label>
              </div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => { setParsedRows(null); setError(""); }} style={{ ...t.btnGhost, flex: 1 }}>↺ Different File</button>
              <button onClick={() => onImport(parsedRows, mode)} style={{ ...t.btnPrimary, flex: 2 }}>📥 Import {parsedRows.length} rows</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ExportMenu({ onCsv, onXlsx, onPdf, theme }) {
  const [open, setOpen] = useState(false);
  const t = theme;
  return (
    <div style={{ position: "relative", display: "inline-block" }}>
      <button onClick={() => setOpen(o => !o)} style={t.btnPrimary}>📥 Export ▾</button>
      {open && (<>
        <div onClick={() => setOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 40 }} />
        <div style={{
          position: "absolute", top: "100%", right: 0, marginTop: 4,
          background: t.cardBg, border: "1px solid " + t.border,
          borderRadius: 10, boxShadow: "0 8px 24px rgba(0,0,0,0.15)",
          zIndex: 50, minWidth: t.isMobile ? 180 : 150, overflow: "hidden",
        }}>
          <div onClick={() => { onPdf(); setOpen(false); }} style={{ padding: t.isMobile ? "12px 14px" : "8px 12px", cursor: "pointer", fontSize: t.fs.base, color: t.text, borderBottom: "1px solid " + t.border }}>📄 PDF</div>
          <div onClick={() => { onXlsx(); setOpen(false); }} style={{ padding: t.isMobile ? "12px 14px" : "8px 12px", cursor: "pointer", fontSize: t.fs.base, color: t.text, borderBottom: "1px solid " + t.border }}>📊 Excel</div>
          <div onClick={() => { onCsv(); setOpen(false); }} style={{ padding: t.isMobile ? "12px 14px" : "8px 12px", cursor: "pointer", fontSize: t.fs.base, color: t.text }}>📋 CSV</div>
        </div>
      </>)}
    </div>
  );
}

function Chart({ data, height, color, theme }) {
  const t = theme;
  const h = height || (t.isMobile ? 120 : 100);
  if (!data || !data.length) return <p style={{ fontSize: t.fs.sm, color: t.textMuted, textAlign: "center", padding: 12 }}>No data</p>;
  const mx = Math.max(1, ...data.map(d => d.rev));
  return (
    <div style={{ display: "flex", alignItems: "flex-end", gap: 3, height: h, overflowX: "auto", paddingBottom: 2 }}>
      {data.map((d, i) => {
        const bh = mx > 0 ? (d.rev / mx) * (h - 28) : 0;
        return (
          <div key={i} style={{ flex: "1 0 " + (t.isMobile ? 22 : 18) + "px", maxWidth: 40, display: "flex", flexDirection: "column", alignItems: "center", gap: 2 }}>
            <span style={{ fontSize: t.fs.xs, color: t.textMuted, minHeight: 10 }}>{d.rev > 0 ? d.rev : ""}</span>
            <div style={{ width: "100%", height: Math.max(3, bh), background: d.count > 0 ? (color || t.primary) : (t.dark ? "#334155" : "#e2e8f0"), borderRadius: "3px 3px 0 0" }} />
            <span style={{ fontSize: t.fs.xs, color: t.textMuted }}>{d.label}</span>
          </div>
        );
      })}
    </div>
  );
}

let saveTimer = null;
let saveInFlight = false;
let pendingData = null; // holds latest data waiting to save
// Failed-save backoff. A failed save used to retry every 200 ms, forever, each
// attempt a ~435 KB upload (plus a second ~435 KB INSERT). When the database
// slowed down, that loop alone was enough to keep it down. Now each failure
// doubles the wait: 5s, 10s, 20s, 40s, then once a minute.
let saveFailures = 0;
let retryTimer = null;
let kickSave = null; // the latest doSave, so a retry or a tap reuses one save path
const retryDelay = () => Math.min(60000, 5000 * 2 ** Math.max(0, saveFailures - 1));

// END OF DROP 1
// Foundation complete — next drop: main App component, state, auth screens

// ═══════════════════════════════════════════════════════════════════
// 🚀 MAIN APP COMPONENT
// ═══════════════════════════════════════════════════════════════════
export default function App() {
  const viewport = useViewport();
  const { isMobile } = viewport;

  // ─── AUTH STATE ───
  const [authStatus, setAuthStatus] = useState("loading"); // loading | login | app
  // Signed in, but neither the admin nor on the team. Such an account used to
  // get the whole workspace with admin rights (isAdmin was simply "not a member").
  const [accessDenied, setAccessDenied] = useState(false);
  const [authEmail, setAuthEmail] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authError, setAuthError] = useState("");
  const [authLoading, setAuthLoading] = useState(false);
  const [currentUser, setCurrentUser] = useState(null);
  const [workspaceOwnerId, setWorkspaceOwnerId] = useState(null); // admin's user id (all workspace data lives under this)
  const [loaded, setLoaded] = useState(false);
  const [syncStatus, setSyncStatus] = useState("saved");

  // ─── APP DATA ───
  const [services, setServices] = useState(DEFAULT_SERVICES);
  const [sales, setSales] = useState([]);
  // ═══ DATA-LOSS GUARDS ═══
  // False until a load actually returned data (or confirmed there is none yet).
  const loadSucceededRef = useRef(false);
  // Last known-good collection sizes, used to catch a mass wipe before it saves.
  const lastGoodCountsRef = useRef(null);
  // True when this session's data came from the device backup, not the cloud.
  const restoredFromBackupRef = useRef(false);
  // True when a row WAS returned but its contents were not a usable workspace.
  const rejectedRecordRef = useRef(false);
  // Which day a snapshot was already taken for, so we write one per day.
  const snapshotDayRef = useRef(null);
  const [sConf, setSConf] = useState({});
  const [stockRows, setStockRows] = useState([]);
  const [guides, setGuides] = useState([]);
  const [checklist, setChecklist] = useState(DEFAULT_CHECKLIST);
  const [customers, setCustomers] = useState([]);
  const [logs, setLogs] = useState([]);
  const [comments, setComments] = useState({});
  const [expenses, setExpenses] = useState([]);
  const [suppliers, setSuppliers] = useState([]); // [{id, supplier, service, type:'debit'|'credit', amount, currency, note, done, date, createdBy}]
  const [tasks, setTasks] = useState([]);
  const [bundles, setBundles] = useState([]);
  const [feedback, setFeedback] = useState({});
  const [waTemplates, setWaTemplates] = useState(DEFAULT_WA_TEMPLATES);
  const [team, setTeam] = useState([]);
  const [dark, setDark] = useState(false);
  const [undoStack, setUndoStack] = useState([]);

  // Single gate for EVERY write to the cloud or the local backup.
  // Four different code paths can save; they must all ask the same question,
  // or one of them becomes the hole that erases the workspace.
  const canSaveNow = () => {
    if (!loadSucceededRef.current) {
      return { ok: false, reason: "The workspace never loaded, so this session holds no data.\nSaving is disabled so your cloud copy is not overwritten.\n\nReload the page and wait for your data to appear." };
    }
    // Data restored from this device's backup may be OLDER than what is in the
    // cloud — the local copy silently stops updating once storage fills up.
    // Pushing it would overwrite newer work, so it needs an explicit decision.
    if (restoredFromBackupRef.current) {
      return { ok: false, reason: "This session was restored from an offline copy on this device, which may be out of date.\n\nSaving is paused so it cannot overwrite newer data in the cloud.\nReload while online to load the real workspace." };
    }
    const prev = lastGoodCountsRef.current;
    if (prev) {
      const gone = [];
      if ((prev.sales || 0) >= 3 && sales.length === 0) gone.push("sales");
      if ((prev.customers || 0) >= 3 && customers.length === 0) gone.push("customers");
      if ((prev.stockRows || 0) >= 3 && stockRows.length === 0) gone.push("stock");
      if ((prev.team || 0) >= 3 && team.length === 0) gone.push("team");
      if (gone.length) {
        return { ok: false, reason: "Everything vanished from " + gone.join(", ") + " in this session.\nThat is never a normal edit, so saving is blocked.\n\nReload the page to restore from the cloud." };
      }
    }
    return { ok: true };
  };
  // Called only after a save is allowed through.
  const rememberGoodCounts = () => {
    lastGoodCountsRef.current = {
      sales: sales.length, customers: customers.length,
      stockRows: stockRows.length, team: team.length,
    };
  };

  // ─── UI STATE ───
  const [tab, setTab] = useState("dashboard");
  const [sideOpen, setSideOpen] = useState(!isMobile);
  const [showMoreMenu, setShowMoreMenu] = useState(false);

  // Sales UI
  const [salesFilter, setSalesFilter] = useState("all");
  const [salesPeriod, setSalesPeriod] = useState("today"); // today | week | month | year | all | custom
  const [adobeSearch, setAdobeSearch] = useState("");
  const [adobeFilter, setAdobeFilter] = useState("all"); // all | overdue | expired | due | upcoming | renewed
  const [adobeDateFrom, setAdobeDateFrom] = useState("");
  const [adobeDateTo, setAdobeDateTo] = useState("");
  // Renewals tab (all subscriptions, sorted by renewDate)
  const [renDueExpanded, setRenDueExpanded] = useState(false);
  const [renSearch, setRenSearch] = useState("");
  const [renFilter, setRenFilter] = useState("all"); // all | overdue | expired | due | upcoming | renewed
  const [renSort, setRenSort] = useState("days"); // days | name | renewDate
  const [renProduct, setRenProduct] = useState("all");
  const [renDateFrom, setRenDateFrom] = useState("");
  const [renDateTo, setRenDateTo] = useState("");
  const [adobeSort, setAdobeSort] = useState("days"); // days | name | renewDate
  const [editSale, setEditSale] = useState(null);
  const [newSale, setNewSale] = useState(null);
  const [selSale, setSelSale] = useState(null);
  const [search, setSearch] = useState("");
  const [dFrom, setDFrom] = useState("");
  const [dTo, setDTo] = useState("");
  const [salesFilterProd, setSalesFilterProd] = useState("all");
  const [salesFilterPhone, setSalesFilterPhone] = useState("");
  const [selBulk, setSelBulk] = useState([]);
  const [newCmt, setNewCmt] = useState("");

  // Service UI
  const [nSvcN, setNSvcN] = useState("");
  const [nSvcI, setNSvcI] = useState("📦");
  const [showIP, setShowIP] = useState(false);

  // Guide UI
  const [newGuide, setNewGuide] = useState(null);
  const [editGuide, setEditGuide] = useState(null);

  // Customer UI
  const [selCust, setSelCust] = useState(null);
  const [custSearch, setCustSearch] = useState("");
  const [custFilterStatus, setCustFilterStatus] = useState("all");

  // Reports UI
  const [repTab, setRepTab] = useState("all");
  // Advanced report filters
  const [repDateFrom, setRepDateFrom] = useState("");
  const [repDateTo, setRepDateTo] = useState("");
  const [repProduct, setRepProduct] = useState("all");
  const [repSoldBy, setRepSoldBy] = useState("all");

  // Modals
  const [showFU, setShowFU] = useState(false);
  const [showNotif, setShowNotif] = useState(false);
  const [seenN, setSeenN] = useState([]);
  const [dismissedN, setDismissedN] = useState([]);
  const [invSale, setInvSale] = useState(null);
  const [newExp, setNewExp] = useState(null);
  const [proofModal, setProofModal] = useState(null);
  const [refundModal, setRefundModal] = useState(null);
  const [showBackup, setShowBackup] = useState(false);
  const [snapshots, setSnapshots] = useState(null);
  const [snapLoading, setSnapLoading] = useState(false);
  const [showTemplates, setShowTemplates] = useState(null);
  const [editTemplate, setEditTemplate] = useState(null);
  // ─── Adobe Tracker (internal DB, not Google Sheet) ───
  const [adobeAccounts, setAdobeAccounts] = useState([]); // [{id,email,passEmail,passAdobe,source,note,banned,createdAt,createdBy}]
  const [adobeRentals, setAdobeRentals] = useState([]); // [{id,accountId,saleId,customer,phone,startDate,endDate,planMonths,status,createdAt}]
  const [atSubTab, setAtSubTab] = useState("accounts"); // accounts | active | history
  // LinkedIn tracker filters
  const [liSearch, setLiSearch] = useState("");
  const [liFilter, setLiFilter] = useState("all"); // all | expiring | expired | active | onetime
  const [liFrom, setLiFrom] = useState("");
  const [liTo, setLiTo] = useState("");
  const [atAccountSearch, setAtAccountSearch] = useState("");
  const [atAccountFilter, setAtAccountFilter] = useState("all"); // all | available | rented | banned
  const [atActiveSearch, setAtActiveSearch] = useState("");
  const [atHistorySearch, setAtHistorySearch] = useState("");
  const [newAdobeAccount, setNewAdobeAccount] = useState(null);
  const [editAdobeAccount, setEditAdobeAccount] = useState(null);
  const [showAdobeImport, setShowAdobeImport] = useState(false);
  // Partial payment modal
  const [partialPayModal, setPartialPayModal] = useState(null);
  // ─── Sale Intake (Gemini AI extraction from WhatsApp screenshots) ───
  const [saleIntakes, setSaleIntakes] = useState([]); // Array of intake objects
  // Paid orders pushed here by the store. A plain table, NOT part of the
  // workspace blob — the store must never read-modify-write that, or a save
  // from this browser and one from the server would overwrite each other.
  const [storeInbox, setStoreInbox] = useState([]);
  const [storeInboxErr, setStoreInboxErr] = useState(null);
  const [storeBusy, setStoreBusy] = useState(null);
  const [storeClaimed, setStoreClaimed] = useState([]); // imported rows, to spot any that never got saved
  const [intakeSubTab, setIntakeSubTab] = useState("new"); // new | pending | history
  const [intakeMode, setIntakeMode] = useState("new_sale"); // new_sale | payment_on_existing
  const [intakeImages, setIntakeImages] = useState([]); // [{name, mimeType, base64, sha256}]
  const [intakeChat, setIntakeChat] = useState("");
  const [intakeAnalyzing, setIntakeAnalyzing] = useState(false);
  const [intakeError, setIntakeError] = useState("");
  const [reviewIntake, setReviewIntake] = useState(null);
  const approvingRef = useRef(false);
  // Signed URLs for intake images, keyed by storage path. Links are short-lived,
  // so they are fetched on demand when a review opens rather than stored.
  const [intakeImageUrls, setIntakeImageUrls] = useState({});
  const [newTask, setNewTask] = useState(null);
  const [editTask, setEditTask] = useState(null);
  const [newBundle, setNewBundle] = useState(null);
  const [newSupplier, setNewSupplier] = useState(null);
  const [editSupplier, setEditSupplier] = useState(null);
  const [supSearch, setSupSearch] = useState("");
  const [supFilter, setSupFilter] = useState("all"); // all | pending | done | debit | credit
  const [supSupplierFilter, setSupSupplierFilter] = useState("all");
  const [supDateFrom, setSupDateFrom] = useState("");
  const [supDateTo, setSupDateTo] = useState("");
  const [showRate, setShowRate] = useState(null);
  const [newMember, setNewMember] = useState(null);
  const [editMember, setEditMember] = useState(null);
  const [commissionPeriod, setCommissionPeriod] = useState("thisMonth");
  const [dPer, setDPer] = useState("wtd");
  const [dashboardYear, setDashboardYear] = useState(new Date().getFullYear());
  const [dashboardMonth, setDashboardMonth] = useState("all"); // "all" | "0".."11"
  const fileInputRef = useRef(null);

  // Stock UI
  const [stockSearch, setStockSearch] = useState("");
  const [stockView, setStockView] = useState("all");
  const [stockFilterProd, setStockFilterProd] = useState("all");
  const [stockEditId, setStockEditId] = useState(null);
  const [stockEditRow, setStockEditRow] = useState(null);
  const [stockShowAdd, setStockShowAdd] = useState(false);
  const [stockNewRow, setStockNewRow] = useState({ product: "", email: "", password: "", link: "", note: "" });

  const svcNames = useMemo(() => services.map(s => s.name), [services]);
  const svcIcon = useCallback((n) => { const f = services.find(s => s.name === n); return f ? f.icon : "📦"; }, [services]);

  // ═══ ROLE DETECTION ═══
  // Admin email match OR no member profile found = admin. Otherwise member.
  const memberProfile = useMemo(() => {
    if (!currentUser || !currentUser.email) return null;
    const emailLower = currentUser.email.toLowerCase();
    if (emailLower === ADMIN_EMAIL.toLowerCase()) return null;
    return team.find(m => (m.email || "").toLowerCase() === emailLower) || null;
  }, [currentUser, team]);
  // Admin is the admin EMAIL, not "anyone who isn't on the team".
  const isAdmin = !memberProfile && !!currentUser
    && (currentUser.email || "").toLowerCase() === ADMIN_EMAIL.toLowerCase();
  const memberId = memberProfile ? memberProfile.id : null;
  const memberPerms = memberProfile ? (memberProfile.permissions || DEFAULT_MEMBER_PERMS) : null;
  const memberActions = memberProfile ? (memberProfile.actions || DEFAULT_MEMBER_ACTIONS) : null;
  // Helper: check granular action permission
  const can = useCallback((action) => {
    if (isAdmin) return true;
    if (!memberActions) return false;
    return memberActions[action] === true;
  }, [isAdmin, memberActions]);
  const cU = currentUser ? {
    name: memberProfile ? memberProfile.name : currentUser.email,
    role: isAdmin ? "admin" : "member",
    email: currentUser.email,
  } : null;

  // ═══ THEME ═══
  const theme = useMemo(() => makeTheme(dark, isMobile), [dark, isMobile]);
  const t = theme;

  // ═══ INITIAL AUTH & LOAD ═══
  useEffect(() => {
    (async () => {
      try {
        const tok = localStorage.getItem("ps_t");
        const ref = localStorage.getItem("ps_r");
        if (tok) {
          sb.token = tok;
          const u = await sb.getUser();
          if (u) {
            await loadWorkspace(u);
            setCurrentUser(u);
            setAuthStatus("app");
            return;
          }
        }
        if (ref) {
          const res = await sb.refresh(ref);
          if (res.ok && sb.user) {
            await loadWorkspace(sb.user);
            setCurrentUser(sb.user);
            setAuthStatus("app");
            return;
          }
        }
      } catch (e) { /* fall through */ }
      setAuthStatus("login");
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Figure out which workspace to load:
  // - If user is admin (their email matches ADMIN_EMAIL) → load their own workspace
  // - If user is a member → we need to know the admin's user_id to load the shared workspace
  // For simplicity: admin's workspace is keyed by admin's user_id. Members' clients try loading
  // their own workspace first, then fall back to a pre-known admin workspace.
  // The cleanest approach: store adminUserId in localStorage when admin first logs in.
  // Load the workspace, retrying before giving up.
  // A single failed request is normal — an expired token right after a deploy,
  // a dropped connection, a cold start. Blocking the app on the first miss is
  // what turned a two-second hiccup into an empty screen.
  const loadWithRetry = async (fetchFn, label) => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const d = await fetchFn();
      if (d) return d;
      // A failed REQUEST (not an empty workspace) is worth retrying.
      if (sb.lastLoadOk) return null; // request succeeded, there is genuinely no row
      if (attempt < 3) {
        console.warn("[ProSkill] " + label + " attempt " + attempt + " failed — refreshing token and retrying…");
        try {
          const rt = localStorage.getItem("ps_r");
          if (rt) await sb.refresh(rt);
        } catch {}
        await new Promise(r => setTimeout(r, attempt * 800));
      }
    }
    return null;
  };

  const loadWorkspace = async (user) => {
    setLoaded(false);
    setAccessDenied(false);
    const userEmailLower = (user.email || "").toLowerCase();
    // A non-admin may only open the workspace if their email is on its team.
    const notOnTeam = (d) => !!d && !(Array.isArray(d.team)
      && d.team.some(m => (m.email || "").toLowerCase() === userEmailLower));
    const deny = () => {
      console.warn("[ProSkill] ⛔ " + userEmailLower + " is not on the team — no access.");
      setAccessDenied(true);
    };
    try {
      // Admin: use their own id as the workspace owner
      if ((user.email || "").toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
        setWorkspaceOwnerId(user.id);
        try { localStorage.setItem("ps_admin_id", user.id); } catch {}
        let d = await loadWithRetry(() => sb.loadData(user.id), "admin workspace");
        // Fallback to localStorage backup if cloud load failed/empty
        if (!d) {
          try {
            const backup = localStorage.getItem("ps_backup_" + user.id);
            if (backup) {
              const parsed = JSON.parse(backup);
              d = parsed.data;
              restoredFromBackupRef.current = true;
              console.warn("[ProSkill] ⚠️ Restored from device backup saved at", parsed.savedAt,
                "— this may be older than the cloud. Saving is paused.");
            }
          } catch {}
        }
        applyLoadedData(d);
        setLoaded(true);
        return;
      }
      // Member: find admin's workspace using the well-known ADMIN_EMAIL key (works across devices)
      const byEmail = await loadWithRetry(() => sb.loadAdminWorkspaceByEmail(ADMIN_EMAIL), "shared workspace");
      if (byEmail && byEmail.ownerId) {
        setWorkspaceOwnerId(byEmail.ownerId);
        try { localStorage.setItem("ps_admin_id", byEmail.ownerId); } catch {}
        // Read the owner's main row, not the email copy: the copy is written after
        // the main save, best-effort, and can lag behind it (it was 19 sales behind
        // on 7 Oct). A member saving a lagging copy would erase the newer sales.
        let d = await loadWithRetry(() => sb.loadData(byEmail.ownerId), "owner workspace");
        if (!d && byEmail.data) {
          // Main row unreadable: show the copy, but treat it like a device backup —
          // saving stays paused so a possibly-stale copy is never written back.
          d = byEmail.data;
          restoredFromBackupRef.current = true;
          console.warn("[ProSkill] ⚠️ Showing the shared copy — main workspace unreadable. Saving is paused.");
        }
        if (notOnTeam(d)) { deny(); return; }
        if (!d) {
          try {
            const backup = localStorage.getItem("ps_backup_" + byEmail.ownerId);
            if (backup) {
              const parsed = JSON.parse(backup);
              d = parsed.data;
              restoredFromBackupRef.current = true;
              console.warn("[ProSkill] ⚠️ Restored from device backup saved at", parsed.savedAt,
                "— this may be older than the cloud. Saving is paused.");
            }
          } catch {}
        }
        applyLoadedData(d);
        setLoaded(true);
        return;
      }
      // Legacy fallback: use admin's id from localStorage
      const adminId = localStorage.getItem("ps_admin_id");
      if (adminId) {
        setWorkspaceOwnerId(adminId);
        let d = await loadWithRetry(() => sb.loadData(adminId), "legacy workspace");
        if (notOnTeam(d)) { deny(); return; }
        if (!d) {
          try {
            const backup = localStorage.getItem("ps_backup_" + adminId);
            if (backup) {
              const parsed = JSON.parse(backup);
              d = parsed.data;
              restoredFromBackupRef.current = true;
              console.warn("[ProSkill] ⚠️ Restored from device backup saved at", parsed.savedAt,
                "— this may be older than the cloud. Saving is paused.");
            }
          } catch {}
        }
        applyLoadedData(d);
        setLoaded(true);
        return;
      }
      // Fallback used to open an empty workspace of their own. Only non-admins
      // reach here, and one who matches no workspace has no business in the app.
      deny();
      return;
    } catch (e) {
      console.error("[ProSkill] load threw:", e);
      setLoaded(true);
    }
    if (!loadSucceededRef.current) {
      // sb.lastLoadOk true means the request succeeded and there simply is no
      // workspace row yet — a first run. That must be allowed to save, otherwise
      // a new account could never store anything.
      if (sb.lastLoadOk && !rejectedRecordRef.current) {
        loadSucceededRef.current = true;
        console.log("[ProSkill] No workspace found — starting a fresh one.");
      } else {
        console.error("[ProSkill] ⛔ Workspace did not load after 3 attempts. Saving is disabled to protect your data.");
        setSyncStatus("error");
        // Offer the fix instead of describing it. Declining leaves the app in a
        // safe read-only state rather than a dead end.
        const again = confirm(
          "⚠️ Couldn't load your workspace after 3 tries.\n\n" +
          "Your data is safe in the cloud — this session just can't read it, " +
          "so saving is switched off to protect it.\n\n" +
          "Press OK to reload and try again."
        );
        if (again) { window.location.reload(); return; }
      }
    } else if (restoredFromBackupRef.current) {
      setSyncStatus("error");
      alert(
        "⚠️ Showing an offline copy from this device.\n\n" +
        "The cloud could not be reached, so what you see may be OUT OF DATE.\n" +
        "Saving is paused so it cannot overwrite newer data.\n\n" +
        "Reload once you are online to load the real workspace."
      );
    }
  };

  // A truthy object is not proof of a real load: an empty {} from a corrupted or
  // previously-blanked row would sail through and re-authorise saving emptiness.
  // Demand at least one recognisable collection.
  const looksLikeWorkspace = (d) => !!d && typeof d === "object" && [
    "sales", "customers", "services", "svcs", "stockRows", "team", "tasks", "sConf",
  ].some(k => Array.isArray(d[k]) || (k === "sConf" && d[k] && typeof d[k] === "object"));

  const applyLoadedData = (d) => {
    if (!d) return;
    if (!looksLikeWorkspace(d)) {
      // A row came back but its contents are unrecognisable. This must NOT be
      // confused with "no workspace yet" — that would authorise saving empty
      // state straight over whatever is actually in that row.
      rejectedRecordRef.current = true;
      console.error("[ProSkill] ⛔ Loaded record has no recognisable data — treating as a failed load.", d);
      return; // leaves loadSucceededRef false, so saving stays blocked
    }
    // Records that real data arrived. Without this, a failed load leaves the app
    // holding empty arrays — and the autosave below would write that emptiness
    // over both the cloud copy and the local backup.
    loadSucceededRef.current = true;
    if (d.services) setServices(d.services);
    else if (d.svcs) setServices(d.svcs);
    if (d.sales) setSales(d.sales);
    if (d.sConf) setSConf(d.sConf);
    if (d.stockRows) setStockRows(d.stockRows);
    if (d.guides) setGuides(d.guides);
    if (d.checklist) setChecklist(d.checklist);
    else if (d.cl) setChecklist(d.cl);
    if (d.customers) setCustomers(d.customers);
    else if (d.custs) setCustomers(d.custs);
    if (d.logs) setLogs(d.logs);
    if (typeof d.dark === "boolean") setDark(d.dark);
    else if (typeof d.dk === "boolean") setDark(d.dk);
    if (d.comments) setComments(d.comments);
    else if (d.cmts) setComments(d.cmts);
    if (d.expenses) setExpenses(d.expenses);
    else if (d.exps) setExpenses(d.exps);
    if (d.tasks) setTasks(d.tasks);
    if (d.bundles) setBundles(d.bundles);
    if (d.feedback) setFeedback(d.feedback);
    if (d.waTemplates) setWaTemplates(d.waTemplates);
    if (d.team) setTeam(d.team);
    if (d.dismissedN) setDismissedN(d.dismissedN);
    if (d.seenN) setSeenN(d.seenN);
    if (d.suppliers) setSuppliers(d.suppliers);
    if (d.adobeAccounts) setAdobeAccounts(d.adobeAccounts);
    if (d.adobeRentals) setAdobeRentals(d.adobeRentals);
    if (d.saleIntakes) setSaleIntakes(d.saleIntakes);
  };

  // ═══ AUTO-SAVE (with queue, retry, local backup) ═══
  useEffect(() => {
    if (!loaded || authStatus !== "app" || !workspaceOwnerId) return;

    const gate = canSaveNow();
    if (!gate.ok) {
      console.error("[ProSkill] ⛔ Save blocked:", gate.reason);
      // A retry queued before the block must not fire past it.
      clearTimeout(retryTimer);
      retryTimer = null;
      setSyncStatus("error");
      return;
    }
    rememberGoodCounts();

    const dataToSave = {
      services, sales, sConf, stockRows, guides, checklist, customers, logs,
      dark, comments, expenses, tasks, bundles, feedback, waTemplates, team,
      dismissedN, seenN, suppliers, adobeAccounts, adobeRentals, saleIntakes,
    };

    // Write to localStorage. Strip the heavy payloads first: a backup fat with
    // base64 blows the quota, the write starts failing, and the copy silently
    // freezes at an old date — which is how stale data gets promoted later.
    try {
      localStorage.setItem("ps_backup_" + workspaceOwnerId, JSON.stringify({
        data: sb.stripHeavyPayload(dataToSave),
        savedAt: new Date().toISOString(),
      }));
    } catch (e) {
      console.error("[ProSkill] ⚠️ Local backup write FAILED (storage full?):", e && e.name);
      // A stale backup is worse than none: it can be restored later and pushed
      // over newer cloud data. Drop it rather than leave a frozen copy behind.
      try { localStorage.removeItem("ps_backup_" + workspaceOwnerId); } catch {}
    }

    // 2. Queue latest data for cloud save
    pendingData = dataToSave;
    setSyncStatus("saving");

    // 3. One save routine for this render. Retries and the sync badge call the
    //    latest one through kickSave instead of keeping loops of their own.
    const scheduleRetry = () => {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => { retryTimer = null; if (kickSave) kickSave(); }, retryDelay());
    };
      const doSave = async () => {
        // Guard: only one save at a time, but ALWAYS process pendingData
        if (saveInFlight || !pendingData) return;
        saveInFlight = true;
        // Safety: force-reset the flag if something hangs. It must outlast a real
        // request (60 s timeout, plus a possible second call) — at 20 s it used to
        // fire mid-request and let two full saves run at once.
        const safetyReset = setTimeout(() => { saveInFlight = false; }, 130000);
        const snapshot = pendingData;
        pendingData = null;
        try {
          const r = await sb.saveData(workspaceOwnerId, snapshot, ADMIN_EMAIL);
          if (r.ok) {
            saveFailures = 0;
            clearTimeout(retryTimer);
            retryTimer = null;
            if (!pendingData) setSyncStatus("saved");
            // Once a day, keep a dated copy. Only after a confirmed save, so a
            // snapshot can never capture a state the cloud rejected.
            const today = todayStr();
            if (snapshotDayRef.current !== today) {
              snapshotDayRef.current = today;
              sb.writeSnapshot(workspaceOwnerId, "ws_" + workspaceOwnerId, snapshot)
                .catch(() => { snapshotDayRef.current = null; });
            }
          } else {
            saveFailures++;
            setSyncStatus("error");
            if (!pendingData) pendingData = snapshot;
          }
        } catch {
          saveFailures++;
          setSyncStatus("error");
          if (!pendingData) pendingData = snapshot;
        } finally {
          clearTimeout(safetyReset);
          saveInFlight = false;
          if (pendingData) {
            // After a success: newer edits arrived mid-save, send them now.
            // After a failure: wait — never hammer a database that is failing.
            if (saveFailures === 0) setTimeout(doSave, 200);
            else scheduleRetry();
          }
        }
      };
    kickSave = doSave;

    // While saves are failing, edits only update pendingData; the backoff timer
    // sends the latest state when it fires. Saving on every keystroke here would
    // undo the backoff.
    clearTimeout(saveTimer);
    if (saveFailures > 0) {
      setSyncStatus("error");
      if (!retryTimer) scheduleRetry();
      return;
    }
    // Debounce: wait 1s after last change before hitting cloud (faster feel)
    saveTimer = setTimeout(() => {
      // Even if a save is already in flight, trigger again shortly (it will early-exit if truly in flight)
      if (saveInFlight) {
        setTimeout(doSave, 500);
      } else {
        doSave();
      }
    }, 1000);
  }, [
    services, sales, sConf, stockRows, guides, checklist, customers, logs,
    dark, comments, expenses, tasks, bundles, feedback, waTemplates, team,
    dismissedN, seenN, suppliers, adobeAccounts, adobeRentals, saleIntakes,
    loaded, authStatus, workspaceOwnerId,
  ]);

  // Failed-save retries live in the autosave above (backoff via retryTimer).
  // A second loop here used to send saves of its own on top of that one.

  // Reset current tab if it becomes invalid for the member
  useEffect(() => {
    if (!isAdmin && memberPerms && tab && !memberPerms[tab === "sales_entry" ? "sales" : tab]) {
      // Find first allowed tab
      const allowed = Object.keys(memberPerms).find(k => memberPerms[k]);
      if (allowed) setTab(allowed === "sales" ? "sales_entry" : allowed);
    }
  }, [isAdmin, memberPerms, tab]);

  // Close sidebar by default on mobile
  useEffect(() => {
    if (isMobile) setSideOpen(false);
    else setSideOpen(true);
  }, [isMobile]);

  // ═══ ADD LOG ═══
  const addLog = (action) => {
    const entry = {
      id: Date.now() + Math.random(),
      user: cU ? cU.name : "System",
      action,
      time: new Date().toISOString(),
    };
    setLogs(p => [entry, ...p].slice(0, 300));
  };

  // ═══ AUTH HANDLERS ═══
  const handleSignUp = async () => {
    setAuthError("");
    if (!authEmail || !authPassword) { setAuthError("Email and password required"); return; }
    if (authPassword.length < 6) { setAuthError("Password must be at least 6 characters"); return; }
    setAuthLoading(true);
    const r = await sb.signUp(authEmail, authPassword);
    setAuthLoading(false);
    if (r.ok && sb.user) {
      setCurrentUser(sb.user);
      await loadWorkspace(sb.user);
      setAuthStatus("app");
    } else {
      const msg = (r.data && (r.data.error_description || r.data.msg || r.data.error)) || "Signup failed";
      if (msg.toLowerCase().includes("already")) setAuthError("Account exists. Please sign in.");
      else setAuthError(msg);
    }
  };

  const handleSignIn = async () => {
    setAuthError("");
    if (!authEmail || !authPassword) { setAuthError("Email and password required"); return; }
    setAuthLoading(true);
    const r = await sb.signIn(authEmail, authPassword);
    setAuthLoading(false);
    if (r.ok && sb.user) {
      setCurrentUser(sb.user);
      await loadWorkspace(sb.user);
      setAuthStatus("app");
    } else {
      const msg = (r.data && (r.data.error_description || r.data.msg || r.data.error)) || "Invalid credentials";
      setAuthError(msg);
    }
  };

  const handleSignOut = async () => {
    setAccessDenied(false);
    await sb.signOut();
    setCurrentUser(null);
    setWorkspaceOwnerId(null);
    setAuthStatus("login");
    setAuthEmail("");
    setAuthPassword("");
    setLoaded(false);
    setTab("dashboard");
  };

  // ═══════════════════════════════════════════════════════════════════
  // 🟨 LOADING SCREEN (rendered at end if authStatus === "loading")
  // ═══════════════════════════════════════════════════════════════════
  const renderLoading = () => (
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "center",
        height: "100vh", fontFamily: "'Inter',system-ui,sans-serif",
        background: "linear-gradient(135deg,#1a2e44,#2a9d8f)", color: "#fff",
      }}>
        <div style={{ textAlign: "center" }}>
          <div style={{
            width: 64, height: 64, borderRadius: 14,
            background: "rgba(255,255,255,0.2)",
            display: "flex", alignItems: "center", justifyContent: "center",
            fontWeight: 900, fontSize: 22, margin: "0 auto 16px",
          }}>PS</div>
          <div style={{ fontSize: 18, fontWeight: 700 }}>ProSkill</div>
          <div style={{ fontSize: 12, opacity: 0.7, marginTop: 8 }}>☁️ Connecting to cloud...</div>
        </div>
      </div>
  );

  // ═══════════════════════════════════════════════════════════════════
  // 🔐 LOGIN SCREEN (rendered at end if authStatus === "login")
  // ═══════════════════════════════════════════════════════════════════
  const renderLogin = () => (
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "center",
        minHeight: "100vh", fontFamily: "'Inter',system-ui,sans-serif",
        background: "linear-gradient(135deg,#1a2e44,#2a9d8f)", padding: 16,
      }}>
        <div style={{
          background: "#fff", borderRadius: 16,
          padding: isMobile ? 28 : 36,
          width: "100%", maxWidth: 420,
          textAlign: "center",
          boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
        }}>
          <div style={{
            width: 64, height: 64, borderRadius: 14, background: "#2a9d8f",
            display: "flex", alignItems: "center", justifyContent: "center",
            fontWeight: 800, fontSize: 22, color: "#fff",
            margin: "0 auto 14px",
          }}>PS</div>

          <h2 style={{ margin: "0 0 4px", fontSize: 26, color: "#1a2e44", fontWeight: 800 }}>ProSkill</h2>
          <p style={{ margin: "0 0 4px", fontSize: 12, color: "#2a9d8f", fontWeight: 700, letterSpacing: 3 }}>DIGITAL AGENCY</p>
          <p style={{ margin: "0 0 24px", fontSize: 12, color: "#94a3b8" }}>☁️ Cloud-powered · Works on any device</p>

          {authError && (
            <div style={{
              background: "#fef2f2", color: "#dc2626",
              padding: "12px 14px", borderRadius: 10,
              fontSize: 13, marginBottom: 14,
              textAlign: "left",
            }}>⚠️ {authError}</div>
          )}

          <div style={{ textAlign: "left", marginBottom: 14 }}>
            <label style={{ display: "block", fontSize: 12, fontWeight: 700, color: "#64748b", marginBottom: 6, textTransform: "uppercase", letterSpacing: 1 }}>Email</label>
            <input
              type="email"
              placeholder="you@example.com"
              value={authEmail}
              onChange={(e) => setAuthEmail(e.target.value)}
              style={{
                width: "100%", boxSizing: "border-box",
                padding: "14px 16px", fontSize: 16,
                border: "2px solid #e8ebe9", borderRadius: 10,
                outline: "none", color: "#1a2e44",
              }}
              onKeyDown={(e) => { if (e.key === "Enter") handleSignIn(); }}
            />
          </div>

          <div style={{ textAlign: "left", marginBottom: 20 }}>
            <label style={{ display: "block", fontSize: 12, fontWeight: 700, color: "#64748b", marginBottom: 6, textTransform: "uppercase", letterSpacing: 1 }}>Password</label>
            <input
              type="password"
              placeholder="••••••••"
              value={authPassword}
              onChange={(e) => setAuthPassword(e.target.value)}
              style={{
                width: "100%", boxSizing: "border-box",
                padding: "14px 16px", fontSize: 16,
                border: "2px solid #e8ebe9", borderRadius: 10,
                outline: "none", color: "#1a2e44",
              }}
              onKeyDown={(e) => { if (e.key === "Enter") handleSignIn(); }}
            />
          </div>

          <button
            onClick={handleSignIn}
            disabled={authLoading}
            style={{
              width: "100%", padding: "14px",
              background: "#2a9d8f", color: "#fff",
              border: "none", borderRadius: 10,
              fontSize: 16, fontWeight: 700,
              cursor: "pointer", opacity: authLoading ? 0.6 : 1,
              marginBottom: 10,
              minHeight: 50,
            }}
          >{authLoading ? "Signing in..." : "Sign In →"}</button>

          <p style={{ margin: "20px 0 0", fontSize: 11, color: "#94a3b8", lineHeight: 1.5 }}>
            🔒 This system is private.<br/>
            Team members: use the email &amp; password shared by your admin.<br/>
            No public signup — contact your admin to get access.
          </p>
        </div>
      </div>
  );

  // ═══════════════════════════════════════════════════════════════════
  // 🔧 BUSINESS LOGIC HANDLERS
  // ═══════════════════════════════════════════════════════════════════

  // ─── Validation ───
  const validateSale = (s) => {
    if (!s.customer || !s.customer.trim()) return "Customer name required";
    if (!s.price || s.price <= 0) return "Price must be greater than 0";
    return null;
  };

  // ─── Customer auto-create ───
  const ensureCustomer = (name, phone, email) => {
    if (!name) return;
    const nm = name.trim().toLowerCase();
    const ex = customers.find(c => c.name.toLowerCase() === nm);
    if (ex) {
      if ((phone && phone !== ex.phone) || (email && email !== ex.email)) {
        setCustomers(p => p.map(c => c.id === ex.id ? { ...c, phone: phone || c.phone, email: email || c.email } : c));
      }
      return;
    }
    setCustomers(p => [...p, {
      id: Date.now() + Math.random(),
      name: name.trim(),
      phone: phone || "",
      email: email || "",
      createdDate: todayStr(),
    }]);
  };

  // ─── Services ───
  const addService = () => {
    const n = nSvcN.trim();
    if (!n || svcNames.includes(n)) return;
    setServices(p => [...p, { name: n, icon: nSvcI }]);
    addLog("Added service: " + n);
    setNSvcN(""); setNSvcI("📦");
  };
  const addStoreServices = () => {
    const missing = missingStoreServices(services);
    if (missing.length === 0) return;
    setServices(p => [...p, ...missingStoreServices(p)]);
    addLog("Added " + missing.length + " store services");
  };
  const removeService = (n) => {
    // Its sales go with it, so say how many before asking.
    const cnt = sales.filter(a => a.service === n).length;
    if (!confirm("Delete service '" + n + "'?" + (cnt > 0 ? "\n\n⚠️ This also DELETES its " + cnt + " sale(s)." : ""))) return;
    setServices(p => p.filter(s => s.name !== n));
    setSales(p => p.filter(a => a.service !== n));
    addLog("Deleted service: " + n);
  };

  // ─── Money on a sale: SINGLE SOURCE OF TRUTH ───
  // Every screen must use these. Computing paid inline misses legacy sales that
  // were settled through the old proof-approval flow (proofStatus "approved"
  // with no partialPayments) — those would wrongly appear as still owing.
  const getPaidAmount = (sale) => {
    if (!sale) return 0;
    const partials = sale.partialPayments || [];
    if (partials.length > 0) return partials.reduce((s, p) => s + (p.amount || 0), 0);
    if (sale.proofStatus === "approved") return sale.price || 0;
    return 0;
  };
  const getRemainingAmount = (sale) => {
    if (!sale) return 0;
    return Math.max(0, (sale.price || 0) - getPaidAmount(sale));
  };
  // A sale is "open" when it's delivered, not refunded, and still owes money.
  const isOpenSale = (s) => !!s && s.done && !s.refunded && getRemainingAmount(s) > 0;

  // Vendor suggestions, pooled from everywhere a supplier name already exists.
  // Memoised: the datalists render inside modals, and rebuilding this from the
  // whole sales array on every keystroke would be wasteful.
  const vendorOptions = useMemo(() => [...new Set([
    ...suppliers.map(s => s.supplier),
    ...adobeAccounts.map(a => a.source),
    ...sales.map(s => s.vendor),
  ].filter(Boolean))].sort(), [suppliers, adobeAccounts, sales]);

  // ─── Stock linking ───
  // NOTE: there is deliberately no shared "findAvailableAccount" helper. Allocating
  // stock inside a loop must use a local claim set (see claimStock in addSale /
  // approveIntake), because stockRows state does not update between iterations —
  // a plain lookup hands the same account to two lines of the same service.
  const unlinkStockFromSale = (saleId) => {
    const sale = sales.find(s => s.id === saleId);
    if (!sale || !sale.linkedStockId) return;
    setStockRows(p => p.map(r => r.id === sale.linkedStockId ? { ...r, sold: false, linkedSaleId: null } : r));
    setSales(p => p.map(s => s.id === saleId ? { ...s, linkedStockId: null } : s));
    addLog("🔓 Unlinked account from " + sale.customer);
  };

  // ─── Sales CRUD ───
  const addSaleEntry = () => {
    if (!newSale) return;
    // Validate shared fields first
    if (!newSale.customer || !newSale.customer.trim()) { alert("Customer name required"); return; }
    // Gather all service lines (new format: `lines` array; fallback: single-service legacy)
    const lines = newSale.lines && newSale.lines.length > 0
      ? newSale.lines
      : [{
          service: newSale.service,
          period: newSale.period,
          price: newSale.price,
          costPrice: newSale.costPrice || 0,
          currency: newSale.currency || "EGP",
        }];
    // Validate each line
    for (let i = 0; i < lines.length; i++) {
      const L = lines[i];
      if (!L.service) { alert("Service #" + (i + 1) + ": pick a service"); return; }
      if (!L.price || L.price <= 0) { alert("Service #" + (i + 1) + " (" + L.service + "): price must be > 0"); return; }
    }
    // ═══ DUPLICATE DETECTION: same customer + same date + same amount (truly identical entries) ═══
    if (!newSale._dupConfirmed) {
      const custLower = newSale.customer.trim().toLowerCase();
      const soldD = newSale.soldDate || todayStr();
      const dupes = [];
      lines.forEach(L => {
        const existing = sales.find(a =>
          (a.customer || "").toLowerCase() === custLower
          && a.service === L.service
          && a.soldDate === soldD
          && Number(a.price) === Number(L.price)
          && (a.currency || "EGP") === (L.currency || "EGP")
        );
        if (existing) {
          dupes.push({
            service: L.service,
            existing,
            price: L.price,
            currency: L.currency || "EGP",
          });
        }
      });
      if (dupes.length > 0) {
        const msg = "⚠️ DUPLICATE ENTRY WARNING\n\n" +
          "An identical sale already exists for " + newSale.customer + ":\n\n" +
          dupes.map(d =>
            "• " + d.service + " · " + soldD + " · " + d.price + " " + d.currency
          ).join("\n") +
          "\n\nThis looks like a duplicate. Save anyway?\n(OK = save / Cancel = stop)";
        if (!confirm(msg)) {
          return;
        }
        setNewSale(p => ({ ...p, _dupConfirmed: true }));
      }
    }
    // Auto-assign for members
    const effectiveAssignedTo = isAdmin ? (newSale.assignedTo || null) : memberId;
    const soldDate = newSale.soldDate || todayStr();
    // Shared transaction ID so renewing one can hint at related ones
    const transactionId = Date.now();
    const created = [];
    // stockRows state does not update mid-loop, so two lines of the same service
    // would otherwise both be handed the same account. Track claims locally.
    const claimedStockIds = new Set();
    const claimStock = (product) => {
      const row = stockRows.find(r => r.product === product && !r.sold && !claimedStockIds.has(r.id));
      if (row) claimedStockIds.add(row.id);
      return row;
    };
    lines.forEach((L, idx) => {
      const rD = L.period > 0
        ? addMonths(soldDate, L.period)
        : L.period === -1 ? "2099-12-31" : soldDate;
      const pe = toEgp(L.price, L.currency || "EGP");
      const ce = toEgp(L.costPrice || 0, L.currency || "EGP");
      const available = claimStock(L.service);
      const saleId = transactionId + idx; // unique per line
      const entry = {
        id: saleId,
        service: L.service,
        customer: newSale.customer,
        customerPhone: newSale.customerPhone || "",
        customerEmail: newSale.customerEmail || "",
        period: L.period,
        price: L.price,
        costPrice: L.costPrice || 0,
        currency: L.currency || "EGP",
        notes: newSale.notes || "",
        vendor: (newSale.vendor || "").trim() || null,
        soldDate,
        done: false,
        followUp: false,
        renewDate: rD,
        checklist: checklist.map(c => ({ label: c, checked: false })),
        soldBy: cU ? cU.name : "?",
        assignedTo: effectiveAssignedTo,
        createdDate: todayStr(),
        priceEGP: pe, costEGP: ce,
        paymentProof: null, proofStatus: "none",
        linkedStockId: available ? available.id : null,
        transactionId: lines.length > 1 ? transactionId : null,
        adobeAccountId: L.service === "Adobe" && L.adobeAccountId ? L.adobeAccountId : null,
      };
      if (available) {
        setStockRows(p => p.map(r => r.id === available.id ? { ...r, sold: true, linkedSaleId: saleId } : r));
      }
      // Create Adobe rental if linked
      if (L.service === "Adobe" && L.adobeAccountId && L.period > 0) {
        const rentalEnd = addMonths(soldDate, L.period);
        const rental = {
          id: Date.now() + Math.random() + created.length,
          accountId: L.adobeAccountId,
          saleId: saleId,
          customer: newSale.customer,
          phone: newSale.customerPhone || "",
          startDate: soldDate,
          endDate: rentalEnd,
          planMonths: L.period,
          status: "active",
          createdAt: new Date().toISOString(),
        };
        setAdobeRentals(p => [rental, ...p]);
        addLog("🎯 Adobe rental created for " + newSale.customer + " (" + L.period + "m)");
      }
      created.push(entry);
    });
    ensureCustomer(newSale.customer, newSale.customerPhone, newSale.customerEmail);
    setSales(p => [...created, ...p]);
    if (created.length === 1) {
      addLog("Sale: " + created[0].customer + " " + created[0].service);
    } else {
      addLog("📦 Multi-service sale (" + created.length + " items): " + newSale.customer + " — " + created.map(x => x.service).join(", "));
    }
    setNewSale(null);
  };

  const canEditSale = (s) => {
    if (isAdmin) return true;
    if (can("salesEditAll")) return true;
    return s.assignedTo === memberId;
  };
  const canDeleteSale = () => isAdmin || can("salesDelete");

  const toggleDone = (id) => {
    const a = sales.find(x => x.id === id);
    if (!a || !canEditSale(a)) return;
    setSales(p => p.map(x => x.id === id ? { ...x, done: !x.done } : x));
    addLog((!a.done ? "✓ Done" : "↩ Undo") + ": " + a.customer);
  };

  const toggleFollow = (id) => {
    const a = sales.find(x => x.id === id);
    if (!a || !canEditSale(a)) return;
    setSales(p => p.map(x => x.id === id ? { ...x, followUp: !x.followUp } : x));
  };

  const deleteSale = (id) => {
    if (!canDeleteSale()) { alert("Only admins can delete sales."); return; }
    const a = sales.find(x => x.id === id);
    if (!confirm("Delete this sale? (Can be undone via Ctrl+Z)")) return;
    if (a) {
      setUndoStack(p => [...p, a].slice(-20));
      if (a.linkedStockId) setStockRows(p => p.map(r => r.id === a.linkedStockId ? { ...r, sold: false, linkedSaleId: null } : r));
    }
    setSales(p => p.filter(x => x.id !== id));
    if (selSale && selSale.id === id) setSelSale(null);
    if (a) addLog("🗑 Deleted: " + a.customer);
  };

  const updateChecklist = (id, idx) => {
    const a = sales.find(x => x.id === id);
    if (!a || !canEditSale(a)) return;
    setSales(p => p.map(x => {
      if (x.id !== id) return x;
      const nc = x.checklist.map((item, i) => i === idx ? { ...item, checked: !item.checked } : item);
      const item = x.checklist[idx];
      if (item && item.label.toLowerCase().includes("payment") && !item.checked) {
        addLog("💳 Payment confirmed: " + x.customer);
      }
      return { ...x, checklist: nc };
    }));
  };

  const saveEditSale = () => {
    if (!editSale) return;
    if (!canEditSale(editSale)) { alert("You can't edit this sale."); return; }
    const err = validateSale(editSale);
    if (err) { alert(err); return; }
    const rD = editSale.period > 0
      ? addMonths(editSale.soldDate || editSale.createdDate, editSale.period)
      : editSale.period === -1 ? "2099-12-31" : editSale.soldDate || editSale.createdDate;
    const pe = toEgp(editSale.price, editSale.currency || "EGP");
    const ce = toEgp(editSale.costPrice || 0, editSale.currency || "EGP");
    ensureCustomer(editSale.customer, editSale.customerPhone, editSale.customerEmail);
    setSales(p => p.map(a => a.id === editSale.id ? { ...editSale, renewDate: rD, priceEGP: pe, costEGP: ce } : a));
    setEditSale(null);
    addLog("✎ Edited: " + editSale.customer);
  };

  // ─── Close a renewal without the Renew form ───
  // "Mark renewed" is for a renewal that is already recorded (or was done outside
  // the app). It creates NO sale, so it is flagged renewedManually — that flag is
  // what allows undoing it later, and it keeps it apart from a Renew-button
  // renewal, whose follow-on sale would be orphaned by an undo.
  const markRenewedOnly = (a) => {
    if (!canEditSale(a)) return;
    if (!confirm("Mark " + a.customer + " (" + a.service + ") as renewed?\n\n"
      + "This does NOT create a new sale or add any revenue.\n"
      + "Use it only if the renewal sale is already recorded, or you renewed it outside the app.")) return;
    setSales(p => p.map(x => x.id === a.id
      ? { ...x, renewedAt: new Date().toISOString(), renewedBy: cU ? cU.name : "?", renewedManually: true,
          renewalDismissedAt: null, renewalDismissedBy: null, renewalDismissReason: null }
      : x));
    addLog("☑️ Marked renewed (no new sale): " + a.customer + " " + a.service);
  };
  // "Dismiss" = the customer is not renewing. It stops the reminders and alerts,
  // but it still counts AGAINST the renewal rate — a lost customer is a lost
  // renewal, and hiding it would make the rate look better than it is.
  const dismissRenewal = (a) => {
    if (!canEditSale(a)) return;
    const reason = prompt("Dismiss " + a.customer + " (" + a.service + ") — not renewing.\n\nReason (optional):", "");
    if (reason === null) return; // Cancel
    setSales(p => p.map(x => x.id === a.id
      ? { ...x, renewalDismissedAt: new Date().toISOString(), renewalDismissedBy: cU ? cU.name : "?",
          renewalDismissReason: reason.trim() || null }
      : x));
    addLog("🚫 Won't renew: " + a.customer + " " + a.service + (reason.trim() ? " — " + reason.trim() : ""));
  };
  // Undo only what these two buttons did. A Renew-button renewal is left alone.
  const undoRenewalClose = (a) => {
    if (!canEditSale(a)) return;
    setSales(p => p.map(x => {
      if (x.id !== a.id) return x;
      if (x.renewalDismissedAt) return { ...x, renewalDismissedAt: null, renewalDismissedBy: null, renewalDismissReason: null };
      if (x.renewedManually) return { ...x, renewedAt: null, renewedBy: null, renewedManually: false };
      return x;
    }));
    addLog("↺ Reopened renewal: " + a.customer + " " + a.service);
  };

  const renewSale = (s) => {
    // Stamp the old sale. Without this it stays "expired" forever: it keeps
    // showing in the trackers and keeps firing renewal alerts even though the
    // customer has already renewed. renewedAt is cleared if the new sale is
    // never actually saved (see the cancel path in the sale form).
    //
    // renewedManually is cleared: this renewal now has a real follow-on sale, so
    // the Undo button must not appear on it (undoing would orphan that sale).
    // The previous state is kept so Cancel can put back exactly what was there —
    // a sale already marked renewed must not be reopened by a cancelled form.
    const renewalPrev = {
      renewedAt: s.renewedAt || null,
      renewedBy: s.renewedBy || null,
      renewedManually: !!s.renewedManually,
    };
    setSales(p => p.map(x => x.id === s.id
      ? { ...x, renewedAt: new Date().toISOString(), renewedBy: cU ? cU.name : "?", renewedManually: false }
      : x));
    setNewSale({
      service: s.service,
      customer: s.customer,
      customerPhone: s.customerPhone,
      customerEmail: s.customerEmail,
      period: s.period,
      price: s.price,
      costPrice: s.costPrice || 0,
      currency: s.currency || "EGP",
      soldDate: todayStr(),
      notes: "Renewal",
      assignedTo: s.assignedTo || null,
      vendor: s.vendor || "",
      renewalOf: s.id,
      renewalPrev,
    });
    setTab("sales_entry");
  };

  const addComment = (saleId) => {
    if (!newCmt.trim()) return;
    const c = { user: cU ? cU.name : "?", text: newCmt.trim(), time: new Date().toISOString() };
    setComments(p => ({ ...p, [saleId]: [...(p[saleId] || []), c] }));
    setNewCmt("");
  };

  // ─── Payment proof ───
  const uploadProof = (saleId, file) => {
    if (!file) return;
    const ok = ["image/jpeg", "image/jpg", "image/png", "application/pdf"];
    if (!ok.includes(file.type)) { alert("Only JPG, PNG, or PDF allowed"); return; }
    if (file.size > 5 * 1024 * 1024) { alert("File too large (max 5MB)"); return; }
    const reader = new FileReader();
    reader.onload = (e) => {
      const proof = {
        data: e.target.result,
        name: file.name,
        type: file.type,
        size: file.size,
        uploadedBy: cU ? cU.name : "?",
        uploadedAt: new Date().toISOString(),
      };
      setSales(p => p.map(s => s.id === saleId ? { ...s, paymentProof: proof } : s));
      addLog("📎 Proof image uploaded: " + file.name);
    };
    reader.readAsDataURL(file);
  };
  // NEW: Submit a payment claim (amount + note, image optional).
  // This works without image upload so it stays fast to sync.
  const submitPaymentClaim = (saleId, amount, note) => {
    if (!amount || amount <= 0) { alert("Enter the amount received"); return; }
    const claim = {
      amount: Number(amount),
      note: (note || "").trim(),
      claimedBy: cU ? cU.name : "?",
      claimedByEmail: currentUser ? currentUser.email : "",
      claimedAt: new Date().toISOString(),
    };
    setSales(p => p.map(s => s.id === saleId ? { ...s, paymentClaim: claim, proofStatus: "claimed" } : s));
    const a = sales.find(x => x.id === saleId);
    if (a) addLog("💰 Payment claimed: " + a.customer + " — " + amount + " " + (a.currency || "EGP"));
  };
  const approveProof = (saleId) => {
    if (!isAdmin && !can("approveProofs")) { alert("You don't have permission to approve payments."); return; }
    setSales(p => p.map(s => s.id === saleId ? {
      ...s,
      proofStatus: "approved",
      approvedBy: cU ? cU.name : "?",
      approvedAt: new Date().toISOString(),
      // Auto-check the "Payment" checklist item
      checklist: (s.checklist || []).map(c =>
        c.label.toLowerCase().includes("payment") ? { ...c, checked: true } : c
      ),
    } : s));
    const a = sales.find(x => x.id === saleId);
    if (a) addLog("✅ Payment approved: " + a.customer);
  };
  const rejectProof = (saleId) => {
    if (!isAdmin && !can("approveProofs")) { alert("You don't have permission to reject payments."); return; }
    if (!confirm("Reject this payment claim?")) return;
    setSales(p => p.map(s => s.id === saleId ? {
      ...s,
      proofStatus: "rejected",
      rejectedBy: cU ? cU.name : "?",
      rejectedAt: new Date().toISOString(),
    } : s));
    const a = sales.find(x => x.id === saleId);
    if (a) addLog("❌ Payment rejected: " + a.customer);
  };
  const removeProof = (saleId) => {
    if (!isAdmin && !can("approveProofs")) { alert("You don't have permission to remove payments."); return; }
    if (!confirm("Reset payment claim?")) return;
    setSales(p => p.map(s => s.id === saleId ? {
      ...s,
      paymentProof: null,
      paymentClaim: null,
      proofStatus: "none",
      approvedBy: null, approvedAt: null,
      rejectedBy: null, rejectedAt: null,
    } : s));
  };

  // ─── Refund management ───
  const issueRefund = (saleId, refundAmount, isPartial) => {
    if (!isAdmin && !can("canRefund")) { alert("You don't have permission to issue refunds."); return; }
    const sale = sales.find(s => s.id === saleId);
    if (!sale) return;
    const amt = Number(refundAmount);
    if (!amt || amt <= 0) { alert("Enter a valid refund amount"); return; }
    if (amt > Number(sale.price)) { alert("Refund amount cannot exceed the original price (" + sale.price + " " + (sale.currency || "EGP") + ")"); return; }
    setSales(p => p.map(s => s.id === saleId ? {
      ...s,
      refunded: true,
      refundType: isPartial ? "partial" : "full",
      refundAmount: amt,
      refundDate: todayStr(),
      refundedBy: cU ? cU.name : "?",
      refundedAt: new Date().toISOString(),
    } : s));
    // A FULL refund ends the service, so any Adobe account tied to this sale must
    // go back to the pool — otherwise it stays locked to a refunded customer forever.
    // A partial refund leaves the subscription running, so the rental stays open.
    if (!isPartial) {
      let released = 0;
      setAdobeRentals(p => p.map(r => {
        if (r.saleId !== saleId || r.status !== "active") return r;
        released++;
        return {
          ...r,
          status: "completed",
          closedByRefund: true,
          closedAt: new Date().toISOString(),
        };
      }));
      if (released > 0) addLog("🎯 Adobe account released back to inventory (refund): " + sale.customer);
    }
    addLog("↩️ Refund " + (isPartial ? "(partial " + amt + ")" : "(full)") + ": " + sale.customer + " · " + sale.service);
  };

  const cancelRefund = (saleId) => {
    if (!isAdmin && !can("canRefund")) { alert("You don't have permission to manage refunds."); return; }
    if (!confirm("Cancel this refund? The sale will be marked as active again.")) return;
    const sale = sales.find(s => s.id === saleId);
    if (!sale) return;
    setSales(p => p.map(s => s.id === saleId ? {
      ...s,
      refunded: false,
      refundType: null,
      refundAmount: null,
      refundDate: null,
      refundedBy: null,
      refundedAt: null,
    } : s));
    // Reopen only rentals that THIS refund closed — never touch ones that were
    // completed for other reasons (period ended, manually closed).
    setAdobeRentals(p => p.map(r => {
      if (r.saleId !== saleId || !r.closedByRefund) return r;
      const { closedByRefund, closedAt, ...rest } = r;
      return { ...rest, status: "active" };
    }));
    addLog("↩️ Refund cancelled: " + sale.customer + " · " + sale.service);
  };

  // ─── Maintenance mode toggle ───
  const toggleMaintenance = (saleId) => {
    if (!isAdmin && !canEditSale(sales.find(s => s.id === saleId))) {
      alert("You don't have permission to toggle maintenance for this sale.");
      return;
    }
    const sale = sales.find(s => s.id === saleId);
    if (!sale) return;
    const newVal = !sale.maintenanceMode;
    setSales(p => p.map(s => s.id === saleId ? {
      ...s,
      maintenanceMode: newVal,
      maintenanceSetBy: newVal ? (cU ? cU.name : "?") : null,
      maintenanceSetAt: newVal ? new Date().toISOString() : null,
    } : s));
    addLog((newVal ? "🟡 Set under maintenance" : "✅ Maintenance cleared") + ": " + sale.customer + " · " + sale.service);
  };

  // ─── Supplier ledger management ───
  const addSupplierEntry = (entry) => {
    if (!isAdmin && !can("manageSuppliers")) { alert("You don't have permission to manage suppliers."); return; }
    if (!entry.supplier || !entry.supplier.trim()) { alert("Supplier name required"); return; }
    if (!entry.service || !entry.service.trim()) { alert("Service name required"); return; }
    if (!entry.amount || Number(entry.amount) <= 0) { alert("Amount must be > 0"); return; }
    const newEntry = {
      id: Date.now(),
      supplier: entry.supplier.trim(),
      service: entry.service.trim(),
      type: entry.type || "debit",
      amount: Number(entry.amount),
      currency: entry.currency || "EGP",
      note: (entry.note || "").trim(),
      done: !!entry.done,
      date: entry.date || todayStr(),
      createdBy: cU ? cU.name : "?",
      createdAt: new Date().toISOString(),
    };
    setSuppliers(p => [newEntry, ...p]);
    addLog("🏪 Supplier entry: " + newEntry.supplier + " · " + newEntry.service + " · " + (newEntry.type === "debit" ? "−" : "+") + newEntry.amount + " " + newEntry.currency);
  };
  const updateSupplierEntry = (id, changes) => {
    if (!isAdmin && !can("manageSuppliers")) { alert("You don't have permission to edit supplier entries."); return; }
    setSuppliers(p => p.map(e => e.id === id ? { ...e, ...changes, updatedAt: new Date().toISOString() } : e));
  };
  const deleteSupplierEntry = (id) => {
    if (!isAdmin && !can("manageSuppliers")) { alert("You don't have permission to delete supplier entries."); return; }
    if (!confirm("Delete this supplier entry?")) return;
    const e = suppliers.find(x => x.id === id);
    setSuppliers(p => p.filter(x => x.id !== id));
    if (e) addLog("🗑 Deleted supplier entry: " + e.supplier + " · " + e.service);
  };
  const toggleSupplierDone = (id) => {
    if (!isAdmin && !can("manageSuppliers")) { alert("You don't have permission."); return; }
    setSuppliers(p => p.map(e => e.id === id ? { ...e, done: !e.done } : e));
  };

  // ═══════════════════════════════════════════════════════════════════
  // 🧾 SALE INTAKE HELPERS (Gemini AI extraction)
  // ═══════════════════════════════════════════════════════════════════
  // Compute SHA-256 hash of image (base64) for dedup
  // SHA-256 of the raw file bytes. Hashing the File directly avoids a second
  // multi-megabyte pass over a base64 string.
  const hashFile = async (file) => {
    try {
      if (!crypto || !crypto.subtle) return null; // needs a secure context
      const buf = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
    } catch (e) {
      console.error("[Intake] hash error:", e);
      return null;
    }
  };
  // Read file → base64 string (without data:...;base64, prefix)
  const fileToBase64 = (file) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = r.result;
      const idx = s.indexOf(",");
      resolve(idx >= 0 ? s.slice(idx + 1) : s);
    };
    r.onerror = () => reject(new Error("Read failed"));
    r.readAsDataURL(file);
  });
  // Fallback only: used if the original File reference is somehow unavailable.
  const base64ToBlobFallback = (base64, mimeType) => {
    try {
      const bin = atob(base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Blob([bytes], { type: mimeType || "application/octet-stream" });
    } catch (e) {
      console.error("[Intake] base64→blob failed:", e);
      return null;
    }
  };
  // Add uploaded image to intake staging area
  const addIntakeImage = async (file) => {
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) { alert("Max image size: 4 MB (Gemini limit)"); return; }
    if (intakeImages.length >= 8) { alert("Max 8 images per intake"); return; }
    const base64 = await fileToBase64(file);
    const sha256 = await hashFile(file);
    // A null hash means hashing was unavailable — it must NOT be treated as a
    // value that matches other nulls, or the second image gets rejected as a dupe.
    if (sha256) {
      if (intakeImages.some(im => im.sha256 === sha256)) {
        alert("This image is already added (duplicate detected)");
        return;
      }
      const dupIntake = saleIntakes.find(it => (it.images || []).some(im => im.sha256 === sha256));
      if (dupIntake) {
        if (!confirm("⚠️ This exact image was used before in intake #" + dupIntake.id + " (" + dupIntake.status + "). Add anyway?")) return;
      }
    }
    setIntakeImages(p => [...p, {
      name: file.name,
      mimeType: file.type || "image/jpeg",
      size: file.size,
      base64,   // for Gemini only — never persisted
      file,     // uploaded to Storage as-is
      sha256,
    }]);
  };
  const removeIntakeImage = (idx) => {
    setIntakeImages(p => p.filter((_, i) => i !== idx));
  };
  // Build the catalog payload the Edge Function will send to Gemini
  const buildIntakeCatalog = () => {
    // Products = current services with pricing hints
    const products = services.map(s => ({
      id: "svc_" + s.name,
      name: s.name,
      price: s.priceEGP || s.price,
      currency: "EGP",
    }));
    // Recent customers (last 200 by activity)
    const custList = customers.slice(0, 200).map(c => ({
      id: "cust_" + c.id,
      name: c.name,
      phone: c.phone || null,
    }));
    // Open sales = delivered, not refunded, still owing money
    const openSales = sales.filter(isOpenSale).slice(0, 100).map(s => {
      const paid = getPaidAmount(s);
      return {
        id: "sale_" + s.id,
        customer: s.customer,
        service: s.service,
        total: s.price || 0,
        paid,
        remaining: getRemainingAmount(s),
        currency: s.currency || "EGP",
        date: s.soldDate || s.createdDate,
      };
    });
    return { products, customers: custList, open_sales: openSales };
  };
  // Call Supabase Edge Function
  const analyzeIntake = async () => {
    if (intakeImages.length === 0) { alert("Upload at least one image"); return; }
    if (!currentUser) { alert("Not signed in"); return; }
    setIntakeAnalyzing(true);
    setIntakeError("");
    try {
      const catalog = buildIntakeCatalog();
      const supabaseUrl = window.location.hostname === "localhost"
        ? "https://jsemibrimkacjbbsdozm.supabase.co"
        : "https://jsemibrimkacjbbsdozm.supabase.co";
      const url = supabaseUrl + "/functions/v1/gemini-intake";
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + (sb.token || SUPABASE_KEY),
        },
        body: JSON.stringify({
          images: intakeImages.map(im => ({ mimeType: im.mimeType, data: im.base64 })),
          chat: intakeChat,
          catalog,
        }),
      });
      const json = await resp.json();
      if (!resp.ok || !json.ok) {
        throw new Error(json.error || ("HTTP " + resp.status));
      }
      const intakeId = Date.now();
      // Upload images to private Storage. base64 stays in memory only — it is far
      // too large for the workspace JSON and would stall every sync.
      // Scope files by workspace owner so RLS can key off the folder name.
      const ownerScope = (() => {
        try { return localStorage.getItem("ps_admin_id") || (currentUser && currentUser.id) || "unknown"; }
        catch { return (currentUser && currentUser.id) || "unknown"; }
      })();
      const storedImages = await Promise.all(intakeImages.map(async (im, i) => {
        const ext = (im.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "");
        const path = ownerScope + "/" + intakeId + "/" + i + "-" + (im.sha256 || "x").slice(0, 8) + "." + ext;
        const blob = im.file || base64ToBlobFallback(im.base64, im.mimeType);
        const up = blob ? await sb.uploadFile(path, blob) : { ok: false, error: "no file data" };
        return {
          name: im.name,
          mimeType: im.mimeType,
          size: im.size,
          sha256: im.sha256,
          storagePath: up.ok ? path : null,
          uploadError: up.ok ? null : (up.error || "upload failed"),
        };
      }));
      const uploadFailures = storedImages.filter(im => !im.storagePath).length;
      if (uploadFailures > 0) {
        console.warn("[Intake] " + uploadFailures + " image(s) failed to upload to Storage");
      }
      // Save the intake as pending
      const intake = {
        id: intakeId,
        status: "pending",
        mode: intakeMode,
        images: storedImages,
        chat: intakeChat,
        extracted: json.extracted, // raw AI output
        fields: JSON.parse(JSON.stringify(json.extracted)), // editable copy
        model: json.model,
        tokensIn: json.tokens_in,
        tokensOut: json.tokens_out,
        thoughtsTokens: json.thoughts_tokens || 0,
        createdBy: cU ? cU.name : "?",
        createdAt: new Date().toISOString(),
        manualEdits: {}, // { fieldPath: reason }
      };
      setSaleIntakes(p => [intake, ...p]);
      // Clear staging
      setIntakeImages([]);
      setIntakeChat("");
      // Open review
      setReviewIntake(intake);
      addLog("🧾 Intake analyzed by AI (" + json.tokens_in + "→" + json.tokens_out + " tokens)"
        + (uploadFailures ? " · ⚠️ " + uploadFailures + " image upload(s) failed" : ""));
    } catch (e) {
      console.error("[Intake] analyze error:", e);
      setIntakeError(e.message || "Unknown error");
    }
    setIntakeAnalyzing(false);
  };
  // Approve intake → create sale/payment via normal path
  const approveIntake = (intake) => {
    if (!isAdmin && !can("saleIntake")) { alert("Permission denied"); return; }
    // Re-entrancy guard. A ref (not state) because a second click can fire
    // before React re-renders, leaving state stale and the guard useless.
    if (approvingRef.current) return;
    // Also refuse anything not currently pending (e.g. reopened after approval)
    const live = saleIntakes.find(i => i.id === intake.id);
    if (!live || live.status !== "pending") {
      alert("This intake was already " + (live ? live.status : "removed") + ". Nothing was created again.");
      setReviewIntake(null);
      return;
    }
    approvingRef.current = true;
    try {
      approveIntakeInner(intake);
    } finally {
      // Released on every path, including validation returns and thrown errors
      approvingRef.current = false;
    }
  };
  // ── Store sales inbox ─────────────────────────────────────────────────────
  const loadStoreInbox = useCallback(async () => {
    const r = await sb.req(
      "/rest/v1/store_sale_inbox?status=eq.pending&select=*&order=created_at.desc&limit=100"
    );
    if (!r.ok) {
      // 404 means the table isn't there yet — that is "not set up", not "broken".
      setStoreInboxErr(r.status === 404
        ? "Run store_sale_inbox.sql on this project first."
        : "Couldn't read the store inbox (" + r.status + ")");
      setStoreInbox([]);
      return;
    }
    setStoreInboxErr(null);
    setStoreInbox(Array.isArray(r.data) ? r.data : []);
    const c = await sb.req(
      "/rest/v1/store_sale_inbox?status=eq.approved&handled_at=gte." + LOST_IMPORTS_SINCE
        + "&select=*&order=handled_at.desc&limit=200"
    );
    if (c.ok) setStoreClaimed(Array.isArray(c.data) ? c.data : []);
  }, []);

  // Import marks the row approved first and the intake is saved with the
  // workspace a moment later. If the page closes in between, or another open tab
  // saves an older copy over it, the order is in neither list. These are those.
  const lostImports = storeClaimed.filter(row =>
    Date.now() - new Date(row.handled_at).getTime() > LOST_IMPORT_GRACE_MS
    && !saleIntakes.some(i => i.storeOrderNumber === row.order_number));

  useEffect(() => { if (tab === "saleIntake") loadStoreInbox(); }, [tab, loadStoreInbox]);

  // Turn one store order into a pending intake, then let the existing review
  // screen do the rest.
  const importStoreOrder = async (row, lost = false) => {
    if (storeBusy) return;
    setStoreBusy(row.order_number);
    try {
      if (lost) {
        // This page may simply be older than the cloud. Ask the cloud before
        // recording a paid order again.
        const cloud = await sb.loadData(workspaceOwnerId);
        if (!looksLikeWorkspace(cloud)) {
          alert("Couldn't check the saved data. Nothing was imported, try again.");
          return;
        }
        if ((cloud.saleIntakes || []).some(i => i.storeOrderNumber === row.order_number)) {
          alert("Order " + row.order_number + " is already saved. This page is out of date, reload it.\n\nNothing was imported.");
          return;
        }
      }
      // Match the store's product name to a service by name. A miss is left as
      // the raw name rather than guessed at — the review screen is where it
      // gets corrected, and a wrong service silently books revenue to the
      // wrong line.
      const hit = serviceForProduct(row.product_name, services);

      const { wa, currency, total, cost } = inboxMoney(row);
      const qty = Number(row.quantity) > 0 ? Number(row.quantity) : 1;

      const intake = {
        id: Date.now(),
        status: "pending",
        mode: "new_sale",
        images: [],
        chat: [],
        source: wa ? "whatsapp" : "store",
        storeOrderNumber: row.order_number,
        // The day it was sold, which can be earlier than the day it is approved.
        ...(inboxSoldDate(row) ? { soldDate: inboxSoldDate(row) } : {}),
        fields: {
          customer: {
            name: row.customer_name || row.customer_email || "(no name)",
            phone: row.customer_phone || "",
            email: row.customer_email || "",
          },
          items: [{
            // catalog_product_id and raw_text — NOT "service".
            //
            // "service" is the field name the sale ends up with, but the approve
            // step never reads it: it takes catalog_product_id (the dropdown's
            // value, prefixed svc_) and falls back to raw_text. Filling in
            // "service" meant every import arrived with the picker empty and had
            // to be set by hand — and worse, approving without touching it falls
            // back to svcNames[0], booking the sale against whatever service
            // happens to be first in the list.
            catalog_product_id: hit ? "svc_" + hit.name : "",
            raw_text: row.product_name || "",
            service: hit ? hit.name : (row.product_name || ""),
            qty,
            unit_price: qty > 0 ? Number((total / qty).toFixed(2)) : total,
            // NULL on purpose. The store does not know the subscription length,
            // and the approve step refuses to guess it because a wrong period
            // corrupts every renewal date that follows. Picked at review.
            // A WhatsApp sale carries the length the owner stated.
            period_months: wa && row.period_months != null ? Number(row.period_months) : null,
            // Per unit, because the approve step multiplies it by qty. A store
            // order with no cost recorded leaves the box empty rather than 0,
            // so the reviewer sees it still needs one.
            ...(wa || cost > 0 ? { cost_price: qty > 0 ? Number((cost / qty).toFixed(2)) : cost } : {}),
            currency,
          }],
          totals: { total, currency },
          ...(wa && row.note ? { notes: row.note } : {}),
          // Already paid — the store only queues an order after the money
          // landed. The order number doubles as the payment reference.
          payments: [{
            amount: total,
            reference: row.order_number,
            method_hint: row.payment_method || (wa ? "whatsapp" : "store"),
          }],
        },
        createdBy: wa ? "whatsapp" : "store",
        createdAt: new Date().toISOString(),
      };
      intake.extracted = JSON.parse(JSON.stringify(intake.fields));

      // Claim it in the DATABASE, and only proceed if this call is the one that
      // won.
      //
      // status=eq.pending is what makes it a claim rather than a write: the
      // second attempt matches no row and comes back empty. The storeBusy flag
      // above cannot do this job — React state is asynchronous, so two fast
      // clicks both read it as free, and two tabs never share it at all. Both
      // would have created a second intake for the same paid order, and it is
      // the duplicate that reaches the sales list.
      const upd = await sb.req(
        "/rest/v1/store_sale_inbox?order_number=eq." + encodeURIComponent(row.order_number)
          // A lost one is already approved, so its old handled_at is the claim:
          // the first attempt changes it and a second one matches nothing.
          + (lost ? "&status=eq.approved&handled_at=eq." + encodeURIComponent(row.handled_at)
                  : "&status=eq.pending"),
        {
          method: "PATCH",
          prefer: "return=representation",
          body: JSON.stringify({ status: "approved", handled_at: new Date().toISOString() }),
        }
      );
      if (!upd.ok) {
        alert("Couldn't claim this order (" + upd.status + "). Nothing was imported.");
        return;
      }
      if (!Array.isArray(upd.data) || upd.data.length === 0) {
        alert("Order " + row.order_number + " was already handled somewhere else.\n\nNothing was imported.");
        setStoreInbox(p => p.filter(x => x.order_number !== row.order_number));
        setStoreClaimed(p => p.filter(x => x.order_number !== row.order_number));
        return;
      }

      // A store product sold for the first time gets its own service here.
      if (hit && hit.isNew) {
        setServices(p => p.some(s => s.name === hit.name) ? p : [...p, { name: hit.name, icon: hit.icon }]);
        addLog("Added service: " + hit.name);
      }
      setSaleIntakes(p => [intake, ...p]);
      setStoreInbox(p => p.filter(x => x.order_number !== row.order_number));
      addLog((wa ? "💬 WhatsApp sale " : "🛒 Store order ") + row.order_number + " → intake #" + intake.id);
    } finally {
      setStoreBusy(null);
    }
  };

  const ignoreStoreOrder = async (row) => {
    if (!confirm("Ignore store order " + row.order_number + "?\n\nIt stays in the store, it just won't be recorded here.")) return;
    const upd = await sb.req(
      "/rest/v1/store_sale_inbox?order_number=eq." + encodeURIComponent(row.order_number)
        + "&status=eq.pending",
      { method: "PATCH", prefer: "return=minimal",
        body: JSON.stringify({ status: "ignored", handled_at: new Date().toISOString() }) }
    );
    if (!upd.ok) { alert("Couldn't update (" + upd.status + ")"); return; }
    setStoreInbox(p => p.filter(x => x.order_number !== row.order_number));
  };


  const approveIntakeInner = (intake) => {
    const f = intake.fields || {};
    if (intake.mode === "new_sale") {
      // Build a newSale-shaped payload and call addSale-like path
      const customerName = f.customer?.name || "";
      if (!customerName.trim()) { alert("Customer name required — please edit before approving"); return; }
      if (!f.items || f.items.length === 0) { alert("At least one item required"); return; }
      // Period must be explicitly set — never silently default (breaks renewal tracking)
      const missingPeriod = (f.items || []).findIndex(x => x.period_months == null);
      if (missingPeriod >= 0) {
        alert("Item " + (missingPeriod + 1) + " has no subscription period set.\n\nPick a period in the Items section before approving — guessing here would corrupt renewal dates.");
        return;
      }
      const badPrice = (f.items || []).findIndex(x => !(Number(x.unit_price) > 0));
      if (badPrice >= 0) {
        alert("Item " + (badPrice + 1) + " has no unit price. Fill it in before approving.");
        return;
      }
      // Same rule as the period and the price above, for the same reason.
      //
      // Without this the line builder falls back to svcNames[0] — the first
      // service in the list, unrelated to whatever was sold — and says nothing.
      // The sale that comes out looks exactly like a correct one, so the error
      // is invisible today and unfindable later: revenue by service, commission
      // and the renewal date all follow the service, and there is no way to tell
      // afterwards which sales were guessed.
      const badService = (f.items || []).findIndex(x => {
        const picked = String(x.catalog_product_id || "");
        if (picked.startsWith("svc_") && svcNames.includes(picked.slice(4))) return false;
        // A raw name that exactly matches a service is a real match, not a guess.
        const raw = String(x.raw_text || "").trim().toLowerCase();
        return !svcNames.some(sv => sv.toLowerCase() === raw);
      });
      if (badService >= 0) {
        alert("Item " + (badService + 1) + " has no service selected.\n\nPick one from the \"Match to product\" list before approving.\n\nApproving without it would file this sale under \"" + (svcNames[0] || "?") + "\" — that is simply the first service in your list, not what was sold.");
        return;
      }
      // Duplicate-sale guard: same customer + same total + same day already open?
      const claimedTotal = Number(f.totals?.total) || 0;
      if (claimedTotal > 0) {
        const tdy = intake.soldDate || todayStr();
        const possibleDup = sales.find(s =>
          !s.refunded &&
          (s.customer || "").toLowerCase().trim() === customerName.toLowerCase().trim() &&
          (s.price || 0) === claimedTotal &&
          (s.soldDate === tdy || s.createdDate === tdy)
        );
        if (possibleDup) {
          if (!confirm("⚠️ POSSIBLE DUPLICATE\n\nThere's already a sale on " + tdy + " for:\n" + possibleDup.customer + " — " + possibleDup.service + " — " + possibleDup.price + " " + (possibleDup.currency || "EGP") + "\n\nCreate another one anyway?")) return;
        }
      }
      // Payment reference duplicate guard
      const newRefs = (f.payments || []).map(p => p.reference).filter(Boolean);
      if (newRefs.length > 0) {
        const refDup = sales.find(s => (s.partialPayments || []).some(p => p.reference && newRefs.includes(p.reference)));
        if (refDup) {
          if (!confirm("⚠️ PAYMENT REFERENCE ALREADY USED\n\nRef found on sale: " + refDup.customer + " — " + refDup.service + "\n\nThis may be a double-entry. Continue anyway?")) return;
        }
      }
      // Build lines from items
      const lines = f.items.map(it => {
        // Map product ID back to service name
        let serviceName = it.raw_text || svcNames[0] || "";
        if (it.catalog_product_id && it.catalog_product_id.startsWith("svc_")) {
          serviceName = it.catalog_product_id.slice(4);
        }
        if (!svcNames.includes(serviceName)) {
          // Fallback: try matching by loose name
          const match = svcNames.find(s => s.toLowerCase() === (serviceName || "").toLowerCase());
          if (match) serviceName = match;
          else serviceName = svcNames[0] || "Custom";
        }
        // qty × unit_price = line total (qty defaults to 1)
        const qty = Number(it.qty) > 0 ? Number(it.qty) : 1;
        const unit = Number(it.unit_price) || 0;
        const unitCost = Number(it.cost_price) || 0;
        return {
          service: serviceName,
          // period is editable in review; default 1 month if not set
          period: it.period_months != null ? Number(it.period_months) : 1,
          price: qty * unit,
          costPrice: qty * unitCost,
          currency: it.currency || f.totals?.currency || "EGP",
        };
      });
      // Save this into newSale state and let user use the normal Add flow
      // OR: directly call the same code paths
      // For simplicity, we build the sale entries directly using existing logic
      const soldDate = intake.soldDate || todayStr();
      const created = [];
      const transactionId = Date.now();
      // Payment waterfall: pay off line 1 fully, then line 2, etc.
      // This keeps every line's paid/unpaid status financially correct.
      const paysToUse = (f.payments || []).slice(0, 2);
      if ((f.payments || []).length > 2) {
        console.warn("[Intake] More than 2 payments extracted; using first 2 only");
      }
      let payPool = paysToUse.reduce((s, p) => s + (Number(p.amount) || 0), 0);
      // Overpayment guard: money that can't be allocated to any line would vanish silently
      const linesTotal = lines.reduce((s, L) => s + (L.price || 0), 0);
      if (payPool > linesTotal + 0.01) {
        if (!confirm(
          "⚠️ PAYMENT EXCEEDS SALE TOTAL\n\n" +
          "Paid: " + payPool + "\nItems total: " + linesTotal + "\n" +
          "Unallocated: " + (payPool - linesTotal) + "\n\n" +
          "The extra amount will NOT be recorded anywhere. Fix the item prices, or continue to record only " + linesTotal + "."
        )) return;
      }
      // Track stock rows claimed during THIS approval — state doesn't update
      // mid-loop, so without this two lines of the same service grab one account.
      const claimedStockIds = new Set();
      const claimStock = (product) => {
        const row = stockRows.find(r => r.product === product && !r.sold && !claimedStockIds.has(r.id));
        if (row) claimedStockIds.add(row.id);
        return row;
      };
      lines.forEach((L, idx) => {
        const saleId = transactionId + idx; // integer, matches addSale pattern
        const currency = L.currency || "EGP";
        const pe = toEgp(L.price, currency);
        const ce = toEgp(L.costPrice || 0, currency);
        const rD = L.period > 0
          ? addMonths(soldDate, L.period)
          : L.period === -1 ? "2099-12-31" : soldDate;
        const available = claimStock(L.service);
        const entry = {
          id: saleId,
          service: L.service,
          customer: customerName,
          customerPhone: f.customer?.phone || "",
          customerEmail: intake.source === "whatsapp" ? (f.customer?.email || "") : "",
          period: L.period,
          price: L.price,
          costPrice: L.costPrice || 0,
          currency,
          notes: (f.notes || "").trim()
            ? f.notes.trim() + "\n(intake #" + intake.id + ")"
            : "🧾 Created from intake #" + intake.id,
          vendor: (f.vendor || "").trim() || null,
          soldDate,
          done: true, // approved intake → sale done
          followUp: false,
          renewDate: rD,
          // Intake records a transaction that already happened, so the checklist
          // defaults to fully done. Turn the toggle off in review if the sale
          // hasn't actually been delivered yet.
          checklist: checklist.map(c => ({ label: c, checked: f.checklistDone !== false })),
          soldBy: cU ? cU.name : "?",
          assignedTo: isAdmin ? null : memberId, // matches addSale auto-assign
          createdDate: todayStr(),
          priceEGP: pe, costEGP: ce,
          paymentProof: null, proofStatus: "none",
          linkedStockId: available ? available.id : null,
          transactionId: lines.length > 1 ? transactionId : null,
          intakeId: intake.id,
          partialPayments: [], // populated below
        };
        // Allocate from the payment pool to THIS line (waterfall)
        if (payPool > 0 && L.price > 0) {
          const applied = Math.min(payPool, L.price);
          payPool -= applied;
          // Reference/method carried from the first extracted payment for traceability
          const srcPay = paysToUse[0] || {};
          const refNote = srcPay.reference ? "Ref: " + srcPay.reference : (srcPay.method_hint || "");
          entry.partialPayments = [{
            id: transactionId + 1000 + idx,
            amount: applied,
            note: (refNote ? refNote + " · " : "") + "via intake #" + intake.id
              + (lines.length > 1 ? " (allocated " + applied + " of " + L.price + ")" : ""),
            proof: null,
            approvedBy: cU ? cU.name : "intake",
            approvedAt: new Date().toISOString(),
            type: "deposit",
            reference: srcPay.reference || null,
            method: srcPay.method_hint || null,
          }];
          const fullyPaid = applied >= L.price;
          entry.paymentStatus = fullyPaid ? "fully_paid" : "partial_paid";
          entry.proofStatus = fullyPaid ? "approved" : "partial_approved";
        } else {
          entry.paymentStatus = "none";
          entry.proofStatus = "none";
        }
        if (available) {
          setStockRows(p => p.map(r => r.id === available.id ? { ...r, sold: true, linkedSaleId: saleId } : r));
        }
        created.push(entry);
      });
      setSales(p => [...created, ...p]);
      ensureCustomer(customerName, f.customer?.phone || "", intake.source === "whatsapp" ? (f.customer?.email || "") : "");
      // Mark intake approved
      setSaleIntakes(p => p.map(i => i.id === intake.id ? {
        ...i,
        status: "approved",
        approvedBy: cU ? cU.name : "?",
        approvedAt: new Date().toISOString(),
        createdSaleIds: created.map(c => c.id),
      } : i));
      addLog("✅ Intake #" + intake.id + " approved → " + created.length + " sale(s) created");
    } else if (intake.mode === "payment_on_existing") {
      // Payment mode: attach payments to target sale
      if (!f.target_sale_id) { alert("target_sale_id required — pick from open sales"); return; }
      const rawTarget = String(f.target_sale_id); // model may return a number
      const saleId = rawTarget.startsWith("sale_") ? Number(rawTarget.slice(5)) : Number(rawTarget);
      if (!isFinite(saleId)) { alert("Invalid target sale ID: " + rawTarget); return; }
      const sale = sales.find(s => s.id === saleId);
      if (!sale) { alert("Target sale not found"); return; }
      const total = sale.price || 0;
      const prev = sale.partialPayments || [];
      // Use the shared helper for the limit check so legacy sales settled via the
      // old proof flow (no partialPayments) can't be paid a second time.
      const paidSoFar = getPaidAmount(sale);
      const remaining = getRemainingAmount(sale);
      if (remaining <= 0) {
        alert("This sale is already fully paid. Nothing to record.");
        return;
      }
      // Enforce system limit: max 2 payments per sale total
      const slotsLeft = 2 - prev.length;
      if (slotsLeft <= 0) {
        alert("This sale already has 2 payments (system max). Remove one first if you need to correct it.");
        return;
      }
      const paysToUse = (f.payments || []).slice(0, slotsLeft);
      if ((f.payments || []).length > slotsLeft) {
        if (!confirm("Only " + slotsLeft + " payment slot(s) left on this sale. Use first " + slotsLeft + " payment(s) only?")) return;
      }
      const paymentAmount = paysToUse.reduce((s, p) => s + (Number(p.amount) || 0), 0);
      if (paymentAmount <= 0) { alert("Payment amount must be > 0"); return; }
      if (paymentAmount > remaining) {
        if (!confirm("Payment (" + paymentAmount + ") exceeds remaining (" + remaining + "). Continue anyway?")) return;
      }
      // Check for duplicate reference
      const refs = paysToUse.map(p => p.reference).filter(Boolean);
      if (refs.length > 0) {
        const dup = sales.find(s => (s.partialPayments || []).some(p => p.reference && refs.includes(p.reference)));
        if (dup) {
          if (!confirm("⚠️ Reference already used on sale for " + dup.customer + " (" + dup.service + "). Continue anyway?")) return;
        }
      }
      const payBaseId = Date.now();
      const newPayments = paysToUse.map((p, i) => ({
        id: payBaseId + i, // integer
        amount: Number(p.amount) || 0,
        note: p.reference ? "Ref: " + p.reference : (p.method_hint || ""),
        proof: null,
        approvedBy: cU ? cU.name : "?",
        approvedAt: new Date().toISOString(),
        type: prev.length + i === 0 ? "deposit" : "final",
        reference: p.reference || null,
        method: p.method_hint || null,
      }));
      const combined = [...prev, ...newPayments];
      const newPaidTotal = paidSoFar + paymentAmount;
      const fullyPaid = newPaidTotal >= total;
      setSales(p => p.map(s => s.id === sale.id ? {
        ...s,
        partialPayments: combined,
        paymentStatus: fullyPaid ? "fully_paid" : "partial_paid",
        proofStatus: fullyPaid ? "approved" : "partial_approved",
      } : s));
      setSaleIntakes(p => p.map(i => i.id === intake.id ? {
        ...i,
        status: "approved",
        approvedBy: cU ? cU.name : "?",
        approvedAt: new Date().toISOString(),
        appliedToSaleId: sale.id,
      } : i));
      addLog("✅ Intake #" + intake.id + " → payment " + paymentAmount + " on sale #" + sale.id);
    }
    setReviewIntake(null);
  };
  const rejectIntake = (intake, reason) => {
    if (!isAdmin && !can("saleIntake")) { alert("Permission denied"); return; }
    setSaleIntakes(p => p.map(i => i.id === intake.id ? {
      ...i,
      status: "rejected",
      rejectedBy: cU ? cU.name : "?",
      rejectedAt: new Date().toISOString(),
      rejectionReason: reason || "",
    } : i));
    setReviewIntake(null);
    addLog("❌ Intake #" + intake.id + " rejected");
  };
  // When a review opens, fetch a signed URL for each stored image.
  // Keyed on the paths — NOT on reviewIntake — because that object is replaced on
  // every keystroke in the modal, which would restart (and cancel) this on each edit.
  const intakeUrlPaths = (reviewIntake?.images || [])
    .map(im => im.storagePath)
    .filter(Boolean)
    .join("|");
  const signingRef = useRef(new Set());
  useEffect(() => {
    if (!intakeUrlPaths) return;
    const paths = intakeUrlPaths.split("|")
      .filter(p => p && !intakeImageUrls[p] && !signingRef.current.has(p));
    if (paths.length === 0) return;
    paths.forEach(p => signingRef.current.add(p));
    (async () => {
      // Parallel: 8 images shouldn't take 8 round trips in series
      const results = await Promise.all(
        paths.map(async p => {
          const r = await sb.signedUrl(p, 3600);
          return [p, r.ok ? r.url : "ERROR:" + (r.error || "failed")];
        })
      );
      paths.forEach(p => signingRef.current.delete(p));
      setIntakeImageUrls(prev => {
        const next = { ...prev };
        results.forEach(([p, v]) => { next[p] = v; });
        return next;
      });
    })();
  }, [intakeUrlPaths, intakeImageUrls]);

  const updateIntakeField = (intakeId, patch) => {
    setSaleIntakes(p => p.map(i => i.id === intakeId ? {
      ...i,
      fields: { ...i.fields, ...patch },
    } : i));
    if (reviewIntake && reviewIntake.id === intakeId) {
      setReviewIntake(prev => ({ ...prev, fields: { ...prev.fields, ...patch } }));
    }
  };

  // ═══════════════════════════════════════════════════════════════════
  // 🎯 ADOBE TRACKER HELPERS
  // ═══════════════════════════════════════════════════════════════════
  const addAdobeAccount = (data) => {
    if (!isAdmin && !can("adobeTracker")) { alert("Permission denied"); return; }
    const email = (data.email || "").trim().toLowerCase();
    if (!email) { alert("Email required"); return; }
    if (adobeAccounts.some(a => a.email === email)) { alert("This email already exists in tracker"); return; }
    const entry = {
      id: Date.now() + Math.random(),
      email,
      passEmail: data.passEmail || "",
      passAdobe: data.passAdobe || "",
      source: data.source || "",
      note: data.note || "",
      banned: !!data.banned,
      accountStartDate: data.accountStartDate || null, // when YOU created/bought it
      accountEndDate: data.accountEndDate || null,   // when account itself expires from supplier (you extend this)
      createdAt: new Date().toISOString(),
      createdBy: cU ? cU.name : "?",
    };
    setAdobeAccounts(p => [entry, ...p]);
    addLog("🎯 Adobe account added: " + email);
    return entry;
  };
  const updateAdobeAccount = (id, changes) => {
    if (!isAdmin && !can("adobeTracker")) { alert("Permission denied"); return; }
    setAdobeAccounts(p => p.map(a => a.id === id ? { ...a, ...changes, updatedAt: new Date().toISOString() } : a));
  };
  const deleteAdobeAccount = (id) => {
    if (!isAdmin) { alert("Admin only"); return; }
    const acc = adobeAccounts.find(a => a.id === id);
    if (!acc) return;
    // Check if any active rentals
    const active = adobeRentals.filter(r => r.accountId === id && isRentalRunning(r));
    if (active.length > 0) {
      if (!confirm("This account has " + active.length + " ACTIVE rental(s). Delete anyway?")) return;
    } else if (!confirm("Delete Adobe account " + acc.email + "?")) return;
    setAdobeAccounts(p => p.filter(a => a.id !== id));
    setAdobeRentals(p => p.filter(r => r.accountId !== id));
    addLog("🗑 Adobe account deleted: " + acc.email);
  };
  // Create a rental when an Adobe sale is made
  const addAdobeRental = (data) => {
    const rental = {
      id: Date.now() + Math.random(),
      accountId: data.accountId,
      saleId: data.saleId || null,
      customer: data.customer || "",
      phone: data.phone || "",
      startDate: data.startDate,
      endDate: data.endDate,
      planMonths: data.planMonths || 1,
      status: "active",
      createdAt: new Date().toISOString(),
    };
    setAdobeRentals(p => [rental, ...p]);
    return rental;
  };
  // Bulk import accounts from parsed Excel
  // Sheet model: cols D-E = ACCOUNT life (when you bought / supplier expiry, you extend E)
  //              col I = current customer name, col N = customer's plan (1m, 6m, etc.)
  //              col M = days left for customer
  const importAdobeFromExcel = (parsedRows, mode = "smart") => {
    if (!isAdmin) { alert("Admin only"); return; }
    let addedAccs = 0, addedRentals = 0, skipped = 0, updatedAccs = 0, replacedRentals = 0;
    const newAccs = [...adobeAccounts];
    let newRentals = [...adobeRentals];
    parsedRows.forEach(row => {
      const email = (row.email || "").trim().toLowerCase();
      if (!email) { skipped++; return; }
      let acc = newAccs.find(a => a.email === email);
      const accountFields = {
        passEmail: row.passEmail || "",
        passAdobe: row.passAdobe || "",
        accountStartDate: row.startDate || null,
        accountEndDate: row.endDate || null,
        source: row.source || "Imported from Excel",
      };
      if (!acc) {
        acc = {
          id: Date.now() + Math.random() + addedAccs,
          email,
          ...accountFields,
          note: "",
          banned: false,
          createdAt: new Date().toISOString(),
          createdBy: cU ? cU.name : "import",
        };
        newAccs.push(acc);
        addedAccs++;
      } else if (mode === "overwrite") {
        // Overwrite mode: update all account fields including credentials + account dates
        Object.assign(acc, accountFields);
        updatedAccs++;
        // ALSO refresh existing imported rentals for this account — delete them
        // so they get recreated below with correct importedDaysLeft
        const beforeCount = newRentals.length;
        newRentals = newRentals.filter(r => !(r.accountId === acc.id && r.imported && !r.saleId));
        replacedRentals += (beforeCount - newRentals.length);
      } else {
        // Smart merge: only fill empty fields
        if (!acc.accountStartDate && row.startDate) acc.accountStartDate = row.startDate;
        if (!acc.accountEndDate && row.endDate) acc.accountEndDate = row.endDate;
        if (!acc.passEmail && row.passEmail) acc.passEmail = row.passEmail;
        if (!acc.passAdobe && row.passAdobe) acc.passAdobe = row.passAdobe;
      }
      // Create an ACTIVE RENTAL from cols I/M/N if customer present
      if (row.soldTo && row.customerPlan) {
        const planMonths = parsePlanMonths(row.customerPlan);
        const daysForCust = Number(row.leftForCustomer);
        const validDays = isFinite(daysForCust) && daysForCust > 0 ? daysForCust : null;
        // Compute end date from today + days-left (so date matches the sheet)
        let custEndDate = null;
        let custStartDate = null;
        if (validDays !== null) {
          const endD = new Date();
          endD.setHours(0, 0, 0, 0);
          endD.setDate(endD.getDate() + validDays);
          custEndDate = dateToStr(endD);
          // Compute start as end - planMonths
          const startD = new Date(endD);
          startD.setMonth(startD.getMonth() - planMonths);
          custStartDate = dateToStr(startD);
        } else if (row.startDate) {
          // Fallback: use account start as customer start
          custStartDate = row.startDate;
          custEndDate = addMonths(row.startDate, planMonths);
        }
        // Check for duplicate (only for non-overwrite — overwrite already cleared imported rentals)
        const dup = mode !== "overwrite" && newRentals.find(r => r.accountId === acc.id && r.endDate === custEndDate && r.customer === row.soldTo);
        if (!dup && custEndDate) {
          newRentals.push({
            id: Date.now() + Math.random() + addedRentals,
            accountId: acc.id,
            saleId: null,
            customer: row.soldTo,
            phone: "",
            startDate: custStartDate,
            endDate: custEndDate,
            planMonths,
            importedDaysLeft: validDays,
            importedAt: validDays !== null ? todayStr() : null,
            orderNumber: row.orderNumber || "",
            status: validDays !== null ? (validDays > 0 ? "active" : "completed") : (isAfterDate(custEndDate, todayStr()) ? "active" : "completed"),
            note: row.customerPlan || "",
            createdAt: new Date().toISOString(),
            imported: true,
          });
          addedRentals++;
        }
      }
    });
    setAdobeAccounts(newAccs);
    setAdobeRentals(newRentals);
    addLog("📤 Imported Adobe: " + addedAccs + " new, " + updatedAccs + " updated, " + addedRentals + " rentals" + (replacedRentals > 0 ? " (" + replacedRentals + " refreshed)" : "") + ", " + skipped + " skipped");
    return { addedAccs, updatedAccs, addedRentals, replacedRentals, skipped };
  };

  // ═══════════════════════════════════════════════════════════════════
  // 💰 PARTIAL PAYMENT HELPERS
  // ═══════════════════════════════════════════════════════════════════
  const recordPartialPayment = (saleId, amount, proof, note) => {
    if (!isAdmin && !can("approveProofs")) { alert("Permission denied"); return; }
    const sale = sales.find(s => s.id === saleId);
    if (!sale) return;
    const total = sale.price || 0;
    const prev = sale.partialPayments || [];
    const paidSoFar = getPaidAmount(sale);
    const remaining = getRemainingAmount(sale);
    if (remaining <= 0) { alert("This sale is already fully paid."); return; }
    const amt = Number(amount) || 0;
    if (amt <= 0) { alert("Amount must be > 0"); return; }
    if (amt > remaining) { alert("Amount exceeds remaining balance (" + remaining + ")"); return; }
    if (prev.length >= 2) { alert("Maximum 2 payments per sale (deposit + final)"); return; }
    const payment = {
      id: Date.now(),
      amount: amt,
      note: note || "",
      proof: proof || null, // {name,type,size,data,uploadedAt}
      approvedBy: cU ? cU.name : "?",
      approvedAt: new Date().toISOString(),
      type: prev.length === 0 ? "deposit" : "final",
    };
    const newPayments = [...prev, payment];
    const newPaidTotal = paidSoFar + amt;
    const fullyPaid = newPaidTotal >= total;
    setSales(p => p.map(s => s.id === saleId ? {
      ...s,
      partialPayments: newPayments,
      paymentStatus: fullyPaid ? "fully_paid" : "partial_paid",
      proofStatus: fullyPaid ? "approved" : "partial_approved",
      partialPaidAt: fullyPaid ? new Date().toISOString() : s.partialPaidAt,
    } : s));
    addLog("💰 " + (fullyPaid ? "Fully paid" : "Partial payment") + ": " + sale.customer + " · " + amt + " " + (sale.currency || "EGP") + (fullyPaid ? "" : " (remaining " + (remaining - amt) + ")"));
  };
  const removePartialPayment = (saleId, paymentId) => {
    if (!isAdmin) { alert("Admin only"); return; }
    if (!confirm("Remove this payment record?")) return;
    setSales(p => p.map(s => {
      if (s.id !== saleId) return s;
      const remaining = (s.partialPayments || []).filter(pp => pp.id !== paymentId);
      const paidTotal = remaining.reduce((sum, pp) => sum + (pp.amount || 0), 0);
      const fullyPaid = paidTotal >= (s.price || 0);
      return {
        ...s,
        partialPayments: remaining,
        paymentStatus: remaining.length === 0 ? "none" : (fullyPaid ? "fully_paid" : "partial_paid"),
        proofStatus: remaining.length === 0 ? "none" : (fullyPaid ? "approved" : "partial_approved"),
      };
    }));
  };
  // Helper: how much paid so far — see getPaidAmount defined above.

  // ─── Bulk ops (admin only) ───
  const bulkDone = () => {
    if (!isAdmin) return;
    setSales(p => p.map(a => selBulk.includes(a.id) ? { ...a, done: true } : a));
    addLog("Bulk done: " + selBulk.length);
    setSelBulk([]);
  };
  const bulkDelete = () => {
    if (!isAdmin) return;
    if (!confirm("Delete " + selBulk.length + " sales?")) return;
    setSales(p => p.filter(a => !selBulk.includes(a.id)));
    addLog("Bulk delete: " + selBulk.length);
    setSelBulk([]);
  };

  // ─── Guides ───
  const addGuide = () => { if (!newGuide) return; setGuides(p => [...p, { ...newGuide, id: Date.now() }]); setNewGuide(null); };
  const deleteGuide = (id) => setGuides(p => p.filter(g => g.id !== id));
  const saveEditGuide = () => { if (!editGuide) return; setGuides(p => p.map(g => g.id === editGuide.id ? editGuide : g)); setEditGuide(null); };

  // ─── Expenses (admin only) ───
  const addExpense = () => {
    if (!isAdmin || !newExp || !newExp.amount || newExp.amount <= 0) return;
    setExpenses(p => [{ ...newExp, id: Date.now(), date: newExp.date || todayStr() }, ...p]);
    addLog("Expense: " + newExp.category + " " + newExp.amount);
    setNewExp(null);
  };

  // ─── Tasks (with status stages) ───
  const addTask = () => {
    if (!newTask || !newTask.title.trim()) return;
    // Members can only create tasks for themselves
    const effectiveAssignedTo = isAdmin ? (newTask.assignedTo || null) : memberId;
    const tNew = {
      ...newTask,
      id: Date.now(),
      status: "todo",
      assignedTo: effectiveAssignedTo,
      createdBy: cU ? cU.name : "?",
      createdAt: todayStr(),
    };
    setTasks(p => [tNew, ...p]);
    addLog("📝 Task: " + tNew.title);
    setNewTask(null);
  };
  const canEditTask = (tk) => {
    if (isAdmin) return true;
    if (can("tasksEditAll")) return true;
    return tk.assignedTo === memberId;
  };
  const setTaskStatus = (id, status) => {
    const tk = tasks.find(x => x.id === id);
    if (!tk || !canEditTask(tk)) return;
    setTasks(p => p.map(x => {
      if (x.id !== id) return x;
      const ns = { ...x, status };
      if (status === "done") ns.completedAt = todayStr();
      return ns;
    }));
    addLog("📝 Task '" + tk.title + "' → " + status);
  };
  const cycleTaskStatus = (id) => {
    const tk = tasks.find(x => x.id === id);
    if (!tk) return;
    const order = ["todo", "inprogress", "done"];
    const i = order.indexOf(tk.status || "todo");
    const next = order[(i + 1) % order.length];
    setTaskStatus(id, next);
  };
  const deleteTask = (id) => {
    if (!isAdmin) { alert("Only admins can delete tasks."); return; }
    setTasks(p => p.filter(t => t.id !== id));
  };
  const saveEditTask = () => {
    if (!editTask) return;
    if (!canEditTask(editTask)) { alert("You can't edit this task."); return; }
    setTasks(p => p.map(t => t.id === editTask.id ? editTask : t));
    setEditTask(null);
  };

  // ─── Bundles (admin only) ───
  const addBundle = () => {
    if (!isAdmin) return;
    if (!newBundle || !newBundle.name.trim() || !newBundle.services || newBundle.services.length < 2) {
      alert("Bundle needs a name and at least 2 services"); return;
    }
    const bundleServiceName = newBundle.name + " (Bundle)";
    if (!svcNames.includes(bundleServiceName)) {
      setServices(p => [...p, { name: bundleServiceName, icon: "📦" }]);
    }
    setBundles(p => [...p, { ...newBundle, id: Date.now() }]);
    addLog("📦 Bundle: " + newBundle.name);
    setNewBundle(null);
  };
  const deleteBundle = (id) => {
    if (!isAdmin) return;
    const b = bundles.find(x => x.id === id);
    setBundles(p => p.filter(x => x.id !== id));
    if (b) setServices(p => p.filter(s => s.name !== b.name + " (Bundle)"));
  };
  const sellBundle = (bundle) => {
    setNewSale({
      service: bundle.name + " (Bundle)",
      customer: "",
      customerPhone: "",
      customerEmail: "",
      period: bundle.period || 1,
      price: bundle.price || 0,
      costPrice: bundle.cost || 0,
      currency: "EGP",
      soldDate: todayStr(),
      notes: "Includes: " + bundle.services.join(", "),
      assignedTo: null,
    });
    setTab("sales_entry");
  };

  // ─── Feedback / ratings ───
  const submitFeedback = (saleId, rating) => {
    setFeedback(p => ({
      ...p,
      [saleId]: { rating, time: new Date().toISOString(), by: cU ? cU.name : "?" },
    }));
    if (rating <= 2) setSales(p => p.map(s => s.id === saleId ? { ...s, followUp: true } : s));
    setShowRate(null);
  };

  // ─── WA Templates ───
  const renderTemplate = (text, sale) => {
    if (!sale) return text;
    const days = sale.renewDate ? daysLeft(sale.renewDate) : "";
    return (text || "")
      .replace(/\{customer\}/g, sale.customer || "")
      .replace(/\{service\}/g, sale.service || "")
      .replace(/\{price\}/g, sale.price || "")
      .replace(/\{currency\}/g, sale.currency || "EGP")
      .replace(/\{period\}/g, PERIOD_LABEL(sale.period || 0))
      .replace(/\{renewDate\}/g, sale.renewDate || "")
      .replace(/\{soldDate\}/g, sale.soldDate || "")
      .replace(/\{days\}/g, days)
      .replace(/\{phone\}/g, sale.customerPhone || "")
      .replace(/\{email\}/g, sale.customerEmail || "")
      .replace(/\{notes\}/g, sale.notes || "");
  };
  const saveTemplate = () => {
    if (!editTemplate || !editTemplate.name.trim()) return;
    if (editTemplate.id) setWaTemplates(p => p.map(t => t.id === editTemplate.id ? editTemplate : t));
    else setWaTemplates(p => [...p, { ...editTemplate, id: Date.now() }]);
    setEditTemplate(null);
  };
  const deleteTemplate = (id) => {
    if (!confirm("Delete template?")) return;
    setWaTemplates(p => p.filter(t => t.id !== id));
  };

  // ─── Backup / Restore ───
  const backupAll = () => {
    const backup = {
      version: "2.0",
      exportedAt: new Date().toISOString(),
      exportedBy: cU ? cU.name : "Unknown",
      data: {
        services, sales, sConf, stockRows, guides, checklist, customers, logs,
        comments, expenses, tasks, bundles, feedback, waTemplates, team,
      },
    };
    const json = JSON.stringify(backup, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = "proskill_backup_" + todayStr() + ".json"; a.click();
    URL.revokeObjectURL(url);
    addLog("💾 Backup exported");
  };
  const restoreBackup = (file) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const backup = JSON.parse(e.target.result);
        if (!backup.data) { alert("Invalid backup file"); return; }
        if (!confirm("⚠️ This will REPLACE all current data. Continue?")) return;
        applyLoadedData(backup.data);
        alert("✅ Backup restored!");
        setShowBackup(false);
      } catch (err) { alert("Failed to restore: " + err.message); }
    };
    reader.readAsText(file);
  };

  // ─── Stock CRUD ───
  const toggleStockSold = useCallback((id) => {
    setStockRows(p => p.map(r => r.id === id ? { ...r, sold: !r.sold } : r));
  }, []);
  const deleteStockRow = (id) => {
    if (!confirm("Delete this stock account?")) return;
    setStockRows(p => p.filter(r => r.id !== id));
  };
  const addStockRow = () => {
    if (!stockNewRow.email.trim() || !stockNewRow.product) return;
    setStockRows(p => [...p, { ...stockNewRow, id: Date.now(), sold: false }]);
    addLog("Added account: " + stockNewRow.product);
    setStockNewRow({ product: svcNames[0] || "", email: "", password: "", link: "", note: "", attachment: null });
    setStockShowAdd(false);
  };
  const saveStockEdit = () => {
    if (!stockEditRow) return;
    setStockRows(p => p.map(r => r.id === stockEditRow.id ? stockEditRow : r));
    setStockEditId(null); setStockEditRow(null);
  };
  // ─── Upload attachment for a stock row (image or file) ───
  // For new row: targetSetter = setStockNewRow ; for existing edit: setStockEditRow
  const uploadStockAttachment = (file, targetSetter) => {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { alert("File too large (max 5 MB)"); return; }
    const ok = ["image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp", "application/pdf"];
    if (!ok.includes(file.type)) { alert("Allowed types: JPG, PNG, GIF, WEBP, PDF"); return; }
    const reader = new FileReader();
    reader.onload = (e) => {
      const att = {
        name: file.name,
        type: file.type,
        size: file.size,
        data: e.target.result, // base64 — stays on device, won't sync to cloud
        uploadedAt: new Date().toISOString(),
      };
      targetSetter(p => ({ ...p, attachment: att }));
    };
    reader.readAsDataURL(file);
  };
  // Update attachment directly on an existing saved row (e.g. add later, replace)
  const setStockAttachment = (rowId, file) => {
    if (!file) {
      // null = remove
      setStockRows(p => p.map(r => r.id === rowId ? { ...r, attachment: null } : r));
      return;
    }
    if (file.size > 5 * 1024 * 1024) { alert("File too large (max 5 MB)"); return; }
    const ok = ["image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp", "application/pdf"];
    if (!ok.includes(file.type)) { alert("Allowed types: JPG, PNG, GIF, WEBP, PDF"); return; }
    const reader = new FileReader();
    reader.onload = (e) => {
      const att = {
        name: file.name, type: file.type, size: file.size,
        data: e.target.result, uploadedAt: new Date().toISOString(),
      };
      setStockRows(p => p.map(r => r.id === rowId ? { ...r, attachment: att } : r));
      addLog("📎 Stock attachment added: " + file.name);
    };
    reader.readAsDataURL(file);
  };

  // ─── Team (admin only) ───
  const addMember = async () => {
    if (!isAdmin) return;
    if (!newMember || !newMember.name.trim()) { alert("Name is required"); return; }
    // If email + password given, create Supabase account
    if (newMember.email && newMember.email.trim() && newMember.password && newMember.password.length >= 6) {
      const r = await sb.adminCreateMember(newMember.email.trim(), newMember.password);
      if (!r.ok) {
        const msg = (r.data && (r.data.error_description || r.data.msg || r.data.error)) || "Unknown error";
        if (!msg.toLowerCase().includes("already")) {
          if (!confirm("⚠️ Couldn't create Supabase account: " + msg + "\n\nContinue adding member anyway (without login access)?")) return;
        } else {
          if (!confirm("ℹ️ This email already has a Supabase account. They can log in with their existing password. Continue?")) return;
        }
      }
    }
    const m = {
      ...newMember,
      id: Date.now(),
      name: newMember.name.trim(),
      email: (newMember.email || "").trim().toLowerCase(),
      permissions: newMember.permissions || { ...DEFAULT_MEMBER_PERMS },
      actions: newMember.actions || { ...DEFAULT_MEMBER_ACTIONS },
      createdAt: todayStr(),
    };
    delete m.password; // never store plaintext password in workspace data
    setTeam(p => [...p, m]);
    addLog("👤 Added team member: " + m.name);
    setNewMember(null);
  };

  const saveMember = () => {
    if (!isAdmin || !editMember || !editMember.name.trim()) return;
    const clean = { ...editMember };
    delete clean.password;
    setTeam(p => p.map(m => m.id === editMember.id ? clean : m));
    addLog("👤 Updated member: " + editMember.name);
    setEditMember(null);
  };

  const deleteMember = (id) => {
    if (!isAdmin) return;
    const m = team.find(x => x.id === id);
    if (!m) return;
    if (!confirm("Delete " + m.name + "?\n\nTheir past sales will remain (unassigned). Their Supabase account (if any) is NOT deleted — you'll need to remove it from Supabase dashboard separately if needed.")) return;
    setTeam(p => p.filter(x => x.id !== id));
    addLog("👤 Removed member: " + m.name);
  };

  // ─── Keyboard shortcuts (admin only) ───
  useEffect(() => {
    const handler = (e) => {
      if (authStatus !== "app") return;
      // Ctrl+S = force save (works EVEN inside inputs since it's a global save action)
      if (e.key === "s" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (workspaceOwnerId && !saveInFlight) {
          const gate = canSaveNow();
          if (!gate.ok) { alert("⚠️ Save blocked\n\n" + gate.reason); return; }
          rememberGoodCounts();
          setSyncStatus("saving");
          saveInFlight = true;
          const dataToSave = {
            services, sales, sConf, stockRows, guides, checklist, customers, logs,
            dark, comments, expenses, tasks, bundles, feedback, waTemplates, team,
            dismissedN, seenN, suppliers, adobeAccounts, adobeRentals, saleIntakes,
          };
          sb.saveData(workspaceOwnerId, dataToSave, ADMIN_EMAIL).then(r => {
            saveInFlight = false;
            setSyncStatus(r.ok ? "saved" : "error");
            if (r.ok) {
              // Brief visual feedback
              console.log("[ProSkill] ⌨️ Ctrl+S save successful");
            }
          }).catch(() => {
            saveInFlight = false;
            setSyncStatus("error");
          });
        }
        return;
      }
      if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT") return;
      if (e.key === "n" && svcNames.length > 0 && isAdmin) {
        setNewSale({
          service: svcNames[0], customer: "", customerPhone: "", customerEmail: "",
          period: 1, price: 0, costPrice: 0, currency: "EGP",
          soldDate: todayStr(), notes: "", assignedTo: null,
        });
        setTab("sales_entry");
      }
      if (e.key === "z" && e.ctrlKey && undoStack.length > 0 && isAdmin) {
        const last = undoStack[undoStack.length - 1];
        setSales(p => [last, ...p]);
        setUndoStack(p => p.slice(0, -1));
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    authStatus, svcNames, undoStack, isAdmin, workspaceOwnerId,
    services, sales, sConf, stockRows, guides, checklist, customers, logs,
    dark, comments, expenses, tasks, bundles, feedback, waTemplates, team,
    dismissedN, seenN, suppliers, adobeAccounts, adobeRentals, saleIntakes,
  ]);

  // ═══════════════════════════════════════════════════════════════════
  // 📊 COMPUTED STATS & FILTERED DATA
  // ═══════════════════════════════════════════════════════════════════

  // Member data scope (for filtering views)
  const scopedSales = useMemo(() => {
    if (isAdmin) return sales;
    if (memberActions && memberActions.salesViewAll) return sales;
    return sales.filter(a => a.assignedTo === memberId);
  }, [sales, isAdmin, memberId, memberActions]);

  const allDone = useMemo(() => scopedSales.filter(a => a.done), [scopedSales]);
  const doneSales = allDone;
  const mySales = scopedSales;
  // Dashboard always shows MEMBER's OWN sales (regardless of salesViewAll permission)
  // Only the Sales tab itself shows everyone's sales when salesViewAll is on
  const dashboardSales = useMemo(() => {
    if (isAdmin) return sales;
    return sales.filter(a => a.assignedTo === memberId);
  }, [sales, isAdmin, memberId]);
  const dashboardDone = useMemo(() => dashboardSales.filter(a => a.done), [dashboardSales]);

  const stockStatsByProduct = useMemo(() => {
    const s = {};
    svcNames.forEach(p => {
      const all = stockRows.filter(r => r.product === p);
      s[p] = {
        avail: all.filter(r => !r.sold).length,
        sold: all.filter(r => r.sold).length,
        total: all.length,
      };
    });
    return s;
  }, [stockRows, svcNames]);

  const calcStats = useCallback((sl) => {
    const byS = {};
    // Helper: gives the effective revenue for a sale (subtracts refund if any)
    const netRev = netRevEGP;
    svcNames.forEach(s => {
      const all = sl.filter(a => a.service === s);
      const sold = all.filter(a => a.done);
      const rev = sold.reduce((x, a) => x + netRev(a), 0);
      const cost = sold.reduce((x, a) => x + (a.costEGP || a.costPrice || 0), 0);
      const pft = rev - cost - ((sConf[s] || {}).adsCost || 0);
      const st = stockStatsByProduct[s] || { total: 0, avail: 0 };
      byS[s] = { sold: sold.length, avl: all.length - sold.length, rev, cost, pft, rem: st.avail, stT: st.total };
    });
    const v = Object.values(byS);
    return {
      byS,
      tR: v.reduce((a, b) => a + b.rev, 0),
      tP: v.reduce((a, b) => a + b.pft, 0),
      tS: v.reduce((a, b) => a + b.sold, 0),
      tA: v.reduce((a, b) => a + b.avl, 0),
    };
  }, [svcNames, sConf, stockStatsByProduct]);

  const myStats = useMemo(() => calcStats(dashboardSales), [dashboardSales, calcStats]);
  const allStats = myStats;

  const monthExpsTotal = useMemo(() => {
    const mr = getMonthRange(new Date());
    return expenses.filter(e => e.date >= mr.s && e.date <= mr.e).reduce((s, e) => s + (e.amount || 0), 0);
  }, [expenses]);
  const totalExpsAll = useMemo(() => expenses.reduce((s, e) => s + (e.amount || 0), 0), [expenses]);
  const netProfit = allStats.tP - totalExpsAll;

  const mrr = useMemo(() => {
    const act = dashboardSales.filter(a => a.done && daysLeft(a.renewDate) > 0);
    const mo = act.reduce((s, a) => s + ((a.priceEGP || a.price || 0) / (a.period || 1)), 0);
    const ch = dashboardSales.filter(a => a.done && daysLeft(a.renewDate) < 0).length;
    const cr = dashboardDone.length > 0 ? Math.round(ch / dashboardDone.length * 100) : 0;
    return { cur: Math.round(mo), cr, arr: Math.round(mo * 12), ac: act.length };
  }, [dashboardSales, dashboardDone]);

  const moCmp = useMemo(() => {
    const n = new Date();
    const mr = getMonthRange(n);
    const prev = new Date(n.getFullYear(), n.getMonth() - 1, 1);
    const pmr = getMonthRange(prev);
    const curS = dashboardDone.filter(a => a.soldDate >= mr.s && a.soldDate <= mr.e);
    const prevS = dashboardDone.filter(a => a.soldDate >= pmr.s && a.soldDate <= pmr.e);
    const curR = curS.reduce((s, a) => s + netRevEGP(a), 0);
    const prevR = prevS.reduce((s, a) => s + netRevEGP(a), 0);
    const growth = prevR > 0 ? Math.round((curR - prevR) / prevR * 100) : 0;
    return { curC: curS.length, prevC: prevS.length, curR, prevR, growth };
  }, [dashboardDone]);

  const forecast = useMemo(() => {
    const act = dashboardSales.filter(a => a.done && daysLeft(a.renewDate) > 0);
    const moRev = act.reduce((s, a) => s + ((a.priceEGP || a.price || 0) / (a.period || 1)), 0);
    return [1, 2, 3].map(m => {
      const d = new Date(); d.setMonth(d.getMonth() + m);
      const rn = act.filter(a => daysLeft(a.renewDate) > 0 && daysLeft(a.renewDate) <= m * 30);
      return { month: MONTHS_SHORT[d.getMonth()], rev: Math.round(moRev), renewals: rn.length };
    });
  }, [dashboardSales]);

  // Adobe monthly schedule
  const adobeSchedule = useMemo(() => {
    const schedule = [];
    // Exclude refunded sales from Adobe schedule entirely
    sales.filter(a => a.done && a.service === "Adobe" && a.period > 0 && !a.refunded).forEach(a => {
      const soldDate = a.soldDate || a.createdDate;
      const renewed = a.adobeRenewed || {};
      const dismissed = a.adobeDismissed || {}; // { "1": true, "2": true } per month
      for (let m = 1; m <= a.period; m++) {
        const monthKey = String(m);
        // Skip dismissed months entirely (customer doesn't want to renew this one)
        if (dismissed[monthKey]) continue;
        const renewDate = addMonths(soldDate, m);
        const days = daysLeft(renewDate);
        const isRenewed = !!renewed[monthKey];
        let status = "Pending";
        if (isRenewed) status = "Renewed";
        else if (days < 0) status = "Overdue";
        schedule.push({
          saleId: a.id, alertId: a.id + "-m" + m,
          customer: a.customer, customerPhone: a.customerPhone, customerEmail: a.customerEmail,
          monthIndex: m, totalMonths: a.period,
          renewDate, daysUntil: days, status,
          price: a.price, currency: a.currency || "EGP", soldDate,
          needsReminder: !isRenewed && days <= 2 && days >= 0,
          isOverdue: !isRenewed && days < 0,
        });
      }
    });
    return schedule.sort((a, b) => a.daysUntil - b.daysUntil);
  }, [sales]);

  const adobePendingReminders = useMemo(() => adobeSchedule.filter(a => a.needsReminder), [adobeSchedule]);
  const adobeOverdue = useMemo(() => adobeSchedule.filter(a => a.isOverdue), [adobeSchedule]);
  const adobeUpcoming = useMemo(() => adobeSchedule.filter(a => a.status === "Pending"), [adobeSchedule]);

  // Dismissed Adobe months (separate list — not included in adobeSchedule)
  const adobeDismissedList = useMemo(() => {
    const result = [];
    sales.filter(a => a.done && a.service === "Adobe" && a.period > 0 && !a.refunded && a.adobeDismissed).forEach(a => {
      const soldDate = a.soldDate || a.createdDate;
      Object.keys(a.adobeDismissed || {}).forEach(monthKey => {
        if (!a.adobeDismissed[monthKey]) return;
        const m = Number(monthKey);
        const renewDate = addMonths(soldDate, m);
        result.push({
          saleId: a.id, alertId: a.id + "-m" + m,
          customer: a.customer, customerPhone: a.customerPhone, customerEmail: a.customerEmail,
          monthIndex: m, totalMonths: a.period,
          renewDate, daysUntil: daysLeft(renewDate),
          status: "Dismissed", price: a.price, currency: a.currency || "EGP", soldDate,
          needsReminder: false, isOverdue: false, dismissed: true,
        });
      });
    });
    return result;
  }, [sales]);

  const adobeFilteredList = useMemo(() => {
    let list = adobeFilter === "dismissed" ? adobeDismissedList : adobeSchedule;
    if (adobeSearch) {
      const s = adobeSearch.toLowerCase();
      list = list.filter(a =>
        (a.customer || "").toLowerCase().includes(s)
        || (a.customerPhone || "").includes(s)
        || (a.customerEmail || "").toLowerCase().includes(s)
      );
    }
    if (adobeFilter === "overdue") list = list.filter(a => a.isOverdue);
    else if (adobeFilter === "expired") list = list.filter(a => a.daysUntil < 0 && a.status !== "Renewed");
    else if (adobeFilter === "due") list = list.filter(a => a.needsReminder);
    else if (adobeFilter === "upcoming") list = list.filter(a => a.status === "Pending" && !a.needsReminder && !a.isOverdue);
    else if (adobeFilter === "renewed") list = list.filter(a => a.status === "Renewed");
    // (no filter for "dismissed" since list is already only dismissed items)
    // Date range filter (on renewDate)
    if (adobeDateFrom) list = list.filter(a => (a.renewDate || "") >= adobeDateFrom);
    if (adobeDateTo) list = list.filter(a => (a.renewDate || "") <= adobeDateTo);
    // Sort
    if (adobeSort === "days") list = [...list].sort((x, y) => x.daysUntil - y.daysUntil);
    else if (adobeSort === "name") list = [...list].sort((x, y) => (x.customer || "").localeCompare(y.customer || ""));
    else if (adobeSort === "renewDate") list = [...list].sort((x, y) => (x.renewDate || "").localeCompare(y.renewDate || ""));
    return list;
  }, [adobeSchedule, adobeDismissedList, adobeSearch, adobeFilter, adobeSort, adobeDateFrom, adobeDateTo]);

  // Renewals tab — ALL subscriptions sorted by their renewDate
  // ─── LinkedIn subscriptions ───
  // Read straight off the sales table: a LinkedIn sale already carries period
  // and renewDate, so there is no second source of truth to keep in sync.
  const liList = useMemo(() => {
    return scopedSales
      .filter(a => isLinkedInService(a.service) && a.done && !a.refunded)
      .map(a => {
        const days = a.renewDate ? daysLeft(a.renewDate) : null;
        // Already renewed into a follow-on sale — no longer a live subscription
        const renewed = !!a.renewedAt;
        // Dismissed from Renewals = customer is not renewing; it stops expiring here too.
        const dismissed = !renewed && !!a.renewalDismissedAt;
        // period 0 = one-off (e.g. verification), -1 = lifetime — neither expires
        const recurring = a.period > 0 && !!a.renewDate && !renewed && !dismissed;
        let status = "one_time";
        if (renewed) status = "renewed";
        else if (a.period === -1) status = "lifetime";
        else if (recurring) {
          if (days < 0) status = "expired";
          else if (days === 0) status = "today";
          else if (days === 1) status = "tomorrow";
          else if (days <= 7) status = "soon";
          else status = "active";
        }
        if (dismissed) status = "dismissed";
        return { ...a, daysUntil: days, recurring, renewed, dismissed, liStatus: status };
      })
      .sort((a, b) => {
        // Expiring first; non-recurring sink to the bottom
        const av = a.recurring ? (a.daysUntil ?? 9999) : 99999;
        const bv = b.recurring ? (b.daysUntil ?? 9999) : 99999;
        return av - bv;
      });
  }, [scopedSales]);

  // ─── Renewals ───
  // Adobe is deliberately excluded: its renewals happen month-by-month inside a
  // single sale, which the Adobe tab tracks properly. Mixing it in here showed a
  // 6-month Adobe sale as one far-off date and hid the monthly work entirely.
  const renewalsList = useMemo(() => {
    return scopedSales
      .filter(a => a.done && a.period > 0 && a.renewDate && !a.refunded
        && (a.service || "").toLowerCase() !== "adobe")
      .map(a => {
        const days = daysLeft(a.renewDate);
        const renewed = !!a.renewedAt;
        const dismissed = !renewed && !!a.renewalDismissedAt;
        const closed = renewed || dismissed;
        // Urgency band drives grouping, colour and the action strip.
        let band;
        if (renewed) band = "renewed";
        else if (dismissed) band = "dismissed";
        else if (days < 0) band = "late";
        else if (days <= 7) band = "week";
        else if (days <= 30) band = "month";
        else band = "later";
        return {
          ...a,
          daysUntil: days,
          renewed,
          dismissed,
          closed,
          band,
          isOverdue: !closed && days < 0,
          isExpired: !closed && days < 0,
          needsReminder: !closed && days >= 0 && days <= 2,
          isUpcoming: !closed && days > 2 && days <= 30,
          status: renewed ? "Renewed" : dismissed ? "Won't renew" : (days < 0 ? "Overdue" : "Pending"),
          // How much of the term has elapsed, for the little progress bar.
          pct: (() => {
            if (closed) return 100;
            const total = (a.period || 1) * 30;
            const used = total - days;
            return Math.max(0, Math.min(100, Math.round((used / total) * 100)));
          })(),
        };
      });
  }, [scopedSales]);

  // How many Adobe subscriptions were moved out, so the tab can say where they went.
  const adobeRenewalCount = useMemo(
    () => scopedSales.filter(a => a.done && a.period > 0 && a.renewDate && !a.refunded
      && (a.service || "").toLowerCase() === "adobe" && !a.renewedAt).length,
    [scopedSales]
  );

  // Everything that needs a message today: already late, or due within 1 day.
  const renDueNow = useMemo(
    () => renewalsList
      .filter(a => !a.closed && a.daysUntil <= 1)
      .sort((x, y) => x.daysUntil - y.daysUntil),
    [renewalsList]
  );

  // Band totals in money, not just counts — the number that prompts action.
  const renStats = useMemo(() => {
    const sum = (arr) => arr.reduce((s, a) => s + (a.priceEGP || a.price || 0), 0);
    const late = renewalsList.filter(a => a.band === "late");
    const week = renewalsList.filter(a => a.band === "week");
    const month = renewalsList.filter(a => a.band === "month");
    const later = renewalsList.filter(a => a.band === "later");
    const renewedList = renewalsList.filter(a => a.renewed);
    const dismissedList = renewalsList.filter(a => a.dismissed);
    // Renewal rate: of the subscriptions that came due in the last 30 days, how
    // many were renewed. Deliberately keyed on the expiry date, not on when the
    // Renew button was pressed — a sale renewed late still counts for the month
    // it expired in, which is the month you are judging.
    // Sales expiring in the last 3 days are excluded: they have not had a fair
    // chance to be renewed yet and would drag the number down for no reason.
    const graceCut = addDays(todayStr(), -3);
    const cutoff = addMonths(todayStr(), -1);
    const dueRecently = renewalsList.filter(a =>
      (a.renewDate || "") >= cutoff && (a.renewDate || "") <= graceCut);
    const keptRecently = dueRecently.filter(a => a.renewed);
    return {
      late, week, month, later, renewedList, dismissedList,
      lateVal: sum(late), weekVal: sum(week), monthVal: sum(month), laterVal: sum(later),
      dueNowVal: sum(renDueNow),
      rate: dueRecently.length > 0 ? Math.round((keptRecently.length / dueRecently.length) * 100) : null,
      rateBase: dueRecently.length,
    };
  }, [renewalsList, renDueNow]);


  const renFilteredList = useMemo(() => {
    let list = renewalsList;
    if (renSearch) {
      const s = renSearch.toLowerCase();
      list = list.filter(a =>
        (a.customer || "").toLowerCase().includes(s)
        || (a.customerPhone || "").includes(s)
        || (a.customerEmail || "").toLowerCase().includes(s)
        || (a.service || "").toLowerCase().includes(s)
      );
    }
    if (renProduct !== "all") list = list.filter(a => a.service === renProduct);
    // Band filters. "all" hides renewed rows — they are history, and leaving them
    // in the default view is what made the old tab look full of dead entries.
    if (renFilter === "all") list = list.filter(a => !a.closed);
    else if (renFilter === "late") list = list.filter(a => a.band === "late");
    else if (renFilter === "week") list = list.filter(a => a.band === "week");
    else if (renFilter === "month") list = list.filter(a => a.band === "month");
    else if (renFilter === "later") list = list.filter(a => a.band === "later");
    else if (renFilter === "renewed") list = list.filter(a => a.renewed);
    else if (renFilter === "dismissed") list = list.filter(a => a.dismissed);
    // Legacy filter ids kept working so nothing breaks if one is still stored
    else if (renFilter === "overdue" || renFilter === "expired") list = list.filter(a => a.band === "late");
    else if (renFilter === "due") list = list.filter(a => !a.closed && a.needsReminder);
    else if (renFilter === "upcoming") list = list.filter(a => !a.closed && a.isUpcoming);
    if (renDateFrom) list = list.filter(a => (a.renewDate || "") >= renDateFrom);
    if (renDateTo) list = list.filter(a => (a.renewDate || "") <= renDateTo);
    // Sort
    if (renSort === "days") list = [...list].sort((x, y) => x.daysUntil - y.daysUntil);
    else if (renSort === "value") list = [...list].sort((x, y) => (y.priceEGP || y.price || 0) - (x.priceEGP || x.price || 0));
    else if (renSort === "name") list = [...list].sort((x, y) => (x.customer || "").localeCompare(y.customer || ""));
    else if (renSort === "renewDate") list = [...list].sort((x, y) => (x.renewDate || "").localeCompare(y.renewDate || ""));
    return list;
  }, [renewalsList, renSearch, renFilter, renSort, renProduct, renDateFrom, renDateTo]);

  const markAdobeMonthRenewed = (saleId, monthIndex) => {
    setSales(p => p.map(s => {
      if (s.id !== saleId) return s;
      const renewed = { ...(s.adobeRenewed || {}), [String(monthIndex)]: true };
      addLog("🎨 Adobe month " + monthIndex + " renewed: " + s.customer);
      return { ...s, adobeRenewed: renewed };
    }));
  };
  const unmarkAdobeMonthRenewed = (saleId, monthIndex) => {
    setSales(p => p.map(s => {
      if (s.id !== saleId) return s;
      const renewed = { ...(s.adobeRenewed || {}) };
      delete renewed[String(monthIndex)];
      return { ...s, adobeRenewed: renewed };
    }));
  };
  // ─── Dismiss Adobe month (customer doesn't want to renew) ───
  const dismissAdobeMonth = (saleId, monthIndex) => {
    const sale = sales.find(s => s.id === saleId);
    if (!sale) return;
    if (!confirm("Dismiss month " + monthIndex + " for " + sale.customer + "?\n\nThey'll be hidden from Adobe renewals (you can undo from filter: Dismissed).")) return;
    setSales(p => p.map(s => {
      if (s.id !== saleId) return s;
      const dismissed = { ...(s.adobeDismissed || {}), [String(monthIndex)]: true };
      return { ...s, adobeDismissed: dismissed };
    }));
    // Auto-dismiss matching notifications
    const adobeAlertId = "ad" + saleId + "-m" + monthIndex;
    const overdueAlertId = "ov" + saleId + "-m" + monthIndex;
    setDismissedN(p => {
      const next = [...p];
      if (!next.includes(adobeAlertId)) next.push(adobeAlertId);
      if (!next.includes(overdueAlertId)) next.push(overdueAlertId);
      return next;
    });
    addLog("🚫 Adobe month " + monthIndex + " dismissed: " + sale.customer);
  };
  const undismissAdobeMonth = (saleId, monthIndex) => {
    const sale = sales.find(s => s.id === saleId);
    if (!sale) return;
    setSales(p => p.map(s => {
      if (s.id !== saleId) return s;
      const dismissed = { ...(s.adobeDismissed || {}) };
      delete dismissed[String(monthIndex)];
      return { ...s, adobeDismissed: dismissed };
    }));
    addLog("↺ Adobe month " + monthIndex + " un-dismissed: " + sale.customer);
  };

  // Alerts / notifications
  const alerts = useMemo(() => {
    const t0 = todayStr();
    const tmr = dateToStr(new Date(Date.now() + 864e5));
    const baseSales = isAdmin ? sales : scopedSales;
    // Skip refunded and already-renewed sales: both have stopped being live
    // subscriptions, and nagging about them buries the alerts that matter.
    const liveSubs = baseSales.filter(a => a.done && a.renewDate && !a.refunded && !a.renewedAt && !a.renewalDismissedAt);
    const rn = liveSubs.filter(a => a.renewDate === t0 || a.renewDate === tmr);
    const ex = liveSubs.filter(a => daysLeft(a.renewDate) < 0);
    const pp = baseSales.filter(a => {
      const pi = a.checklist ? a.checklist.find(c => c.label.toLowerCase().includes("payment")) : null;
      return pi && !pi.checked;
    });
    const fu = baseSales.filter(a => a.followUp);
    const pendingProofs = baseSales.filter(a => a.proofStatus === "pending" || a.proofStatus === "claimed");
    const os = svcNames.filter(s => {
      const st = stockStatsByProduct[s] || { avail: 0, total: 0 };
      return st.total > 0 && st.avail === 0;
    });
    const allN = [];
    ex.forEach(a => allN.push({ id: "e" + a.id, t: "danger", m: "🚨 " + a.customer + " EXPIRED", saleId: a.id }));
    rn.forEach(a => allN.push({ id: "r" + a.id, t: "warn", m: "⏰ " + a.customer + " renews " + (a.renewDate === t0 ? "TODAY" : "TOMORROW"), saleId: a.id }));
    if (isAdmin) {
      adobePendingReminders.forEach(a => allN.push({ id: "ad" + a.alertId, t: "warn", m: "🎨 Adobe: " + a.customer + " month " + a.monthIndex + "/" + a.totalMonths, saleId: a.saleId }));
      adobeOverdue.forEach(a => allN.push({ id: "ov" + a.alertId, t: "danger", m: "🎨 OVERDUE: " + a.customer + " month " + a.monthIndex, saleId: a.saleId }));
      os.forEach(s => allN.push({ id: "o" + s, t: "danger", m: "📦 " + s + " out of stock!" }));
    }
    pendingProofs.forEach(a => allN.push({ id: "pp" + a.id, t: "warn", m: "📎 Proof pending: " + a.customer, saleId: a.id }));
    // 💼 LinkedIn — one day before expiry and on the day itself.
    // Blue so it reads apart from the amber/red alerts at a glance.
    baseSales.forEach(a => {
      if (!isLinkedInService(a.service) || !a.done || a.refunded || a.renewedAt || a.renewalDismissedAt) return;
      if (!(a.period > 0) || !a.renewDate) return;
      const d = daysLeft(a.renewDate);
      if (d !== 0 && d !== 1) return;
      allN.push({
        id: "li" + a.id,
        t: "linkedin",
        m: "💼 LinkedIn: " + a.customer + (d === 0 ? " expires TODAY" : " expires TOMORROW"),
        saleId: a.id,
      });
    });
    pp.forEach(a => allN.push({ id: "upc" + a.id, t: "warn", m: "💳 Payment not confirmed: " + a.customer + " (" + a.price + " " + (a.currency || "EGP") + ")", saleId: a.id }));
    // 💰 Partial payment dues — notify every day until cleared
    baseSales.forEach(s => {
      if (s.paymentStatus !== "partial_paid" || s.refunded) return;
      const remaining = getRemainingAmount(s);
      if (remaining <= 0) return;
      allN.push({
        id: "due" + s.id,
        t: "warn",
        m: "💰 Due " + remaining + " " + (s.currency || "EGP") + " from " + s.customer + " (" + s.service + ")",
        saleId: s.id,
      });
    });
    // 🎯 Adobe rental expiry alerts
    if (isAdmin || can("adobeTracker")) {
      adobeRentals.forEach(r => {
        if (r.status !== "active") return;
        const d = getCustomerDaysLeft(r);
        if (d === null) return;
        if (d < 0) {
          allN.push({ id: "arexp" + r.id, t: "danger", m: "🎯 Adobe rental EXPIRED: " + r.customer + " (" + Math.abs(d) + "d ago)" });
        } else if (d <= 7) {
          allN.push({ id: "arexp" + r.id, t: "warn", m: "🎯 Adobe expiring: " + r.customer + " (" + d + "d)" });
        }
      });
      // ⏳ Account life alerts (your supplier expiry — extend before it ends)
      adobeAccounts.forEach(a => {
        if (a.banned || !a.accountEndDate) return;
        const d = daysLeft(a.accountEndDate);
        if (d < 0) {
          allN.push({ id: "acexp" + a.id, t: "danger", m: "⏳ Account EXPIRED with supplier: " + a.email + " (" + Math.abs(d) + "d ago — extend!)" });
        } else if (d <= 7) {
          allN.push({ id: "acexp" + a.id, t: "warn", m: "⏳ Account expires in " + d + "d: " + a.email + " (extend!)" });
        }
      });
    }
    fu.forEach(a => allN.push({ id: "f" + a.id, t: "warn", m: "📞 " + a.customer, saleId: a.id }));
    // Filter out dismissed notifications
    const filteredAllN = allN.filter(n => !dismissedN.includes(n.id));
    return { rn, ex, pp, fu, os, pendingProofs, allN: filteredAllN };
  }, [sales, scopedSales, svcNames, stockStatsByProduct, adobePendingReminders, adobeOverdue, isAdmin, dismissedN, adobeRentals, adobeAccounts]);

  const unseenN = useMemo(() => alerts.allN.filter(n => !seenN.includes(n.id)), [alerts.allN, seenN]);

  // Time series for charts
  const calcTime = useCallback((sl) => {
    const n = new Date();
    const t0 = todayStr();
    const wR = getWeekRange(n);
    const mR = getMonthRange(n);
    const inR = (d, s, e) => d >= s && d <= e;
    const calc = (arr) => ({
      count: arr.length,
      rev: arr.reduce((s, x) => s + netRevEGP(x), 0),
      profit: arr.reduce((s, x) => s + (netRevEGP(x) - (x.costEGP || x.costPrice || 0)), 0),
    });
    // QTD: start of current quarter
    const quarterStart = new Date(n.getFullYear(), Math.floor(n.getMonth() / 3) * 3, 1);
    const qs = dateToStr(quarterStart);
    const wtdD = getDateRange(wR.s, t0).map(day => {
      const a = sl.filter(x => x.soldDate === day);
      const d = new Date(day);
      return { label: DAYS_SHORT[d.getDay()], count: a.length, rev: a.reduce((s, x) => s + netRevEGP(x), 0) };
    });
    const mtdD = getDateRange(mR.s, t0).map(day => {
      const a = sl.filter(x => x.soldDate === day);
      const d = new Date(day);
      return { label: "" + d.getDate(), count: a.length, rev: a.reduce((s, x) => s + netRevEGP(x), 0) };
    });
    const ytdM = [];
    for (let m = 0; m <= n.getMonth(); m++) {
      const ms = n.getFullYear() + "-" + String(m + 1).padStart(2, "0") + "-01";
      const me = dateToStr(new Date(n.getFullYear(), m + 1, 0));
      const f = sl.filter(a => a.soldDate && inR(a.soldDate, ms, me));
      ytdM.push({ label: MONTHS_SHORT[m], count: f.length, rev: f.reduce((s, x) => s + netRevEGP(x), 0) });
    }
    return {
      daily: calc(sl.filter(a => a.soldDate === t0)),
      weekly: calc(sl.filter(a => a.soldDate && inR(a.soldDate, wR.s, wR.e))),
      monthly: calc(sl.filter(a => a.soldDate && inR(a.soldDate, mR.s, mR.e))),
      quarterly: calc(sl.filter(a => a.soldDate && a.soldDate >= qs && a.soldDate <= t0)),
      yearly: calc(sl.filter(a => a.soldDate && a.soldDate.startsWith("" + n.getFullYear()))),
      wtdD, mtdD, ytdM,
    };
  }, []);
  const myTime = useMemo(() => calcTime(dashboardDone), [dashboardDone, calcTime]);

  // Customer health
  const custHealth = useCallback((name) => {
    const cs = scopedSales.filter(a => a.customer && a.customer.toLowerCase() === name.toLowerCase());
    if (!cs.length) return { s: 50, c: "#94a3b8", l: "New" };
    let sc = 50;
    const d = cs.filter(a => a.done);
    if (d.length > 0) sc += 15;
    if (d.length > 2) sc += 10;
    if (cs.some(a => a.followUp)) sc -= 20;
    if (cs.some(a => a.done && daysLeft(a.renewDate) < 0)) sc -= 25;
    sc = Math.max(0, Math.min(100, sc));
    return {
      s: sc,
      c: sc >= 70 ? "#16a34a" : sc >= 40 ? "#f59e0b" : "#dc2626",
      l: sc >= 70 ? "Healthy" : sc >= 40 ? "At Risk" : "Critical",
    };
  }, [scopedSales]);

  const custList = useMemo(() => {
    const seeAll = isAdmin || (memberActions && memberActions.customersViewAll);
    const visibleCustNames = seeAll ? null : new Set(scopedSales.map(a => (a.customer || "").toLowerCase()));
    const source = seeAll ? customers : customers.filter(c => visibleCustNames.has(c.name.toLowerCase()));
    return source.map(c => {
      const cs = sales.filter(a => a.customer && a.customer.toLowerCase() === c.name.toLowerCase());
      const d = cs.filter(a => a.done);
      const tv = d.reduce((s, a) => s + (a.priceEGP || a.price || 0), 0);
      return {
        ...c,
        tS: d.length,
        tV: tv,
        aS: cs.filter(a => a.done && daysLeft(a.renewDate) > 0).length,
        all: cs,
        h: custHealth(c.name),
      };
    }).sort((a, b) => b.tV - a.tV);
  }, [customers, scopedSales, sales, custHealth, isAdmin, memberActions]);

  const bundleStats = useMemo(() => {
    return bundles.map(b => {
      const bSales = sales.filter(a => a.service === b.name + " (Bundle)");
      const done = bSales.filter(a => a.done);
      const rev = done.reduce((s, a) => s + (a.priceEGP || a.price || 0), 0);
      return { ...b, sold: done.length, rev, pending: bSales.length - done.length };
    });
  }, [bundles, sales]);

  const avgRating = useMemo(() => {
    const vals = Object.values(feedback);
    if (!vals.length) return 0;
    return Math.round(vals.reduce((s, f) => s + f.rating, 0) / vals.length * 10) / 10;
  }, [feedback]);

  // Filtered sales for Sales tab
  const filteredSales = useMemo(() => {
    let sl = scopedSales;
    // Time period filter (applies first)
    if (salesPeriod !== "custom" && salesPeriod !== "all") {
      const now = new Date();
      const t0 = todayStr();
      if (salesPeriod === "today") {
        sl = sl.filter(a => a.soldDate === t0);
      } else if (salesPeriod === "week") {
        const wR = getWeekRange(now);
        sl = sl.filter(a => a.soldDate && a.soldDate >= wR.s && a.soldDate <= wR.e);
      } else if (salesPeriod === "month") {
        const mR = getMonthRange(now);
        sl = sl.filter(a => a.soldDate && a.soldDate >= mR.s && a.soldDate <= mR.e);
      } else if (salesPeriod === "year") {
        const y = now.getFullYear();
        sl = sl.filter(a => a.soldDate && a.soldDate.startsWith(String(y)));
      }
    }
    if (search) {
      const s = search.toLowerCase();
      sl = sl.filter(a =>
        (a.customer || "").toLowerCase().includes(s)
        || (a.customerPhone || "").includes(s)
        || (a.customerEmail || "").toLowerCase().includes(s)
        || (a.service || "").toLowerCase().includes(s)
        || (a.notes || "").toLowerCase().includes(s)
      );
    }
    if (salesFilterProd !== "all") sl = sl.filter(a => a.service === salesFilterProd);
    if (salesFilterPhone) {
      const p = salesFilterPhone.replace(/[^0-9]/g, "");
      if (p) sl = sl.filter(a => (a.customerPhone || "").replace(/[^0-9]/g, "").includes(p));
    }
    if (dFrom) sl = sl.filter(a => a.soldDate >= dFrom);
    if (dTo) sl = sl.filter(a => a.soldDate <= dTo);
    if (salesFilter === "pending") sl = sl.filter(a => !a.done);
    if (salesFilter === "done") sl = sl.filter(a => a.done);
    if (salesFilter === "followup") sl = sl.filter(a => a.followUp);
    if (salesFilter === "refunded") sl = sl.filter(a => a.refunded);
    if (salesFilter === "cancelled") sl = sl.filter(a => a.proofStatus === "rejected");
    if (salesFilter === "approved") sl = sl.filter(a => a.done && a.proofStatus === "approved");
    return sl;
  }, [scopedSales, search, dFrom, dTo, salesFilter, salesFilterProd, salesFilterPhone, salesPeriod]);

  // Filtered stock
  const stockFiltered = useMemo(() => {
    let r = stockRows;
    if (stockFilterProd !== "all") r = r.filter(x => x.product === stockFilterProd);
    if (stockView === "available") r = r.filter(x => !x.sold);
    if (stockView === "sold") r = r.filter(x => x.sold);
    if (stockSearch) {
      const s = stockSearch.toLowerCase();
      r = r.filter(x =>
        (x.email || "").toLowerCase().includes(s)
        || (x.product || "").toLowerCase().includes(s)
        || (x.note || "").toLowerCase().includes(s)
      );
    }
    return r;
  }, [stockRows, stockView, stockFilterProd, stockSearch]);

  const stockTotalAvail = stockRows.filter(r => !r.sold).length;
  const stockTotalSold = stockRows.filter(r => r.sold).length;

  // Filtered tasks
  const visibleTasks = useMemo(() => {
    if (isAdmin) return tasks;
    if (memberActions && memberActions.tasksViewAll) return tasks;
    return tasks.filter(tk => tk.assignedTo === memberId);
  }, [tasks, isAdmin, memberId, memberActions]);

  const tasksByStatus = useMemo(() => {
    const g = { todo: [], inprogress: [], done: [] };
    visibleTasks.forEach(tk => {
      const s = tk.status || "todo";
      if (g[s]) g[s].push(tk);
    });
    return g;
  }, [visibleTasks]);

  const overdueTasks = useMemo(() => {
    return visibleTasks.filter(tk =>
      (tk.status || "todo") !== "done" && tk.deadline && tk.deadline < todayStr()
    );
  }, [visibleTasks]);

  // Commission report
  const commissionPeriodRange = useMemo(() => {
    const n = new Date();
    if (commissionPeriod === "thisMonth") return getMonthRange(n);
    if (commissionPeriod === "lastMonth") {
      const prev = new Date(n.getFullYear(), n.getMonth() - 1, 1);
      return getMonthRange(prev);
    }
    if (commissionPeriod === "thisYear") return { s: n.getFullYear() + "-01-01", e: n.getFullYear() + "-12-31" };
    if (commissionPeriod === "allTime") return { s: "2000-01-01", e: "2099-12-31" };
    return getMonthRange(n);
  }, [commissionPeriod]);

  const commissionReport = useMemo(() => {
    const { s, e } = commissionPeriodRange;
    const inRange = (d) => d >= s && d <= e;
    // Helper: net price after refund
    const netPrice = netRevEGP;
    // Members only see their own row
    const viewTeam = (isAdmin || (memberActions && memberActions.viewCommissionAll)) ? team : team.filter(m => m.id === memberId);
    return viewTeam.map(m => {
      const memberSales = sales.filter(a => a.done && a.assignedTo === m.id && inRange(a.soldDate));
      const revenue = memberSales.reduce((sum, a) => sum + netPrice(a), 0);
      const grossRevenue = memberSales.reduce((sum, a) => sum + (a.priceEGP || a.price || 0), 0);
      const refundedAmount = memberSales.reduce((sum, a) => sum + refundEGP(a), 0);
      const cost = memberSales.reduce((sum, a) => sum + (a.costEGP || a.costPrice || 0), 0);
      const profit = revenue - cost;
      const rate = m.commissionRate || 0;
      const base = m.commissionBase || "revenue";
      let commission = 0;
      if (base === "revenue") commission = Math.round(revenue * rate / 100);
      else if (base === "profit") commission = Math.round(profit * rate / 100);
      else if (base === "fixed") {
        // Fixed: don't count fully-refunded sales
        const countableSales = memberSales.filter(a => !(a.refunded && a.refundType === "full"));
        commission = countableSales.length * rate;
      }
      return {
        ...m,
        salesCount: memberSales.length,
        revenue, grossRevenue, refundedAmount,
        profit, commission, sales: memberSales,
      };
    });
  }, [team, sales, commissionPeriodRange, isAdmin, memberId, memberActions]);

  const totalCommissions = useMemo(
    () => commissionReport.reduce((s, m) => s + m.commission, 0),
    [commissionReport]
  );

  // Visible sidebar tabs based on role
  const allTabs = [
    { id: "dashboard",    label: "Dashboard",  icon: "📊", memberKey: "dashboard" },
    { id: "mrr",          label: "MRR",        icon: "💹", memberKey: null },
    { id: "services",     label: "Services",   icon: "⚙️", memberKey: null },
    { id: "sales_entry",  label: "Sales",      icon: "🔑", memberKey: "sales" },
    { id: "bundles",      label: "Bundles",    icon: "📦", memberKey: null },
    { id: "customers",    label: "Customers",  icon: "👤", memberKey: "customers" },
    { id: "adobe",        label: "Adobe",      icon: "🎨", memberKey: "adobe" },
    { id: "adobeTracker", label: "Adobe Tracker", icon: "🎯", memberKey: "adobeTracker" },
    { id: "liTracker",    label: "LinkedIn Tracker", icon: "💼", memberKey: "liTracker" },
    { id: "saleIntake",   label: "Sale Intake",   icon: "🧾", memberKey: "saleIntake" },
    { id: "renewals",     label: "Renewals",   icon: "🔄", memberKey: "renewals" },
    { id: "tasks",        label: "Tasks",      icon: "✅", memberKey: "tasks" },
    { id: "team",         label: "Team",       icon: "👥", memberKey: null },
    { id: "commission",   label: "Commission", icon: "💰", memberKey: "commission" },
    { id: "expenses",     label: "Expenses",   icon: "🧾", memberKey: null },
    { id: "suppliers",    label: "Suppliers",  icon: "🏪", memberKey: "suppliers" },
    { id: "stock",        label: "Stock",      icon: "📦", memberKey: "stock" },
    { id: "reports",      label: "Reports",    icon: "📈", memberKey: null },
    { id: "watemplates",  label: "WA Templates", icon: "💬", memberKey: "watemplates" },
    { id: "logs",         label: "Activity",   icon: "📜", memberKey: null },
    { id: "guide",        label: "Guide",      icon: "📋", memberKey: "guide" },
  ];
  const visTabs = isAdmin
    ? allTabs
    : allTabs.filter(tb => tb.memberKey && memberPerms && memberPerms[tb.memberKey]);

  // Get current tab info for mobile top bar
  const currentTab = visTabs.find(tb => tb.id === tab) || visTabs[0] || { label: "—", icon: "" };

  // Mobile bottom nav: show 4 most-used tabs + "More"
  const pickMobileNavTabs = () => {
    if (isAdmin) {
      const preferred = ["dashboard", "sales_entry", "tasks", "customers"];
      return preferred.map(id => visTabs.find(v => v.id === id)).filter(Boolean);
    } else {
      // Members: show whatever's in their first 4 allowed tabs
      return visTabs.slice(0, 4);
    }
  };
  const mobileNavTabs = pickMobileNavTabs();

  const saveBlocked = syncStatus === "error" && !canSaveNow().ok;
  const syncColor = syncStatus === "saved" ? t.success : syncStatus === "saving" ? t.warning : t.danger;
  const syncLabel = syncStatus === "saved" ? "☁️ Synced"
    : syncStatus === "saving" ? "Saving..."
    : saveBlocked ? "🛑 Saving off — tap to reload"
    : "⚠️ Will retry";

  // ═══ Warn user if they try to close tab while saves are pending ═══
  useEffect(() => {
    const handler = (e) => {
      if (syncStatus === "saving" || syncStatus === "error" || pendingData) {
        e.preventDefault();
        e.returnValue = "You have unsaved changes. They're saved on this device but not to the cloud. Are you sure?";
        return e.returnValue;
      }
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [syncStatus]);

  // Force-save on demand (manual retry)
  const forceSyncNow = useCallback(async () => {
    if (!workspaceOwnerId || saveInFlight) return;
    // Same guards as the autosave. This button is reachable exactly when a load
    // has failed, so without them one tap would push the empty state to the cloud.
    const gate = canSaveNow();
    if (!gate.ok) {
      // Tapping the banner is the one action available here, so it must lead
      // somewhere. Repeating the same error is a dead end.
      if (!loadSucceededRef.current) {
        if (confirm("⚠️ Sync blocked\n\n" + gate.reason + "\n\nPress OK to reload and try again.")) {
          window.location.reload();
        }
        return;
      }
      alert("⚠️ Sync blocked\n\n" + gate.reason);
      return;
    }
    rememberGoodCounts();
    const dataToSave = {
      services, sales, sConf, stockRows, guides, checklist, customers, logs,
      dark, comments, expenses, tasks, bundles, feedback, waTemplates, team,
      dismissedN, seenN, suppliers, adobeAccounts, adobeRentals, saleIntakes,
    };
    // A tap is the user asking to try now: skip the remaining wait, but use
    // the autosave's own save so a failure lands back on the backoff.
    clearTimeout(retryTimer);
    retryTimer = null;
    saveFailures = 0;
    pendingData = dataToSave;
    setSyncStatus("saving");
    if (kickSave) kickSave();
  }, [workspaceOwnerId, services, sales, sConf, stockRows, guides, checklist, customers, logs, dark, comments, expenses, tasks, bundles, feedback, waTemplates, team, dismissedN, seenN, suppliers, adobeAccounts, adobeRentals, saleIntakes]);

  // ═══════════════════════════════════════════════════════════════════
  // 🟢 APP SHELL — Navigation + Content
  // ═══════════════════════════════════════════════════════════════════

  // Auth-based screens (rendered after all hooks are called)
  if (authStatus === "loading") return renderLoading();
  if (authStatus === "login") return renderLogin();
  if (accessDenied) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center",
                    background: "#0f172a", color: "#e2e8f0", fontFamily: "system-ui, sans-serif", padding: 24 }}>
        <div style={{ maxWidth: 380, textAlign: "center" }}>
          <div style={{ fontSize: 40, marginBottom: 12 }}>🔒</div>
          <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>No access</div>
          <div style={{ fontSize: 14, color: "#94a3b8", marginBottom: 20 }}>
            {(currentUser && currentUser.email) || "This account"} is not on the team.
            Ask the admin to add you, then sign in again.
          </div>
          <button onClick={handleSignOut}
            style={{ padding: "10px 20px", borderRadius: 8, border: "none", background: "#2f7d78",
                     color: "#fff", fontWeight: 700, cursor: "pointer" }}>Log out</button>
        </div>
      </div>
    );
  }

  return (
    <div style={{
      display: "flex",
      flexDirection: isMobile ? "column" : "row",
      height: "100vh",
      fontFamily: "'Inter',system-ui,sans-serif",
      background: t.bg,
      color: t.text,
      overflow: "hidden",
    }}>
      {/* ─────────────── DESKTOP SIDEBAR ─────────────── */}
      {!isMobile && (
        <div style={{
          width: sideOpen ? 220 : 56,
          background: "#1a2e44",
          color: "#fff",
          display: "flex",
          flexDirection: "column",
          transition: "width 0.2s",
          flexShrink: 0,
          overflow: "hidden",
        }}>
          {/* Logo + collapse toggle */}
          <div
            style={{
              padding: sideOpen ? "14px 14px 8px" : "14px 10px 8px",
              display: "flex",
              alignItems: "center",
              gap: 10,
              cursor: "pointer",
              borderBottom: "1px solid rgba(255,255,255,0.05)",
            }}
            onClick={() => setSideOpen(!sideOpen)}
          >
            <div style={{
              width: 32, height: 32, borderRadius: 8, background: "#2a9d8f",
              display: "flex", alignItems: "center", justifyContent: "center",
              fontWeight: 800, fontSize: 12, color: "#fff", flexShrink: 0,
            }}>PS</div>
            {sideOpen && (
              <div>
                <div style={{ fontWeight: 700, fontSize: 14 }}>ProSkill</div>
                <div style={{ fontSize: 8, color: "#2a9d8f", fontWeight: 600, letterSpacing: 1.5 }}>DIGITAL AGENCY</div>
                <div style={{
                  fontSize: 10, color: "#0f172a", fontWeight: 800,
                  background: "#f59e0b", borderRadius: 4,
                  padding: "1px 6px", marginTop: 2, display: "inline-block",
                }}>{BUILD_TAG}</div>
              </div>
            )}
          </div>

          {/* Sync status */}
          {sideOpen && (
            <div
              onClick={syncStatus === "error" ? forceSyncNow : undefined}
              title={syncStatus === "error" ? "Click to retry save now" : ""}
              style={{
                padding: "8px 14px", display: "flex", alignItems: "center", gap: 6,
                cursor: syncStatus === "error" ? "pointer" : "default",
              }}
            >
              <div style={{
                width: 8, height: 8, borderRadius: "50%",
                background: syncColor,
              }} />
              <span style={{ fontSize: 10, color: syncColor, fontWeight: 600 }}>{syncLabel}</span>
              {syncStatus === "error" && !saveBlocked && <span style={{ fontSize: 10, color: "#f59e0b", marginLeft: "auto" }}>Tap to retry</span>}
            </div>
          )}

          {/* Role badge */}
          {sideOpen && (
            <div style={{
              margin: "0 14px 6px",
              padding: "6px 10px",
              background: isAdmin ? "rgba(42,157,143,0.15)" : "rgba(245,158,11,0.15)",
              borderRadius: 6,
              fontSize: 10,
              fontWeight: 700,
              color: isAdmin ? "#2a9d8f" : "#fbbf24",
              textAlign: "center",
              letterSpacing: 1,
            }}>{isAdmin ? "👑 ADMIN" : "👤 MEMBER"}</div>
          )}

          {/* Tab list */}
          <div style={{ flex: 1, padding: "4px 0", overflowY: "auto", position: "relative" }}>
            {visTabs.map(tb => {
              const active = tab === tb.id;
              return (
                <div
                  key={tb.id}
                  onClick={() => setTab(tb.id)}
                  style={{
                    display: "flex", alignItems: "center", gap: 10,
                    padding: sideOpen ? "7px 14px" : "7px 18px",
                    cursor: "pointer",
                    background: active ? "rgba(42,157,143,0.18)" : "transparent",
                    borderLeft: active ? "3px solid #2a9d8f" : "3px solid transparent",
                    color: active ? "#fff" : "#94a3b8",
                    fontSize: 12,
                    fontWeight: active ? 700 : 500,
                    minHeight: 34,
                  }}
                >
                  <span style={{ fontSize: 15, flexShrink: 0 }}>{tb.icon}</span>
                  {sideOpen && <span>{tb.label}</span>}
                  {sideOpen && tb.id === "tasks" && overdueTasks.length > 0 && (
                    <span style={{
                      marginLeft: "auto", background: "#ef4444", color: "#fff",
                      borderRadius: 8, padding: "1px 6px", fontSize: 9, fontWeight: 700,
                    }}>{overdueTasks.length}</span>
                  )}
                </div>
              );
            })}

            {/* Follow-up shortcut (admin only) */}
            {isAdmin && sideOpen && (
              <div
                onClick={() => setShowFU(true)}
                style={{
                  display: "flex", alignItems: "center", gap: 10,
                  padding: "10px 14px", cursor: "pointer",
                  color: "#f59e0b", fontSize: 12, fontWeight: 600,
                  borderTop: "1px solid rgba(255,255,255,0.05)",
                  marginTop: 4, minHeight: 40,
                }}
              >
                <span style={{ fontSize: 16 }}>📞</span>
                <span>Follow Up</span>
                {alerts.fu.length > 0 && (
                  <span style={{
                    marginLeft: "auto", background: "#f59e0b", color: "#fff",
                    borderRadius: 8, padding: "1px 6px", fontSize: 9, fontWeight: 700,
                  }}>{alerts.fu.length}</span>
                )}
              </div>
            )}
          </div>

          {/* Footer actions */}
          <div style={{ padding: sideOpen ? "10px 14px" : "10px 6px", borderTop: "1px solid rgba(255,255,255,0.08)" }}>
            {sideOpen && (
              <div style={{ fontSize: 10, color: "#94a3b8", marginBottom: 8, wordBreak: "break-all" }}>
                {cU ? cU.name : ""}
              </div>
            )}
            <div style={{
              display: "flex",
              gap: sideOpen ? 8 : 4,
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: sideOpen ? "flex-start" : "center",
            }}>
              <span
                onClick={() => setShowNotif(true)}
                title="Notifications"
                style={{ cursor: "pointer", fontSize: 15, position: "relative", minHeight: 28, display: "inline-flex", alignItems: "center" }}
              >
                🔔
                {unseenN.length > 0 && (
                  <span style={{
                    position: "absolute", top: -3, right: -6,
                    background: "#ef4444", color: "#fff",
                    borderRadius: 6, padding: "0 4px", fontSize: 8, fontWeight: 700,
                  }}>{unseenN.length}</span>
                )}
              </span>
              <span onClick={() => setDark(!dark)} title={dark ? "Light" : "Dark"} style={{ cursor: "pointer", fontSize: 14, minHeight: 28, display: "inline-flex", alignItems: "center" }}>
                {dark ? "☀️" : "🌙"}
              </span>
              {isAdmin && (
                <span onClick={() => setShowBackup(true)} title="Backup" style={{ cursor: "pointer", fontSize: 14, minHeight: 28, display: "inline-flex", alignItems: "center" }}>💾</span>
              )}
              {isAdmin && (
                <span onClick={() => setShowTemplates({ sale: null })} title="WA Templates" style={{ cursor: "pointer", fontSize: 14, minHeight: 28, display: "inline-flex", alignItems: "center" }}>💬</span>
              )}
              {sideOpen && (
                <span onClick={handleSignOut} style={{ fontSize: 10, color: "#94a3b8", cursor: "pointer", marginLeft: "auto" }}>Logout</span>
              )}
              {isAdmin && undoStack.length > 0 && sideOpen && (
                <span
                  onClick={() => {
                    const last = undoStack[undoStack.length - 1];
                    setSales(p => [last, ...p]);
                    setUndoStack(p => p.slice(0, -1));
                  }}
                  style={{ fontSize: 10, color: "#f59e0b", cursor: "pointer" }}
                >↩ Undo</span>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ─────────────── MOBILE TOP BAR ─────────────── */}
      {isMobile && (
        <div style={{
          background: "#1a2e44",
          padding: "14px 16px",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexShrink: 0,
          boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
        }}>
          {/* Left: logo + tab name */}
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1 }}>
            <div
              onClick={() => setShowMoreMenu(true)}
              style={{
                width: 34, height: 34, borderRadius: 8, background: "#2a9d8f",
                display: "flex", alignItems: "center", justifyContent: "center",
                fontWeight: 800, fontSize: 13, color: "#fff", flexShrink: 0,
                cursor: "pointer", WebkitTapHighlightColor: "transparent",
              }}
              title="Open menu"
            >PS</div>
            <div style={{ minWidth: 0 }}>
              <div style={{ color: "#fff", fontWeight: 700, fontSize: 15, display: "flex", alignItems: "center", gap: 6 }}>
                <span style={{ fontSize: 16 }}>{currentTab.icon}</span>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{currentTab.label}</span>
              </div>
              <div
                onClick={syncStatus === "error" ? forceSyncNow : undefined}
                style={{
                  color: syncColor, fontSize: 10, display: "flex", alignItems: "center", gap: 4,
                  cursor: syncStatus === "error" ? "pointer" : "default",
                  textDecoration: syncStatus === "error" ? "underline" : "none",
                }}
              >
                <div style={{ width: 6, height: 6, borderRadius: "50%", background: syncColor }} />
                {syncLabel} {syncStatus === "error" ? "· TAP" : ""}
              </div>
            </div>
          </div>

          {/* Right: actions */}
          <div style={{ display: "flex", gap: 12, alignItems: "center", flexShrink: 0 }}>
            <span
              onClick={() => setShowNotif(true)}
              style={{ cursor: "pointer", fontSize: 22, color: "#fff", position: "relative", padding: 4 }}
            >
              🔔
              {unseenN.length > 0 && (
                <span style={{
                  position: "absolute", top: -2, right: -4,
                  background: "#ef4444", color: "#fff",
                  borderRadius: 8, padding: "1px 5px", fontSize: 9, fontWeight: 700,
                  minWidth: 14, textAlign: "center",
                }}>{unseenN.length}</span>
              )}
            </span>
            {isAdmin && (
              <span
                onClick={() => setShowFU(true)}
                style={{ cursor: "pointer", fontSize: 22, color: "#fff", position: "relative", padding: 4 }}
              >
                📞
                {alerts.fu.length > 0 && (
                  <span style={{
                    position: "absolute", top: -2, right: -4,
                    background: "#f59e0b", color: "#fff",
                    borderRadius: 8, padding: "1px 5px", fontSize: 9, fontWeight: 700,
                    minWidth: 14, textAlign: "center",
                  }}>{alerts.fu.length}</span>
                )}
              </span>
            )}
            <span onClick={() => setDark(!dark)} style={{ cursor: "pointer", fontSize: 20, color: "#fff", padding: 4 }}>
              {dark ? "☀️" : "🌙"}
            </span>
          </div>
        </div>
      )}

      {/* ─────────────── MAIN CONTENT AREA ─────────────── */}
      <div style={{
        flex: 1,
        overflow: "auto",
        padding: isMobile ? "16px 14px" : "20px 24px",
        paddingBottom: isMobile ? 88 : 20, // leave room for mobile bottom nav
        WebkitOverflowScrolling: "touch",
      }}>
        {/* ═══════════════════════════════════════════════════════════════
             🪟 MODALS (shared across tabs)
             ═══════════════════════════════════════════════════════════════ */}

        {/* ─── NOTIFICATIONS PANEL ─── */}
        {showNotif && (
          <div
            onClick={() => setShowNotif(false)}
            style={{
              position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
              display: "flex", justifyContent: "flex-end",
              zIndex: 999,
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                width: isMobile ? "100%" : 360,
                maxWidth: "100%",
                background: t.cardBg,
                height: "100%",
                overflow: "auto",
                padding: isMobile ? 20 : 18,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                {isMobile && (
                  <button onClick={() => setShowNotif(false)} style={{ ...t.btnGhost, padding: "10px 14px", fontSize: t.fs.base, fontWeight: 700, flexShrink: 0 }}>← Back</button>
                )}
                <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1, minWidth: 0 }}>🔔 Notifications</h3>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  {alerts.allN.length > 0 && (
                    <button onClick={() => setSeenN(alerts.allN.map(n => n.id))} style={{ ...t.btnGhost, padding: "6px 12px", fontSize: t.fs.sm }}>Read all</button>
                  )}
                  {!isMobile && (
                    <span onClick={() => setShowNotif(false)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted, padding: 4 }}>✕</span>
                  )}
                </div>
              </div>
              {alerts.allN.length === 0 && (
                <div style={{ textAlign: "center", padding: "40px 20px", color: t.textMuted }}>
                  <div style={{ fontSize: 40, marginBottom: 10 }}>✅</div>
                  <p style={{ margin: 0, fontSize: t.fs.base }}>All clear — nothing urgent!</p>
                </div>
              )}
              {alerts.allN.map(n => {
                const linkedSale = n.saleId ? sales.find(s => s.id === n.saleId) : null;
                return (
                  <div key={n.id} style={{
                    padding: "12px 14px",
                    marginBottom: 8,
                    background: seenN.includes(n.id) ? (t.dark ? "#0f172a" : "#f5f7f9")
                      : n.t === "linkedin" ? (t.dark ? "#0c2a45" : "#eff6ff")
                      : n.t === "danger" ? (t.dark ? "#450a0a" : "#fef2f2")
                      : (t.dark ? "#422006" : "#fffbeb"),
                    borderLeft: "3px solid " + (n.t === "linkedin" ? LI_BLUE : n.t === "danger" ? t.danger : t.warning),
                    borderRadius: 8,
                    opacity: seenN.includes(n.id) ? 0.7 : 1,
                  }}>
                    <p style={{ margin: "0 0 8px", fontSize: t.fs.base, color: n.t === "linkedin" ? LI_BLUE : n.t === "danger" ? t.danger : "#b45309", fontWeight: 500 }}>{n.m}</p>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {linkedSale && (
                        <button
                          onClick={() => {
                            setSelSale(linkedSale);
                            setShowNotif(false);
                          }}
                          style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}
                        >👁 View</button>
                      )}
                      <button
                        onClick={() => setSeenN(p => p.includes(n.id) ? p : [...p, n.id])}
                        style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}
                      >{seenN.includes(n.id) ? "✓ Read" : "Mark read"}</button>
                      <button
                        onClick={() => {
                          setDismissedN(p => p.includes(n.id) ? p : [...p, n.id]);
                          setSeenN(p => p.includes(n.id) ? p : [...p, n.id]);
                        }}
                        style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28, color: t.danger, borderColor: t.danger }}
                      >✕ Dismiss</button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* ─── FOLLOW-UP LIST (admin only) ─── */}
        {showFU && (
          <div
            onClick={() => setShowFU(false)}
            style={{
              position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
              display: "flex", alignItems: "center", justifyContent: "center",
              zIndex: 999, padding: isMobile ? 0 : 20,
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                ...t.card,
                width: isMobile ? "100%" : 560,
                maxWidth: "100%",
                maxHeight: isMobile ? "100vh" : "85vh",
                height: isMobile ? "100vh" : "auto",
                overflow: "auto",
                borderRadius: isMobile ? 0 : 14,
                padding: isMobile ? 20 : 22,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                {isMobile && (
                  <button onClick={() => setShowFU(false)} style={{ ...t.btnGhost, padding: "10px 14px", fontSize: t.fs.base, fontWeight: 700, flexShrink: 0 }}>← Back</button>
                )}
                <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1, minWidth: 0 }}>📞 Follow Up ({alerts.fu.length})</h3>
                {!isMobile && (
                  <span onClick={() => setShowFU(false)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted, padding: 4 }}>✕</span>
                )}
              </div>
              {alerts.fu.length === 0 ? (
                <div style={{ textAlign: "center", padding: "40px 20px", color: t.textMuted }}>
                  <div style={{ fontSize: 40, marginBottom: 10 }}>🎉</div>
                  <p style={{ margin: 0, fontSize: t.fs.base }}>Nobody needs a follow-up right now!</p>
                </div>
              ) : alerts.fu.map(a => (
                <div key={a.id} style={{ ...t.cardCompact, marginBottom: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, flexWrap: "wrap" }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: t.fs.md, fontWeight: 700, marginBottom: 4 }}>{a.customer}</div>
                      <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>
                        {svcIcon(a.service)} {a.service} · {a.price} {a.currency || "EGP"}
                      </div>
                      {a.customerPhone && <div style={{ fontSize: t.fs.sm, color: t.primary, marginTop: 2 }}>📞 {a.customerPhone}</div>}
                      {a.notes && <p style={{ margin: "4px 0 0", fontSize: t.fs.sm, color: t.warning, fontStyle: "italic" }}>📝 {a.notes}</p>}
                    </div>
                    {a.customerPhone && (
                      <a
                        href={waLink(a.customerPhone, "Hi " + a.customer + ", just checking in about your " + a.service + " subscription.")}
                        target="_blank"
                        rel="noreferrer"
                        style={t.btnWA}
                      >📱 WA</a>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ─── SALE DETAIL MODAL ─── */}
        {selSale && (
          <div
            onClick={() => setSelSale(null)}
            style={{
              position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
              display: "flex", alignItems: "center", justifyContent: "center",
              zIndex: 998, padding: isMobile ? 0 : 20,
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                ...t.card,
                width: isMobile ? "100%" : 460,
                maxWidth: "100%",
                maxHeight: isMobile ? "100vh" : "90vh",
                height: isMobile ? "100vh" : "auto",
                overflow: "auto",
                borderRadius: isMobile ? 0 : 14,
                padding: isMobile ? 20 : 22,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                {isMobile && (
                  <button
                    onClick={() => setSelSale(null)}
                    style={{
                      ...t.btnGhost,
                      padding: "10px 14px",
                      fontSize: t.fs.base,
                      fontWeight: 700,
                      flexShrink: 0,
                    }}
                  >← Back</button>
                )}
                <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>{svcIcon(selSale.service)} {selSale.service}</h3>
                {!isMobile && (
                  <span onClick={() => setSelSale(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted, padding: 4 }}>✕</span>
                )}
              </div>

              {/* Summary */}
              <div style={{ background: t.cardBg2, borderRadius: 10, padding: 14, marginBottom: 14, fontSize: t.fs.base, lineHeight: 1.6 }}>
                {/* Status badge */}
                {(() => {
                  const st = subStatus(selSale);
                  if (st === "unknown" || st === "pending") return null;
                  const c = statusColor(st, t);
                  let extra = "";
                  if (st === "active" && selSale.renewDate) {
                    extra = " · " + daysLeft(selSale.renewDate) + " days left";
                  } else if (st === "expiring_soon") {
                    extra = " · " + daysLeft(selSale.renewDate) + " days left";
                  } else if (st === "expired") {
                    extra = " · expired " + Math.abs(daysLeft(selSale.renewDate)) + " days ago";
                  } else if (st === "under_maintenance" && selSale.maintenanceSetBy) {
                    extra = " · by " + selSale.maintenanceSetBy;
                  }
                  return (
                    <div style={{
                      background: c + "22", color: c,
                      padding: "8px 12px", borderRadius: 8, fontWeight: 700,
                      marginBottom: 10, textAlign: "center", fontSize: t.fs.sm,
                    }}>
                      {statusLabel(st)}{extra}
                    </div>
                  );
                })()}
                {selSale.refunded && (
                  <div style={{
                    background: t.warning + "22", color: t.warning,
                    padding: "8px 12px", borderRadius: 8, fontWeight: 700,
                    marginBottom: 10, textAlign: "center", fontSize: t.fs.sm,
                  }}>
                    ↩️ {selSale.refundType === "partial" ? "PARTIAL " : "FULL "}REFUND
                    &nbsp;· {selSale.refundAmount} {selSale.currency || "EGP"}
                    &nbsp;· {selSale.refundDate}
                    {selSale.refundedBy && <div style={{ fontSize: t.fs.xs, fontWeight: 400, marginTop: 2 }}>by {selSale.refundedBy}</div>}
                  </div>
                )}
                <div><strong>Customer:</strong> {selSale.customer}</div>
                {selSale.customerPhone && <div><strong>Phone:</strong> {selSale.customerPhone}</div>}
                {selSale.customerEmail && <div><strong>Email:</strong> {selSale.customerEmail}</div>}
                {selSale.vendor && <div><strong>🏪 Vendor:</strong> {selSale.vendor}</div>}

                {/* Adobe Tracker linked rental info */}
                {selSale.service === "Adobe" && selSale.adobeAccountId && (() => {
                  const acc = adobeAccounts.find(a => a.id === selSale.adobeAccountId);
                  const rental = adobeRentals.find(r => r.saleId === selSale.id);
                  if (!acc) return null;
                  const d = rental ? getCustomerDaysLeft(rental) : null;
                  const stColor = d === null ? t.textMuted : d < 0 ? t.danger : d <= 7 ? "#f97316" : t.success;
                  return (
                    <div style={{ marginTop: 8, padding: 10, background: t.cardBg2, borderRadius: 8, fontSize: t.fs.sm }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                        <strong style={{ color: t.primary }}>🎯 Adobe Account</strong>
                        {rental && (
                          <span style={{ color: stColor, fontWeight: 700, fontSize: t.fs.xs }}>
                            {d === null ? "—" : d < 0 ? Math.abs(d) + "d ago" : d + " days left"}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, wordBreak: "break-word" }}>
                        📧 {acc.email}
                      </div>
                      {rental && (
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                          {rental.startDate} → {rental.endDate} · {rental.planMonths}m
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Partial Payments History */}
                {(selSale.partialPayments && selSale.partialPayments.length > 0) && (() => {
                  const paid = selSale.partialPayments.reduce((s, p) => s + (p.amount || 0), 0);
                  const remaining = (selSale.price || 0) - paid;
                  const fullyPaid = remaining <= 0;
                  return (
                    <div style={{ marginTop: 8, padding: 10, background: t.cardBg2, borderRadius: 8 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
                        <strong style={{ color: fullyPaid ? t.success : t.warning, fontSize: t.fs.sm }}>
                          💰 {fullyPaid ? "Fully Paid" : "Partial Paid"}
                        </strong>
                        <span style={{ fontSize: t.fs.sm, fontWeight: 700 }}>
                          {paid} / {selSale.price} {selSale.currency || "EGP"}
                        </span>
                      </div>
                      {/* Progress bar */}
                      <div style={{ height: 6, background: t.border, borderRadius: 3, overflow: "hidden", marginBottom: 8 }}>
                        <div style={{
                          height: "100%",
                          width: (selSale.price > 0 ? Math.min(100, (paid / selSale.price) * 100) : 0) + "%",
                          background: fullyPaid ? t.success : t.warning,
                          transition: "width 0.3s",
                        }} />
                      </div>
                      {!fullyPaid && (
                        <div style={{ fontSize: t.fs.xs, color: t.warning, marginBottom: 8, fontWeight: 700 }}>
                          ⚠️ Remaining: {remaining} {selSale.currency || "EGP"}
                        </div>
                      )}
                      {selSale.partialPayments.map(pp => (
                        <div key={pp.id} style={{ fontSize: t.fs.xs, padding: "6px 8px", background: t.cardBg, borderRadius: 4, marginBottom: 4, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <strong>{pp.type === "deposit" ? "🟡 Deposit" : "🟢 Final"}: {pp.amount} {selSale.currency || "EGP"}</strong>
                            <div style={{ color: t.textMuted, fontSize: t.fs.xs }}>
                              {new Date(pp.approvedAt).toLocaleDateString()} · {pp.approvedBy}
                              {pp.note && " · " + pp.note}
                            </div>
                            {pp.proof && pp.proof.data && (
                              <a href={pp.proof.data} target="_blank" rel="noreferrer" style={{ color: t.primary, fontSize: t.fs.xs }}>📎 View proof</a>
                            )}
                          </div>
                          {isAdmin && (
                            <button onClick={() => removePartialPayment(selSale.id, pp.id)} style={{ ...t.btnGhost, padding: "2px 6px", fontSize: t.fs.xs, color: t.danger }}>✕</button>
                          )}
                        </div>
                      ))}
                    </div>
                  );
                })()}
                <div>
                  <strong>Price:</strong> {selSale.price} {selSale.currency || "EGP"} &middot;
                  &nbsp;<strong>Profit:</strong> {(selSale.price || 0) - (selSale.costPrice || 0)} {selSale.currency || "EGP"}
                </div>
                <div>
                  <strong>Period:</strong> {PERIOD_LABEL(selSale.period)} &middot;
                  &nbsp;<strong>Renew:</strong>{" "}
                  {selSale.period === 0 ? "N/A"
                    : selSale.period === -1 ? "Lifetime ∞"
                    : selSale.renewDate + " (" + daysLeft(selSale.renewDate) + "d)"}
                </div>
                {selSale.assignedTo && (() => {
                  const m = team.find(x => x.id === selSale.assignedTo);
                  if (!m) return <div style={{ color: t.warning }}>👤 Assigned: <em>deleted member</em></div>;
                  const rate = m.commissionRate || 0;
                  const base = m.commissionBase || "revenue";
                  const rev = selSale.priceEGP || selSale.price || 0;
                  const cost = selSale.costEGP || selSale.costPrice || 0;
                  const comm = base === "revenue" ? Math.round(rev * rate / 100) : base === "profit" ? Math.round((rev - cost) * rate / 100) : rate;
                  return (
                    <div style={{ color: t.primary, marginTop: 4 }}>
                      <strong>👤 Sold by:</strong> {m.name} · <strong>Commission:</strong> {comm} EGP ({rate}{base === "fixed" ? " EGP fixed" : "%"})
                    </div>
                  );
                })()}
                {selSale.linkedStockId && (() => {
                  const stock = stockRows.find(r => r.id === selSale.linkedStockId);
                  if (!stock) return null;
                  return (
                    <div style={{ marginTop: 10, padding: 10, background: t.dark ? "#334155" : "#e8f4f2", borderRadius: 8, borderLeft: "3px solid " + t.primary }}>
                      <div style={{ fontSize: t.fs.sm, color: t.primary, fontWeight: 700, marginBottom: 6 }}>🔗 LINKED ACCOUNT</div>
                      <div style={{ fontSize: t.fs.base, display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                        <strong>{stock.email}</strong>
                        <CopyBtn text={stock.email} label="email" theme={t} />
                        {stock.password && <CopyBtn text={stock.password} label="password" theme={t} />}
                        {(isAdmin || canEditSale(selSale)) && (
                          <button
                            onClick={() => { if (confirm("Unlink this account from sale?")) unlinkStockFromSale(selSale.id); }}
                            style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.sm }}
                          >Unlink</button>
                        )}
                      </div>
                    </div>
                  );
                })()}
              </div>

              {/* Action buttons */}
              <div style={{ display: "flex", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
                <span style={t.badge(selSale.done)}>{selSale.done ? "✓ Done" : "...Pending"}</span>
                {feedback[selSale.id] && (
                  <span style={{ padding: "4px 10px", borderRadius: 20, fontSize: t.fs.sm, background: t.dark ? "#422006" : "#fffbeb", color: t.warning, fontWeight: 700 }}>
                    {"⭐".repeat(feedback[selSale.id].rating)}
                  </span>
                )}
                {(isAdmin || canEditSale(selSale)) && (
                  <button onClick={() => setProofModal({ saleId: selSale.id })} style={t.btnGhost}>📎 Proof</button>
                )}
                {(isAdmin || can("approveProofs")) && !selSale.refunded && getRemainingAmount(selSale) > 0 && (
                  <button
                    onClick={() => {
                      const remaining = getRemainingAmount(selSale);
                      setPartialPayModal({
                        saleId: selSale.id,
                        amount: remaining,
                        note: "",
                        withProof: false,
                        proof: null,
                        sale: selSale,
                      });
                    }}
                    style={{ ...t.btnGhost, color: t.success, borderColor: t.success }}
                  >💰 Record Payment</button>
                )}
                {(isAdmin || canEditSale(selSale)) && (
                  <button
                    onClick={() => {
                      toggleFollow(selSale.id);
                      setSelSale(p => ({ ...p, followUp: !p.followUp }));
                    }}
                    style={{
                      ...t.btnGhost,
                      background: selSale.followUp ? t.warning : "transparent",
                      color: selSale.followUp ? "#fff" : t.warning,
                      borderColor: t.warning,
                    }}
                  >📞 {selSale.followUp ? "Following Up" : "Mark Follow-Up"}</button>
                )}
                <button onClick={() => setShowTemplates({ sale: selSale })} style={t.btnGhost}>💬 Template</button>
                <button onClick={() => setShowRate(selSale)} style={t.btnGhost}>⭐ Rate</button>
                <button onClick={() => setInvSale(selSale)} style={t.btnGhost}>🧾 Invoice</button>
                {(isAdmin || canEditSale(selSale)) && (
                  <button onClick={() => { renewSale(selSale); setSelSale(null); }} style={t.btnPrimary}>🔄 Renew</button>
                )}
                {(isAdmin || can("canRefund")) && !selSale.refunded && (
                  <button
                    onClick={() => setRefundModal({ saleId: selSale.id, type: "full", amount: selSale.price })}
                    style={{ ...t.btnGhost, color: t.warning, borderColor: t.warning }}
                  >↩️ Refund</button>
                )}
                {(isAdmin || can("canRefund")) && selSale.refunded && (
                  <button
                    onClick={() => { cancelRefund(selSale.id); setSelSale(null); }}
                    style={{ ...t.btnGhost, color: t.success, borderColor: t.success }}
                  >↺ Cancel Refund</button>
                )}
                {(isAdmin || canEditSale(selSale)) && selSale.done && !selSale.refunded && (
                  <button
                    onClick={() => toggleMaintenance(selSale.id)}
                    style={{
                      ...t.btnGhost,
                      color: selSale.maintenanceMode ? t.success : t.warning,
                      borderColor: selSale.maintenanceMode ? t.success : t.warning,
                    }}
                  >
                    {selSale.maintenanceMode ? "✅ Clear Maintenance" : "🟡 Maintenance"}
                  </button>
                )}
                {selSale.customerPhone && (
                  <a
                    href={waLink(selSale.customerPhone, "Hi " + selSale.customer)}
                    target="_blank"
                    rel="noreferrer"
                    style={t.btnWA}
                  >📱 WhatsApp</a>
                )}
              </div>

              {/* Checklist */}
              <div style={{ marginBottom: 14 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8, gap: 8 }}>
                  <div style={{ fontSize: t.fs.md, fontWeight: 700 }}>
                    ✅ Checklist
                    {(selSale.checklist || []).length > 0 && (
                      <span style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 400, marginLeft: 6 }}>
                        {(selSale.checklist || []).filter(c => c.checked).length}/{(selSale.checklist || []).length}
                      </span>
                    )}
                  </div>
                  {canEditSale(selSale) && (selSale.checklist || []).length > 0 && (() => {
                    const allDone = (selSale.checklist || []).every(c => c.checked);
                    return (
                      <button
                        onClick={() => {
                          if (!canEditSale(selSale)) return;
                          const target = !allDone;
                          // Mirror updateChecklist's logging, but outside the state
                          // updater — updaters must stay free of side effects.
                          const paymentItem = (selSale.checklist || [])
                            .find(c => (c.label || "").toLowerCase().includes("payment"));
                          if (target && paymentItem && !paymentItem.checked) {
                            addLog("💳 Payment confirmed: " + selSale.customer);
                          }
                          setSales(p => p.map(s => s.id === selSale.id
                            ? { ...s, checklist: (s.checklist || []).map(c => ({ ...c, checked: target })) }
                            : s));
                          setSelSale(p => ({ ...p, checklist: (p.checklist || []).map(c => ({ ...c, checked: target })) }));
                        }}
                        style={{ ...t.btnGhost, padding: "4px 12px", fontSize: t.fs.xs, minHeight: 30 }}
                      >{allDone ? "☐ Untick all" : "☑ Tick all"}</button>
                    );
                  })()}
                </div>
                {(selSale.checklist || []).map((c, i) => (
                  <label
                    key={i}
                    style={{
                      display: "flex", alignItems: "center", gap: 10,
                      padding: isMobile ? "10px 8px" : "6px 4px",
                      fontSize: t.fs.base,
                      cursor: canEditSale(selSale) ? "pointer" : "default",
                      color: c.checked ? t.success : t.textMuted,
                      borderRadius: 6,
                      background: c.checked ? (t.dark ? "#052e16" : "#f0fdf4") : "transparent",
                      marginBottom: 4,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={c.checked}
                      disabled={!canEditSale(selSale)}
                      onChange={() => {
                        updateChecklist(selSale.id, i);
                        setSelSale(p => ({ ...p, checklist: p.checklist.map((x, j) => j === i ? { ...x, checked: !x.checked } : x) }));
                      }}
                      style={{ width: 18, height: 18, accentColor: t.primary, flexShrink: 0 }}
                    />
                    <span>{c.label}</span>
                  </label>
                ))}
              </div>

              {/* Comments */}
              <div>
                <div style={{ fontSize: t.fs.md, fontWeight: 700, marginBottom: 8 }}>💬 Notes</div>
                <div style={{ maxHeight: 140, overflow: "auto", marginBottom: 10 }}>
                  {(comments[selSale.id] || []).map((c, i) => (
                    <div key={i} style={{ padding: "8px 10px", marginBottom: 6, background: t.cardBg2, borderRadius: 8, fontSize: t.fs.sm }}>
                      <strong style={{ color: t.primary }}>{c.user}</strong>: {c.text}
                    </div>
                  ))}
                  {(!comments[selSale.id] || comments[selSale.id].length === 0) && (
                    <p style={{ fontSize: t.fs.sm, color: t.textMuted, textAlign: "center", padding: 10, margin: 0 }}>No notes yet.</p>
                  )}
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    value={newCmt}
                    onChange={e => setNewCmt(e.target.value)}
                    placeholder="Add note..."
                    style={{ ...t.input, flex: 1 }}
                    onKeyDown={e => { if (e.key === "Enter") addComment(selSale.id); }}
                  />
                  <button onClick={() => addComment(selSale.id)} style={t.btnPrimary}>Send</button>
                </div>
              </div>

              {/* Bottom actions: edit, delete (admin) */}
              <div style={{ display: "flex", gap: 8, marginTop: 18, paddingTop: 14, borderTop: "1px solid " + t.border }}>
                {canEditSale(selSale) && (
                  <button onClick={() => { setEditSale({ ...selSale }); setSelSale(null); }} style={{ ...t.btnGhost, flex: 1 }}>✎ Edit</button>
                )}
                {isAdmin && (
                  <button onClick={() => { deleteSale(selSale.id); }} style={{ ...t.btnDanger, flex: 1 }}>🗑 Delete</button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ─── EDIT SALE MODAL ─── */}
        {editSale && (
          <div
            onClick={() => setEditSale(null)}
            style={{
              position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
              display: "flex", alignItems: "center", justifyContent: "center",
              zIndex: 998, padding: isMobile ? 0 : 20,
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                ...t.card,
                width: isMobile ? "100%" : 440,
                maxWidth: "100%",
                maxHeight: isMobile ? "100vh" : "90vh",
                height: isMobile ? "100vh" : "auto",
                overflow: "auto",
                borderRadius: isMobile ? 0 : 14,
                padding: isMobile ? 20 : 22,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                {isMobile && (
                  <button onClick={() => setEditSale(null)} style={{ ...t.btnGhost, padding: "10px 14px", fontSize: t.fs.base, fontWeight: 700, flexShrink: 0 }}>← Back</button>
                )}
                <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1, minWidth: 0 }}>✎ Edit Sale</h3>
                {!isMobile && (
                  <span onClick={() => setEditSale(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted, padding: 4 }}>✕</span>
                )}
              </div>

              <div style={{ marginBottom: 12 }}>
                <label style={t.label}>Service</label>
                <select value={editSale.service} onChange={e => setEditSale(p => ({ ...p, service: e.target.value }))} style={t.input}>
                  {svcNames.map(s => <option key={s}>{s}</option>)}
                </select>
              </div>
              <div style={{ marginBottom: 12 }}>
                <label style={t.label}>Customer *</label>
                <input value={editSale.customer || ""} onChange={e => setEditSale(p => ({ ...p, customer: e.target.value }))} style={t.input} />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 10, marginBottom: 12 }}>
                <div>
                  <label style={t.label}>Phone</label>
                  <input value={editSale.customerPhone || ""} onChange={e => setEditSale(p => ({ ...p, customerPhone: e.target.value }))} style={t.input} />
                </div>
                <div>
                  <label style={t.label}>Email</label>
                  <input type="email" value={editSale.customerEmail || ""} onChange={e => setEditSale(p => ({ ...p, customerEmail: e.target.value }))} style={t.input} />
                </div>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "1fr 1fr 1fr", gap: 10, marginBottom: 12 }}>
                <div>
                  <label style={t.label}>Price *</label>
                  <input type="number" value={editSale.price || 0} onChange={e => setEditSale(p => ({ ...p, price: +e.target.value }))} style={t.input} />
                </div>
                <div>
                  <label style={t.label}>Cost</label>
                  <input type="number" value={editSale.costPrice || 0} onChange={e => setEditSale(p => ({ ...p, costPrice: +e.target.value }))} style={t.input} />
                </div>
                <div>
                  <label style={t.label}>Currency</label>
                  <select value={editSale.currency || "EGP"} onChange={e => setEditSale(p => ({ ...p, currency: e.target.value }))} style={t.input}>
                    {CURRENCIES.map(c => <option key={c.code} value={c.code}>{c.code}</option>)}
                  </select>
                </div>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 10, marginBottom: 12 }}>
                <div>
                  <label style={t.label}>Period</label>
                  <select value={editSale.period} onChange={e => setEditSale(p => ({ ...p, period: +e.target.value }))} style={t.input}>
                    {PERIODS.map(p => <option key={p} value={p}>{PERIOD_LABEL(p)}</option>)}
                  </select>
                </div>
                <div>
                  <label style={t.label}>Sold Date</label>
                  <input type="date" value={editSale.soldDate || ""} onChange={e => setEditSale(p => ({ ...p, soldDate: e.target.value }))} style={t.input} />
                </div>
              </div>
              <div style={{ marginBottom: 12 }}>
                <label style={t.label}>🏪 Vendor / Supplier</label>
                <input
                  value={editSale.vendor || ""}
                  onChange={e => setEditSale(p => ({ ...p, vendor: e.target.value }))}
                  placeholder="Who you bought it from"
                  style={t.input}
                  list="vendor-picker-edit"
                />
                <datalist id="vendor-picker-edit">
                  {vendorOptions.map(v => <option key={v} value={v} />)}
                </datalist>
              </div>
              <div style={{ marginBottom: 12 }}>
                <label style={t.label}>Notes</label>
                <input value={editSale.notes || ""} onChange={e => setEditSale(p => ({ ...p, notes: e.target.value }))} style={t.input} />
              </div>
              {isAdmin && team.length > 0 && (
                <div style={{ marginBottom: 12 }}>
                  <label style={t.label}>👤 Assigned To (Sold By)</label>
                  <select value={editSale.assignedTo || ""} onChange={e => setEditSale(p => ({ ...p, assignedTo: e.target.value ? +e.target.value : null }))} style={t.input}>
                    <option value="">— Unassigned —</option>
                    {team.map(m => <option key={m.id} value={m.id}>{m.name} ({m.commissionRate || 0}%)</option>)}
                  </select>
                </div>
              )}

              <div style={{ display: "flex", gap: 10, marginTop: 18 }}>
                <button onClick={() => setEditSale(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                <button onClick={saveEditSale} style={{ ...t.btnPrimary, flex: 1 }}>💾 Save</button>
              </div>
            </div>
          </div>
        )}

        {/* ─── PAYMENT PROOF MODAL ─── */}
        {/* ─── REFUND MODAL ─── */}
        {/* ═══ Partial Payment Modal ═══ */}
        {/* ═══ Sale Intake Review Modal ═══ */}
        {reviewIntake && (() => {
          const it = reviewIntake;
          const f = it.fields || {};
          const conf = it.extracted?.confidence || {};
          const custName = f.customer?.name || "";
          const custPhone = f.customer?.phone || "";
          const total = Number(f.totals?.total) || 0;
          const payTotal = (f.payments || []).reduce((s, p) => s + (Number(p.amount) || 0), 0);
          const remaining = total - payTotal;
          const currency = f.totals?.currency || (f.items && f.items[0]?.currency) || "EGP";
          // Confidence threshold
          const LOW = 0.6;
          const lowConfBadge = (v) => v != null && v < LOW ? (
            <span style={{ background: t.warning + "33", color: t.warning, padding: "1px 6px", borderRadius: 8, fontSize: t.fs.xs, marginLeft: 6 }}>⚠️ low conf ({Math.round(v * 100)}%)</span>
          ) : null;
          return (
            <div onClick={() => setReviewIntake(null)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.7)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: isMobile ? 0 : 20 }}>
              <div onClick={e => e.stopPropagation()} style={{
                background: t.cardBg, color: t.text,
                width: "100%", maxWidth: isMobile ? "100%" : 900,
                maxHeight: isMobile ? "100vh" : "90vh",
                height: isMobile ? "100vh" : "auto", overflow: "auto",
                borderRadius: isMobile ? 0 : 14, padding: isMobile ? 16 : 24,
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                  {isMobile && <button onClick={() => setReviewIntake(null)} style={{ ...t.btnGhost, padding: "10px 14px", fontWeight: 700 }}>← Back</button>}
                  <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1 }}>
                    🧾 Review Intake #{it.id}
                  </h3>
                  {!isMobile && <span onClick={() => setReviewIntake(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted }}>✕</span>}
                </div>

                {/* Money summary */}
                <div style={{ ...t.card, marginBottom: 14, padding: 14, background: t.dark ? "#0c2620" : "#f0fdfa" }}>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8, textAlign: "center" }}>
                    <div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>TOTAL</div>
                      <div style={{ fontSize: t.fs.lg, fontWeight: 900, color: t.primary }}>{total.toLocaleString()}</div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{currency}</div>
                    </div>
                    <div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>PAID</div>
                      <div style={{ fontSize: t.fs.lg, fontWeight: 900, color: t.success }}>{payTotal.toLocaleString()}</div>
                    </div>
                    <div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>REMAINING</div>
                      <div style={{ fontSize: t.fs.lg, fontWeight: 900, color: remaining > 0 ? t.warning : t.success }}>{remaining.toLocaleString()}</div>
                    </div>
                  </div>
                </div>

                {/* Two columns: images + fields */}
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1.5fr", gap: 14 }}>
                  {/* LEFT: Images */}
                  <div>
                    <label style={t.label}>📷 Source Images ({it.images.length})</label>
                    {it.images.map((img, i) => {
                      // Legacy intakes stored base64 inline; new ones use Storage.
                      const legacySrc = img.base64 ? "data:" + img.mimeType + ";base64," + img.base64 : null;
                      const signed = img.storagePath ? intakeImageUrls[img.storagePath] : null;
                      const isErr = typeof signed === "string" && signed.startsWith("ERROR:");
                      const src = legacySrc || (signed && !isErr ? signed : null);
                      return (
                        <div key={i} style={{ marginBottom: 10 }}>
                          {src ? (
                            <img
                              src={src}
                              alt={img.name}
                              style={{ width: "100%", borderRadius: 8, cursor: "pointer" }}
                              onClick={() => window.open(src, "_blank")}
                            />
                          ) : img.uploadError || isErr ? (
                            <div style={{ background: t.dark ? "#450a0a" : "#fef2f2", padding: 14, borderRadius: 8, fontSize: t.fs.sm, color: t.danger }}>
                              ⚠️ {img.name}<br/>
                              <span style={{ fontSize: t.fs.xs }}>
                                {img.uploadError ? "Upload failed: " + img.uploadError : signed.slice(6)}
                              </span>
                            </div>
                          ) : img.storagePath ? (
                            <div style={{ background: t.cardBg2, padding: 20, borderRadius: 8, textAlign: "center", color: t.textMuted, fontSize: t.fs.sm }}>
                              ⏳ Loading {img.name}…
                            </div>
                          ) : (
                            <div style={{ background: t.cardBg2, padding: 20, borderRadius: 8, textAlign: "center", color: t.textMuted, fontSize: t.fs.sm }}>
                              📷 {img.name}<br/>
                              <em style={{ fontSize: t.fs.xs }}>
                                (uploaded before cloud storage — hash: {(img.sha256 || "").slice(0, 12)}…)
                              </em>
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {it.chat && (
                      <div style={{ marginTop: 10, ...t.card, padding: 10 }}>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginBottom: 6, fontWeight: 700 }}>💬 YOUR NOTES</div>
                        <div style={{ fontSize: t.fs.sm, whiteSpace: "pre-wrap" }}>{it.chat}</div>
                      </div>
                    )}
                    {(it.extracted?.unresolved || []).length > 0 && (
                      <div style={{ marginTop: 10, ...t.card, padding: 10, background: t.dark ? "#3f2510" : "#fff7ed", borderLeft: "3px solid " + t.warning }}>
                        <div style={{ fontSize: t.fs.xs, color: t.warning, marginBottom: 6, fontWeight: 700 }}>⚠️ UNRESOLVED</div>
                        {(it.extracted?.unresolved || []).map((u, i) => (
                          <div key={i} style={{ fontSize: t.fs.xs, color: t.textMuted }}>• {u}</div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* RIGHT: Editable fields */}
                  <div>
                    {/* Mode */}
                    <div style={{ marginBottom: 12 }}>
                      <label style={t.label}>Mode</label>
                      <div style={{ fontSize: t.fs.sm, padding: 8, background: t.cardBg2, borderRadius: 6 }}>
                        {it.mode === "new_sale" ? "🆕 New Sale" : "💰 Payment on Existing"}
                      </div>
                    </div>

                    {/* Target sale (only for payment mode) */}
                    {it.mode === "payment_on_existing" && (
                      <div style={{ marginBottom: 12 }}>
                        <label style={t.label}>Target Sale *</label>
                        <select
                          value={f.target_sale_id || ""}
                          onChange={e => updateIntakeField(it.id, { target_sale_id: e.target.value })}
                          style={t.input}
                        >
                          <option value="">— Select open sale —</option>
                          {sales.filter(isOpenSale).map(s => {
                            const rem = getRemainingAmount(s);
                            return (
                              <option key={s.id} value={"sale_" + s.id}>
                                {s.customer} — {s.service} — rem {rem} {s.currency || "EGP"} ({s.soldDate})
                              </option>
                            );
                          })}
                        </select>
                      </div>
                    )}

                    {/* Customer */}
                    <div style={{ marginBottom: 12 }}>
                      <label style={t.label}>👤 Customer {lowConfBadge(conf.customer)}</label>
                      <input
                        value={custName}
                        onChange={e => updateIntakeField(it.id, { customer: { ...f.customer, name: e.target.value } })}
                        style={t.input}
                        list="cust-picker"
                      />
                      <datalist id="cust-picker">
                        {customers.slice(0, 100).map(c => <option key={c.id} value={c.name}>{c.phone}</option>)}
                      </datalist>
                      <input
                        value={custPhone}
                        onChange={e => updateIntakeField(it.id, { customer: { ...f.customer, phone: e.target.value } })}
                        placeholder="📞 Phone"
                        style={{ ...t.input, marginTop: 6 }}
                      />
                    </div>

                    {/* Items */}
                    {it.mode === "new_sale" && (
                      <div style={{ marginBottom: 12 }}>
                        <label style={t.label}>🛍 Items ({(f.items || []).length}) {lowConfBadge(conf.items)}</label>
                        {(f.items || []).map((item, idx) => (
                          <div key={idx} style={{ ...t.card, padding: 10, marginBottom: 6 }}>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginBottom: 4 }}>Raw: {item.raw_text}</div>
                            <select
                              value={item.catalog_product_id || ""}
                              onChange={e => {
                                const items = [...(f.items || [])];
                                items[idx] = { ...item, catalog_product_id: e.target.value };
                                updateIntakeField(it.id, { items });
                              }}
                              style={t.input}
                            >
                              <option value="">— Match to product —</option>
                              {svcNames.map(s => <option key={s} value={"svc_" + s}>{s}</option>)}
                            </select>
                            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: 6, marginTop: 6 }}>
                              <div>
                                <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Qty</div>
                                <input
                                  type="number"
                                  placeholder="Qty"
                                  value={item.qty ?? 1}
                                  onChange={e => {
                                    const items = [...(f.items || [])];
                                    items[idx] = { ...item, qty: Number(e.target.value) || 0 };
                                    updateIntakeField(it.id, { items });
                                  }}
                                  style={t.input}
                                />
                              </div>
                              <div>
                                <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Unit price</div>
                                <input
                                  type="number"
                                  placeholder="Unit price"
                                  value={item.unit_price ?? ""}
                                  onChange={e => {
                                    const items = [...(f.items || [])];
                                    items[idx] = { ...item, unit_price: Number(e.target.value) || 0 };
                                    updateIntakeField(it.id, { items });
                                  }}
                                  style={t.input}
                                />
                              </div>
                              <div>
                                <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>💸 Your cost</div>
                                <input
                                  type="number"
                                  placeholder="Cost"
                                  value={item.cost_price ?? ""}
                                  onChange={e => {
                                    const items = [...(f.items || [])];
                                    items[idx] = { ...item, cost_price: Number(e.target.value) || 0 };
                                    updateIntakeField(it.id, { items });
                                  }}
                                  style={t.input}
                                />
                              </div>
                              <div>
                                <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Period *</div>
                                <select
                                  value={item.period_months ?? ""}
                                  onChange={e => {
                                    const items = [...(f.items || [])];
                                    items[idx] = { ...item, period_months: e.target.value === "" ? null : Number(e.target.value) };
                                    updateIntakeField(it.id, { items });
                                  }}
                                  style={{ ...t.input, borderColor: item.period_months == null ? t.danger : undefined }}
                                >
                                  {/* PERIODS — the same list the manual sale form
                                      uses, not a second one written by hand.
                                      That copy stopped at 12 months, so an
                                      18-month subscription could not be entered
                                      here at all even though it can be sold and
                                      recorded everywhere else in the app. One
                                      list means it cannot drift again. */}
                                  <option value="">— not set —</option>
                                  {PERIODS.map(pm => (
                                    <option key={pm} value={pm}>{PERIOD_LABEL(pm)}</option>
                                  ))}
                                  <option value={-1}>Lifetime</option>
                                </select>
                              </div>
                            </div>
                            {(() => {
                              const q = Number(item.qty) > 0 ? Number(item.qty) : 1;
                              const lineTotal = q * (Number(item.unit_price) || 0);
                              const lineCost = q * (Number(item.cost_price) || 0);
                              const profit = lineTotal - lineCost;
                              const cur = item.currency || f.totals?.currency || "EGP";
                              return (
                                <div style={{ fontSize: t.fs.xs, marginTop: 4, fontWeight: 700 }}>
                                  <span style={{ color: t.primary }}>Total: {lineTotal.toLocaleString()} {cur}</span>
                                  <span style={{ color: t.textMuted }}> · cost {lineCost.toLocaleString()} · </span>
                                  <span style={{ color: profit >= 0 ? t.success : t.danger }}>
                                    profit {profit.toLocaleString()}
                                  </span>
                                  {lineCost === 0 && lineTotal > 0 && (
                                    <span style={{ color: t.warning }}> ⚠️ cost not set</span>
                                  )}
                                </div>
                              );
                            })()}
                          </div>
                        ))}
                        {/* Items sum vs stated total mismatch warning */}
                        {(() => {
                          const itemsSum = (f.items || []).reduce((s, x) =>
                            s + ((Number(x.qty) > 0 ? Number(x.qty) : 1) * (Number(x.unit_price) || 0)), 0);
                          const stated = Number(f.totals?.total) || 0;
                          if (stated > 0 && Math.abs(itemsSum - stated) > 0.01) {
                            return (
                              <div style={{ padding: 8, background: t.dark ? "#3f2510" : "#fff7ed", borderRadius: 6, fontSize: t.fs.xs, color: t.warning, fontWeight: 600 }}>
                                ⚠️ Items sum ({itemsSum.toLocaleString()}) ≠ stated total ({stated.toLocaleString()}). Sales are created from the ITEMS.
                              </div>
                            );
                          }
                          return null;
                        })()}
                      </div>
                    )}

                    {/* Payments (needs explicit confirm) */}
                    <div style={{ marginBottom: 12 }}>
                      <label style={t.label}>💰 Payments ({(f.payments || []).length}) {lowConfBadge(conf.payments)}</label>
                      {(f.payments || []).length === 0 ? (
                        <div style={{ padding: 10, background: t.cardBg2, borderRadius: 6, fontSize: t.fs.sm, color: t.textMuted }}>
                          No payments extracted — sale placed without payment yet.
                        </div>
                      ) : (f.payments || []).map((pay, idx) => (
                        <div key={idx} style={{ ...t.card, padding: 10, marginBottom: 6, background: t.dark ? "#450a0a22" : "#fef2f222" }}>
                          <div style={{ fontSize: t.fs.xs, color: t.warning, marginBottom: 4, fontWeight: 700 }}>⚠️ CONFIRM: amount + reference</div>
                          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                            <input
                              type="number"
                              placeholder="Amount"
                              value={pay.amount || ""}
                              onChange={e => {
                                const payments = [...(f.payments || [])];
                                payments[idx] = { ...pay, amount: Number(e.target.value) || 0 };
                                updateIntakeField(it.id, { payments });
                              }}
                              style={{ ...t.input, fontSize: t.fs.md, fontWeight: 700, borderColor: pay.amount ? t.border : t.danger }}
                            />
                            <input
                              placeholder="Reference #"
                              value={pay.reference || ""}
                              onChange={e => {
                                const payments = [...(f.payments || [])];
                                payments[idx] = { ...pay, reference: e.target.value };
                                updateIntakeField(it.id, { payments });
                              }}
                              style={t.input}
                            />
                          </div>
                          <input
                            placeholder="Method (Vodafone Cash / InstaPay / Bank...)"
                            value={pay.method_hint || ""}
                            onChange={e => {
                              const payments = [...(f.payments || [])];
                              payments[idx] = { ...pay, method_hint: e.target.value };
                              updateIntakeField(it.id, { payments });
                            }}
                            style={{ ...t.input, marginTop: 6 }}
                          />
                          {pay.fx_rate === null && pay.currency && f.totals?.currency && pay.currency !== f.totals.currency && (
                            <div style={{ fontSize: t.fs.xs, color: t.warning, marginTop: 4 }}>
                              ⚠️ Currency differs from sale — enter FX rate:
                              <input
                                type="number"
                                step="0.01"
                                placeholder="FX rate"
                                value={pay.fx_rate || ""}
                                onChange={e => {
                                  const payments = [...(f.payments || [])];
                                  payments[idx] = { ...pay, fx_rate: Number(e.target.value) || null };
                                  updateIntakeField(it.id, { payments });
                                }}
                                style={{ ...t.input, marginTop: 4 }}
                              />
                            </div>
                          )}
                        </div>
                      ))}
                    </div>

                    {/* Totals */}
                    <div style={{ marginBottom: 12 }}>
                      <label style={t.label}>💵 Total {lowConfBadge(conf.totals)}</label>
                      <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 6 }}>
                        <input
                          type="number"
                          value={f.totals?.total || ""}
                          onChange={e => updateIntakeField(it.id, { totals: { ...f.totals, total: Number(e.target.value) || 0 } })}
                          style={t.input}
                        />
                        <select
                          value={f.totals?.currency || "EGP"}
                          onChange={e => updateIntakeField(it.id, { totals: { ...f.totals, currency: e.target.value } })}
                          style={t.input}
                        >
                          <option value="EGP">EGP</option>
                          <option value="USD">USD</option>
                          <option value="SAR">SAR</option>
                        </select>
                      </div>
                    </div>

                    {/* Vendor + notes — manual, the model can't know these */}
                    <div style={{ marginBottom: 12 }}>
                      <label style={t.label}>🏪 Vendor / Supplier</label>
                      <input
                        value={f.vendor || ""}
                        onChange={e => updateIntakeField(it.id, { vendor: e.target.value })}
                        placeholder="Who you bought it from"
                        style={t.input}
                        list="vendor-picker"
                      />
                      <datalist id="vendor-picker">
                        {vendorOptions.map(v => <option key={v} value={v} />)}
                      </datalist>
                    </div>

                    <div style={{ marginBottom: 12 }}>
                      <label style={t.label}>📝 Notes</label>
                      <textarea
                        value={f.notes ?? ""}
                        onChange={e => updateIntakeField(it.id, { notes: e.target.value })}
                        placeholder="Anything to record on the sale"
                        rows={2}
                        style={{ ...t.input, fontFamily: "inherit", resize: "vertical" }}
                      />
                    </div>

                    {/* Checklist auto-complete */}
                    <label style={{
                      display: "flex", alignItems: "center", gap: 10, marginBottom: 12,
                      padding: 10, borderRadius: 8, cursor: "pointer",
                      background: f.checklistDone !== false ? (t.dark ? "#052e16" : "#f0fdf4") : t.cardBg2,
                      border: "1px solid " + (f.checklistDone !== false ? t.success : t.border),
                    }}>
                      <input
                        type="checkbox"
                        checked={f.checklistDone !== false}
                        onChange={e => updateIntakeField(it.id, { checklistDone: e.target.checked })}
                        style={{ width: 20, height: 20, accentColor: t.success }}
                      />
                      <div>
                        <strong style={{ fontSize: t.fs.sm }}>✅ Mark the whole checklist as done</strong>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                          {f.checklistDone !== false
                            ? "All " + checklist.length + " steps will be ticked — this sale already happened"
                            : "Steps stay unticked — tick them yourself as you deliver"}
                        </div>
                      </div>
                    </label>

                    {/* Metadata */}
                    <div style={{ ...t.card, padding: 8, marginBottom: 14, fontSize: t.fs.xs, color: t.textMuted }}>
                      🤖 {it.model} · {it.tokensIn}→{it.tokensOut} tokens
                      {it.thoughtsTokens > 0 && " (+" + it.thoughtsTokens + " thoughts)"}
                    </div>

                    {/* Action buttons */}
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <button
                        onClick={() => {
                          const reason = prompt("Reason for rejection (optional):");
                          rejectIntake(it, reason || "");
                        }}
                        style={{ ...t.btnGhost, color: t.danger, borderColor: t.danger, flex: 1 }}
                      >❌ Reject</button>
                      <button
                        onClick={() => approveIntake(it)}
                        disabled={!isAdmin && !can("saleIntake")}
                        style={{ ...t.btnPrimary, background: t.success, flex: 2 }}
                      >✅ Approve & Create</button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          );
        })()}

        {partialPayModal && (() => {
          const pm = partialPayModal;
          const sale = pm.sale;
          const paid = getPaidAmount(sale);
          const totalRemaining = getRemainingAmount(sale);
          const isFinal = (sale.partialPayments || []).length === 1; // 2nd payment = final
          const amt = Number(pm.amount) || 0;
          const wouldBeFullyPaid = (paid + amt) >= sale.price;
          return (
            <div onClick={() => setPartialPayModal(null)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: isMobile ? 0 : 20 }}>
              <div onClick={e => e.stopPropagation()} style={{
                background: t.cardBg, color: t.text,
                width: "100%", maxWidth: isMobile ? "100%" : 500,
                maxHeight: isMobile ? "100vh" : "85vh",
                height: isMobile ? "100vh" : "auto", overflow: "auto",
                borderRadius: isMobile ? 0 : 14, padding: isMobile ? 20 : 24,
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                  {isMobile && <button onClick={() => setPartialPayModal(null)} style={{ ...t.btnGhost, padding: "10px 14px", fontWeight: 700 }}>← Back</button>}
                  <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1 }}>
                    💰 {isFinal ? "Record Final Payment" : "Record Payment"}
                  </h3>
                  {!isMobile && <span onClick={() => setPartialPayModal(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted }}>✕</span>}
                </div>

                <div style={{ ...t.card, padding: 12, marginBottom: 14 }}>
                  <div><strong>{sale.customer}</strong> · {sale.service}</div>
                  <div style={{ fontSize: t.fs.sm, marginTop: 4 }}>
                    Total: <strong>{sale.price} {sale.currency || "EGP"}</strong>
                  </div>
                  {paid > 0 && (
                    <div style={{ fontSize: t.fs.sm, color: t.textMuted, marginTop: 2 }}>
                      Already paid: {paid} · Remaining: <strong style={{ color: t.warning }}>{totalRemaining}</strong>
                    </div>
                  )}
                </div>

                <div style={{ marginBottom: 12 }}>
                  <label style={t.label}>Amount paid now *</label>
                  <input
                    type="number"
                    value={pm.amount}
                    onChange={e => setPartialPayModal(p => ({ ...p, amount: e.target.value }))}
                    max={totalRemaining}
                    style={{ ...t.input, fontSize: t.fs.lg, fontWeight: 700 }}
                  />
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 4 }}>
                    Max: {totalRemaining} {sale.currency || "EGP"}
                  </div>
                </div>

                <div style={{ marginBottom: 12 }}>
                  <label style={t.label}>Note (optional)</label>
                  <input
                    placeholder="e.g. Bank transfer, Vodafone Cash, etc."
                    value={pm.note}
                    onChange={e => setPartialPayModal(p => ({ ...p, note: e.target.value }))}
                    style={t.input}
                  />
                </div>

                <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12, cursor: "pointer" }}>
                  <input type="checkbox" checked={pm.withProof} onChange={e => setPartialPayModal(p => ({ ...p, withProof: e.target.checked, proof: e.target.checked ? p.proof : null }))} style={{ width: 18, height: 18, accentColor: t.primary }} />
                  <span>📎 Attach payment proof image</span>
                </label>

                {pm.withProof && (
                  <div style={{ marginBottom: 12 }}>
                    {pm.proof && pm.proof.data ? (
                      <div style={{ ...t.cardBg2, padding: 10, borderRadius: 6 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                          <span style={{ fontSize: t.fs.sm }}>📎 {pm.proof.name}</span>
                          <button onClick={() => setPartialPayModal(p => ({ ...p, proof: null }))} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, color: t.danger }}>✕</button>
                        </div>
                        {pm.proof.type && pm.proof.type.startsWith("image/") && (
                          <img src={pm.proof.data} alt="proof" style={{ maxWidth: "100%", maxHeight: 200, marginTop: 6, borderRadius: 4 }} />
                        )}
                      </div>
                    ) : (
                      <input
                        type="file"
                        accept="image/*,application/pdf"
                        onChange={(e) => {
                          const file = e.target.files && e.target.files[0];
                          if (!file) return;
                          if (file.size > 5 * 1024 * 1024) { alert("File too large (max 5 MB)"); return; }
                          const reader = new FileReader();
                          reader.onload = (ev) => {
                            setPartialPayModal(p => ({ ...p, proof: {
                              name: file.name, type: file.type, size: file.size,
                              data: ev.target.result, uploadedAt: new Date().toISOString(),
                            } }));
                          };
                          reader.readAsDataURL(file);
                        }}
                        style={{ ...t.input, padding: 10 }}
                      />
                    )}
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 4 }}>
                      ℹ️ Max 5 MB. Stays on this device only (won't sync to cloud).
                    </div>
                  </div>
                )}

                {wouldBeFullyPaid && (
                  <div style={{ background: t.dark ? "#0c2620" : "#e8f4f2", padding: 10, borderRadius: 6, marginBottom: 12, fontSize: t.fs.sm, color: t.success, fontWeight: 600 }}>
                    ✓ This payment will mark the sale as <strong>Fully Paid</strong>
                  </div>
                )}

                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => setPartialPayModal(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                  <button
                    onClick={() => {
                      recordPartialPayment(sale.id, amt, pm.withProof ? pm.proof : null, pm.note);
                      setPartialPayModal(null);
                      // Refresh modal
                      const updated = sales.find(s => s.id === sale.id);
                      if (updated) setSelSale(updated);
                    }}
                    disabled={amt <= 0 || amt > totalRemaining}
                    style={{ ...t.btnPrimary, flex: 2, opacity: (amt <= 0 || amt > totalRemaining) ? 0.5 : 1 }}
                  >
                    💾 {wouldBeFullyPaid ? "Mark Fully Paid" : "Save Payment"}
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

        {refundModal && (() => {
          const sale = sales.find(s => s.id === refundModal.saleId);
          if (!sale) return null;
          const isPartial = refundModal.type === "partial";
          return (
            <div
              onClick={() => setRefundModal(null)}
              style={{
                position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
                display: "flex", alignItems: "center", justifyContent: "center",
                zIndex: 999, padding: isMobile ? 0 : 20,
              }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  background: t.cardBg, color: t.text,
                  width: isMobile ? "100%" : "100%", maxWidth: isMobile ? "100%" : 460,
                  maxHeight: isMobile ? "100vh" : "85vh",
                  height: isMobile ? "100vh" : "auto",
                  overflow: "auto",
                  borderRadius: isMobile ? 0 : 14,
                  padding: isMobile ? 20 : 24,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                  {isMobile && (
                    <button onClick={() => setRefundModal(null)} style={{ ...t.btnGhost, padding: "10px 14px", fontSize: t.fs.base, fontWeight: 700, flexShrink: 0 }}>← Back</button>
                  )}
                  <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1 }}>↩️ Issue Refund</h3>
                  {!isMobile && (
                    <span onClick={() => setRefundModal(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted, padding: 4 }}>✕</span>
                  )}
                </div>

                <div style={{ background: t.cardBg2, padding: 12, borderRadius: 10, marginBottom: 14, fontSize: t.fs.sm, lineHeight: 1.7 }}>
                  <div><strong>{sale.customer}</strong> · {sale.service}</div>
                  <div>Original price: <strong>{sale.price} {sale.currency || "EGP"}</strong></div>
                  <div>Sold on: {sale.soldDate}</div>
                </div>

                {/* Refund type toggle */}
                <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
                  <button
                    onClick={() => setRefundModal(p => ({ ...p, type: "full", amount: sale.price }))}
                    style={{
                      ...t.btnGhost, flex: 1,
                      background: !isPartial ? t.primary : "transparent",
                      color: !isPartial ? "#fff" : t.primary,
                    }}
                  >💯 Full Refund</button>
                  <button
                    onClick={() => setRefundModal(p => ({ ...p, type: "partial", amount: "" }))}
                    style={{
                      ...t.btnGhost, flex: 1,
                      background: isPartial ? t.primary : "transparent",
                      color: isPartial ? "#fff" : t.primary,
                    }}
                  >📊 Partial Refund</button>
                </div>

                <div style={{ marginBottom: 14 }}>
                  <label style={t.label}>Refund Amount * (max: {sale.price} {sale.currency || "EGP"})</label>
                  <input
                    type="number"
                    value={refundModal.amount}
                    onChange={e => setRefundModal(p => ({ ...p, amount: e.target.value }))}
                    placeholder="e.g. 250"
                    disabled={!isPartial}
                    style={{
                      ...t.input,
                      opacity: !isPartial ? 0.7 : 1,
                      borderColor: refundModal.amount && Number(refundModal.amount) > Number(sale.price) ? t.danger : undefined,
                    }}
                    min={0}
                    max={sale.price}
                  />
                  {refundModal.amount && Number(refundModal.amount) > Number(sale.price) && (
                    <div style={{ fontSize: t.fs.xs, color: t.danger, marginTop: 4 }}>
                      Cannot exceed original price
                    </div>
                  )}
                </div>

                <div style={{
                  background: t.warning + "22", padding: 12,
                  borderRadius: 8, fontSize: t.fs.xs, color: t.textMuted,
                  marginBottom: 14, lineHeight: 1.5,
                }}>
                  ℹ️ Refund will reduce reported revenue by this amount and show as refunded on this sale. The sale stays in your records for tracking.
                </div>

                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => setRefundModal(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                  <button
                    onClick={() => {
                      issueRefund(refundModal.saleId, refundModal.amount, isPartial);
                      setRefundModal(null);
                      setSelSale(null);
                    }}
                    style={{ ...t.btnPrimary, flex: 2, background: t.warning }}
                  >↩️ Confirm Refund</button>
                </div>
              </div>
            </div>
          );
        })()}

        {proofModal && (() => {
          const sale = sales.find(s => s.id === proofModal.saleId);
          if (!sale) return null;
          return (
            <div
              onClick={() => setProofModal(null)}
              style={{
                position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
                display: "flex", alignItems: "center", justifyContent: "center",
                zIndex: 999, padding: isMobile ? 0 : 20,
              }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  ...t.card,
                  width: isMobile ? "100%" : 520,
                  maxWidth: "100%",
                  maxHeight: isMobile ? "100vh" : "92vh",
                  height: isMobile ? "100vh" : "auto",
                  overflow: "auto",
                  borderRadius: isMobile ? 0 : 14,
                  padding: isMobile ? 20 : 22,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                  {isMobile && (
                    <button onClick={() => setProofModal(null)} style={{ ...t.btnGhost, padding: "10px 14px", fontSize: t.fs.base, fontWeight: 700, flexShrink: 0 }}>← Back</button>
                  )}
                  <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1, minWidth: 0 }}>📎 Payment Proof</h3>
                  {!isMobile && (
                    <span onClick={() => setProofModal(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted, padding: 4 }}>✕</span>
                  )}
                </div>
                <div style={{ fontSize: t.fs.base, color: t.textMuted, marginBottom: 14 }}>
                  <strong>{sale.customer}</strong> · {sale.service} · {sale.price} {sale.currency || "EGP"}
                </div>

                {/* Status badge */}
                {(() => {
                  const st = sale.proofStatus || "none";
                  if (st === "none") return null;
                  const cfg = {
                    claimed: { color: t.warning, label: "⏳ CLAIMED — Awaiting Admin Review" },
                    approved: { color: t.success, label: "✅ APPROVED" },
                    rejected: { color: t.danger, label: "❌ REJECTED" },
                    pending: { color: t.warning, label: "⏳ PENDING" },
                  }[st] || { color: t.textMuted, label: st.toUpperCase() };
                  return (
                    <div style={{
                      background: cfg.color + "22",
                      color: cfg.color,
                      padding: "10px 14px", borderRadius: 10,
                      fontWeight: 700, fontSize: t.fs.sm,
                      marginBottom: 14, textAlign: "center",
                    }}>
                      {cfg.label}
                    </div>
                  );
                })()}

                {/* Show existing claim info (if any) */}
                {sale.paymentClaim && (
                  <div style={{ background: t.cardBg2, borderRadius: 10, padding: 12, marginBottom: 14, fontSize: t.fs.sm, lineHeight: 1.7 }}>
                    <div style={{ fontWeight: 700, marginBottom: 6, color: t.primary }}>💰 Payment Claim</div>
                    <div><strong>Amount:</strong> {sale.paymentClaim.amount} {sale.currency || "EGP"}</div>
                    {sale.paymentClaim.note && <div><strong>Note:</strong> {sale.paymentClaim.note}</div>}
                    <div><strong>Claimed by:</strong> {sale.paymentClaim.claimedBy}</div>
                    <div><strong>Claimed on:</strong> {new Date(sale.paymentClaim.claimedAt).toLocaleString()}</div>
                    {sale.approvedBy && <div style={{ color: t.success }}><strong>Approved by:</strong> {sale.approvedBy} on {new Date(sale.approvedAt).toLocaleString()}</div>}
                    {sale.rejectedBy && <div style={{ color: t.danger }}><strong>Rejected by:</strong> {sale.rejectedBy} on {new Date(sale.rejectedAt).toLocaleString()}</div>}
                  </div>
                )}

                {/* Optional: uploaded image */}
                {sale.paymentProof && sale.paymentProof.data && (
                  <div style={{ marginBottom: 14 }}>
                    <div style={{ fontSize: t.fs.sm, fontWeight: 700, marginBottom: 6 }}>📎 Attached proof:</div>
                    {sale.paymentProof.type && sale.paymentProof.type.startsWith("image/") ? (
                      <img src={sale.paymentProof.data} alt="Proof" style={{ maxWidth: "100%", maxHeight: 350, borderRadius: 8, display: "block", marginBottom: 6 }} />
                    ) : (
                      <div style={{ padding: 10, background: t.cardBg2, borderRadius: 8, fontSize: t.fs.sm }}>
                        📄 {sale.paymentProof.name} ({Math.round((sale.paymentProof.size || 0) / 1024)} KB)
                      </div>
                    )}
                    <a href={sale.paymentProof.data} download={sale.paymentProof.name} style={{ ...t.btnGhost, textDecoration: "none", display: "inline-flex", alignItems: "center", justifyContent: "center", padding: "6px 12px", fontSize: t.fs.xs }}>⬇ Download</a>
                  </div>
                )}

                {/* — CLAIM FORM — shown if payment not yet claimed or rejected (needs re-submit) */}
                {(sale.proofStatus === "none" || sale.proofStatus === "rejected" || !sale.proofStatus) && (
                  <div style={{ background: t.cardBg2, borderRadius: 10, padding: 14, marginBottom: 14 }}>
                    <div style={{ fontSize: t.fs.sm, fontWeight: 700, marginBottom: 10, color: t.primary }}>
                      💰 Submit Payment Claim
                    </div>
                    <div style={{ marginBottom: 10 }}>
                      <label style={t.label}>Amount Received *</label>
                      <input
                        type="number"
                        value={(proofModal && proofModal.amount) || ""}
                        onChange={e => setProofModal(p => ({ ...p, amount: e.target.value }))}
                        placeholder={"e.g. " + sale.price}
                        style={t.input}
                      />
                    </div>
                    <div style={{ marginBottom: 10 }}>
                      <label style={t.label}>Payment Note (optional)</label>
                      <input
                        type="text"
                        value={(proofModal && proofModal.note) || ""}
                        onChange={e => setProofModal(p => ({ ...p, note: e.target.value }))}
                        placeholder="e.g. Vodafone Cash 01270935507 at 2:30pm"
                        style={t.input}
                      />
                    </div>
                    <div style={{ marginBottom: 10 }}>
                      <label style={t.label}>📎 Attach image (optional)</label>
                      <input
                        type="file"
                        accept="image/jpeg,image/png,application/pdf"
                        onChange={(e) => uploadProof(proofModal.saleId, e.target.files[0])}
                        style={{ ...t.input, padding: 10 }}
                      />
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 4 }}>
                        ℹ️ Image stays on this device only — won't sync to cloud for speed.
                      </div>
                    </div>
                    <button
                      onClick={() => {
                        submitPaymentClaim(proofModal.saleId, proofModal.amount, proofModal.note);
                        setProofModal(null);
                      }}
                      style={{ ...t.btnPrimary, width: "100%" }}
                    >💰 Mark as Paid</button>
                  </div>
                )}

                {/* — ADMIN APPROVE/REJECT — shown when claimed (status is claimed or pending) */}
                {(sale.proofStatus === "claimed" || sale.proofStatus === "pending") && (isAdmin || can("approveProofs")) && (
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
                    <button onClick={() => { approveProof(sale.id); setProofModal(null); }} style={{ ...t.btnPrimary, background: t.success, flex: 1, minWidth: 120 }}>✓ Approve</button>
                    <button onClick={() => { rejectProof(sale.id); setProofModal(null); }} style={{ ...t.btnDanger, flex: 1, minWidth: 120 }}>✕ Reject</button>
                  </div>
                )}

                {/* — RESET button for admin — works on any status */}
                {sale.proofStatus && sale.proofStatus !== "none" && (isAdmin || can("approveProofs")) && (
                  <button onClick={() => { removeProof(sale.id); setProofModal(null); }} style={{ ...t.btnGhost, color: t.danger, borderColor: t.danger, width: "100%" }}>🗑 Reset Payment Claim</button>
                )}
              </div>
            </div>
          );
        })()}

        {/* ─── RATE / FEEDBACK MODAL ─── */}
        {showRate && (
          <div
            onClick={() => setShowRate(null)}
            style={{
              position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
              display: "flex", alignItems: "center", justifyContent: "center",
              zIndex: 999, padding: 20,
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                ...t.card,
                width: isMobile ? "100%" : 360,
                maxWidth: "100%",
                padding: 28,
                textAlign: "center",
                borderRadius: 14,
              }}
            >
              <h3 style={{ margin: "0 0 6px", fontSize: t.fs.xl, fontWeight: 700 }}>⭐ Rate Service</h3>
              <p style={{ margin: "0 0 20px", fontSize: t.fs.base, color: t.textMuted }}>
                {showRate.customer} · {showRate.service}
              </p>
              <div style={{ display: "flex", justifyContent: "center", gap: 10, marginBottom: 20 }}>
                {[1, 2, 3, 4, 5].map(star => (
                  <span
                    key={star}
                    onClick={() => submitFeedback(showRate.id, star)}
                    style={{
                      fontSize: isMobile ? 44 : 38,
                      cursor: "pointer",
                      filter: feedback[showRate.id] && feedback[showRate.id].rating >= star ? "none" : "grayscale(1) opacity(0.3)",
                      transition: "filter 0.2s, transform 0.2s",
                      padding: 2,
                    }}
                  >⭐</span>
                ))}
              </div>
              <button onClick={() => setShowRate(null)} style={{ ...t.btnGhost, width: "100%" }}>Close</button>
            </div>
          </div>
        )}

        {/* ─── BACKUP / RESTORE MODAL ─── */}
        {showBackup && (
          <div
            onClick={() => setShowBackup(false)}
            style={{
              position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
              display: "flex", alignItems: "center", justifyContent: "center",
              zIndex: 999, padding: isMobile ? 0 : 20,
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                ...t.card,
                width: isMobile ? "100%" : 500,
                maxWidth: "100%",
                maxHeight: isMobile ? "100vh" : "90vh",
                height: isMobile ? "100vh" : "auto",
                overflow: "auto",
                borderRadius: isMobile ? 0 : 14,
                padding: isMobile ? 20 : 24,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, gap: 10 }}>
                {isMobile && (
                  <button onClick={() => setShowBackup(false)} style={{ ...t.btnGhost, padding: "10px 14px", fontSize: t.fs.base, fontWeight: 700, flexShrink: 0 }}>← Back</button>
                )}
                <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1, minWidth: 0 }}>💾 Backup &amp; Restore</h3>
                {!isMobile && (
                  <span onClick={() => setShowBackup(false)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted, padding: 4 }}>✕</span>
                )}
              </div>
              <div style={{
                padding: 16,
                background: t.dark ? "#0f172a" : "#e8f4f2",
                borderRadius: 10, marginBottom: 12,
                borderLeft: "3px solid " + t.primary,
              }}>
                <h4 style={{ margin: "0 0 6px", fontSize: t.fs.md, color: t.primary }}>📤 Export Backup</h4>
                <p style={{ margin: "0 0 10px", fontSize: t.fs.sm, color: t.textMuted }}>
                  Downloads a complete backup file (JSON) including all sales, customers, team, tasks, stock, and more.
                </p>
                <button onClick={backupAll} style={{ ...t.btnPrimary, width: "100%" }}>💾 Download Backup Now</button>
              </div>

              {/* Automatic daily snapshots */}
              <div style={{
                padding: 16,
                background: t.dark ? "#052e16" : "#f0fdf4",
                borderRadius: 10, marginBottom: 12,
                borderLeft: "3px solid " + t.success,
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 6 }}>
                  <h4 style={{ margin: 0, fontSize: t.fs.md, color: t.success }}>🗄️ Daily Cloud Snapshots</h4>
                  <button
                    onClick={async () => {
                      setSnapLoading(true);
                      const list = await sb.listSnapshots("ws_" + workspaceOwnerId);
                      setSnapshots(list);
                      setSnapLoading(false);
                    }}
                    style={{ ...t.btnGhost, padding: "4px 12px", fontSize: t.fs.xs, minHeight: 30 }}
                  >{snapLoading ? "..." : "🔄 Load"}</button>
                </div>
                <p style={{ margin: "0 0 10px", fontSize: t.fs.sm, color: t.textMuted }}>
                  A dated copy is kept automatically once a day, for the last 14 days.
                </p>
                {snapshots === null ? (
                  <p style={{ margin: 0, fontSize: t.fs.xs, color: t.textMuted }}>Press Load to see what is stored.</p>
                ) : snapshots.length === 0 ? (
                  <p style={{ margin: 0, fontSize: t.fs.xs, color: t.warning }}>
                    No snapshots yet. The first one is written on your next save — make sure the SQL for
                    <code> proskill_snapshots </code> has been run.
                  </p>
                ) : snapshots.map(s => (
                  <div key={s.id} style={{
                    display: "flex", justifyContent: "space-between", alignItems: "center",
                    padding: "8px 10px", background: t.cardBg2, borderRadius: 6,
                    marginBottom: 6, gap: 8, flexWrap: "wrap",
                  }}>
                    <div style={{ fontSize: t.fs.sm }}>
                      <strong>{s.snapshot_day}</strong>
                      <span style={{ color: t.textMuted, fontSize: t.fs.xs }}>
                        {" · "}{s.sales_count != null ? s.sales_count + " sales" : "—"}
                      </span>
                    </div>
                    <button
                      onClick={async () => {
                        if (!confirm(
                          "Restore the copy from " + s.snapshot_day + "?\n\n" +
                          "Everything currently in the app is replaced by that day's data.\n" +
                          "Anything entered since then is lost.\n\n" +
                          "Download a backup first if you are unsure."
                        )) return;
                        const typed = prompt("Type RESTORE to confirm:");
                        if (typed !== "RESTORE") { alert("Cancelled."); return; }
                        const data = await sb.fetchSnapshot(s.id);
                        if (!data) { alert("Could not read that snapshot."); return; }
                        applyLoadedData(data);
                        addLog("🗄️ Restored snapshot from " + s.snapshot_day);
                        alert("✅ Restored " + s.snapshot_day + ".\n\nCheck your Sales list, then reload the page.");
                        setShowBackup(false);
                      }}
                      style={{ ...t.btnGhost, padding: "4px 12px", fontSize: t.fs.xs, minHeight: 30, color: t.warning, borderColor: t.warning }}
                    >↺ Restore</button>
                  </div>
                ))}
              </div>
              <div style={{
                padding: 16,
                background: t.dark ? "#422006" : "#fffbeb",
                borderRadius: 10,
                borderLeft: "3px solid " + t.warning,
              }}>
                <h4 style={{ margin: "0 0 6px", fontSize: t.fs.md, color: "#b45309" }}>📥 Restore From Backup</h4>
                <p style={{ margin: "0 0 10px", fontSize: t.fs.sm, color: t.textMuted }}>
                  ⚠️ This will <strong>replace ALL current data</strong> with the contents of the backup file.
                </p>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="application/json"
                  onChange={(e) => restoreBackup(e.target.files[0])}
                  style={{ display: "none" }}
                />
                <button onClick={() => fileInputRef.current && fileInputRef.current.click()} style={{ ...t.btnPrimary, background: t.warning, width: "100%" }}>📥 Choose Backup File</button>
              </div>
            </div>
          </div>
        )}

        {/* ─── WA TEMPLATES MODAL ─── */}
        {showTemplates && (
          <div
            onClick={() => { setShowTemplates(null); setEditTemplate(null); }}
            style={{
              position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
              display: "flex", alignItems: "center", justifyContent: "center",
              zIndex: 999, padding: isMobile ? 0 : 20,
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                ...t.card,
                width: isMobile ? "100%" : 620,
                maxWidth: "100%",
                maxHeight: isMobile ? "100vh" : "92vh",
                height: isMobile ? "100vh" : "auto",
                overflow: "auto",
                borderRadius: isMobile ? 0 : 14,
                padding: isMobile ? 20 : 24,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 8, flexWrap: "wrap" }}>
                {isMobile && (
                  <button onClick={() => { setShowTemplates(null); setEditTemplate(null); }} style={{ ...t.btnGhost, padding: "10px 14px", fontSize: t.fs.base, fontWeight: 700, flexShrink: 0 }}>← Back</button>
                )}
                <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1, minWidth: 0 }}>
                  💬 Templates
                  {showTemplates.sale && <span style={{ fontSize: t.fs.sm, color: t.textMuted, marginLeft: 8, fontWeight: 500 }}>for {showTemplates.sale.customer}</span>}
                </h3>
                <div style={{ display: "flex", gap: 8 }}>
                  {isAdmin && (
                    <button onClick={() => setEditTemplate({ name: "", text: "" })} style={t.btnPrimary}>+ New</button>
                  )}
                  {!isMobile && (
                    <span onClick={() => { setShowTemplates(null); setEditTemplate(null); }} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted, padding: 4 }}>✕</span>
                  )}
                </div>
              </div>

              {editTemplate && isAdmin && (
                <div style={{ ...t.card, marginBottom: 14, border: "2px solid " + t.primary }}>
                  <h4 style={{ margin: "0 0 10px", fontSize: t.fs.md, fontWeight: 700 }}>{editTemplate.id ? "Edit Template" : "New Template"}</h4>
                  <input
                    value={editTemplate.name}
                    onChange={e => setEditTemplate(p => ({ ...p, name: e.target.value }))}
                    placeholder="Template name (e.g. 🎉 Welcome)"
                    style={{ ...t.input, marginBottom: 10 }}
                  />
                  <textarea
                    value={editTemplate.text}
                    onChange={e => setEditTemplate(p => ({ ...p, text: e.target.value }))}
                    rows={8}
                    placeholder="Hi {customer}! Your {service}..."
                    style={{ ...t.input, resize: "vertical", fontFamily: "inherit", marginBottom: 10, minHeight: 120 }}
                  />
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginBottom: 12, lineHeight: 1.5 }}>
                    Available variables: <code>{"{customer}"}</code> <code>{"{service}"}</code> <code>{"{price}"}</code> <code>{"{currency}"}</code> <code>{"{period}"}</code> <code>{"{renewDate}"}</code> <code>{"{days}"}</code>
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button onClick={() => setEditTemplate(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                    <button onClick={saveTemplate} style={{ ...t.btnPrimary, flex: 1 }}>💾 Save</button>
                  </div>
                </div>
              )}

              {waTemplates.map(tp => {
                const preview = renderTemplate(tp.text, showTemplates.sale);
                return (
                  <div key={tp.id} style={{ ...t.cardCompact, marginBottom: 10 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8, flexWrap: "wrap", gap: 6 }}>
                      <h4 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 700 }}>{tp.name}</h4>
                      {isAdmin && (
                        <div style={{ display: "flex", gap: 6 }}>
                          <button onClick={() => setEditTemplate({ ...tp })} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.sm }}>✎</button>
                          <button onClick={() => deleteTemplate(tp.id)} style={{ ...t.btnDanger, padding: "4px 10px", fontSize: t.fs.sm }}>✕</button>
                        </div>
                      )}
                    </div>
                    <pre style={{
                      margin: 0, padding: 12,
                      background: t.cardBg2, borderRadius: 8,
                      fontSize: t.fs.sm,
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                      fontFamily: "inherit",
                      color: t.text,
                      maxHeight: 180, overflow: "auto",
                      lineHeight: 1.5,
                    }}>{preview}</pre>
                    <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
                      {showTemplates.sale && showTemplates.sale.customerPhone && (
                        <a
                          href={waLink(showTemplates.sale.customerPhone, preview)}
                          target="_blank"
                          rel="noreferrer"
                          style={{ ...t.btnWA, flex: 1, justifyContent: "center" }}
                        >📱 Send via WhatsApp</a>
                      )}
                      <button onClick={() => { copyToClipboard(preview); alert("Copied!"); }} style={{ ...t.btnGhost, flex: showTemplates.sale && showTemplates.sale.customerPhone ? "0 0 auto" : 1 }}>📋 Copy</button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* ─── INVOICE MODAL ─── */}
        {invSale && (
          <div
            onClick={() => setInvSale(null)}
            style={{
              position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
              display: "flex", alignItems: "center", justifyContent: "center",
              zIndex: 999, padding: isMobile ? 0 : 20,
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                background: "#fff",
                borderRadius: isMobile ? 0 : 14,
                width: isMobile ? "100%" : 580,
                maxWidth: "100%",
                maxHeight: isMobile ? "100vh" : "95vh",
                height: isMobile ? "100vh" : "auto",
                overflow: "auto",
                color: "#1a2e44",
              }}
            >
              {isMobile && (
                <div style={{ background: "#1a2e44", padding: "10px 16px", display: "flex", alignItems: "center", gap: 10 }}>
                  <button
                    onClick={() => setInvSale(null)}
                    style={{
                      background: "rgba(255,255,255,0.2)", color: "#fff",
                      border: "none", borderRadius: 8, padding: "8px 14px",
                      fontSize: 14, fontWeight: 700, cursor: "pointer", minHeight: 40,
                    }}
                  >← Back</button>
                  <span style={{ color: "#fff", fontSize: 13, opacity: 0.85 }}>Close to go back to sales</span>
                </div>
              )}
              <div style={{ background: "linear-gradient(135deg,#1a2e44,#2a9d8f)", padding: isMobile ? "18px 20px" : "22px 26px", color: "#fff" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div>
                    <h2 style={{ margin: 0, fontSize: isMobile ? 22 : 24 }}>ProSkill</h2>
                    <p style={{ margin: 0, fontSize: 9, letterSpacing: 2, opacity: 0.85 }}>DIGITAL AGENCY</p>
                  </div>
                  <div style={{ textAlign: "right" }}>
                    <p style={{ margin: 0, fontSize: isMobile ? 24 : 26, fontWeight: 800 }}>INVOICE</p>
                    <p style={{ margin: 0, fontSize: 10, opacity: 0.85 }}>#{String(invSale.id).slice(-6)}</p>
                  </div>
                </div>
              </div>
              <div style={{ padding: isMobile ? "18px 20px" : "22px 26px" }}>
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 14, marginBottom: 18 }}>
                  <div>
                    <p style={{ margin: "0 0 2px", fontSize: 9, color: "#94a3b8", fontWeight: 700 }}>BILL TO</p>
                    <p style={{ margin: "0 0 2px", fontSize: 15, fontWeight: 700 }}>{invSale.customer}</p>
                    {invSale.customerPhone && <p style={{ margin: "0 0 2px", fontSize: 11, color: "#64748b" }}>📞 {invSale.customerPhone}</p>}
                    {invSale.customerEmail && <p style={{ margin: 0, fontSize: 11, color: "#64748b" }}>✉️ {invSale.customerEmail}</p>}
                  </div>
                  <div style={{ textAlign: isMobile ? "left" : "right" }}>
                    <p style={{ margin: "0 0 2px", fontSize: 9, color: "#94a3b8", fontWeight: 700 }}>DATE</p>
                    <p style={{ margin: "0 0 2px", fontSize: 14, fontWeight: 600 }}>{invSale.soldDate}</p>
                    <p style={{ margin: 0, fontSize: 11, color: "#64748b" }}>Due: {invSale.renewDate || "N/A"}</p>
                  </div>
                </div>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12, marginBottom: 18 }}>
                  <thead>
                    <tr style={{ background: "#f5f7f9", borderBottom: "2px solid #2a9d8f" }}>
                      <th style={{ padding: "10px 12px", textAlign: "left" }}>Description</th>
                      <th style={{ padding: "10px 12px" }}>Period</th>
                      <th style={{ padding: "10px 12px", textAlign: "right" }}>Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td style={{ padding: 12 }}>{svcIcon(invSale.service)} {invSale.service}</td>
                      <td style={{ padding: 12, textAlign: "center" }}>{PERIOD_LABEL(invSale.period)}</td>
                      <td style={{ padding: 12, textAlign: "right", fontWeight: 600 }}>{invSale.price} {invSale.currency || "EGP"}</td>
                    </tr>
                  </tbody>
                </table>
                <div style={{ borderTop: "2px solid #1a2e44", paddingTop: 14, display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
                  <div>
                    <p style={{ margin: 0, fontSize: 9, color: "#94a3b8" }}>Sold by: {invSale.soldBy}</p>
                    {invSale.notes && <p style={{ margin: 0, fontSize: 9, color: "#94a3b8" }}>Note: {invSale.notes}</p>}
                  </div>
                  <div style={{ textAlign: "right" }}>
                    <p style={{ margin: 0, fontSize: 10, color: "#94a3b8" }}>TOTAL</p>
                    <p style={{ margin: 0, fontSize: isMobile ? 24 : 28, fontWeight: 800, color: "#2a9d8f" }}>{invSale.price} {invSale.currency || "EGP"}</p>
                  </div>
                </div>
                <div style={{ background: "#f5f7f9", borderRadius: 8, padding: "12px 14px", marginTop: 14 }}>
                  <p style={{ margin: "0 0 4px", fontSize: 9, fontWeight: 700, color: "#1a2e44" }}>TERMS</p>
                  <p style={{ margin: 0, fontSize: 10, color: "#64748b" }}>{COMPANY.terms}</p>
                </div>
              </div>
              <div style={{ background: "#1a2e44", padding: "16px 26px", color: "#fff", display: "flex", justifyContent: "space-around", flexWrap: "wrap", gap: 10 }}>
                <div style={{ textAlign: "center", minWidth: 100 }}>
                  <p style={{ margin: 0, fontSize: 8, opacity: 0.7 }}>WEBSITE</p>
                  <p style={{ margin: 0, fontSize: 11 }}>{COMPANY.website}</p>
                </div>
                <div style={{ textAlign: "center", minWidth: 100 }}>
                  <p style={{ margin: 0, fontSize: 8, opacity: 0.7 }}>WHATSAPP</p>
                  <p style={{ margin: 0, fontSize: 11 }}>{COMPANY.whatsapp}</p>
                </div>
                <div style={{ textAlign: "center", minWidth: 100 }}>
                  <p style={{ margin: 0, fontSize: 8, opacity: 0.7 }}>EMAIL</p>
                  <p style={{ margin: 0, fontSize: 11 }}>{COMPANY.email}</p>
                </div>
              </div>
              <div style={{ padding: isMobile ? "14px 20px" : "14px 26px", display: "flex", gap: 8, justifyContent: "flex-end", borderTop: "1px solid #e8ebe9", flexWrap: "wrap" }}>
                <button onClick={() => window.print()} style={{ background: "#2a9d8f", color: "#fff", border: "none", borderRadius: 8, padding: "10px 20px", fontSize: 13, cursor: "pointer", fontWeight: 600, minHeight: 40 }}>🖨️ Print</button>
                {invSale.customerPhone && (
                  <a
                    href={waLink(invSale.customerPhone, "Hi " + invSale.customer + ",\n\n🧾 Invoice #" + String(invSale.id).slice(-6) + "\n" + invSale.service + " · " + invSale.price + " " + (invSale.currency || "EGP") + "\n\nThank you!\n_ProSkill Digital Agency_")}
                    target="_blank"
                    rel="noreferrer"
                    style={{ background: "#25D366", color: "#fff", border: "none", borderRadius: 8, padding: "10px 20px", fontSize: 13, cursor: "pointer", fontWeight: 600, minHeight: 40, textDecoration: "none", display: "inline-flex", alignItems: "center" }}
                  >📱 Send via WhatsApp</a>
                )}
                <button onClick={() => setInvSale(null)} style={{ background: "transparent", color: "#2a9d8f", border: "1px solid #2a9d8f", borderRadius: 8, padding: "10px 20px", fontSize: 13, cursor: "pointer", fontWeight: 600, minHeight: 40 }}>Close</button>
              </div>
            </div>
          </div>
        )}

        {/* ─── CUSTOMER DETAIL MODAL ─── */}
        {selCust && (
          <div
            onClick={() => setSelCust(null)}
            style={{
              position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
              display: "flex", alignItems: "center", justifyContent: "center",
              zIndex: 998, padding: isMobile ? 0 : 20,
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                ...t.card,
                width: isMobile ? "100%" : 480,
                maxWidth: "100%",
                maxHeight: isMobile ? "100vh" : "90vh",
                height: isMobile ? "100vh" : "auto",
                overflow: "auto",
                borderRadius: isMobile ? 0 : 14,
                padding: isMobile ? 20 : 22,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                {isMobile && (
                  <button
                    onClick={() => setSelCust(null)}
                    style={{ ...t.btnGhost, padding: "10px 14px", fontSize: t.fs.base, fontWeight: 700, flexShrink: 0 }}
                  >← Back</button>
                )}
                <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>👤 {selCust.name}</h3>
                {!isMobile && (
                  <span onClick={() => setSelCust(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted, padding: 4 }}>✕</span>
                )}
              </div>

              {/* Stats grid */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 8, marginBottom: 14 }}>
                <div style={{ background: "#e8f4f2", borderRadius: 8, padding: 10, textAlign: "center" }}>
                  <div style={{ fontSize: 9, color: t.primary, fontWeight: 700 }}>SALES</div>
                  <div style={{ fontSize: 18, fontWeight: 900, color: t.primary }}>{selCust.tS}</div>
                </div>
                <div style={{ background: "#f0fdf4", borderRadius: 8, padding: 10, textAlign: "center" }}>
                  <div style={{ fontSize: 9, color: t.success, fontWeight: 700 }}>VALUE</div>
                  <div style={{ fontSize: 16, fontWeight: 900, color: t.success }}>{selCust.tV}</div>
                </div>
                <div style={{ background: "#f5f3ff", borderRadius: 8, padding: 10, textAlign: "center" }}>
                  <div style={{ fontSize: 9, color: "#8b5cf6", fontWeight: 700 }}>ACTIVE</div>
                  <div style={{ fontSize: 18, fontWeight: 900, color: "#8b5cf6" }}>{selCust.aS}</div>
                </div>
                <div style={{
                  background: selCust.h.s >= 70 ? "#f0fdf4" : selCust.h.s >= 40 ? "#fffbeb" : "#fef2f2",
                  borderRadius: 8, padding: 10, textAlign: "center",
                }}>
                  <div style={{ fontSize: 9, color: selCust.h.c, fontWeight: 700 }}>HEALTH</div>
                  <div style={{ fontSize: 18, fontWeight: 900, color: selCust.h.c }}>{selCust.h.s}%</div>
                </div>
              </div>

              {/* Contact */}
              <div style={{ ...t.cardCompact, marginBottom: 14 }}>
                {selCust.phone && (
                  <div style={{ fontSize: t.fs.base, marginBottom: 6 }}>
                    <strong>📞</strong> {selCust.phone}
                    <a href={waLink(selCust.phone, "Hi " + selCust.name)} target="_blank" rel="noreferrer" style={{ ...t.btnWA, marginLeft: 10, padding: "4px 10px", fontSize: t.fs.sm }}>WA</a>
                  </div>
                )}
                {selCust.email && <div style={{ fontSize: t.fs.base, marginBottom: 6 }}><strong>✉️</strong> {selCust.email}</div>}
                <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>
                  Customer since {selCust.createdDate || "—"}
                </div>
              </div>

              {/* History */}
              <h4 style={{ margin: "0 0 8px", fontSize: t.fs.md, fontWeight: 700 }}>Sales History ({(selCust.all || []).length})</h4>
              {(selCust.all || []).map(a => (
                <div
                  key={a.id}
                  onClick={() => { setSelSale(a); setSelCust(null); }}
                  style={{
                    padding: "10px 12px", marginBottom: 6,
                    background: t.cardBg2, borderRadius: 8,
                    fontSize: t.fs.base,
                    display: "flex", justifyContent: "space-between", alignItems: "center",
                    cursor: "pointer", gap: 10,
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600 }}>{svcIcon(a.service)} {a.service}</div>
                    <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>{a.price} {a.currency || "EGP"} · {a.soldDate}</div>
                  </div>
                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexShrink: 0 }}>
                    <span style={t.badge(a.done)}>{a.done ? "✓" : "..."}</span>
                    <span style={{ fontSize: t.fs.sm, color: daysLeft(a.renewDate) <= 0 ? t.danger : t.success, fontWeight: 600 }}>
                      {a.period === 0 ? "—" : a.period === -1 ? "∞" : daysLeft(a.renewDate) + "d"}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             📊 DASHBOARD TAB
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "dashboard" && (
          <div>
            <h2 style={{ margin: "0 0 16px", fontSize: t.fs.xl, fontWeight: 800 }}>
              📊 {isAdmin ? "Overview" : "My Dashboard"}
            </h2>

            {/* Critical alerts (admin only) */}
            {isAdmin && alerts.allN.filter(n => n.t === "danger" || n.t === "warn" || n.t === "linkedin").length > 0 && (
              <div style={{
                ...t.card,
                marginBottom: 14,
                background: t.dark ? "#422006" : "#fffbeb",
                borderLeft: "3px solid " + t.warning,
              }}>
                <h4 style={{ margin: "0 0 8px", fontSize: t.fs.md, color: "#92400e", fontWeight: 700 }}>
                  🔔 {alerts.allN.filter(n => n.t === "danger" || n.t === "warn").length} Alert{alerts.allN.filter(n => n.t === "danger" || n.t === "warn").length > 1 ? "s" : ""}
                </h4>
                {alerts.allN.filter(n => n.t === "danger" || n.t === "warn").slice(0, isMobile ? 3 : 5).map(n => (
                  <p key={n.id} style={{ margin: "4px 0", fontSize: t.fs.sm, color: n.t === "danger" ? t.danger : "#b45309" }}>{n.m}</p>
                ))}
                {alerts.allN.length > (isMobile ? 3 : 5) && (
                  <button onClick={() => setShowNotif(true)} style={{ ...t.btnGhost, marginTop: 8, fontSize: t.fs.sm }}>View all →</button>
                )}
              </div>
            )}

            {/* Top KPI cards — big & bold */}
            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(auto-fit, minmax(140px, 1fr))",
              gap: t.sp.md,
              marginBottom: t.sp.md,
            }}>
              {[
                { l: "Sales", v: myStats.tS, c: t.primaryDark },
                { l: "Revenue", v: myStats.tR.toLocaleString() + " EGP", c: t.primary },
                { l: "Profit", v: myStats.tP.toLocaleString() + " EGP", c: myStats.tP >= 0 ? t.success : t.danger },
                { l: "Pending", v: myStats.tA, c: "#8b5cf6" },
              ].map((c, i) => (
                <div key={i} style={{ ...t.card, borderTop: "3px solid " + c.c }}>
                  <p style={{ margin: 0, fontSize: t.fs.sm, color: t.textMuted, fontWeight: 600, textTransform: "uppercase", letterSpacing: 1 }}>{c.l}</p>
                  <p style={{ margin: "6px 0 0", fontSize: t.fs.xxl, fontWeight: 900, color: c.c, lineHeight: 1.1 }}>{c.v}</p>
                </div>
              ))}
            </div>

            {/* Secondary KPIs */}
            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(auto-fit, minmax(120px, 1fr))",
              gap: t.sp.sm,
              marginBottom: t.sp.md,
            }}>
              {[
                { l: "MRR", v: mrr.cur.toLocaleString(), c: t.primary },
                { l: "Churn", v: mrr.cr + "%", c: mrr.cr > 20 ? t.danger : t.warning },
                { l: "Net", v: netProfit.toLocaleString() + " EGP", c: netProfit >= 0 ? t.success : t.danger },
                { l: "Growth", v: (moCmp.growth > 0 ? "+" : "") + moCmp.growth + "%", c: moCmp.growth >= 0 ? t.success : t.danger },
                { l: "Rating", v: avgRating > 0 ? avgRating + "⭐" : "—", c: avgRating >= 4 ? t.success : t.warning },
                { l: "Tasks", v: overdueTasks.length > 0 ? overdueTasks.length + " overdue" : tasksByStatus.todo.length + " todo", c: overdueTasks.length > 0 ? t.danger : t.primary },
              ].map((c, i) => (
                <div key={i} style={{ ...t.cardCompact, borderTop: "2px solid " + c.c }}>
                  <p style={{ margin: 0, fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5 }}>{c.l}</p>
                  <p style={{ margin: "4px 0 0", fontSize: t.fs.lg, fontWeight: 800, color: c.c, lineHeight: 1.1 }}>{c.v}</p>
                </div>
              ))}
            </div>

            {/* Time period cards — expanded with QTD */}
            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "repeat(2, 1fr)" : "repeat(5, 1fr)",
              gap: t.sp.sm,
              marginBottom: t.sp.md,
            }}>
              {[
                { l: "Today (DTD)", sub: "Daily", d: myTime.daily, cl: t.warning },
                { l: "This Week (WTD)",  sub: "Week-to-date", d: myTime.weekly, cl: t.primary },
                { l: "This Month (MTD)", sub: "Month-to-date", d: myTime.monthly, cl: t.primaryDark },
                { l: "This Quarter (QTD)", sub: "Quarter-to-date", d: myTime.quarterly, cl: "#8b5cf6" },
                { l: "This Year (YTD)",  sub: "Year-to-date", d: myTime.yearly, cl: t.success },
              ].map((p, i) => (
                <div key={i} style={{ ...t.cardCompact, borderTop: "2px solid " + p.cl }}>
                  <p style={{ margin: 0, fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>{p.l}</p>
                  <p style={{ margin: 0, fontSize: 8, color: t.textMuted, textTransform: "uppercase", letterSpacing: 0.5 }}>{p.sub}</p>
                  <p style={{ margin: "4px 0 0", fontSize: t.fs.lg, fontWeight: 900, color: p.cl, lineHeight: 1 }}>{p.d.count}</p>
                  <p style={{ margin: 0, fontSize: t.fs.xs, color: t.textMuted }}>{p.d.rev.toLocaleString()} EGP</p>
                  {p.d.profit !== undefined && (
                    <p style={{ margin: 0, fontSize: t.fs.xs, color: p.d.profit >= 0 ? t.success : t.danger }}>
                      {p.d.profit >= 0 ? "+" : ""}{p.d.profit.toLocaleString()} profit
                    </p>
                  )}
                </div>
              ))}
            </div>

            {/* Custom year/month filter */}
            {(() => {
              const years = [];
              const currentYear = new Date().getFullYear();
              for (let y = currentYear - 2; y <= currentYear; y++) years.push(y);
              // Calculate filtered stats
              const filteredForPeriod = dashboardDone.filter(a => {
                if (!a.soldDate) return false;
                if (!a.soldDate.startsWith(String(dashboardYear))) return false;
                if (dashboardMonth !== "all") {
                  const m = +dashboardMonth;
                  const mStr = String(m + 1).padStart(2, "0");
                  if (!a.soldDate.startsWith(dashboardYear + "-" + mStr)) return false;
                }
                return true;
              });
              const pCount = filteredForPeriod.length;
              const pRev = filteredForPeriod.reduce((s, a) => s + netRevEGP(a), 0);
              const pProfit = filteredForPeriod.reduce((s, a) => s + (netRevEGP(a) - (a.costEGP || a.costPrice || 0)), 0);
              const pMonthLabel = dashboardMonth === "all" ? "Full Year" : MONTHS_SHORT[+dashboardMonth];
              return (
                <div style={{ ...t.card, marginBottom: t.sp.md, borderLeft: "3px solid " + t.primary }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, flexWrap: "wrap", gap: 10 }}>
                    <h3 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 700 }}>🔍 Custom Period Analysis</h3>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <select value={dashboardYear} onChange={e => setDashboardYear(+e.target.value)} style={{ ...t.input, width: "auto", minWidth: 100 }}>
                        {years.map(y => <option key={y} value={y}>{y}</option>)}
                      </select>
                      <select value={dashboardMonth} onChange={e => setDashboardMonth(e.target.value)} style={{ ...t.input, width: "auto", minWidth: 140 }}>
                        <option value="all">All months</option>
                        {MONTHS_SHORT.map((m, i) => <option key={i} value={i}>{m}</option>)}
                      </select>
                    </div>
                  </div>
                  <div style={{
                    display: "grid",
                    gridTemplateColumns: isMobile ? "repeat(3, 1fr)" : "repeat(3, 1fr)",
                    gap: t.sp.sm,
                  }}>
                    <div style={{ padding: 12, background: t.cardBg2, borderRadius: 8, textAlign: "center" }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>SALES</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.primary }}>{pCount}</div>
                    </div>
                    <div style={{ padding: 12, background: t.cardBg2, borderRadius: 8, textAlign: "center" }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>REVENUE</div>
                      <div style={{ fontSize: t.fs.md, fontWeight: 900, color: t.success }}>{pRev.toLocaleString()} EGP</div>
                    </div>
                    <div style={{ padding: 12, background: t.cardBg2, borderRadius: 8, textAlign: "center" }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>PROFIT</div>
                      <div style={{ fontSize: t.fs.md, fontWeight: 900, color: pProfit >= 0 ? t.success : t.danger }}>{pProfit.toLocaleString()} EGP</div>
                    </div>
                  </div>
                  <p style={{ margin: "10px 0 0", fontSize: t.fs.xs, color: t.textMuted, textAlign: "center" }}>
                    📅 Showing: <strong>{pMonthLabel} {dashboardYear}</strong>
                  </p>
                </div>
              );
            })()}

            {/* Chart card with period switcher */}
            <div style={{ ...t.card, marginBottom: t.sp.md }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, flexWrap: "wrap", gap: 8 }}>
                <h3 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 700 }}>Breakdown</h3>
                <div style={{ display: "flex", gap: 4 }}>
                  {[
                    { id: "wtd", l: "Week" },
                    { id: "mtd", l: "Month" },
                    { id: "ytd", l: "Year" },
                  ].map(p => (
                    <button
                      key={p.id}
                      onClick={() => setDPer(p.id)}
                      style={{
                        ...t.btnGhost,
                        padding: isMobile ? "6px 12px" : "4px 10px",
                        fontSize: t.fs.sm,
                        background: dPer === p.id ? t.primary : "transparent",
                        color: dPer === p.id ? "#fff" : t.primary,
                        minHeight: isMobile ? 36 : 28,
                      }}
                    >{p.l}</button>
                  ))}
                </div>
              </div>
              {dPer === "wtd" && <Chart data={myTime.wtdD} theme={t} />}
              {dPer === "mtd" && <Chart data={myTime.mtdD} color={t.primaryDark} theme={t} />}
              {dPer === "ytd" && <Chart data={myTime.ytdM} theme={t} />}
            </div>

            {/* Bottom split: stock + recent sales */}
            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr",
              gap: t.sp.md,
            }}>
              <div style={t.card}>
                <h3 style={{ margin: "0 0 10px", fontSize: t.fs.md, fontWeight: 700 }}>📦 Stock</h3>
                {svcNames.filter(s => (stockStatsByProduct[s]?.total || 0) > 0).map(s => {
                  const st = stockStatsByProduct[s];
                  const pct = Math.min(100, Math.round((st.avail / st.total) * 100));
                  return (
                    <div key={s} style={{ marginBottom: 10 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: t.fs.sm, marginBottom: 4 }}>
                        <span>{svcIcon(s)} {s}</span>
                        <span style={{ color: st.avail < 3 ? t.danger : t.success, fontWeight: 700 }}>{st.avail}/{st.total}</span>
                      </div>
                      <div style={{ height: 6, background: t.dark ? "#334155" : "#e8ebe9", borderRadius: 3, overflow: "hidden" }}>
                        <div style={{ height: "100%", width: pct + "%", background: st.avail < 3 ? t.danger : t.primary, borderRadius: 3, transition: "width 0.3s" }} />
                      </div>
                    </div>
                  );
                })}
                {svcNames.every(s => (stockStatsByProduct[s]?.total || 0) === 0) && (
                  <p style={{ fontSize: t.fs.sm, color: t.textMuted, textAlign: "center", padding: 14, margin: 0 }}>
                    No stock accounts yet. Go to 📦 Stock tab to add some.
                  </p>
                )}
              </div>
              <div style={t.card}>
                <h3 style={{ margin: "0 0 10px", fontSize: t.fs.md, fontWeight: 700 }}>🕒 Recent Sales</h3>
                {scopedSales.slice(0, 6).map(s => (
                  <div
                    key={s.id}
                    onClick={() => setSelSale(s)}
                    style={{
                      padding: "10px 0", borderBottom: "1px solid " + t.border,
                      fontSize: t.fs.base,
                      display: "flex", justifyContent: "space-between", alignItems: "center",
                      cursor: "pointer",
                      gap: 8,
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.customer}</div>
                      <div style={{ fontSize: t.fs.sm, color: t.textMuted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{svcIcon(s.service)} {s.service}</div>
                    </div>
                    <div style={{ textAlign: "right", flexShrink: 0 }}>
                      <div style={{ fontWeight: 700, color: s.done ? t.success : t.warning }}>{s.price} {s.currency || "EGP"}</div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{s.soldDate}</div>
                    </div>
                  </div>
                ))}
                {scopedSales.length === 0 && (
                  <p style={{ fontSize: t.fs.sm, color: t.textMuted, textAlign: "center", padding: 14, margin: 0 }}>
                    No sales yet. Go to 🔑 Sales tab to add one.
                  </p>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             💹 MRR TAB
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "mrr" && (
          <div>
            <h2 style={{ margin: "0 0 16px", fontSize: t.fs.xl, fontWeight: 800 }}>💹 MRR &amp; Profitability</h2>

            {/* Top KPIs */}
            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(auto-fit, minmax(170px, 1fr))",
              gap: t.sp.md,
              marginBottom: t.sp.lg,
            }}>
              {[
                { l: "Monthly Recurring Revenue", sub: "MRR", v: mrr.cur.toLocaleString() + " EGP", c: t.primary },
                { l: "Annual Recurring Revenue", sub: "ARR", v: mrr.arr.toLocaleString() + " EGP", c: t.primaryDark },
                { l: "Churn Rate", sub: mrr.cr > 20 ? "High" : "OK", v: mrr.cr + "%", c: mrr.cr > 20 ? t.danger : t.warning },
                { l: "Net Profit", sub: "After expenses", v: netProfit.toLocaleString() + " EGP", c: netProfit >= 0 ? t.success : t.danger },
              ].map((c, i) => (
                <div key={i} style={{ ...t.card, borderTop: "3px solid " + c.c }}>
                  <p style={{ margin: 0, fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5 }}>{c.l}</p>
                  <p style={{ margin: "6px 0 2px", fontSize: t.fs.xxl, fontWeight: 900, color: c.c, lineHeight: 1.1 }}>{c.v}</p>
                  <p style={{ margin: 0, fontSize: t.fs.sm, color: t.textMuted }}>{c.sub}</p>
                </div>
              ))}
            </div>

            {/* Service ranking */}
            <div style={{ ...t.card, marginBottom: t.sp.lg }}>
              <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>🏆 Service Ranking</h3>
              {svcNames.length === 0 ? (
                <p style={{ fontSize: t.fs.base, color: t.textMuted, textAlign: "center", padding: 20, margin: 0 }}>
                  No services yet.
                </p>
              ) : svcNames.map((s, i) => {
                const v = allStats.byS[s];
                const mg = v.rev > 0 ? Math.round(v.pft / v.rev * 100) : 0;
                return (
                  <div
                    key={s}
                    style={{
                      padding: "12px 0",
                      borderBottom: i < svcNames.length - 1 ? "1px solid " + t.border : "none",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1 }}>
                        <span style={{
                          background: i === 0 ? "#fbbf24" : i === 1 ? "#94a3b8" : i === 2 ? "#ea580c" : t.border,
                          color: "#fff", fontWeight: 800, fontSize: t.fs.sm,
                          width: 24, height: 24, borderRadius: 12,
                          display: "flex", alignItems: "center", justifyContent: "center",
                          flexShrink: 0,
                        }}>{i + 1}</span>
                        <span style={{ fontSize: t.fs.base, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {svcIcon(s)} {s}
                        </span>
                      </div>
                      <div style={{ textAlign: "right", fontSize: t.fs.sm, flexShrink: 0 }}>
                        <div style={{ fontWeight: 700, color: t.primary }}>{v.rev.toLocaleString()} EGP</div>
                        <div style={{ color: v.pft >= 0 ? t.success : t.danger }}>
                          {v.pft >= 0 ? "+" : ""}{v.pft.toLocaleString()} · {mg}% margin
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* 3-month forecast */}
            <div style={t.card}>
              <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>📈 3-Month Forecast</h3>
              <div style={{
                display: "grid",
                gridTemplateColumns: "repeat(3, 1fr)",
                gap: t.sp.sm,
              }}>
                {forecast.map(f => (
                  <div
                    key={f.month}
                    style={{
                      padding: 14,
                      background: t.cardBg2,
                      borderRadius: 10,
                      textAlign: "center",
                    }}
                  >
                    <div style={{ fontSize: t.fs.sm, color: t.textMuted, fontWeight: 700 }}>{f.month}</div>
                    <div style={{ fontSize: t.fs.xl, fontWeight: 800, color: t.primary, marginTop: 6 }}>
                      {f.rev.toLocaleString()}
                    </div>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 2 }}>EGP projected</div>
                    <div style={{ fontSize: t.fs.sm, color: t.warning, marginTop: 6, fontWeight: 600 }}>
                      🔄 {f.renewals}
                    </div>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>renewals</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             🔑 SALES TAB
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "sales_entry" && (
          <div>
            {/* Header row */}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>
                🔑 {isAdmin ? "Sales" : "My Sales"} ({filteredSales.length})
              </h2>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                {svcNames.length > 0 && (
                  <button
                    onClick={() => setNewSale({
                      service: svcNames[0], customer: "", customerPhone: "", customerEmail: "",
                      period: 1, price: 0, costPrice: 0, currency: "EGP",
                      soldDate: todayStr(), notes: "", assignedTo: null,
                    })}
                    style={t.btnPrimary}
                  >+ New Sale</button>
                )}
                <ExportMenu
                  theme={t}
                  onCsv={() => exportCSV(filteredSales.map(a => ({
                    ID: String(a.id).slice(-6),
                    Service: a.service,
                    Customer: a.customer,
                    Phone: a.customerPhone || "",
                    Email: a.customerEmail || "",
                    Vendor: a.vendor || "",
                    Price: a.price,
                    Currency: a.currency || "EGP",
                    "Sold Date": a.soldDate,
                    "Renew Date": a.renewDate,
                    Status: a.done ? "Done" : "Pending",
                    "Sold By": a.soldBy,
                  })), "sales_" + todayStr() + ".csv")}
                  onXlsx={() => exportExcel(filteredSales.map(a => ({
                    Service: a.service, Customer: a.customer, Phone: a.customerPhone || "",
                    Email: a.customerEmail || "",
                    Vendor: a.vendor || "",
                    Price: a.price, Currency: a.currency || "EGP",
                    SoldDate: a.soldDate, RenewDate: a.renewDate,
                    Status: a.done ? "Done" : "Pending",
                  })), "sales_" + todayStr() + ".xls", "Sales")}
                  onPdf={() => exportPDF("Sales Report", filteredSales.map(a => ({
                    Service: a.service, Customer: a.customer,
                    Phone: a.customerPhone || "—",
                    Email: a.customerEmail || "—",
                    Price: a.price + " " + (a.currency || "EGP"),
                    "Sold Date": a.soldDate,
                    Status: a.done ? "Done" : "Pending",
                  })), "sales_" + todayStr() + ".pdf")}
                />
              </div>
            </div>

            {/* Time period chips (default: Today) */}
            <div style={{ display: "flex", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
              {[
                { id: "today",  l: "📅 Today" },
                { id: "week",   l: "📆 This Week" },
                { id: "month",  l: "🗓 This Month" },
                { id: "year",   l: "📈 This Year" },
                { id: "all",    l: "♾ All Time" },
              ].map(p => {
                const active = salesPeriod === p.id;
                return (
                  <button
                    key={p.id}
                    onClick={() => setSalesPeriod(p.id)}
                    style={{
                      ...t.btnGhost,
                      background: active ? t.primaryDark : "transparent",
                      color: active ? "#fff" : t.primaryDark,
                      borderColor: t.primaryDark,
                      fontSize: t.fs.sm,
                      fontWeight: active ? 700 : 500,
                      padding: isMobile ? "8px 14px" : "4px 10px",
                      minHeight: isMobile ? 36 : 28,
                    }}
                  >{p.l}</button>
                );
              })}
            </div>

            {/* Filter chips */}
            <div style={{ display: "flex", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
              {[
                { id: "all",       l: "All" },
                { id: "pending",   l: "⏳ Pending" },
                { id: "done",      l: "✓ Done" },
                { id: "approved",  l: "💰 Approved" },
                { id: "cancelled", l: "✕ Cancelled" },
                { id: "followup",  l: "📞 Follow-up" },
                { id: "refunded",  l: "↩️ Refunded" },
              ].map(f => {
                const active = salesFilter === f.id;
                return (
                  <button
                    key={f.id}
                    onClick={() => setSalesFilter(f.id)}
                    style={{
                      ...t.btnGhost,
                      background: active ? t.primary : "transparent",
                      color: active ? "#fff" : t.primary,
                      fontSize: t.fs.sm,
                      padding: isMobile ? "8px 14px" : "4px 10px",
                      minHeight: isMobile ? 36 : 28,
                    }}
                  >{f.l}</button>
                );
              })}
            </div>

            {/* Search + filters */}
            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "1fr 1fr" : "2fr 1fr 1fr 1fr 1fr",
              gap: 8,
              marginBottom: 14,
            }}>
              <input placeholder="🔍 Search..." value={search} onChange={e => setSearch(e.target.value)} style={{ ...t.input, gridColumn: isMobile ? "1 / -1" : "auto" }} />
              <select value={salesFilterProd} onChange={e => setSalesFilterProd(e.target.value)} style={t.input}>
                <option value="all">All Products</option>
                {svcNames.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
              <input placeholder="📞 Phone..." value={salesFilterPhone} onChange={e => setSalesFilterPhone(e.target.value)} style={t.input} />
              <input type="date" value={dFrom} onChange={e => setDFrom(e.target.value)} style={t.input} placeholder="From" />
              <input type="date" value={dTo} onChange={e => setDTo(e.target.value)} style={t.input} placeholder="To" />
            </div>

            {/* New sale form — multi-service + customer autocomplete */}
            {newSale && (() => {
              if (!newSale.lines) {
                setTimeout(() => setNewSale(p => p ? ({
                  ...p,
                  lines: [{
                    service: p.service || svcNames[0] || "",
                    period: p.period || 1,
                    price: p.price || 0,
                    costPrice: p.costPrice || 0,
                    currency: p.currency || "EGP",
                  }],
                }) : p), 0);
                return null;
              }
              const updateLine = (idx, patch) => {
                setNewSale(p => ({ ...p, lines: p.lines.map((L, i) => i === idx ? { ...L, ...patch } : L) }));
              };
              const addLine = () => {
                setNewSale(p => ({
                  ...p,
                  lines: [...p.lines, {
                    service: svcNames.find(s => !p.lines.some(L => L.service === s)) || svcNames[0] || "",
                    period: 1, price: 0, costPrice: 0, currency: "EGP",
                  }],
                }));
              };
              const removeLine = (idx) => {
                if (newSale.lines.length <= 1) return;
                setNewSale(p => ({ ...p, lines: p.lines.filter((_, i) => i !== idx) }));
              };
              const custMatches = newSale.customer && newSale.customer.length >= 1
                ? customers.filter(c =>
                    c.name.toLowerCase().includes(newSale.customer.toLowerCase())
                    && c.name.toLowerCase() !== newSale.customer.toLowerCase()
                  ).slice(0, 6)
                : [];
              const totalPrice = newSale.lines.reduce((s, L) => s + (Number(L.price) || 0), 0);
              return (
              <div style={{ ...t.card, marginBottom: 14, border: "2px solid " + t.primary }}>
                <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>➕ New Sale</h3>

                {/* Customer section */}
                <div style={{ background: t.cardBg2, padding: 12, borderRadius: 10, marginBottom: 12 }}>
                  <div style={{ fontSize: t.fs.sm, fontWeight: 700, marginBottom: 8, color: t.primary }}>👤 Customer</div>
                  <div style={{ position: "relative", marginBottom: 10 }}>
                    <label style={t.label}>Customer Name *</label>
                    <input
                      value={newSale.customer || ""}
                      onChange={e => setNewSale(p => ({ ...p, customer: e.target.value, _showSug: true }))}
                      onFocus={() => setNewSale(p => ({ ...p, _showSug: true }))}
                      onBlur={() => setTimeout(() => setNewSale(p => p ? ({ ...p, _showSug: false }) : p), 150)}
                      placeholder="Start typing to find existing customers..."
                      style={{ ...t.input, borderColor: !newSale.customer || !newSale.customer.trim() ? t.danger : undefined }}
                      autoComplete="off"
                    />
                    {newSale._showSug && custMatches.length > 0 && (
                      <div style={{
                        position: "absolute", top: "100%", left: 0, right: 0,
                        background: t.cardBg, border: "1px solid " + t.primary,
                        borderRadius: 8, marginTop: 2, zIndex: 100,
                        boxShadow: "0 4px 12px rgba(0,0,0,0.15)",
                        maxHeight: 220, overflow: "auto",
                      }}>
                        <div style={{ padding: "6px 10px", fontSize: t.fs.xs, color: t.textMuted, borderBottom: "1px solid " + t.border, background: t.cardBg2 }}>
                          📋 Existing customers — tap to fill
                        </div>
                        {custMatches.map(c => (
                          <div
                            key={c.id}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              setNewSale(p => ({
                                ...p,
                                customer: c.name,
                                customerPhone: c.phone || p.customerPhone || "",
                                customerEmail: c.email || p.customerEmail || "",
                                _showSug: false,
                              }));
                            }}
                            style={{
                              padding: "10px 12px", cursor: "pointer",
                              borderBottom: "1px solid " + t.border,
                              fontSize: t.fs.sm,
                            }}
                          >
                            <div style={{ fontWeight: 600 }}>{c.name}</div>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                              {c.phone && "📞 " + c.phone}
                              {c.email && (c.phone ? " · " : "") + "✉️ " + c.email}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 10 }}>
                    <div>
                      <label style={t.label}>Phone</label>
                      <input value={newSale.customerPhone || ""} onChange={e => setNewSale(p => ({ ...p, customerPhone: e.target.value }))} style={t.input} />
                    </div>
                    <div>
                      <label style={t.label}>Email</label>
                      <input type="email" value={newSale.customerEmail || ""} onChange={e => setNewSale(p => ({ ...p, customerEmail: e.target.value }))} style={t.input} />
                    </div>
                  </div>
                </div>

                {/* Service lines */}
                <div style={{ fontSize: t.fs.sm, fontWeight: 700, marginBottom: 8, color: t.primary }}>
                  🛒 Services ({newSale.lines.length})
                </div>
                {newSale.lines.map((L, idx) => (
                  <div key={idx} style={{
                    background: t.cardBg2, padding: 12, borderRadius: 10, marginBottom: 10,
                    borderLeft: "3px solid " + t.primary,
                  }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                      <span style={{ fontSize: t.fs.sm, fontWeight: 700 }}>Service {idx + 1}</span>
                      {newSale.lines.length > 1 && (
                        <button onClick={() => removeLine(idx)} style={{ ...t.btnDanger, padding: "4px 10px", fontSize: t.fs.xs }}>✕ Remove</button>
                      )}
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "2fr 1fr", gap: 8, marginBottom: 8 }}>
                      <div>
                        <label style={t.label}>Service</label>
                        <select value={L.service} onChange={e => updateLine(idx, { service: e.target.value })} style={t.input}>
                          {svcNames.map(s => <option key={s}>{s}</option>)}
                        </select>
                      </div>
                      <div>
                        <label style={t.label}>Period</label>
                        <select value={L.period} onChange={e => updateLine(idx, { period: +e.target.value })} style={t.input}>
                          {PERIODS.map(p => <option key={p} value={p}>{PERIOD_LABEL(p)}</option>)}
                        </select>
                      </div>
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
                      <div>
                        <label style={t.label}>Price *</label>
                        <input type="number" value={L.price} onChange={e => updateLine(idx, { price: +e.target.value })} style={{ ...t.input, borderColor: L.price <= 0 ? t.danger : undefined }} />
                      </div>
                      <div>
                        <label style={t.label}>Cost</label>
                        <input type="number" value={L.costPrice} onChange={e => updateLine(idx, { costPrice: +e.target.value })} style={t.input} />
                      </div>
                      <div>
                        <label style={t.label}>Currency</label>
                        <select value={L.currency} onChange={e => updateLine(idx, { currency: e.target.value })} style={t.input}>
                          {CURRENCIES.map(c => <option key={c.code} value={c.code}>{c.code}</option>)}
                        </select>
                      </div>
                    </div>
                    {/* Adobe-only: pick account from tracker */}
                    {L.service === "Adobe" && adobeAccounts.length > 0 && (() => {
                      // Get accounts that are available (not currently rented)
                      const usedAccountIds = new Set(
                        adobeRentals
                          .filter(isRentalRunning)
                          .map(r => r.accountId)
                      );
                      const availableAccs = adobeAccounts.filter(a => !a.banned && !usedAccountIds.has(a.id));
                      const selectedAcc = adobeAccounts.find(a => a.id === L.adobeAccountId);
                      const datalistId = "adobeAccPick-" + idx;
                      return (
                        <div style={{ marginTop: 8, padding: 8, background: t.dark ? "rgba(42,157,143,0.08)" : "#f0fdfa", borderRadius: 6, border: "1px dashed " + t.primary }}>
                          <label style={{ ...t.label, color: t.primary }}>🎯 Adobe Account (link to tracker)</label>
                          <select
                            value={L.adobeAccountId || ""}
                            onChange={e => updateLine(idx, { adobeAccountId: e.target.value ? Number(e.target.value) : null })}
                            style={t.input}
                          >
                            <option value="">— No account / Don't link —</option>
                            {availableAccs.map(a => (
                              <option key={a.id} value={a.id}>{a.email}</option>
                            ))}
                            {selectedAcc && !availableAccs.find(a => a.id === selectedAcc.id) && (
                              <option value={selectedAcc.id}>{selectedAcc.email} (already in use)</option>
                            )}
                          </select>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 4 }}>
                            {availableAccs.length} of {adobeAccounts.length} accounts available · sale period {L.period}m will reserve this account
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                ))}

                {/* Add another service button */}
                <button
                  onClick={addLine}
                  style={{
                    ...t.btnGhost,
                    width: "100%",
                    padding: "12px",
                    fontSize: t.fs.base,
                    fontWeight: 600,
                    marginBottom: 12,
                    borderStyle: "dashed",
                    minHeight: 48,
                  }}
                >➕ Add Another Service (same customer)</button>

                {/* Shared fields */}
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 10, marginBottom: 10 }}>
                  <div>
                    <label style={t.label}>Sold Date</label>
                    <input type="date" value={newSale.soldDate} onChange={e => setNewSale(p => ({ ...p, soldDate: e.target.value }))} style={t.input} />
                  </div>
                  {isAdmin && team.length > 0 && (
                    <div>
                      <label style={t.label}>👤 Sold By</label>
                      <select value={newSale.assignedTo || ""} onChange={e => setNewSale(p => ({ ...p, assignedTo: e.target.value ? +e.target.value : null }))} style={t.input}>
                        <option value="">— Unassigned —</option>
                        {team.map(m => <option key={m.id} value={m.id}>{m.name} ({m.commissionRate || 0}%)</option>)}
                      </select>
                    </div>
                  )}
                </div>
                <div style={{ marginBottom: 10 }}>
                  <label style={t.label}>🏪 Vendor / Supplier (optional)</label>
                  <input
                    value={newSale.vendor || ""}
                    onChange={e => setNewSale(p => ({ ...p, vendor: e.target.value }))}
                    placeholder="Who you bought it from"
                    style={t.input}
                    list="vendor-picker-manual"
                  />
                  <datalist id="vendor-picker-manual">
                    {vendorOptions.map(v => <option key={v} value={v} />)}
                  </datalist>
                </div>
                <div style={{ marginBottom: 10 }}>
                  <label style={t.label}>Notes (shared across all services)</label>
                  <input value={newSale.notes || ""} onChange={e => setNewSale(p => ({ ...p, notes: e.target.value }))} style={t.input} />
                </div>

                {/* Total summary */}
                <div style={{
                  background: t.dark ? "#052e16" : "#f0fdf4",
                  padding: "12px 14px",
                  borderRadius: 10,
                  marginBottom: 12,
                  display: "flex", justifyContent: "space-between", alignItems: "center",
                }}>
                  <span style={{ fontSize: t.fs.sm, color: t.textMuted, fontWeight: 600 }}>
                    Total ({newSale.lines.length} service{newSale.lines.length > 1 ? "s" : ""})
                  </span>
                  <span style={{ fontSize: t.fs.xl, fontWeight: 800, color: t.success }}>
                    {totalPrice.toLocaleString()} {newSale.lines[0] && newSale.lines[0].currency}
                  </span>
                </div>

                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    onClick={() => {
                      // If this form was opened by Renew and is now abandoned,
                      // un-stamp the original — otherwise it silently disappears
                      // from the trackers without a renewal ever being recorded.
                      const origId = newSale && newSale.renewalOf;
                      if (origId) {
                        const prev = (newSale && newSale.renewalPrev)
                          || { renewedAt: null, renewedBy: null, renewedManually: false };
                        setSales(p => p.map(x => x.id === origId ? { ...x, ...prev } : x));
                      }
                      setNewSale(null);
                    }}
                    style={{ ...t.btnGhost, flex: 1 }}
                  >Cancel</button>
                  <button onClick={addSaleEntry} style={{ ...t.btnPrimary, flex: 2 }}>💾 Save {newSale.lines.length > 1 ? (newSale.lines.length + " Sales") : "Sale"}</button>
                </div>
              </div>
              );
            })()}

            {/* Bulk actions (admin only) */}
            {isAdmin && selBulk.length > 0 && (
              <div style={{
                ...t.card,
                marginBottom: 10,
                background: t.dark ? "#422006" : "#fffbeb",
                borderLeft: "3px solid " + t.warning,
                display: "flex", justifyContent: "space-between", alignItems: "center",
                flexWrap: "wrap", gap: 10,
              }}>
                <span style={{ fontSize: t.fs.base, fontWeight: 600 }}>{selBulk.length} selected</span>
                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={bulkDone} style={{ ...t.btnPrimary, background: t.success }}>✓ Mark Done</button>
                  <button onClick={bulkDelete} style={t.btnDanger}>🗑 Delete</button>
                  <button onClick={() => setSelBulk([])} style={t.btnGhost}>Clear</button>
                </div>
              </div>
            )}

            {/* ═══ MOBILE: CARD VIEW (grouped by service) ═══ */}
            {isMobile && (
              <div>
                {filteredSales.length === 0 ? (
                  <div style={{ ...t.card, textAlign: "center", padding: 30, color: t.textMuted }}>
                    <div style={{ fontSize: 40, marginBottom: 10 }}>📭</div>
                    <p style={{ margin: 0 }}>No sales match your filters.</p>
                  </div>
                ) : svcNames.map(svc => {
                  const svcSales = filteredSales.filter(a => a.service === svc);
                  if (!svcSales.length) return null;
                  return (
                    <div key={svc} style={{ marginBottom: 16 }}>
                      {/* Group header */}
                      <div style={{
                        display: "flex", alignItems: "center", gap: 8,
                        padding: "10px 4px 8px",
                        borderBottom: "2px solid " + t.primary,
                        marginBottom: 8,
                      }}>
                        <span style={{ fontSize: 22 }}>{svcIcon(svc)}</span>
                        <h3 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 800, flex: 1 }}>{svc}</h3>
                        <span style={{
                          fontSize: t.fs.xs, fontWeight: 700,
                          background: t.primary, color: "#fff",
                          padding: "3px 10px", borderRadius: 10,
                        }}>{svcSales.length}</span>
                      </div>
                      {svcSales.map(a => {
                  const days = daysLeft(a.renewDate);
                  const renewColor = a.period === 0 ? t.textMuted : a.period === -1 ? t.success : days <= 0 ? t.danger : days <= 7 ? t.warning : t.success;
                  return (
                    <div
                      key={a.id}
                      onClick={() => setSelSale(a)}
                      style={{
                        ...t.card,
                        marginBottom: 10,
                        cursor: "pointer",
                        background: a.refunded ? (t.dark ? "#422006" : "#fffbeb") : a.followUp ? (t.dark ? "#422006" : "#fff7ed") : t.cardBg,
                        borderLeft: a.refunded ? "4px solid " + t.warning : a.done ? "4px solid " + t.success : "4px solid " + t.warning,
                        opacity: a.refunded ? 0.85 : 1,
                      }}
                    >
                      {a.refunded && (
                        <div style={{
                          background: t.warning, color: "#fff",
                          padding: "4px 10px", borderRadius: 6,
                          fontSize: t.fs.xs, fontWeight: 700,
                          marginBottom: 8, display: "inline-block",
                        }}>↩️ {a.refundType === "partial" ? "PARTIAL" : "FULL"} REFUND · {a.refundAmount} {a.currency || "EGP"}</div>
                      )}
                      {/* Top row: service + status + bulk checkbox */}
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 8, gap: 10 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                          {isAdmin && (
                            <input
                              type="checkbox"
                              checked={selBulk.includes(a.id)}
                              onChange={() => setSelBulk(p => p.includes(a.id) ? p.filter(x => x !== a.id) : [...p, a.id])}
                              onClick={(e) => e.stopPropagation()}
                              style={{ width: 20, height: 20, accentColor: t.primary, flexShrink: 0 }}
                            />
                          )}
                          <span style={{ fontSize: 22, flexShrink: 0 }}>{svcIcon(a.service)}</span>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontSize: t.fs.md, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a.customer}</div>
                            <div style={{ fontSize: t.fs.sm, color: t.textMuted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a.service}</div>
                          </div>
                        </div>
                        <span style={t.badge(a.done)}>{a.done ? "✓ Done" : "Pending"}</span>
                      </div>

                      {/* Price + period + renewal */}
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8, gap: 8 }}>
                        <div style={{ fontSize: t.fs.lg, fontWeight: 800, color: t.success }}>
                          {a.price} {a.currency || "EGP"}
                        </div>
                        <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>
                          {PERIOD_LABEL(a.period)}
                        </div>
                        <div style={{ fontSize: t.fs.sm, color: renewColor, fontWeight: 700 }}>
                          {a.period === 0 ? "—" : a.period === -1 ? "∞" : days + "d"}
                        </div>
                      </div>

                      {/* Contact + assigned */}
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: t.fs.sm, color: t.textMuted, flexWrap: "wrap" }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          {a.customerPhone && <div>📞 {a.customerPhone}</div>}
                          {a.customerEmail && <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>✉️ {a.customerEmail}</div>}
                        </div>
                        {a.assignedTo && (() => {
                          const m = team.find(x => x.id === a.assignedTo);
                          return m ? <span style={{ color: t.primary, fontWeight: 600, flexShrink: 0 }}>👤 {m.name}</span> : null;
                        })()}
                      </div>

                      {/* Action row */}
                      <div style={{ display: "flex", gap: 6, marginTop: 10, flexWrap: "wrap" }}>
                        {canEditSale(a) && (
                          <button
                            onClick={(e) => { e.stopPropagation(); toggleDone(a.id); }}
                            style={{ ...t.btnGhost, padding: "8px 12px", fontSize: t.fs.sm, flex: 1, minWidth: 80 }}
                          >{a.done ? "↩ Undo" : "✓ Done"}</button>
                        )}
                        {canEditSale(a) && (
                          <button
                            onClick={(e) => { e.stopPropagation(); toggleFollow(a.id); }}
                            style={{
                              ...t.btnGhost, padding: "8px 12px", fontSize: t.fs.sm, flex: 1, minWidth: 80,
                              background: a.followUp ? t.warning : "transparent",
                              color: a.followUp ? "#fff" : t.warning,
                              borderColor: t.warning,
                            }}
                          >📞 {a.followUp ? "Following" : "Follow"}</button>
                        )}
                        {a.customerPhone && (
                          <a
                            href={waLink(a.customerPhone, "Hi " + a.customer)}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            style={{ ...t.btnWA, padding: "8px 12px", fontSize: t.fs.sm, flex: 1, minWidth: 80, justifyContent: "center" }}
                          >📱 WA</a>
                        )}
                        <button
                          onClick={(e) => { e.stopPropagation(); setInvSale(a); }}
                          style={{ ...t.btnGhost, padding: "8px 12px", fontSize: t.fs.sm }}
                        >🧾</button>
                      </div>
                    </div>
                  );
                })}
                    </div>
                  );
                })}
              </div>
            )}

            {/* ═══ DESKTOP: TABLE VIEW (grouped by service) ═══ */}
            {!isMobile && (
              <div>
                {filteredSales.length === 0 ? (
                  <div style={{ ...t.card, textAlign: "center", padding: 40, color: t.textMuted }}>
                    <div style={{ fontSize: 40, marginBottom: 10 }}>📭</div>
                    <p style={{ margin: 0 }}>No sales match your filters.</p>
                  </div>
                ) : svcNames.map(svc => {
                  const svcSales = filteredSales.filter(a => a.service === svc);
                  if (!svcSales.length) return null;
                  return (
                    <div key={svc} style={{ marginBottom: 16 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                        <span style={{ fontSize: 18 }}>{svcIcon(svc)}</span>
                        <h3 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 700 }}>{svc}</h3>
                        <span style={{ fontSize: t.fs.sm, color: t.textMuted, background: t.dark ? "#334155" : "#e8ebe9", padding: "2px 8px", borderRadius: 8 }}>{svcSales.length}</span>
                      </div>
                      <div style={{ ...t.card, padding: 0, overflow: "hidden" }}>
                        <div style={{ overflowX: "auto" }}>
                          <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 760, fontSize: t.fs.sm }}>
                            <thead>
                              <tr style={{ background: t.cardBg2, borderBottom: "2px solid " + t.border }}>
                                {["", "Status", "Customer", "Phone", "Period", "Price", "Date", "Renew", "Member", ""].map((h, i) => (
                                  <th key={i} style={{ textAlign: "left", padding: "10px 10px", fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5 }}>{h}</th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {svcSales.map(a => {
                                const days = daysLeft(a.renewDate);
                                const renewColor = days <= 0 ? t.danger : days <= 7 ? t.warning : t.success;
                                const m = a.assignedTo ? team.find(x => x.id === a.assignedTo) : null;
                                return (
                                  <tr
                                    key={a.id}
                                    onClick={() => setSelSale(a)}
                                    style={{
                                      borderBottom: "1px solid " + t.border,
                                      cursor: "pointer",
                                      background: a.followUp ? (t.dark ? "#422006" : "#fff7ed") : "transparent",
                                    }}
                                  >
                                    <td style={{ padding: "10px" }} onClick={e => e.stopPropagation()}>
                                      {isAdmin && (
                                        <input type="checkbox" checked={selBulk.includes(a.id)} onChange={() => setSelBulk(p => p.includes(a.id) ? p.filter(x => x !== a.id) : [...p, a.id])} />
                                      )}
                                    </td>
                                    <td style={{ padding: "10px" }}><span style={t.badge(a.done)}>{a.done ? "✓" : "..."}</span></td>
                                    <td style={{ padding: "10px", fontWeight: 600 }}>{a.customer}</td>
                                    <td style={{ padding: "10px", color: t.primary }}>{a.customerPhone || "—"}</td>
                                    <td style={{ padding: "10px" }}>{PERIOD_LABEL(a.period)}</td>
                                    <td style={{ padding: "10px", fontWeight: 700, color: t.success }}>{a.price} {a.currency || "EGP"}</td>
                                    <td style={{ padding: "10px", fontSize: t.fs.xs, color: t.textMuted }}>{a.soldDate}</td>
                                    <td style={{ padding: "10px" }}>
                                      {a.period === 0 ? "—" : a.period === -1 ? "∞" : <span style={{ color: renewColor, fontWeight: 700 }}>{days}d</span>}
                                    </td>
                                    <td style={{ padding: "10px", fontSize: t.fs.xs, color: m ? t.primary : t.textMuted }}>
                                      {m ? "👤 " + m.name : "—"}
                                    </td>
                                    <td style={{ padding: "10px" }} onClick={e => e.stopPropagation()}>
                                      <div style={{ display: "flex", gap: 4 }}>
                                        {canEditSale(a) && <button onClick={() => toggleDone(a.id)} style={{ ...t.btnGhost, padding: "4px 8px", minHeight: 28, fontSize: t.fs.xs }}>{a.done ? "↩" : "✓"}</button>}
                                        <button onClick={() => setInvSale(a)} style={{ ...t.btnGhost, padding: "4px 8px", minHeight: 28, fontSize: t.fs.xs }}>🧾</button>
                                        {canEditSale(a) && <button onClick={() => setEditSale({ ...a })} style={{ ...t.btnGhost, padding: "4px 8px", minHeight: 28, fontSize: t.fs.xs }}>✎</button>}
                                        {isAdmin && <button onClick={() => deleteSale(a.id)} style={{ ...t.btnDanger, padding: "4px 8px", minHeight: 28, fontSize: t.fs.xs }}>✕</button>}
                                      </div>
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             👤 CUSTOMERS TAB
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "customers" && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>
                👤 {isAdmin ? "Customers" : "My Customers"} ({custList.length})
              </h2>
              <ExportMenu
                theme={t}
                onCsv={() => exportCSV(custList.map(c => ({
                  Name: c.name, Phone: c.phone || "", Email: c.email || "",
                  "Total Sales": c.tS, "Active Subs": c.aS,
                  "Total Value (EGP)": c.tV, Status: c.h.l,
                })), "customers_" + todayStr() + ".csv")}
                onXlsx={() => exportExcel(custList.map(c => ({
                  Name: c.name, Phone: c.phone || "", Email: c.email || "",
                  TotalSales: c.tS, ActiveSubs: c.aS, Value: c.tV, Status: c.h.l,
                })), "customers_" + todayStr() + ".xls", "Customers")}
                onPdf={() => exportPDF("Customer Report", custList.map(c => ({
                  Name: c.name, Phone: c.phone || "—",
                  Sales: c.tS, Active: c.aS,
                  Value: c.tV.toLocaleString(), Status: c.h.l,
                })), "customers_" + todayStr() + ".pdf")}
              />
            </div>

            {/* Search + filter */}
            <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "2fr 1fr", gap: 8, marginBottom: 14 }}>
              <input
                placeholder="🔍 Search by name, phone, email..."
                value={custSearch}
                onChange={e => setCustSearch(e.target.value)}
                style={t.input}
              />
              <select value={custFilterStatus} onChange={e => setCustFilterStatus(e.target.value)} style={t.input}>
                <option value="all">All Customers</option>
                <option value="active">🔄 Active (has running sub)</option>
                <option value="unpaid">💳 Not Paid</option>
                <option value="followup">📞 Follow-up</option>
                <option value="upcomingRenew">⏰ Upcoming Renew (≤14d)</option>
                <option value="recurring">⭐ Recurring Customer (2+ sales)</option>
              </select>
            </div>

            {(() => {
              const filtered = custList.filter(c => {
                if (custSearch) {
                  const s = custSearch.toLowerCase();
                  if (!c.name.toLowerCase().includes(s) && !(c.phone || "").includes(s) && !(c.email || "").toLowerCase().includes(s)) return false;
                }
                const cSales = c.all || [];
                if (custFilterStatus === "active") return c.aS > 0;
                if (custFilterStatus === "unpaid") {
                  return cSales.some(a => {
                    const pi = a.checklist ? a.checklist.find(x => x.label.toLowerCase().includes("payment")) : null;
                    return pi && !pi.checked;
                  });
                }
                if (custFilterStatus === "followup") return cSales.some(a => a.followUp);
                if (custFilterStatus === "upcomingRenew") {
                  return cSales.some(a => a.done && a.renewDate && daysLeft(a.renewDate) >= 0 && daysLeft(a.renewDate) <= 14);
                }
                if (custFilterStatus === "recurring") return cSales.filter(a => a.done).length >= 2;
                return true;
              });

              if (filtered.length === 0) {
                return (
                  <div style={{ ...t.card, textAlign: "center", padding: 30, color: t.textMuted }}>
                    <div style={{ fontSize: 40, marginBottom: 10 }}>👥</div>
                    <p style={{ margin: 0 }}>No customers match your filters.</p>
                    {customers.length === 0 && (
                      <p style={{ margin: "8px 0 0", fontSize: t.fs.sm }}>
                        Customers are added automatically when you create sales.
                      </p>
                    )}
                  </div>
                );
              }

              // MOBILE: card view
              if (isMobile) {
                return filtered.map(c => (
                  <div
                    key={c.id}
                    onClick={() => setSelCust(c)}
                    style={{
                      ...t.card,
                      marginBottom: 10,
                      cursor: "pointer",
                      borderLeft: "4px solid " + c.h.c,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, marginBottom: 8 }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: t.fs.md, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.name}</div>
                        {c.phone && <div style={{ fontSize: t.fs.sm, color: t.primary, marginTop: 2 }}>📞 {c.phone}</div>}
                        {c.email && <div style={{ fontSize: t.fs.sm, color: t.textMuted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>✉️ {c.email}</div>}
                      </div>
                      <span style={{
                        padding: "4px 10px", borderRadius: 20, fontSize: t.fs.sm, fontWeight: 700,
                        background: c.h.s >= 70 ? "#f0fdf4" : c.h.s >= 40 ? "#fffbeb" : "#fef2f2",
                        color: c.h.c,
                        flexShrink: 0,
                      }}>{c.h.l} {c.h.s}%</span>
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8, marginTop: 10 }}>
                      <div style={{ textAlign: "center", padding: 8, background: t.cardBg2, borderRadius: 8 }}>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Sales</div>
                        <div style={{ fontSize: t.fs.lg, fontWeight: 800, color: t.primary }}>{c.tS}</div>
                      </div>
                      <div style={{ textAlign: "center", padding: 8, background: t.cardBg2, borderRadius: 8 }}>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Value</div>
                        <div style={{ fontSize: t.fs.lg, fontWeight: 800, color: t.success }}>{c.tV}</div>
                      </div>
                      <div style={{ textAlign: "center", padding: 8, background: t.cardBg2, borderRadius: 8 }}>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Active</div>
                        <div style={{ fontSize: t.fs.lg, fontWeight: 800, color: "#8b5cf6" }}>{c.aS}</div>
                      </div>
                    </div>
                  </div>
                ));
              }

              // DESKTOP: list view
              return (
                <div style={t.card}>
                  {filtered.map(c => (
                    <div
                      key={c.id}
                      onClick={() => setSelCust(c)}
                      style={{
                        padding: "10px 0", borderBottom: "1px solid " + t.border,
                        cursor: "pointer",
                        display: "flex", justifyContent: "space-between", alignItems: "center",
                        gap: 12, flexWrap: "wrap",
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: t.fs.base, fontWeight: 600 }}>{c.name}</div>
                        <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>
                          {c.phone && "📞 " + c.phone}
                          {c.phone && c.email && " · "}
                          {c.email && "✉️ " + c.email}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 10, alignItems: "center", flexShrink: 0 }}>
                        <span style={{ fontSize: t.fs.sm, fontWeight: 700, color: t.primary }}>{c.tS} sales</span>
                        <span style={{ fontSize: t.fs.sm, color: t.success }}>{c.tV.toLocaleString()} EGP</span>
                        <span style={{
                          padding: "2px 8px", borderRadius: 8, fontSize: t.fs.xs,
                          background: c.h.s >= 70 ? "#f0fdf4" : c.h.s >= 40 ? "#fffbeb" : "#fef2f2",
                          color: c.h.c, fontWeight: 700,
                        }}>{c.h.l}</span>
                      </div>
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             ✅ TASKS TAB (with status stages)
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "tasks" && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>
                ✅ {isAdmin ? "Tasks" : "My Tasks"} ({visibleTasks.length})
              </h2>
              <button onClick={() => setNewTask({ title: "", description: "", priority: "medium", deadline: "", assignedTo: memberId || (team[0] && team[0].id) || null })} style={t.btnPrimary}>+ New Task</button>
            </div>

            {/* Overdue warning */}
            {overdueTasks.length > 0 && (
              <div style={{
                ...t.card,
                marginBottom: 12,
                background: t.dark ? "#450a0a" : "#fef2f2",
                borderLeft: "3px solid " + t.danger,
              }}>
                <p style={{ margin: 0, fontSize: t.fs.base, color: t.danger, fontWeight: 700 }}>
                  ⚠️ {overdueTasks.length} overdue task{overdueTasks.length > 1 ? "s" : ""}
                </p>
              </div>
            )}

            {/* New task form */}
            {newTask && (
              <div style={{ ...t.card, marginBottom: 14, border: "2px solid " + t.primary }}>
                <h3 style={{ margin: "0 0 10px", fontSize: t.fs.md, fontWeight: 700 }}>➕ New Task</h3>
                <div style={{ marginBottom: 10 }}>
                  <label style={t.label}>Title *</label>
                  <input value={newTask.title} onChange={e => setNewTask(p => ({ ...p, title: e.target.value }))} style={t.input} autoFocus />
                </div>
                <div style={{ marginBottom: 10 }}>
                  <label style={t.label}>Description</label>
                  <textarea value={newTask.description} onChange={e => setNewTask(p => ({ ...p, description: e.target.value }))} rows={2} style={{ ...t.input, resize: "vertical", minHeight: 60 }} />
                </div>
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "1fr 1fr 1fr", gap: 10, marginBottom: 10 }}>
                  <div>
                    <label style={t.label}>Priority</label>
                    <select value={newTask.priority} onChange={e => setNewTask(p => ({ ...p, priority: e.target.value }))} style={t.input}>
                      {TASK_PRIORITIES.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                    </select>
                  </div>
                  <div>
                    <label style={t.label}>Deadline</label>
                    <input type="date" value={newTask.deadline} onChange={e => setNewTask(p => ({ ...p, deadline: e.target.value }))} style={t.input} />
                  </div>
                  {isAdmin && team.length > 0 && (
                    <div style={{ gridColumn: isMobile ? "1 / -1" : "auto" }}>
                      <label style={t.label}>👤 Assign To</label>
                      <select value={newTask.assignedTo || ""} onChange={e => setNewTask(p => ({ ...p, assignedTo: e.target.value ? +e.target.value : null }))} style={t.input}>
                        <option value="">— Unassigned —</option>
                        {team.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                      </select>
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => setNewTask(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                  <button onClick={addTask} style={{ ...t.btnPrimary, flex: 1 }}>💾 Add Task</button>
                </div>
              </div>
            )}

            {/* Edit task modal */}
            {editTask && (
              <div
                onClick={() => setEditTask(null)}
                style={{
                  position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
                  display: "flex", alignItems: "center", justifyContent: "center",
                  zIndex: 999, padding: isMobile ? 0 : 20,
                }}
              >
                <div
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    ...t.card,
                    width: isMobile ? "100%" : 440,
                    maxWidth: "100%",
                    height: isMobile ? "100vh" : "auto",
                    maxHeight: isMobile ? "100vh" : "90vh",
                    overflow: "auto",
                    borderRadius: isMobile ? 0 : 14,
                    padding: isMobile ? 20 : 22,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                    {isMobile && (
                      <button onClick={() => setEditTask(null)} style={{ ...t.btnGhost, padding: "10px 14px", fontSize: t.fs.base, fontWeight: 700, flexShrink: 0 }}>← Back</button>
                    )}
                    <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1, minWidth: 0 }}>✎ Edit Task</h3>
                    {!isMobile && (
                      <span onClick={() => setEditTask(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted, padding: 4 }}>✕</span>
                    )}
                  </div>
                  <div style={{ marginBottom: 10 }}>
                    <label style={t.label}>Title</label>
                    <input value={editTask.title} onChange={e => setEditTask(p => ({ ...p, title: e.target.value }))} style={t.input} />
                  </div>
                  <div style={{ marginBottom: 10 }}>
                    <label style={t.label}>Description</label>
                    <textarea value={editTask.description || ""} onChange={e => setEditTask(p => ({ ...p, description: e.target.value }))} rows={3} style={{ ...t.input, resize: "vertical" }} />
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "1fr 1fr 1fr", gap: 10, marginBottom: 12 }}>
                    <div>
                      <label style={t.label}>Priority</label>
                      <select value={editTask.priority || "medium"} onChange={e => setEditTask(p => ({ ...p, priority: e.target.value }))} style={t.input}>
                        {TASK_PRIORITIES.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                      </select>
                    </div>
                    <div>
                      <label style={t.label}>Deadline</label>
                      <input type="date" value={editTask.deadline || ""} onChange={e => setEditTask(p => ({ ...p, deadline: e.target.value }))} style={t.input} />
                    </div>
                    {isAdmin && team.length > 0 && (
                      <div style={{ gridColumn: isMobile ? "1 / -1" : "auto" }}>
                        <label style={t.label}>Assigned</label>
                        <select value={editTask.assignedTo || ""} onChange={e => setEditTask(p => ({ ...p, assignedTo: e.target.value ? +e.target.value : null }))} style={t.input}>
                          <option value="">—</option>
                          {team.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                        </select>
                      </div>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button onClick={() => setEditTask(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                    <button onClick={saveEditTask} style={{ ...t.btnPrimary, flex: 1 }}>💾 Save</button>
                  </div>
                </div>
              </div>
            )}

            {/* Kanban-lite: 3 columns on desktop, stacked on mobile */}
            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr 1fr",
              gap: 12,
            }}>
              {TASK_STATUSES.map(s => {
                const items = tasksByStatus[s.id] || [];
                return (
                  <div
                    key={s.id}
                    style={{
                      ...t.card,
                      borderTop: "3px solid " + s.color,
                      minHeight: isMobile ? "auto" : 200,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                      <h3 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 700, color: s.color }}>
                        {s.icon} {s.label}
                      </h3>
                      <span style={{ fontSize: t.fs.sm, color: t.textMuted, background: t.cardBg2, padding: "2px 10px", borderRadius: 10, fontWeight: 700 }}>{items.length}</span>
                    </div>
                    {items.length === 0 ? (
                      <p style={{ fontSize: t.fs.sm, color: t.textMuted, textAlign: "center", padding: 20, margin: 0, fontStyle: "italic" }}>No tasks</p>
                    ) : items.map(tk => {
                      const prio = TASK_PRIORITIES.find(p => p.id === (tk.priority || "medium"));
                      const overdue = (tk.status || "todo") !== "done" && tk.deadline && tk.deadline < todayStr();
                      const assignedName = tk.assignedTo ? (team.find(m => m.id === tk.assignedTo) || {}).name : null;
                      return (
                        <div
                          key={tk.id}
                          style={{
                            padding: 12,
                            marginBottom: 8,
                            background: overdue ? (t.dark ? "#450a0a" : "#fef2f2") : t.cardBg2,
                            borderRadius: 10,
                            borderLeft: "3px solid " + (overdue ? t.danger : prio.color),
                            cursor: canEditTask(tk) ? "default" : "default",
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8, marginBottom: 6 }}>
                            <div style={{ fontSize: t.fs.md, fontWeight: 700, textDecoration: tk.status === "done" ? "line-through" : "none", color: tk.status === "done" ? t.textMuted : t.text, minWidth: 0, flex: 1 }}>
                              {tk.title}
                            </div>
                            <span style={{
                              padding: "2px 8px", borderRadius: 8, fontSize: t.fs.xs, fontWeight: 700,
                              background: prio.color + "22", color: prio.color,
                              textTransform: "uppercase", flexShrink: 0,
                            }}>{prio.label}</span>
                          </div>
                          {tk.description && (
                            <p style={{ margin: "0 0 8px", fontSize: t.fs.sm, color: t.textMuted }}>{tk.description}</p>
                          )}
                          <div style={{ display: "flex", gap: 8, fontSize: t.fs.sm, color: t.textMuted, flexWrap: "wrap", marginBottom: 8 }}>
                            {tk.deadline && (
                              <span style={{ color: overdue ? t.danger : t.textMuted, fontWeight: overdue ? 700 : 500 }}>
                                📅 {tk.deadline}{overdue ? " ⚠️" : ""}
                              </span>
                            )}
                            {assignedName && <span style={{ color: t.primary }}>👤 {assignedName}</span>}
                          </div>

                          {/* Status cycle buttons — one-tap to advance status */}
                          {canEditTask(tk) && (
                            <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                              {TASK_STATUSES.map(st => {
                                const active = (tk.status || "todo") === st.id;
                                return (
                                  <button
                                    key={st.id}
                                    onClick={() => setTaskStatus(tk.id, st.id)}
                                    style={{
                                      flex: 1,
                                      padding: isMobile ? "8px 4px" : "4px 6px",
                                      fontSize: t.fs.xs,
                                      background: active ? st.color : "transparent",
                                      color: active ? "#fff" : st.color,
                                      border: "1px solid " + st.color,
                                      borderRadius: 6,
                                      cursor: "pointer",
                                      fontWeight: active ? 700 : 500,
                                      minHeight: isMobile ? 32 : 22,
                                      whiteSpace: "nowrap",
                                    }}
                                  >{st.icon} {isMobile ? st.label : st.label.split(" ")[0]}</button>
                                );
                              })}
                            </div>
                          )}
                          <div style={{ display: "flex", gap: 6, marginTop: 8, justifyContent: "flex-end" }}>
                            {canEditTask(tk) && <button onClick={() => setEditTask({ ...tk })} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs }}>✎</button>}
                            {isAdmin && <button onClick={() => deleteTask(tk.id)} style={{ ...t.btnDanger, padding: "4px 10px", fontSize: t.fs.xs }}>🗑</button>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>

            {visibleTasks.length === 0 && (
              <div style={{ ...t.card, textAlign: "center", padding: 30, color: t.textMuted, marginTop: 12 }}>
                <div style={{ fontSize: 40, marginBottom: 10 }}>📝</div>
                <p style={{ margin: 0 }}>No tasks yet. Click "+ New Task" to create one.</p>
              </div>
            )}
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             📦 STOCK TAB
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "stock" && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>📦 Stock / Accounts</h2>
              <button
                onClick={() => {
                  setStockNewRow({ product: svcNames[0] || "", email: "", password: "", link: "", note: "", attachment: null });
                  setStockShowAdd(s => !s);
                }}
                style={t.btnPrimary}
              >+ Add Account</button>
            </div>

            {/* Summary cards */}
            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(auto-fit, minmax(140px, 1fr))",
              gap: t.sp.sm,
              marginBottom: 14,
            }}>
              <div style={{ ...t.card, borderTop: "3px solid " + t.primary }}>
                <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>Available</div>
                <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: t.primary }}>{stockTotalAvail}</div>
              </div>
              <div style={{ ...t.card, borderTop: "3px solid " + t.danger }}>
                <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>Sold</div>
                <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: t.danger }}>{stockTotalSold}</div>
              </div>
              {svcNames.filter(p => (stockStatsByProduct[p]?.total || 0) > 0).map(p => {
                const st = stockStatsByProduct[p];
                const active = stockFilterProd === p;
                return (
                  <div
                    key={p}
                    onClick={() => setStockFilterProd(fp => fp === p ? "all" : p)}
                    style={{
                      ...t.card,
                      background: active ? (t.dark ? "rgba(42,157,143,0.15)" : "#e8f4f2") : t.cardBg,
                      border: active ? "2px solid " + t.primary : "1px solid " + t.border,
                      cursor: "pointer",
                    }}
                  >
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {svcIcon(p)} {p}
                    </div>
                    <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: active ? t.primary : (st.avail === 0 ? t.danger : t.success) }}>{st.avail}</div>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{st.sold} sold · {st.total} total</div>
                  </div>
                );
              })}
            </div>

            {/* New account form */}
            {stockShowAdd && (
              <div style={{ ...t.card, marginBottom: 14, border: "2px solid " + t.primary }}>
                <h3 style={{ margin: "0 0 10px", fontSize: t.fs.md, fontWeight: 700 }}>➕ New Account</h3>
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 10, marginBottom: 10 }}>
                  <div>
                    <label style={t.label}>Product</label>
                    <select value={stockNewRow.product} onChange={e => setStockNewRow(p => ({ ...p, product: e.target.value }))} style={t.input}>
                      {svcNames.map(p => <option key={p}>{p}</option>)}
                    </select>
                  </div>
                  <div>
                    <label style={t.label}>Email *</label>
                    <input value={stockNewRow.email} onChange={e => setStockNewRow(p => ({ ...p, email: e.target.value }))} style={t.input} />
                  </div>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 10, marginBottom: 10 }}>
                  <div>
                    <label style={t.label}>Password</label>
                    <input value={stockNewRow.password} onChange={e => setStockNewRow(p => ({ ...p, password: e.target.value }))} style={t.input} />
                  </div>
                  <div>
                    <label style={t.label}>Link</label>
                    <input value={stockNewRow.link} onChange={e => setStockNewRow(p => ({ ...p, link: e.target.value }))} style={t.input} placeholder="https://..." />
                  </div>
                </div>
                <div style={{ marginBottom: 10 }}>
                  <label style={t.label}>📎 Attachment (optional, image or PDF)</label>
                  {stockNewRow.attachment && stockNewRow.attachment.data ? (
                    <div style={{ background: t.cardBg2, padding: 10, borderRadius: 8, marginBottom: 6 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: t.fs.sm }}>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {stockNewRow.attachment.type && stockNewRow.attachment.type.startsWith("image/") ? "🖼" : "📄"} {stockNewRow.attachment.name}
                          {" "}({Math.round((stockNewRow.attachment.size || 0) / 1024)} KB)
                        </span>
                        <button onClick={() => setStockNewRow(p => ({ ...p, attachment: null }))} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, color: t.danger }}>✕ Remove</button>
                      </div>
                      {stockNewRow.attachment.type && stockNewRow.attachment.type.startsWith("image/") && (
                        <img src={stockNewRow.attachment.data} alt="preview" style={{ maxWidth: "100%", maxHeight: 200, marginTop: 8, borderRadius: 6 }} />
                      )}
                    </div>
                  ) : (
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/gif,image/webp,application/pdf"
                      onChange={(e) => uploadStockAttachment(e.target.files[0], setStockNewRow)}
                      style={{ ...t.input, padding: 10 }}
                    />
                  )}
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 4 }}>
                    ℹ️ Max 5 MB. Stays on this device only — won't sync to cloud (for speed).
                  </div>
                </div>
                <div style={{ marginBottom: 10 }}>
                  <label style={t.label}>Note</label>
                  <input value={stockNewRow.note} onChange={e => setStockNewRow(p => ({ ...p, note: e.target.value }))} style={t.input} />
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => setStockShowAdd(false)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                  <button onClick={addStockRow} style={{ ...t.btnPrimary, flex: 1 }}>💾 Add</button>
                </div>
              </div>
            )}

            {/* Search + view filter */}
            <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap", alignItems: "center" }}>
              <input
                placeholder="🔍 Search email, product, note..."
                value={stockSearch}
                onChange={e => setStockSearch(e.target.value)}
                style={{ ...t.input, flex: 1, minWidth: 200 }}
              />
              {["all", "available", "sold"].map(v => (
                <button
                  key={v}
                  onClick={() => setStockView(v)}
                  style={{
                    ...t.btnGhost,
                    padding: isMobile ? "8px 14px" : "6px 12px",
                    fontSize: t.fs.sm,
                    background: stockView === v ? t.primary : "transparent",
                    color: stockView === v ? "#fff" : t.primary,
                    textTransform: "capitalize",
                  }}
                >{v}</button>
              ))}
            </div>

            {/* ═══ MOBILE: CARD VIEW (grouped by product) ═══ */}
            {isMobile && (
              <div>
                {stockFiltered.length === 0 ? (
                  <div style={{ ...t.card, textAlign: "center", padding: 30, color: t.textMuted }}>
                    <div style={{ fontSize: 40, marginBottom: 10 }}>📦</div>
                    <p style={{ margin: 0 }}>No accounts match your filters.</p>
                  </div>
                ) : svcNames.map(prod => {
                  const prodRows = stockFiltered.filter(r => r.product === prod);
                  if (!prodRows.length) return null;
                  const prodAvail = prodRows.filter(r => !r.sold).length;
                  const prodSold = prodRows.filter(r => r.sold).length;
                  return (
                    <div key={prod} style={{ marginBottom: 16 }}>
                      {/* Product group header */}
                      <div style={{
                        display: "flex", alignItems: "center", gap: 8,
                        padding: "10px 4px 8px",
                        borderBottom: "2px solid " + t.primary,
                        marginBottom: 8,
                      }}>
                        <span style={{ fontSize: 22 }}>{svcIcon(prod)}</span>
                        <h3 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 800, flex: 1 }}>{prod}</h3>
                        <span style={{
                          fontSize: t.fs.xs, fontWeight: 700,
                          background: t.success, color: "#fff",
                          padding: "3px 8px", borderRadius: 10,
                        }}>{prodAvail} avail</span>
                        {prodSold > 0 && (
                          <span style={{
                            fontSize: t.fs.xs, fontWeight: 700,
                            background: t.danger, color: "#fff",
                            padding: "3px 8px", borderRadius: 10,
                          }}>{prodSold} sold</span>
                        )}
                      </div>
                      {prodRows.map(row => {
                  const isEdit = stockEditId === row.id;
                  if (isEdit) {
                    return (
                      <div key={row.id} style={{ ...t.card, marginBottom: 10, border: "2px solid " + t.primary }}>
                        <div style={{ marginBottom: 8 }}>
                          <label style={t.label}>Product</label>
                          <select value={stockEditRow.product} onChange={e => setStockEditRow(p => ({ ...p, product: e.target.value }))} style={t.input}>
                            {svcNames.map(p => <option key={p}>{p}</option>)}
                          </select>
                        </div>
                        <div style={{ marginBottom: 8 }}>
                          <label style={t.label}>Email</label>
                          <input value={stockEditRow.email} onChange={e => setStockEditRow(p => ({ ...p, email: e.target.value }))} style={t.input} />
                        </div>
                        <div style={{ marginBottom: 8 }}>
                          <label style={t.label}>Password</label>
                          <input value={stockEditRow.password || ""} onChange={e => setStockEditRow(p => ({ ...p, password: e.target.value }))} style={t.input} />
                        </div>
                        <div style={{ marginBottom: 8 }}>
                          <label style={t.label}>Link</label>
                          <input value={stockEditRow.link || ""} onChange={e => setStockEditRow(p => ({ ...p, link: e.target.value }))} style={t.input} />
                        </div>
                        <div style={{ marginBottom: 8 }}>
                          <label style={t.label}>📎 Attachment</label>
                          {stockEditRow.attachment && stockEditRow.attachment.data ? (
                            <div style={{ background: t.cardBg2, padding: 10, borderRadius: 8 }}>
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: t.fs.sm }}>
                                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                  {stockEditRow.attachment.type && stockEditRow.attachment.type.startsWith("image/") ? "🖼" : "📄"} {stockEditRow.attachment.name}
                                  {" "}({Math.round((stockEditRow.attachment.size || 0) / 1024)} KB)
                                </span>
                                <button onClick={() => setStockEditRow(p => ({ ...p, attachment: null }))} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, color: t.danger }}>✕</button>
                              </div>
                              {stockEditRow.attachment.type && stockEditRow.attachment.type.startsWith("image/") && (
                                <img src={stockEditRow.attachment.data} alt="preview" style={{ maxWidth: "100%", maxHeight: 200, marginTop: 8, borderRadius: 6 }} />
                              )}
                            </div>
                          ) : stockEditRow.attachment && stockEditRow.attachment._stripped ? (
                            <div style={{ background: t.cardBg2, padding: 10, borderRadius: 8, fontSize: t.fs.sm, color: t.textMuted }}>
                              📄 {stockEditRow.attachment.name} (uploaded on another device — re-upload here to view)
                              <input
                                type="file"
                                accept="image/jpeg,image/png,image/gif,image/webp,application/pdf"
                                onChange={(e) => uploadStockAttachment(e.target.files[0], setStockEditRow)}
                                style={{ ...t.input, padding: 10, marginTop: 6 }}
                              />
                            </div>
                          ) : (
                            <input
                              type="file"
                              accept="image/jpeg,image/png,image/gif,image/webp,application/pdf"
                              onChange={(e) => uploadStockAttachment(e.target.files[0], setStockEditRow)}
                              style={{ ...t.input, padding: 10 }}
                            />
                          )}
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 4 }}>
                            ℹ️ Max 5 MB. Stays on this device only.
                          </div>
                        </div>
                        <div style={{ marginBottom: 8 }}>
                          <label style={t.label}>Note</label>
                          <input value={stockEditRow.note || ""} onChange={e => setStockEditRow(p => ({ ...p, note: e.target.value }))} style={t.input} />
                        </div>
                        <div style={{ display: "flex", gap: 8 }}>
                          <button onClick={() => { setStockEditId(null); setStockEditRow(null); }} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                          <button onClick={saveStockEdit} style={{ ...t.btnPrimary, flex: 1 }}>💾 Save</button>
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div
                      key={row.id}
                      style={{
                        ...t.card,
                        marginBottom: 10,
                        borderLeft: "4px solid " + (row.sold ? t.danger : t.success),
                        opacity: row.sold ? 0.75 : 1,
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, marginBottom: 8 }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: t.fs.md, fontWeight: 700 }}>{svcIcon(row.product)} {row.product}</div>
                        </div>
                        <span style={{
                          padding: "4px 10px", borderRadius: 20, fontSize: t.fs.sm, fontWeight: 700,
                          background: row.sold ? "#fef2f2" : "#e8f4f2",
                          color: row.sold ? t.danger : t.primary,
                        }}>{row.sold ? "Sold" : "Available"}</span>
                      </div>
                      <div style={{ fontSize: t.fs.base, marginBottom: 6, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                        <strong>📧</strong> <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{row.email}</span>
                        <CopyBtn text={row.email} label="email" theme={t} />
                      </div>
                      {row.password && (
                        <div style={{ fontSize: t.fs.base, marginBottom: 6, display: "flex", gap: 6, alignItems: "center" }}>
                          <strong>🔑</strong> <PassCell val={row.password} theme={t} />
                        </div>
                      )}
                      {row.link && (
                        <div style={{ fontSize: t.fs.sm, marginBottom: 6 }}>
                          <a href={row.link} target="_blank" rel="noreferrer" style={{ color: t.primary }}>🔗 Open Link</a>
                        </div>
                      )}
                      {row.attachment && row.attachment.data && (
                        <div style={{ fontSize: t.fs.sm, marginBottom: 6 }}>
                          {row.attachment.type && row.attachment.type.startsWith("image/") ? (
                            <a href={row.attachment.data} target="_blank" rel="noreferrer">
                              <img src={row.attachment.data} alt={row.attachment.name} style={{ maxWidth: "100%", maxHeight: 120, borderRadius: 6, border: "1px solid " + t.border }} />
                            </a>
                          ) : (
                            <a href={row.attachment.data} download={row.attachment.name} style={{ color: t.primary }}>
                              📎 {row.attachment.name} ({Math.round((row.attachment.size || 0) / 1024)} KB)
                            </a>
                          )}
                        </div>
                      )}
                      {row.attachment && !row.attachment.data && row.attachment._stripped && (
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginBottom: 6 }}>
                          📎 {row.attachment.name} (uploaded on another device)
                        </div>
                      )}
                      {row.note && (
                        <div style={{ fontSize: t.fs.sm, color: t.textMuted, marginBottom: 8, fontStyle: "italic" }}>💬 {row.note}</div>
                      )}
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button
                          onClick={() => toggleStockSold(row.id)}
                          style={{
                            ...t.btnGhost,
                            flex: 1,
                            fontSize: t.fs.sm,
                            background: row.sold ? "transparent" : t.primary,
                            color: row.sold ? t.primary : "#fff",
                          }}
                        >{row.sold ? "↩ Mark Available" : "✓ Mark Sold"}</button>
                        <button onClick={() => { setStockEditId(row.id); setStockEditRow({ ...row }); }} style={{ ...t.btnGhost, padding: "8px 14px", fontSize: t.fs.sm }}>✎</button>
                        <button onClick={() => deleteStockRow(row.id)} style={{ ...t.btnDanger, padding: "8px 14px", fontSize: t.fs.sm }}>🗑</button>
                      </div>
                    </div>
                  );
                })}
                    </div>
                  );
                })}
              </div>
            )}

            {/* ═══ DESKTOP: TABLE VIEW ═══ */}
            {!isMobile && (
              <div style={{ ...t.card, padding: 0, overflow: "hidden" }}>
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 760 }}>
                    <thead>
                      <tr style={{ background: t.cardBg2, borderBottom: "2px solid " + t.border }}>
                        {["", "Product", "Email", "Password", "Link", "📎", "Note", "Status", ""].map((h, i) => (
                          <th key={i} style={{ padding: "10px 12px", textAlign: "left", fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {stockFiltered.length === 0 && (
                        <tr><td colSpan={8} style={{ padding: 40, textAlign: "center", color: t.textMuted }}>No accounts to show.</td></tr>
                      )}
                      {stockFiltered.map(row => {
                        const isEdit = stockEditId === row.id;
                        return (
                          <tr key={row.id} style={{ borderBottom: "1px solid " + t.border, opacity: row.sold ? 0.6 : 1 }}>
                            <td style={{ padding: "10px 12px" }}>
                              <input type="checkbox" checked={row.sold} onChange={() => toggleStockSold(row.id)} style={{ width: 18, height: 18, accentColor: t.primary }} />
                            </td>
                            <td style={{ padding: "10px 12px" }}>
                              {isEdit ? (
                                <select value={stockEditRow.product} onChange={e => setStockEditRow(p => ({ ...p, product: e.target.value }))} style={t.input}>{svcNames.map(p => <option key={p}>{p}</option>)}</select>
                              ) : <span style={{ fontSize: t.fs.base, fontWeight: 700 }}>{svcIcon(row.product)} {row.product}</span>}
                            </td>
                            <td style={{ padding: "10px 12px" }}>
                              {isEdit ? (
                                <input value={stockEditRow.email} onChange={e => setStockEditRow(p => ({ ...p, email: e.target.value }))} style={t.input} />
                              ) : <div style={{ display: "flex", alignItems: "center", gap: 6 }}><span style={{ fontSize: t.fs.sm }}>{row.email}</span><CopyBtn text={row.email} label="email" theme={t} /></div>}
                            </td>
                            <td style={{ padding: "10px 12px" }}>
                              {isEdit ? (
                                <input value={stockEditRow.password || ""} onChange={e => setStockEditRow(p => ({ ...p, password: e.target.value }))} style={t.input} />
                              ) : (row.password ? <PassCell val={row.password} theme={t} /> : "—")}
                            </td>
                            <td style={{ padding: "10px 12px" }}>
                              {isEdit ? (
                                <input value={stockEditRow.link || ""} onChange={e => setStockEditRow(p => ({ ...p, link: e.target.value }))} style={t.input} />
                              ) : (row.link ? <a href={row.link} target="_blank" rel="noreferrer" style={{ fontSize: t.fs.sm, color: t.primary }}>Open</a> : "—")}
                            </td>
                            <td style={{ padding: "10px 12px", textAlign: "center" }}>
                              {row.attachment && row.attachment.data ? (
                                row.attachment.type && row.attachment.type.startsWith("image/") ? (
                                  <a href={row.attachment.data} target="_blank" rel="noreferrer" title={row.attachment.name}>
                                    <img src={row.attachment.data} alt="att" style={{ width: 32, height: 32, objectFit: "cover", borderRadius: 4, border: "1px solid " + t.border, verticalAlign: "middle" }} />
                                  </a>
                                ) : (
                                  <a href={row.attachment.data} download={row.attachment.name} title={row.attachment.name} style={{ color: t.primary, fontSize: t.fs.sm }}>📄</a>
                                )
                              ) : row.attachment && row.attachment._stripped ? (
                                <span title={row.attachment.name + " (uploaded on another device)"} style={{ color: t.textMuted, fontSize: t.fs.sm }}>📎</span>
                              ) : (
                                <span style={{ color: t.textMuted, fontSize: t.fs.sm }}>—</span>
                              )}
                            </td>
                            <td style={{ padding: "10px 12px" }}>
                              {isEdit ? (
                                <input value={stockEditRow.note || ""} onChange={e => setStockEditRow(p => ({ ...p, note: e.target.value }))} style={t.input} />
                              ) : <span style={{ fontSize: t.fs.sm, color: t.textMuted }}>{row.note || "—"}</span>}
                            </td>
                            <td style={{ padding: "10px 12px" }}>
                              <span style={{
                                padding: "2px 10px", borderRadius: 20, fontSize: t.fs.xs, fontWeight: 700,
                                background: row.sold ? "#fef2f2" : "#e8f4f2",
                                color: row.sold ? t.danger : t.primary,
                              }}>{row.sold ? "Sold" : "Available"}</span>
                            </td>
                            <td style={{ padding: "10px 12px" }}>
                              <div style={{ display: "flex", gap: 4 }}>
                                {isEdit ? (
                                  <>
                                    <button onClick={saveStockEdit} style={{ ...t.btnPrimary, padding: "4px 10px", minHeight: 28 }}>Save</button>
                                    <button onClick={() => { setStockEditId(null); setStockEditRow(null); }} style={{ ...t.btnGhost, padding: "4px 10px", minHeight: 28 }}>✕</button>
                                  </>
                                ) : (
                                  <>
                                    <button onClick={() => { setStockEditId(row.id); setStockEditRow({ ...row }); }} style={{ ...t.btnGhost, padding: "4px 10px", minHeight: 28 }}>✎</button>
                                    <button onClick={() => deleteStockRow(row.id)} style={{ ...t.btnDanger, padding: "4px 10px", minHeight: 28 }}>✕</button>
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             🎨 ADOBE MONTHLY RENEWALS
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "adobe" && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>🎨 Adobe Monthly Renewals</h2>
              <ExportMenu
                theme={t}
                onCsv={() => exportCSV(adobeSchedule.map(a => ({
                  Customer: a.customer, Phone: a.customerPhone || "",
                  Email: a.customerEmail || "",
                  Month: a.monthIndex + "/" + a.totalMonths,
                  "Renew Date": a.renewDate, Days: a.daysUntil,
                  Status: a.status, Price: a.price + " " + a.currency,
                })), "adobe_" + todayStr() + ".csv")}
                onXlsx={() => exportExcel(adobeSchedule.map(a => ({
                  Customer: a.customer, Phone: a.customerPhone || "",
                  Email: a.customerEmail || "",
                  Month: a.monthIndex + "/" + a.totalMonths,
                  RenewDate: a.renewDate, Days: a.daysUntil,
                  Status: a.status, Price: a.price, Currency: a.currency,
                })), "adobe_" + todayStr() + ".xls", "Adobe")}
                onPdf={() => exportPDF("Adobe Renewal Schedule", adobeSchedule.map(a => ({
                  Customer: a.customer, Phone: a.customerPhone || "—",
                  Email: a.customerEmail || "—",
                  Month: a.monthIndex + "/" + a.totalMonths,
                  "Renew Date": a.renewDate, Days: a.daysUntil,
                  Status: a.status, Price: a.price + " " + a.currency,
                })), "adobe_" + todayStr() + ".pdf")}
              />
            </div>

            {/* Summary cards */}
            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, 1fr)",
              gap: t.sp.sm,
              marginBottom: 14,
            }}>
              {[
                { l: "Overdue", v: adobeOverdue.length, c: t.danger },
                { l: "Due ≤2 days", v: adobePendingReminders.length, c: t.warning },
                { l: "Upcoming", v: adobeUpcoming.length, c: t.primary },
                { l: "Total", v: adobeSchedule.length, c: t.primaryDark },
              ].map((c, i) => (
                <div key={i} style={{ ...t.cardCompact, borderTop: "3px solid " + c.c }}>
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>{c.l}</div>
                  <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: c.c, lineHeight: 1.1 }}>{c.v}</div>
                </div>
              ))}
            </div>

            {adobeSchedule.length === 0 ? (
              <div style={{ ...t.card, padding: 40, textAlign: "center", color: t.textMuted }}>
                <div style={{ fontSize: 40, marginBottom: 10 }}>🎨</div>
                <p style={{ margin: "0 0 6px", fontSize: t.fs.base }}>No Adobe subscriptions yet.</p>
                <p style={{ margin: 0, fontSize: t.fs.sm }}>Sell an "Adobe" service with a period &gt; 0 to see monthly renewals here.</p>
              </div>
            ) : (
              <>
                {/* Adobe search + filter + sort bar */}
                <div style={{ ...t.card, marginBottom: 12, padding: isMobile ? 12 : 14 }}>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "2fr 1fr 1fr", gap: 8, marginBottom: 8 }}>
                    <input
                      placeholder="🔍 Search by customer name, phone, email..."
                      value={adobeSearch}
                      onChange={e => setAdobeSearch(e.target.value)}
                      style={t.input}
                    />
                    <select value={adobeFilter} onChange={e => setAdobeFilter(e.target.value)} style={t.input}>
                      <option value="all">All renewals</option>
                      <option value="overdue">🚨 Overdue only</option>
                      <option value="expired">⛔ Expired</option>
                      <option value="due">⚠️ Due soon (≤2d)</option>
                      <option value="upcoming">⏰ Upcoming</option>
                      <option value="renewed">✓ Already renewed</option>
                      <option value="dismissed">🚫 Dismissed (won't renew)</option>
                    </select>
                    <select value={adobeSort} onChange={e => setAdobeSort(e.target.value)} style={t.input}>
                      <option value="days">Sort: Days left</option>
                      <option value="name">Sort: Customer name</option>
                      <option value="renewDate">Sort: Renew date</option>
                    </select>
                  </div>
                  {/* Date range + clear */}
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "1fr 1fr auto", gap: 8, alignItems: "end" }}>
                    <div>
                      <label style={t.label}>Renew Date From</label>
                      <input type="date" value={adobeDateFrom} onChange={e => setAdobeDateFrom(e.target.value)} style={t.input} />
                    </div>
                    <div>
                      <label style={t.label}>Renew Date To</label>
                      <input type="date" value={adobeDateTo} onChange={e => setAdobeDateTo(e.target.value)} style={t.input} />
                    </div>
                    {(adobeSearch || adobeFilter !== "all" || adobeDateFrom || adobeDateTo) && (
                      <button
                        onClick={() => { setAdobeSearch(""); setAdobeFilter("all"); setAdobeDateFrom(""); setAdobeDateTo(""); }}
                        style={{ ...t.btnGhost, padding: "8px 14px" }}
                      >✕ Clear</button>
                    )}
                  </div>
                  <div style={{ fontSize: t.fs.sm, color: t.textMuted, marginTop: 8 }}>
                    Showing <strong style={{ color: t.primary }}>{adobeFilteredList.length}</strong> of {adobeSchedule.length} renewals
                  </div>
                </div>

                {adobeFilteredList.length === 0 ? (
                  <div style={{ ...t.card, padding: 30, textAlign: "center", color: t.textMuted }}>
                    <div style={{ fontSize: 40, marginBottom: 10 }}>🔍</div>
                    <p style={{ margin: 0 }}>No renewals match your filters.</p>
                  </div>
                ) : isMobile ? (
              /* ═══ MOBILE: CARD VIEW ═══ */
              <div>
                {adobeFilteredList.map(a => {
                  const rowBg = a.status === "Renewed" ? (t.dark ? "#052e16" : "#f0fdf4")
                    : a.isOverdue ? (t.dark ? "#450a0a" : "#fef2f2")
                    : a.needsReminder ? (t.dark ? "#422006" : "#fffbeb")
                    : t.cardBg;
                  const statusColor = a.status === "Renewed" ? t.success
                    : a.isOverdue ? t.danger
                    : a.needsReminder ? t.warning
                    : t.primary;
                  return (
                    <div
                      key={a.alertId}
                      style={{
                        ...t.card,
                        marginBottom: 10,
                        background: rowBg,
                        borderLeft: "4px solid " + statusColor,
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, marginBottom: 8 }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: t.fs.md, fontWeight: 700 }}>{a.customer}</div>
                          {a.customerPhone && <div style={{ fontSize: t.fs.sm, color: t.primary }}>📞 {a.customerPhone}</div>}
                          {a.customerEmail && <div style={{ fontSize: t.fs.sm, color: t.textMuted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>✉️ {a.customerEmail}</div>}
                        </div>
                        <span style={{
                          padding: "4px 10px", borderRadius: 20, fontSize: t.fs.sm, fontWeight: 700,
                          background: statusColor + "22", color: statusColor,
                        }}>{a.status}</span>
                      </div>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8, flexWrap: "wrap", gap: 8 }}>
                        <div style={{ fontSize: t.fs.base, fontWeight: 700 }}>
                          Month <span style={{ color: t.primary }}>{a.monthIndex}</span>/{a.totalMonths}
                        </div>
                        <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>
                          📅 {a.renewDate}
                        </div>
                        <div style={{ fontSize: t.fs.md, fontWeight: 800, color: a.daysUntil <= 0 ? t.danger : a.daysUntil <= 7 ? t.warning : t.success }}>
                          {a.daysUntil}d
                        </div>
                      </div>
                      <div style={{ fontSize: t.fs.base, fontWeight: 700, color: t.success, marginBottom: 8 }}>
                        💰 {a.price} {a.currency}
                      </div>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {a.dismissed ? (
                          <button
                            onClick={() => undismissAdobeMonth(a.saleId, a.monthIndex)}
                            style={{ ...t.btnGhost, color: t.success, borderColor: t.success, flex: 1, fontSize: t.fs.sm }}
                          >↺ Restore</button>
                        ) : a.status !== "Renewed" ? (
                          <button
                            onClick={() => markAdobeMonthRenewed(a.saleId, a.monthIndex)}
                            style={{ ...t.btnPrimary, background: t.success, flex: 1, fontSize: t.fs.sm }}
                          >✓ Mark Renewed</button>
                        ) : (
                          <button
                            onClick={() => unmarkAdobeMonthRenewed(a.saleId, a.monthIndex)}
                            style={{ ...t.btnGhost, flex: 1, fontSize: t.fs.sm }}
                          >↩ Undo</button>
                        )}
                        {!a.dismissed && a.status !== "Renewed" && (
                          <button
                            onClick={() => dismissAdobeMonth(a.saleId, a.monthIndex)}
                            style={{ ...t.btnGhost, color: t.danger, borderColor: t.danger, flex: 1, fontSize: t.fs.sm }}
                            title="Customer doesn't want to renew this month"
                          >🚫 Dismiss</button>
                        )}
                        {a.customerPhone && (
                          <a
                            href={waLink(a.customerPhone, "Hi " + a.customer + ",\n\nYour *Adobe* subscription month " + a.monthIndex + "/" + a.totalMonths + " renews on " + a.renewDate + " (in " + a.daysUntil + " days).\n\n💰 " + a.price + " " + a.currency + "\n\n_ProSkill Team_")}
                            target="_blank"
                            rel="noreferrer"
                            style={{ ...t.btnWA, flex: 1, fontSize: t.fs.sm, justifyContent: "center" }}
                          >📱 WA</a>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              /* ═══ DESKTOP: TABLE VIEW ═══ */
              <div style={{ ...t.card, padding: 0, overflow: "hidden" }}>
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 720, fontSize: t.fs.sm }}>
                    <thead>
                      <tr style={{ background: t.cardBg2, borderBottom: "2px solid " + t.border }}>
                        {["Customer", "Phone", "Email", "Month", "Renew Date", "Days", "Price", "Status", "Actions"].map(h => (
                          <th key={h} style={{ padding: "10px 12px", textAlign: "left", fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {adobeFilteredList.map(a => {
                        const rowBg = a.status === "Renewed" ? (t.dark ? "#052e16" : "#f0fdf4")
                          : a.isOverdue ? (t.dark ? "#450a0a" : "#fef2f2")
                          : a.needsReminder ? (t.dark ? "#422006" : "#fffbeb")
                          : "transparent";
                        const statusColor = a.status === "Renewed" ? t.success
                          : a.isOverdue ? t.danger
                          : a.needsReminder ? t.warning
                          : t.primary;
                        return (
                          <tr key={a.alertId} style={{ borderBottom: "1px solid " + t.border, background: rowBg }}>
                            <td style={{ padding: "10px 12px", fontWeight: 600 }}>{a.customer}</td>
                            <td style={{ padding: "10px 12px", color: t.primary }}>{a.customerPhone || "—"}</td>
                            <td style={{ padding: "10px 12px", color: t.textMuted, fontSize: t.fs.xs }}>{a.customerEmail || "—"}</td>
                            <td style={{ padding: "10px 12px" }}><strong>{a.monthIndex}</strong>/{a.totalMonths}</td>
                            <td style={{ padding: "10px 12px" }}>{a.renewDate}</td>
                            <td style={{ padding: "10px 12px", fontWeight: 700, color: a.daysUntil <= 0 ? t.danger : a.daysUntil <= 7 ? t.warning : t.success }}>{a.daysUntil}d</td>
                            <td style={{ padding: "10px 12px", fontWeight: 700, color: t.success }}>{a.price} {a.currency}</td>
                            <td style={{ padding: "10px 12px" }}>
                              <span style={{
                                padding: "2px 10px", borderRadius: 20, fontSize: t.fs.xs, fontWeight: 700,
                                background: statusColor + "22", color: statusColor,
                              }}>{a.status}</span>
                            </td>
                            <td style={{ padding: "10px 12px" }}>
                              <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                                {a.dismissed ? (
                                  <button onClick={() => undismissAdobeMonth(a.saleId, a.monthIndex)} style={{ ...t.btnGhost, color: t.success, borderColor: t.success, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }} title="Restore (un-dismiss)">↺</button>
                                ) : a.status !== "Renewed" ? (
                                  <button onClick={() => markAdobeMonthRenewed(a.saleId, a.monthIndex)} style={{ ...t.btnPrimary, background: t.success, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }} title="Mark as renewed">✓</button>
                                ) : (
                                  <button onClick={() => unmarkAdobeMonthRenewed(a.saleId, a.monthIndex)} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }} title="Undo renewal">↩</button>
                                )}
                                {!a.dismissed && a.status !== "Renewed" && (
                                  <button onClick={() => dismissAdobeMonth(a.saleId, a.monthIndex)} style={{ ...t.btnGhost, color: t.danger, borderColor: t.danger, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }} title="Customer doesn't want to renew this month">🚫</button>
                                )}
                                {a.customerPhone && (
                                  <a
                                    href={waLink(a.customerPhone, "Hi " + a.customer + ", your Adobe month " + a.monthIndex + "/" + a.totalMonths + " renews on " + a.renewDate)}
                                    target="_blank"
                                    rel="noreferrer"
                                    style={{ ...t.btnWA, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}
                                  >📱</a>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
              </>
            )}
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             🧾 SALE INTAKE TAB — AI extraction from WhatsApp screenshots
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "saleIntake" && (() => {
          const canEdit = isAdmin || can("saleIntake");
          const pending = saleIntakes.filter(i => i.status === "pending");
          const history = saleIntakes.filter(i => i.status !== "pending");
          return (
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
                <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>🧾 Sale Intake (AI)</h2>
                <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Powered by Gemini</div>
              </div>

              {/* Orders paid on the website, waiting to be brought in. Importing
                  turns one into a normal pending intake below — same review,
                  same checks, same approve button as everything else here. */}
              {/* Always rendered. Hidden when empty, the first thing you see
                  after installing this is no change at all — and there is no way
                  to tell "no orders waiting" from "it didn't install". */}
              {(
                <div style={{ marginBottom: 18, padding: 14, borderRadius: 10,
                              background: t.card, border: "1px solid " + t.border }}>
                  <div style={{ display: "flex", justifyContent: "space-between",
                                alignItems: "center", marginBottom: 10, gap: 10, flexWrap: "wrap" }}>
                    <b style={{ fontSize: t.fs.md }}>🛒 Store sales waiting ({storeInbox.length})</b>
                    <button onClick={loadStoreInbox}
                            style={{ padding: "5px 10px", borderRadius: 6, cursor: "pointer",
                                     border: "1px solid " + t.border, background: "transparent",
                                     color: t.text, fontSize: t.fs.xs }}>↻ Refresh</button>
                  </div>

                  {storeInboxErr && (
                    <div style={{ fontSize: t.fs.xs, color: "#f59e0b" }}>{storeInboxErr}</div>
                  )}
                  {!storeInboxErr && storeInbox.length === 0 && (
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                      No store sales waiting. Paid website orders appear here automatically.
                    </div>
                  )}

                  {lostImports.length > 0 && (
                    <div style={{ marginBottom: 10, padding: 10, borderRadius: 8,
                                  border: "1px solid #f59e0b" }}>
                      <b style={{ fontSize: t.fs.sm, color: "#f59e0b" }}>
                        ⚠️ Imported but not saved ({lostImports.length})
                      </b>
                      {lostImports.map(row => (
                        <div key={row.order_number}
                             style={{ display: "flex", justifyContent: "space-between", gap: 10,
                                      alignItems: "center", flexWrap: "wrap", paddingTop: 8 }}>
                          <div style={{ fontSize: t.fs.xs }}>
                            <b>{row.product_name || "—"}</b> · <bdi>{row.customer_name || row.customer_email || "—"}</bdi> · {row.order_number}
                          </div>
                          <button onClick={() => importStoreOrder(row, true)}
                                  disabled={storeBusy === row.order_number || !canEdit}
                                  style={{ padding: "6px 12px", borderRadius: 6, border: "none",
                                           background: "#b45309", color: "#fff", fontWeight: 700,
                                           fontSize: t.fs.xs, cursor: "pointer" }}>
                            {storeBusy === row.order_number ? "…" : "Import again"}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {storeInbox.map(row => (
                    <div key={row.order_number}
                         style={{ display: "flex", justifyContent: "space-between", gap: 10,
                                  alignItems: "center", flexWrap: "wrap",
                                  padding: "9px 0", borderTop: "1px solid " + t.border }}>
                      <div style={{ minWidth: 200 }}>
                        <div style={{ fontWeight: 700, fontSize: t.fs.sm }}>
                          {inboxMoney(row).wa ? "💬 " : ""}{row.product_name || "—"}
                          <span style={{ color: t.textMuted, fontWeight: 400 }}>
                            {" "}× {row.quantity || 1}
                          </span>
                        </div>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                          <bdi>{row.customer_name || row.customer_email || "—"}</bdi> · {inboxMoney(row).currency === "EGP"
                            ? inboxMoney(row).total.toLocaleString() + " EGP"
                            : "$" + inboxMoney(row).total.toFixed(2)}
                          {inboxMoney(row).cost > 0 && " · cost " + inboxMoney(row).cost.toLocaleString()}
                          {inboxSoldDate(row) && " · sold " + inboxSoldDate(row)} · {row.order_number}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button onClick={() => importStoreOrder(row)}
                                disabled={storeBusy === row.order_number || !canEdit}
                                style={{ padding: "6px 12px", borderRadius: 6, border: "none",
                                         background: t.primary, color: "#fff", fontWeight: 700,
                                         fontSize: t.fs.xs, cursor: "pointer" }}>
                          {storeBusy === row.order_number ? "…" : "Import"}
                        </button>
                        <button onClick={() => ignoreStoreOrder(row)} disabled={!canEdit}
                                style={{ padding: "6px 10px", borderRadius: 6, cursor: "pointer",
                                         border: "1px solid " + t.border, background: "transparent",
                                         color: t.textMuted, fontSize: t.fs.xs }}>Ignore</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}


              {/* Sub-tabs */}
              <div style={{ display: "flex", gap: 4, marginBottom: 14, borderBottom: "1px solid " + t.border, overflowX: "auto" }}>
                {[
                  { id: "new",     l: "➕ New Intake" },
                  { id: "pending", l: "⏳ Pending Review (" + pending.length + ")" },
                  { id: "history", l: "📜 History (" + history.length + ")" },
                ].map(s => (
                  <button
                    key={s.id}
                    onClick={() => setIntakeSubTab(s.id)}
                    style={{
                      padding: "10px 16px",
                      background: intakeSubTab === s.id ? t.primary : "transparent",
                      color: intakeSubTab === s.id ? "#fff" : t.text,
                      border: "none", borderRadius: "8px 8px 0 0",
                      fontWeight: 700, fontSize: t.fs.sm, cursor: "pointer",
                      whiteSpace: "nowrap", flexShrink: 0,
                    }}
                  >{s.l}</button>
                ))}
              </div>

              {/* SUB-TAB: NEW INTAKE */}
              {intakeSubTab === "new" && (
                <div>
                  {/* Mode selector */}
                  <div style={{ ...t.card, marginBottom: 14 }}>
                    <label style={t.label}>Mode</label>
                    <div style={{ display: "flex", gap: 8, flexDirection: isMobile ? "column" : "row" }}>
                      <label style={{ flex: 1, display: "flex", gap: 8, alignItems: "center", padding: 12, background: intakeMode === "new_sale" ? (t.dark ? "#0c2620" : "#e8f4f2") : t.cardBg2, borderRadius: 8, cursor: "pointer", border: "1px solid " + (intakeMode === "new_sale" ? t.primary : t.border) }}>
                        <input type="radio" checked={intakeMode === "new_sale"} onChange={() => setIntakeMode("new_sale")} />
                        <div>
                          <strong>🆕 New Sale</strong>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Extract full sale (customer + items + payment)</div>
                        </div>
                      </label>
                      <label style={{ flex: 1, display: "flex", gap: 8, alignItems: "center", padding: 12, background: intakeMode === "payment_on_existing" ? (t.dark ? "#3f2510" : "#fff7ed") : t.cardBg2, borderRadius: 8, cursor: "pointer", border: "1px solid " + (intakeMode === "payment_on_existing" ? "#f97316" : t.border) }}>
                        <input type="radio" checked={intakeMode === "payment_on_existing"} onChange={() => setIntakeMode("payment_on_existing")} />
                        <div>
                          <strong>💰 Payment on Existing</strong>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Add payment to an existing open sale</div>
                        </div>
                      </label>
                    </div>
                  </div>

                  {/* Image upload */}
                  <div style={{ ...t.card, marginBottom: 14 }}>
                    <label style={t.label}>📷 Images ({intakeImages.length}/8)</label>
                    <input
                      type="file"
                      accept="image/*"
                      multiple
                      onChange={async (e) => {
                        const files = Array.from(e.target.files || []);
                        for (const f of files) await addIntakeImage(f);
                        e.target.value = ""; // reset
                      }}
                      style={{ ...t.input, padding: 10 }}
                      disabled={!canEdit || intakeImages.length >= 8}
                    />
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 4 }}>
                      ℹ️ WhatsApp screenshots + receipt image. Max 4 MB each, 8 images total.
                    </div>
                    {intakeImages.length > 0 && (
                      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, 1fr)", gap: 8, marginTop: 12 }}>
                        {intakeImages.map((img, idx) => (
                          <div key={idx} style={{ position: "relative", background: t.cardBg2, borderRadius: 6, padding: 6 }}>
                            <img
                              src={"data:" + img.mimeType + ";base64," + img.base64}
                              alt={img.name}
                              style={{ width: "100%", height: 100, objectFit: "cover", borderRadius: 4 }}
                            />
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {img.name} ({Math.round(img.size / 1024)}KB)
                            </div>
                            <button
                              onClick={() => removeIntakeImage(idx)}
                              style={{
                                position: "absolute", top: 4, right: 4,
                                background: t.danger, color: "#fff",
                                border: "none", borderRadius: "50%",
                                width: 24, height: 24, cursor: "pointer",
                                fontWeight: 700,
                              }}
                            >×</button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Chat notes */}
                  <div style={{ ...t.card, marginBottom: 14 }}>
                    <label style={t.label}>💬 Notes (optional)</label>
                    <textarea
                      value={intakeChat}
                      onChange={e => setIntakeChat(e.target.value)}
                      placeholder="Any context you want to add: 'This is payment on Ahmed's Adobe sale', 'Customer paid in USD', etc."
                      rows={4}
                      style={{ ...t.input, fontFamily: "inherit", resize: "vertical" }}
                    />
                  </div>

                  {/* Error */}
                  {intakeError && (
                    <div style={{ ...t.card, marginBottom: 14, background: t.dark ? "#450a0a" : "#fef2f2", borderLeft: "3px solid " + t.danger }}>
                      <strong style={{ color: t.danger }}>⚠️ Error:</strong>
                      <div style={{ fontSize: t.fs.sm, marginTop: 6, color: t.textMuted, wordBreak: "break-word" }}>
                        {intakeError}
                      </div>
                    </div>
                  )}

                  {/* Analyze button */}
                  <button
                    onClick={analyzeIntake}
                    disabled={intakeAnalyzing || intakeImages.length === 0 || !canEdit}
                    style={{
                      ...t.btnPrimary, width: "100%",
                      opacity: (intakeAnalyzing || intakeImages.length === 0 || !canEdit) ? 0.5 : 1,
                      fontSize: t.fs.base, padding: 14,
                    }}
                  >
                    {intakeAnalyzing ? "⏳ Analyzing (may take 5-15s)..." : "🤖 Analyze with Gemini"}
                  </button>
                  {!canEdit && (
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted, textAlign: "center", marginTop: 8 }}>
                      🔒 You need "Sale Intake" permission to use this.
                    </div>
                  )}
                </div>
              )}

              {/* SUB-TAB: PENDING */}
              {intakeSubTab === "pending" && (
                <div>
                  {pending.length === 0 ? (
                    <div style={{ ...t.card, textAlign: "center", padding: 40, color: t.textMuted }}>
                      <div style={{ fontSize: 40, marginBottom: 10 }}>📭</div>
                      <p>No pending intakes.</p>
                    </div>
                  ) : pending.map(intake => (
                    <div key={intake.id} onClick={() => setReviewIntake(intake)} style={{
                      ...t.card, marginBottom: 10, padding: 14, cursor: "pointer",
                      borderLeft: "3px solid " + t.warning,
                    }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <strong>#{intake.id}</strong>{" · "}
                          <span style={{ fontSize: t.fs.sm }}>{intake.mode === "new_sale" ? "🆕 New Sale" : "💰 Payment"}</span>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 4 }}>
                            {intake.fields?.customer?.name || "?"} · {(intake.fields?.items || []).length} item(s)
                            {intake.fields?.totals?.total ? " · " + intake.fields.totals.total + " " + (intake.fields.totals.currency || "EGP") : ""}
                          </div>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                            {new Date(intake.createdAt).toLocaleString()} · {intake.createdBy}
                          </div>
                        </div>
                        <button style={{ ...t.btnPrimary, padding: "6px 14px", fontSize: t.fs.xs }}>Review →</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* SUB-TAB: HISTORY */}
              {intakeSubTab === "history" && (
                <div>
                  {history.length === 0 ? (
                    <div style={{ ...t.card, textAlign: "center", padding: 40, color: t.textMuted }}>
                      <p>No historical intakes.</p>
                    </div>
                  ) : history.map(intake => (
                    <div key={intake.id} style={{
                      ...t.card, marginBottom: 8, padding: 10,
                      borderLeft: "3px solid " + (intake.status === "approved" ? t.success : t.danger),
                    }}>
                      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <strong>#{intake.id}</strong> · <span style={{ color: intake.status === "approved" ? t.success : t.danger, fontWeight: 700 }}>{intake.status === "approved" ? "✅ Approved" : "❌ Rejected"}</span>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                            {intake.fields?.customer?.name || "?"} · {new Date(intake.createdAt).toLocaleDateString()}
                          </div>
                        </div>
                        {intake.status === "approved" && intake.createdSaleIds && (
                          <span style={{ fontSize: t.fs.xs, color: t.primary }}>
                            → {intake.createdSaleIds.length} sale(s)
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })()}


        {/* ═══════════════════════════════════════════════════════════════
             🎯 ADOBE TRACKER TAB — accounts, rentals, history
             ═══════════════════════════════════════════════════════════════ */}
        {/* ═══════════════════════════════════════════════════════════════
             💼 LINKEDIN TRACKER — subscription dates, filters, renewal nudges
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "liTracker" && (() => {
          const rows = liList.filter(a => {
            if (liSearch) {
              const q = liSearch.toLowerCase();
              if (!(a.customer || "").toLowerCase().includes(q)
                && !(a.customerPhone || "").includes(q)
                && !(a.customerEmail || "").toLowerCase().includes(q)
                && !(a.service || "").toLowerCase().includes(q)) return false;
            }
            if (liFilter === "expiring") { if (!(a.recurring && a.daysUntil >= 0 && a.daysUntil <= 7)) return false; }
            else if (liFilter === "expired") { if (!(a.recurring && a.daysUntil < 0)) return false; }
            else if (liFilter === "active") { if (!(a.recurring && a.daysUntil > 7)) return false; }
            else if (liFilter === "onetime") { if (a.recurring || a.renewed || a.dismissed) return false; }
            else if (liFilter === "renewed") { if (!a.renewed) return false; }
            if (liFrom && (a.renewDate || "") < liFrom) return false;
            if (liTo && (a.renewDate || "") > liTo) return false;
            return true;
          });

          const nExpired = liList.filter(a => a.recurring && a.daysUntil < 0).length;
          const nDueNow = liList.filter(a => a.recurring && (a.daysUntil === 0 || a.daysUntil === 1)).length;
          const nSoon = liList.filter(a => a.recurring && a.daysUntil > 1 && a.daysUntil <= 7).length;
          const nActive = liList.filter(a => a.recurring && a.daysUntil > 7).length;
          const revenue = liList.reduce((s, a) => s + (a.priceEGP || a.price || 0), 0);

          // The nudge Mohamed sends a day before expiry.
          const renewMsg = (a) => "Hi " + (a.customer || "") + ","
            + "\n\nYour *" + (a.service || "LinkedIn") + "* subscription "
            + (a.daysUntil === 0 ? "expires *today* (" + a.renewDate + ")."
               : a.daysUntil < 0 ? "expired on *" + a.renewDate + "*."
               : "expires on *" + a.renewDate + "* (in " + a.daysUntil + " days).")
            + "\n\nWant me to renew it for you so it keeps running without interruption?"
            + "\n\n💰 " + (a.price || 0) + " " + (a.currency || "EGP") + " for " + (a.period || 1) + " month(s)"
            + "\n\n_ProSkill Digital Agency_";

          const card = (label, value, color, id) => (
            <div
              onClick={() => setLiFilter(liFilter === id ? "all" : id)}
              style={{
                ...t.card, textAlign: "center", padding: 14, cursor: id ? "pointer" : "default",
                borderTop: "3px solid " + color,
                background: liFilter === id ? (t.dark ? "rgba(10,102,194,0.15)" : "#eff6ff") : t.cardBg,
              }}
            >
              <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>{label}</div>
              <div style={{ fontSize: t.fs.xl, fontWeight: 900, color }}>{value}</div>
            </div>
          );

          return (
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
                <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>💼 LinkedIn Tracker</h2>
                <ExportMenu
                  theme={t}
                  onCsv={() => exportCSV(rows.map(a => ({
                    Customer: a.customer, Phone: a.customerPhone || "", Service: a.service,
                    Start: a.soldDate, Period: a.period, Renew: a.renewDate || "",
                    DaysLeft: a.recurring ? a.daysUntil : "", Price: a.price,
                    Currency: a.currency || "EGP", Vendor: a.vendor || "",
                  })), "linkedin_" + todayStr() + ".csv")}
                  onXlsx={() => exportExcel(rows.map(a => ({
                    Customer: a.customer, Phone: a.customerPhone || "", Service: a.service,
                    Start: a.soldDate, Period: a.period, Renew: a.renewDate || "",
                    DaysLeft: a.recurring ? a.daysUntil : "", Price: a.price,
                  })), "linkedin_" + todayStr() + ".xls", "LinkedIn")}
                  onPdf={() => exportPDF("LinkedIn Subscriptions", rows.map(a => ({
                    Customer: a.customer, Service: a.service,
                    Start: a.soldDate, Renew: a.renewDate || "—",
                    "Days Left": a.recurring ? String(a.daysUntil) : "—",
                  })), "linkedin_" + todayStr() + ".pdf")}
                />
              </div>

              {/* ── In-tab alerts: expiring tomorrow / today / already expired ── */}
              {(nDueNow > 0 || nExpired > 0) && (
                <div style={{
                  ...t.card, marginBottom: 14, padding: 14,
                  background: t.dark ? "#0c2a45" : "#eff6ff",
                  borderLeft: "3px solid " + LI_BLUE,
                }}>
                  <div style={{ fontSize: t.fs.md, fontWeight: 800, color: LI_BLUE, marginBottom: 10 }}>
                    🔔 Needs a renewal nudge
                  </div>
                  {liList.filter(a => a.recurring && a.daysUntil <= 1).map(a => {
                    const urgent = a.daysUntil < 0;
                    return (
                      <div key={a.id} style={{
                        display: "flex", justifyContent: "space-between", alignItems: "center",
                        gap: 8, flexWrap: "wrap", padding: "8px 0",
                        borderBottom: "1px solid " + t.border,
                      }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <strong style={{ fontSize: t.fs.sm }}>{a.customer}</strong>
                          <div style={{ fontSize: t.fs.xs, color: urgent ? t.danger : t.textMuted }}>
                            {a.service} · {urgent
                              ? "expired " + Math.abs(a.daysUntil) + "d ago (" + a.renewDate + ")"
                              : a.daysUntil === 0 ? "expires TODAY" : "expires TOMORROW"}
                          </div>
                        </div>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button onClick={() => setSelSale(a)} style={{ ...t.btnGhost, padding: "5px 12px", fontSize: t.fs.xs, minHeight: 30 }}>Open</button>
                          {a.customerPhone && (
                            <a
                              href={waLink(a.customerPhone, renewMsg(a))}
                              target="_blank" rel="noreferrer"
                              style={{ ...t.btnWA, padding: "5px 12px", fontSize: t.fs.xs, minHeight: 30 }}
                            >📱 Remind</a>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* KPIs — each one doubles as a filter */}
              <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(5, 1fr)", gap: t.sp.md, marginBottom: 14 }}>
                {card("TOTAL", liList.length, LI_BLUE, "all")}
                {card("🔴 EXPIRED", nExpired, t.danger, "expired")}
                {card("🟠 ≤7 DAYS", nDueNow + nSoon, "#f97316", "expiring")}
                {card("🟢 ACTIVE", nActive, t.success, "active")}
                {card("💰 REVENUE", revenue.toLocaleString(), t.primary, null)}
              </div>

              {/* Filters */}
              <div style={{ ...t.card, marginBottom: 12, padding: 12 }}>
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "2fr 1fr auto", gap: 8, marginBottom: 8 }}>
                  <input placeholder="🔍 Search customer / phone / service..." value={liSearch} onChange={e => setLiSearch(e.target.value)} style={t.input} />
                  <select value={liFilter} onChange={e => setLiFilter(e.target.value)} style={t.input}>
                    <option value="all">All</option>
                    <option value="expiring">🟠 Expiring ≤7 days</option>
                    <option value="expired">🔴 Expired</option>
                    <option value="active">🟢 Active</option>
                    <option value="onetime">⚪ One-time / lifetime</option>
                    <option value="renewed">🔄 Renewed</option>
                  </select>
                  {(liSearch || liFilter !== "all" || liFrom || liTo) && (
                    <button onClick={() => { setLiSearch(""); setLiFilter("all"); setLiFrom(""); setLiTo(""); }} style={t.btnGhost}>✕ Clear</button>
                  )}
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  <div>
                    <label style={t.label}>Renews from</label>
                    <input type="date" value={liFrom} onChange={e => setLiFrom(e.target.value)} style={t.input} />
                  </div>
                  <div>
                    <label style={t.label}>Renews to</label>
                    <input type="date" value={liTo} onChange={e => setLiTo(e.target.value)} style={t.input} />
                  </div>
                </div>
                <div style={{ fontSize: t.fs.sm, color: t.textMuted, marginTop: 8 }}>
                  Showing <strong style={{ color: LI_BLUE }}>{rows.length}</strong> of {liList.length}
                </div>
              </div>

              {/* List */}
              {rows.length === 0 ? (
                <div style={{ ...t.card, padding: 40, textAlign: "center", color: t.textMuted }}>
                  <div style={{ fontSize: 40, marginBottom: 10 }}>💼</div>
                  <p>{liList.length === 0 ? "No LinkedIn sales recorded yet." : "Nothing matches these filters."}</p>
                </div>
              ) : isMobile ? (
                rows.map(a => {
                  const c = !a.recurring ? t.textMuted
                    : a.daysUntil < 0 ? t.danger
                    : a.daysUntil <= 7 ? "#f97316" : t.success;
                  return (
                    <div key={a.id} style={{ ...t.card, marginBottom: 10, padding: 14, borderLeft: "3px solid " + c }}>
                      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <strong onClick={() => setSelSale(a)} style={{ cursor: "pointer" }}>{a.customer}</strong>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{a.service}</div>
                        </div>
                        <div style={{ textAlign: "right", flexShrink: 0 }}>
                          <div style={{ fontSize: t.fs.sm, fontWeight: 700, color: c }}>
                            {a.renewed ? "🔄 Renewed"
                              : a.dismissed ? "🚫 Won't renew"
                              : !a.recurring ? (a.period === -1 ? "♾️ Lifetime" : "⚪ One-time")
                              : a.daysUntil < 0 ? Math.abs(a.daysUntil) + "d ago"
                              : a.daysUntil + "d left"}
                          </div>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{a.renewDate || "—"}</div>
                        </div>
                      </div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                        📅 {a.soldDate} → {a.renewDate || "—"} · {a.period}mo · {a.price} {a.currency || "EGP"}
                      </div>
                      {a.customerPhone && a.recurring && a.daysUntil <= 7 && (
                        <a
                          href={waLink(a.customerPhone, renewMsg(a))}
                          target="_blank" rel="noreferrer"
                          style={{ ...t.btnWA, width: "100%", justifyContent: "center", marginTop: 8, fontSize: t.fs.sm }}
                        >📱 Send renewal reminder</a>
                      )}
                    </div>
                  );
                })
              ) : (
                <div style={{ ...t.card, padding: 0, overflow: "hidden" }}>
                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 900, fontSize: t.fs.sm }}>
                      <thead>
                        <tr style={{ background: t.cardBg2 }}>
                          {["Customer", "Service", "Start", "Period", "Renews", "Days Left", "Price", ""].map(h => (
                            <th key={h} style={{ padding: "10px 12px", textAlign: "left", fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map(a => {
                          const c = !a.recurring ? t.textMuted
                            : a.daysUntil < 0 ? t.danger
                            : a.daysUntil <= 7 ? "#f97316" : t.success;
                          const rowBg = a.recurring && a.daysUntil < 0 ? (t.dark ? "#1c0e0e" : "#fef2f2")
                            : a.recurring && a.daysUntil <= 1 ? (t.dark ? "#0c2a45" : "#eff6ff")
                            : "transparent";
                          return (
                            <tr key={a.id} style={{ borderBottom: "1px solid " + t.border, background: rowBg }}>
                              <td style={{ padding: "10px 12px", fontWeight: 700, cursor: "pointer" }} onClick={() => setSelSale(a)}>
                                {a.customer}
                                {a.customerPhone && <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 400 }}>{a.customerPhone}</div>}
                              </td>
                              <td style={{ padding: "10px 12px" }}>{a.service}</td>
                              <td style={{ padding: "10px 12px", color: t.textMuted }}>{a.soldDate}</td>
                              <td style={{ padding: "10px 12px" }}>{a.period === -1 ? "♾️" : a.period + "mo"}</td>
                              <td style={{ padding: "10px 12px", fontWeight: 600 }}>{a.renewDate || "—"}</td>
                              <td style={{ padding: "10px 12px", fontWeight: 700, color: c }}>
                                {a.renewed ? "🔄 Renewed"
                                  : a.dismissed ? "🚫 Won't renew"
                                  : !a.recurring ? "—"
                                  : a.daysUntil < 0 ? Math.abs(a.daysUntil) + "d ago"
                                  : a.daysUntil + "d"}
                              </td>
                              <td style={{ padding: "10px 12px", color: t.success }}>{a.price} {a.currency || "EGP"}</td>
                              <td style={{ padding: "10px 12px" }}>
                                {a.customerPhone && a.recurring && a.daysUntil <= 7 && (
                                  <a
                                    href={waLink(a.customerPhone, renewMsg(a))}
                                    target="_blank" rel="noreferrer"
                                    style={{ ...t.btnWA, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}
                                  >📱</a>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {tab === "adobeTracker" && (() => {
          const canEdit = isAdmin || can("adobeTracker");
          // Get current rental for each account (latest active one)
          const accountRentalMap = {};
          adobeRentals.forEach(r => {
            const cur = accountRentalMap[r.accountId];
            if (!cur || (r.status === "active" && cur.status !== "active") || (r.endDate > cur.endDate)) {
              accountRentalMap[r.accountId] = r;
            }
          });
          const isAccountAvailable = (acc) => {
            if (acc.banned) return false;
            const r = accountRentalMap[acc.id];
            if (!r || r.status !== "active") return true;
            return daysLeft(r.endDate) < 0; // ended
          };
          // Filter accounts
          const filteredAccounts = adobeAccounts.filter(a => {
            if (atAccountSearch) {
              const q = atAccountSearch.toLowerCase();
              if (!a.email.toLowerCase().includes(q)
                && !(a.source || "").toLowerCase().includes(q)
                && !(a.note || "").toLowerCase().includes(q)) return false;
            }
            const r = accountRentalMap[a.id];
            const isActive = isRentalRunning(r);
            if (atAccountFilter === "available") return !a.banned && !isActive;
            if (atAccountFilter === "rented") return isActive;
            if (atAccountFilter === "banned") return a.banned;
            return true;
          });
          // Active rentals
          const activeRentalsAll = adobeRentals
            .filter(isRentalRunning)
            .map(r => ({ ...r, daysToEnd: getCustomerDaysLeft(r) || 0, acc: adobeAccounts.find(a => a.id === r.accountId) }))
            .sort((a, b) => a.daysToEnd - b.daysToEnd);
          const activeRentals = atActiveSearch
            ? activeRentalsAll.filter(r => {
                const q = atActiveSearch.toLowerCase();
                return (r.customer || "").toLowerCase().includes(q)
                  || (r.acc && r.acc.email.toLowerCase().includes(q))
                  || (r.orderNumber || "").toLowerCase().includes(q)
                  || (r.phone || "").includes(q);
              })
            : activeRentalsAll;
          // History rentals
          const historyRentalsAll = adobeRentals
            .filter(r => !isRentalRunning(r))
            .map(r => ({ ...r, acc: adobeAccounts.find(a => a.id === r.accountId) }))
            .sort((a, b) => (b.endDate || "").localeCompare(a.endDate || ""));
          const historyRentals = atHistorySearch
            ? historyRentalsAll.filter(r => {
                const q = atHistorySearch.toLowerCase();
                return (r.customer || "").toLowerCase().includes(q)
                  || (r.acc && r.acc.email.toLowerCase().includes(q))
                  || (r.orderNumber || "").toLowerCase().includes(q);
              })
            : historyRentalsAll;
          // KPIs
          const totalAcc = adobeAccounts.length;
          const rentedCount = adobeAccounts.filter(a => {
            const r = accountRentalMap[a.id];
            return isRentalRunning(r);
          }).length;
          const availCount = adobeAccounts.filter(a => !a.banned && isAccountAvailable(a)).length;
          const bannedCount = adobeAccounts.filter(a => a.banned).length;
          const expiringCount = activeRentals.filter(r => r.daysToEnd >= 0 && r.daysToEnd <= 7).length;
          // Account expiry KPIs (your supplier life)
          const accountsExpiringSoon = adobeAccounts.filter(a => !a.banned && a.accountEndDate && (() => { const d = daysLeft(a.accountEndDate); return d >= 0 && d <= 30; })()).length;
          const accountsExpired = adobeAccounts.filter(a => !a.banned && a.accountEndDate && daysLeft(a.accountEndDate) < 0).length;

          return (
            <div>
              {/* Header */}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
                <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>🎯 Adobe Tracker</h2>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {canEdit && (
                    <button onClick={() => setShowAdobeImport(true)} style={t.btnGhost}>📤 Import Excel</button>
                  )}
                  {canEdit && (
                    <button onClick={() => setNewAdobeAccount({ email: "", passEmail: "", passAdobe: "", source: "", note: "", banned: false, accountStartDate: todayStr(), accountEndDate: addMonths(todayStr(), 1) })} style={t.btnPrimary}>+ New Account</button>
                  )}
                </div>
              </div>

              {/* KPI cards */}
              <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(5, 1fr)", gap: t.sp.md, marginBottom: 14 }}>
                <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid " + t.primary }}>
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>TOTAL ACCOUNTS</div>
                  <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.primary }}>{totalAcc}</div>
                </div>
                <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid " + t.success }}>
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>📦 AVAILABLE</div>
                  <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.success }}>{availCount}</div>
                </div>
                <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid #8b5cf6" }}>
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>🟢 RENTED</div>
                  <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: "#8b5cf6" }}>{rentedCount}</div>
                </div>
                <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid #f97316" }}>
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>🟠 CUST. EXPIRING ≤7d</div>
                  <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: "#f97316" }}>{expiringCount}</div>
                </div>
                <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid " + t.danger }}>
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>🚫 BANNED</div>
                  <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.danger }}>{bannedCount}</div>
                </div>
              </div>

              {/* Account Life KPIs (supplier expiry) */}
              {(accountsExpiringSoon > 0 || accountsExpired > 0) && (
                <div style={{
                  ...t.card,
                  marginBottom: 14,
                  padding: 14,
                  background: accountsExpired > 0 ? (t.dark ? "#450a0a" : "#fef2f2") : (t.dark ? "#3f2510" : "#fff7ed"),
                  borderLeft: "3px solid " + (accountsExpired > 0 ? t.danger : "#f97316"),
                }}>
                  <strong style={{ color: accountsExpired > 0 ? t.danger : "#f97316" }}>
                    ⏳ Account Life Alert
                  </strong>
                  <div style={{ fontSize: t.fs.sm, marginTop: 6, color: t.textMuted }}>
                    {accountsExpired > 0 && <span><strong style={{ color: t.danger }}>{accountsExpired}</strong> account(s) <strong>EXPIRED</strong> — extend with supplier ASAP! </span>}
                    {accountsExpiringSoon > 0 && <span><strong style={{ color: "#f97316" }}>{accountsExpiringSoon}</strong> account(s) expire within 30 days.</span>}
                  </div>
                </div>
              )}

              {/* Sub-tabs */}
              <div style={{ display: "flex", gap: 4, marginBottom: 14, borderBottom: "1px solid " + t.border, overflowX: "auto" }}>
                {[
                  { id: "accounts", l: "📦 Accounts (" + totalAcc + ")" },
                  { id: "active",   l: "🟢 Active Rentals (" + activeRentalsAll.length + ")" },
                  { id: "history",  l: "📜 History (" + historyRentalsAll.length + ")" },
                ].map(s => (
                  <button
                    key={s.id}
                    onClick={() => setAtSubTab(s.id)}
                    style={{
                      padding: "10px 16px",
                      background: atSubTab === s.id ? t.primary : "transparent",
                      color: atSubTab === s.id ? "#fff" : t.text,
                      border: "none", borderRadius: "8px 8px 0 0",
                      fontWeight: 700, fontSize: t.fs.sm, cursor: "pointer",
                      whiteSpace: "nowrap", flexShrink: 0,
                    }}
                  >{s.l}</button>
                ))}
              </div>

              {/* SUB-TAB: ACCOUNTS */}
              {atSubTab === "accounts" && (
                <div>
                  <div style={{ ...t.card, marginBottom: 12, padding: 12 }}>
                    <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "2fr 1fr auto", gap: 8 }}>
                      <input placeholder="🔍 Search email/source/note..." value={atAccountSearch} onChange={e => setAtAccountSearch(e.target.value)} style={t.input} />
                      <select value={atAccountFilter} onChange={e => setAtAccountFilter(e.target.value)} style={t.input}>
                        <option value="all">All</option>
                        <option value="available">📦 Available</option>
                        <option value="rented">🟢 Rented</option>
                        <option value="banned">🚫 Banned</option>
                      </select>
                      {(atAccountSearch || atAccountFilter !== "all") && (
                        <button onClick={() => { setAtAccountSearch(""); setAtAccountFilter("all"); }} style={t.btnGhost}>✕</button>
                      )}
                    </div>
                    <div style={{ fontSize: t.fs.sm, color: t.textMuted, marginTop: 8 }}>
                      {filteredAccounts.length} of {totalAcc}
                    </div>
                  </div>

                  {filteredAccounts.length === 0 ? (
                    <div style={{ ...t.card, padding: 40, textAlign: "center", color: t.textMuted }}>
                      <div style={{ fontSize: 40, marginBottom: 10 }}>🎯</div>
                      <p>{totalAcc === 0 ? "No Adobe accounts yet. Click '+ New Account' or '📤 Import Excel'." : "No accounts match filters."}</p>
                    </div>
                  ) : isMobile ? (
                    filteredAccounts.map(acc => {
                      const r = accountRentalMap[acc.id];
                      const active = isRentalRunning(r);
                      const accDaysLeft = acc.accountEndDate ? daysLeft(acc.accountEndDate) : null;
                      const stColor = acc.banned ? t.danger : active ? "#8b5cf6" : t.success;
                      const accColor = accDaysLeft === null ? t.textMuted : accDaysLeft < 0 ? t.danger : accDaysLeft <= 30 ? "#f97316" : t.success;
                      return (
                        <div key={acc.id} style={{ ...t.card, marginBottom: 10, padding: 14, borderLeft: "3px solid " + stColor }}>
                          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                            <strong style={{ fontSize: t.fs.sm, wordBreak: "break-word" }}>{acc.email}</strong>
                            <span style={{ fontSize: t.fs.xs, fontWeight: 700, color: stColor, whiteSpace: "nowrap" }}>
                              {acc.banned ? "🚫 Banned" : active ? "🟢 Rented" : "📦 Free"}
                            </span>
                          </div>
                          {/* Account life */}
                          {acc.accountEndDate && (
                            <div style={{ fontSize: t.fs.xs, color: accColor, marginBottom: 4, fontWeight: 600 }}>
                              ⏳ Account: {accDaysLeft < 0 ? "EXPIRED " + Math.abs(accDaysLeft) + "d ago" : accDaysLeft + "d left"} (ends {acc.accountEndDate})
                            </div>
                          )}
                          {/* Current customer */}
                          {active && r && (
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginBottom: 4 }}>
                              👤 {r.customer} · {r.planMonths}m · {getCustomerDaysLeft(r)}d left
                            </div>
                          )}
                          {acc.source && <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>📦 {acc.source}</div>}
                          {acc.note && <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontStyle: "italic" }}>💬 {acc.note}</div>}
                          {canEdit && (
                            <div style={{ display: "flex", gap: 4, marginTop: 8, flexWrap: "wrap" }}>
                              <button onClick={() => setEditAdobeAccount({ ...acc })} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs }}>✎ Edit</button>
                              {isAdmin && (
                                <button onClick={() => deleteAdobeAccount(acc.id)} style={{ ...t.btnDanger, padding: "4px 10px", fontSize: t.fs.xs }}>🗑</button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })
                  ) : (
                    <div style={{ ...t.card, padding: 0, overflow: "hidden" }}>
                      <div style={{ overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 900, fontSize: t.fs.sm }}>
                          <thead>
                            <tr style={{ background: t.cardBg2 }}>
                              {["Email", "Status", "Account Ends", "Acc. Days", "Current Customer", "Cust. Days", "Source", "Actions"].map(h => (
                                <th key={h} style={{ padding: "10px 12px", textAlign: "left", fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>{h}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {filteredAccounts.map(acc => {
                              const r = accountRentalMap[acc.id];
                              const active = isRentalRunning(r);
                              const accDaysLeft = acc.accountEndDate ? daysLeft(acc.accountEndDate) : null;
                              const accColor = accDaysLeft === null ? t.textMuted : accDaysLeft < 0 ? t.danger : accDaysLeft <= 30 ? "#f97316" : t.success;
                              const custDaysLeft = r ? getCustomerDaysLeft(r) : null;
                              const custColor = custDaysLeft === null ? t.textMuted : custDaysLeft < 0 ? t.danger : custDaysLeft <= 7 ? "#f97316" : t.success;
                              return (
                                <tr key={acc.id} style={{ borderBottom: "1px solid " + t.border }}>
                                  <td style={{ padding: "10px 12px", wordBreak: "break-word" }}>
                                    <strong>{acc.email}</strong>
                                  </td>
                                  <td style={{ padding: "10px 12px" }}>
                                    <span style={{
                                      padding: "2px 10px", borderRadius: 20, fontSize: t.fs.xs, fontWeight: 700,
                                      background: (acc.banned ? t.danger : active ? "#8b5cf6" : t.success) + "22",
                                      color: acc.banned ? t.danger : active ? "#8b5cf6" : t.success,
                                    }}>{acc.banned ? "🚫 Banned" : active ? "🟢 Rented" : "📦 Available"}</span>
                                  </td>
                                  <td style={{ padding: "10px 12px", fontSize: t.fs.xs }}>{acc.accountEndDate || "—"}</td>
                                  <td style={{ padding: "10px 12px", fontSize: t.fs.xs, fontWeight: 700, color: accColor }}>
                                    {accDaysLeft === null ? "—" : accDaysLeft < 0 ? Math.abs(accDaysLeft) + "d ago" : accDaysLeft + "d"}
                                  </td>
                                  <td style={{ padding: "10px 12px", fontSize: t.fs.xs, color: t.textMuted }}>
                                    {active && r ? r.customer + " (" + r.planMonths + "m)" : "—"}
                                  </td>
                                  <td style={{ padding: "10px 12px", fontSize: t.fs.xs, fontWeight: 600, color: custColor }}>
                                    {custDaysLeft === null ? "—" : custDaysLeft < 0 ? Math.abs(custDaysLeft) + "d ago" : custDaysLeft + "d"}
                                  </td>
                                  <td style={{ padding: "10px 12px", fontSize: t.fs.xs, color: t.textMuted }}>{acc.source || "—"}</td>
                                  <td style={{ padding: "10px 12px" }}>
                                    {canEdit && (
                                      <div style={{ display: "flex", gap: 4 }}>
                                        <button onClick={() => setEditAdobeAccount({ ...acc })} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}>✎</button>
                                        {isAdmin && (
                                          <button onClick={() => deleteAdobeAccount(acc.id)} style={{ ...t.btnDanger, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}>🗑</button>
                                        )}
                                      </div>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* SUB-TAB: ACTIVE RENTALS */}
              {atSubTab === "active" && (
                <div>
                  <div style={{ ...t.card, marginBottom: 12, padding: 12 }}>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 8 }}>
                      <input placeholder="🔍 Search customer/email/order/phone..." value={atActiveSearch} onChange={e => setAtActiveSearch(e.target.value)} style={t.input} />
                      {atActiveSearch && (
                        <button onClick={() => setAtActiveSearch("")} style={t.btnGhost}>✕</button>
                      )}
                    </div>
                    <div style={{ fontSize: t.fs.sm, color: t.textMuted, marginTop: 8 }}>
                      {activeRentals.length} of {activeRentalsAll.length}
                    </div>
                  </div>
                  {activeRentals.length === 0 ? (
                    <div style={{ ...t.card, padding: 40, textAlign: "center", color: t.textMuted }}>
                      <div style={{ fontSize: 40, marginBottom: 10 }}>📭</div>
                      <p>No active rentals.</p>
                    </div>
                  ) : isMobile ? (
                    activeRentals.map(r => {
                      const stColor = r.daysToEnd < 0 ? t.danger : r.daysToEnd <= 7 ? "#f97316" : t.success;
                      const linkedSale = r.saleId ? sales.find(s => s.id === r.saleId) : null;
                      return (
                        <div key={r.id} style={{ ...t.card, marginBottom: 10, padding: 14, borderLeft: "3px solid " + stColor }}>
                          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <strong>{r.customer || "—"}</strong>
                              <div style={{ fontSize: t.fs.xs, color: t.textMuted, wordBreak: "break-word" }}>
                                🎯 {r.acc ? r.acc.email : "[deleted account]"}
                              </div>
                            </div>
                            <div style={{ textAlign: "right" }}>
                              <div style={{ fontSize: t.fs.sm, fontWeight: 700, color: stColor }}>
                                {r.daysToEnd < 0 ? Math.abs(r.daysToEnd) + "d ago" : r.daysToEnd + "d left"}
                              </div>
                              <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{r.endDate}</div>
                            </div>
                          </div>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                            {r.startDate} → {r.endDate} · {r.planMonths}m plan
                          </div>
                          {linkedSale && (
                            <div onClick={() => setSelSale(linkedSale)} style={{ fontSize: t.fs.xs, color: t.primary, marginTop: 4, cursor: "pointer" }}>
                              🔗 View sale →
                            </div>
                          )}
                        </div>
                      );
                    })
                  ) : (
                    <div style={{ ...t.card, padding: 0, overflow: "hidden" }}>
                      <div style={{ overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 900, fontSize: t.fs.sm }}>
                          <thead>
                            <tr style={{ background: t.cardBg2 }}>
                              {["Customer", "Account Email", "Plan", "Start", "End", "Days Left", "Sale"].map(h => (
                                <th key={h} style={{ padding: "10px 12px", textAlign: "left", fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>{h}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {activeRentals.map(r => {
                              const stColor = r.daysToEnd < 0 ? t.danger : r.daysToEnd <= 7 ? "#f97316" : t.success;
                              const linkedSale = r.saleId ? sales.find(s => s.id === r.saleId) : null;
                              return (
                                <tr key={r.id} style={{ borderBottom: "1px solid " + t.border }}>
                                  <td style={{ padding: "10px 12px", fontWeight: 700 }}>{r.customer || "—"}</td>
                                  <td style={{ padding: "10px 12px", wordBreak: "break-word" }}>{r.acc ? r.acc.email : "[deleted]"}</td>
                                  <td style={{ padding: "10px 12px" }}>{r.planMonths}m</td>
                                  <td style={{ padding: "10px 12px", color: t.textMuted }}>{r.startDate}</td>
                                  <td style={{ padding: "10px 12px", fontWeight: 600 }}>{r.endDate}</td>
                                  <td style={{ padding: "10px 12px", fontWeight: 700, color: stColor }}>
                                    {r.daysToEnd < 0 ? Math.abs(r.daysToEnd) + "d ago" : r.daysToEnd + "d"}
                                  </td>
                                  <td style={{ padding: "10px 12px" }}>
                                    {linkedSale ? (
                                      <button onClick={() => setSelSale(linkedSale)} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}>🔗 View</button>
                                    ) : <span style={{ color: t.textMuted, fontSize: t.fs.xs }}>{r.imported ? "Imported" : "—"}</span>}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* SUB-TAB: HISTORY */}
              {atSubTab === "history" && (
                <div>
                  <div style={{ ...t.card, marginBottom: 12, padding: 12 }}>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 8 }}>
                      <input placeholder="🔍 Search customer/email/order..." value={atHistorySearch} onChange={e => setAtHistorySearch(e.target.value)} style={t.input} />
                      {atHistorySearch && (
                        <button onClick={() => setAtHistorySearch("")} style={t.btnGhost}>✕</button>
                      )}
                    </div>
                    <div style={{ fontSize: t.fs.sm, color: t.textMuted, marginTop: 8 }}>
                      {historyRentals.length} of {historyRentalsAll.length}
                    </div>
                  </div>
                  {historyRentals.length === 0 ? (
                    <div style={{ ...t.card, padding: 40, textAlign: "center", color: t.textMuted }}>
                      <div style={{ fontSize: 40, marginBottom: 10 }}>📜</div>
                      <p>No historical rentals yet.</p>
                    </div>
                  ) : (
                    <div style={{ ...t.card, padding: 0, overflow: "hidden" }}>
                      <div style={{ overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", minWidth: isMobile ? 400 : 800, fontSize: t.fs.sm }}>
                          <thead>
                            <tr style={{ background: t.cardBg2 }}>
                              {(isMobile ? ["Customer", "Email", "Period"] : ["Customer", "Email", "Plan", "Start", "End"]).map(h => (
                                <th key={h} style={{ padding: "10px 12px", textAlign: "left", fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>{h}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {historyRentals.slice(0, 200).map(r => (
                              <tr key={r.id} style={{ borderBottom: "1px solid " + t.border, opacity: 0.7 }}>
                                <td style={{ padding: "10px 12px", fontWeight: 600 }}>{r.customer || "—"}</td>
                                <td style={{ padding: "10px 12px", wordBreak: "break-word" }}>{r.acc ? r.acc.email : "[deleted]"}</td>
                                {isMobile ? (
                                  <td style={{ padding: "10px 12px", fontSize: t.fs.xs }}>{r.startDate} → {r.endDate}</td>
                                ) : (
                                  <>
                                    <td style={{ padding: "10px 12px" }}>{r.planMonths}m</td>
                                    <td style={{ padding: "10px 12px", color: t.textMuted }}>{r.startDate}</td>
                                    <td style={{ padding: "10px 12px", color: t.textMuted }}>{r.endDate}</td>
                                  </>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      {historyRentals.length > 200 && (
                        <div style={{ padding: 10, textAlign: "center", fontSize: t.fs.xs, color: t.textMuted }}>
                          Showing latest 200 of {historyRentals.length}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })()}

        {/* ═══════════════════════════════════════════════════════════════
             🔄 RENEWALS TAB — urgency-first: who needs a message today
             Adobe lives in its own tab (month-by-month), so it is excluded here.
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "renewals" && (() => {
          // The nudge, worded to match how close the expiry is.
          const remindMsg = (a) => "Hi " + (a.customer || "") + ","
            + "\n\nYour *" + (a.service || "") + "* subscription "
            + (a.daysUntil < 0 ? "expired on *" + a.renewDate + "*."
               : a.daysUntil === 0 ? "expires *today* (" + a.renewDate + ")."
               : a.daysUntil === 1 ? "expires *tomorrow* (" + a.renewDate + ")."
               : "expires on *" + a.renewDate + "* (in " + a.daysUntil + " days).")
            + "\n\nWant me to renew it so it keeps running without interruption?"
            + "\n\n💰 " + (a.price || 0) + " " + (a.currency || "EGP") + " for " + (a.period || 1) + " month(s)"
            + "\n\n_ProSkill Digital Agency_";

          const bandColor = (b) => b === "late" ? t.danger
            : b === "week" ? "#f97316"
            : b === "month" ? t.warning
            : b === "renewed" || b === "dismissed" ? t.textMuted
            : t.success;

          const timeLeftLabel = (a) => a.renewed ? "🔄 Renewed"
            : a.dismissed ? "🚫 Won't renew"
            : a.daysUntil < 0 ? Math.abs(a.daysUntil) + (Math.abs(a.daysUntil) === 1 ? " day late" : " days late")
            : a.daysUntil === 0 ? "Today"
            : a.daysUntil === 1 ? "Tomorrow"
            : a.daysUntil + " days";

          // Group the filtered rows under urgency headings, but only when the
          // view actually spans several bands — headings over one group is noise.
          const BAND_LABELS = {
            late:   { icon: "🔴", text: "Late" },
            week:   { icon: "🟠", text: "Next 7 days" },
            month:  { icon: "🟡", text: "Later this month" },
            later:  { icon: "🟢", text: "Beyond this month" },
            renewed:{ icon: "🔄", text: "Renewed" },
            dismissed:{ icon: "🚫", text: "Won't renew" },
          };
          const grouped = ["late", "week", "month", "later", "renewed", "dismissed"]
            .map(b => ({ band: b, rows: renFilteredList.filter(r => r.band === b) }))
            .filter(g => g.rows.length > 0);
          const showHeadings = grouped.length > 1;

          const bandCard = (id, label, count, value, color) => (
            <div
              key={id}
              onClick={() => setRenFilter(renFilter === id ? "all" : id)}
              style={{
                ...t.card, textAlign: "center", padding: 12, cursor: "pointer",
                borderTop: "3px solid " + color,
                background: renFilter === id ? (t.dark ? "#24344d" : "#eef2f7") : t.cardBg,
              }}
            >
              <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color, lineHeight: 1.1 }}>{count}</div>
              <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>{label}</div>
              {value != null && (
                <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 2 }}>
                  {value.toLocaleString()} EGP
                </div>
              )}
            </div>
          );

          return (
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4, flexWrap: "wrap", gap: 10 }}>
                <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>🔄 Renewals</h2>
                <ExportMenu
                  theme={t}
                  onCsv={() => exportCSV(renFilteredList.map(a => ({
                    Customer: a.customer, Phone: a.customerPhone || "", Service: a.service,
                    Started: a.soldDate, Expires: a.renewDate, Period: a.period,
                    DaysLeft: a.closed ? "" : a.daysUntil,
                    Status: a.renewed ? "Renewed" : a.dismissed ? "Won't renew" : a.band,
                    Value: a.price, Currency: a.currency || "EGP",
                  })), "renewals_" + todayStr() + ".csv")}
                  onXlsx={() => exportExcel(renFilteredList.map(a => ({
                    Customer: a.customer, Phone: a.customerPhone || "", Service: a.service,
                    Started: a.soldDate, Expires: a.renewDate,
                    DaysLeft: a.closed ? "" : a.daysUntil, Value: a.price,
                  })), "renewals_" + todayStr() + ".xls", "Renewals")}
                  onPdf={() => exportPDF("Renewals", renFilteredList.map(a => ({
                    Customer: a.customer, Service: a.service,
                    Expires: a.renewDate,
                    "Time left": timeLeftLabel(a),
                    Value: a.price + " " + (a.currency || "EGP"),
                  })), "renewals_" + todayStr() + ".pdf")}
                />
              </div>
              <p style={{ margin: "0 0 14px", fontSize: t.fs.sm, color: t.textMuted }}>
                Every subscription that expires.
                {adobeRenewalCount > 0 && (
                  <>
                    {" "}Adobe renews month by month —{" "}
                    <span
                      onClick={() => setTab("adobe")}
                      style={{ color: t.primary, cursor: "pointer", fontWeight: 600 }}
                    >{adobeRenewalCount} Adobe subscription{adobeRenewalCount !== 1 ? "s" : ""} are in the Adobe tab</span>.
                  </>
                )}
              </p>

              {/* ── Action strip: the reason you opened this tab ── */}
              {renDueNow.length > 0 && (
                <div style={{
                  borderRadius: 14, padding: 16, marginBottom: 14,
                  background: t.dark ? "linear-gradient(180deg,#24344d 0%,#1e293b 100%)" : "#fff",
                  border: "1px solid " + (t.dark ? "#3d5070" : t.border),
                }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10, flexWrap: "wrap", marginBottom: 12 }}>
                    <div style={{ fontSize: t.fs.lg, fontWeight: 800 }}>🔔 Needs you today</div>
                    <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>
                      <strong style={{ color: t.text }}>{renDueNow.length}</strong> customer{renDueNow.length !== 1 ? "s" : ""}
                      {" · "}<strong style={{ color: t.text }}>{renStats.dueNowVal.toLocaleString()} EGP</strong> at risk
                    </div>
                  </div>
                  {(renDueExpanded ? renDueNow : renDueNow.slice(0, 4)).map(a => {
                    const c = bandColor(a.band);
                    return (
                      <div key={a.id} style={{
                        display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap",
                        padding: "10px 12px", borderRadius: 10, marginBottom: 6,
                        background: a.daysUntil < 0 ? (t.dark ? "#1c0e0e" : "#fef2f2")
                          : a.daysUntil === 0 ? (t.dark ? "#1f1610" : "#fff7ed")
                          : t.cardBg2,
                        borderLeft: "3px solid " + c,
                      }}>
                        <div style={{ flex: 1, minWidth: 150 }}>
                          <strong
                            onClick={() => setSelSale(a)}
                            style={{ fontSize: t.fs.base, cursor: "pointer" }}
                          >{a.customer}</strong>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 1 }}>
                            {svcIcon(a.service)} {a.service} · {a.price} {a.currency || "EGP"} · {a.period}mo
                          </div>
                        </div>
                        <div style={{ textAlign: "right", minWidth: 78 }}>
                          <div style={{ fontSize: t.fs.sm, fontWeight: 700, color: c }}>{timeLeftLabel(a)}</div>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{a.renewDate}</div>
                        </div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          {a.customerPhone && (
                            <a
                              href={waLink(a.customerPhone, remindMsg(a))}
                              target="_blank" rel="noreferrer"
                              style={{ ...t.btnWA, padding: "6px 12px", fontSize: t.fs.xs, minHeight: 32 }}
                            >📱 Remind</a>
                          )}
                          {canEditSale(a) && (
                            <button
                              onClick={() => renewSale(a)}
                              style={{ ...t.btnPrimary, background: t.success, padding: "6px 12px", fontSize: t.fs.xs, minHeight: 32 }}
                            >✓ Renew</button>
                          )}
                          {canEditSale(a) && (
                            <button
                              onClick={() => markRenewedOnly(a)}
                              title="Already renewed — no new sale"
                              style={{ ...t.btnGhost, padding: "6px 10px", fontSize: t.fs.xs, minHeight: 32 }}
                            >☑️ Mark renewed</button>
                          )}
                          {canEditSale(a) && (
                            <button
                              onClick={() => dismissRenewal(a)}
                              title="Customer is not renewing"
                              style={{ ...t.btnGhost, padding: "6px 10px", fontSize: t.fs.xs, minHeight: 32, color: t.danger }}
                            >🚫 Dismiss</button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {renDueNow.length > 4 && (
                    <button
                      onClick={() => setRenDueExpanded(v => !v)}
                      style={{ ...t.btnGhost, width: "100%", marginTop: 4, fontSize: t.fs.sm }}
                    >
                      {renDueExpanded ? "Show fewer" : "Show all " + renDueNow.length}
                    </button>
                  )}
                </div>
              )}

              {/* ── Urgency bands, in money as well as counts ── */}
              <div style={{
                display: "grid",
                gridTemplateColumns: isMobile ? "repeat(2, 1fr)" : "repeat(5, 1fr)",
                gap: t.sp.md, marginBottom: 14,
              }}>
                {bandCard("late",  "LATE",         renStats.late.length,  renStats.lateVal,  t.danger)}
                {bandCard("week",  "NEXT 7 DAYS",  renStats.week.length,  renStats.weekVal,  "#f97316")}
                {bandCard("month", "THIS MONTH",   renStats.month.length, renStats.monthVal, t.warning)}
                {bandCard("later", "LATER",        renStats.later.length, renStats.laterVal, t.success)}
                <div style={{ ...t.card, textAlign: "center", padding: 12, borderTop: "3px solid " + t.primary }}>
                  <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: t.primary, lineHeight: 1.1 }}>
                    {renStats.rate == null ? "—" : renStats.rate + "%"}
                  </div>
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>RENEWED</div>
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 2 }}>
                    {renStats.rateBase > 0
                      ? "of " + renStats.rateBase + " that expired"
                      : "none expired yet"}
                  </div>
                </div>
              </div>

              {/* ── Filters ── */}
              <div style={{ ...t.card, marginBottom: 12, padding: 12 }}>
                <div style={{
                  display: "grid",
                  gridTemplateColumns: isMobile ? "1fr" : "2fr 1fr 1fr auto",
                  gap: 8,
                }}>
                  <input
                    placeholder="🔍 Customer, phone, or service…"
                    value={renSearch}
                    onChange={e => setRenSearch(e.target.value)}
                    style={t.input}
                  />
                  <select value={renProduct} onChange={e => setRenProduct(e.target.value)} style={t.input}>
                    <option value="all">All services</option>
                    {svcNames.filter(s => s.toLowerCase() !== "adobe").map(s => <option key={s} value={s}>{s}</option>)}
                  </select>
                  <select value={renSort} onChange={e => setRenSort(e.target.value)} style={t.input}>
                    <option value="days">Sort: soonest first</option>
                    <option value="value">Value: highest first</option>
                    <option value="name">Customer A–Z</option>
                    <option value="renewDate">Expiry date</option>
                  </select>
                  {(renSearch || renProduct !== "all" || renFilter !== "all" || renDateFrom || renDateTo) && (
                    <button
                      onClick={() => { setRenSearch(""); setRenProduct("all"); setRenFilter("all"); setRenDateFrom(""); setRenDateTo(""); }}
                      style={t.btnGhost}
                    >✕ Clear</button>
                  )}
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
                  {[
                    { id: "all",     l: "Upcoming " + renewalsList.filter(a => !a.closed).length },
                    { id: "late",    l: "🔴 Late " + renStats.late.length },
                    { id: "week",    l: "🟠 Next 7 days " + renStats.week.length },
                    { id: "later",   l: "🟢 Beyond " + renStats.later.length },
                    { id: "renewed", l: "🔄 Renewed " + renStats.renewedList.length },
                    { id: "dismissed", l: "🚫 Won't renew " + renStats.dismissedList.length },
                  ].map(c => (
                    <span
                      key={c.id}
                      onClick={() => setRenFilter(c.id)}
                      style={{
                        padding: "5px 12px", borderRadius: 20, fontSize: t.fs.xs, fontWeight: 700,
                        cursor: "pointer",
                        background: renFilter === c.id ? t.primary : t.cardBg2,
                        color: renFilter === c.id ? "#fff" : t.textMuted,
                        border: "1px solid " + (renFilter === c.id ? t.primary : t.border),
                      }}
                    >{c.l}</span>
                  ))}
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 8 }}>
                  <div>
                    <label style={t.label}>Expires from</label>
                    <input type="date" value={renDateFrom} onChange={e => setRenDateFrom(e.target.value)} style={t.input} />
                  </div>
                  <div>
                    <label style={t.label}>Expires to</label>
                    <input type="date" value={renDateTo} onChange={e => setRenDateTo(e.target.value)} style={t.input} />
                  </div>
                </div>
              </div>

              {/* ── The list ── */}
              {renFilteredList.length === 0 ? (
                <div style={{ ...t.card, padding: 40, textAlign: "center", color: t.textMuted }}>
                  <div style={{ fontSize: 40, marginBottom: 10 }}>🔄</div>
                  <p style={{ margin: 0 }}>
                    {renewalsList.length === 0
                      ? "No recurring subscriptions yet. Sales with a renewal period show up here."
                      : "Nothing matches these filters."}
                  </p>
                </div>
              ) : isMobile ? (
                grouped.map(g => (
                  <div key={g.band}>
                    {showHeadings && (
                      <div style={{
                        padding: "6px 10px", marginBottom: 6, borderRadius: 8,
                        background: t.cardBg2, fontSize: t.fs.xs, fontWeight: 700, color: t.textMuted,
                      }}>
                        {BAND_LABELS[g.band].icon} {BAND_LABELS[g.band].text} — {g.rows.length}
                      </div>
                    )}
                    {g.rows.map(a => {
                      const c = bandColor(a.band);
                      return (
                        <div key={a.id} style={{
                          ...t.card, marginBottom: 10, padding: 14,
                          borderLeft: "3px solid " + c,
                          opacity: a.closed ? 0.55 : 1,
                        }}>
                          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <strong onClick={() => setSelSale(a)} style={{ cursor: "pointer" }}>{a.customer}</strong>
                              <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                                {svcIcon(a.service)} {a.service}
                              </div>
                            </div>
                            <div style={{ textAlign: "right", flexShrink: 0 }}>
                              <div style={{ fontSize: t.fs.sm, fontWeight: 700, color: c }}>{timeLeftLabel(a)}</div>
                              <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{a.renewDate}</div>
                            </div>
                          </div>
                          {!a.closed && (
                            <div style={{ height: 4, background: t.border, borderRadius: 2, overflow: "hidden", marginBottom: 8 }}>
                              <div style={{ height: "100%", width: a.pct + "%", background: c }} />
                            </div>
                          )}
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                            📅 {a.soldDate} → {a.renewDate} · {a.period}mo · {a.price} {a.currency || "EGP"}
                          </div>
                          {a.renewed && a.renewedAt && (
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 4 }}>
                              Renewed {new Date(a.renewedAt).toLocaleDateString()}
                              {a.renewedBy ? " by " + a.renewedBy : ""}
                            </div>
                          )}
                          {a.dismissed && (
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 4 }}>
                              🚫 Won't renew · {new Date(a.renewalDismissedAt).toLocaleDateString()}
                              {a.renewalDismissedBy ? " by " + a.renewalDismissedBy : ""}
                              {a.renewalDismissReason ? " — " + a.renewalDismissReason : ""}
                            </div>
                          )}
                          {!a.closed && (
                            <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                              {a.customerPhone && (
                                <a
                                  href={waLink(a.customerPhone, remindMsg(a))}
                                  target="_blank" rel="noreferrer"
                                  style={{ ...t.btnWA, flex: 1, justifyContent: "center", fontSize: t.fs.sm }}
                                >📱 Remind</a>
                              )}
                              {canEditSale(a) && (
                                <button
                                  onClick={() => renewSale(a)}
                                  style={{ ...t.btnPrimary, background: t.success, flex: 1, fontSize: t.fs.sm }}
                                >✓ Renew</button>
                              )}
                            </div>
                          )}
                          {!a.closed && canEditSale(a) && (
                            <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                              <button
                                onClick={() => markRenewedOnly(a)}
                                style={{ ...t.btnGhost, flex: 1, fontSize: t.fs.sm }}
                              >☑️ Mark renewed</button>
                              <button
                                onClick={() => dismissRenewal(a)}
                                style={{ ...t.btnGhost, flex: 1, fontSize: t.fs.sm, color: t.danger }}
                              >🚫 Dismiss</button>
                            </div>
                          )}
                          {(a.dismissed || (a.renewed && a.renewedManually)) && canEditSale(a) && (
                            <button
                              onClick={() => undoRenewalClose(a)}
                              style={{ ...t.btnGhost, width: "100%", marginTop: 8, fontSize: t.fs.sm }}
                            >↺ Undo</button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))
              ) : (
                <div style={{ ...t.card, padding: 0, overflow: "hidden" }}>
                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 900, fontSize: t.fs.sm }}>
                      <thead>
                        <tr style={{ background: t.cardBg2 }}>
                          {["Customer", "Service", "Started", "Expires", "Time left", "Value", ""].map(h => (
                            <th key={h} style={{
                              padding: "9px 10px", textAlign: "left", fontSize: t.fs.xs,
                              color: t.textMuted, fontWeight: 700, textTransform: "uppercase",
                            }}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {grouped.map(g => (
                          <Fragment key={g.band}>
                            {showHeadings && (
                              <tr>
                                <td colSpan={7} style={{
                                  padding: "7px 10px", background: t.dark ? "#18243a" : "#eef2f7",
                                  fontSize: t.fs.xs, fontWeight: 700, color: t.textMuted,
                                  borderBottom: "1px solid " + t.border,
                                }}>
                                  {BAND_LABELS[g.band].icon} {BAND_LABELS[g.band].text} — {g.rows.length}
                                </td>
                              </tr>
                            )}
                            {g.rows.map(a => {
                              const c = bandColor(a.band);
                              const rowBg = a.band === "late" ? (t.dark ? "#1c0e0e" : "#fef2f2")
                                : a.band === "week" && a.daysUntil <= 1 ? (t.dark ? "#1f1610" : "#fff7ed")
                                : "transparent";
                              return (
                                <tr key={a.id} style={{
                                  borderBottom: "1px solid " + t.border,
                                  background: rowBg,
                                  opacity: a.closed ? 0.55 : 1,
                                }}>
                                  <td style={{ padding: "10px", cursor: "pointer" }} onClick={() => setSelSale(a)}>
                                    <strong>{a.customer}</strong>
                                    {a.customerPhone && (
                                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 400 }}>{a.customerPhone}</div>
                                    )}
                                  </td>
                                  <td style={{ padding: "10px" }}>{svcIcon(a.service)} {a.service}</td>
                                  <td style={{ padding: "10px", color: t.textMuted }}>{a.soldDate}</td>
                                  <td style={{ padding: "10px", fontWeight: 600 }}>{a.renewDate}</td>
                                  <td style={{ padding: "10px", fontWeight: 700, color: c }}>
                                    {timeLeftLabel(a)}
                                    {!a.closed && (
                                      <div style={{ height: 4, background: t.border, borderRadius: 2, overflow: "hidden", marginTop: 4, maxWidth: 120 }}>
                                        <div style={{ height: "100%", width: a.pct + "%", background: c }} />
                                      </div>
                                    )}
                                    {a.renewed && a.renewedAt && (
                                      <div style={{ fontSize: t.fs.xs, fontWeight: 400, color: t.textMuted }}>
                                        {new Date(a.renewedAt).toLocaleDateString()}
                                      </div>
                                    )}
                                    {a.dismissed && (
                                      <div style={{ fontSize: t.fs.xs, fontWeight: 400, color: t.textMuted }}>
                                        {new Date(a.renewalDismissedAt).toLocaleDateString()}
                                        {a.renewalDismissReason ? " — " + a.renewalDismissReason : ""}
                                      </div>
                                    )}
                                  </td>
                                  <td style={{ padding: "10px", color: a.closed ? t.textMuted : t.success }}>
                                    {a.price} {a.currency || "EGP"}
                                  </td>
                                  <td style={{ padding: "10px", whiteSpace: "nowrap" }}>
                                    {!a.closed && (
                                      <div style={{ display: "flex", gap: 4 }}>
                                        {a.customerPhone && (
                                          <a
                                            href={waLink(a.customerPhone, remindMsg(a))}
                                            target="_blank" rel="noreferrer"
                                            style={{ ...t.btnWA, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}
                                          >📱</a>
                                        )}
                                        {canEditSale(a) && (
                                          <button
                                            onClick={() => renewSale(a)}
                                            title="Renew — opens a new sale"
                                            style={{ ...t.btnPrimary, background: t.success, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}
                                          >✓</button>
                                        )}
                                        {canEditSale(a) && (
                                          <button
                                            onClick={() => markRenewedOnly(a)}
                                            title="Mark renewed — already recorded, no new sale"
                                            style={{ ...t.btnGhost, padding: "4px 8px", fontSize: t.fs.xs, minHeight: 28 }}
                                          >☑️</button>
                                        )}
                                        {canEditSale(a) && (
                                          <button
                                            onClick={() => dismissRenewal(a)}
                                            title="Dismiss — customer is not renewing"
                                            style={{ ...t.btnGhost, padding: "4px 8px", fontSize: t.fs.xs, minHeight: 28 }}
                                          >🚫</button>
                                        )}
                                      </div>
                                    )}
                                    {(a.dismissed || (a.renewed && a.renewedManually)) && canEditSale(a) && (
                                      <button
                                        onClick={() => undoRenewalClose(a)}
                                        title="Undo"
                                        style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}
                                      >↺ Undo</button>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </Fragment>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {/* ═══════════════════════════════════════════════════════════════
             📦 BUNDLES TAB (admin only)
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "bundles" && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>📦 Service Bundles</h2>
              <button onClick={() => setNewBundle({ name: "", services: [], price: 0, cost: 0, period: 1 })} style={t.btnPrimary}>+ New Bundle</button>
            </div>

            {newBundle && (
              <div style={{ ...t.card, marginBottom: 14, border: "2px solid " + t.primary }}>
                <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>➕ New Bundle</h3>
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "2fr 1fr 1fr 1fr", gap: 10, marginBottom: 12 }}>
                  <div>
                    <label style={t.label}>Bundle Name *</label>
                    <input value={newBundle.name} onChange={e => setNewBundle(p => ({ ...p, name: e.target.value }))} placeholder="e.g. Starter Pack" style={t.input} />
                  </div>
                  <div>
                    <label style={t.label}>Price (EGP) *</label>
                    <input type="number" value={newBundle.price} onChange={e => setNewBundle(p => ({ ...p, price: +e.target.value }))} style={t.input} />
                  </div>
                  <div>
                    <label style={t.label}>Cost (EGP)</label>
                    <input type="number" value={newBundle.cost} onChange={e => setNewBundle(p => ({ ...p, cost: +e.target.value }))} style={t.input} />
                  </div>
                  <div>
                    <label style={t.label}>Period</label>
                    <select value={newBundle.period} onChange={e => setNewBundle(p => ({ ...p, period: +e.target.value }))} style={t.input}>
                      {PERIODS.map(p => <option key={p} value={p}>{PERIOD_LABEL(p)}</option>)}
                    </select>
                  </div>
                </div>
                <div style={{ marginBottom: 12 }}>
                  <label style={t.label}>Services (pick at least 2)</label>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                    {svcNames.filter(s => !s.endsWith("(Bundle)")).map(s => {
                      const on = newBundle.services.includes(s);
                      return (
                        <span
                          key={s}
                          onClick={() => setNewBundle(p => ({ ...p, services: on ? p.services.filter(x => x !== s) : [...p.services, s] }))}
                          style={{
                            padding: isMobile ? "8px 14px" : "4px 12px",
                            borderRadius: 20,
                            fontSize: t.fs.sm,
                            cursor: "pointer",
                            background: on ? t.primary : (t.dark ? "#334155" : "#e8ebe9"),
                            color: on ? "#fff" : t.text,
                            fontWeight: 600,
                          }}
                        >{svcIcon(s)} {s}</span>
                      );
                    })}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => setNewBundle(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                  <button onClick={addBundle} style={{ ...t.btnPrimary, flex: 1 }}>💾 Save Bundle</button>
                </div>
              </div>
            )}

            {bundleStats.length === 0 ? (
              <div style={{ ...t.card, padding: 30, textAlign: "center", color: t.textMuted }}>
                <div style={{ fontSize: 40, marginBottom: 10 }}>📦</div>
                <p style={{ margin: "0 0 6px", fontSize: t.fs.base }}>No bundles yet.</p>
                <p style={{ margin: 0, fontSize: t.fs.sm }}>Create a bundle of 2+ services to upsell and track performance.</p>
              </div>
            ) : (
              <div style={{
                display: "grid",
                gridTemplateColumns: isMobile ? "1fr" : "repeat(auto-fit, minmax(280px, 1fr))",
                gap: t.sp.md,
              }}>
                {bundleStats.map(b => (
                  <div key={b.id} style={t.card}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 10 }}>
                      <h4 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700 }}>📦 {b.name}</h4>
                      <button onClick={() => deleteBundle(b.id)} style={{ ...t.btnDanger, padding: "4px 10px", fontSize: t.fs.sm }}>✕</button>
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 12 }}>
                      {b.services.map(s => (
                        <span
                          key={s}
                          style={{
                            padding: "3px 8px", borderRadius: 6, fontSize: t.fs.xs,
                            background: t.dark ? "#334155" : "#e8f4f2",
                            color: t.dark ? "#e2e8f0" : t.primary,
                          }}
                        >{svcIcon(s)} {s}</span>
                      ))}
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8, marginBottom: 12 }}>
                      <div style={{ textAlign: "center", padding: 8, background: t.cardBg2, borderRadius: 8 }}>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Price</div>
                        <div style={{ fontSize: t.fs.md, fontWeight: 800, color: t.primary }}>{b.price}</div>
                      </div>
                      <div style={{ textAlign: "center", padding: 8, background: t.cardBg2, borderRadius: 8 }}>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Sold</div>
                        <div style={{ fontSize: t.fs.md, fontWeight: 800, color: t.primaryDark }}>{b.sold}</div>
                      </div>
                      <div style={{ textAlign: "center", padding: 8, background: t.cardBg2, borderRadius: 8 }}>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Revenue</div>
                        <div style={{ fontSize: t.fs.md, fontWeight: 800, color: t.success }}>{b.rev.toLocaleString()}</div>
                      </div>
                    </div>
                    <button onClick={() => sellBundle(b)} style={{ ...t.btnPrimary, width: "100%" }}>💰 Sell This Bundle</button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             👥 TEAM TAB (admin only)
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "team" && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>👥 Team ({team.length})</h2>
              <button
                onClick={() => setNewMember({
                  name: "", role: "Sales", phone: "", email: "", password: "",
                  commissionRate: 10, commissionBase: "revenue",
                  permissions: { ...DEFAULT_MEMBER_PERMS },
                  actions: { ...DEFAULT_MEMBER_ACTIONS },
                  notes: "",
                })}
                style={t.btnPrimary}
              >+ Add Member</button>
            </div>

            {/* New member form */}
            {newMember && (
              <div style={{ ...t.card, marginBottom: 14, border: "2px solid " + t.primary }}>
                <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>➕ New Team Member</h3>

                {/* Basic info */}
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "2fr 1fr 1fr", gap: 10, marginBottom: 10 }}>
                  <div>
                    <label style={t.label}>Name *</label>
                    <input value={newMember.name} onChange={e => setNewMember(p => ({ ...p, name: e.target.value }))} placeholder="e.g. Ahmed Ali" style={t.input} />
                  </div>
                  <div>
                    <label style={t.label}>Role</label>
                    <input value={newMember.role} onChange={e => setNewMember(p => ({ ...p, role: e.target.value }))} placeholder="Sales / Support" style={t.input} />
                  </div>
                  <div>
                    <label style={t.label}>Phone</label>
                    <input value={newMember.phone} onChange={e => setNewMember(p => ({ ...p, phone: e.target.value }))} placeholder="201..." style={t.input} />
                  </div>
                </div>

                {/* Login credentials — highlighted */}
                <div style={{
                  background: t.dark ? "#0f172a" : "#e8f4f2",
                  borderRadius: 10,
                  padding: 14,
                  marginBottom: 12,
                  borderLeft: "3px solid " + t.primary,
                }}>
                  <div style={{ fontSize: t.fs.sm, fontWeight: 700, color: t.primary, marginBottom: 8 }}>
                    🔐 LOGIN CREDENTIALS (optional — leave blank if this member won't log in)
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 10 }}>
                    <div>
                      <label style={t.label}>Email</label>
                      <input
                        type="email"
                        value={newMember.email}
                        onChange={e => setNewMember(p => ({ ...p, email: e.target.value }))}
                        placeholder="member@example.com"
                        style={t.input}
                      />
                    </div>
                    <div>
                      <label style={t.label}>Password (min 6 chars)</label>
                      <input
                        type="text"
                        value={newMember.password}
                        onChange={e => setNewMember(p => ({ ...p, password: e.target.value }))}
                        placeholder="Share this with them"
                        style={t.input}
                      />
                    </div>
                  </div>
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 8, lineHeight: 1.5 }}>
                    💡 When you save, we'll create their Supabase login account automatically. Share the email + password with them via WhatsApp so they can sign in.
                  </div>
                </div>

                {/* Commission settings */}
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 10, marginBottom: 12 }}>
                  <div>
                    <label style={t.label}>Commission Base</label>
                    <select value={newMember.commissionBase} onChange={e => setNewMember(p => ({ ...p, commissionBase: e.target.value }))} style={t.input}>
                      <option value="revenue">% of Revenue</option>
                      <option value="profit">% of Profit</option>
                      <option value="fixed">Fixed EGP per Sale</option>
                    </select>
                  </div>
                  <div>
                    <label style={t.label}>Rate {newMember.commissionBase === "fixed" ? "(EGP per sale)" : "(%)"}</label>
                    <input type="number" value={newMember.commissionRate} onChange={e => setNewMember(p => ({ ...p, commissionRate: +e.target.value }))} style={t.input} />
                  </div>
                </div>

                {/* Permissions checkboxes */}
                <div style={{
                  background: t.dark ? "#0f172a" : "#f5f7f9",
                  borderRadius: 10,
                  padding: 14,
                  marginBottom: 12,
                }}>
                  <div style={{ fontSize: t.fs.sm, fontWeight: 700, marginBottom: 4 }}>
                    🔒 TAB ACCESS
                  </div>
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginBottom: 10 }}>
                    Which sections this member will see in the sidebar
                  </div>
                  <div style={{
                    display: "grid",
                    gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr",
                    gap: 8,
                  }}>
                    {MEMBER_TABS.map(mt => {
                      const on = (newMember.permissions || {})[mt.id] !== false;
                      return (
                        <label
                          key={mt.id}
                          style={{
                            display: "flex", alignItems: "center", gap: 10,
                            padding: isMobile ? "10px 12px" : "6px 10px",
                            background: on ? (t.dark ? "#052e16" : "#f0fdf4") : (t.dark ? "#1e293b" : "#fff"),
                            borderRadius: 8,
                            cursor: "pointer",
                            border: "1px solid " + (on ? t.success : t.border),
                            minHeight: 40,
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={on}
                            onChange={() => setNewMember(p => ({
                              ...p,
                              permissions: { ...(p.permissions || {}), [mt.id]: !on }
                            }))}
                            style={{ width: 18, height: 18, accentColor: t.primary, flexShrink: 0 }}
                          />
                          <span style={{ fontSize: t.fs.sm }}>{mt.label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                {/* NEW: Action-level permissions */}
                <div style={{
                  background: t.dark ? "#0f172a" : "#fffbeb",
                  borderRadius: 10,
                  padding: 14,
                  marginBottom: 12,
                  borderLeft: "3px solid " + t.warning,
                }}>
                  <div style={{ fontSize: t.fs.sm, fontWeight: 700, marginBottom: 4 }}>
                    ⚙️ ACTION PERMISSIONS
                  </div>
                  <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginBottom: 10 }}>
                    What this member can do. Unchecked = view/edit only their own data.
                  </div>
                  <div style={{
                    display: "grid",
                    gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr",
                    gap: 8,
                  }}>
                    {PERM_ACTIONS.map(act => {
                      const actions = newMember.actions || { ...DEFAULT_MEMBER_ACTIONS };
                      const on = actions[act.id] === true;
                      return (
                        <label
                          key={act.id}
                          style={{
                            display: "flex", alignItems: "center", gap: 10,
                            padding: isMobile ? "10px 12px" : "6px 10px",
                            background: on ? (t.dark ? "#052e16" : "#f0fdf4") : (t.dark ? "#1e293b" : "#fff"),
                            borderRadius: 8,
                            cursor: "pointer",
                            border: "1px solid " + (on ? t.success : t.border),
                            minHeight: 40,
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={on}
                            onChange={() => setNewMember(p => ({
                              ...p,
                              actions: { ...(p.actions || { ...DEFAULT_MEMBER_ACTIONS }), [act.id]: !on }
                            }))}
                            style={{ width: 18, height: 18, accentColor: t.primary, flexShrink: 0 }}
                          />
                          <span style={{ fontSize: t.fs.sm }}>{act.label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div style={{ marginBottom: 12 }}>
                  <label style={t.label}>Notes</label>
                  <input value={newMember.notes} onChange={e => setNewMember(p => ({ ...p, notes: e.target.value }))} style={t.input} />
                </div>

                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => setNewMember(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                  <button onClick={addMember} style={{ ...t.btnPrimary, flex: 1 }}>💾 Save Member</button>
                </div>
              </div>
            )}

            {/* Edit member modal */}
            {editMember && (
              <div
                onClick={() => setEditMember(null)}
                style={{
                  position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
                  display: "flex", alignItems: "center", justifyContent: "center",
                  zIndex: 999, padding: isMobile ? 0 : 20,
                }}
              >
                <div
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    ...t.card,
                    width: isMobile ? "100%" : 500,
                    maxWidth: "100%",
                    height: isMobile ? "100vh" : "auto",
                    maxHeight: isMobile ? "100vh" : "92vh",
                    overflow: "auto",
                    borderRadius: isMobile ? 0 : 14,
                    padding: isMobile ? 20 : 24,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                    {isMobile && (
                      <button onClick={() => setEditMember(null)} style={{ ...t.btnGhost, padding: "10px 14px", fontSize: t.fs.base, fontWeight: 700, flexShrink: 0 }}>← Back</button>
                    )}
                    <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>✏️ Edit {editMember.name}</h3>
                    {!isMobile && (
                      <span onClick={() => setEditMember(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted, padding: 4 }}>✕</span>
                    )}
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "2fr 1fr", gap: 10, marginBottom: 10 }}>
                    <div>
                      <label style={t.label}>Name *</label>
                      <input value={editMember.name} onChange={e => setEditMember(p => ({ ...p, name: e.target.value }))} style={t.input} />
                    </div>
                    <div>
                      <label style={t.label}>Role</label>
                      <input value={editMember.role || ""} onChange={e => setEditMember(p => ({ ...p, role: e.target.value }))} style={t.input} />
                    </div>
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 10, marginBottom: 10 }}>
                    <div>
                      <label style={t.label}>Phone</label>
                      <input value={editMember.phone || ""} onChange={e => setEditMember(p => ({ ...p, phone: e.target.value }))} style={t.input} />
                    </div>
                    <div>
                      <label style={t.label}>Email (login)</label>
                      <input type="email" value={editMember.email || ""} onChange={e => setEditMember(p => ({ ...p, email: e.target.value }))} style={t.input} />
                    </div>
                  </div>
                  <div style={{ background: t.dark ? "#422006" : "#fffbeb", padding: 10, borderRadius: 8, fontSize: t.fs.xs, color: "#b45309", marginBottom: 12 }}>
                    💡 Email & password changes don't update their Supabase login automatically. If they need a new password, ask them to use "forgot password" on the login screen, or create a new member entry.
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 10, marginBottom: 12 }}>
                    <div>
                      <label style={t.label}>Commission Base</label>
                      <select value={editMember.commissionBase || "revenue"} onChange={e => setEditMember(p => ({ ...p, commissionBase: e.target.value }))} style={t.input}>
                        <option value="revenue">% of Revenue</option>
                        <option value="profit">% of Profit</option>
                        <option value="fixed">Fixed EGP per Sale</option>
                      </select>
                    </div>
                    <div>
                      <label style={t.label}>Rate {editMember.commissionBase === "fixed" ? "(EGP)" : "(%)"}</label>
                      <input type="number" value={editMember.commissionRate || 0} onChange={e => setEditMember(p => ({ ...p, commissionRate: +e.target.value }))} style={t.input} />
                    </div>
                  </div>

                  {/* Permissions */}
                  <div style={{ background: t.dark ? "#0f172a" : "#f5f7f9", borderRadius: 10, padding: 14, marginBottom: 12 }}>
                    <div style={{ fontSize: t.fs.sm, fontWeight: 700, marginBottom: 10 }}>🔒 Tab Access</div>
                    <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 8 }}>
                      {MEMBER_TABS.map(mt => {
                        const perms = editMember.permissions || { ...DEFAULT_MEMBER_PERMS };
                        const on = perms[mt.id] !== false;
                        return (
                          <label
                            key={mt.id}
                            style={{
                              display: "flex", alignItems: "center", gap: 10,
                              padding: isMobile ? "10px 12px" : "6px 10px",
                              background: on ? (t.dark ? "#052e16" : "#f0fdf4") : (t.dark ? "#1e293b" : "#fff"),
                              borderRadius: 8,
                              cursor: "pointer",
                              border: "1px solid " + (on ? t.success : t.border),
                              minHeight: 40,
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={on}
                              onChange={() => setEditMember(p => ({
                                ...p,
                                permissions: { ...(p.permissions || { ...DEFAULT_MEMBER_PERMS }), [mt.id]: !on }
                              }))}
                              style={{ width: 18, height: 18, accentColor: t.primary, flexShrink: 0 }}
                            />
                            <span style={{ fontSize: t.fs.sm }}>{mt.label}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  {/* Action permissions */}
                  <div style={{ background: t.dark ? "#0f172a" : "#fffbeb", borderRadius: 10, padding: 14, marginBottom: 12, borderLeft: "3px solid " + t.warning }}>
                    <div style={{ fontSize: t.fs.sm, fontWeight: 700, marginBottom: 4 }}>⚙️ Action Permissions</div>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginBottom: 10 }}>
                      Check to let this member see/edit everyone's data (not just their own)
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 8 }}>
                      {PERM_ACTIONS.map(act => {
                        const actions = editMember.actions || { ...DEFAULT_MEMBER_ACTIONS };
                        const on = actions[act.id] === true;
                        return (
                          <label
                            key={act.id}
                            style={{
                              display: "flex", alignItems: "center", gap: 10,
                              padding: isMobile ? "10px 12px" : "6px 10px",
                              background: on ? (t.dark ? "#052e16" : "#f0fdf4") : (t.dark ? "#1e293b" : "#fff"),
                              borderRadius: 8,
                              cursor: "pointer",
                              border: "1px solid " + (on ? t.success : t.border),
                              minHeight: 40,
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={on}
                              onChange={() => setEditMember(p => ({
                                ...p,
                                actions: { ...(p.actions || { ...DEFAULT_MEMBER_ACTIONS }), [act.id]: !on }
                              }))}
                              style={{ width: 18, height: 18, accentColor: t.primary, flexShrink: 0 }}
                            />
                            <span style={{ fontSize: t.fs.sm }}>{act.label}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <div style={{ marginBottom: 12 }}>
                    <label style={t.label}>Notes</label>
                    <input value={editMember.notes || ""} onChange={e => setEditMember(p => ({ ...p, notes: e.target.value }))} style={t.input} />
                  </div>

                  <div style={{ display: "flex", gap: 8 }}>
                    <button onClick={() => setEditMember(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                    <button onClick={saveMember} style={{ ...t.btnPrimary, flex: 1 }}>💾 Save Changes</button>
                  </div>
                </div>
              </div>
            )}

            {/* Team members grid */}
            {team.length === 0 ? (
              <div style={{ ...t.card, padding: 30, textAlign: "center", color: t.textMuted }}>
                <div style={{ fontSize: 40, marginBottom: 10 }}>👥</div>
                <p style={{ margin: "0 0 6px", fontSize: t.fs.base }}>No team members yet.</p>
                <p style={{ margin: 0, fontSize: t.fs.sm }}>Add sales reps who will be credited for closed sales and see the app from their phones.</p>
              </div>
            ) : (
              <div style={{
                display: "grid",
                gridTemplateColumns: isMobile ? "1fr" : "repeat(auto-fit, minmax(300px, 1fr))",
                gap: t.sp.md,
              }}>
                {team.map(m => {
                  const myMonthSales = sales.filter(a => a.done && a.assignedTo === m.id && a.soldDate >= getMonthRange(new Date()).s);
                  const myMonthRev = myMonthSales.reduce((s, a) => s + (a.priceEGP || a.price || 0), 0);
                  const rate = m.commissionRate || 0;
                  const base = m.commissionBase || "revenue";
                  const baseLabel = base === "revenue" ? "% of Revenue" : base === "profit" ? "% of Profit" : "EGP per Sale";
                  const permsActive = m.permissions ? Object.values(m.permissions).filter(v => v).length : MEMBER_TABS.length;
                  const hasLogin = !!m.email;
                  return (
                    <div key={m.id} style={t.card}>
                      {/* Header */}
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 10 }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <h4 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
                            👤 {m.name}
                            {hasLogin && <span title="Has login access" style={{ fontSize: 14 }}>🔐</span>}
                          </h4>
                          <p style={{ margin: "2px 0 0", fontSize: t.fs.sm, color: t.primary, fontWeight: 600 }}>{m.role || "Member"}</p>
                        </div>
                        <div style={{ display: "flex", gap: 4 }}>
                          <button onClick={() => setEditMember({ ...m })} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.sm }}>✎</button>
                          <button onClick={() => deleteMember(m.id)} style={{ ...t.btnDanger, padding: "4px 10px", fontSize: t.fs.sm }}>✕</button>
                        </div>
                      </div>

                      {/* Contact */}
                      <div style={{ fontSize: t.fs.sm, color: t.textMuted, marginBottom: 10, lineHeight: 1.6 }}>
                        {m.phone && (
                          <div>
                            📞 {m.phone}
                            {m.phone && <a href={waLink(m.phone, "Hi " + m.name)} target="_blank" rel="noreferrer" style={{ color: "#25D366", marginLeft: 8, fontWeight: 600 }}>WA</a>}
                          </div>
                        )}
                        {m.email && <div>✉️ {m.email}</div>}
                        {m.notes && <div style={{ fontStyle: "italic", marginTop: 4 }}>💬 {m.notes}</div>}
                      </div>

                      {/* Stats */}
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 6, marginBottom: 10 }}>
                        <div style={{ background: t.dark ? "#0f172a" : "#e8f4f2", padding: 8, borderRadius: 8, textAlign: "center" }}>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Rate</div>
                          <div style={{ fontSize: t.fs.md, fontWeight: 800, color: t.primary }}>{rate}{base === "fixed" ? "" : "%"}</div>
                          <div style={{ fontSize: 8, color: t.textMuted, marginTop: 1 }}>{baseLabel}</div>
                        </div>
                        <div style={{ background: t.dark ? "#0f172a" : "#f0fdf4", padding: 8, borderRadius: 8, textAlign: "center" }}>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>This Month</div>
                          <div style={{ fontSize: t.fs.md, fontWeight: 800, color: t.success }}>{myMonthSales.length}</div>
                          <div style={{ fontSize: 8, color: t.textMuted, marginTop: 1 }}>sales</div>
                        </div>
                        <div style={{ background: t.dark ? "#0f172a" : "#fffbeb", padding: 8, borderRadius: 8, textAlign: "center" }}>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Revenue</div>
                          <div style={{ fontSize: t.fs.md, fontWeight: 800, color: t.warning }}>{myMonthRev.toLocaleString()}</div>
                          <div style={{ fontSize: 8, color: t.textMuted, marginTop: 1 }}>EGP</div>
                        </div>
                      </div>

                      {/* Login info pill */}
                      {hasLogin && (
                        <div style={{
                          padding: "6px 10px",
                          background: t.dark ? "#052e16" : "#f0fdf4",
                          borderRadius: 8,
                          fontSize: t.fs.xs,
                          color: t.success,
                          marginBottom: 8,
                          display: "flex", justifyContent: "space-between", alignItems: "center",
                        }}>
                          <span>🔐 Can log in · {permsActive} / {MEMBER_TABS.length} tabs allowed</span>
                          {m.phone && (
                            <a
                              href={waLink(m.phone, "Hi " + m.name + "!\n\n🎉 Your ProSkill account is ready.\n\n🔗 Login: https://proskill-agency.vercel.app\n📧 Email: " + m.email + "\n🔑 Ask me for your password\n\nLooking forward to working with you!")}
                              target="_blank"
                              rel="noreferrer"
                              style={{ ...t.btnWA, padding: "3px 10px", fontSize: t.fs.xs }}
                            >📱 Send Invite</a>
                          )}
                        </div>
                      )}
                      {!hasLogin && (
                        <div style={{ padding: "6px 10px", background: t.dark ? "#1e293b" : "#f5f7f9", borderRadius: 8, fontSize: t.fs.xs, color: t.textMuted }}>
                          ℹ️ No login — admin-managed only
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             💰 COMMISSION TAB
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "commission" && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>
                💰 {isAdmin ? "Commission Report" : "My Earnings"}
              </h2>
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <select value={commissionPeriod} onChange={e => setCommissionPeriod(e.target.value)} style={{ ...t.input, minWidth: 160, width: "auto" }}>
                  <option value="thisMonth">📅 This Month</option>
                  <option value="lastMonth">📆 Last Month</option>
                  <option value="thisYear">🗓 This Year</option>
                  <option value="allTime">♾ All Time</option>
                </select>
                {isAdmin && (
                  <ExportMenu
                    theme={t}
                    onCsv={() => exportCSV(commissionReport.map(m => ({
                      Name: m.name, Role: m.role || "",
                      "Sales Count": m.salesCount,
                      "Revenue (EGP)": m.revenue,
                      "Profit (EGP)": m.profit,
                      "Rate": (m.commissionRate || 0) + (m.commissionBase === "fixed" ? " EGP/sale" : "%"),
                      "Base": m.commissionBase || "revenue",
                      "Commission (EGP)": m.commission,
                    })), "commission_" + commissionPeriod + "_" + todayStr() + ".csv")}
                    onXlsx={() => exportExcel(commissionReport.map(m => ({
                      Name: m.name, Role: m.role || "",
                      SalesCount: m.salesCount, Revenue: m.revenue, Profit: m.profit,
                      Rate: m.commissionRate || 0, Base: m.commissionBase || "revenue",
                      Commission: m.commission,
                    })), "commission_" + commissionPeriod + "_" + todayStr() + ".xls", "Commissions")}
                    onPdf={() => exportPDF("Commission Report — " + commissionPeriod, commissionReport.map(m => ({
                      Name: m.name, Role: m.role || "—",
                      Sales: m.salesCount,
                      Revenue: m.revenue.toLocaleString() + " EGP",
                      Profit: m.profit.toLocaleString() + " EGP",
                      Rate: (m.commissionRate || 0) + (m.commissionBase === "fixed" ? " EGP" : "%"),
                      Commission: m.commission.toLocaleString() + " EGP",
                    })), "commission_" + commissionPeriod + "_" + todayStr() + ".pdf")}
                  />
                )}
              </div>
            </div>

            {team.length === 0 ? (
              <div style={{ ...t.card, padding: 30, textAlign: "center", color: t.textMuted }}>
                <div style={{ fontSize: 40, marginBottom: 10 }}>👥</div>
                <p style={{ margin: "0 0 6px", fontSize: t.fs.base }}>No team members yet.</p>
                <p style={{ margin: 0, fontSize: t.fs.sm }}>Go to 👥 Team tab to add sales reps, then assign sales to track commissions.</p>
              </div>
            ) : commissionReport.length === 0 ? (
              <div style={{ ...t.card, padding: 30, textAlign: "center", color: t.textMuted }}>
                <p style={{ margin: 0, fontSize: t.fs.base }}>No sales in this period yet.</p>
              </div>
            ) : (
              <>
                {/* Summary cards (admin only — members see their own row directly) */}
                {isAdmin && (
                  <div style={{
                    display: "grid",
                    gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(auto-fit, minmax(160px, 1fr))",
                    gap: t.sp.md,
                    marginBottom: 14,
                  }}>
                    {[
                      { l: "Team Size", v: team.length, c: t.primary },
                      { l: "Sales Closed", v: commissionReport.reduce((s, m) => s + m.salesCount, 0), c: t.primaryDark },
                      { l: "Total Revenue", v: commissionReport.reduce((s, m) => s + m.revenue, 0).toLocaleString() + " EGP", c: t.success },
                      { l: "Commissions Due", v: totalCommissions.toLocaleString() + " EGP", c: t.danger },
                    ].map((c, i) => (
                      <div key={i} style={{ ...t.card, borderTop: "3px solid " + c.c }}>
                        <p style={{ margin: 0, fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5 }}>{c.l}</p>
                        <p style={{ margin: "6px 0 0", fontSize: t.fs.xl, fontWeight: 900, color: c.c, lineHeight: 1.1 }}>{c.v}</p>
                      </div>
                    ))}
                  </div>
                )}

                {/* ═══ MOBILE: CARD VIEW ═══ */}
                {isMobile ? (
                  <div>
                    {commissionReport.map(m => {
                      const isExpanded = window._psExpComm === m.id;
                      const sortedSales = [...m.sales].sort((a, b) => (b.soldDate || "").localeCompare(a.soldDate || ""));
                      return (
                      <div key={m.id} style={{ ...t.card, marginBottom: 12, borderLeft: "4px solid " + t.primary }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, marginBottom: 10 }}>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontSize: t.fs.md, fontWeight: 700 }}>👤 {m.name}</div>
                            {m.role && <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>{m.role}</div>}
                          </div>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted, textAlign: "right" }}>
                            {m.commissionRate || 0}{m.commissionBase === "fixed" ? " EGP" : "%"}<br/>
                            {m.commissionBase || "revenue"}
                          </div>
                        </div>
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8, marginBottom: 10 }}>
                          <div style={{ textAlign: "center", padding: 8, background: t.cardBg2, borderRadius: 8 }}>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Sales</div>
                            <div style={{ fontSize: t.fs.md, fontWeight: 800, color: t.primary }}>{m.salesCount}</div>
                          </div>
                          <div style={{ textAlign: "center", padding: 8, background: t.cardBg2, borderRadius: 8 }}>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Revenue</div>
                            <div style={{ fontSize: t.fs.sm, fontWeight: 800, color: t.success }}>{m.revenue.toLocaleString()}</div>
                          </div>
                          <div style={{ textAlign: "center", padding: 8, background: t.cardBg2, borderRadius: 8 }}>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Profit</div>
                            <div style={{ fontSize: t.fs.sm, fontWeight: 800, color: m.profit >= 0 ? t.success : t.danger }}>{m.profit.toLocaleString()}</div>
                          </div>
                        </div>
                        {m.refundedAmount > 0 && (
                          <div style={{
                            padding: "6px 10px", marginBottom: 10,
                            background: t.warning + "22", color: t.warning,
                            borderRadius: 8, fontSize: t.fs.xs, fontWeight: 600,
                            textAlign: "center",
                          }}>
                            ↩️ {m.refundedAmount.toLocaleString()} EGP refunded · gross was {m.grossRevenue.toLocaleString()}
                          </div>
                        )}
                        <div style={{
                          padding: 12,
                          background: t.dark ? "#450a0a" : "#fef2f2",
                          borderRadius: 10,
                          marginBottom: 10,
                          textAlign: "center",
                        }}>
                          <div style={{ fontSize: t.fs.sm, color: t.textMuted, fontWeight: 700 }}>COMMISSION DUE</div>
                          <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: t.danger, lineHeight: 1.1 }}>{m.commission.toLocaleString()} EGP</div>
                        </div>

                        {/* Toggle transactions */}
                        {sortedSales.length > 0 && (
                          <button
                            onClick={() => { window._psExpComm = isExpanded ? null : m.id; setCommissionPeriod(p => p); }}
                            style={{ ...t.btnGhost, width: "100%", marginBottom: isAdmin && m.phone ? 8 : 0 }}
                          >{isExpanded ? "▲ Hide" : "▼ View"} {sortedSales.length} transaction{sortedSales.length !== 1 ? "s" : ""}</button>
                        )}

                        {/* Expanded transactions */}
                        {isExpanded && sortedSales.length > 0 && (
                          <div style={{ background: t.cardBg2, borderRadius: 8, padding: 8, marginBottom: 10 }}>
                            {sortedSales.map(s => {
                              const gross = s.priceEGP || s.price || 0;
                              const ref = s.refunded ? (s.refundAmount || 0) : 0;
                              const net = Math.max(0, gross - ref);
                              const rate = m.commissionRate || 0;
                              const base = m.commissionBase || "revenue";
                              const cost = s.costEGP || s.costPrice || 0;
                              let txComm = 0;
                              if (base === "revenue") txComm = Math.round(net * rate / 100);
                              else if (base === "profit") txComm = Math.round((net - cost) * rate / 100);
                              else if (base === "fixed" && !(s.refunded && s.refundType === "full")) txComm = rate;
                              return (
                                <div
                                  key={s.id}
                                  onClick={() => setSelSale(s)}
                                  style={{
                                    padding: "6px 8px", borderBottom: "1px solid " + t.border,
                                    cursor: "pointer", fontSize: t.fs.xs, lineHeight: 1.6,
                                  }}
                                >
                                  <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                                    <strong>{s.soldDate}</strong>
                                    <span style={{ color: t.success, fontWeight: 700 }}>+{txComm} EGP</span>
                                  </div>
                                  <div style={{ color: t.textMuted }}>
                                    {svcIcon(s.service)} {s.service} · {s.customer}
                                    {s.refunded && <span style={{ color: t.warning }}> · ↩️ -{ref}</span>}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {isAdmin && m.phone && (
                          <a
                            href={waLink(m.phone, "Hi " + m.name + ",\n\nYour commission report for *" + commissionPeriod + "*:\n\n📊 Sales closed: " + m.salesCount + "\n💰 Revenue: " + m.revenue.toLocaleString() + " EGP\n🎯 Commission due: *" + m.commission.toLocaleString() + " EGP*\n\n_ProSkill Digital Agency_")}
                            target="_blank"
                            rel="noreferrer"
                            style={{ ...t.btnWA, width: "100%", justifyContent: "center" }}
                          >📱 Send Commission via WhatsApp</a>
                        )}
                      </div>
                      );
                    })}
                    {/* Total footer */}
                    {isAdmin && (
                      <div style={{
                        ...t.card,
                        background: "linear-gradient(135deg, #1a2e44, #2a9d8f)",
                        color: "#fff",
                        textAlign: "center",
                      }}>
                        <div style={{ fontSize: t.fs.sm, opacity: 0.85 }}>TOTAL COMMISSIONS DUE</div>
                        <div style={{ fontSize: 32, fontWeight: 900, lineHeight: 1.1 }}>{totalCommissions.toLocaleString()} EGP</div>
                      </div>
                    )}
                  </div>
                ) : (
                  /* ═══ DESKTOP: TABLE VIEW ═══ */
                  <div style={{ ...t.card, overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: t.fs.sm, minWidth: 700 }}>
                      <thead>
                        <tr style={{ background: t.cardBg2, borderBottom: "2px solid " + t.border }}>
                          {["Member", "Role", "Sales", "Revenue", "Profit", "Rate", "Commission", ""].map(h => (
                            <th key={h} style={{ padding: "10px 12px", textAlign: "left", fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {commissionReport.map(m => (
                          <tr key={m.id} style={{ borderBottom: "1px solid " + t.border }}>
                            <td style={{ padding: "10px 12px", fontWeight: 700 }}>👤 {m.name}</td>
                            <td style={{ padding: "10px 12px", color: t.textMuted }}>{m.role || "—"}</td>
                            <td style={{ padding: "10px 12px", fontWeight: 600, color: t.primary }}>{m.salesCount}</td>
                            <td style={{ padding: "10px 12px", color: t.success }}>{m.revenue.toLocaleString()} EGP</td>
                            <td style={{ padding: "10px 12px", color: m.profit >= 0 ? t.success : t.danger }}>{m.profit.toLocaleString()} EGP</td>
                            <td style={{ padding: "10px 12px", fontSize: t.fs.xs, color: t.textMuted }}>
                              {m.commissionRate || 0}{m.commissionBase === "fixed" ? " EGP" : "%"} {m.commissionBase || "rev"}
                            </td>
                            <td style={{ padding: "10px 12px", fontWeight: 800, color: t.danger, fontSize: t.fs.md }}>{m.commission.toLocaleString()} EGP</td>
                            <td style={{ padding: "10px 12px" }}>
                              {isAdmin && m.phone && (
                                <a
                                  href={waLink(m.phone, "Hi " + m.name + ",\n\nYour commission report for *" + commissionPeriod + "*:\n\n📊 Sales: " + m.salesCount + "\n💰 Revenue: " + m.revenue.toLocaleString() + " EGP\n🎯 Due: *" + m.commission.toLocaleString() + " EGP*\n\n_ProSkill Team_")}
                                  target="_blank"
                                  rel="noreferrer"
                                  style={{ ...t.btnWA, padding: "4px 10px", fontSize: t.fs.xs }}
                                >📱 WA</a>
                              )}
                            </td>
                          </tr>
                        ))}
                        {isAdmin && (
                          <tr style={{ background: t.cardBg2, borderTop: "2px solid " + t.primary }}>
                            <td colSpan={2} style={{ padding: "12px", fontWeight: 800, fontSize: t.fs.md }}>TOTAL</td>
                            <td style={{ padding: "12px", fontWeight: 800 }}>{commissionReport.reduce((s, m) => s + m.salesCount, 0)}</td>
                            <td style={{ padding: "12px", fontWeight: 800, color: t.success }}>{commissionReport.reduce((s, m) => s + m.revenue, 0).toLocaleString()} EGP</td>
                            <td style={{ padding: "12px", fontWeight: 800, color: t.success }}>{commissionReport.reduce((s, m) => s + m.profit, 0).toLocaleString()} EGP</td>
                            <td style={{ padding: "12px" }}>—</td>
                            <td style={{ padding: "12px", fontWeight: 800, color: t.danger, fontSize: t.fs.lg }}>{totalCommissions.toLocaleString()} EGP</td>
                            <td></td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* ═══ Per-transaction breakdown (admin/member with viewCommissionAll) ═══ */}
                {!isMobile && commissionReport.some(m => m.sales.length > 0) && (
                  <div style={{ ...t.card, marginTop: 14 }}>
                    <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>
                      📋 Transactions Breakdown ({commissionPeriod})
                    </h3>
                    {commissionReport.map(m => m.sales.length > 0 && (
                      <div key={m.id} style={{ marginBottom: 18 }}>
                        <div style={{
                          display: "flex", justifyContent: "space-between", alignItems: "center",
                          padding: "8px 12px", background: t.cardBg2, borderRadius: 8, marginBottom: 6,
                        }}>
                          <strong style={{ fontSize: t.fs.sm }}>👤 {m.name}</strong>
                          <span style={{ fontSize: t.fs.sm, color: t.textMuted }}>
                            {m.sales.length} transaction{m.sales.length !== 1 ? "s" : ""} · 
                            <strong style={{ color: t.danger, marginLeft: 6 }}>{m.commission.toLocaleString()} EGP</strong>
                          </span>
                        </div>
                        <div style={{ overflowX: "auto" }}>
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: t.fs.sm, minWidth: 700 }}>
                            <thead>
                              <tr style={{ borderBottom: "1px solid " + t.border }}>
                                {["Date", "Customer", "Service", "Gross", "Refund", "Net", "Commission"].map(h => (
                                  <th key={h} style={{ padding: "8px", textAlign: "left", fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>{h}</th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {[...m.sales].sort((a, b) => (b.soldDate || "").localeCompare(a.soldDate || "")).map(s => {
                                const gross = s.priceEGP || s.price || 0;
                                const ref = s.refunded ? (s.refundAmount || 0) : 0;
                                const net = Math.max(0, gross - ref);
                                const cost = s.costEGP || s.costPrice || 0;
                                const rate = m.commissionRate || 0;
                                const base = m.commissionBase || "revenue";
                                let txComm = 0;
                                if (base === "revenue") txComm = Math.round(net * rate / 100);
                                else if (base === "profit") txComm = Math.round((net - cost) * rate / 100);
                                else if (base === "fixed" && !(s.refunded && s.refundType === "full")) txComm = rate;
                                return (
                                  <tr
                                    key={s.id}
                                    onClick={() => setSelSale(s)}
                                    style={{ borderBottom: "1px solid " + t.border, cursor: "pointer" }}
                                  >
                                    <td style={{ padding: "8px" }}>{s.soldDate}</td>
                                    <td style={{ padding: "8px", fontWeight: 600 }}>{s.customer}</td>
                                    <td style={{ padding: "8px" }}>{svcIcon(s.service)} {s.service}</td>
                                    <td style={{ padding: "8px", color: t.success }}>{gross} {s.currency || "EGP"}</td>
                                    <td style={{ padding: "8px", color: ref > 0 ? t.warning : t.textMuted }}>
                                      {ref > 0 ? "−" + ref : "—"}
                                    </td>
                                    <td style={{ padding: "8px", fontWeight: 600 }}>{net}</td>
                                    <td style={{ padding: "8px", fontWeight: 800, color: txComm > 0 ? t.danger : t.textMuted }}>
                                      {txComm > 0 ? "+" + txComm : "—"}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {isAdmin && (
                  <div style={{ ...t.card, marginTop: 14, padding: 14, background: t.dark ? "#0f172a" : "#fffbeb", borderLeft: "3px solid " + t.warning }}>
                    <p style={{ margin: 0, fontSize: t.fs.sm, color: t.textMuted }}>
                      💡 <strong>Tip:</strong> Click "📱 WA" to message each team member their commission summary. Export to PDF at month-end for your records.
                    </p>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             🏪 SUPPLIERS TAB — debit/credit ledger
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "suppliers" && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>🏪 Suppliers Ledger</h2>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <ExportMenu
                  theme={t}
                  onCsv={() => exportCSV(suppliers.map(e => ({
                    Date: e.date, Supplier: e.supplier, Service: e.service,
                    Type: e.type, Amount: e.amount, Currency: e.currency || "EGP",
                    Note: e.note || "", Done: e.done ? "Yes" : "No",
                    "Created By": e.createdBy || "",
                  })), "suppliers_" + todayStr() + ".csv")}
                  onXlsx={() => exportExcel(suppliers.map(e => ({
                    Date: e.date, Supplier: e.supplier, Service: e.service,
                    Type: e.type, Amount: e.amount, Currency: e.currency || "EGP",
                    Note: e.note || "", Done: e.done ? "Yes" : "No",
                    CreatedBy: e.createdBy || "",
                  })), "suppliers_" + todayStr() + ".xls", "Suppliers")}
                  onPdf={() => exportPDF("Suppliers Ledger", suppliers.map(e => ({
                    Date: e.date, Supplier: e.supplier, Service: e.service,
                    Type: e.type === "debit" ? "− Debit" : "+ Credit",
                    Amount: e.amount + " " + (e.currency || "EGP"),
                    Status: e.done ? "✓ Done" : "⏳ Pending",
                  })), "suppliers_" + todayStr() + ".pdf")}
                />
                {(isAdmin || can("manageSuppliers")) && (
                  <button onClick={() => setNewSupplier({ supplier: "", service: "", type: "debit", amount: "", currency: "EGP", note: "", done: false, date: todayStr() })} style={t.btnPrimary}>+ New Entry</button>
                )}
              </div>
            </div>

            {/* Summary cards */}
            {suppliers.length > 0 && (() => {
              const totDebit = suppliers.reduce((s, e) => s + (e.type === "debit" ? Number(e.amount) || 0 : 0), 0);
              const totCredit = suppliers.reduce((s, e) => s + (e.type === "credit" ? Number(e.amount) || 0 : 0), 0);
              const balance = totCredit - totDebit;
              const pending = suppliers.filter(e => !e.done).length;
              return (
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, 1fr)", gap: t.sp.md, marginBottom: 14 }}>
                  <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid " + t.danger }}>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>− DEBIT (OWED)</div>
                    <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.danger }}>{totDebit.toLocaleString()}</div>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>EGP</div>
                  </div>
                  <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid " + t.success }}>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>+ CREDIT (PAID)</div>
                    <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.success }}>{totCredit.toLocaleString()}</div>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>EGP</div>
                  </div>
                  <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid " + (balance >= 0 ? t.success : t.danger) }}>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>BALANCE</div>
                    <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: balance >= 0 ? t.success : t.danger }}>
                      {balance >= 0 ? "+" : ""}{balance.toLocaleString()}
                    </div>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>EGP</div>
                  </div>
                  <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid " + t.warning }}>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>⏳ PENDING</div>
                    <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: t.warning }}>{pending}</div>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>not done</div>
                  </div>
                </div>
              );
            })()}

            {/* Filters */}
            <div style={{ ...t.card, marginBottom: 14, padding: 12 }}>
              <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "2fr 1fr 1fr 1fr", gap: 8, marginBottom: 8 }}>
                <input
                  placeholder="🔍 Search supplier, service, note..."
                  value={supSearch}
                  onChange={e => setSupSearch(e.target.value)}
                  style={t.input}
                />
                <select value={supFilter} onChange={e => setSupFilter(e.target.value)} style={t.input}>
                  <option value="all">All entries</option>
                  <option value="pending">⏳ Pending</option>
                  <option value="done">✓ Done</option>
                  <option value="debit">− Debit only</option>
                  <option value="credit">+ Credit only</option>
                </select>
                <select value={supSupplierFilter} onChange={e => setSupSupplierFilter(e.target.value)} style={t.input}>
                  <option value="all">All Suppliers</option>
                  {[...new Set(suppliers.map(e => e.supplier).filter(Boolean))].map(s => <option key={s} value={s}>{s}</option>)}
                </select>
                {(supSearch || supFilter !== "all" || supSupplierFilter !== "all" || supDateFrom || supDateTo) && (
                  <button onClick={() => { setSupSearch(""); setSupFilter("all"); setSupSupplierFilter("all"); setSupDateFrom(""); setSupDateTo(""); }} style={t.btnGhost}>✕ Clear</button>
                )}
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <div>
                  <label style={t.label}>From</label>
                  <input type="date" value={supDateFrom} onChange={e => setSupDateFrom(e.target.value)} style={t.input} />
                </div>
                <div>
                  <label style={t.label}>To</label>
                  <input type="date" value={supDateTo} onChange={e => setSupDateTo(e.target.value)} style={t.input} />
                </div>
              </div>
            </div>

            {/* Filtered list */}
            {(() => {
              const filtered = suppliers.filter(e => {
                if (supSearch) {
                  const s = supSearch.toLowerCase();
                  if (!(e.supplier || "").toLowerCase().includes(s)
                    && !(e.service || "").toLowerCase().includes(s)
                    && !(e.note || "").toLowerCase().includes(s)) return false;
                }
                if (supFilter === "pending" && e.done) return false;
                if (supFilter === "done" && !e.done) return false;
                if (supFilter === "debit" && e.type !== "debit") return false;
                if (supFilter === "credit" && e.type !== "credit") return false;
                if (supSupplierFilter !== "all" && e.supplier !== supSupplierFilter) return false;
                if (supDateFrom && (e.date || "") < supDateFrom) return false;
                if (supDateTo && (e.date || "") > supDateTo) return false;
                return true;
              });
              if (suppliers.length === 0) {
                return (
                  <div style={{ ...t.card, padding: 30, textAlign: "center", color: t.textMuted }}>
                    <div style={{ fontSize: 40, marginBottom: 10 }}>🏪</div>
                    <p style={{ margin: "0 0 6px", fontSize: t.fs.base }}>No supplier entries yet.</p>
                    <p style={{ margin: 0, fontSize: t.fs.sm }}>Click "+ New Entry" to record debit or credit transactions.</p>
                  </div>
                );
              }
              if (filtered.length === 0) {
                return (
                  <div style={{ ...t.card, padding: 30, textAlign: "center", color: t.textMuted }}>
                    <p style={{ margin: 0 }}>No entries match your filters.</p>
                  </div>
                );
              }
              if (isMobile) {
                return filtered.map(e => (
                  <div key={e.id} style={{
                    ...t.card, marginBottom: 10, padding: 12,
                    borderLeft: "4px solid " + (e.type === "debit" ? t.danger : t.success),
                    opacity: e.done ? 0.7 : 1,
                  }}>
                    <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6, gap: 8 }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <strong>{e.supplier}</strong>
                        <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>{e.service}</div>
                      </div>
                      <div style={{ textAlign: "right" }}>
                        <div style={{ fontSize: t.fs.md, fontWeight: 800, color: e.type === "debit" ? t.danger : t.success }}>
                          {e.type === "debit" ? "−" : "+"}{Number(e.amount).toLocaleString()} {e.currency || "EGP"}
                        </div>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{e.date}</div>
                      </div>
                    </div>
                    {e.note && <div style={{ fontSize: t.fs.sm, color: t.textMuted, marginBottom: 8 }}>📝 {e.note}</div>}
                    <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                      <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", fontSize: t.fs.sm }}>
                        <input
                          type="checkbox"
                          checked={!!e.done}
                          onChange={() => toggleSupplierDone(e.id)}
                          style={{ width: 18, height: 18, accentColor: t.success }}
                          disabled={!isAdmin && !can("manageSuppliers")}
                        />
                        {e.done ? "✓ Done" : "Mark done"}
                      </label>
                      {(isAdmin || can("manageSuppliers")) && (
                        <>
                          <button onClick={() => setEditSupplier({ ...e })} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, marginLeft: "auto" }}>✎ Edit</button>
                          <button onClick={() => deleteSupplierEntry(e.id)} style={{ ...t.btnDanger, padding: "4px 10px", fontSize: t.fs.xs }}>🗑</button>
                        </>
                      )}
                    </div>
                  </div>
                ));
              }
              return (
                <div style={{ ...t.card, padding: 0, overflow: "hidden" }}>
                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 800, fontSize: t.fs.sm }}>
                      <thead>
                        <tr style={{ background: t.cardBg2 }}>
                          {["Date", "Supplier", "Service", "Type", "Amount", "Note", "Done", "Actions"].map(h => (
                            <th key={h} style={{ padding: "10px 12px", textAlign: "left", fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {filtered.map(e => (
                          <tr key={e.id} style={{ borderBottom: "1px solid " + t.border, opacity: e.done ? 0.6 : 1 }}>
                            <td style={{ padding: "10px 12px" }}>{e.date}</td>
                            <td style={{ padding: "10px 12px", fontWeight: 700 }}>{e.supplier}</td>
                            <td style={{ padding: "10px 12px" }}>{e.service}</td>
                            <td style={{ padding: "10px 12px" }}>
                              <span style={{
                                padding: "2px 8px", borderRadius: 12, fontSize: t.fs.xs, fontWeight: 700,
                                background: (e.type === "debit" ? t.danger : t.success) + "22",
                                color: e.type === "debit" ? t.danger : t.success,
                              }}>
                                {e.type === "debit" ? "− Debit" : "+ Credit"}
                              </span>
                            </td>
                            <td style={{ padding: "10px 12px", fontWeight: 800, color: e.type === "debit" ? t.danger : t.success }}>
                              {e.type === "debit" ? "−" : "+"}{Number(e.amount).toLocaleString()} {e.currency || "EGP"}
                            </td>
                            <td style={{ padding: "10px 12px", color: t.textMuted, maxWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{e.note || "—"}</td>
                            <td style={{ padding: "10px 12px" }}>
                              <input
                                type="checkbox"
                                checked={!!e.done}
                                onChange={() => toggleSupplierDone(e.id)}
                                style={{ width: 18, height: 18, accentColor: t.success, cursor: "pointer" }}
                                disabled={!isAdmin && !can("manageSuppliers")}
                              />
                            </td>
                            <td style={{ padding: "10px 12px" }}>
                              {(isAdmin || can("manageSuppliers")) && (
                                <div style={{ display: "flex", gap: 4 }}>
                                  <button onClick={() => setEditSupplier({ ...e })} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}>✎</button>
                                  <button onClick={() => deleteSupplierEntry(e.id)} style={{ ...t.btnDanger, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}>🗑</button>
                                </div>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })()}
          </div>
        )}

        {/* New supplier modal */}
        {/* ═══ Adobe Account Add Modal ═══ */}
        {newAdobeAccount && (
          <div onClick={() => setNewAdobeAccount(null)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 999, padding: isMobile ? 0 : 20 }}>
            <div onClick={e => e.stopPropagation()} style={{
              background: t.cardBg, color: t.text,
              width: "100%", maxWidth: isMobile ? "100%" : 480,
              maxHeight: isMobile ? "100vh" : "85vh",
              height: isMobile ? "100vh" : "auto", overflow: "auto",
              borderRadius: isMobile ? 0 : 14, padding: isMobile ? 20 : 24,
            }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                {isMobile && <button onClick={() => setNewAdobeAccount(null)} style={{ ...t.btnGhost, padding: "10px 14px", fontWeight: 700 }}>← Back</button>}
                <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1 }}>🎯 New Adobe Account</h3>
                {!isMobile && <span onClick={() => setNewAdobeAccount(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted }}>✕</span>}
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Adobe Email *</label>
                <input value={newAdobeAccount.email} onChange={e => setNewAdobeAccount(p => ({ ...p, email: e.target.value }))} placeholder="example@outlook.com" style={t.input} />
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Email Password</label>
                <input value={newAdobeAccount.passEmail} onChange={e => setNewAdobeAccount(p => ({ ...p, passEmail: e.target.value }))} style={t.input} />
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Adobe Password</label>
                <input value={newAdobeAccount.passAdobe} onChange={e => setNewAdobeAccount(p => ({ ...p, passAdobe: e.target.value }))} style={t.input} />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 10 }}>
                <div>
                  <label style={t.label}>📅 Account Start (you bought it)</label>
                  <input type="date" value={newAdobeAccount.accountStartDate || ""} onChange={e => setNewAdobeAccount(p => ({ ...p, accountStartDate: e.target.value }))} style={t.input} />
                </div>
                <div>
                  <label style={t.label}>⏳ Account End (supplier expiry)</label>
                  <input type="date" value={newAdobeAccount.accountEndDate || ""} onChange={e => setNewAdobeAccount(p => ({ ...p, accountEndDate: e.target.value }))} style={t.input} />
                </div>
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Source / Supplier</label>
                <input value={newAdobeAccount.source} onChange={e => setNewAdobeAccount(p => ({ ...p, source: e.target.value }))} placeholder="Where you got it from" style={t.input} />
              </div>
              <div style={{ marginBottom: 14 }}>
                <label style={t.label}>Note</label>
                <textarea value={newAdobeAccount.note} onChange={e => setNewAdobeAccount(p => ({ ...p, note: e.target.value }))} rows={3} style={{ ...t.input, fontFamily: "inherit", resize: "vertical" }} />
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, cursor: "pointer" }}>
                <input type="checkbox" checked={!!newAdobeAccount.banned} onChange={e => setNewAdobeAccount(p => ({ ...p, banned: e.target.checked }))} style={{ width: 20, height: 20, accentColor: t.danger }} />
                <span>🚫 Account is banned / inactive</span>
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={() => setNewAdobeAccount(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                <button onClick={() => { addAdobeAccount(newAdobeAccount); setNewAdobeAccount(null); }} style={{ ...t.btnPrimary, flex: 2 }}>💾 Save</button>
              </div>
            </div>
          </div>
        )}

        {/* ═══ Adobe Account Edit Modal ═══ */}
        {editAdobeAccount && (
          <div onClick={() => setEditAdobeAccount(null)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 999, padding: isMobile ? 0 : 20 }}>
            <div onClick={e => e.stopPropagation()} style={{
              background: t.cardBg, color: t.text,
              width: "100%", maxWidth: isMobile ? "100%" : 480,
              maxHeight: isMobile ? "100vh" : "85vh",
              height: isMobile ? "100vh" : "auto", overflow: "auto",
              borderRadius: isMobile ? 0 : 14, padding: isMobile ? 20 : 24,
            }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                {isMobile && <button onClick={() => setEditAdobeAccount(null)} style={{ ...t.btnGhost, padding: "10px 14px", fontWeight: 700 }}>← Back</button>}
                <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1 }}>✏️ Edit Adobe Account</h3>
                {!isMobile && <span onClick={() => setEditAdobeAccount(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted }}>✕</span>}
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Email *</label>
                <input value={editAdobeAccount.email} onChange={e => setEditAdobeAccount(p => ({ ...p, email: e.target.value }))} style={t.input} />
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Email Password</label>
                <input value={editAdobeAccount.passEmail || ""} onChange={e => setEditAdobeAccount(p => ({ ...p, passEmail: e.target.value }))} style={t.input} />
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Adobe Password</label>
                <input value={editAdobeAccount.passAdobe || ""} onChange={e => setEditAdobeAccount(p => ({ ...p, passAdobe: e.target.value }))} style={t.input} />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 10 }}>
                <div>
                  <label style={t.label}>📅 Account Start</label>
                  <input type="date" value={editAdobeAccount.accountStartDate || ""} onChange={e => setEditAdobeAccount(p => ({ ...p, accountStartDate: e.target.value }))} style={t.input} />
                </div>
                <div>
                  <label style={t.label}>⏳ Account End</label>
                  <input type="date" value={editAdobeAccount.accountEndDate || ""} onChange={e => setEditAdobeAccount(p => ({ ...p, accountEndDate: e.target.value }))} style={t.input} />
                </div>
              </div>
              {editAdobeAccount.accountEndDate && (() => {
                const d = daysLeft(editAdobeAccount.accountEndDate);
                return (
                  <div style={{
                    background: d < 0 ? (t.dark ? "#450a0a" : "#fef2f2") : d <= 30 ? (t.dark ? "#3f2510" : "#fff7ed") : t.cardBg2,
                    padding: 8, borderRadius: 6, marginBottom: 10, fontSize: t.fs.xs,
                    color: d < 0 ? t.danger : d <= 30 ? "#f97316" : t.textMuted,
                  }}>
                    {d < 0 ? "🔴 Account expired " + Math.abs(d) + " days ago — extend with supplier!" :
                     d <= 7 ? "🟠 Account expires in " + d + " days — extend soon" :
                     d <= 30 ? "🟡 Account expires in " + d + " days" :
                     "🟢 Account active for " + d + " more days"}
                  </div>
                );
              })()}
              {/* Quick extend buttons */}
              <div style={{ display: "flex", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
                <span style={{ fontSize: t.fs.xs, color: t.textMuted, alignSelf: "center" }}>⚡ Quick extend:</span>
                {[1, 3, 6, 12].map(m => (
                  <button
                    key={m}
                    onClick={() => {
                      const base = editAdobeAccount.accountEndDate || todayStr();
                      const newEnd = addMonths(base, m);
                      setEditAdobeAccount(p => ({ ...p, accountEndDate: newEnd }));
                    }}
                    style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}
                  >+{m}m</button>
                ))}
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Source</label>
                <input value={editAdobeAccount.source || ""} onChange={e => setEditAdobeAccount(p => ({ ...p, source: e.target.value }))} style={t.input} />
              </div>
              <div style={{ marginBottom: 14 }}>
                <label style={t.label}>Note</label>
                <textarea value={editAdobeAccount.note || ""} onChange={e => setEditAdobeAccount(p => ({ ...p, note: e.target.value }))} rows={3} style={{ ...t.input, fontFamily: "inherit", resize: "vertical" }} />
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, cursor: "pointer" }}>
                <input type="checkbox" checked={!!editAdobeAccount.banned} onChange={e => setEditAdobeAccount(p => ({ ...p, banned: e.target.checked }))} style={{ width: 20, height: 20, accentColor: t.danger }} />
                <span>🚫 Account is banned / inactive</span>
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={() => setEditAdobeAccount(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                <button onClick={() => { updateAdobeAccount(editAdobeAccount.id, editAdobeAccount); setEditAdobeAccount(null); }} style={{ ...t.btnPrimary, flex: 2 }}>💾 Save</button>
              </div>
            </div>
          </div>
        )}

        {/* ═══ Adobe Import Modal ═══ */}
        {showAdobeImport && (
          <AdobeImportModal
            theme={t}
            isMobile={isMobile}
            onClose={() => setShowAdobeImport(false)}
            onImport={(rows, mode) => {
              const res = importAdobeFromExcel(rows, mode);
              setShowAdobeImport(false);
              alert("✅ Import complete!\n\n" + res.addedAccs + " new accounts\n" + (res.updatedAccs || 0) + " updated\n" + res.addedRentals + " rentals" + (res.replacedRentals ? " (" + res.replacedRentals + " refreshed)" : "") + "\n" + res.skipped + " skipped");
            }}
          />
        )}

        {newSupplier && (
          <div onClick={() => setNewSupplier(null)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 999, padding: isMobile ? 0 : 20 }}>
            <div onClick={e => e.stopPropagation()} style={{
              background: t.cardBg, color: t.text,
              width: "100%", maxWidth: isMobile ? "100%" : 480,
              maxHeight: isMobile ? "100vh" : "85vh",
              height: isMobile ? "100vh" : "auto", overflow: "auto",
              borderRadius: isMobile ? 0 : 14, padding: isMobile ? 20 : 24,
            }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                {isMobile && <button onClick={() => setNewSupplier(null)} style={{ ...t.btnGhost, padding: "10px 14px", fontSize: t.fs.base, fontWeight: 700 }}>← Back</button>}
                <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1 }}>🏪 New Supplier Entry</h3>
                {!isMobile && <span onClick={() => setNewSupplier(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted }}>✕</span>}
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Supplier Name *</label>
                <input value={newSupplier.supplier} onChange={e => setNewSupplier(p => ({ ...p, supplier: e.target.value }))} placeholder="e.g. Adobe Co." style={t.input} />
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Service Name *</label>
                <input value={newSupplier.service} onChange={e => setNewSupplier(p => ({ ...p, service: e.target.value }))} placeholder="e.g. Adobe CC 12mo" style={t.input} list="svc-suggestions" />
                <datalist id="svc-suggestions">
                  {svcNames.map(s => <option key={s} value={s} />)}
                </datalist>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8, marginBottom: 10 }}>
                <div>
                  <label style={t.label}>Type *</label>
                  <select value={newSupplier.type} onChange={e => setNewSupplier(p => ({ ...p, type: e.target.value }))} style={t.input}>
                    <option value="debit">− Debit (we owe)</option>
                    <option value="credit">+ Credit (we paid)</option>
                  </select>
                </div>
                <div>
                  <label style={t.label}>Amount *</label>
                  <input type="number" value={newSupplier.amount} onChange={e => setNewSupplier(p => ({ ...p, amount: e.target.value }))} style={t.input} />
                </div>
                <div>
                  <label style={t.label}>Currency</label>
                  <select value={newSupplier.currency} onChange={e => setNewSupplier(p => ({ ...p, currency: e.target.value }))} style={t.input}>
                    <option value="EGP">EGP</option>
                    <option value="USD">USD</option>
                    <option value="EUR">EUR</option>
                  </select>
                </div>
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Date</label>
                <input type="date" value={newSupplier.date} onChange={e => setNewSupplier(p => ({ ...p, date: e.target.value }))} style={t.input} />
              </div>
              <div style={{ marginBottom: 14 }}>
                <label style={t.label}>Note</label>
                <textarea value={newSupplier.note} onChange={e => setNewSupplier(p => ({ ...p, note: e.target.value }))} placeholder="Optional note..." rows={3} style={{ ...t.input, fontFamily: "inherit", resize: "vertical" }} />
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, cursor: "pointer" }}>
                <input type="checkbox" checked={!!newSupplier.done} onChange={e => setNewSupplier(p => ({ ...p, done: e.target.checked }))} style={{ width: 20, height: 20, accentColor: t.success }} />
                <span>Mark as done immediately</span>
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={() => setNewSupplier(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                <button onClick={() => { addSupplierEntry(newSupplier); setNewSupplier(null); }} style={{ ...t.btnPrimary, flex: 2 }}>💾 Save Entry</button>
              </div>
            </div>
          </div>
        )}

        {/* Edit supplier modal */}
        {editSupplier && (
          <div onClick={() => setEditSupplier(null)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 999, padding: isMobile ? 0 : 20 }}>
            <div onClick={e => e.stopPropagation()} style={{
              background: t.cardBg, color: t.text,
              width: "100%", maxWidth: isMobile ? "100%" : 480,
              maxHeight: isMobile ? "100vh" : "85vh",
              height: isMobile ? "100vh" : "auto", overflow: "auto",
              borderRadius: isMobile ? 0 : 14, padding: isMobile ? 20 : 24,
            }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                {isMobile && <button onClick={() => setEditSupplier(null)} style={{ ...t.btnGhost, padding: "10px 14px", fontSize: t.fs.base, fontWeight: 700 }}>← Back</button>}
                <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1 }}>✏️ Edit Supplier Entry</h3>
                {!isMobile && <span onClick={() => setEditSupplier(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted }}>✕</span>}
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Supplier Name *</label>
                <input value={editSupplier.supplier} onChange={e => setEditSupplier(p => ({ ...p, supplier: e.target.value }))} style={t.input} />
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Service Name *</label>
                <input value={editSupplier.service} onChange={e => setEditSupplier(p => ({ ...p, service: e.target.value }))} style={t.input} />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8, marginBottom: 10 }}>
                <div>
                  <label style={t.label}>Type</label>
                  <select value={editSupplier.type} onChange={e => setEditSupplier(p => ({ ...p, type: e.target.value }))} style={t.input}>
                    <option value="debit">− Debit</option>
                    <option value="credit">+ Credit</option>
                  </select>
                </div>
                <div>
                  <label style={t.label}>Amount</label>
                  <input type="number" value={editSupplier.amount} onChange={e => setEditSupplier(p => ({ ...p, amount: e.target.value }))} style={t.input} />
                </div>
                <div>
                  <label style={t.label}>Currency</label>
                  <select value={editSupplier.currency} onChange={e => setEditSupplier(p => ({ ...p, currency: e.target.value }))} style={t.input}>
                    <option value="EGP">EGP</option>
                    <option value="USD">USD</option>
                    <option value="EUR">EUR</option>
                  </select>
                </div>
              </div>
              <div style={{ marginBottom: 10 }}>
                <label style={t.label}>Date</label>
                <input type="date" value={editSupplier.date} onChange={e => setEditSupplier(p => ({ ...p, date: e.target.value }))} style={t.input} />
              </div>
              <div style={{ marginBottom: 14 }}>
                <label style={t.label}>Note</label>
                <textarea value={editSupplier.note || ""} onChange={e => setEditSupplier(p => ({ ...p, note: e.target.value }))} rows={3} style={{ ...t.input, fontFamily: "inherit", resize: "vertical" }} />
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, cursor: "pointer" }}>
                <input type="checkbox" checked={!!editSupplier.done} onChange={e => setEditSupplier(p => ({ ...p, done: e.target.checked }))} style={{ width: 20, height: 20, accentColor: t.success }} />
                <span>Mark as done</span>
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={() => setEditSupplier(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                <button onClick={() => { updateSupplierEntry(editSupplier.id, editSupplier); setEditSupplier(null); }} style={{ ...t.btnPrimary, flex: 2 }}>💾 Save Changes</button>
              </div>
            </div>
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             🧾 EXPENSES TAB (admin only)
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "expenses" && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>🧾 Expenses</h2>
              <div style={{ display: "flex", gap: 8 }}>
                <ExportMenu
                  theme={t}
                  onCsv={() => exportCSV(expenses.map(e => ({
                    Date: e.date, Category: e.category, Amount: e.amount, Note: e.note || "",
                  })), "expenses_" + todayStr() + ".csv")}
                  onXlsx={() => exportExcel(expenses.map(e => ({
                    Date: e.date, Category: e.category, Amount: e.amount, Note: e.note || "",
                  })), "expenses_" + todayStr() + ".xls", "Expenses")}
                  onPdf={() => exportPDF("Expenses Report", expenses.map(e => ({
                    Date: e.date, Category: e.category,
                    Amount: e.amount + " EGP", Note: e.note || "—",
                  })), "expenses_" + todayStr() + ".pdf")}
                />
                <button onClick={() => setNewExp({ category: EXPENSE_CATEGORIES[0], amount: 0, date: todayStr(), note: "" })} style={t.btnPrimary}>+ Expense</button>
              </div>
            </div>

            {/* Summary cards */}
            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "1fr" : "repeat(3, 1fr)",
              gap: t.sp.md,
              marginBottom: 14,
            }}>
              <div style={{ ...t.card, borderTop: "3px solid " + t.warning }}>
                <p style={{ margin: 0, fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>This Month</p>
                <p style={{ margin: "6px 0 0", fontSize: t.fs.xxl, fontWeight: 900, color: t.warning, lineHeight: 1.1 }}>{monthExpsTotal.toLocaleString()} EGP</p>
              </div>
              <div style={{ ...t.card, borderTop: "3px solid " + t.danger }}>
                <p style={{ margin: 0, fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>Total Expenses</p>
                <p style={{ margin: "6px 0 0", fontSize: t.fs.xxl, fontWeight: 900, color: t.danger, lineHeight: 1.1 }}>{totalExpsAll.toLocaleString()} EGP</p>
              </div>
              <div style={{ ...t.card, borderTop: "3px solid " + (netProfit >= 0 ? t.success : t.danger) }}>
                <p style={{ margin: 0, fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>Net Profit</p>
                <p style={{ margin: "6px 0 0", fontSize: t.fs.xxl, fontWeight: 900, color: netProfit >= 0 ? t.success : t.danger, lineHeight: 1.1 }}>{netProfit.toLocaleString()} EGP</p>
              </div>
            </div>

            {/* New expense form */}
            {newExp && (
              <div style={{ ...t.card, marginBottom: 14, border: "2px solid " + t.primary }}>
                <h3 style={{ margin: "0 0 10px", fontSize: t.fs.md, fontWeight: 700 }}>➕ New Expense</h3>
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "1fr 1fr 1fr 2fr", gap: 10, marginBottom: 10 }}>
                  <div>
                    <label style={t.label}>Category</label>
                    <select value={newExp.category} onChange={e => setNewExp(p => ({ ...p, category: e.target.value }))} style={t.input}>
                      {EXPENSE_CATEGORIES.map(c => <option key={c}>{c}</option>)}
                    </select>
                  </div>
                  <div>
                    <label style={t.label}>Amount (EGP)</label>
                    <input type="number" value={newExp.amount} onChange={e => setNewExp(p => ({ ...p, amount: +e.target.value }))} style={t.input} />
                  </div>
                  <div>
                    <label style={t.label}>Date</label>
                    <input type="date" value={newExp.date} onChange={e => setNewExp(p => ({ ...p, date: e.target.value }))} style={t.input} />
                  </div>
                  <div style={{ gridColumn: isMobile ? "1 / -1" : "auto" }}>
                    <label style={t.label}>Note</label>
                    <input value={newExp.note} onChange={e => setNewExp(p => ({ ...p, note: e.target.value }))} style={t.input} />
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => setNewExp(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                  <button onClick={addExpense} style={{ ...t.btnPrimary, flex: 1 }}>💾 Add Expense</button>
                </div>
              </div>
            )}

            {/* Expense list */}
            {expenses.length === 0 ? (
              <div style={{ ...t.card, padding: 30, textAlign: "center", color: t.textMuted }}>
                <div style={{ fontSize: 40, marginBottom: 10 }}>🧾</div>
                <p style={{ margin: 0, fontSize: t.fs.base }}>No expenses recorded yet.</p>
              </div>
            ) : isMobile ? (
              /* Mobile cards */
              <div>
                {expenses.map(e => (
                  <div key={e.id} style={{ ...t.card, marginBottom: 8, borderLeft: "4px solid " + t.danger }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: t.fs.md, fontWeight: 700 }}>{e.category}</div>
                        <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>📅 {e.date}</div>
                        {e.note && <div style={{ fontSize: t.fs.sm, color: t.textMuted, marginTop: 4 }}>💬 {e.note}</div>}
                      </div>
                      <div style={{ textAlign: "right", flexShrink: 0 }}>
                        <div style={{ fontSize: t.fs.lg, fontWeight: 800, color: t.danger }}>-{e.amount.toLocaleString()}</div>
                        <button
                          onClick={() => { if (confirm("Delete this expense?")) setExpenses(p => p.filter(x => x.id !== e.id)); }}
                          style={{ ...t.btnDanger, padding: "4px 10px", fontSize: t.fs.xs, marginTop: 4 }}
                        >✕</button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              /* Desktop list */
              <div style={t.card}>
                {expenses.map(e => (
                  <div key={e.id} style={{ padding: "10px 0", borderBottom: "1px solid " + t.border, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <strong>{e.category}</strong> · {e.date}
                      {e.note && <span style={{ color: t.textMuted, marginLeft: 8 }}> · {e.note}</span>}
                    </div>
                    <div style={{ display: "flex", gap: 10, alignItems: "center", flexShrink: 0 }}>
                      <span style={{ fontWeight: 700, color: t.danger, fontSize: t.fs.md }}>-{e.amount.toLocaleString()} EGP</span>
                      <button
                        onClick={() => { if (confirm("Delete this expense?")) setExpenses(p => p.filter(x => x.id !== e.id)); }}
                        style={{ ...t.btnDanger, padding: "4px 10px", fontSize: t.fs.xs }}
                      >✕</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             ⚙️ SERVICES TAB (admin only)
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "services" && (
          <div>
            <h2 style={{ margin: "0 0 14px", fontSize: t.fs.xl, fontWeight: 800 }}>⚙️ Services ({services.length})</h2>

            {/* Add service form */}
            <div style={{ ...t.card, marginBottom: 14, border: "2px solid " + t.primary }}>
              <h3 style={{ margin: "0 0 10px", fontSize: t.fs.md, fontWeight: 700 }}>➕ Add Service</h3>
              <div style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap" }}>
                <div style={{ position: "relative" }}>
                  <label style={t.label}>Icon</label>
                  <div
                    onClick={() => setShowIP(!showIP)}
                    style={{
                      ...t.input,
                      width: isMobile ? 56 : 48,
                      fontSize: 22,
                      textAlign: "center",
                      cursor: "pointer",
                      display: "flex", alignItems: "center", justifyContent: "center",
                    }}
                  >{nSvcI}</div>
                  {showIP && (
                    <div style={{
                      position: "absolute", top: "calc(100% + 4px)", left: 0,
                      zIndex: 50,
                      background: t.cardBg,
                      border: "1px solid " + t.border,
                      borderRadius: 10,
                      padding: 10,
                      width: 280,
                      display: "flex", flexWrap: "wrap", gap: 4,
                      boxShadow: "0 8px 24px rgba(0,0,0,0.15)",
                      maxHeight: 200, overflow: "auto",
                    }}>
                      {ICONS.map(ic => (
                        <span
                          key={ic}
                          onClick={() => { setNSvcI(ic); setShowIP(false); }}
                          style={{
                            fontSize: 18,
                            cursor: "pointer",
                            padding: 6,
                            borderRadius: 6,
                            background: nSvcI === ic ? (t.dark ? "rgba(42,157,143,0.2)" : "#e8f4f2") : "transparent",
                            width: 30, height: 30,
                            display: "flex", alignItems: "center", justifyContent: "center",
                          }}
                        >{ic}</span>
                      ))}
                    </div>
                  )}
                </div>
                <div style={{ flex: 1, minWidth: 180 }}>
                  <label style={t.label}>Service Name</label>
                  <input
                    value={nSvcN}
                    onChange={e => setNSvcN(e.target.value)}
                    placeholder="e.g. Netflix Premium"
                    style={t.input}
                    onKeyDown={e => { if (e.key === "Enter") addService(); }}
                  />
                </div>
                <button onClick={addService} style={t.btnPrimary}>+ Add</button>
              </div>
              {missingStoreServices(services).length > 0 && (
                <button onClick={addStoreServices} style={{ ...t.btnGhost, marginTop: 10 }}>
                  🛒 Add missing store products ({missingStoreServices(services).length})
                </button>
              )}
            </div>

            {/* Services grid */}
            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(auto-fit, minmax(180px, 1fr))",
              gap: t.sp.md,
            }}>
              {services.map(s => {
                const st = stockStatsByProduct[s.name] || { total: 0, avail: 0 };
                const saleCount = sales.filter(a => a.service === s.name).length;
                return (
                  <div key={s.name} style={t.card}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
                      <span style={{ fontSize: 28 }}>{s.icon}</span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <h4 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.name}</h4>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{saleCount} sales</div>
                      </div>
                    </div>
                    {st.total > 0 && (
                      <div style={{ fontSize: t.fs.sm, color: st.avail === 0 ? t.danger : t.success, marginBottom: 8 }}>
                        📦 {st.avail} / {st.total} available
                      </div>
                    )}
                    <button onClick={() => removeService(s.name)} style={{ ...t.btnDanger, width: "100%", padding: "6px 10px", fontSize: t.fs.sm }}>🗑 Delete</button>
                  </div>
                );
              })}
              {services.length === 0 && (
                <div style={{ ...t.card, padding: 30, textAlign: "center", color: t.textMuted, gridColumn: "1 / -1" }}>
                  <div style={{ fontSize: 40, marginBottom: 10 }}>⚙️</div>
                  <p style={{ margin: 0 }}>No services yet. Add one above.</p>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             📈 REPORTS TAB (admin only)
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "reports" && (
          <div>
            <h2 style={{ margin: "0 0 14px", fontSize: t.fs.xl, fontWeight: 800 }}>📈 Reports</h2>

            {/* Sub-tabs */}
            <div style={{ display: "flex", gap: 6, marginBottom: 14, flexWrap: "wrap" }}>
              {[
                { id: "all",       l: "📊 Overview" },
                { id: "sales",     l: "💸 Sales Report" },
                { id: "profit",    l: "💰 Profit" },
                { id: "payment",   l: "💳 Payment Status" },
                { id: "team",      l: "👥 Team" },
                { id: "customers", l: "🏆 Customers (CLV)" },
                { id: "inventory", l: "📦 Inventory" },
                { id: "bi",        l: "🧠 Business Intel" },
                { id: "insights",  l: "💡 Smart Insights" },
                { id: "refunds",   l: "↩️ Refunds" },
                { id: "suppliers", l: "🏪 Suppliers" },
                { id: "adobeTrk",  l: "🎯 Adobe Tracker" },
                { id: "statuses",  l: "🟢 Statuses" },
                { id: "renewals",  l: "🔄 Renewals" },
                { id: "followup",  l: "📞 Follow-ups" },
                { id: "unpaid",    l: "💳 Pending Payment" },
                { id: "pending",   l: "📎 Pending Proofs" },
              ].map(rt => {
                const active = repTab === rt.id;
                return (
                  <button
                    key={rt.id}
                    onClick={() => setRepTab(rt.id)}
                    style={{
                      ...t.btnGhost,
                      padding: isMobile ? "8px 14px" : "6px 12px",
                      fontSize: t.fs.sm,
                      background: active ? t.primary : "transparent",
                      color: active ? "#fff" : t.primary,
                    }}
                  >{rt.l}</button>
                );
              })}
            </div>

            {repTab === "all" && (
              <div>
                <div style={{
                  display: "grid",
                  gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(auto-fit, minmax(150px, 1fr))",
                  gap: t.sp.md,
                  marginBottom: 14,
                }}>
                  {[
                    { l: "Total Sales", v: sales.length, c: t.primaryDark },
                    { l: "Completed", v: allDone.length, c: t.success },
                    { l: "Revenue", v: myStats.tR.toLocaleString() + " EGP", c: t.primary },
                    { l: "Profit", v: myStats.tP.toLocaleString() + " EGP", c: myStats.tP >= 0 ? t.success : t.danger },
                    { l: "Expenses", v: totalExpsAll.toLocaleString() + " EGP", c: t.warning },
                    { l: "Net", v: netProfit.toLocaleString() + " EGP", c: netProfit >= 0 ? t.success : t.danger },
                  ].map((c, i) => (
                    <div key={i} style={{ ...t.card, borderTop: "3px solid " + c.c }}>
                      <p style={{ margin: 0, fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, textTransform: "uppercase" }}>{c.l}</p>
                      <p style={{ margin: "6px 0 0", fontSize: t.fs.xl, fontWeight: 900, color: c.c, lineHeight: 1.1 }}>{c.v}</p>
                    </div>
                  ))}
                </div>
                <div style={t.card}>
                  <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>Year-to-Date Performance</h3>
                  <Chart data={myTime.ytdM} height={isMobile ? 160 : 140} color={t.primaryDark} theme={t} />
                </div>
              </div>
            )}

            {/* ═══ FILTERS BAR for advanced reports (shown for new tabs) ═══ */}
            {["sales", "profit", "payment", "team", "customers", "inventory", "insights", "bi", "refunds", "statuses", "suppliers", "adobeTrk"].includes(repTab) && (
              <div style={{ ...t.card, marginBottom: 14, padding: 12 }}>
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "1fr 1fr 1fr 1fr", gap: 8 }}>
                  <div>
                    <label style={t.label}>From</label>
                    <input type="date" value={repDateFrom} onChange={e => setRepDateFrom(e.target.value)} style={t.input} />
                  </div>
                  <div>
                    <label style={t.label}>To</label>
                    <input type="date" value={repDateTo} onChange={e => setRepDateTo(e.target.value)} style={t.input} />
                  </div>
                  <div>
                    <label style={t.label}>Product</label>
                    <select value={repProduct} onChange={e => setRepProduct(e.target.value)} style={t.input}>
                      <option value="all">All Products</option>
                      {svcNames.map(s => <option key={s} value={s}>{s}</option>)}
                    </select>
                  </div>
                  <div>
                    <label style={t.label}>Sold By</label>
                    <select value={repSoldBy} onChange={e => setRepSoldBy(e.target.value)} style={t.input}>
                      <option value="all">All</option>
                      {team.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                    </select>
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                  <button onClick={() => { setRepDateFrom(""); setRepDateTo(""); setRepProduct("all"); setRepSoldBy("all"); }} style={{ ...t.btnGhost, padding: "4px 12px", fontSize: t.fs.xs }}>✕ Clear Filters</button>
                  {[
                    { l: "Today", days: 0 },
                    { l: "7 days", days: 7 },
                    { l: "30 days", days: 30 },
                    { l: "90 days", days: 90 },
                    { l: "This year", days: -1 },
                  ].map(q => (
                    <button key={q.l} onClick={() => {
                      const now = new Date();
                      if (q.days === -1) {
                        setRepDateFrom(now.getFullYear() + "-01-01");
                      } else if (q.days === 0) {
                        setRepDateFrom(todayStr());
                      } else {
                        const from = new Date(now); from.setDate(from.getDate() - q.days);
                        setRepDateFrom(dateToStr(from));
                      }
                      setRepDateTo(todayStr());
                    }} style={{ ...t.btnGhost, padding: "4px 12px", fontSize: t.fs.xs }}>{q.l}</button>
                  ))}
                </div>
              </div>
            )}

            {/* Helper: compute filtered sales for reports */}
            {(() => {
              // Shared filtered list
              const repFiltered = sales.filter(a => {
                if (repDateFrom && a.soldDate < repDateFrom) return false;
                if (repDateTo && a.soldDate > repDateTo) return false;
                if (repProduct !== "all" && a.service !== repProduct) return false;
                if (repSoldBy !== "all" && String(a.assignedTo) !== String(repSoldBy)) return false;
                return true;
              });
              const repDone = repFiltered.filter(a => a.done);
              // Net of refunds, the same figure the Overview shows.
              const repRev = repDone.reduce((s, a) => s + netRevEGP(a), 0);
              const repCost = repDone.reduce((s, a) => s + (a.costEGP || a.costPrice || 0), 0);
              const repProfit = repRev - repCost;
              // Save in a variable the sub-tabs can read
              window._psRep = { repFiltered, repDone, repRev, repCost, repProfit };
              return null;
            })()}

            {/* ═══ SALES REPORT ═══ */}
            {repTab === "sales" && (() => {
              const { repFiltered, repDone, repRev } = window._psRep || { repFiltered: [], repDone: [], repRev: 0 };
              const aov = repDone.length > 0 ? Math.round(repRev / repDone.length) : 0;
              // Best products
              const byProd = {};
              repDone.forEach(a => {
                const k = a.service || "Unknown";
                if (!byProd[k]) byProd[k] = { count: 0, rev: 0 };
                byProd[k].count++;
                byProd[k].rev += netRevEGP(a);
              });
              const prodList = Object.keys(byProd).map(k => ({ name: k, ...byProd[k] })).sort((a, b) => b.rev - a.rev);
              // Trend (daily)
              const trendDays = {};
              repDone.forEach(a => {
                const d = a.soldDate || "";
                if (!trendDays[d]) trendDays[d] = { count: 0, rev: 0 };
                trendDays[d].count++;
                trendDays[d].rev += netRevEGP(a);
              });
              const trendArr = Object.keys(trendDays).sort().slice(-14).map(d => ({
                label: d.slice(-5), count: trendDays[d].count, rev: trendDays[d].rev,
              }));
              return (
                <div>
                  {/* Header with export */}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 8 }}>
                    <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700 }}>💸 Sales Report ({repDone.length} orders)</h3>
                    {repDone.length > 0 && (
                      <ExportMenu
                        theme={t}
                        onCsv={() => exportCSV(repDone.map(a => ({
                          Date: a.soldDate, Customer: a.customer, Service: a.service,
                          Price: a.price, Currency: a.currency || "EGP",
                          Done: a.done ? "Yes" : "No",
                        })), "sales_report_" + todayStr() + ".csv")}
                        onXlsx={() => exportExcel(repDone.map(a => ({
                          Date: a.soldDate, Customer: a.customer, Service: a.service,
                          Price: a.price, Currency: a.currency || "EGP",
                        })), "sales_report_" + todayStr() + ".xls", "Sales")}
                        onPdf={() => exportPDF("Sales Report", repDone.map(a => ({
                          Date: a.soldDate, Customer: a.customer, Service: a.service,
                          Price: a.price + " " + (a.currency || "EGP"),
                        })), "sales_report_" + todayStr() + ".pdf")}
                      />
                    )}
                  </div>
                  {/* Summary cards */}
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, 1fr)", gap: t.sp.md, marginBottom: 14 }}>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>TOTAL ORDERS</div>
                      <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: t.primary }}>{repDone.length}</div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{repFiltered.length - repDone.length} pending</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>REVENUE</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.success }}>{repRev.toLocaleString()}</div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>EGP</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>AOV</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.warning }}>{aov.toLocaleString()}</div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Avg order value</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>TOP PRODUCT</div>
                      <div style={{ fontSize: t.fs.md, fontWeight: 800, color: t.primary }}>{prodList[0] ? prodList[0].name : "—"}</div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{prodList[0] ? prodList[0].rev.toLocaleString() + " EGP" : "no data"}</div>
                    </div>
                  </div>

                  {/* Best products */}
                  <div style={{ ...t.card, marginBottom: 14 }}>
                    <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>🏆 Best Products</h3>
                    {prodList.length === 0 ? (
                      <p style={{ color: t.textMuted, margin: 0 }}>No data in selected period.</p>
                    ) : prodList.map((p, i) => {
                      const pct = prodList[0].rev > 0 ? Math.round(p.rev / prodList[0].rev * 100) : 0;
                      return (
                        <div key={p.name} style={{ marginBottom: 10 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4, fontSize: t.fs.sm }}>
                            <span style={{ fontWeight: 700 }}>{i === 0 ? "🥇 " : i === 1 ? "🥈 " : i === 2 ? "🥉 " : ""}{p.name}</span>
                            <span style={{ color: t.textMuted }}>{p.count} orders · {p.rev.toLocaleString()} EGP</span>
                          </div>
                          <div style={{ height: 8, background: t.cardBg2, borderRadius: 4, overflow: "hidden" }}>
                            <div style={{ height: "100%", width: pct + "%", background: i === 0 ? t.success : t.primary, transition: "width 0.3s" }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Trend chart */}
                  <div style={t.card}>
                    <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>📈 Daily Trend (last 14 days with sales)</h3>
                    {trendArr.length === 0 ? (
                      <p style={{ color: t.textMuted, margin: 0 }}>No data.</p>
                    ) : (
                      <Chart data={trendArr} height={isMobile ? 160 : 180} color={t.primary} theme={t} />
                    )}
                  </div>
                </div>
              );
            })()}

            {/* ═══ PROFIT REPORT ═══ */}
            {repTab === "profit" && (() => {
              const { repDone, repRev, repCost, repProfit } = window._psRep || { repDone: [], repRev: 0, repCost: 0, repProfit: 0 };
              // Filter expenses by date range
              const repExp = expenses.filter(e => {
                if (repDateFrom && e.date < repDateFrom) return false;
                if (repDateTo && e.date > repDateTo) return false;
                return true;
              }).reduce((s, e) => s + (+e.amount || 0), 0);
              const netProfitRep = repProfit - repExp;
              const margin = repRev > 0 ? Math.round(netProfitRep / repRev * 100) : 0;
              const grossMargin = repRev > 0 ? Math.round(repProfit / repRev * 100) : 0;
              return (
                <div>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, 1fr)", gap: t.sp.md, marginBottom: 14 }}>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>REVENUE</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.success }}>{repRev.toLocaleString()}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>COST OF GOODS</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.warning }}>{repCost.toLocaleString()}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>OPERATING EXPENSES</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.danger }}>{repExp.toLocaleString()}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>NET PROFIT</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: netProfitRep >= 0 ? t.success : t.danger }}>{netProfitRep.toLocaleString()}</div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>margin: {margin}%</div>
                    </div>
                  </div>
                  <div style={t.card}>
                    <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>💰 Profit Breakdown</h3>
                    <div style={{ fontSize: t.fs.sm, lineHeight: 1.9 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid " + t.border }}>
                        <span>Gross Revenue</span>
                        <strong style={{ color: t.success }}>+{repRev.toLocaleString()} EGP</strong>
                      </div>
                      <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid " + t.border }}>
                        <span>Cost of Goods</span>
                        <strong style={{ color: t.warning }}>−{repCost.toLocaleString()} EGP</strong>
                      </div>
                      <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid " + t.border }}>
                        <span>Gross Profit</span>
                        <strong style={{ color: repProfit >= 0 ? t.success : t.danger }}>{repProfit.toLocaleString()} EGP ({grossMargin}%)</strong>
                      </div>
                      <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid " + t.border }}>
                        <span>Operating Expenses</span>
                        <strong style={{ color: t.danger }}>−{repExp.toLocaleString()} EGP</strong>
                      </div>
                      <div style={{ display: "flex", justifyContent: "space-between", padding: "10px 0", fontSize: t.fs.md, fontWeight: 800 }}>
                        <span>Net Profit</span>
                        <strong style={{ color: netProfitRep >= 0 ? t.success : t.danger }}>{netProfitRep.toLocaleString()} EGP ({margin}%)</strong>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* ═══ PAYMENT STATUS REPORT ═══ */}
            {repTab === "payment" && (() => {
              const { repFiltered } = window._psRep || { repFiltered: [] };
              const buckets = {
                none: repFiltered.filter(a => !a.proofStatus || a.proofStatus === "none"),
                claimed: repFiltered.filter(a => a.proofStatus === "claimed" || a.proofStatus === "pending"),
                approved: repFiltered.filter(a => a.proofStatus === "approved"),
                rejected: repFiltered.filter(a => a.proofStatus === "rejected"),
              };
              const sum = (arr) => arr.reduce((s, a) => s + (a.priceEGP || a.price || 0), 0);
              const cfg = [
                { k: "none", l: "Pending Payment", icon: "🔵", color: "#94a3b8", list: buckets.none },
                { k: "claimed", l: "Awaiting Approval", icon: "⏳", color: t.warning, list: buckets.claimed },
                { k: "approved", l: "Approved", icon: "✅", color: t.success, list: buckets.approved },
                { k: "rejected", l: "Rejected", icon: "❌", color: t.danger, list: buckets.rejected },
              ];
              return (
                <div>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, 1fr)", gap: t.sp.md, marginBottom: 14 }}>
                    {cfg.map(c => (
                      <div key={c.k} style={{ ...t.card, borderTop: "3px solid " + c.color, padding: 14 }}>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>{c.icon} {c.l.toUpperCase()}</div>
                        <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: c.color }}>{c.list.length}</div>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{sum(c.list).toLocaleString()} EGP</div>
                      </div>
                    ))}
                  </div>
                  {cfg.map(c => c.list.length > 0 && (
                    <div key={c.k} style={{ ...t.card, marginBottom: 10 }}>
                      <h4 style={{ margin: "0 0 10px", fontSize: t.fs.sm, fontWeight: 700, color: c.color }}>{c.icon} {c.l} ({c.list.length})</h4>
                      {c.list.slice(0, 10).map(a => (
                        <div key={a.id} onClick={() => setSelSale(a)} style={{
                          display: "flex", justifyContent: "space-between", padding: "6px 0",
                          borderBottom: "1px solid " + t.border, cursor: "pointer", fontSize: t.fs.sm,
                        }}>
                          <span>{a.customer} · {a.service}</span>
                          <strong>{a.price} {a.currency || "EGP"}</strong>
                        </div>
                      ))}
                      {c.list.length > 10 && <p style={{ margin: "8px 0 0", fontSize: t.fs.xs, color: t.textMuted }}>... and {c.list.length - 10} more</p>}
                    </div>
                  ))}
                </div>
              );
            })()}

            {/* ═══ TEAM REPORT ═══ */}
            {repTab === "team" && (() => {
              const { repDone } = window._psRep || { repDone: [] };
              const teamStats = team.map(m => {
                const mSales = repDone.filter(a => a.assignedTo === m.id);
                const rev = mSales.reduce((s, a) => s + (a.priceEGP || a.price || 0), 0);
                const cost = mSales.reduce((s, a) => s + (a.costEGP || a.costPrice || 0), 0);
                let commission = 0;
                if (m.commissionBase === "profit") commission = (rev - cost) * (m.commissionRate || 0) / 100;
                else if (m.commissionBase === "fixed") commission = mSales.length * (m.commissionRate || 0);
                else commission = rev * (m.commissionRate || 0) / 100;
                return { ...m, count: mSales.length, rev, cost, commission };
              }).sort((a, b) => b.rev - a.rev);
              const totalRev = teamStats.reduce((s, m) => s + m.rev, 0);
              return (
                <div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 8 }}>
                    <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700 }}>👥 Team Report</h3>
                    {teamStats.length > 0 && (
                      <ExportMenu
                        theme={t}
                        onCsv={() => exportCSV(teamStats.map(m => ({
                          Name: m.name, Role: m.role || "",
                          Orders: m.count, Revenue: m.rev,
                          Cost: m.cost, Commission: Math.round(m.commission),
                        })), "team_report_" + todayStr() + ".csv")}
                        onXlsx={() => exportExcel(teamStats.map(m => ({
                          Name: m.name, Role: m.role || "",
                          Orders: m.count, Revenue: m.rev, Cost: m.cost,
                          Commission: Math.round(m.commission),
                        })), "team_report_" + todayStr() + ".xls", "Team")}
                        onPdf={() => exportPDF("Team Report", teamStats.map(m => ({
                          Name: m.name, Role: m.role || "—",
                          Orders: m.count,
                          Revenue: m.rev.toLocaleString() + " EGP",
                          Commission: Math.round(m.commission).toLocaleString() + " EGP",
                        })), "team_report_" + todayStr() + ".pdf")}
                      />
                    )}
                  </div>
                  <div style={{ ...t.card, marginBottom: 14, padding: 16, textAlign: "center" }}>
                    <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>TEAM TOTAL</div>
                    <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: t.success }}>{totalRev.toLocaleString()} EGP</div>
                    <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>from {repDone.length} orders · {team.length} team members</div>
                  </div>
                  {teamStats.length === 0 ? (
                    <div style={{ ...t.card, textAlign: "center", padding: 30, color: t.textMuted }}>
                      No team members yet.
                    </div>
                  ) : teamStats.map((m, i) => {
                    const pct = totalRev > 0 ? Math.round(m.rev / totalRev * 100) : 0;
                    return (
                      <div key={m.id} style={{ ...t.card, marginBottom: 10 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8, flexWrap: "wrap", gap: 8 }}>
                          <div>
                            <strong style={{ fontSize: t.fs.md }}>{i === 0 ? "🥇 " : i === 1 ? "🥈 " : i === 2 ? "🥉 " : ""}{m.name}</strong>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{m.role || "Member"}</div>
                          </div>
                          <div style={{ textAlign: "right" }}>
                            <div style={{ fontSize: t.fs.md, fontWeight: 700, color: t.success }}>{m.rev.toLocaleString()} EGP</div>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{m.count} orders · {pct}%</div>
                          </div>
                        </div>
                        <div style={{ height: 6, background: t.cardBg2, borderRadius: 3, marginBottom: 8 }}>
                          <div style={{ height: "100%", width: pct + "%", background: t.primary, borderRadius: 3 }} />
                        </div>
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: t.fs.xs, color: t.textMuted }}>
                          <span>Commission ({m.commissionRate || 0}% {m.commissionBase || "revenue"})</span>
                          <strong style={{ color: t.primary }}>{Math.round(m.commission).toLocaleString()} EGP</strong>
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })()}

            {/* ═══ CUSTOMER CLV REPORT ═══ */}
            {repTab === "customers" && (() => {
              const { repDone } = window._psRep || { repDone: [] };
              const byCust = {};
              repDone.forEach(a => {
                const k = (a.customer || "").trim();
                if (!k) return;
                if (!byCust[k]) byCust[k] = {
                  name: k, phone: a.customerPhone || "", email: a.customerEmail || "",
                  count: 0, rev: 0, products: new Set(), orders: [],
                  firstDate: a.soldDate, lastDate: a.soldDate,
                };
                byCust[k].count++;
                byCust[k].rev += (a.priceEGP || a.price || 0);
                byCust[k].products.add(a.service);
                byCust[k].orders.push(a);
                if (a.soldDate < byCust[k].firstDate) byCust[k].firstDate = a.soldDate;
                if (a.soldDate > byCust[k].lastDate) byCust[k].lastDate = a.soldDate;
              });
              const custs = Object.values(byCust)
                .map(c => ({ ...c, products: Array.from(c.products), avgOrder: Math.round(c.rev / c.count) }))
                .sort((a, b) => b.rev - a.rev);
              const totalCLV = custs.reduce((s, c) => s + c.rev, 0);
              const avgCLV = custs.length > 0 ? Math.round(totalCLV / custs.length) : 0;
              // Top customer per product
              const topPerProduct = {};
              svcNames.forEach(p => {
                const pSales = repDone.filter(a => a.service === p);
                const byC = {};
                pSales.forEach(a => {
                  const k = (a.customer || "").trim();
                  if (!k) return;
                  if (!byC[k]) byC[k] = { name: k, count: 0, rev: 0 };
                  byC[k].count++;
                  byC[k].rev += (a.priceEGP || a.price || 0);
                });
                const top = Object.values(byC).sort((a, b) => b.rev - a.rev)[0];
                if (top) topPerProduct[p] = top;
              });
              return (
                <div>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(3, 1fr)", gap: t.sp.md, marginBottom: 14 }}>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>UNIQUE CUSTOMERS</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.primary }}>{custs.length}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>AVG CLV</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.success }}>{avgCLV.toLocaleString()}</div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>EGP per customer</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>REPEAT RATE</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.warning }}>{custs.length > 0 ? Math.round(custs.filter(c => c.count >= 2).length / custs.length * 100) : 0}%</div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{custs.filter(c => c.count >= 2).length} repeat</div>
                    </div>
                  </div>

                  {/* Top customer per product */}
                  <div style={{ ...t.card, marginBottom: 14 }}>
                    <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>🏆 Top Customer Per Product</h3>
                    {Object.keys(topPerProduct).length === 0 ? (
                      <p style={{ color: t.textMuted, margin: 0 }}>No data.</p>
                    ) : (
                      <div style={{
                        display: "grid",
                        gridTemplateColumns: isMobile ? "1fr" : "repeat(auto-fill, minmax(240px, 1fr))",
                        gap: 10,
                      }}>
                        {Object.keys(topPerProduct).map(prod => {
                          const top = topPerProduct[prod];
                          return (
                            <div key={prod} style={{
                              padding: 12, background: t.cardBg2, borderRadius: 10,
                              borderLeft: "3px solid " + t.primary,
                            }}>
                              <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>
                                {svcIcon(prod)} {prod.toUpperCase()}
                              </div>
                              <div style={{ fontSize: t.fs.md, fontWeight: 800, marginTop: 4 }}>{top.name}</div>
                              <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 2 }}>
                                {top.count} order{top.count > 1 ? "s" : ""} · <strong style={{ color: t.success }}>{top.rev.toLocaleString()} EGP</strong>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Top 20 customers with expand */}
                  <div style={t.card}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
                      <h3 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 700 }}>🏆 Top 20 Customers (by lifetime value)</h3>
                      {custs.length > 0 && (
                        <ExportMenu
                          theme={t}
                          onCsv={() => exportCSV(custs.map(c => ({
                            Customer: c.name, Phone: c.phone, Email: c.email,
                            Orders: c.count, "Total Spent": c.rev,
                            "Avg Order": c.avgOrder, Products: c.products.join("; "),
                            "First Purchase": c.firstDate, "Last Purchase": c.lastDate,
                          })), "customers_clv_" + todayStr() + ".csv")}
                          onXlsx={() => exportExcel(custs.map(c => ({
                            Customer: c.name, Phone: c.phone, Email: c.email,
                            Orders: c.count, TotalSpent: c.rev,
                            AvgOrder: c.avgOrder, Products: c.products.join("; "),
                            FirstPurchase: c.firstDate, LastPurchase: c.lastDate,
                          })), "customers_clv_" + todayStr() + ".xls", "Customers")}
                          onPdf={() => exportPDF("Customer CLV Report", custs.slice(0, 50).map((c, i) => ({
                            "#": i + 1, Customer: c.name,
                            Orders: c.count,
                            "Total Spent": c.rev.toLocaleString() + " EGP",
                            "Last Purchase": c.lastDate,
                          })), "customers_clv_" + todayStr() + ".pdf")}
                        />
                      )}
                    </div>
                    {custs.length === 0 ? (
                      <p style={{ color: t.textMuted, margin: 0 }}>No customers in this period.</p>
                    ) : custs.slice(0, 20).map((c, i) => {
                      const isExpanded = window._psExpCust === c.name;
                      return (
                        <div key={c.name} style={{
                          borderBottom: "1px solid " + t.border,
                          padding: "10px 0",
                        }}>
                          <div
                            onClick={() => {
                              window._psExpCust = isExpanded ? null : c.name;
                              setRepTab(p => p); // force rerender
                            }}
                            style={{
                              display: "flex", justifyContent: "space-between",
                              alignItems: "center", gap: 8, cursor: "pointer",
                              flexWrap: "wrap",
                            }}
                          >
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div style={{ fontWeight: 700 }}>
                                {i === 0 ? "🥇 " : i === 1 ? "🥈 " : i === 2 ? "🥉 " : "#" + (i + 1) + " "}
                                {c.name}
                              </div>
                              <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                                {c.count} order{c.count > 1 ? "s" : ""} · avg {c.avgOrder.toLocaleString()} · {c.products.length} product{c.products.length > 1 ? "s" : ""}
                              </div>
                            </div>
                            <div style={{ textAlign: "right" }}>
                              <div style={{ fontWeight: 800, color: t.success }}>{c.rev.toLocaleString()} EGP</div>
                              <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{isExpanded ? "▲ hide" : "▼ details"}</div>
                            </div>
                          </div>
                          {isExpanded && (
                            <div style={{
                              marginTop: 10, padding: 12,
                              background: t.cardBg2, borderRadius: 8,
                            }}>
                              <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 8, fontSize: t.fs.sm, marginBottom: 10 }}>
                                {c.phone && <div>📞 {c.phone}</div>}
                                {c.email && <div>✉️ {c.email}</div>}
                                <div>🗓 First: <strong>{c.firstDate}</strong></div>
                                <div>🕐 Last: <strong>{c.lastDate}</strong></div>
                              </div>
                              <div style={{ fontSize: t.fs.xs, fontWeight: 700, color: t.textMuted, marginBottom: 6 }}>
                                PURCHASE HISTORY ({c.orders.length})
                              </div>
                              {c.orders.sort((a, b) => (b.soldDate || "").localeCompare(a.soldDate || "")).map(o => (
                                <div key={o.id}
                                  onClick={(e) => { e.stopPropagation(); setSelSale(o); }}
                                  style={{
                                    display: "flex", justifyContent: "space-between",
                                    padding: "6px 0", fontSize: t.fs.sm,
                                    borderBottom: "1px dashed " + t.border,
                                    cursor: "pointer",
                                  }}
                                >
                                  <span>{svcIcon(o.service)} {o.service} · {o.soldDate}</span>
                                  <strong>{o.price} {o.currency || "EGP"}</strong>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {/* ═══ INVENTORY REPORT ═══ */}
            {repTab === "inventory" && (() => {
              const byProd = {};
              svcNames.forEach(p => { byProd[p] = { avail: 0, sold: 0, total: 0 }; });
              stockRows.forEach(r => {
                const p = r.product;
                if (!byProd[p]) byProd[p] = { avail: 0, sold: 0, total: 0 };
                byProd[p].total++;
                if (r.sold) byProd[p].sold++; else byProd[p].avail++;
              });
              const arr = Object.keys(byProd).map(p => ({ name: p, ...byProd[p] }));
              const totalAvail = arr.reduce((s, p) => s + p.avail, 0);
              const totalSold = arr.reduce((s, p) => s + p.sold, 0);
              const lowStock = arr.filter(p => p.avail <= 2 && p.total > 0);
              return (
                <div>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(3, 1fr)", gap: t.sp.md, marginBottom: 14 }}>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>AVAILABLE</div>
                      <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: t.success }}>{totalAvail}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>SOLD</div>
                      <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: t.warning }}>{totalSold}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>LOW STOCK</div>
                      <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: t.danger }}>{lowStock.length}</div>
                    </div>
                  </div>

                  {lowStock.length > 0 && (
                    <div style={{ ...t.card, marginBottom: 14, borderLeft: "3px solid " + t.danger, background: t.dark ? "#450a0a" : "#fef2f2" }}>
                      <h3 style={{ margin: "0 0 10px", fontSize: t.fs.md, fontWeight: 700, color: t.danger }}>⚠️ Low Stock Alert</h3>
                      {lowStock.map(p => (
                        <div key={p.name} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", fontSize: t.fs.sm }}>
                          <span>{svcIcon(p.name)} {p.name}</span>
                          <strong style={{ color: p.avail === 0 ? t.danger : t.warning }}>
                            {p.avail === 0 ? "OUT OF STOCK!" : p.avail + " left"}
                          </strong>
                        </div>
                      ))}
                    </div>
                  )}

                  <div style={t.card}>
                    <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>📦 Stock by Product</h3>
                    {arr.length === 0 ? (
                      <p style={{ color: t.textMuted, margin: 0 }}>No inventory items.</p>
                    ) : arr.map(p => (
                      <div key={p.name} style={{ marginBottom: 12 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4, fontSize: t.fs.sm }}>
                          <span style={{ fontWeight: 700 }}>{svcIcon(p.name)} {p.name}</span>
                          <span style={{ color: t.textMuted }}>{p.avail} avail · {p.sold} sold · {p.total} total</span>
                        </div>
                        <div style={{ height: 8, background: t.cardBg2, borderRadius: 4, display: "flex", overflow: "hidden" }}>
                          <div style={{ width: (p.total > 0 ? p.avail / p.total * 100 : 0) + "%", background: t.success }} />
                          <div style={{ width: (p.total > 0 ? p.sold / p.total * 100 : 0) + "%", background: t.warning }} />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}

            {/* ═══ SMART INSIGHTS ═══ */}
            {/* ═══ BUSINESS INTELLIGENCE TAB ═══ */}
            {repTab === "bi" && (() => {
              const { repFiltered, repDone, repRev } = window._psRep || { repFiltered: [], repDone: [], repRev: 0 };

              // ─── 1. CUSTOMER SEGMENTATION ───
              const now = new Date();
              const custMap = {};
              repDone.forEach(a => {
                const k = (a.customer || "").trim().toLowerCase();
                if (!k) return;
                if (!custMap[k]) custMap[k] = { name: a.customer, orders: [], totalSpent: 0, firstDate: null, lastDate: null };
                custMap[k].orders.push(a);
                custMap[k].totalSpent += (a.priceEGP || a.price || 0);
                if (!custMap[k].firstDate || a.soldDate < custMap[k].firstDate) custMap[k].firstDate = a.soldDate;
                if (!custMap[k].lastDate || a.soldDate > custMap[k].lastDate) custMap[k].lastDate = a.soldDate;
              });
              const allCusts = Object.values(custMap);
              // Calculate VIP threshold = top 20% by spend
              const sortedSpends = [...allCusts].map(c => c.totalSpent).sort((a, b) => b - a);
              const vipThreshold = sortedSpends[Math.floor(sortedSpends.length * 0.2)] || 0;
              // Segment classification
              const segments = { new: [], returning: [], vip: [], atRisk: [], churned: [] };
              allCusts.forEach(c => {
                const daysSinceLast = c.lastDate ? Math.floor((now - new Date(c.lastDate)) / 864e5) : 999;
                const isFirstTime = c.orders.length === 1;
                if (c.totalSpent >= vipThreshold && vipThreshold > 0) segments.vip.push(c);
                else if (daysSinceLast > 90) segments.churned.push(c);
                else if (daysSinceLast > 60) segments.atRisk.push(c);
                else if (isFirstTime) segments.new.push(c);
                else segments.returning.push(c);
              });
              const segCfg = [
                { k: "vip", l: "💎 VIP", color: "#8b5cf6", desc: "Top 20% by lifetime value" },
                { k: "returning", l: "🔁 Returning", color: t.success, desc: "Repeat customers, recent" },
                { k: "new", l: "🆕 New", color: t.primary, desc: "First-time buyers" },
                { k: "atRisk", l: "⚠️ At Risk", color: t.warning, desc: "60+ days since last order" },
                { k: "churned", l: "❌ Churned", color: t.danger, desc: "90+ days inactive" },
              ];

              // ─── 2. TIME-BASED COMPARISONS ───
              const thisMonth = (() => {
                const m = getMonthRange(now);
                const arr = repDone.filter(a => a.soldDate >= m.s && a.soldDate <= m.e);
                return { count: arr.length, rev: arr.reduce((s, a) => s + (a.priceEGP || a.price || 0), 0) };
              })();
              const lastMonth = (() => {
                const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
                const m = getMonthRange(prev);
                const arr = repDone.filter(a => a.soldDate >= m.s && a.soldDate <= m.e);
                return { count: arr.length, rev: arr.reduce((s, a) => s + (a.priceEGP || a.price || 0), 0) };
              })();
              const lastYear = (() => {
                const prev = new Date(now.getFullYear() - 1, now.getMonth(), 1);
                const m = getMonthRange(prev);
                const arr = repDone.filter(a => a.soldDate >= m.s && a.soldDate <= m.e);
                return { count: arr.length, rev: arr.reduce((s, a) => s + (a.priceEGP || a.price || 0), 0) };
              })();
              const momPct = lastMonth.rev > 0 ? Math.round((thisMonth.rev - lastMonth.rev) / lastMonth.rev * 100) : 0;
              const momCount = lastMonth.count > 0 ? Math.round((thisMonth.count - lastMonth.count) / lastMonth.count * 100) : 0;
              const yoyPct = lastYear.rev > 0 ? Math.round((thisMonth.rev - lastYear.rev) / lastYear.rev * 100) : 0;

              // ─── 3. CONVERSION FUNNEL ───
              const totalSales = repFiltered.length;
              const completedSales = repFiltered.filter(a => a.done).length;
              const paidClaimed = repFiltered.filter(a => a.proofStatus === "claimed" || a.proofStatus === "approved" || a.proofStatus === "pending").length;
              const approvedSales = repFiltered.filter(a => a.proofStatus === "approved").length;
              const funnelSteps = [
                { l: "Created", count: totalSales, color: "#94a3b8" },
                { l: "Completed", count: completedSales, color: t.primary },
                { l: "Payment Claimed", count: paidClaimed, color: t.warning },
                { l: "Payment Approved", count: approvedSales, color: t.success },
              ];

              // ─── 4. PRODUCT CROSS-SELL ───
              const productPairs = {};
              Object.values(custMap).forEach(c => {
                const products = [...new Set(c.orders.map(o => o.service))];
                for (let i = 0; i < products.length; i++) {
                  for (let j = i + 1; j < products.length; j++) {
                    const pair = [products[i], products[j]].sort().join(" + ");
                    productPairs[pair] = (productPairs[pair] || 0) + 1;
                  }
                }
              });
              const topPairs = Object.keys(productPairs)
                .map(k => ({ pair: k, count: productPairs[k] }))
                .sort((a, b) => b.count - a.count)
                .slice(0, 8);

              return (
                <div>
                  {/* ═ CUSTOMER SEGMENTATION ═ */}
                  <div style={{ ...t.card, marginBottom: 14 }}>
                    <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>👥 Customer Segmentation ({allCusts.length} total)</h3>
                    <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(5, 1fr)", gap: 8 }}>
                      {segCfg.map(s => {
                        const list = segments[s.k];
                        const pct = allCusts.length > 0 ? Math.round(list.length / allCusts.length * 100) : 0;
                        return (
                          <div key={s.k} style={{
                            padding: 12, borderRadius: 10,
                            background: t.cardBg2,
                            borderTop: "3px solid " + s.color,
                          }}>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>{s.l}</div>
                            <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: s.color }}>{list.length}</div>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{pct}% · {list.reduce((acc, c) => acc + c.totalSpent, 0).toLocaleString()} EGP</div>
                          </div>
                        );
                      })}
                    </div>
                    {/* Show VIPs and at-risk inline */}
                    {segments.vip.length > 0 && (
                      <div style={{ marginTop: 14, padding: 12, background: t.dark ? "#3b0764" : "#faf5ff", borderRadius: 10, borderLeft: "3px solid #8b5cf6" }}>
                        <div style={{ fontSize: t.fs.sm, fontWeight: 700, color: "#8b5cf6", marginBottom: 6 }}>💎 VIP Customers</div>
                        {segments.vip.slice(0, 5).map(c => (
                          <div key={c.name} style={{ fontSize: t.fs.xs, padding: "4px 0", display: "flex", justifyContent: "space-between" }}>
                            <span>{c.name}</span>
                            <strong>{c.totalSpent.toLocaleString()} EGP · {c.orders.length} orders</strong>
                          </div>
                        ))}
                      </div>
                    )}
                    {segments.atRisk.length > 0 && (
                      <div style={{ marginTop: 10, padding: 12, background: t.dark ? "#422006" : "#fffbeb", borderRadius: 10, borderLeft: "3px solid " + t.warning }}>
                        <div style={{ fontSize: t.fs.sm, fontWeight: 700, color: t.warning, marginBottom: 6 }}>⚠️ At-Risk Customers (need win-back)</div>
                        {segments.atRisk.slice(0, 5).map(c => (
                          <div key={c.name} style={{ fontSize: t.fs.xs, padding: "4px 0", display: "flex", justifyContent: "space-between" }}>
                            <span>{c.name}</span>
                            <strong>last order: {c.lastDate}</strong>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* ═ TIME-BASED COMPARISONS ═ */}
                  <div style={{ ...t.card, marginBottom: 14 }}>
                    <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>📈 Growth Trends</h3>
                    <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: 14 }}>
                      <div style={{ padding: 14, borderRadius: 10, background: t.cardBg2 }}>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, marginBottom: 8 }}>📅 MONTH-OVER-MONTH</div>
                        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
                          <span style={{ fontSize: t.fs.sm }}>Revenue:</span>
                          <strong style={{ color: momPct >= 0 ? t.success : t.danger }}>
                            {momPct >= 0 ? "▲" : "▼"} {Math.abs(momPct)}%
                          </strong>
                        </div>
                        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
                          <span style={{ fontSize: t.fs.sm }}>Orders:</span>
                          <strong style={{ color: momCount >= 0 ? t.success : t.danger }}>
                            {momCount >= 0 ? "▲" : "▼"} {Math.abs(momCount)}%
                          </strong>
                        </div>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 8 }}>
                          This month: {thisMonth.rev.toLocaleString()} EGP ({thisMonth.count} orders)<br/>
                          Last month: {lastMonth.rev.toLocaleString()} EGP ({lastMonth.count} orders)
                        </div>
                      </div>
                      <div style={{ padding: 14, borderRadius: 10, background: t.cardBg2 }}>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700, marginBottom: 8 }}>📅 YEAR-OVER-YEAR</div>
                        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
                          <span style={{ fontSize: t.fs.sm }}>Revenue:</span>
                          <strong style={{ color: yoyPct >= 0 ? t.success : t.danger }}>
                            {lastYear.rev > 0 ? (yoyPct >= 0 ? "▲" : "▼") + " " + Math.abs(yoyPct) + "%" : "—"}
                          </strong>
                        </div>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 8 }}>
                          This month: {thisMonth.rev.toLocaleString()} EGP<br/>
                          Same month last year: {lastYear.rev.toLocaleString()} EGP
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* ═ CONVERSION FUNNEL ═ */}
                  <div style={{ ...t.card, marginBottom: 14 }}>
                    <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>🔻 Sales Funnel</h3>
                    {funnelSteps.map((step, i) => {
                      const pct = funnelSteps[0].count > 0 ? Math.round(step.count / funnelSteps[0].count * 100) : 0;
                      const dropoff = i > 0 && funnelSteps[i-1].count > 0 ? Math.round((funnelSteps[i-1].count - step.count) / funnelSteps[i-1].count * 100) : 0;
                      return (
                        <div key={step.l} style={{ marginBottom: 12 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4, fontSize: t.fs.sm }}>
                            <span style={{ fontWeight: 700 }}>{i + 1}. {step.l}</span>
                            <span style={{ color: t.textMuted }}>
                              <strong style={{ color: step.color }}>{step.count}</strong> ({pct}%)
                              {i > 0 && dropoff > 0 && <span style={{ color: t.danger, marginLeft: 8 }}>−{dropoff}% drop</span>}
                            </span>
                          </div>
                          <div style={{ height: 18, background: t.cardBg2, borderRadius: 4, overflow: "hidden" }}>
                            <div style={{
                              height: "100%", width: pct + "%",
                              background: step.color,
                              transition: "width 0.5s ease",
                              display: "flex", alignItems: "center", justifyContent: "flex-end",
                              paddingRight: 8, color: "#fff", fontSize: 10, fontWeight: 700,
                            }}>{pct >= 15 && pct + "%"}</div>
                          </div>
                        </div>
                      );
                    })}
                    <p style={{ margin: "10px 0 0", fontSize: t.fs.xs, color: t.textMuted }}>
                      💡 The biggest drop-off shows where you're losing customers. Focus there to grow revenue.
                    </p>
                  </div>

                  {/* ═ PRODUCT CROSS-SELL ═ */}
                  <div style={t.card}>
                    <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>🛒 Cross-Sell Analysis</h3>
                    <p style={{ margin: "0 0 12px", fontSize: t.fs.sm, color: t.textMuted }}>
                      Customers who bought these together — use these for bundle deals!
                    </p>
                    {topPairs.length === 0 ? (
                      <p style={{ margin: 0, color: t.textMuted, fontSize: t.fs.sm }}>
                        Not enough multi-product customers yet.
                      </p>
                    ) : topPairs.map(p => (
                      <div key={p.pair} style={{
                        display: "flex", justifyContent: "space-between",
                        padding: "8px 0", borderBottom: "1px solid " + t.border,
                        fontSize: t.fs.sm,
                      }}>
                        <span><strong>{p.pair}</strong></span>
                        <strong style={{ color: t.primary }}>{p.count} customer{p.count > 1 ? "s" : ""}</strong>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}

            {repTab === "insights" && (() => {
              const { repDone, repRev } = window._psRep || { repDone: [], repRev: 0 };
              const byProd = {};
              repDone.forEach(a => {
                const k = a.service || "Unknown";
                if (!byProd[k]) byProd[k] = { count: 0, rev: 0, profit: 0 };
                byProd[k].count++;
                byProd[k].rev += netRevEGP(a);
                byProd[k].profit += (netRevEGP(a) - (a.costEGP || a.costPrice || 0));
              });
              const prodArr = Object.keys(byProd).map(k => ({ name: k, ...byProd[k] }));
              const topProd = prodArr.sort((a, b) => b.rev - a.rev)[0];
              const weakProd = prodArr.length > 1 ? prodArr[prodArr.length - 1] : null;
              const topMargin = prodArr.sort((a, b) => (b.profit / (b.rev || 1)) - (a.profit / (a.rev || 1)))[0];
              // Non-selling products
              const nonSelling = svcNames.filter(s => !byProd[s]);
              // Customers at risk (last purchase > 60 days ago)
              const now = new Date();
              const atRiskCusts = [];
              customers.forEach(c => {
                const cs = sales.filter(a => a.done && (a.customer || "").toLowerCase() === c.name.toLowerCase());
                if (cs.length === 0) return;
                const lastDate = cs.map(a => a.soldDate).sort().reverse()[0];
                if (lastDate) {
                  const days = Math.floor((now - new Date(lastDate)) / 864e5);
                  if (days > 60) atRiskCusts.push({ ...c, lastDate, days, totalSpent: cs.reduce((s, a) => s + (a.priceEGP || a.price || 0), 0) });
                }
              });
              return (
                <div>
                  {/* Top insight */}
                  <div style={{ ...t.card, marginBottom: 14, borderLeft: "3px solid " + t.success }}>
                    <h3 style={{ margin: "0 0 8px", fontSize: t.fs.md, fontWeight: 700, color: t.success }}>🌟 Top Performer</h3>
                    {topProd ? (
                      <p style={{ margin: 0, fontSize: t.fs.sm, lineHeight: 1.6 }}>
                        <strong>{topProd.name}</strong> is your top product with <strong>{topProd.count} orders</strong> and <strong>{topProd.rev.toLocaleString()} EGP</strong> in revenue. Keep marketing this — it's working.
                      </p>
                    ) : <p style={{ margin: 0, color: t.textMuted }}>No data yet.</p>}
                  </div>

                  {topMargin && topMargin !== topProd && (
                    <div style={{ ...t.card, marginBottom: 14, borderLeft: "3px solid " + t.primary }}>
                      <h3 style={{ margin: "0 0 8px", fontSize: t.fs.md, fontWeight: 700, color: t.primary }}>💎 Highest Margin</h3>
                      <p style={{ margin: 0, fontSize: t.fs.sm, lineHeight: 1.6 }}>
                        <strong>{topMargin.name}</strong> has the best profit margin ({Math.round(topMargin.profit / (topMargin.rev || 1) * 100)}%). Consider pushing this more — small increase in sales means big profit.
                      </p>
                    </div>
                  )}

                  {weakProd && weakProd.count < 3 && (
                    <div style={{ ...t.card, marginBottom: 14, borderLeft: "3px solid " + t.warning }}>
                      <h3 style={{ margin: "0 0 8px", fontSize: t.fs.md, fontWeight: 700, color: t.warning }}>⚠️ Slow Mover</h3>
                      <p style={{ margin: 0, fontSize: t.fs.sm, lineHeight: 1.6 }}>
                        <strong>{weakProd.name}</strong> only has {weakProd.count} orders. Consider a promo, bundle it with {topProd ? topProd.name : "a top seller"}, or review pricing.
                      </p>
                    </div>
                  )}

                  {nonSelling.length > 0 && (
                    <div style={{ ...t.card, marginBottom: 14, borderLeft: "3px solid " + t.danger }}>
                      <h3 style={{ margin: "0 0 8px", fontSize: t.fs.md, fontWeight: 700, color: t.danger }}>❌ Zero Sales</h3>
                      <p style={{ margin: 0, fontSize: t.fs.sm, lineHeight: 1.6 }}>
                        These products have <strong>zero sales</strong> in this period: <strong>{nonSelling.join(", ")}</strong>. Investigate pricing, marketing, or remove from catalog.
                      </p>
                    </div>
                  )}

                  {atRiskCusts.length > 0 && (
                    <div style={{ ...t.card, marginBottom: 14, borderLeft: "3px solid " + t.warning }}>
                      <h3 style={{ margin: "0 0 8px", fontSize: t.fs.md, fontWeight: 700, color: t.warning }}>👋 Win-Back Opportunities</h3>
                      <p style={{ margin: "0 0 10px", fontSize: t.fs.sm, color: t.textMuted }}>
                        These customers haven't purchased in 60+ days. Send them a win-back offer:
                      </p>
                      {atRiskCusts.slice(0, 5).map(c => (
                        <div key={c.name} style={{ fontSize: t.fs.sm, padding: "6px 0", borderBottom: "1px solid " + t.border, display: "flex", justifyContent: "space-between" }}>
                          <span>{c.name} — last: {c.days}d ago</span>
                          <strong>{c.totalSpent.toLocaleString()} EGP</strong>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* ═══ REFUNDS REPORT ═══ */}
            {repTab === "refunds" && (() => {
              const allRefunded = sales.filter(a => a.refunded);
              // Apply filters
              const filtered = allRefunded.filter(a => {
                if (repDateFrom && refundDay(a) < repDateFrom) return false;
                if (repDateTo && refundDay(a) > repDateTo) return false;
                if (repProduct !== "all" && a.service !== repProduct) return false;
                if (repSoldBy !== "all" && String(a.assignedTo) !== String(repSoldBy)) return false;
                return true;
              });
              const fullCount = filtered.filter(a => a.refundType === "full").length;
              const partialCount = filtered.filter(a => a.refundType === "partial").length;
              const totalRefunded = filtered.reduce((s, a) => s + refundEGP(a), 0);
              const grossSold = filtered.reduce((s, a) => s + (a.priceEGP || a.price || 0), 0);
              const refundRatePct = grossSold > 0 ? Math.round(totalRefunded / grossSold * 100) : 0;
              // By product
              const byProd = {};
              filtered.forEach(a => {
                const k = a.service || "Unknown";
                if (!byProd[k]) byProd[k] = { count: 0, amount: 0 };
                byProd[k].count++;
                byProd[k].amount += refundEGP(a);
              });
              const prodArr = Object.keys(byProd).map(k => ({ name: k, ...byProd[k] })).sort((a, b) => b.amount - a.amount);
              // Most-refunded customers
              const byCust = {};
              filtered.forEach(a => {
                const k = (a.customer || "").trim();
                if (!k) return;
                if (!byCust[k]) byCust[k] = { name: k, count: 0, amount: 0 };
                byCust[k].count++;
                byCust[k].amount += refundEGP(a);
              });
              const custArr = Object.values(byCust).sort((a, b) => b.amount - a.amount);
              return (
                <div>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, 1fr)", gap: t.sp.md, marginBottom: 14 }}>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>TOTAL REFUNDS</div>
                      <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: t.warning }}>{filtered.length}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>FULL / PARTIAL</div>
                      <div style={{ fontSize: t.fs.lg, fontWeight: 900, color: t.primary }}>{fullCount} / {partialCount}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>AMOUNT REFUNDED</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.danger }}>{totalRefunded.toLocaleString()}</div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>EGP</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>REFUND RATE</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: refundRatePct > 10 ? t.danger : refundRatePct > 5 ? t.warning : t.success }}>{refundRatePct}%</div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>of refunded sales' value</div>
                    </div>
                  </div>

                  {/* By product */}
                  <div style={{ ...t.card, marginBottom: 14 }}>
                    <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>📦 Refunds by Product</h3>
                    {prodArr.length === 0 ? (
                      <p style={{ color: t.textMuted, margin: 0 }}>No refunds in selected period.</p>
                    ) : prodArr.map((p, i) => {
                      const pct = prodArr[0].amount > 0 ? Math.round(p.amount / prodArr[0].amount * 100) : 0;
                      return (
                        <div key={p.name} style={{ marginBottom: 10 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4, fontSize: t.fs.sm }}>
                            <span style={{ fontWeight: 700 }}>{svcIcon(p.name)} {p.name}</span>
                            <span style={{ color: t.textMuted }}>{p.count} refund{p.count > 1 ? "s" : ""} · <strong style={{ color: t.warning }}>{p.amount.toLocaleString()} EGP</strong></span>
                          </div>
                          <div style={{ height: 6, background: t.cardBg2, borderRadius: 3 }}>
                            <div style={{ height: "100%", width: pct + "%", background: t.warning, borderRadius: 3 }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* List */}
                  <div style={t.card}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
                      <h3 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 700 }}>↩️ All Refunds ({filtered.length})</h3>
                      {filtered.length > 0 && (
                        <ExportMenu
                          theme={t}
                          onCsv={() => exportCSV(filtered.map(a => ({
                            Customer: a.customer, Phone: a.customerPhone || "",
                            Service: a.service, "Original Price": a.price + " " + (a.currency || "EGP"),
                            "Refund Type": a.refundType, "Refund Amount": (a.refundAmount || 0) + " " + (a.currency || "EGP"),
                            "Refund Date": refundDay(a), "Refunded By": a.refundedBy || "",
                          })), "refunds_" + todayStr() + ".csv")}
                          onXlsx={() => exportExcel(filtered.map(a => ({
                            Customer: a.customer, Phone: a.customerPhone || "",
                            Service: a.service, OriginalPrice: a.price, RefundType: a.refundType,
                            RefundAmount: a.refundAmount, Currency: a.currency || "EGP",
                            RefundDate: refundDay(a), RefundedBy: a.refundedBy || "",
                          })), "refunds_" + todayStr() + ".xls", "Refunds")}
                          onPdf={() => exportPDF("Refunds Report", filtered.map(a => ({
                            Customer: a.customer, Service: a.service,
                            "Original": a.price + " " + (a.currency || "EGP"),
                            "Type": a.refundType, "Refunded": (a.refundAmount || 0) + " " + (a.currency || "EGP"),
                            "Date": refundDay(a),
                          })), "refunds_" + todayStr() + ".pdf")}
                        />
                      )}
                    </div>
                    {filtered.length === 0 ? (
                      <p style={{ margin: 0, color: t.textMuted, textAlign: "center", padding: 20 }}>
                        🎉 No refunds in this period!
                      </p>
                    ) : filtered.map(a => (
                      <div
                        key={a.id}
                        onClick={() => setSelSale(a)}
                        style={{
                          padding: "10px 0",
                          borderBottom: "1px solid " + t.border,
                          cursor: "pointer",
                          display: "flex", justifyContent: "space-between", alignItems: "center",
                          gap: 8, flexWrap: "wrap",
                        }}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: t.fs.base, fontWeight: 600 }}>{a.customer}</div>
                          <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>
                            {svcIcon(a.service)} {a.service} · refunded {refundDay(a)}
                            {a.refundedBy && " by " + a.refundedBy}
                          </div>
                        </div>
                        <div style={{ textAlign: "right", flexShrink: 0 }}>
                          <div style={{ fontSize: t.fs.md, fontWeight: 700, color: t.warning }}>
                            ↩️ {a.refundAmount} {a.currency || "EGP"}
                          </div>
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                            {a.refundType === "partial" ? "Partial" : "Full"} · of {a.price}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>

                  {custArr.length > 0 && (
                    <div style={{ ...t.card, marginTop: 14 }}>
                      <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>👤 Customers with Most Refunds</h3>
                      {custArr.slice(0, 10).map((c, i) => (
                        <div key={c.name} style={{
                          display: "flex", justifyContent: "space-between",
                          padding: "6px 0", borderBottom: "1px solid " + t.border,
                          fontSize: t.fs.sm,
                        }}>
                          <span>{i + 1}. <strong>{c.name}</strong></span>
                          <span><strong style={{ color: t.warning }}>{c.amount.toLocaleString()} EGP</strong> · {c.count} refund{c.count > 1 ? "s" : ""}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* ═══ SUBSCRIPTION STATUSES REPORT ═══ */}
            {/* ═══ SUPPLIERS REPORT ═══ */}
            {repTab === "suppliers" && (() => {
              const filtered = suppliers.filter(e => {
                if (repDateFrom && (e.date || "") < repDateFrom) return false;
                if (repDateTo && (e.date || "") > repDateTo) return false;
                if (repProduct !== "all" && e.service !== repProduct) return false;
                return true;
              });
              const totDebit = filtered.reduce((s, e) => s + (e.type === "debit" ? Number(e.amount) || 0 : 0), 0);
              const totCredit = filtered.reduce((s, e) => s + (e.type === "credit" ? Number(e.amount) || 0 : 0), 0);
              const balance = totCredit - totDebit;
              const pendingCount = filtered.filter(e => !e.done).length;
              // Group by supplier
              const bySup = {};
              filtered.forEach(e => {
                const k = e.supplier || "Unknown";
                if (!bySup[k]) bySup[k] = { name: k, debit: 0, credit: 0, count: 0, pending: 0 };
                bySup[k].count++;
                if (e.type === "debit") bySup[k].debit += Number(e.amount) || 0;
                else bySup[k].credit += Number(e.amount) || 0;
                if (!e.done) bySup[k].pending++;
              });
              const supArr = Object.values(bySup).sort((a, b) => Math.abs(b.credit - b.debit) - Math.abs(a.credit - a.debit));
              return (
                <div>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, 1fr)", gap: t.sp.md, marginBottom: 14 }}>
                    <div style={{ ...t.card, textAlign: "center", padding: 16, borderTop: "3px solid " + t.danger }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>− DEBIT</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.danger }}>{totDebit.toLocaleString()}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16, borderTop: "3px solid " + t.success }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>+ CREDIT</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.success }}>{totCredit.toLocaleString()}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16, borderTop: "3px solid " + (balance >= 0 ? t.success : t.danger) }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>BALANCE</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: balance >= 0 ? t.success : t.danger }}>
                        {balance >= 0 ? "+" : ""}{balance.toLocaleString()}
                      </div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 16, borderTop: "3px solid " + t.warning }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>⏳ PENDING</div>
                      <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: t.warning }}>{pendingCount}</div>
                    </div>
                  </div>

                  {/* By supplier */}
                  <div style={{ ...t.card, marginBottom: 14 }}>
                    <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>🏪 By Supplier</h3>
                    {supArr.length === 0 ? (
                      <p style={{ color: t.textMuted, margin: 0 }}>No supplier entries in this period.</p>
                    ) : supArr.map(s => {
                      const supBalance = s.credit - s.debit;
                      return (
                        <div key={s.name} style={{
                          padding: 10, borderBottom: "1px solid " + t.border,
                          display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap",
                        }}>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <strong>{s.name}</strong>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                              {s.count} entries · {s.pending} pending
                            </div>
                          </div>
                          <div style={{ textAlign: "right" }}>
                            <div>
                              <span style={{ color: t.danger }}>−{s.debit.toLocaleString()}</span> · 
                              <span style={{ color: t.success, marginLeft: 6 }}>+{s.credit.toLocaleString()}</span>
                            </div>
                            <strong style={{ color: supBalance >= 0 ? t.success : t.danger }}>
                              Balance: {supBalance >= 0 ? "+" : ""}{supBalance.toLocaleString()}
                            </strong>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* All entries */}
                  <div style={t.card}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
                      <h3 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 700 }}>📋 All Entries ({filtered.length})</h3>
                      {filtered.length > 0 && (
                        <ExportMenu
                          theme={t}
                          onCsv={() => exportCSV(filtered.map(e => ({
                            Date: e.date, Supplier: e.supplier, Service: e.service,
                            Type: e.type, Amount: e.amount, Currency: e.currency || "EGP",
                            Note: e.note || "", Done: e.done ? "Yes" : "No",
                          })), "suppliers_report_" + todayStr() + ".csv")}
                          onXlsx={() => exportExcel(filtered.map(e => ({
                            Date: e.date, Supplier: e.supplier, Service: e.service,
                            Type: e.type, Amount: e.amount, Currency: e.currency || "EGP",
                            Note: e.note || "", Done: e.done ? "Yes" : "No",
                          })), "suppliers_report_" + todayStr() + ".xls", "Suppliers")}
                          onPdf={() => exportPDF("Suppliers Report", filtered.map(e => ({
                            Date: e.date, Supplier: e.supplier, Service: e.service,
                            Type: e.type === "debit" ? "− Debit" : "+ Credit",
                            Amount: e.amount + " " + (e.currency || "EGP"),
                            Done: e.done ? "✓" : "⏳",
                          })), "suppliers_report_" + todayStr() + ".pdf")}
                        />
                      )}
                    </div>
                    {filtered.length === 0 ? (
                      <p style={{ color: t.textMuted, margin: 0, textAlign: "center", padding: 20 }}>
                        No entries in this period.
                      </p>
                    ) : filtered.slice(0, 50).map(e => (
                      <div key={e.id} style={{
                        display: "flex", justifyContent: "space-between",
                        padding: "8px 0", borderBottom: "1px solid " + t.border,
                        gap: 8, flexWrap: "wrap", fontSize: t.fs.sm,
                        opacity: e.done ? 0.7 : 1,
                      }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <strong>{e.supplier}</strong> · {e.service}
                          <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>
                            {e.date} {e.done && "· ✓ Done"} {e.note && "· " + e.note}
                          </div>
                        </div>
                        <div style={{ fontWeight: 800, color: e.type === "debit" ? t.danger : t.success }}>
                          {e.type === "debit" ? "−" : "+"}{Number(e.amount).toLocaleString()} {e.currency || "EGP"}
                        </div>
                      </div>
                    ))}
                    {filtered.length > 50 && (
                      <p style={{ margin: "10px 0 0", fontSize: t.fs.xs, color: t.textMuted, textAlign: "center" }}>
                        ... and {filtered.length - 50} more (download full list above)
                      </p>
                    )}
                  </div>
                </div>
              );
            })()}

            {/* ═══ ADOBE TRACKER REPORT ═══ */}
            {repTab === "adobeTrk" && (() => {
              const tdy = todayStr();
              // Active rentals
              const active = adobeRentals.filter(isRentalRunning);
              const expired = adobeRentals.filter(r => r.status === "active" && !isRentalRunning(r));
              const completed = adobeRentals.filter(r => r.status !== "active");
              // Accounts breakdown
              const totalAccs = adobeAccounts.length;
              const bannedAccs = adobeAccounts.filter(a => a.banned).length;
              const activeAccIds = new Set(active.map(r => r.accountId));
              const rentedAccs = activeAccIds.size;
              const availAccs = totalAccs - bannedAccs - rentedAccs;
              const utilization = totalAccs > 0 ? Math.round((rentedAccs / (totalAccs - bannedAccs)) * 100) : 0;
              // Revenue
              const adobeSales = sales.filter(s => s.service === "Adobe" && s.done && !s.refunded);
              const totalRevenue = adobeSales.reduce((s, a) => s + (a.priceEGP || a.price || 0), 0);
              const totalCost = adobeSales.reduce((s, a) => s + (a.costEGP || a.costPrice || 0), 0);
              const profit = totalRevenue - totalCost;
              // Plan breakdown (months)
              const planCounts = {};
              adobeRentals.forEach(r => {
                const k = (r.planMonths || 1) + "m";
                planCounts[k] = (planCounts[k] || 0) + 1;
              });
              // Top accounts (most rented)
              const accRentalCounts = {};
              adobeRentals.forEach(r => {
                accRentalCounts[r.accountId] = (accRentalCounts[r.accountId] || 0) + 1;
              });
              const topAccounts = Object.entries(accRentalCounts)
                .map(([id, count]) => ({ acc: adobeAccounts.find(a => a.id == id), count }))
                .filter(x => x.acc)
                .sort((a, b) => b.count - a.count)
                .slice(0, 10);
              // Top customers (most Adobe rentals)
              const custRentalCounts = {};
              adobeRentals.forEach(r => {
                if (!r.customer) return;
                custRentalCounts[r.customer] = (custRentalCounts[r.customer] || 0) + 1;
              });
              const topCustomers = Object.entries(custRentalCounts)
                .map(([name, count]) => ({ name, count }))
                .sort((a, b) => b.count - a.count)
                .slice(0, 10);
              // Expiring soon (next 7 days)
              const expiringSoon = active.filter(r => daysLeft(r.endDate) <= 7).sort((a, b) => daysLeft(a.endDate) - daysLeft(b.endDate));
              // Idle accounts (no active rental, not banned)
              const idleAccs = adobeAccounts.filter(a => !a.banned && !activeAccIds.has(a.id));
              // Avg rental duration
              const avgDuration = adobeRentals.length > 0
                ? Math.round(adobeRentals.reduce((s, r) => s + (r.planMonths || 1), 0) / adobeRentals.length * 10) / 10
                : 0;
              return (
                <div>
                  {/* Inventory KPIs */}
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, 1fr)", gap: t.sp.md, marginBottom: 14 }}>
                    <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid " + t.primary }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>TOTAL ACCOUNTS</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.primary }}>{totalAccs}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid #8b5cf6" }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>🟢 RENTED NOW</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: "#8b5cf6" }}>{rentedAccs}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid " + t.success }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>📦 AVAILABLE</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.success }}>{availAccs}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid #f97316" }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>📊 UTILIZATION</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: "#f97316" }}>{utilization}%</div>
                    </div>
                  </div>

                  {/* Account Life KPIs (supplier expiry) */}
                  {(() => {
                    const accExpiringSoon = adobeAccounts.filter(a => !a.banned && a.accountEndDate && (() => { const d = daysLeft(a.accountEndDate); return d >= 0 && d <= 30; })());
                    const accExpired = adobeAccounts.filter(a => !a.banned && a.accountEndDate && daysLeft(a.accountEndDate) < 0);
                    return (
                      <div style={{ ...t.card, marginBottom: 14, padding: 14 }}>
                        <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>⏳ Account Life (Supplier Expiry — Action Required)</h3>
                        <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(3, 1fr)", gap: 8, marginBottom: 12 }}>
                          <div style={{ textAlign: "center", padding: 10, background: t.cardBg2, borderRadius: 8 }}>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>🔴 EXPIRED</div>
                            <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.danger }}>{accExpired.length}</div>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Extend ASAP</div>
                          </div>
                          <div style={{ textAlign: "center", padding: 10, background: t.cardBg2, borderRadius: 8 }}>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>🟠 EXPIRING ≤30d</div>
                            <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: "#f97316" }}>{accExpiringSoon.length}</div>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>Plan extension</div>
                          </div>
                          <div style={{ textAlign: "center", padding: 10, background: t.cardBg2, borderRadius: 8 }}>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>🟢 HEALTHY</div>
                            <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.success }}>{totalAccs - bannedAccs - accExpired.length - accExpiringSoon.length}</div>
                          </div>
                        </div>
                        {/* List of expired/expiring */}
                        {accExpired.length > 0 && (
                          <div style={{ marginTop: 10 }}>
                            <strong style={{ color: t.danger, fontSize: t.fs.sm }}>🔴 EXPIRED accounts (extend immediately):</strong>
                            {accExpired.slice(0, 10).map(a => (
                              <div key={a.id} style={{ padding: 6, fontSize: t.fs.xs, borderBottom: "1px solid " + t.border, wordBreak: "break-word" }}>
                                ⚠️ <strong>{a.email}</strong> · expired {Math.abs(daysLeft(a.accountEndDate))}d ago
                                {a.source && <span style={{ color: t.textMuted }}> · supplier: {a.source}</span>}
                              </div>
                            ))}
                            {accExpired.length > 10 && <div style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 6 }}>+{accExpired.length - 10} more</div>}
                          </div>
                        )}
                        {accExpiringSoon.length > 0 && (
                          <div style={{ marginTop: 10 }}>
                            <strong style={{ color: "#f97316", fontSize: t.fs.sm }}>🟠 Expiring within 30 days:</strong>
                            {accExpiringSoon.slice(0, 10).sort((a, b) => daysLeft(a.accountEndDate) - daysLeft(b.accountEndDate)).map(a => (
                              <div key={a.id} style={{ padding: 6, fontSize: t.fs.xs, borderBottom: "1px solid " + t.border, wordBreak: "break-word" }}>
                                ⏳ <strong>{a.email}</strong> · {daysLeft(a.accountEndDate)}d left (ends {a.accountEndDate})
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* Revenue KPIs */}
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, 1fr)", gap: t.sp.md, marginBottom: 14 }}>
                    <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid " + t.success }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>💰 ADOBE REVENUE</div>
                      <div style={{ fontSize: t.fs.lg, fontWeight: 900, color: t.success }}>{totalRevenue.toLocaleString()}</div>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>EGP</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid " + t.danger }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>💸 COST</div>
                      <div style={{ fontSize: t.fs.lg, fontWeight: 900, color: t.danger }}>{totalCost.toLocaleString()}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid " + t.primary }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>📈 PROFIT</div>
                      <div style={{ fontSize: t.fs.lg, fontWeight: 900, color: profit >= 0 ? t.success : t.danger }}>{profit.toLocaleString()}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 14, borderTop: "3px solid #8b5cf6" }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>⏱ AVG PLAN</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: "#8b5cf6" }}>{avgDuration}m</div>
                    </div>
                  </div>

                  {/* Lifecycle stats */}
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, 1fr)", gap: t.sp.md, marginBottom: 14 }}>
                    <div style={{ ...t.card, textAlign: "center", padding: 14 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>TOTAL RENTALS</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900 }}>{adobeRentals.length}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 14 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>COMPLETED</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.textMuted }}>{completed.length}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 14 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>📭 IDLE NOW</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.success }}>{idleAccs.length}</div>
                    </div>
                    <div style={{ ...t.card, textAlign: "center", padding: 14 }}>
                      <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>🚫 BANNED</div>
                      <div style={{ fontSize: t.fs.xl, fontWeight: 900, color: t.danger }}>{bannedAccs}</div>
                    </div>
                  </div>

                  {/* Plan breakdown */}
                  {Object.keys(planCounts).length > 0 && (
                    <div style={{ ...t.card, marginBottom: 14 }}>
                      <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>📊 Plan Breakdown</h3>
                      {Object.entries(planCounts).sort((a, b) => Number(a[0]) - Number(b[0])).map(([plan, count]) => {
                        const pct = Math.round((count / adobeRentals.length) * 100);
                        return (
                          <div key={plan} style={{ marginBottom: 8 }}>
                            <div style={{ display: "flex", justifyContent: "space-between", fontSize: t.fs.sm, marginBottom: 4 }}>
                              <strong>{plan} plan</strong>
                              <span>{count} ({pct}%)</span>
                            </div>
                            <div style={{ height: 8, background: t.border, borderRadius: 4, overflow: "hidden" }}>
                              <div style={{ height: "100%", width: pct + "%", background: t.primary }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Expiring soon */}
                  <div style={{ ...t.card, marginBottom: 14 }}>
                    <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>⏰ Expiring Soon (≤7 days)</h3>
                    {expiringSoon.length === 0 ? (
                      <p style={{ color: t.textMuted, margin: 0 }}>None expiring in next 7 days.</p>
                    ) : expiringSoon.slice(0, 20).map(r => {
                      const acc = adobeAccounts.find(a => a.id === r.accountId);
                      const d = daysLeft(r.endDate);
                      return (
                        <div key={r.id} style={{ display: "flex", justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid " + t.border, fontSize: t.fs.sm, flexWrap: "wrap", gap: 6 }}>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <strong>{r.customer || "—"}</strong>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted, wordBreak: "break-word" }}>
                              {acc ? acc.email : "[deleted]"}
                            </div>
                          </div>
                          <div style={{ textAlign: "right" }}>
                            <strong style={{ color: d < 0 ? t.danger : "#f97316" }}>
                              {d < 0 ? Math.abs(d) + "d ago" : d + "d"}
                            </strong>
                            <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{r.endDate}</div>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Top accounts */}
                  {topAccounts.length > 0 && (
                    <div style={{ ...t.card, marginBottom: 14 }}>
                      <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>🏆 Most Rented Accounts</h3>
                      {topAccounts.map(({ acc, count }, i) => (
                        <div key={acc.id} style={{ display: "flex", justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid " + t.border, fontSize: t.fs.sm }}>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <strong style={{ color: t.primary }}>#{i + 1}</strong> <span style={{ wordBreak: "break-word" }}>{acc.email}</span>
                          </div>
                          <strong>{count} rental{count !== 1 ? "s" : ""}</strong>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Top customers */}
                  {topCustomers.length > 0 && (
                    <div style={{ ...t.card, marginBottom: 14 }}>
                      <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>👑 Top Adobe Customers</h3>
                      {topCustomers.map(({ name, count }, i) => (
                        <div key={name} style={{ display: "flex", justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid " + t.border, fontSize: t.fs.sm }}>
                          <div><strong style={{ color: t.primary }}>#{i + 1}</strong> {name}</div>
                          <strong>{count} rental{count !== 1 ? "s" : ""}</strong>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Idle accounts */}
                  {idleAccs.length > 0 && (
                    <div style={{ ...t.card, marginBottom: 14 }}>
                      <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>📭 Idle Accounts ({idleAccs.length})</h3>
                      <p style={{ fontSize: t.fs.xs, color: t.textMuted, marginBottom: 8 }}>Available but not currently rented — opportunity loss!</p>
                      {idleAccs.slice(0, 15).map(a => (
                        <div key={a.id} style={{ padding: "6px 8px", borderBottom: "1px solid " + t.border, fontSize: t.fs.sm, wordBreak: "break-word" }}>
                          📦 {a.email}{a.source && <span style={{ color: t.textMuted, fontSize: t.fs.xs }}> · from {a.source}</span>}
                        </div>
                      ))}
                      {idleAccs.length > 15 && <p style={{ fontSize: t.fs.xs, color: t.textMuted, marginTop: 8 }}>+ {idleAccs.length - 15} more</p>}
                    </div>
                  )}

                  {/* Export */}
                  <div style={{ ...t.card, padding: 14, textAlign: "center" }}>
                    <h3 style={{ margin: "0 0 10px", fontSize: t.fs.md, fontWeight: 700 }}>📥 Export Adobe Data</h3>
                    <div style={{ display: "flex", gap: 8, justifyContent: "center", flexWrap: "wrap" }}>
                      <ExportMenu
                        theme={t}
                        onCsv={() => exportCSV(adobeRentals.map(r => {
                          const acc = adobeAccounts.find(a => a.id === r.accountId);
                          return {
                            Customer: r.customer || "",
                            Email: acc ? acc.email : "",
                            Start: r.startDate, End: r.endDate,
                            Plan: r.planMonths + "m",
                            Status: r.status,
                            Phone: r.phone || "",
                          };
                        }), "adobe_rentals_" + todayStr() + ".csv")}
                        onXlsx={() => exportExcel(adobeRentals.map(r => {
                          const acc = adobeAccounts.find(a => a.id === r.accountId);
                          return {
                            Customer: r.customer, Email: acc ? acc.email : "",
                            Start: r.startDate, End: r.endDate,
                            Plan: r.planMonths + "m", Status: r.status,
                          };
                        }), "adobe_rentals_" + todayStr() + ".xls", "Rentals")}
                        onPdf={() => exportPDF("Adobe Rentals Report", adobeRentals.map(r => {
                          const acc = adobeAccounts.find(a => a.id === r.accountId);
                          return {
                            Customer: r.customer, Email: acc ? acc.email : "",
                            Plan: r.planMonths + "m",
                            "End Date": r.endDate, Status: r.status,
                          };
                        }), "adobe_rentals_" + todayStr() + ".pdf")}
                      />
                    </div>
                  </div>
                </div>
              );
            })()}

            {repTab === "statuses" && (() => {
              const allActive = sales.filter(a => a.done && !a.refunded);
              // Apply filters
              const filtered = allActive.filter(a => {
                if (repDateFrom && (a.soldDate || "") < repDateFrom) return false;
                if (repDateTo && (a.soldDate || "") > repDateTo) return false;
                if (repProduct !== "all" && a.service !== repProduct) return false;
                if (repSoldBy !== "all" && String(a.assignedTo) !== String(repSoldBy)) return false;
                return true;
              });
              // Group by status
              const groups = {
                active: [],
                expiring_soon: [],
                expired: [],
                under_maintenance: [],
                lifetime: [],
                one_time: [],
              };
              filtered.forEach(a => {
                const st = subStatus(a);
                if (groups[st]) groups[st].push(a);
              });
              const cfg = [
                { k: "active", l: "🟢 ACTIVE", color: t.success },
                { k: "expiring_soon", l: "🟠 EXPIRING SOON", color: "#f97316" },
                { k: "expired", l: "🔴 EXPIRED", color: t.danger },
                { k: "under_maintenance", l: "🟡 UNDER MAINTENANCE", color: t.warning },
                { k: "lifetime", l: "♾️ LIFETIME", color: "#8b5cf6" },
                { k: "one_time", l: "⚪ ONE-TIME", color: t.textMuted },
              ];
              return (
                <div>
                  {/* Summary cards */}
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(6, 1fr)", gap: 8, marginBottom: 14 }}>
                    {cfg.map(c => (
                      <div key={c.k} style={{ ...t.card, textAlign: "center", padding: 12, borderTop: "3px solid " + c.color }}>
                        <div style={{ fontSize: t.fs.xs, color: t.textMuted, fontWeight: 700 }}>{c.l}</div>
                        <div style={{ fontSize: t.fs.xxl, fontWeight: 900, color: c.color }}>{groups[c.k].length}</div>
                      </div>
                    ))}
                  </div>

                  {/* Each status group with collapsible list */}
                  {cfg.map(c => groups[c.k].length > 0 && (
                    <div key={c.k} style={{ ...t.card, marginBottom: 10 }}>
                      <h4 style={{ margin: "0 0 10px", fontSize: t.fs.md, fontWeight: 700, color: c.color }}>
                        {c.l} ({groups[c.k].length})
                      </h4>
                      {groups[c.k].slice(0, 10).map(a => {
                        let extra = "";
                        if (c.k === "active" || c.k === "expiring_soon") extra = daysLeft(a.renewDate) + "d left · " + a.renewDate;
                        else if (c.k === "expired") extra = Math.abs(daysLeft(a.renewDate)) + "d ago · " + a.renewDate;
                        else if (c.k === "under_maintenance") extra = "Set " + (a.maintenanceSetAt ? new Date(a.maintenanceSetAt).toLocaleDateString() : "");
                        return (
                          <div
                            key={a.id}
                            onClick={() => setSelSale(a)}
                            style={{
                              display: "flex", justifyContent: "space-between",
                              padding: "8px 0", borderBottom: "1px solid " + t.border,
                              cursor: "pointer", gap: 8, flexWrap: "wrap", fontSize: t.fs.sm,
                            }}
                          >
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <strong>{a.customer}</strong> · {svcIcon(a.service)} {a.service}
                              {a.customerEmail && <div style={{ fontSize: t.fs.xs, color: t.textMuted }}>{a.customerEmail}</div>}
                            </div>
                            <div style={{ textAlign: "right", flexShrink: 0 }}>
                              <div style={{ color: c.color, fontWeight: 700 }}>{extra}</div>
                            </div>
                          </div>
                        );
                      })}
                      {groups[c.k].length > 10 && (
                        <p style={{ margin: "8px 0 0", fontSize: t.fs.xs, color: t.textMuted }}>
                          ... and {groups[c.k].length - 10} more
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              );
            })()}

            {repTab === "renewals" && (() => {
              const upcoming = sales.filter(a => a.done && daysLeft(a.renewDate) >= 0 && daysLeft(a.renewDate) <= 30).sort((a, b) => daysLeft(a.renewDate) - daysLeft(b.renewDate));
              return (
                <div style={t.card}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
                    <h3 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 700 }}>🔄 Upcoming Renewals ({upcoming.length})</h3>
                    <ExportMenu
                      theme={t}
                      onCsv={() => exportCSV(upcoming.map(a => ({
                        Customer: a.customer, Phone: a.customerPhone || "",
                        Service: a.service, "Renew Date": a.renewDate,
                        Days: daysLeft(a.renewDate), Price: a.price + " " + (a.currency || "EGP"),
                      })), "renewals_" + todayStr() + ".csv")}
                      onXlsx={() => exportExcel(upcoming.map(a => ({
                        Customer: a.customer, Phone: a.customerPhone || "", Service: a.service,
                        RenewDate: a.renewDate, Days: daysLeft(a.renewDate), Price: a.price,
                      })), "renewals_" + todayStr() + ".xls", "Renewals")}
                      onPdf={() => exportPDF("Upcoming Renewals", upcoming.map(a => ({
                        Customer: a.customer, Phone: a.customerPhone || "—",
                        Service: a.service, "Renew Date": a.renewDate,
                        Days: daysLeft(a.renewDate), Price: a.price + " " + (a.currency || "EGP"),
                      })), "renewals_" + todayStr() + ".pdf")}
                    />
                  </div>
                  {upcoming.length === 0 ? (
                    <p style={{ fontSize: t.fs.base, color: t.textMuted, textAlign: "center", padding: 20, margin: 0 }}>
                      No renewals in the next 30 days.
                    </p>
                  ) : upcoming.map(a => (
                    <div
                      key={a.id}
                      onClick={() => setSelSale(a)}
                      style={{
                        padding: "10px 0",
                        borderBottom: "1px solid " + t.border,
                        cursor: "pointer",
                        display: "flex", justifyContent: "space-between", alignItems: "center",
                        gap: 8, flexWrap: "wrap",
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: t.fs.base, fontWeight: 600 }}>{a.customer}</div>
                        <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>{svcIcon(a.service)} {a.service}</div>
                      </div>
                      <div style={{ display: "flex", gap: 8, alignItems: "center", flexShrink: 0 }}>
                        <span style={{ fontSize: t.fs.sm, color: daysLeft(a.renewDate) <= 3 ? t.danger : daysLeft(a.renewDate) <= 7 ? t.warning : t.success, fontWeight: 700 }}>
                          {daysLeft(a.renewDate)}d
                        </span>
                        <span style={{ fontSize: t.fs.sm, color: t.success, fontWeight: 600 }}>{a.price} {a.currency || "EGP"}</span>
                        {a.customerPhone && (
                          <a
                            href={waLink(a.customerPhone, "Hi " + a.customer + ", your " + a.service + " renews on " + a.renewDate)}
                            target="_blank" rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            style={{ ...t.btnWA, padding: "4px 10px", fontSize: t.fs.xs }}
                          >WA</a>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              );
            })()}

            {repTab === "followup" && (
              <div style={t.card}>
                <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>📞 Follow-up Needed ({alerts.fu.length})</h3>
                {alerts.fu.length === 0 ? (
                  <p style={{ fontSize: t.fs.base, color: t.textMuted, textAlign: "center", padding: 20, margin: 0 }}>
                    🎉 Nobody needs a follow-up right now!
                  </p>
                ) : alerts.fu.map(a => (
                  <div
                    key={a.id}
                    onClick={() => setSelSale(a)}
                    style={{
                      padding: "10px 0",
                      borderBottom: "1px solid " + t.border,
                      cursor: "pointer",
                    }}
                  >
                    <div style={{ fontSize: t.fs.base, fontWeight: 600 }}>{a.customer}</div>
                    <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>
                      {svcIcon(a.service)} {a.service} · 📞 {a.customerPhone || "—"}
                    </div>
                    {a.notes && <p style={{ margin: "4px 0 0", fontSize: t.fs.sm, color: t.warning, fontStyle: "italic" }}>📝 {a.notes}</p>}
                  </div>
                ))}
              </div>
            )}

            {repTab === "unpaid" && (
              <div style={t.card}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
                  <h3 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 700 }}>💳 Pending Payment ({alerts.pp.length})</h3>
                  <ExportMenu
                    theme={t}
                    onCsv={() => exportCSV(alerts.pp.map(a => ({
                      Customer: a.customer, Phone: a.customerPhone || "",
                      Email: a.customerEmail || "", Service: a.service,
                      Price: a.price + " " + (a.currency || "EGP"),
                      "Sold Date": a.soldDate,
                    })), "unpaid_" + todayStr() + ".csv")}
                    onXlsx={() => exportExcel(alerts.pp.map(a => ({
                      Customer: a.customer, Phone: a.customerPhone || "",
                      Email: a.customerEmail || "", Service: a.service,
                      Price: a.price, Currency: a.currency || "EGP",
                      SoldDate: a.soldDate,
                    })), "unpaid_" + todayStr() + ".xls", "Pending Payment")}
                    onPdf={() => exportPDF("Pending Payment", alerts.pp.map(a => ({
                      Customer: a.customer, Phone: a.customerPhone || "—",
                      Email: a.customerEmail || "—", Service: a.service,
                      Price: a.price + " " + (a.currency || "EGP"),
                      "Sold Date": a.soldDate,
                    })), "unpaid_" + todayStr() + ".pdf")}
                  />
                </div>
                <p style={{ margin: "0 0 14px", fontSize: t.fs.sm, color: t.textMuted }}>
                  Sales where the <strong>"Payment Received"</strong> checklist item is not yet checked.
                </p>
                {alerts.pp.length === 0 ? (
                  <p style={{ fontSize: t.fs.base, color: t.textMuted, textAlign: "center", padding: 20, margin: 0 }}>
                    🎉 All payments confirmed!
                  </p>
                ) : alerts.pp.map(a => (
                  <div
                    key={a.id}
                    onClick={() => setSelSale(a)}
                    style={{
                      padding: "10px 0",
                      borderBottom: "1px solid " + t.border,
                      cursor: "pointer",
                      display: "flex", justifyContent: "space-between", alignItems: "center",
                      gap: 8, flexWrap: "wrap",
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: t.fs.base, fontWeight: 600 }}>{a.customer}</div>
                      <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>
                        {svcIcon(a.service)} {a.service} · {a.soldDate}
                      </div>
                      {a.customerPhone && <div style={{ fontSize: t.fs.sm, color: t.primary }}>📞 {a.customerPhone}</div>}
                    </div>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexShrink: 0 }}>
                      <span style={{ fontSize: t.fs.md, fontWeight: 700, color: t.danger }}>{a.price} {a.currency || "EGP"}</span>
                      {a.customerPhone && (
                        <a
                          href={waLink(a.customerPhone, "Hi " + a.customer + ",\n\nFriendly reminder: your *" + a.service + "* (" + a.price + " " + (a.currency || "EGP") + ") payment is still pending.\n\nCould you please confirm? Thanks!\n\n_ProSkill Team_")}
                          target="_blank" rel="noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          style={{ ...t.btnWA, padding: "6px 12px", fontSize: t.fs.sm }}
                        >📱 Remind</a>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {repTab === "pending" && (
              <div style={t.card}>
                <h3 style={{ margin: "0 0 12px", fontSize: t.fs.md, fontWeight: 700 }}>📎 Pending Payment Proofs ({alerts.pendingProofs.length})</h3>
                {alerts.pendingProofs.length === 0 ? (
                  <p style={{ fontSize: t.fs.base, color: t.textMuted, textAlign: "center", padding: 20, margin: 0 }}>
                    No pending proofs.
                  </p>
                ) : alerts.pendingProofs.map(a => (
                  <div
                    key={a.id}
                    style={{
                      padding: "10px 0",
                      borderBottom: "1px solid " + t.border,
                      display: "flex", justifyContent: "space-between", alignItems: "center",
                      gap: 8, flexWrap: "wrap",
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: t.fs.base, fontWeight: 600 }}>{a.customer}</div>
                      <div style={{ fontSize: t.fs.sm, color: t.textMuted }}>{a.service} · {a.price} {a.currency || "EGP"}</div>
                    </div>
                    <button onClick={() => setProofModal({ saleId: a.id })} style={t.btnPrimary}>Review</button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             💬 WHATSAPP TEMPLATES TAB (admin + members with permission)
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "watemplates" && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>💬 WhatsApp Templates ({waTemplates.length})</h2>
              {isAdmin && (
                <button onClick={() => setEditTemplate({ name: "", text: "" })} style={t.btnPrimary}>+ New Template</button>
              )}
            </div>

            {/* Info card */}
            <div style={{
              ...t.card,
              marginBottom: 14,
              borderLeft: "3px solid " + t.primary,
              background: t.dark ? "#0f172a" : "#f0f9ff",
            }}>
              <p style={{ margin: "0 0 6px", fontSize: t.fs.sm, fontWeight: 700 }}>💡 How templates work</p>
              <p style={{ margin: 0, fontSize: t.fs.sm, color: t.textMuted }}>
                Templates are reusable WhatsApp messages. When you tap <strong>💬 Template</strong> on any sale, these templates appear with the customer's details auto-filled. Supported variables: <code>{"{customer}"}</code>, <code>{"{service}"}</code>, <code>{"{price}"}</code>, <code>{"{currency}"}</code>, <code>{"{renewDate}"}</code>, <code>{"{days}"}</code>.
              </p>
            </div>

            {/* Template editor (admin only) */}
            {editTemplate && isAdmin && (
              <div style={{ ...t.card, marginBottom: 14, border: "2px solid " + t.primary }}>
                <h3 style={{ margin: "0 0 10px", fontSize: t.fs.md, fontWeight: 700 }}>
                  {editTemplate.id ? "✏️ Edit Template" : "➕ New Template"}
                </h3>
                <div style={{ marginBottom: 10 }}>
                  <label style={t.label}>Template Name</label>
                  <input
                    value={editTemplate.name}
                    onChange={e => setEditTemplate(p => ({ ...p, name: e.target.value }))}
                    placeholder="e.g. 🎉 Welcome"
                    style={t.input}
                  />
                </div>
                <div style={{ marginBottom: 10 }}>
                  <label style={t.label}>Message Text</label>
                  <textarea
                    value={editTemplate.text}
                    onChange={e => setEditTemplate(p => ({ ...p, text: e.target.value }))}
                    placeholder={"Hi {customer}!\n\nYour {service} subscription details..."}
                    rows={8}
                    style={{ ...t.input, fontFamily: "inherit", resize: "vertical" }}
                  />
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => setEditTemplate(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                  <button
                    onClick={() => {
                      if (!editTemplate.name.trim() || !editTemplate.text.trim()) { alert("Name and text required"); return; }
                      if (editTemplate.id) {
                        setWaTemplates(p => p.map(x => x.id === editTemplate.id ? { ...editTemplate } : x));
                        addLog("💬 Edited WA template: " + editTemplate.name);
                      } else {
                        const newT = { ...editTemplate, id: Date.now() };
                        setWaTemplates(p => [...p, newT]);
                        addLog("💬 Added WA template: " + editTemplate.name);
                      }
                      setEditTemplate(null);
                    }}
                    style={{ ...t.btnPrimary, flex: 1 }}
                  >💾 {editTemplate.id ? "Save Changes" : "Create Template"}</button>
                </div>
              </div>
            )}

            {/* Templates list */}
            {waTemplates.length === 0 ? (
              <div style={{ ...t.card, textAlign: "center", padding: 40, color: t.textMuted }}>
                <div style={{ fontSize: 40, marginBottom: 10 }}>💬</div>
                <p style={{ margin: 0 }}>No templates yet.</p>
                {isAdmin && <p style={{ margin: "6px 0 0", fontSize: t.fs.sm }}>Tap "+ New Template" to create your first one.</p>}
              </div>
            ) : (
              <div style={{
                display: "grid",
                gridTemplateColumns: isMobile ? "1fr" : "repeat(auto-fill, minmax(320px, 1fr))",
                gap: 10,
              }}>
                {waTemplates.map(tpl => (
                  <div key={tpl.id} style={{ ...t.card, padding: 14 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8, marginBottom: 8 }}>
                      <h4 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 700 }}>{tpl.name}</h4>
                      {isAdmin && (
                        <div style={{ display: "flex", gap: 4 }}>
                          <button onClick={() => setEditTemplate({ ...tpl })} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}>✎ Edit</button>
                          <button onClick={() => {
                            if (!confirm("Delete template '" + tpl.name + "'?")) return;
                            setWaTemplates(p => p.filter(x => x.id !== tpl.id));
                            addLog("🗑 Deleted WA template: " + tpl.name);
                          }} style={{ ...t.btnDanger, padding: "4px 10px", fontSize: t.fs.xs, minHeight: 28 }}>🗑</button>
                        </div>
                      )}
                    </div>
                    <div style={{
                      background: t.cardBg2,
                      padding: 10,
                      borderRadius: 8,
                      fontSize: t.fs.sm,
                      whiteSpace: "pre-wrap",
                      color: t.textMuted,
                      lineHeight: 1.5,
                      maxHeight: 150,
                      overflow: "auto",
                    }}>
                      {tpl.text}
                    </div>
                    <div style={{ display: "flex", gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                      <button
                        onClick={() => { copyToClipboard(tpl.text); alert("Template copied! Paste into WhatsApp."); }}
                        style={{ ...t.btnGhost, flex: 1, padding: "6px 12px", fontSize: t.fs.sm }}
                      >📋 Copy Text</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             📜 ACTIVITY LOG (admin only)
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "logs" && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>📜 Activity Log ({logs.length})</h2>
              {logs.length > 0 && (
                <button
                  onClick={() => { if (confirm("Clear all activity logs?")) { setLogs([]); addLog("Cleared activity log"); } }}
                  style={t.btnDanger}
                >🗑 Clear</button>
              )}
            </div>
            <div style={t.card}>
              {logs.length === 0 ? (
                <p style={{ fontSize: t.fs.base, color: t.textMuted, textAlign: "center", padding: 30, margin: 0 }}>
                  No activity recorded yet.
                </p>
              ) : logs.map(l => (
                <div key={l.id} style={{
                  padding: "10px 0",
                  borderBottom: "1px solid " + t.border,
                  fontSize: t.fs.sm,
                  display: "flex", justifyContent: "space-between", alignItems: "flex-start",
                  gap: 10, flexWrap: "wrap",
                }}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <strong style={{ color: t.primary }}>{l.user}</strong> {l.action}
                  </div>
                  <span style={{ fontSize: t.fs.xs, color: t.textMuted, flexShrink: 0 }}>{new Date(l.time).toLocaleString()}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════
             📋 GUIDE TAB
             ═══════════════════════════════════════════════════════════════ */}
        {tab === "guide" && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: t.fs.xl, fontWeight: 800 }}>📋 Service Guides ({guides.length})</h2>
              {isAdmin && (
                <button onClick={() => setNewGuide({ service: svcNames[0] || "", title: "", text: "", link: "" })} style={t.btnPrimary}>
                  + New Guide
                </button>
              )}
            </div>

            {/* New guide form */}
            {newGuide && isAdmin && (
              <div style={{ ...t.card, marginBottom: 14, border: "2px solid " + t.primary }}>
                <h3 style={{ margin: "0 0 10px", fontSize: t.fs.md, fontWeight: 700 }}>➕ New Guide</h3>
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 2fr", gap: 10, marginBottom: 10 }}>
                  <div>
                    <label style={t.label}>Service</label>
                    <select value={newGuide.service} onChange={e => setNewGuide(p => ({ ...p, service: e.target.value }))} style={t.input}>
                      {svcNames.map(s => <option key={s}>{s}</option>)}
                    </select>
                  </div>
                  <div>
                    <label style={t.label}>Title</label>
                    <input value={newGuide.title} onChange={e => setNewGuide(p => ({ ...p, title: e.target.value }))} placeholder="e.g. How to activate Adobe" style={t.input} />
                  </div>
                </div>
                <div style={{ marginBottom: 10 }}>
                  <label style={t.label}>Steps / Text</label>
                  <textarea
                    value={newGuide.text}
                    onChange={e => setNewGuide(p => ({ ...p, text: e.target.value }))}
                    rows={5}
                    placeholder="1. First step...&#10;2. Second step..."
                    style={{ ...t.input, resize: "vertical", minHeight: 100, fontFamily: "inherit" }}
                  />
                </div>
                <div style={{ marginBottom: 10 }}>
                  <label style={t.label}>Link (optional)</label>
                  <input value={newGuide.link} onChange={e => setNewGuide(p => ({ ...p, link: e.target.value }))} placeholder="https://..." style={t.input} />
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => setNewGuide(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                  <button onClick={addGuide} style={{ ...t.btnPrimary, flex: 1 }}>💾 Save</button>
                </div>
              </div>
            )}

            {/* Edit guide modal */}
            {editGuide && isAdmin && (
              <div
                onClick={() => setEditGuide(null)}
                style={{
                  position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
                  display: "flex", alignItems: "center", justifyContent: "center",
                  zIndex: 999, padding: isMobile ? 0 : 20,
                }}
              >
                <div
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    ...t.card,
                    width: isMobile ? "100%" : 460,
                    maxWidth: "100%",
                    height: isMobile ? "100vh" : "auto",
                    maxHeight: isMobile ? "100vh" : "90vh",
                    overflow: "auto",
                    borderRadius: isMobile ? 0 : 14,
                    padding: isMobile ? 20 : 22,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10 }}>
                    {isMobile && (
                      <button onClick={() => setEditGuide(null)} style={{ ...t.btnGhost, padding: "10px 14px", fontSize: t.fs.base, fontWeight: 700, flexShrink: 0 }}>← Back</button>
                    )}
                    <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700, flex: 1, minWidth: 0 }}>✎ Edit Guide</h3>
                    {!isMobile && (
                      <span onClick={() => setEditGuide(null)} style={{ cursor: "pointer", fontSize: 24, color: t.textMuted, padding: 4 }}>✕</span>
                    )}
                  </div>
                  <div style={{ marginBottom: 10 }}>
                    <label style={t.label}>Service</label>
                    <select value={editGuide.service} onChange={e => setEditGuide(p => ({ ...p, service: e.target.value }))} style={t.input}>
                      {svcNames.map(s => <option key={s}>{s}</option>)}
                    </select>
                  </div>
                  <div style={{ marginBottom: 10 }}>
                    <label style={t.label}>Title</label>
                    <input value={editGuide.title || ""} onChange={e => setEditGuide(p => ({ ...p, title: e.target.value }))} style={t.input} />
                  </div>
                  <div style={{ marginBottom: 10 }}>
                    <label style={t.label}>Text</label>
                    <textarea value={editGuide.text || ""} onChange={e => setEditGuide(p => ({ ...p, text: e.target.value }))} rows={5} style={{ ...t.input, resize: "vertical", minHeight: 100, fontFamily: "inherit" }} />
                  </div>
                  <div style={{ marginBottom: 10 }}>
                    <label style={t.label}>Link</label>
                    <input value={editGuide.link || ""} onChange={e => setEditGuide(p => ({ ...p, link: e.target.value }))} style={t.input} />
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button onClick={() => setEditGuide(null)} style={{ ...t.btnGhost, flex: 1 }}>Cancel</button>
                    <button onClick={saveEditGuide} style={{ ...t.btnPrimary, flex: 1 }}>💾 Save</button>
                  </div>
                </div>
              </div>
            )}

            {/* Guide list */}
            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "1fr" : "repeat(auto-fit, minmax(300px, 1fr))",
              gap: t.sp.md,
            }}>
              {guides.length === 0 ? (
                <div style={{ ...t.card, padding: 30, textAlign: "center", color: t.textMuted, gridColumn: "1 / -1" }}>
                  <div style={{ fontSize: 40, marginBottom: 10 }}>📋</div>
                  <p style={{ margin: "0 0 6px", fontSize: t.fs.base }}>No guides yet.</p>
                  {isAdmin && <p style={{ margin: 0, fontSize: t.fs.sm }}>Add step-by-step instructions for each service so your team has clear reference material.</p>}
                </div>
              ) : guides.map(g => (
                <div key={g.id} style={t.card}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 8, gap: 8 }}>
                    <h4 style={{ margin: 0, fontSize: t.fs.md, fontWeight: 700, minWidth: 0, flex: 1 }}>
                      {svcIcon(g.service)} {g.title || g.service}
                    </h4>
                    {isAdmin && (
                      <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                        <button onClick={() => setEditGuide({ ...g })} style={{ ...t.btnGhost, padding: "4px 10px", fontSize: t.fs.sm }}>✎</button>
                        <button onClick={() => { if (confirm("Delete this guide?")) deleteGuide(g.id); }} style={{ ...t.btnDanger, padding: "4px 10px", fontSize: t.fs.sm }}>✕</button>
                      </div>
                    )}
                  </div>
                  {g.text && (
                    <p style={{ margin: "0 0 8px", fontSize: t.fs.sm, color: t.textMuted, whiteSpace: "pre-wrap", lineHeight: 1.6 }}>{g.text}</p>
                  )}
                  {g.link && (
                    <a href={g.link} target="_blank" rel="noreferrer" style={{ fontSize: t.fs.sm, color: t.primary, wordBreak: "break-all" }}>
                      🔗 {g.link}
                    </a>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* ─────────────── MOBILE BOTTOM NAV ─────────────── */}
      {isMobile && (
        <div style={{
          background: "#1a2e44",
          padding: "4px 0 8px",
          display: "flex",
          justifyContent: "space-around",
          flexShrink: 0,
          borderTop: "1px solid rgba(255,255,255,0.08)",
          boxShadow: "0 -2px 8px rgba(0,0,0,0.15)",
        }}>
          {mobileNavTabs.map(tb => {
            const active = tab === tb.id;
            return (
              <div
                key={tb.id}
                onClick={() => setTab(tb.id)}
                style={{
                  display: "flex", flexDirection: "column", alignItems: "center",
                  padding: "8px 4px",
                  cursor: "pointer",
                  color: active ? "#fff" : "#94a3b8",
                  background: active ? "rgba(42,157,143,0.2)" : "transparent",
                  borderRadius: 8,
                  flex: 1,
                  maxWidth: 80,
                  minWidth: 60,
                  position: "relative",
                }}
              >
                <span style={{ fontSize: 22, lineHeight: 1 }}>{tb.icon}</span>
                <span style={{ fontSize: 10, marginTop: 4, fontWeight: active ? 700 : 500 }}>{tb.label}</span>
                {tb.id === "tasks" && overdueTasks.length > 0 && (
                  <span style={{
                    position: "absolute", top: 2, right: "25%",
                    background: "#ef4444", color: "#fff",
                    borderRadius: 8, padding: "0 4px", fontSize: 8, fontWeight: 700,
                    minWidth: 14, textAlign: "center",
                  }}>{overdueTasks.length}</span>
                )}
              </div>
            );
          })}
          {visTabs.length > 4 && (
            <div
              onClick={() => setShowMoreMenu(true)}
              style={{
                display: "flex", flexDirection: "column", alignItems: "center",
                padding: "8px 4px",
                cursor: "pointer",
                color: "#94a3b8",
                flex: 1,
                maxWidth: 80,
                minWidth: 60,
              }}
            >
              <span style={{ fontSize: 22, lineHeight: 1 }}>☰</span>
              <span style={{ fontSize: 10, marginTop: 4, fontWeight: 500 }}>More</span>
            </div>
          )}
        </div>
      )}

      {/* ─────────────── MOBILE "MORE" OVERLAY ─────────────── */}
      {isMobile && showMoreMenu && (
        <div
          onClick={() => setShowMoreMenu(false)}
          style={{
            position: "fixed", inset: 0,
            background: "rgba(0,0,0,0.6)", zIndex: 999,
            display: "flex", alignItems: "flex-end",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: t.cardBg,
              width: "100%",
              borderRadius: "20px 20px 0 0",
              padding: "20px 16px 28px",
              maxHeight: "80vh",
              overflow: "auto",
            }}
          >
            <div style={{
              width: 40, height: 4, background: t.border,
              borderRadius: 2, margin: "0 auto 20px",
            }} />
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
              <h3 style={{ margin: 0, fontSize: t.fs.lg, fontWeight: 700 }}>
                All Sections{" "}
                {/* Same tag as the desktop sidebar, so a phone can tell which build it runs */}
                <span style={{ fontSize: 10, color: "#0f172a", fontWeight: 800, background: "#f59e0b",
                               borderRadius: 4, padding: "1px 6px", verticalAlign: "middle" }}>{BUILD_TAG}</span>
              </h3>
              <span
                onClick={() => setShowMoreMenu(false)}
                style={{ fontSize: 24, color: t.textMuted, cursor: "pointer", padding: 4 }}
              >✕</span>
            </div>

            {/* Tab grid */}
            <div style={{
              display: "grid",
              gridTemplateColumns: "repeat(3, 1fr)",
              gap: 10,
              marginBottom: 20,
            }}>
              {visTabs.map(tb => {
                const active = tab === tb.id;
                return (
                  <div
                    key={tb.id}
                    onClick={() => { setTab(tb.id); setShowMoreMenu(false); }}
                    style={{
                      display: "flex", flexDirection: "column", alignItems: "center",
                      justifyContent: "center",
                      padding: "16px 8px",
                      cursor: "pointer",
                      background: active ? "#2a9d8f" : (t.dark ? "#334155" : "#f5f7f9"),
                      color: active ? "#fff" : t.text,
                      borderRadius: 12,
                      textAlign: "center",
                      minHeight: 80,
                    }}
                  >
                    <span style={{ fontSize: 28, lineHeight: 1, marginBottom: 6 }}>{tb.icon}</span>
                    <span style={{ fontSize: 11, fontWeight: active ? 700 : 600 }}>{tb.label}</span>
                  </div>
                );
              })}
            </div>

            {/* Quick actions */}
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 16 }}>
              {isAdmin && (
                <button
                  onClick={() => { setShowBackup(true); setShowMoreMenu(false); }}
                  style={{ ...t.btnGhost, flex: 1, minWidth: 140 }}
                >💾 Backup</button>
              )}
              {isAdmin && (
                <button
                  onClick={() => { setShowTemplates({ sale: null }); setShowMoreMenu(false); }}
                  style={{ ...t.btnGhost, flex: 1, minWidth: 140 }}
                >💬 WA Templates</button>
              )}
              {isAdmin && undoStack.length > 0 && (
                <button
                  onClick={() => {
                    const last = undoStack[undoStack.length - 1];
                    setSales(p => [last, ...p]);
                    setUndoStack(p => p.slice(0, -1));
                    setShowMoreMenu(false);
                  }}
                  style={{ ...t.btnGhost, flex: 1, minWidth: 140, color: "#f59e0b", borderColor: "#f59e0b" }}
                >↩ Undo Delete</button>
              )}
            </div>

            {/* Logged-in user + sign out */}
            <div style={{
              padding: "14px 12px",
              background: t.dark ? "#0f172a" : "#f5f7f9",
              borderRadius: 10,
              display: "flex", justifyContent: "space-between", alignItems: "center",
            }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 11, color: t.textMuted }}>Signed in as</div>
                <div style={{ fontSize: 12, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {cU && cU.email}
                </div>
                <div style={{ fontSize: 10, color: t.textMuted, marginTop: 2 }}>
                  {isAdmin ? "👑 Admin" : "👤 Member"}
                </div>
              </div>
              <button onClick={handleSignOut} style={{ ...t.btnDanger, flexShrink: 0 }}>Sign Out</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
