import { createHash } from "node:crypto";

export const GUEST = {
  nodePath: "/opt/sdlc/node/bin/node",
  tarPath: "/usr/bin/tar",
  shellPath: "/bin/bash",
  pathDirectories: ["/root/.nix-profile/bin", "/opt/sdlc/node/bin", "/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"],
};

const NIX_INSTALLER = "https://releases.nixos.org/nix/nix-2.28.4/install";

function nixpkgsReference(flakeLock) {
  const locked = JSON.parse(flakeLock).nodes?.nixpkgs?.locked;
  if (locked?.type !== "github" || !/^[0-9a-f]{40}$/.test(locked.rev ?? "")) throw new Error("dev-machine-flake-lock-unpinned");
  return `github:${locked.owner}/${locked.repo}/${locked.rev}`;
}

function staged(files) {
  return files.map(({ path, content }) => {
    if (!/^[A-Za-z0-9._-]+$/.test(path)) throw new Error("dev-machine-prebake-path-invalid");
    return `printf %s ${Buffer.from(content).toString("base64")} | base64 -d > /opt/sdlc/prebake/${path}`;
  }).join(" && ");
}

export function recipeDigest(definition) {
  return createHash("sha256").update(JSON.stringify({ version: 1, installer: NIX_INSTALLER, guest: GUEST, definition })).digest("hex");
}

export function templateName(definition) {
  return `sdlc-dev-machine-${recipeDigest(definition).slice(0, 12)}`;
}

export function devMachineTemplate(Template, definition) {
  const nixpkgs = nixpkgsReference(definition.flakeLock);
  const files = [
    { path: "flake.nix", content: definition.flakeNix },
    { path: "flake.lock", content: definition.flakeLock },
    ...definition.entryFiles,
  ];
  const nix = "/root/.nix-profile/bin/nix";
  return Template()
    .fromUbuntuImage("24.04")
    .setUser("root")
    .runCmd("DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl xz-utils git tar gzip && rm -rf /var/lib/apt/lists/*", { user: "root" })
    .runCmd([
      "install -d -m 0755 /nix /etc/nix /opt/sdlc/prebake /var/lib/sdlc/dev-machine /run/sdlc-task",
      "printf 'experimental-features = nix-command flakes\\nsandbox = false\\nbuild-users-group =\\nmax-jobs = auto\\n' > /etc/nix/nix.conf",
      `curl -sSfL ${NIX_INSTALLER} -o /tmp/nix-install && USER=root HOME=/root sh /tmp/nix-install --no-daemon --no-channel-add --yes && rm -f /tmp/nix-install`,
      `${nix} --version`,
    ], { user: "root" })
    .runCmd([
      `HOME=/root ${nix} build --out-link /opt/sdlc/node ${nixpkgs}#nodejs_22`,
      "/opt/sdlc/node/bin/node --version",
    ], { user: "root" })
    .runCmd([
      staged(files),
      `cd /opt/sdlc/prebake && HOME=/root ${nix} eval --raw --no-update-lock-file --no-write-lock-file --apply 'program: builtins.concatStringsSep "\\n" (builtins.attrNames (builtins.getContext program))' path:/opt/sdlc/prebake#apps.x86_64-linux.dev-machine.program > dependencies && HOME=/root xargs /root/.nix-profile/bin/nix-store --add-root /opt/sdlc/prebake/entry --indirect --realise < dependencies`,
    ], { user: "root" });
}

const DEFINITION_PROGRAM_INVALID = "dev-machine-definition-program-invalid";

const filled = (value) => typeof value === "string" && value !== "";

export function definitionProgram(document) {
  const program = document?.program;
  const entries = program?.entry_files;
  if (!filled(program?.flake_nix) || !filled(program?.flake_lock) || !Array.isArray(entries) || entries.length === 0 ||
      !entries.every((entry) => typeof entry?.path === "string" && typeof entry?.content === "string"))
    throw new Error(DEFINITION_PROGRAM_INVALID);
  return {
    flakeNix: program.flake_nix,
    flakeLock: program.flake_lock,
    entryFiles: entries.map(({ path, content }) => ({ path, content })),
  };
}
