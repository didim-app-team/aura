/** One address per line in the form; the server normalizes and validates (services/control/egress-hosts.js). */
export function parseEgressText(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))];
}

export function formatEgressText(hosts: string[] | null | undefined): string {
  return (hosts || []).join('\n');
}
