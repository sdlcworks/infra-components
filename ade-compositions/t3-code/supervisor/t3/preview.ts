export const PREVIEW_ADDRESS_COMMAND = "sdlc devenvironment resident-preview-address-read --in '{}'";
export const PREVIEW_MIN_PORT = 1024;
export const PREVIEW_MAX_PORT = 65535;

export function previewNote(edgeOrigin: string, servingPort: number): string {
  return `## Showing a running server

This machine is remote: the person cannot open its \`localhost\`. When you need to give an address, ask the platform for it:

    ${PREVIEW_ADDRESS_COMMAND}

The answer's \`preview\` holds a \`name\` and an \`edge_domain\`. A server listening on port P here is at \`https://P-NAME.EDGE_DOMAIN/\`.
If the answer is \`{}\`, this environment has no preview address now; say so and give none.

- Ask every time. The address changes when the person renames the environment, so never reuse, save or guess one.
- Anyone who has the address can open it, without signing in. Tell the person that when you give it.
- When you report a running server, give that address, never a \`localhost\` one.
- Bind the server to \`0.0.0.0\`, on a port from ${PREVIEW_MIN_PORT} to ${PREVIEW_MAX_PORT} other than ${servingPort}.
- If the server checks the request's host, allow \`.${new URL(edgeOrigin).hostname}\`.
- Never try to open a browser on this machine; the person opens the address in their own.
`;
}
