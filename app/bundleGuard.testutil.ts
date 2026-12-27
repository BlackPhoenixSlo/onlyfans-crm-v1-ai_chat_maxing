export function hasStaticValueImport(src: string, spec: string): boolean {
  const esc = spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*import\\s+(?!type\\b)[^;]*from\\s+["']${esc}["']`, "m").test(src);
}
