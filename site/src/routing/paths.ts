// The two things of node:path that heatpipe's rules need, for a browser. A test compares them with Node's.

export function normalize(p: string): string {
  if (p === "") return ".";
  const isAbsolute = p.startsWith("/");
  const parts: string[] = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.length > 0 && parts.at(-1) !== "..") parts.pop();
    else if (!isAbsolute) parts.push("..");
  }
  const joined = parts.join("/");
  const end = p.endsWith("/") && joined !== "" ? "/" : "";
  return `${isAbsolute ? "/" : ""}${joined || (isAbsolute ? "" : p.endsWith("/") ? "./" : ".")}${end}`;
}
export const basename = (p: string): string => p.replace(/\/+$/, "").split("/").at(-1) ?? "";
export default { normalize, basename };
