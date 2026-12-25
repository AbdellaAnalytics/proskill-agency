// ============================================================================
// Which service a store product belongs to.
//
// One service per product, whatever the plan or length: the length is the
// sale's own period, so "ElevenLabs Creator 12m" and "Eleven Labs 3 Month" are
// both ElevenLabs. Names match the services already in use, so new sales land
// beside the old ones.
//
// Order matters: the first pattern that fits wins, so a narrower product sits
// above the brand it shares a name with.
// ============================================================================
export const STORE_SERVICES = [
  ["Dellalux",              "✨", /dellalux/i],
  ["LinkedIn verification", "🔵", /linkedin.*verif/i],
  ["LinkedIn",              "💼", /linkedin/i],
  ["Adobe Acrobat",         "📄", /acrobat/i],
  ["Adobe Express",         "🎨", /adobe express/i],
  ["Adobe",                 "🎨", /adobe|creative cloud/i],
  ["Grok + Cursor",         "🤖", /cursor.*grok|grok.*cursor/i],
  ["Super Grok",            "🤖", /grok/i],
  ["Cursor",                "💻", /cursor/i],
  ["API",                   "🔗", /\bapi\b/i],
  ["Claude Ai",             "🤖", /claude/i],
  ["ChatGPT",               "🤖", /chat ?gpt/i],
  ["Google AI",             "🧠", /google ai|gemini/i],
  ["Canva",                 "🖌️", /canva/i],
  ["CapCut Pro",            "🎬", /capcut/i],
  ["Figma Pro",             "📐", /figma/i],
  ["Framer",                "📐", /framer/i],
  ["Picsart",               "📸", /picsart/i],
  ["Supercut",              "🎬", /supercut/i],
  ["Magic Patterns",        "🧩", /magic patterns/i],
  ["Envato",                "🎨", /envato/i],
  ["Autodesk",              "📐", /autodesk/i],
  ["Coursera",              "🎓", /coursera/i],
  ["Duolingo",              "🎓", /duolingo/i],
  ["Datacamp",              "🎓", /datacamp/i],
  ["Udemy",                 "🎓", /udemy/i],
  ["Quizlet",               "🎓", /quizlet/i],
  ["Microsoft 365",         "📎", /microsoft.*365|office 365/i],
  ["Microsoft Office",      "📎", /microsoft office/i],
  ["Windows",               "🖥️", /windows/i],
  ["Higgsfield Pro",        "🎬", /higgsfield/i],
  ["Lovable Pro",           "💻", /lovable/i],
  ["Gamma pro",             "📊", /gamma/i],
  ["ElevenLabs",            "🎵", /eleven ?labs/i],
  ["Heygen",                "🎬", /heygen/i],
  ["Runway",                "🎬", /runway/i],
  ["Manus",                 "🤖", /manus/i],
  ["Muse AI",               "🤖", /muse ai/i],
  ["QuillBot",              "📝", /quillbot/i],
  ["Pangram",               "🔍", /pangram/i],
  ["Ploy",                  "🌐", /\bploy\b/i],
  ["Granola",               "📝", /granola/i],
  ["Wispr Flow",            "💬", /wispr/i],
  ["Railway Pro",           "☁️", /railway/i],
  ["N8n",                   "⚙️", /\bn8n\b/i],
  ["Gumloop",               "⚙️", /gumloop/i],
  ["Replit",                "💻", /replit/i],
  ["Bolt",                  "⚡", /\bbolt\b/i],
  ["Warp",                  "💻", /\bwarp\b/i],
  ["Factory",               "🏢", /\bfactory\b/i],
  ["PostHog",               "📊", /posthog/i],
  ["Sentry",                "🔔", /\bsentry\b/i],
  ["Resend",                "📣", /\bresend\b/i],
  ["Customer.io",           "📣", /customer\.io/i],
  ["Hostinger",             "🌐", /hostinger/i],
  ["Airtable",              "🗂️", /airtable/i],
  ["Notion",                "📋", /notion/i],
  ["Readwise",              "📌", /readwise/i],
  ["iLovePDF",              "📄", /ilovepdf/i],
  ["Zoom",                  "📹", /\bzoom\b/i],
  ["Kaspersky",             "🛡️", /kaspersky/i],
  ["NordVPN",               "🔒", /nord ?vpn/i],
  ["ExpressVPN",            "🔒", /express ?vpn/i],
  ["Proton VPN",            "🔒", /proton ?vpn/i],
  ["Avira VPN",             "🔒", /avira/i],
  ["Netflix",               "🎬", /netflix/i],
  ["Prime Video",           "🎬", /prime video/i],
  ["Spotify",               "🎵", /spotify/i],
  ["YouTube Premium",       "📹", /youtube/i],
  ["IPTV",                  "📡", /\biptv\b/i],
];

const same = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

const entryFor = (name) => STORE_SERVICES.find(([, , re]) => re.test(String(name || ""))) || null;

// The service already in the list that covers this entry. Its own name first;
// otherwise one written differently ("Super Grok AI"), never a bundle.
function existingFor(entry, services) {
  return services.find(s => same(s.name, entry[0]))
    || services.find(s => !/\(bundle\)/i.test(s.name || "") && entryFor(s.name) === entry)
    || null;
}

/**
 * The service for a product name.
 * `isNew` is true when the list does not have it yet and it should be added.
 * null when the product is unknown: the review screen asks, nothing is guessed.
 */
export function serviceForProduct(name, services) {
  const exact = services.find(s => same(s.name, name));
  if (exact) return { name: exact.name, icon: exact.icon, isNew: false };
  const entry = entryFor(name);
  if (!entry) return null;
  const hit = existingFor(entry, services);
  return hit
    ? { name: hit.name, icon: hit.icon, isNew: false }
    : { name: entry[0], icon: entry[1], isNew: true };
}

/** Store services the list does not have yet. */
export function missingStoreServices(services) {
  return STORE_SERVICES.filter(e => !existingFor(e, services)).map(([name, icon]) => ({ name, icon }));
}
