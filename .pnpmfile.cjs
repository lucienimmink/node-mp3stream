// openapi-typescript generates code with the TypeScript 5 JS API (ts.factory),
// which TypeScript 7 no longer ships. Give it a private TypeScript 5 instead of
// resolving its peer dependency to the project's TypeScript 7.
module.exports = {
  hooks: {
    readPackage(pkg) {
      if (pkg.name === "openapi-typescript" && pkg.peerDependencies?.typescript) {
        delete pkg.peerDependencies.typescript;
        delete pkg.peerDependenciesMeta?.typescript;
        pkg.dependencies = { ...pkg.dependencies, typescript: "5.9.3" };
      }
      return pkg;
    },
  },
};
