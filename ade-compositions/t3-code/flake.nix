{
  description = "T3 Code ADE composition";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/549bd84d6279f9852cae6225e372cc67fb91a4c1";

  outputs = { nixpkgs, ... }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forSystems = nixpkgs.lib.genAttrs systems;
      pin = builtins.fromJSON (builtins.readFile ./t3-pin.json);
      claudePin = builtins.fromJSON (builtins.readFile ./claude-pin.json);
      opencodePin = builtins.fromJSON (builtins.readFile ./opencode-pin.json);
      sdlcPin = builtins.fromJSON (builtins.readFile ./sdlc-pin.json);
      wrappers = forSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          supervisorSource = pkgs.lib.fileset.toSource {
            root = ./supervisor;
            fileset = pkgs.lib.fileset.fileFilter (file: !pkgs.lib.hasSuffix ".test.ts" file.name) ./supervisor;
          };
          t3Archive = pkgs.fetchurl { inherit (pin.assets.${system}) url sha256; };
          claudeBinary = pkgs.fetchurl { inherit (claudePin.assets.${system}) url sha256; };
          opencodeArchive = pkgs.fetchurl { inherit (opencodePin.assets.${system}) url sha256; };
          opencodeBinary = pkgs.runCommand "opencode-${opencodePin.version}" { } ''
            mkdir -p $out
            tar -xzOf ${opencodeArchive} opencode > $out/opencode
            chmod 0755 $out/opencode
          '';
          sdlcExports = if sdlcPin.designated then ''
            export SUPERVISOR_BIN_SDLC_BINARY=${pkgs.fetchurl { inherit (sdlcPin.assets.${system}) url sha256; }}
            export SUPERVISOR_SDLC_VERSION=${pkgs.lib.escapeShellArg sdlcPin.version}
          '' else "";
        in
        pkgs.writeShellApplication {
          name = "ade-supervisor";
          runtimeInputs = if pin.designated then [ pkgs.nodejs_22 pkgs.gnutar pkgs.coreutils ] else [ ];
          text = if pin.designated then ''
            export SUPERVISOR_BIN_T3_ARCHIVE=${t3Archive}
            export SUPERVISOR_BIN_CLAUDE_BINARY=${claudeBinary}
            export SUPERVISOR_CLAUDE_VERSION=${pkgs.lib.escapeShellArg claudePin.version}
            export SUPERVISOR_BIN_OPENCODE_BINARY=${opencodeBinary}/opencode
            export SUPERVISOR_OPENCODE_VERSION=${pkgs.lib.escapeShellArg opencodePin.version}
            ${sdlcExports}
            export SUPERVISOR_T3_VERSION=${pkgs.lib.escapeShellArg pin.version}
            export SUPERVISOR_BIN_GIT=${pkgs.git}/bin/git
            export SUPERVISOR_BIN_TAR=${pkgs.gnutar}/bin/tar
            export SUPERVISOR_BIN_SYNC=${pkgs.coreutils}/bin/sync
            export SUPERVISOR_BIN_RUNUSER=/usr/sbin/runuser
            export SUPERVISOR_BIN_SYSTEMCTL=/usr/bin/systemctl
            export SUPERVISOR_BIN_LOGINCTL=/usr/bin/loginctl
            exec node --experimental-strip-types ${supervisorSource}/main.ts
          '' else ''
            echo "ade-composition-refusal: no T3 Code release pinned — run scripts/resolve-t3-pin.ts" >&2
            exit 1
          '';
        });
    in {
      packages = forSystems (system: { default = wrappers.${system}; });
      apps = forSystems (system: {
        default = { type = "app"; program = "${wrappers.${system}}/bin/ade-supervisor"; };
      });

      sdlcTask = {
        constraints = {
          os = "linux";
          arch = "x86-64";
          cpu = 2;
          memory = 8192;
          disk = 100;
          network-egress = "open";
          network-ingress = "none";
          confidential-inputs = true;
          recovery = "resumable";
        };
        inputs = {
          machine_key = { type = "string"; required = true; };
          rest_horizon_seconds = { type = "integer"; required = true; };
          ade_port = { type = "integer"; required = false; default = 6768; };
          relay_port = { type = "integer"; required = false; default = 6769; };
          delivery_path = { type = "string"; required = false; default = "/var/lib/sdlc-task/delivery.json"; };
          heartbeat_seconds = { type = "integer"; required = false; default = 30; };
          activity_poll_seconds = { type = "integer"; required = false; default = 15; };
          devbox_user = { type = "string"; required = false; default = "devbox"; };
          founding_brief = { type = "string"; required = false; confidential = false; };
          PROVIDED_COGNITION_FACET = { type = "string"; required = false; confidential = true; };
        };
      };
    };
}
