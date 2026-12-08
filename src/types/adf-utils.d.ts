// @atlaskit/adf-utils has no "exports" map and its subpath folders
// (e.g. "@atlaskit/adf-utils/validator") are directory imports, which Node's
// ESM resolver rejects. We import the CommonJS build file directly and point
// TypeScript at the package's own declarations for it.
declare module "@atlaskit/adf-utils/dist/cjs/validator/validator.js" {
  export * from "@atlaskit/adf-utils/dist/types/validator/validator.js";
}
