/**
 * Copy strings for the L1 web workbench — English, clear, no platform lock-in.
 * (UI copy lives in one place so every view stays consistent.)
 */
export const copy = {
  // Global lock strings used by tests + banners.
  readOnlyBanner: "Read-only source — outbound sending is disabled by L4 policy",
  // Login
  loginTitle: "Persona Workbench",
  loginSubtitle: "Sign in with your passcode or a one-time pairing code.",
  loginPasscode: "Passcode",
  loginPairing: "One-time pairing code",
  loginSignIn: "Sign in",
  loginPasscodePlaceholder: "Enter passcode",
  loginPairingPlaceholder: "Enter pairing code",
  loginFailure: "Sign-in failed",
  loginInvalid: "Incorrect passcode or pairing code.",
  // Tabs
  tabMessages: "Messages",
  tabGraph: "Intelligence & Graph",
  tabApprovals: "Approvals & Autopilot",
  tabControl: "Plugins & Schedules",
  // Channel selector
  allChannels: "All Channels",
  // Misc
  signOut: "Sign out",
  themeToggle: "Toggle light/dark theme",
  connected: "Connected",
  reconnecting: "Reconnecting",
  connecting: "Connecting",
  closed: "Offline",
} as const;

export function hhmm(ms: number | undefined | null): string {
  if (!ms || !Number.isFinite(ms)) return "";
  try {
    return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
  } catch {
    return "";
  }
}

export function relativeTime(ms: number | undefined | null): string {
  if (!ms || !Number.isFinite(ms)) return "";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

export function dayLabel(ms: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(ms));
  } catch {
    return "";
  }
}

export function fullTime(ms: number | undefined | null): string {
  if (!ms || !Number.isFinite(ms)) return "";
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(ms));
  } catch {
    return "";
  }
}
