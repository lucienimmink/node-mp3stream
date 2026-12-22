// Just enough XML for UPnP: device descriptions and SOAP responses are small,
// flat and machine-written, so a few regular expressions read them.

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

export const escapeXml = (text: string): string => text.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);

export const unescapeXml = (text: string): string =>
  text.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (entity, name: string) => {
    switch (name.toLowerCase()) {
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return '"';
      case "apos": return "'";
      case "amp": return "&";
    }
    const code = name[1]?.toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : entity;
  });

const element = (name: string) =>
  new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}\\s*>)`, "gi");

/** The text of the first element with this name, in any namespace; undefined when there is none. */
export function xmlText(xml: string, name: string): string | undefined {
  const match = element(name).exec(xml);
  if (!match) return undefined;
  return unescapeXml((match[1] ?? "").trim());
}

/** The content of every element with this name, which must not nest in itself. */
export function xmlBlocks(xml: string, name: string): string[] {
  return [...xml.matchAll(element(name))].map((match) => match[1] ?? "");
}
