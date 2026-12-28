import { PREVIEW_APP_ENV } from "../preview/bindings.ts";
import { PREVIEW_DELIVERY_PORT } from "../preview/delivery.ts";

export const PREVIEW_ADDRESS_COMMAND = "sdlc devenvironment resident-preview-address-read --in '{}'";
export const PREVIEW_MIN_PORT = 1024;
export const PREVIEW_MAX_PORT = 65535;

export function previewNote(edgeOrigin: string, servingPort: number): string {
  return `## Showing a running server

This machine is remote: the person cannot open its \`localhost\`. Before you start a development server or give an address, ask the platform:

    ${PREVIEW_ADDRESS_COMMAND}

The answer's \`preview\` holds a \`name\`, an \`edge_domain\`, and \`apps\`: the app name of each component that has one.

- To run a component listed in \`apps\`, put its app name in front of the start command: \`${PREVIEW_APP_ENV}=APP\`, a space, then the command. APP is the entry's \`name\`, not its \`component\`. The server is then at \`https://APP-NAME.EDGE_DOMAIN/\`, on whatever port it uses.
- Give each app name to one server only. If one command starts several servers, start them separately.
- Any other server, listening on port P, is at \`https://P-NAME.EDGE_DOMAIN/\`.

If the answer is \`{}\`, this environment has no preview address now; say so and give none.

- Ask every time. The address changes when the person renames the environment or a component, so never reuse, save or guess one. After a component is renamed, restart its server under the new app name.
- Anyone who has the address can open it, without signing in. Tell the person that when you give it.
- When you report a running server, give that address, never a \`localhost\` one.
- Bind the server to \`0.0.0.0\`, on a port from ${PREVIEW_MIN_PORT} to ${PREVIEW_MAX_PORT} other than ${servingPort} and ${PREVIEW_DELIVERY_PORT}.
- If the server checks the request's host, allow \`.${new URL(edgeOrigin).hostname}\`.
- Never try to open a browser on this machine; the person opens the address in their own.
`;
}
