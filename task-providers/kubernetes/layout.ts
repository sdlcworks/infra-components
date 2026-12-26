export const reservedRoot = "/sdlc";
export const carriageDirectory = `${reservedRoot}/carriage`;
export const carriageModuleFile = "kubernetes-carriage.mjs";
export const carriageManifestFile = "manifest.json";
export const carriageModule = `${carriageDirectory}/${carriageModuleFile}`;
export const carriageManifest = `${carriageDirectory}/${carriageManifestFile}`;
export const deliveryDirectory = (index: number) => `${reservedRoot}/delivery/${index}`;
export const identityDirectory = `${reservedRoot}/identity`;
export const scratchDirectory = `${reservedRoot}/scratch`;

export const carriageVolume = "sdlc-carriage";
export const deliveryVolume = (index: number) => `sdlc-delivery-${index}`;
export const identityVolume = "sdlc-identity";
export const scratchVolume = "sdlc-scratch";

export const withoutTrailingSlash = (path: string) => path.length > 1 ? path.replace(/\/+$/, "") : path;
