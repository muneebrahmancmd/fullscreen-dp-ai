/**
 * Demo mode: when DEMO_MODE=true the app skips Google login + access-code
 * gating so anyone can try the homepage and WhatsApp flow on a public
 * demo deployment.
 *
 * WARNING: never enable DEMO_MODE on a private/production instance —
 * anyone who can reach the URL can use the WhatsApp agent.
 */
export function isDemoMode(): boolean {
  return process.env["DEMO_MODE"] === "true";
}

export const DEMO_USER = {
  id: "demo-user",
  email: "demo@fullscreen-dp-ai.local",
  name: "Demo Visitor",
  picture: "",
  approved: true,
  accessGranted: true,
  revoked: false,
  demo: true,
  createdAt: new Date(0).toISOString(),
};
