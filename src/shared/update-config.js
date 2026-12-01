/* Signed-update settings for this release, written by scripts/update-signing.cjs
   (see "Publishing a reported-threat update" in docs/DEVELOPMENT.md).

   adSource and threatSource hold the project folders for the signed lists.
   An empty address disables downloads in a build.

   keys: public keys whose signatures are accepted. Their private keys stay
   outside the repository. To rotate, add the new key, publish with it, and
   remove the old key in a later release. */
globalThis.ModuleEngineUpdateConfig = Object.freeze({
  adSource: "https://raw.githubusercontent.com/JasXTD/Module-Engine/main/rules/",
  threatSource: "https://raw.githubusercontent.com/JasXTD/Module-Engine/main/updates/threats/",
  keys: Object.freeze([
    Object.freeze({"kid":"2026-12-01-269356","kty":"EC","crv":"P-256","x":"0QuHxIvw4wPzCQgrrnXZuZJy37dodqAnkrtnnzz4VWU","y":"yLsQJlZeVkiWeWGt-nP9w1CUOnN8trjYr_kyBfjpvoY"})
  ])
});
