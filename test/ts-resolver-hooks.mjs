export async function resolve(specifier, context, next) {
  const relative = specifier.startsWith("./") || specifier.startsWith("../");
  const hasExtension = /\.[cm]?[jt]sx?$/.test(specifier);
  if (relative && !hasExtension) {
    try {
      return await next(`${specifier}.ts`, context);
    } catch {
      // Fall through to the default resolution.
    }
  }
  return next(specifier, context);
}
