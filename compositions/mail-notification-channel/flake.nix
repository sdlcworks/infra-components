{
  description = "Mail notification channel composition";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-25.05";

  outputs = { nixpkgs, ... }:
    let
      pkgs = nixpkgs.legacyPackages.x86_64-linux;
      sdlcBinary = pkgs.fetchurl {
        url = "https://github.com/sdlcworks/public-releases/releases/download/cli/cli/0.4.50%2Bsdlc-release.1798572226/cli-linux-amd64";
        sha256 = "846dd5502e3894c9c2f3f444e0d0d71ba0aaedf53ec153ef2487575c60f70c8e";
      };
      sdlc = pkgs.runCommand "sdlc-0.4.50" { } "install -Dm755 ${sdlcBinary} $out/bin/sdlc";
      channel = pkgs.writeShellApplication {
        name = "mail-notification-channel";
        runtimeInputs = [ sdlc pkgs.nodejs_22 pkgs.coreutils ];
        text = ''
          export SSL_CERT_FILE=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt
          exec node ${./src}/main.mjs
        '';
      };
    in {
      apps.x86_64-linux.mail-notification-channel = {
        type = "app";
        program = "${channel}/bin/mail-notification-channel";
      };
    };
}
