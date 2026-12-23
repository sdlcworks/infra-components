import type { LaunchGrounding } from "../config.ts";
import { coordinate } from "../platform/cli.ts";

export const PREVIEW_URL_TEMPLATE_ENV = "SDLC_PREVIEW_URL_TEMPLATE";
export const PREVIEW_PORT_PLACEHOLDER = "{port}";
export const PREVIEW_MIN_PORT = 1024;
export const PREVIEW_MAX_PORT = 65535;

export function previewUrlTemplate(grounding: Pick<LaunchGrounding, "runId" | "edgeOrigin" | "serving">): string | null {
  if (grounding.serving?.scheme === "https") return null;
  const { protocol, host } = new URL(coordinate(grounding.edgeOrigin, grounding.runId));
  return `${protocol}//${PREVIEW_PORT_PLACEHOLDER}-${host}`;
}

export function previewEnvironment(template: string | null): Record<string, string> {
  return template === null ? {} : { [PREVIEW_URL_TEMPLATE_ENV]: template };
}

export function previewNote(template: string, servingPort: number): string {
  const example = template.replace(PREVIEW_PORT_PLACEHOLDER, "3000");
  const hostSuffix = new URL(example).host.replace(/^[^.]+/, "");
  return `## Showing a running server

This machine is remote: the person cannot open its \`localhost\`. A server listening on port P here is reached at
\`${template.replace(PREVIEW_PORT_PLACEHOLDER, "P")}\` (port 3000: ${example}), which opens only for this machine's owner, signed in.
\`$${PREVIEW_URL_TEMPLATE_ENV}\` holds the same address with \`${PREVIEW_PORT_PLACEHOLDER}\` in place of P.

- When you report a running server, give that URL, never a \`localhost\` one.
- Bind the server to \`0.0.0.0\`, on a port from ${PREVIEW_MIN_PORT} to ${PREVIEW_MAX_PORT} other than ${servingPort}.
- If the server checks the request's host, allow \`${hostSuffix}\`.
- Never try to open a browser on this machine; the person opens the URL in their own.
`;
}
